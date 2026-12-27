// 写工具（V0.1.4 design-spec 3.2「任务」「时间块」「专注与记录」、4.1、12.1「写入」）：七个工具在「先确认」下都只生成待确认建议，
// 「直接生效」下在同一次调用里确认，要用户决定的条目仍留在待确认；逐条结果、逐条拒绝；结果里没有 sourceCheck 和正文。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tAi } from '../../../../src/app/main/domain/ai/strings.ts'
import { createAgentGenPort } from '../../../../src/app/main/mcp/agent-gen.ts'
import { OVERWRITE_ANNOTATIONS, WRITE_ANNOTATIONS, type McpToolContext } from '../../../../src/app/main/mcp/tool-kit.ts'
import { runTool, type RunToolDeps } from '../../../../src/app/main/mcp/tools.ts'
import { MAX_WRITE_ITEMS, WRITE_TOOLS } from '../../../../src/app/main/mcp/tools-write.ts'
import { errorMessage } from '../../../../src/shared/i18n/errors.ts'
import type { McpPrefs } from '../../../../src/shared/types.ts'
import { createAiEnv, seed, type AiEnv, type Seed } from '../../domain/ai/helpers.ts'
import { at, count, SHANGHAI } from '../../domain/helpers.ts'
import { MemoryLogger } from '../infra/helpers.ts'

const CONFIRM: McpPrefs = { enabled: true, port: 39217, visibility: 'basic', writeMode: 'confirm' }
const DIRECT: McpPrefs = { ...CONFIRM, writeMode: 'direct' }

let env: AiEnv
let data: Seed
let logger: MemoryLogger

beforeEach(() => {
  env = createAiEnv()
  data = seed(env)
  logger = new MemoryLogger()
})

afterEach(() => {
  env.close()
})

function contextOf(prefs: McpPrefs): McpToolContext {
  const unavailable = (): never => {
    throw new Error('not wired in this test')
  }
  return {
    agent: 'claude-code',
    agentName: 'Claude Code',
    locale: 'zh',
    prefs,
    now: () => env.clock.now,
    tz: () => env.clock.tz,
    services: env.s,
    ai: () => env.ai,
    gen: unavailable,
    get jobs() {
      return unavailable()
    },
    agentGen: createAgentGenPort(),
    preview: unavailable,
  }
}

function depsOf(prefs: McpPrefs): RunToolDeps {
  return { agent: 'claude-code', logger, prefs: () => prefs, locale: () => 'zh', context: () => contextOf(prefs) }
}

interface ItemResult {
  index: number
  status: 'created' | 'pending' | 'rejected-invalid'
  proposalId?: string
  blockProposalId?: string
  taskId?: string
  blockId?: string
  sessionId?: string
  entryId?: string
  problems: string[]
}

interface WritePayload {
  writeMode: string
  timeZone: string
  results: ItemResult[]
  message: string
}

async function call(
  name: string,
  args: Record<string, unknown>,
  prefs: McpPrefs = CONFIRM,
): Promise<{ text: string; isError: boolean; payload: WritePayload }> {
  const result = await runTool(WRITE_TOOLS, name, args, depsOf(prefs))
  const text = result?.content[0]?.text ?? ''
  const match = /<daybook_result[^>]*>\n([\s\S]*)\n<\/daybook_result>/.exec(text)
  return { text, isError: result?.isError === true, payload: match === null ? ({} as WritePayload) : JSON.parse(match[1]!) as WritePayload }
}

const local = (time: string, date = '2026-11-11'): number => at(SHANGHAI, date, time)

describe('七个写工具的定义', () => {
  it('名字、annotations、档位；描述写明可能要用户确认，时间块和专注写明计划与实际分开', () => {
    expect(WRITE_TOOLS.map(tool => tool.name)).toEqual([
      'daybook_create_tasks', 'daybook_update_tasks', 'daybook_set_task_status', 'daybook_create_time_blocks', 'daybook_update_time_blocks',
      'daybook_add_focus_sessions', 'daybook_create_entries',
    ])
    for (const tool of WRITE_TOOLS) {
      // 改写已有数据的三个工具声明 destructiveHint:true，创建类的是 false（追加）
      const overwrites = ['daybook_update_tasks', 'daybook_set_task_status', 'daybook_update_time_blocks'].includes(tool.name)
      expect(tool.annotations).toEqual(overwrites ? OVERWRITE_ANNOTATIONS : WRITE_ANNOTATIONS)
      expect(tool.tier).toBe('basic')
      expect(tool.description.length).toBeLessThanOrEqual(600)
      expect(tool.description).toContain('after the user confirms')
      expect(tool.inputSchema).toMatchObject({ required: ['items'], properties: { items: { type: 'array', minItems: 1, maxItems: MAX_WRITE_ITEMS } } })
    }
    for (const name of ['daybook_create_time_blocks', 'daybook_add_focus_sessions']) {
      const description = WRITE_TOOLS.find(tool => tool.name === name)?.description
      expect(description).toMatch(/[Tt]ime blocks are the plan|separate from planned time blocks/)
    }
  })
})

