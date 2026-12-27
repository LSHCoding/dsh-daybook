// 复盘与规划工具（design-spec 3.2、第 6 节、12.1「复盘规划」）：真实的临时库，生成任务经路由端口交给 AgentGenPort，Host 换成 FakeGenPort。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_MAX_WAIT_MS, createAgentGenPort, routeGenPort, type AgentGenPort } from '../../../../src/app/main/mcp/agent-gen.ts'
import type { McpToolContext } from '../../../../src/app/main/mcp/tool-kit.ts'
import { runTool, type RunToolDeps } from '../../../../src/app/main/mcp/tools.ts'
import { GEN_TOOLS } from '../../../../src/app/main/mcp/tools-gen.ts'
import { GenerationJobs } from '../../../../src/app/main/domain/gen-jobs.ts'
import { createGenDomain, type GenDomain } from '../../../../src/app/main/domain/gen/index.ts'
import { agentHostId } from '../../../../src/shared/mcp.ts'
import type { GenerationProgress } from '../../../../src/shared/app-api.ts'
import type { Locale } from '../../../../src/shared/i18n/index.ts'
import type { McpPrefs, PlanOutput } from '../../../../src/shared/types.ts'
import { createAiEnv, seed, type AiEnv, type Seed } from '../../domain/ai/helpers.ts'
import { contextOf, FakeGenPort, materialsOf, reviewJson } from '../../domain/gen/helpers.ts'
import { count } from '../../domain/helpers.ts'
import { MemoryLogger } from '../infra/helpers.ts'

const BASIC: McpPrefs = { enabled: true, port: 39217, visibility: 'basic', writeMode: 'confirm' }
const FULL: McpPrefs = { ...BASIC, visibility: 'full' }
const DAY = '2026-11-11'

let env: AiEnv
let data: Seed
let hub: FakeGenPort
let agentGen: AgentGenPort
let jobs: GenerationJobs
let gen: GenDomain
let progress: GenerationProgress[]
let logger: MemoryLogger

beforeEach(() => {
  env = createAiEnv()
  data = seed(env)
  hub = new FakeGenPort()
  agentGen = createAgentGenPort()
  progress = []
  logger = new MemoryLogger()
  jobs = new GenerationJobs({
    port: routeGenPort(hub, agentGen),
    log: contextOf(env).log,
    now: () => env.clock.now,
    progress: (event) => {
      progress.push(event)
    },
    progressIntervalMs: 0,
  })
  gen = createGenDomain({
    ctx: contextOf(env),
    services: env.s,
    jobs,
    locale: () => env.locale.value,
    budget: () => env.budget.value,
    chooseSavePath: () => Promise.resolve(null),
  })
})

afterEach(() => {
  vi.useRealTimers()
  env.close()
})

function context(prefs: McpPrefs, agent: McpToolContext['agent'] = 'claude-code'): McpToolContext {
  return {
    agent,
    agentName: 'Claude Code',
    locale: 'zh',
    prefs,
    now: () => env.clock.now,
    tz: () => env.clock.tz,
    services: env.s,
    ai: () => {
      throw new Error('ai is not used by the gen tools')
    },
    gen: () => gen,
    jobs,
    agentGen,
    preview: () => {
      throw new Error('not wired in this test')
    },
  }
}

/** 工具结果里用到的字段（按工具不同只有一部分存在，测试里直接按需取）。 */
interface Payload {
  jobId: string
  scopeLabel: string
  counts: { sent: number; truncated: number; excluded: number }
  estimatedTokens: number
  instructions: string
  materials: string
  next: string
  reviewId: string
  planId: string
  versionId: string
  hasProblems: boolean
  problems: unknown
  statsMismatches: unknown
  blockCount: number
  newTaskCount: number
  checks: Array<{ index: number; errors: unknown[]; warnings: unknown[]; invalidSources: string[] }>
}

interface Called {
  ok: boolean
  text: string
  payload: Payload
}