describe('先确认（默认）：每条写入都只是一条待确认建议', () => {
  it('七个工具都生成 pending 建议，来源是 Agent 名、没有「无范围来源」；结果没有 sourceCheck，说明尚未生效；不建任何对象', async () => {
    const before = ['tasks', 'time_blocks', 'work_sessions', 'entries', 'time_block_changes'].map(table => count(env.db, table))
    const taskBefore = env.s.tasks.find(data.a.task2)
    const calls: Array<[string, Record<string, unknown>]> = [
      ['daybook_create_tasks', { title: '整理周报', dueDate: '2026-11-20', dueTime: '17:00' }],
      ['daybook_update_tasks', { taskId: data.a.task2, title: '改名' }],
      ['daybook_set_task_status', { taskId: data.a.task2, status: 'done' }],
      ['daybook_create_time_blocks', { taskId: data.a.task2, start: '2026-11-11T12:00', end: '2026-11-11T13:00' }],
      ['daybook_update_time_blocks', { blockId: data.a.block, start: '2026-11-11T11:00', end: '2026-11-11T12:00' }],
      ['daybook_add_focus_sessions', { taskId: data.a.task2, start: '2026-11-11T07:00', end: '2026-11-11T08:00' }],
      ['daybook_create_entries', { body: '一条想法' }],
    ]
    for (const [name, item] of calls) {
      const { payload, isError, text } = await call(name, { items: [{ ...item, reason: '用户让我做的' }] })
      expect(isError, text).toBe(false)
      expect(payload).toMatchObject({ writeMode: 'confirm', timeZone: SHANGHAI, message: tAi('zh', 'tool.propose.message') })
      expect(payload.results).toHaveLength(1)
      const result = payload.results[0]!
      expect(result).toMatchObject({ index: 0, status: 'pending', problems: [] })
      expect(result).not.toHaveProperty('sourceCheck')
      const view = env.ai.proposals.view(result.proposalId ?? '')
      expect(view.flags).not.toContain('no-scope')
      expect(view.originLabel).toMatch(/^经 MCP · Claude Code · /)
      expect(view.proposal.reason).toBe('用户让我做的')
      // 结果里不回写进去的正文
      expect(text).not.toContain('一条想法')
    }
    expect(['tasks', 'time_blocks', 'work_sessions', 'entries', 'time_block_changes'].map(table => count(env.db, table))).toEqual(before)
    expect(env.s.tasks.find(data.a.task2)).toEqual(taskBefore)
    expect(env.ai.proposals.count({})).toEqual({ pending: 7 })
    expect(env.arrived.reduce((sum, item) => sum + item.count, 0)).toBe(7)
    // 改任务、改时间块的结果总带目标 ID
    const updated = await call('daybook_update_tasks', { items: [{ taskId: data.a.task2, archived: true }] })
    expect(updated.payload.results[0]).toMatchObject({ status: 'pending', taskId: data.a.task2 })
  })

  it('带时间安排的新任务：一条条目两条建议，时间块依赖新任务', async () => {
    const { payload } = await call('daybook_create_tasks', { items: [{ title: '写摘要', schedule: { start: '2026-11-11T13:00', end: '2026-11-11T14:00' } }] })
    const result = payload.results[0]!
    expect(result).toMatchObject({ status: 'pending' })
    expect(env.ai.proposals.view(result.blockProposalId ?? '').proposal).toMatchObject({ kind: 'create_time_block', dependsOn: result.proposalId })
  })
})