/** 经 runTool 调一个工具（和协议层走同一条路：档位、错误转换、包装）。 */
async function call(name: string, args: Record<string, unknown>, prefs: McpPrefs = FULL, locale: Locale = 'zh'): Promise<Called> {
  const deps: RunToolDeps = { agent: 'claude-code', logger, prefs: () => prefs, locale: () => locale, context: () => ({ ...context(prefs), locale }) }
  const result = await runTool(GEN_TOOLS, name, args, deps)
  if (result === null) throw new Error(`unknown tool ${name}`)
  const text = result.content[0]?.text ?? ''
  const match = /<daybook_result[^>]*>\n([\s\S]*)\n<\/daybook_result>/.exec(text)
  return { ok: result.isError !== true, text, payload: match === null ? {} as Payload : JSON.parse(match[1]!) as Payload }
}

function reviewOutput(): Record<string, unknown> {
  return {
    goal: { text: '验证甲的方案', missing: false },
    facts: [
      { text: '评价标准还没定', sources: [data.a.entry] },
      { text: '项目层面有想法', sources: [data.a.projectEntry, data.b.entry] },
      { text: '没有来源的事实', sources: [] },
    ],
    practices: [],
    explanations: [],
    questions: [{ text: '最小对照的边界是什么？' }],
    nextSteps: [{ text: '明天先跑一个对照' }],
    statsQuoted: [{ metric: 'entries.total', value: 2 }, { metric: 'sessions.count', value: 3 }],
  }
}

function planArgs(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    horizon: 'day',
    startDate: DAY,
    windows: [{ date: DAY, start: '09:00', end: '12:00' }, { date: DAY, start: '14:00', end: '18:00' }],
    taskIds: [data.a.task, data.a.task2],
    ...extra,
  }
}

function planOutput(): PlanOutput {
  return {
    blocks: [
      { taskId: data.a.task, newTaskIndex: -1, start: `${DAY}T11:00`, end: `${DAY}T12:00`, reason: '截止前先做', assumptions: [], sources: [] },
      { taskId: data.a.task2, newTaskIndex: -1, start: `${DAY}T19:00`, end: `${DAY}T20:00`, reason: '晚上补', assumptions: [], sources: [] },
    ],
    newTasks: [],
    unscheduled: [],
    assumptions: [],
  }
}

const REVIEW_ARGS = (): Record<string, unknown> => ({ projectId: data.a.project })

/** 开始一次复盘，返回 jobId。 */
async function startReview(args: Record<string, unknown> = REVIEW_ARGS()): Promise<string> {
  const started = await call('daybook_review_start', args)
  expect(started.ok, started.text).toBe(true)
  return started.payload.jobId
}

describe('工具定义', () => {
  it('三个工具、只在全部内容档；两个 start 带 maxResultSizeChars，submit 不带；描述 ≤ 600 字符', () => {
    expect(GEN_TOOLS.map(tool => tool.name)).toEqual(['daybook_review_start', 'daybook_plan_start', 'daybook_submit_result'])
    for (const tool of GEN_TOOLS) {
      expect(tool.tier).toBe('full')
      expect(tool.description.length).toBeLessThanOrEqual(600)
    }
    expect(GEN_TOOLS[0]?._meta).toEqual({ 'anthropic/maxResultSizeChars': 200_000 })
    expect(GEN_TOOLS[1]?._meta).toEqual({ 'anthropic/maxResultSizeChars': 200_000 })
    expect(GEN_TOOLS[2]?._meta).toBeUndefined()
  })

  it('档位为基础时三个工具都报错，不发起任何任务', async () => {
    for (const [name, args] of [
      ['daybook_review_start', REVIEW_ARGS()],
      ['daybook_plan_start', planArgs()],
      ['daybook_submit_result', { jobId: 'gen-x', output: {} }],
    ] as const) {
      const result = await call(name, args, BASIC)
      expect(result.ok).toBe(false)
      expect(result.text).toContain('全部内容')
    }
    expect(jobs.list()).toEqual([])
    expect(count(env.db, 'reviews')).toBe(0)
  })
})

describe('daybook_review_start', () => {
  it('返回的 instructions、materials 和走 Host 时发给模型的提示词一致，带 scopeLabel、counts、estimatedTokens、next', async () => {
    await gen.reviews.generate({ scope: { kind: 'project', projectId: data.a.project }, exclusions: [], excludeTypes: [], truncate: true })
    const direct = hub.last()
    const started = await call('daybook_review_start', REVIEW_ARGS())
    expect(started.ok).toBe(true)
    expect(started.payload.instructions).toBe(direct.system)
    expect(started.payload.materials).toBe(direct.user)
    expect(started.payload.scopeLabel).toContain('项目甲')
    expect(started.payload.counts.sent).toBeGreaterThan(0)
    expect(started.payload.counts).toMatchObject({ truncated: 0, excluded: 0 })
    expect(started.payload.estimatedTokens).toBeGreaterThan(0)
    // 包装的说明把 materials（数据）和 instructions、next（daybook 要 Agent 照着做的格式）分开说，不叫 Agent 把 instructions 也当数据
    expect(started.text).toContain('instructions 和 next 字段是 daybook 要求你遵守的输出格式')
    expect(started.payload.next).toContain('daybook_submit_result')
    // 不带乙项目的任何东西（范围就是甲）
    expect(started.payload.materials).not.toContain('B-NAME')
    // 界面上出现「正在生成」：任务在 gen.jobs 里，取消走路由端口
    expect(jobs.list().map(job => job.state)).toContain('streaming')
  })

  it('范围拼装：projectId 是项目；加日期是项目 + 日期范围；只有日期是日期范围', async () => {
    const submitScope = async (args: Record<string, unknown>): Promise<unknown> => {
      const jobId = await startReview(args)
      const done = await call('daybook_submit_result', { jobId, output: reviewOutput() })
      expect(done.ok, done.text).toBe(true)
      return gen.reviews.get({ id: done.payload.reviewId, versionId: done.payload.versionId }).scope
    }
    expect(await submitScope({ projectId: data.a.project })).toEqual({ kind: 'project', projectId: data.a.project })
    expect(await submitScope({ projectId: data.a.project, from: DAY, to: DAY }))
      .toEqual({ kind: 'project-range', projectId: data.a.project, from: DAY, to: DAY })
    expect(await submitScope({ from: DAY, to: '2026-11-15', projectIds: [data.a.project], includeInbox: true }))
      .toEqual({ kind: 'range', from: DAY, to: '2026-11-15', projectIds: [data.a.project], includeInbox: true })
    expect(await submitScope({ from: DAY, to: DAY, includeNoProject: true }))
      .toEqual({ kind: 'range', from: DAY, to: DAY, projectIds: [], includeInbox: false, includeNoProject: true })
  })

  it('参数不合格：返回 invalid-params，不发起任务', async () => {
    const bad: Array<Record<string, unknown>> = [
      {},
      { from: DAY },
      { to: DAY },
      { projectId: data.a.project, projectIds: [data.a.project], from: DAY, to: DAY },
      { projectId: data.a.project, includeInbox: true },
      { from: '2026-11-12', to: DAY },
      { from: DAY, to: '2027-03-01' },
      { from: '2026-02-30', to: '2026-03-01' },
      { projectId: 'not-an-id' },
      { projectId: data.a.project, extra: 1 },
    ]
    for (const args of bad) {
      const result = await call('daybook_review_start', args)
      expect(result.ok, JSON.stringify(args)).toBe(false)
      expect(result.text).toContain('daybook/invalid-params')
    }
    expect(jobs.list()).toEqual([])
  })

  it('92 天可以，93 天不行；项目不存在时报找不到', async () => {
    const ok = await call('daybook_review_start', { from: '2026-11-01', to: '2027-01-31' })
    expect(ok.ok, ok.text).toBe(true)
    await call('daybook_submit_result', { jobId: ok.payload.jobId, output: reviewOutput() })
    const tooLong = await call('daybook_review_start', { from: '2026-11-01', to: '2027-02-01' })
    expect(tooLong.ok).toBe(false)
    expect(tooLong.text).toContain('92')
    const missing = await call('daybook_review_start', { projectId: 'prj_00000000000000000000000000000000' })
    expect(missing.ok).toBe(false)
    expect(missing.text).toContain('daybook/not-found')
  })

  it('Agent 不能改排除项：这个范围记住的排除项照常生效，counts.excluded 与材料里都体现', async () => {
    // 用户在界面上排除了一条记录，发送时被记住（Host 路径）
    await gen.reviews.generate({ scope: { kind: 'project', projectId: data.a.project }, exclusions: [data.a.entry], excludeTypes: [], truncate: true })
    const started = await call('daybook_review_start', REVIEW_ARGS())
    expect(started.ok).toBe(true)
    expect(started.payload.counts.excluded).toBe(1)
    expect(started.payload.materials).not.toContain('评价标准还没定')
    expect(started.payload.materials).not.toContain(data.a.entry)
  })

  it('同一种任务第二个 start 被拒，第一个不受影响；提交之后可以再开', async () => {
    const first = await startReview()
    const second = await call('daybook_review_start', REVIEW_ARGS())
    expect(second.ok).toBe(false)
    expect(second.text).toContain('daybook/invalid-params')
    expect(agentGen.has(first)).toBe(true)
    // 被拒的那次没有在界面上留下任务
    expect(jobs.list()).toHaveLength(1)
    // 规划是另一种任务，不受影响
    const plan = await call('daybook_plan_start', planArgs())
    expect(plan.ok, plan.text).toBe(true)
    const done = await call('daybook_submit_result', { jobId: first, output: reviewOutput() })
    expect(done.ok, done.text).toBe(true)
    const third = await call('daybook_review_start', REVIEW_ARGS())
    expect(third.ok, third.text).toBe(true)
  })
})