describe('直接生效：同一次调用里由小程序确认，要用户决定的仍留在待确认', () => {
  it('新建任务带截止时刻和时间安排：任务和依赖它的块都建出来，带 AI 来源', async () => {
    const { payload } = await call('daybook_create_tasks', {
      items: [
        { title: '写摘要', projectId: data.a.project, dueDate: '2026-11-20', dueTime: '14:30', estimateMinutes: 45, schedule: { start: '2026-11-11T13:00', end: '2026-11-11T14:00' } },
        { title: '只建任务' },
      ],
    }, DIRECT)
    expect(payload.message).toBe(tAi('zh', 'tool.agent.direct'))
    const [scheduled, plain] = payload.results
    expect(scheduled).toMatchObject({ status: 'created', problems: [] })
    expect(env.s.tasks.find(scheduled?.taskId ?? '')).toMatchObject({ title: '写摘要', projectId: data.a.project, dueTime: '14:30', source: 'ai', proposalId: scheduled?.proposalId })
    expect(env.s.blocks.find(scheduled?.blockId ?? '')).toMatchObject({ taskId: scheduled?.taskId, startAt: local('13:00'), endAt: local('14:00'), source: 'ai' })
    expect(plain).toMatchObject({ status: 'created' })
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
    // 「已处理」里留下 Agent 做过什么
    expect(env.ai.proposals.list({ tab: 'processed' }).map(v => v.proposal.id)).toContain(scheduled?.proposalId)
  })

  it('改任务：各字段生效；有历史的任务换项目被拦下、留 pending 并写原因；归档与取消归档', async () => {
    const { payload } = await call('daybook_update_tasks', {
      items: [
        { taskId: data.a.task2, title: '甲任务二（新）', dueDate: '2026-11-25', dueTime: '09:30', estimateMinutes: 60, projectId: data.b.project },
        { taskId: data.a.task, projectId: data.b.project },
        { taskId: data.a.archivedTask, archived: false },
      ],
    }, DIRECT)
    const [changed, blocked, restored] = payload.results
    expect(changed).toMatchObject({ status: 'created', taskId: data.a.task2 })
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ title: '甲任务二（新）', dueDate: '2026-11-25', dueTime: '09:30', estimateMinutes: 60, projectId: data.b.project })
    expect(blocked).toMatchObject({ status: 'pending', taskId: data.a.task })
    expect(blocked?.problems).toEqual([`${errorMessage('zh', { code: 'daybook/task/move-has-history' })} (daybook/task/move-has-history)`])
    expect(env.s.tasks.find(data.a.task)?.projectId).toBe(data.a.project)
    expect(restored).toMatchObject({ status: 'created' })
    expect(env.s.tasks.find(data.a.archivedTask)?.archivedAt).toBeNull()
    await call('daybook_update_tasks', { items: [{ taskId: data.a.task2, archived: true, dueDate: null }] }, DIRECT)
    expect(env.s.tasks.find(data.a.task2)).toMatchObject({ dueDate: null, dueTime: null })
    expect(env.s.tasks.find(data.a.task2)?.archivedAt).not.toBeNull()
  })

  it('「有新建议」的提示只对没生效、留在待确认的条数发：全部生效不弹，一条被拦下弹一次、数量是 1', async () => {
    await call('daybook_create_tasks', { items: [{ title: '甲' }, { title: '乙' }, { title: '丙' }] }, DIRECT)
    expect(env.arrived).toEqual([])
    const running = env.s.sessions.start({ taskId: data.a.task })
    await call('daybook_set_task_status', { items: [{ taskId: data.a.task2, status: 'done' }, { taskId: data.a.task, status: 'done' }] }, DIRECT)
    expect(env.arrived).toEqual([{ count: 1, origin: 'conversation' }])
    expect(env.ai.proposals.count({})).toEqual({ pending: 1 })
    expect(env.s.sessions.current()?.session.id).toBe(running.id)
  })

  it('带时间安排的新任务和已有块重叠：任务和块都留在待确认，提示的条数和待确认页新增的卡片数一致（审查 #114）', async () => {
    const { payload } = await call('daybook_create_tasks', {
      items: [{ title: '重叠的新任务', schedule: { start: '2026-11-11T10:30', end: '2026-11-11T11:30' } }],
    }, DIRECT)
    expect(payload.results[0]).toMatchObject({ status: 'pending' })
    // 待确认页新增两张卡：新任务和它的时间块；「先确认」模式下同样的输入也提示两条
    expect(env.ai.proposals.count({})).toEqual({ pending: 2 })
    expect(env.arrived).toEqual([{ count: 2, origin: 'conversation' }])
  })

  it('已过去的时间也能直接生效：排已有任务、新任务带时间安排都返回 blockId（V0.1.7 需求 5）', async () => {
    const single = await call('daybook_create_time_blocks', {
      items: [{ taskId: data.a.task2, start: '2026-11-11T07:00', end: '2026-11-11T08:00' }],
    }, DIRECT)
    expect(single.payload.results[0]).toMatchObject({ status: 'created', problems: [] })
    expect(env.s.blocks.find(single.payload.results[0]?.blockId ?? '')).toMatchObject({ taskId: data.a.task2, startAt: local('07:00'), endAt: local('08:00'), source: 'ai' })
    const scheduled = await call('daybook_create_tasks', {
      items: [{ title: '昨天做过的事', schedule: { start: '2026-11-10T14:00', end: '2026-11-10T15:00' } }],
    }, DIRECT)
    const [result] = scheduled.payload.results
    expect(result).toMatchObject({ status: 'created', problems: [] })
    expect(env.s.blocks.find(result?.blockId ?? '')).toMatchObject({ taskId: result?.taskId, startAt: local('14:00', '2026-11-10') })
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
    // 重叠照旧由用户决定，过去的时间也一样
    const overlapping = await call('daybook_create_time_blocks', {
      items: [{ taskId: data.a.task2, start: '2026-11-11T07:30', end: '2026-11-11T08:30' }],
    }, DIRECT)
    expect(overlapping.payload.results[0]).toMatchObject({ status: 'pending' })
  })

  it('先确认：已过去的时间留在待确认，说明用户可以照常确认；确认后块建出来', async () => {
    const { payload } = await call('daybook_create_time_blocks', { items: [{ taskId: data.a.task2, start: '2026-11-11T07:00', end: '2026-11-11T08:00' }] })
    const [result] = payload.results
    expect(result).toMatchObject({ status: 'pending', problems: [tAi('zh', 'tool.problem.inPast')] })
    expect(result?.problems[0]).toContain('可以照常确认')
    expect(env.ai.proposals.confirm({ items: [{ id: result?.proposalId ?? '' }] })[0]?.ok).toBe(true)
  })

  it('日常块：给 title 不给 taskId；项目省略时归「生活」，null 不挂，给了就挂那个', async () => {
    env.s.projects.ensureRoutineProject('zh')
    const life = env.s.projects.routineDefault().projectId
    expect(life).not.toBeNull()
    const { payload } = await call('daybook_create_time_blocks', {
      items: [
        { title: '午饭', start: '2026-11-11T12:00', end: '2026-11-11T13:00' },
        { title: '理发', projectId: null, start: '2026-11-11T13:00', end: '2026-11-11T13:30', note: '楼下' },
        { title: ' 晨会 ', projectId: data.a.project, start: '2026-11-11T07:00', end: '2026-11-11T07:15' },
      ],
    }, DIRECT)
    expect(payload.results.map(r => [r.status, r.problems])).toEqual([['created', []], ['created', []], ['created', []]])
    const blocks = payload.results.map(r => env.s.blocks.find(r.blockId ?? ''))
    expect(blocks).toMatchObject([
      { kind: 'routine', taskId: null, title: '午饭', projectId: life, source: 'ai', proposalId: payload.results[0]?.proposalId },
      { kind: 'routine', taskId: null, title: '理发', projectId: null, note: '楼下' },
      { kind: 'routine', taskId: null, title: '晨会', projectId: data.a.project, startAt: local('07:00') },
    ])
    // 「生活」归档后没有默认项目，和界面一致
    env.s.projects.archive({ id: life ?? '' })
    const later = await call('daybook_create_time_blocks', { items: [{ title: '散步', start: '2026-11-11T20:00', end: '2026-11-11T20:30' }] }, DIRECT)
    expect(env.s.blocks.find(later.payload.results[0]?.blockId ?? '')).toMatchObject({ title: '散步', projectId: null })
    // 归档的项目不接新的日常块
    const archived = await call('daybook_create_time_blocks', { items: [{ title: '买菜', projectId: life, start: '2026-11-11T21:00', end: '2026-11-11T21:30' }] }, DIRECT)
    expect(archived.payload.results[0]).toMatchObject({ status: 'pending' })
    expect(archived.payload.results[0]?.problems).toContain(tAi('zh', 'tool.problem.targetChanged'))
  })

  it('只改备注的块不要求重叠决定：本来就重叠的块直接生效下改备注能成功（审查 #116）', async () => {
    // 先把块 a 挪到和块 b 重叠的位置（用户选了仍然创建的结果）
    env.s.blocks.update(data.a.block, { startAt: local('14:30'), endAt: local('15:30') }, { acceptOverlap: true })
    const { payload } = await call('daybook_update_time_blocks', { items: [{ blockId: data.a.block, note: '只改备注' }] }, DIRECT)
    expect(payload.results[0]).toMatchObject({ status: 'created', problems: [] })
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ note: '只改备注', startAt: local('14:30') })
  })

  it('改状态：完成生效；有进行中专注的任务留 pending，计时不被结束（红线 2）', async () => {
    const running = env.s.sessions.start({ taskId: data.a.task })
    const { payload } = await call('daybook_set_task_status', {
      items: [{ taskId: data.a.task2, status: 'done' }, { taskId: data.a.task, status: 'done' }],
    }, DIRECT)
    expect(payload.results[0]).toMatchObject({ status: 'created', taskId: data.a.task2 })
    expect(env.s.tasks.find(data.a.task2)?.status).toBe('done')
    expect(payload.results[1]).toMatchObject({ status: 'pending', taskId: data.a.task })
    expect(payload.results[1]?.problems).toEqual([
      tAi('zh', 'tool.problem.sessionOpen'), `${errorMessage('zh', { code: 'daybook/task/session-open' })} (daybook/task/session-open)`,
    ])
    expect(env.s.sessions.current()?.session).toMatchObject({ id: running.id, status: 'running' })
  })

  it('挪时间块写出 AI 来源的变更记录；与已有块重叠的留 pending，不替用户接受', async () => {
    const { payload } = await call('daybook_update_time_blocks', {
      items: [
        { blockId: data.a.block, start: '2026-11-11T12:00', end: '2026-11-11T13:00', note: '挪到中午' },
        { blockId: data.b.block, start: '2026-11-11T15:30', end: '2026-11-11T16:30' },
      ],
    }, DIRECT)
    const [moved, overlapping] = payload.results
    expect(moved).toMatchObject({ status: 'created', blockId: data.a.block })
    expect(env.s.blocks.find(data.a.block)).toMatchObject({ startAt: local('12:00'), endAt: local('13:00'), note: '挪到中午' })
    expect(env.db.prepare('SELECT source, proposal_id FROM time_block_changes WHERE block_id = ?').get(data.a.block))
      .toEqual({ source: 'ai', proposal_id: moved?.proposalId })
    expect(overlapping).toMatchObject({ status: 'pending', blockId: data.b.block })
    expect(overlapping?.problems).toContain(`${errorMessage('zh', { code: 'daybook/proposal/needs-decision' })} (daybook/proposal/needs-decision)`)
    expect(env.s.blocks.find(data.b.block)?.startAt).toBe(local('14:00'))
    // 新建的块和已有块重叠也一样
    const created = await call('daybook_create_time_blocks', { items: [{ taskId: data.a.task2, start: '2026-11-11T16:00', end: '2026-11-11T16:30' }] }, DIRECT)
    expect(created.payload.results[0]).toMatchObject({ status: 'pending' })
  })

  it('补记专注带 proposal_id，不改任务状态；没有归属的记录落收件箱，来源是这段 Agent 对话', async () => {
    const statusBefore = env.s.tasks.find(data.a.task2)?.status
    const focus = await call('daybook_add_focus_sessions', {
      items: [{ taskId: data.a.task2, start: '2026-11-11T07:00', end: '2026-11-11T08:00' }, { title: '散步', start: '2026-11-11T06:00', end: '2026-11-11T06:20' }],
    }, DIRECT)
    const [withTask, named] = focus.payload.results
    expect(withTask).toMatchObject({ status: 'created' })
    expect(env.s.sessions.detail({ id: withTask?.sessionId ?? '' }).session).toMatchObject({ taskId: data.a.task2, blockId: null, proposalId: withTask?.proposalId })
    expect(env.s.tasks.find(data.a.task2)?.status).toBe(statusBefore)
    expect(env.s.sessions.detail({ id: named?.sessionId ?? '' }).session).toMatchObject({ taskId: null, focusTitle: '散步' })
    // 独立专注可以归到项目（V0.1.7 需求 5）；项目已归档时留在待确认，不补记
    const inProject = await call('daybook_add_focus_sessions', {
      items: [{ title: '读论文', projectId: data.a.project, start: '2026-11-11T05:00', end: '2026-11-11T05:30' }],
    }, DIRECT)
    expect(inProject.payload.results[0]).toMatchObject({ status: 'created', problems: [] })
    const detail = env.s.sessions.detail({ id: inProject.payload.results[0]?.sessionId ?? '' })
    expect(detail.session).toMatchObject({ taskId: null, focusTitle: '读论文', projectId: data.a.project, proposalId: inProject.payload.results[0]?.proposalId })
    env.s.projects.archive({ id: data.b.project })
    const sessions = count(env.db, 'work_sessions')
    const archived = await call('daybook_add_focus_sessions', {
      items: [{ projectId: data.b.project, start: '2026-11-11T04:00', end: '2026-11-11T04:30' }],
    }, DIRECT)
    expect(archived.payload.results[0]).toMatchObject({ status: 'pending' })
    expect(archived.payload.results[0]?.problems).toContain(tAi('zh', 'tool.problem.targetChanged'))
    expect(count(env.db, 'work_sessions')).toBe(sessions)

    const entries = await call('daybook_create_entries', { items: [{ body: '收件箱里的想法' }, { body: '任务上的', target: { kind: 'task', id: data.a.task2 } }] }, DIRECT)
    const [inbox, onTask] = entries.payload.results
    const entry = env.s.entries.get({ id: inbox?.entryId ?? '' }).entry
    expect(entry).toMatchObject({ projectId: null, taskId: null, sourceKind: 'ai_conversation' })
    expect(entry.sourceRef).toBe(env.ai.proposals.view(inbox?.proposalId ?? '').proposal.originId)
    expect(env.s.entries.get({ id: onTask?.entryId ?? '' }).entry.taskId).toBe(data.a.task2)
  })
})

describe('外部 Agent 的写入和界面一样收紧（维护者 2026-12-21 定）', () => {
  it('已归档项目里的任务只读：直接生效下改名、改状态都留在待确认并说明目标已变化，任务不变（审查 #27）', async () => {
    env.s.projects.archive({ id: data.b.project })
    const renamed = await call('daybook_update_tasks', { items: [{ taskId: data.b.task, title: '归档项目里改名' }] }, DIRECT)
    const status = await call('daybook_set_task_status', { items: [{ taskId: data.b.task, status: 'done' }] }, DIRECT)
    for (const { payload } of [renamed, status]) {
      expect(payload.results[0]).toMatchObject({ status: 'pending', taskId: data.b.task })
      expect(payload.results[0]?.problems).toContain(tAi('zh', 'tool.problem.targetChanged'))
    }
    expect(env.s.tasks.find(data.b.task)).toMatchObject({ title: '乙任务 B-TASK', status: 'todo' })
    const listed = WRITE_TOOLS.find(tool => tool.name === 'daybook_update_tasks')?.description
    expect(listed).toContain('archived project')
  })

  it('补记专注：一段最长 24 小时；和已有专注重叠的留在待确认；结束可以写 T24:00（审查 #28）', async () => {
    const { payload } = await call('daybook_add_focus_sessions', {
      items: [
        { taskId: data.a.task2, start: '2026-11-01T00:00', end: '2026-11-10T00:00' },
        { taskId: data.a.task2, start: '2026-11-09T00:00', end: '2026-11-09T24:00' },
        { taskId: data.a.task2, start: '2026-11-11T08:30', end: '2026-11-11T09:02' },
      ],
    }, DIRECT)
    const [tooLong, wholeDay, overlapping] = payload.results
    expect(tooLong).toMatchObject({ status: 'rejected-invalid' })
    expect(tooLong?.problems[0]).toContain('must not be longer than 24 hours')
    expect(wholeDay).toMatchObject({ status: 'created' })
    expect(env.s.sessions.detail({ id: wholeDay?.sessionId ?? '' }).session).toMatchObject({ startedAt: local('00:00', '2026-11-09'), endedAt: local('00:00', '2026-11-10') })
    expect(overlapping).toMatchObject({ status: 'pending' })
    expect(overlapping?.problems).toEqual([
      tAi('zh', 'tool.problem.focusOverlap'), `${errorMessage('zh', { code: 'daybook/proposal/needs-decision' })} (daybook/proposal/needs-decision)`,
    ])
    expect(count(env.db, 'work_sessions', 'proposal_id IS NOT NULL')).toBe(1)
    // 时间块的结束也接受 T24:00，不算跨午夜
    const block = await call('daybook_create_time_blocks', { items: [{ taskId: data.a.task2, start: '2026-11-12T23:00', end: '2026-11-12T24:00' }] }, DIRECT)
    expect(block.payload.results[0]).toMatchObject({ status: 'created' })
    expect(env.s.blocks.find(block.payload.results[0]?.blockId ?? '')?.endAt).toBe(local('00:00', '2026-11-13'))
    // 开始不接受 24:00
    const badStart = await call('daybook_create_time_blocks', { items: [{ taskId: data.a.task2, start: '2026-11-12T24:00', end: '2026-11-13T01:00' }] })
    expect(badStart.payload.results[0]?.problems[0]).toContain('items[0].start must be a local time')
  })
})