describe('daybook_submit_result（复盘）', () => {
  it('坏 JSON 返回原因，任务仍在进行；改好再交成功，版本的模型是「外部 Agent（…）」', async () => {
    const jobId = await startReview()
    const noJson = await call('daybook_submit_result', { jobId, output: '没有 JSON' })
    expect(noJson.ok).toBe(false)
    expect(noJson.text).toContain('no-json')
    const badJson = await call('daybook_submit_result', { jobId, output: '{"goal":' })
    expect(badJson.text).toContain('invalid-json')
    const badShape = await call('daybook_submit_result', { jobId, output: { goal: 1 } })
    expect(badShape.text).toContain('invalid-shape')
    expect(agentGen.has(jobId)).toBe(true)
    expect(jobs.get(jobId)?.state).toBe('streaming')
    expect(count(env.db, 'review_versions')).toBe(0)

    const done = await call('daybook_submit_result', { jobId, output: reviewOutput() })
    expect(done.ok, done.text).toBe(true)
    const detail = gen.reviews.get({ id: done.payload.reviewId, versionId: done.payload.versionId })
    expect(detail.version.model).toEqual({ provider: 'mcp', model: 'claude-code', name: '外部 Agent（Claude Code）' })
    expect(detail.summary.status).toBe('draft')
    expect(agentGen.has(jobId)).toBe(false)
    expect(progress.at(-1)).toMatchObject({ kind: 'review', state: 'done' })
  })

  it('模型名按交回时的界面语言写：英文界面下是 External agent (…)', async () => {
    const jobId = await startReview()
    const done = await call('daybook_submit_result', { jobId, output: reviewOutput() }, FULL, 'en')
    expect(done.ok, done.text).toBe(true)
    const detail = gen.reviews.get({ id: done.payload.reviewId, versionId: done.payload.versionId })
    expect(detail.version.model).toEqual({ provider: 'mcp', model: 'claude-code', name: 'External agent (Claude Code)' })
  })

  it('返回引用校验：只列有问题的项（key、invalidSources、missingSources）和统计不符', async () => {
    const jobId = await startReview()
    const done = await call('daybook_submit_result', { jobId, output: reviewOutput() })
    expect(done.payload.hasProblems).toBe(true)
    // 乙的记录从没发给模型，引用它是无效来源；第三条事实没有来源
    expect(done.payload.problems).toEqual([
      { key: 'facts.1', invalidSources: [data.b.entry], missingSources: false },
      { key: 'facts.2', invalidSources: [], missingSources: true },
    ])
    expect(done.payload.statsMismatches).toEqual([{ metric: 'sessions.count', quoted: 3, actual: 1 }])
    expect(done.payload.next).toContain('Review page')
  })

  it('output 可以是对象，也可以是带 json 代码块的文本', async () => {
    const first = await startReview()
    const asObject = await call('daybook_submit_result', { jobId: first, output: reviewOutput() })
    expect(asObject.ok, asObject.text).toBe(true)
    const second = await startReview()
    const asText = await call('daybook_submit_result', { jobId: second, output: reviewJson(reviewOutput()) })
    expect(asText.ok, asText.text).toBe(true)
    expect(count(env.db, 'review_versions')).toBe(2)
  })

  it('用户在界面上取消之后提交报「已取消」，不保存任何东西', async () => {
    const jobId = await startReview()
    gen.reviews.cancel({ jobId })
    expect(agentGen.has(jobId)).toBe(false)
    const result = await call('daybook_submit_result', { jobId, output: reviewOutput() })
    expect(result.ok).toBe(false)
    expect(result.text).toContain('已取消')
    expect(result.text).toContain('daybook/llm/cancelled')
    expect(count(env.db, 'review_versions')).toBe(0)
  })

  it('不认识的任务报找不到；交过一次再交报已提交；参数形状不对报参数错误', async () => {
    const unknown = await call('daybook_submit_result', { jobId: 'gen-nope', output: {} })
    expect(unknown.text).toContain('daybook/not-found')
    const jobId = await startReview()
    await call('daybook_submit_result', { jobId, output: reviewOutput() })
    const again = await call('daybook_submit_result', { jobId, output: reviewOutput() })
    expect(again.ok).toBe(false)
    expect(again.text).toContain('already been submitted')
    for (const args of [{ jobId }, { output: {} }, { jobId, output: 5 }, { jobId, output: [] }, { jobId: '', output: {} }]) {
      const result = await call('daybook_submit_result', args)
      expect(result.text).toContain('daybook/invalid-params')
    }
  })

  it('等待期间 60 秒续时让任务撑过 180 秒看门狗；30 分钟后超时，提交报超时', async () => {
    vi.useFakeTimers()
    // 假的计时器要在发起任务之前开：GenerationJobs 和 AgentGenPort 都在 start 时才建定时器
    const jobId = await startReview()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(jobs.get(jobId)?.state).toBe('streaming')
    expect(agentGen.has(jobId)).toBe(true)
    await vi.advanceTimersByTimeAsync(AGENT_MAX_WAIT_MS - 10 * 60_000)
    expect(jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/timeout' } })
    expect(agentGen.has(jobId)).toBe(false)
    const late = await call('daybook_submit_result', { jobId, output: reviewOutput() })
    expect(late.ok).toBe(false)
    expect(late.text).toContain('daybook/llm/timeout')
    expect(count(env.db, 'review_versions')).toBe(0)
    // 超时之后可以重新开始
    const again = await call('daybook_review_start', REVIEW_ARGS())
    expect(again.ok, again.text).toBe(true)
  })

  it('Host 路径的任务取消仍走 Host，不被 Agent 端口吃掉', async () => {
    const { jobId } = await gen.reviews.generate({ scope: { kind: 'project', projectId: data.a.project }, exclusions: [], excludeTypes: [], truncate: true })
    gen.reviews.cancel({ jobId })
    expect(hub.cancels).toEqual([jobId])
  })
})

describe('daybook_plan_start 与提交', () => {
  it('start 返回材料与概况；提交后返回每条块的校验，版本的模型是外部 Agent', async () => {
    const started = await call('daybook_plan_start', planArgs())
    expect(started.ok, started.text).toBe(true)
    expect(started.payload.scopeLabel).toContain(DAY)
    expect(started.payload.counts.sent).toBeGreaterThan(0)
    expect(started.payload.estimatedTokens).toBeGreaterThan(0)
    const payload = materialsOf(started.payload.materials) as { tasks: Array<{ id: string }> }
    expect(payload.tasks.map(task => task.id).sort()).toEqual([data.a.task, data.a.task2].sort())
    expect(started.payload.instructions).toContain('blocks')

    const done = await call('daybook_submit_result', { jobId: started.payload.jobId, output: planOutput() })
    expect(done.ok, done.text).toBe(true)
    expect(done.payload).toMatchObject({ blockCount: 2, newTaskCount: 0 })
    // 第二块在可用时段之外：校验给出错误或警告，第一块没有
    expect(done.payload.checks).toHaveLength(2)
    expect(done.payload.checks[0]).toEqual({ index: 0, errors: [], warnings: [], invalidSources: [] })
    const second = done.payload.checks[1]
    expect((second?.errors.length ?? 0) + (second?.warnings.length ?? 0)).toBeGreaterThan(0)
    const detail = gen.plans.get({ id: done.payload.planId, versionId: done.payload.versionId })
    expect(detail.version.model).toEqual({ provider: 'mcp', model: 'claude-code', name: '外部 Agent（Claude Code）' })
    // 规划不替用户确认任何东西：没有建议、没有时间块被加
    expect(count(env.db, 'proposals')).toBe(0)
  })

  it('counts 只数发出去的任务和记录，不把已有时间块算进去；已有块在当天时也一样（审查 #175）', async () => {
    // 数据里当天就有已有安排：以前 sent 把它们和任务混着数
    const off = await call('daybook_plan_start', planArgs())
    const offPayload = materialsOf(off.payload.materials) as { tasks: unknown[]; notes: unknown[]; existingBlocks: unknown[] }
    expect(offPayload.existingBlocks.length).toBeGreaterThan(0)
    expect(off.payload.counts).toEqual({ sent: offPayload.tasks.length + offPayload.notes.length, truncated: 0, excluded: 0 })
    expect(off.payload.counts.sent).toBe(2)
    await call('daybook_submit_result', { jobId: off.payload.jobId, output: planOutput() })
    const on = await call('daybook_plan_start', planArgs({ includeEntries: true }))
    const onPayload = materialsOf(on.payload.materials) as { tasks: unknown[]; notes: unknown[] }
    expect(onPayload.notes.length).toBeGreaterThan(0)
    expect(on.payload.counts).toEqual({ sent: onPayload.tasks.length + onPayload.notes.length, truncated: 0, excluded: 0 })
  })

  it('窗口的结束可以写 24:00 表示当天结束；开始不行，其他超范围的写法仍被拒（审查 #161）', async () => {
    const started = await call('daybook_plan_start', planArgs({ windows: [{ date: DAY, start: '21:00', end: '24:00' }] }))
    expect(started.ok, started.text).toBe(true)
    const payload = materialsOf(started.payload.materials) as { windows: Array<{ start: string; end: string }> }
    expect(payload.windows).toEqual([{ date: DAY, start: '21:00', end: '24:00' }])
    const bad = [
      { date: DAY, start: '24:00', end: '24:00' },
      { date: DAY, start: '21:00', end: '24:30' },
      { date: DAY, start: '21:00', end: '25:00' },
    ]
    for (const window of bad) {
      const rejected = await call('daybook_plan_start', planArgs({ windows: [window] }))
      expect(rejected.ok, JSON.stringify(window)).toBe(false)
      expect(rejected.text).toContain('daybook/invalid-params')
    }
    const tool = GEN_TOOLS.find(item => item.name === 'daybook_plan_start')
    expect(JSON.stringify(tool?.inputSchema)).toContain('24:00')
  })

  it('坏的规划输出同样被干跑拦下，任务仍在进行', async () => {
    const started = await call('daybook_plan_start', planArgs())
    const jobId = started.payload.jobId
    const bad = await call('daybook_submit_result', { jobId, output: '这不是 JSON' })
    expect(bad.ok).toBe(false)
    expect(bad.text).toContain('no-json')
    expect(jobs.get(jobId)?.state).toBe('streaming')
    expect(count(env.db, 'plan_versions')).toBe(0)
  })

  it('参数不合格：没有窗口、没有任务、窗口起止颠倒、时刻格式错，都不发起任务', async () => {
    const noWindows = await call('daybook_plan_start', planArgs({ windows: [] }))
    expect(noWindows.text).toContain('daybook/plan/no-windows')
    const noTasks = await call('daybook_plan_start', planArgs({ taskIds: [] }))
    expect(noTasks.text).toContain('daybook/plan/no-tasks')
    const reversed = await call('daybook_plan_start', planArgs({ windows: [{ date: DAY, start: '12:00', end: '09:00' }] }))
    expect(reversed.text).toContain('daybook/invalid-params')
    const badClock = await call('daybook_plan_start', planArgs({ windows: [{ date: DAY, start: '9:00', end: '12:00' }] }))
    expect(badClock.text).toContain('daybook/invalid-params')
    const missing = await call('daybook_plan_start', { horizon: 'day' })
    expect(missing.text).toContain('daybook/invalid-params')
    expect(jobs.list()).toEqual([])
    expect(agentGen.take('anything')).toBeNull()
  })

  it('目标是 Agent 时不看 Host 在线与否：Host 没有任何连接也能发起', async () => {
    hub.offline = 'offline'
    const started = await call('daybook_plan_start', planArgs())
    expect(started.ok, started.text).toBe(true)
    expect(hub.starts).toEqual([])
    expect(agentHostId('claude-code')).toBe('agent:claude-code')
  })
})