describe('参数与逐条结果', () => {
  it('一条不合格只拒这一条（说明是不带取值的英文），别的照常；顺序和序号对得上', async () => {
    const { payload } = await call('daybook_create_tasks', {
      items: [
        { title: '好的' },
        { title: '  ' },
        { title: '没日期的时刻', dueTime: '09:00' },
        { title: '坏的安排', schedule: { start: '2026-11-11T14:00', end: '2026-11-11T13:00' } },
        { title: '多余的键', priority: 'high' },
        'not an object',
        { title: '也是好的' },
      ],
    })
    expect(payload.results.map(r => [r.index, r.status])).toEqual([
      [0, 'pending'], [1, 'rejected-invalid'], [2, 'rejected-invalid'], [3, 'rejected-invalid'], [4, 'rejected-invalid'], [5, 'rejected-invalid'],
      [6, 'pending'],
    ])
    expect(payload.results[1]?.problems).toEqual(['items[1].title must be non-empty text of at most 200 characters.'])
    expect(payload.results[2]?.problems).toEqual(['items[2].dueTime needs dueDate.'])
    expect(payload.results[3]?.problems).toEqual(['items[3].schedule.end must be later than start.'])
    expect(payload.results[4]?.problems).toEqual(['items[4] has a field this tool does not accept; see the inputSchema.'])
    expect(payload.results[4]?.problems.join()).not.toContain('priority')
    expect(payload.results[5]?.problems).toEqual(['items[5] must be an object.'])
  })

  it('挪日常块：和任务块一样改起止和备注，没给的标题、项目不变；「标题与日程」档的返回里没有日常标题', async () => {
    const move = { items: [{ blockId: data.busy, start: '2026-11-11T17:15', end: '2026-11-11T18:00' }] }
    const pending = await call('daybook_update_time_blocks', move)
    expect(pending.payload.results).toMatchObject([{ status: 'pending', problems: [] }])
    const before = env.s.blocks.find(data.busy)
    const { payload, text } = await call('daybook_update_time_blocks', move, DIRECT)
    expect(payload.results).toMatchObject([{ status: 'created', problems: [], blockId: data.busy }])
    expect(text).not.toContain('B-MEETING')
    expect(env.s.blocks.find(data.busy)).toMatchObject({ kind: 'routine', title: before?.title, projectId: before?.projectId, startAt: local('17:15'), endAt: local('18:00') })
  })

  it('改日常块的标题、项目：先确认时留在待确认，直接生效时改掉；任务块给了这两项就不合格', async () => {
    const pending = await call('daybook_update_time_blocks', { items: [{ blockId: data.busy, title: ' 站会 ' }] })
    expect(pending.payload.results).toMatchObject([{ status: 'pending', problems: [], blockId: data.busy }])
    const before = env.s.blocks.find(data.busy)
    expect(before?.title).not.toBe('站会')
    const items = [{ blockId: data.busy, title: '站会', projectId: data.a.project }]
    expect((await call('daybook_update_time_blocks', { items }, DIRECT)).payload.results).toMatchObject([{ status: 'created', problems: [] }])
    expect(env.s.blocks.find(data.busy)).toMatchObject({ kind: 'routine', title: '站会', projectId: data.a.project, startAt: before?.startAt, endAt: before?.endAt })
    await call('daybook_update_time_blocks', { items: [{ blockId: data.busy, projectId: null }] }, DIRECT)
    expect(env.s.blocks.find(data.busy)).toMatchObject({ title: '站会', projectId: null })
    for (const change of [{ title: '换个名字' }, { projectId: null }]) {
      const { payload } = await call('daybook_update_time_blocks', { items: [{ blockId: data.a.block, ...change }] }, DIRECT)
      expect(payload.results).toMatchObject([{ status: 'rejected-invalid', problems: [expect.stringContaining('only for routine blocks')] }])
    }
  })

  it('allowOverlap：直接生效时换成确认的 acceptOverlap，没带或为 false 仍留在待确认；先确认时不起作用', async () => {
    // data.a.block 在 10:00–11:00
    const slot = { start: '2026-11-11T10:15', end: '2026-11-11T10:45' }
    const cases: Array<[string, Record<string, unknown>]> = [
      ['daybook_create_time_blocks', { title: '睡觉', ...slot }],
      ['daybook_create_tasks', { title: '新任务', schedule: slot }],
      ['daybook_update_time_blocks', { blockId: data.busy, ...slot }],
      ['daybook_add_focus_sessions', { title: '看论文', start: '2026-11-11T08:00', end: '2026-11-11T08:30' }],
    ]
    env.clock.now = local('09:00')
    env.s.sessions.add({ startAt: local('08:10'), endAt: local('08:20') })
    for (const [name, item] of cases) {
      for (const allow of [{}, { allowOverlap: false }]) {
        const kept = await call(name, { items: [{ ...item, ...allow }] }, DIRECT)
        expect(kept.payload.results[0]?.status, name).toBe('pending')
        expect(kept.payload.results[0]?.problems.join(), name).toContain('daybook/proposal/needs-decision')
      }
      expect((await call(name, { items: [{ ...item, allowOverlap: true }] })).payload.results[0]?.status, name).toBe('pending')
      const written = await call(name, { items: [{ ...item, allowOverlap: true }] }, DIRECT)
      expect(written.payload.results, name).toMatchObject([{ status: 'created', problems: [] }])
    }
  })

  it('allowOverlap 只对这一条有效；不是布尔值、没有 schedule 的新任务、没有时段的工具带了它都不合格', async () => {
    const items = [
      { title: '甲', start: '2026-11-11T10:15', end: '2026-11-11T10:45', allowOverlap: true },
      { title: '乙', start: '2026-11-11T10:20', end: '2026-11-11T10:40' },
    ]
    expect((await call('daybook_create_time_blocks', { items }, DIRECT)).payload.results.map(r => r.status)).toEqual(['created', 'pending'])
    for (const [name, item] of [
      ['daybook_create_time_blocks', { ...items[1], allowOverlap: 'yes' }],
      ['daybook_create_tasks', { title: '没有时段', allowOverlap: true }],
      ['daybook_update_tasks', { taskId: data.a.task2, title: 'x', allowOverlap: true }],
    ] as const) {
      expect((await call(name, { items: [item] })).payload.results[0]?.status, name).toBe('rejected-invalid')
    }
  })

  it('各工具的参数规则：改任务至少一项、改块至少一项、补记不能晚于现在、任务和名字（或项目）二选一、时间块要给任务或标题、记录归属要带对的 ID', async () => {
    const checks: Array<[string, Record<string, unknown>, string]> = [
      ['daybook_update_tasks', { taskId: data.a.task2 }, 'items[0] needs at least one of'],
      ['daybook_update_tasks', { taskId: 'tsk_1', title: 'x' }, 'items[0].taskId must be a task ID'],
      ['daybook_update_tasks', { taskId: data.a.task2, dueDate: null, dueTime: '10:00' }, 'items[0].dueTime cannot be set while dueDate is cleared.'],
      ['daybook_set_task_status', { taskId: data.a.task2, status: 'finished' }, 'items[0].status must be todo, doing or done.'],
      ['daybook_update_time_blocks', { blockId: data.a.block }, 'items[0] needs at least one of start, end, note, title and projectId.'],
      ['daybook_create_time_blocks', { taskId: data.a.task2, start: '2026-11-11 12:00', end: '2026-11-11T13:00' }, 'items[0].start must be a local time'],
      ['daybook_create_time_blocks', { start: '2026-11-11T12:00', end: '2026-11-11T13:00' }, 'items[0] needs exactly one of taskId'],
      ['daybook_create_time_blocks', { taskId: data.a.task2, title: '午饭', start: '2026-11-11T12:00', end: '2026-11-11T13:00' }, 'items[0] needs exactly one of taskId'],
      ['daybook_create_time_blocks', { title: '  ', start: '2026-11-11T12:00', end: '2026-11-11T13:00' }, 'items[0].title must be non-empty text of at most 200 characters.'],
      ['daybook_create_time_blocks', { taskId: data.a.task2, projectId: data.a.project, start: '2026-11-11T12:00', end: '2026-11-11T13:00' }, 'items[0].projectId is only for routine blocks'],
      ['daybook_create_time_blocks', { title: '午饭', projectId: data.a.task, start: '2026-11-11T12:00', end: '2026-11-11T13:00' }, 'items[0].projectId must be a project ID'],
      ['daybook_add_focus_sessions', { start: '2026-11-11T08:00', end: '2026-11-11T10:00' }, 'items[0].end must not be later than now'],
      ['daybook_add_focus_sessions', { taskId: data.a.task2, projectId: data.a.project, start: '2026-11-11T07:00', end: '2026-11-11T08:00' }, 'items[0].projectId is only for focus without a task'],
      ['daybook_add_focus_sessions', { taskId: data.a.task2, title: '名字', start: '2026-11-11T07:00', end: '2026-11-11T08:00' }, 'needs at most one of taskId and title'],
      ['daybook_create_entries', { body: 'x', target: { kind: 'project', id: data.a.task2 } }, 'items[0].target must be'],
      ['daybook_create_entries', { body: '' }, 'items[0].body must be non-empty text'],
    ]
    for (const [name, item, problem] of checks) {
      const { payload, isError } = await call(name, { items: [item] })
      expect(isError).toBe(false)
      expect(payload.results[0]?.status, `${name} ${JSON.stringify(item)}`).toBe('rejected-invalid')
      expect(payload.results[0]?.problems[0]).toContain(problem)
    }
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
  })

  it('items 本身不合格整次报参数错误：缺、空、超过 50 条、多出别的参数', async () => {
    for (const args of [{}, { items: [] }, { items: Array.from({ length: 51 }, () => ({ title: 'x' })) }, { items: [{ title: 'x' }], dryRun: true }]) {
      const { isError, text } = await call('daybook_create_tasks', args)
      expect(isError).toBe(true)
      expect(text).toContain('(daybook/invalid-params)')
    }
    const fifty = await call('daybook_create_tasks', { items: Array.from({ length: 50 }, (_, n) => ({ title: `任务 ${n}` })) })
    expect(fifty.payload.results).toHaveLength(50)
  })

  it('同一天两次相同参数得到两组建议；日志里没有标题', async () => {
    await call('daybook_create_tasks', { items: [{ title: 'SECRET-TITLE' }] })
    await call('daybook_create_tasks', { items: [{ title: 'SECRET-TITLE' }] })
    expect(env.ai.proposals.count({})).toEqual({ pending: 2 })
    expect(logger.dump()).not.toContain('SECRET-TITLE')
    expect(JSON.stringify(env.logs)).not.toContain('SECRET-TITLE')
  })
})
