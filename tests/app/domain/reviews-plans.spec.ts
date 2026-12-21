// 复盘与规划（需求 V-01 至 V-06、P-01 至 P-04、AT-17、AT-19、AT-20、AT-22、AT-23、AT-24；design-spec 10.6–10.9；
// testing-plan 3「reviews-plans」与 3.2 的补充用例）：真实的临时库，Host 换成截获 gen.start 的替身（FakeGenPort），
// 测试读它收到的提示词，再把 gen.event 推回去。

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GenerationProgress } from '../../../src/shared/app-api.ts'
import { RPC_ERROR } from '../../../src/shared/protocol.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { scopeKey } from '../../../src/shared/materials.ts'
import { parsePlanOutput } from '../../../src/shared/plan-output.ts'
import { parseReviewOutput } from '../../../src/shared/review-output.ts'
import { groupReviews } from '../../../src/app/renderer/main/reviews/review-model.ts'
import type { PlanPayload } from '../../../src/shared/prompts/plan.ts'
import type {
  ConfirmOutcome, Id, MaterialRequest, ModelMaterialPayload, PlanDetail, PlanOutput, PlanRequest, PreviewItem, ReviewDetail, Scope,
} from '../../../src/shared/types.ts'
import { B_MARKERS, MODEL, seed, startConversation, type Seed } from './ai/helpers.ts'
import { createGenEnv, materialsOf, reviewJson, USAGE, type GenEnv } from './gen/helpers.ts'
import { at, count, expectError, HOUR, MINUTE, SHANGHAI } from './helpers.ts'

let env: GenEnv
let data: Seed

beforeEach(() => {
  env = createGenEnv()
  data = seed(env)
})

afterEach(() => {
  env.close()
})

const projectScope = (): Scope => ({ kind: 'project', projectId: data.a.project })

function reviewRequest(scope: Scope = projectScope(), extra: Partial<MaterialRequest> = {}): MaterialRequest {
  return { scope, exclusions: [], excludeTypes: [], truncate: false, ...extra }
}

/** 复盘输出：引用了实际发送的记录、一条从没发给模型的乙的记录（无效）、一条没有来源的事实，统计里有一个数不符。 */
function reviewOutput(): Record<string, unknown> {
  return {
    goal: { text: '验证甲的方案', missing: false },
    facts: [
      { text: '评价标准还没定', sources: [data.a.entry] },
      { text: '项目层面有想法', sources: [data.a.projectEntry, data.b.entry] },
      { text: '没有来源的事实', sources: [] },
    ],
    practices: [{ text: '先定标准再实现', kind: 'observed', sources: [data.a.entry] }],
    explanations: [{ text: '计划块没有对应会话，原因未知', kind: 'unknown', sources: [] }],
    questions: [{ text: '最小对照的边界是什么？' }],
    nextSteps: [{ text: '明天先跑一个 30 分钟的对照' }, { text: '把评价标准写进任务说明' }, { text: '约导师聊一次' }],
    statsQuoted: [{ metric: 'entries.total', value: 2 }, { metric: 'sessions.count', value: 3 }],
  }
}

/** 记下全部业务对象的数量：失败、取消之后这些都不该变（AT-24「不创建对象」）。 */
function objectCounts(): Record<string, number> {
  const tables = ['reviews', 'review_versions', 'plans', 'plan_versions', 'proposals', 'tasks', 'time_blocks', 'entries', 'projects']
  return Object.fromEntries(tables.map(table => [table, count(env.db, table)]))
}

function lastProgress(): GenerationProgress | undefined {
  return env.progress.at(-1)
}

/** 生成一份复盘并结束，返回复盘详情。 */
async function generateReview(
  output: unknown = reviewOutput(),
  request: MaterialRequest = reviewRequest(),
  reviewId?: Id,
): Promise<ReviewDetail> {
  const { jobId } = await env.gen.reviews.generate(reviewId === undefined ? request : { ...request, reviewId })
  env.port.delta(jobId, 'streaming…')
  env.port.done(jobId, reviewJson(output))
  const done = lastProgress()
  if (done?.state !== 'done' || done.kind !== 'review') throw new Error(`generation did not finish: ${JSON.stringify(done)}`)
  return env.gen.reviews.get({ id: done.reviewId, versionId: done.versionId })
}

function expectNoProjectB(text: string): void {
  for (const marker of B_MARKERS) expect(text).not.toContain(marker)
  const ids = [data.b.project, data.b.task, data.b.block, data.b.session, data.b.entry, data.busy, data.inbox]
  for (const id of ids) expect(text).not.toContain(id)
}

// ───────────────────────────── 复盘：生成 ─────────────────────────────

describe('复盘的生成（V-01、V-02、10.7）', () => {
  it('提示词里只有所选范围的材料：乙的标题、正文、ID 和忙碌块都不在（AT-13 的复盘一侧）', async () => {
    await env.gen.reviews.generate(reviewRequest())
    const sent = env.port.last()
    expect(sent.purpose).toBe('daybook-review')
    expectNoProjectB(sent.system + sent.user)
    const payload = materialsOf(sent.user) as ModelMaterialPayload
    expect(payload.items.map(item => item.id).sort()).toEqual([
      data.a.project, data.a.task, data.a.task2, data.a.archivedTask, data.a.block, data.a.session, data.a.entry, data.a.projectEntry,
    ].sort())
    expect(payload.stats).toMatchObject({ tasks: { total: 3 }, blocks: { count: 1 }, sessions: { count: 1 }, entries: { total: 2 } })
    expect(sent.user).toContain('评价标准还没定')
    // 预览里排除的任务连带它的材料，标题和 ID 都不发（审查 SEC-03）
    await env.gen.reviews.generate(reviewRequest(projectScope(), { exclusions: [data.a.task2] }))
    const excluded = env.port.last()
    expect(excluded.user).not.toContain('甲任务二')
    expect(excluded.user).not.toContain(data.a.task2)
    expect((materialsOf(excluded.user) as ModelMaterialPayload).excludedCount).toBe(1)
  })

  it('醒来后第一次心跳之前生成：发出去的和快照里的时长都不带休眠，如实写的时长不被标不符（9.7、AT-11）', async () => {
    const session = env.s.sessions.start({ taskId: data.a.task2 })
    for (let i = 0; i < 40; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
    env.clock.now += 8 * HOUR
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    // 甲原有的 5 分钟加这次的 20 分钟
    const detail = await generateReview({
      goal: { text: '目标', missing: false }, facts: [{ text: '实际工作 25 分钟', sources: [session.id] }],
      practices: [], explanations: [], questions: [], nextSteps: [],
      statsQuoted: [{ metric: 'sessions.actualMinutes', value: 25 }],
    })
    expect((materialsOf(env.port.last().user) as ModelMaterialPayload).stats.sessions.actualMinutes).toBe(25)
    expect(detail.version.snapshot.stats.sessions.actualMinutes).toBe(25)
    expect(detail.version.check.statsMismatches).toEqual([])
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
  })

  it('成功：存为草稿版本（快照只存引用、原文、解析结果、引用与统计校验、用量、模型），出现在项目的时间线和复盘列表上', async () => {
    const detail = await generateReview()
    expect(detail.summary).toMatchObject({ status: 'draft', versionCount: 1, projectId: data.a.project, scopeLabel: '项目「项目甲」' })
    expect(detail.scope).toEqual(projectScope())
    const { version } = detail
    expect(version).toMatchObject({ versionNo: 1, model: MODEL, usage: USAGE, edits: {} })
    expect(version.output.facts.map(f => f.text)).toEqual(['评价标准还没定', '项目层面有想法', '没有来源的事实'])
    expect(version.check).toEqual({
      items: {
        'facts.1': { invalidSources: [data.b.entry], missingSources: false },
        'facts.2': { invalidSources: [], missingSources: true },
      },
      statsMismatches: [{ metric: 'sessions.count', quoted: 3, actual: 1 }],
      hasProblems: true,
    })
    // 快照只存引用：记录不带正文（D19）
    const snapshotText = JSON.stringify(version.snapshot)
    expect(snapshotText).not.toContain('评价标准还没定')
    expect(version.snapshot.items.find(ref => ref.id === data.a.task)).toMatchObject({ type: 'task', title: '甲任务一' })
    expect(detail.sources[data.a.entry]?.status).toBe('ok')
    const raw = env.db.prepare('SELECT raw_text FROM review_versions WHERE id = ?').get(version.id)?.['raw_text']
    expect(raw).toBe(reviewJson(reviewOutput()))
    expect(env.gen.reviews.list({}).map(r => r.id)).toEqual([detail.summary.id])
    expect(env.gen.reviews.list({ projectId: data.a.project }).map(r => r.id)).toEqual([detail.summary.id])
    expect(env.gen.reviews.list({ projectId: data.b.project })).toEqual([])
    expect(env.s.timeline.project({ id: data.a.project }).filter(item => item.kind === 'review')).toHaveLength(1)
    expect(env.emitted.some(kinds => kinds.includes('reviews'))).toBe(true)
  })

  it('复盘提示词里的范围标签不写被排除项目的名字；复盘自己的快照和列表上是完整标签（红线 4、D19）', async () => {
    const range: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project, data.b.project], includeInbox: false }
    const detail = await generateReview({ goal: { text: 'x', missing: false } }, reviewRequest(range, { exclusions: [data.b.project] }))
    const { user } = env.port.last()
    expect(user).not.toContain('B-NAME')
    expect((materialsOf(user) as ModelMaterialPayload).scopeLabel).toBe('2026-11-11 至 2026-11-11 · 项目甲、1 个已排除的项目')
    expect(detail.version.snapshot.scopeLabel).toBe('2026-11-11 至 2026-11-11 · 项目甲、项目乙 B-NAME')
    expect(detail.summary.scopeLabel).toBe('2026-11-11 至 2026-11-11 · 项目甲、项目乙 B-NAME')
    // 项目范围排除项目本身
    await env.gen.reviews.generate(reviewRequest(projectScope(), { exclusions: [data.a.project] }))
    expect((materialsOf(env.port.last().user) as ModelMaterialPayload).scopeLabel).toBe('项目「已排除的项目」')
    expect(env.port.last().user).not.toContain('项目甲')
  })

  it('日期范围勾了含无项目任务：材料和提示词里有这些任务；存下的范围带着这个字段，重新生成对得上（范围键）', async () => {
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } }).id
    const off: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    await env.gen.reviews.generate(reviewRequest(off))
    expect(env.port.last().user).not.toContain('杂事')
    const on: Scope = { ...off, includeNoProject: true }
    const output = { goal: { text: 'x', missing: false }, facts: [{ text: '做了杂事', sources: [looseEntry] }] }
    const detail = await generateReview(output, reviewRequest(on))
    expect(env.port.last().user).toContain('杂事的记录')
    expect(detail.scope).toEqual(on)
    expect(detail.version.snapshot.scope).toEqual(on)
    expect(detail.version.check.items['facts.0']).toBeUndefined()
    expect(detail.version.snapshot.items.map(ref => ref.id)).toEqual(expect.arrayContaining([loose, looseEntry]))
    expect(detail.summary.scopeLabel).toBe('2026-11-11 至 2026-11-11 · 项目甲、无项目任务')
    // 重新生成沿用同一个范围键；换成不含无项目任务的范围就不是这份复盘了
    const second = await generateReview(output, reviewRequest(on), detail.summary.id)
    expect(second.summary.versionCount).toBe(2)
    await expect(env.gen.reviews.generate({ ...reviewRequest(off), reviewId: detail.summary.id }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'reviewId' })
  })

  it('发送时不把范围外的排除项记进这个范围：面板取消勾选含无项目任务后留下的 ID 不写进不勾时的键', async () => {
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } }).id
    const off: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    await env.gen.reviews.generate(reviewRequest(off, { exclusions: [data.a.entry, looseEntry] }))
    const stored = env.db.prepare('SELECT scope_key, excluded_json FROM scope_memory').all()
      .map(row => ({ key: String(row.scope_key), excluded: JSON.parse(String(row.excluded_json)) as string[] }))
    expect(stored).toEqual([{ key: scopeKey(off), excluded: [data.a.entry] }])
  })

  it('勾上含无项目任务后生成：不勾时记住的排除项照样不发；发送只写这个范围自己的键，基础键不变', async () => {
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } })
    const off: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    const on: Scope = { ...off, includeNoProject: true }
    const memory = (): Array<{ key: string; excluded: string[] }> => env.db.prepare('SELECT scope_key, excluded_json FROM scope_memory ORDER BY scope_key')
      .all().map(row => ({ key: String(row.scope_key), excluded: JSON.parse(String(row.excluded_json)) as string[] }))

    await env.gen.reviews.generate(reviewRequest(off, { exclusions: [data.a.entry] }))
    expect(memory()).toEqual([{ key: scopeKey(off), excluded: [data.a.entry] }])

    await env.gen.reviews.generate(reviewRequest(on))
    const sent = env.port.last().user
    expect(sent).toContain('杂事的记录')
    expect(sent).not.toContain('评价标准还没定')
    expect(sent).not.toContain(data.a.entry)
    expect((materialsOf(sent) as ModelMaterialPayload).excludedCount).toBe(1)
    expect(memory()).toEqual([
      { key: scopeKey(off), excluded: [data.a.entry] },
      { key: scopeKey(on), excluded: [data.a.entry] },
    ])
  })

  it('预览里无项目任务的活动数量只给本地面板：不进提示词、载荷和快照（红线 4）', async () => {
    const loose = env.s.tasks.create({ title: '杂事 NO-PROJECT-MARK', description: '杂事的说明 NO-PROJECT-MARK' }).id
    env.s.blocks.create({
      kind: 'task', taskId: loose, title: '', startAt: at(SHANGHAI, '2026-11-11', '12:00'), endAt: at(SHANGHAI, '2026-11-11', '12:30'), note: '',
    })
    env.s.entries.create({ body: '杂事的记录 NO-PROJECT-MARK', target: { kind: 'task', id: loose } })
    const off: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    expect(env.ai.materials.preview(reviewRequest(off)).noProjectActivity).toEqual({ blocks: 1, sessions: 0, entries: 1 })

    const detail = await generateReview({ goal: { text: 'x', missing: false } }, reviewRequest(off))
    const sent = env.port.last()
    const payload = materialsOf(sent.user) as ModelMaterialPayload
    expect(payload).not.toHaveProperty('noProjectActivity')
    expect(detail.version.snapshot).not.toHaveProperty('noProjectActivity')
    expect(env.ai.materials.build(reviewRequest(off)).result.package).not.toHaveProperty('noProjectActivity')
    for (const text of [sent.system, sent.user, JSON.stringify(detail.version.snapshot)]) {
      expect(text).not.toContain('noProjectActivity')
      expect(text).not.toContain('NO-PROJECT-MARK')
    }
  })

  it('日期范围复盘出现在每个所选项目的时间线上；任务范围不能复盘', async () => {
    const range: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project, data.b.project], includeInbox: false }
    const detail = await generateReview({ goal: { text: 'x', missing: false } }, reviewRequest(range))
    expect(detail.summary.projectId).toBeNull()
    // 摘要带着覆盖的全部项目：筛选菜单的份数按它数，和这里列出的一致
    expect(detail.summary.projectIds.sort()).toEqual([data.a.project, data.b.project].sort())
    expect(env.gen.reviews.list({ projectId: data.a.project }).map(r => r.id)).toEqual([detail.summary.id])
    expect(env.gen.reviews.list({ projectId: data.b.project }).map(r => r.id)).toEqual([detail.summary.id])
    await expect(env.gen.reviews.generate(reviewRequest({ kind: 'task', taskId: data.a.task }))).rejects.toMatchObject({ code: 'daybook/scope/invalid' })
  })

  it('解析失败：什么都不存，原文留在生成任务里直到看过（D23）', async () => {
    const before = objectCounts()
    const { jobId } = await env.gen.reviews.generate(reviewRequest())
    env.port.done(jobId, '我觉得这个项目进展不错。')
    expect(lastProgress()).toEqual({ jobId, kind: 'review', state: 'parse-failed', raw: '我觉得这个项目进展不错。' })
    expect(objectCounts()).toEqual(before)
    expect(env.jobs.list()).toMatchObject([{ jobId, state: 'parse-failed', raw: '我觉得这个项目进展不错。' }])
    env.jobs.markSeen(jobId)
    expect(env.jobs.list()).toEqual([])
    // 日志只记失败的类别，不记原文
    expect(JSON.stringify(env.logs)).not.toContain('进展不错')
  })

  it('取消不保存部分结果；之后到达的结束事件也不落库', async () => {
    const before = objectCounts()
    const { jobId } = await env.gen.reviews.generate(reviewRequest())
    env.port.delta(jobId, '```json\n{"goal":')
    env.gen.reviews.cancel({ jobId })
    expect(env.port.cancels).toEqual([jobId])
    env.port.deliverLate({ jobId, type: 'done', text: reviewJson(reviewOutput()), usage: null, model: null })
    expect(objectCounts()).toEqual(before)
    expect(env.jobs.get(jobId)?.state).toBe('cancelled')
    // 规划的取消不会取消复盘的任务
    const second = await env.gen.reviews.generate(reviewRequest())
    env.gen.plans.cancel({ jobId: second.jobId })
    expect(env.jobs.get(second.jobId)?.state).toBe('streaming')
  })

  it('各类失败明确报错、不创建任何对象，范围的排除项照样记住（AT-24）', async () => {
    const before = objectCounts()
    const request = reviewRequest(projectScope(), { exclusions: [data.a.projectEntry] })
    // dsh 没有运行、选定的不在线：发出之前就报错
    env.port.offline = 'offline'
    await expect(env.gen.reviews.generate(request)).rejects.toMatchObject({ code: 'daybook/host/offline' })
    env.port.offline = 'target-offline'
    await expect(env.gen.reviews.generate(request)).rejects.toMatchObject({ code: 'daybook/host/target-offline' })
    env.port.offline = 'none'
    expect(env.port.starts).toHaveLength(0)
    // dsh 里没有模型：Host 拒绝 gen.start
    env.port.refuse = new RpcError(RPC_ERROR.business, { code: 'daybook/llm/no-model' })
    await expect(env.gen.reviews.generate(request)).rejects.toMatchObject({ info: { code: 'daybook/llm/no-model' } })
    // 鉴权失败、限流、超时、网络、没有返回内容：Host 推 error
    const codes = ['daybook/llm/auth', 'daybook/llm/rate-limit', 'daybook/llm/timeout', 'daybook/llm/network', 'daybook/llm/empty-response']
    for (const code of codes) {
      const { jobId } = await env.gen.reviews.generate(request)
      env.port.delta(jobId, '一半')
      env.port.error(jobId, code)
      expect(lastProgress()).toEqual({ jobId, kind: 'review', state: 'error', error: { code } })
    }
    // 输出达到长度上限：按截断失败，保留已收到的原文（审查 API G-1）
    const truncated = await env.gen.reviews.generate(request)
    env.port.delta(truncated.jobId, '```json\n{"goal":{"text":"写到一半')
    env.port.error(truncated.jobId, 'daybook/llm/truncated')
    expect(env.jobs.get(truncated.jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/llm/truncated' }, raw: '```json\n{"goal":{"text":"写到一半' })
    // 发起任务的 Host 中途断开：以「与 dsh 的连接已断开」失败（需求覆盖审查 17）
    const lost = await env.gen.reviews.generate(request)
    env.port.delta(lost.jobId, '一半')
    env.port.disconnect()
    expect(env.jobs.get(lost.jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/channel/closed' } })
    expect(objectCounts()).toEqual(before)
    // 不丢输入：这次的排除项记在范围上，下次预览自动带上
    expect(env.ai.materials.preview(reviewRequest()).rememberedExclusions).toBe(1)
  })

  it('超出预算：没选截取不能发；只有项目、任务、统计也超出时只能缩小范围', async () => {
    for (let i = 0; i < 40; i++) env.s.entries.create({ body: `甲的长记录 ${i} ${'过程'.repeat(150)}`, target: { kind: 'task', id: data.a.task } })
    env.budget.value = 3_000
    await expect(env.gen.reviews.generate(reviewRequest())).rejects.toMatchObject({ code: 'daybook/scope/over-budget' })
    const { jobId } = await env.gen.reviews.generate(reviewRequest(projectScope(), { truncate: true }))
    const payload = materialsOf(env.port.last().user) as ModelMaterialPayload
    expect(payload.truncatedCount).toBeGreaterThan(0)
    env.port.done(jobId, reviewJson({ goal: { text: 'x', missing: false } }))
    const done = lastProgress()
    if (done?.state !== 'done' || done.kind !== 'review') throw new Error('not done')
    const detail = env.gen.reviews.get({ id: done.reviewId })
    expect(detail.version.snapshot.truncated).toHaveLength(payload.truncatedCount)
    expect(detail.version.snapshot.budget.estimated).toBeLessThanOrEqual(3_000)
    env.budget.value = 100
    await expect(env.gen.reviews.generate(reviewRequest(projectScope(), { truncate: true }))).rejects.toMatchObject({ code: 'daybook/scope/base-over-budget' })
  })

  it('没有任何记录的范围：预览提前提示只能整理计划与统计（AT-17）', () => {
    const empty = env.s.projects.create({ name: '只有计划的项目' }).project.id
    const task = env.s.tasks.create({ title: '只计时', projectId: empty }).id
    env.s.blocks.create({ kind: 'task', taskId: task, title: '', startAt: at(SHANGHAI, '2026-11-12', '09:00'), endAt: at(SHANGHAI, '2026-11-12', '10:00'), note: '' })
    expect(env.gen.materials.preview(reviewRequest({ kind: 'project', projectId: empty })).noEntries).toBe(true)
    expect(env.gen.materials.preview(reviewRequest()).noEntries).toBe(false)
  })

  it('生成在途时记录、日历、任务照常写入（「生成期间不阻塞」），之后结果照常落库', async () => {
    const { jobId } = await env.gen.reviews.generate(reviewRequest())
    env.port.delta(jobId, '```json')
    const entry = env.s.entries.create({ body: '生成期间的记录', target: { kind: 'task', id: data.a.task } })
    const block = env.s.blocks.create({ kind: 'routine', taskId: null, title: '临时会议', startAt: at(SHANGHAI, '2026-11-12', '09:00'), endAt: at(SHANGHAI, '2026-11-12', '10:00'), note: '' })
    env.s.tasks.update({ id: data.a.task2, description: '生成期间改的说明' })
    expect(env.s.entries.get({ id: entry.id }).entry.body).toBe('生成期间的记录')
    expect(env.s.blocks.get({ id: block.id }).block.block.title).toBe('临时会议')
    env.port.done(jobId, reviewJson(reviewOutput()))
    expect(lastProgress()).toMatchObject({ jobId, state: 'done' })
    // 快照是发送时的：生成期间新写的记录不在里面
    const done = lastProgress()
    if (done?.state !== 'done' || done.kind !== 'review') throw new Error('not done')
    expect(env.gen.reviews.get({ id: done.reviewId }).version.snapshot.items.map(ref => ref.id)).not.toContain(entry.id)
  })

  it('重新生成期间复盘被删了：结果不让它复活，任务以「不存在」失败', async () => {
    const detail = await generateReview()
    const { jobId } = await env.gen.reviews.generate({ ...reviewRequest(), reviewId: detail.summary.id })
    env.gen.reviews.remove({ id: detail.summary.id, rejectPending: false })
    env.port.done(jobId, reviewJson(reviewOutput()))
    expect(env.jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/not-found' } })
    expect(count(env.db, 'reviews')).toBe(0)
    // 范围变了的重新生成不成立
    const again = await generateReview()
    await expect(env.gen.reviews.generate({ ...reviewRequest({ kind: 'project', projectId: data.b.project }), reviewId: again.summary.id }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'reviewId' })
  })

  it('生成期间数据库被换掉（恢复、清除）：结果不写进去，任务以数据不可用失败', async () => {
    const { jobId } = await env.gen.reviews.generate(reviewRequest())
    env.db.close()
    env.port.done(jobId, reviewJson(reviewOutput()))
    expect(env.jobs.get(jobId)).toMatchObject({ state: 'error', error: { code: 'daybook/db/unavailable' } })
  })
})

// ───────────────────────────── 复盘：草稿管理 ─────────────────────────────

describe('复盘的草稿管理（V-04、AT-19）', () => {
  it('编辑留下模型原文；改回原文就去掉「已编辑」；序号不在范围内报参数错误', async () => {
    const detail = await generateReview()
    const versionId = detail.version.id
    env.clock.now += MINUTE
    const edited = env.gen.reviews.editItem({ versionId, section: 'facts', index: 0, text: '评价标准还没定（用户改过）' })
    expect(edited.version.edits).toEqual({ 'facts.0': { text: '评价标准还没定（用户改过）', original: '评价标准还没定', editedAt: env.clock.now } })
    // 解析结果本身不改
    expect(edited.version.output.facts[0]?.text).toBe('评价标准还没定')
    const goal = env.gen.reviews.editItem({ versionId, section: 'goal', index: 0, text: '新的目标\u0000说明' })
    expect(goal.version.edits['goal.0']).toMatchObject({ text: '新的目标说明', original: '验证甲的方案' })
    const reverted = env.gen.reviews.editItem({ versionId, section: 'facts', index: 0, text: '评价标准还没定' })
    expect(Object.keys(reverted.version.edits)).toEqual(['goal.0'])
    expect(env.gen.reviews.get({ id: detail.summary.id }).version.edits).toEqual(reverted.version.edits)
    expectError(() => env.gen.reviews.editItem({ versionId, section: 'facts', index: 9, text: 'x' }), 'daybook/invalid-params', 'index')
    expectError(() => env.gen.reviews.editItem({ versionId, section: 'goal', index: 1, text: 'x' }), 'daybook/invalid-params', 'index')
    // 超过 20000 字报 review/too-long（界面说明上限），不报 invalid-params（text）；已有的编辑不变
    expectError(() => env.gen.reviews.editItem({ versionId, section: 'goal', index: 0, text: '长'.repeat(20_001) }), 'daybook/review/too-long')
    expect(env.gen.reviews.get({ id: detail.summary.id }).version.edits).toEqual(reverted.version.edits)
    expect(env.gen.reviews.editItem({ versionId, section: 'goal', index: 0, text: '长'.repeat(20_000) }).version.edits['goal.0']?.text).toHaveLength(20_000)
    expectError(() => env.gen.reviews.editItem({ versionId, section: 'nope' as 'goal', index: 0, text: 'x' }), 'daybook/invalid-params', 'section')
  })

  it('重新生成产生新版本，旧版本连同编辑保留、可切换；保存后再重新生成回到草稿', async () => {
    const first = await generateReview()
    env.gen.reviews.editItem({ versionId: first.version.id, section: 'questions', index: 0, text: '用户改过的问题' })
    const saved = env.gen.reviews.save({ id: first.summary.id })
    expect(saved.summary.status).toBe('saved')
    env.clock.now += HOUR
    const second = await generateReview({ ...reviewOutput(), questions: [{ text: '新一版的问题' }] }, reviewRequest(), first.summary.id)
    expect(second.summary).toMatchObject({ id: first.summary.id, status: 'draft', versionCount: 2 })
    expect(second.versions.map(item => item.versionNo)).toEqual([1, 2])
    expect(second.version).toMatchObject({ versionNo: 2, edits: {} })
    const old = env.gen.reviews.get({ id: first.summary.id, versionId: first.version.id })
    expect(old.version.edits['questions.0']).toMatchObject({ text: '用户改过的问题', original: '最小对照的边界是什么？' })
    expect(env.gen.reviews.get({ id: first.summary.id }).version.id).toBe(second.version.id)
    expect(env.gen.reviews.list({}).map(item => item.versionCount)).toEqual([2])
    // 版本不属于这份复盘
    const other = await generateReview()
    expectError(() => env.gen.reviews.get({ id: first.summary.id, versionId: other.version.id }), 'daybook/not-found')
  })

  it('快照另存用户发送时逐条排除的 ID：连带排除和整类排除不在里面，重新生成预填不会把它们记进范围记忆（审查 #136）', async () => {
    const memory = (): string[] => env.db.prepare('SELECT excluded_json FROM scope_memory').all()
      .flatMap(row => JSON.parse(String(row.excluded_json)) as string[])
    const first = await generateReview(reviewOutput(), reviewRequest(projectScope(), { exclusions: [data.a.task2], excludeTypes: ['entry'] }))
    // 快照的 excluded 里有连带的块、会话和整类排除的记录；用户自己逐条排除的只有任务二
    expect(first.version.snapshot.excluded.length).toBeGreaterThan(1)
    expect(first.version.snapshot.requestedExclusions).toEqual([data.a.task2])
    expect(memory()).toEqual([data.a.task2])
    // 重新生成时界面预填 requestedExclusions：记忆里不会多出连带的条目
    const prefilled = first.version.snapshot.requestedExclusions ?? []
    const second = await generateReview(reviewOutput(), reviewRequest(projectScope(), { exclusions: prefilled }), first.summary.id)
    expect(memory()).toEqual([data.a.task2])
    expect(second.version.snapshot.requestedExclusions).toEqual([data.a.task2])
  })

  it('来源状态按快照的更新时间比对：改过的记录「已修改」，删掉的「已删除」（AT-19）', async () => {
    const detail = await generateReview()
    env.clock.now += MINUTE
    env.s.entries.update({ id: data.a.entry, body: '改过的记录' })
    const removed = env.s.entries.remove({ id: data.a.projectEntry })
    expect(removed.referencedBy.reviews).toBe(1)
    const after = env.gen.reviews.get({ id: detail.summary.id })
    expect(after.sources[data.a.entry]?.status).toBe('modified')
    expect(after.sources[data.a.projectEntry]?.status).toBe('deleted')
    expect(after.sources[data.a.task]?.status).toBe('ok')
    // 旧复盘不被静默重新解释：校验结果和输出原样
    expect(after.version.check).toEqual(detail.version.check)
    expect(after.version.output).toEqual(detail.version.output)
  })

  it('时间块未改直接保存时复盘和对话来源仍正常，改备注后才标已修改', async () => {
    const block = env.s.blocks.get({ id: data.a.block }).block.block
    const { kind, taskId, title, startAt, endAt, note } = block
    const draft = { kind, taskId, title, startAt, endAt, note }
    const review = await generateReview()
    const { conversationId } = await startConversation(env, projectScope())
    const statuses = () => [
      env.gen.reviews.get({ id: review.summary.id }).sources[block.id]?.status,
      env.ai.conversations.get({ id: conversationId }).sources.find(source => source.ref.id === block.id)?.status,
    ]
    expect(statuses()).toEqual(['ok', 'ok'])

    env.clock.now += MINUTE
    const unchanged = env.s.blocks.update(block.id, draft)
    expect(statuses()).toEqual(['ok', 'ok'])
    expect(unchanged).toEqual(block)

    const changed = env.s.blocks.update(block.id, { ...draft, note: '新备注' })
    expect(changed.updatedAt).toBe(env.clock.now)
    expect(statuses()).toEqual(['modified', 'modified'])
    expect(env.s.blocks.get({ id: block.id }).changes).toEqual([])
  })

  it('删除：可以同时拒绝它产生的待确认建议；从它保留的认识显示「来源已删除」', async () => {
    const detail = await generateReview()
    const insight = env.gen.reviews.proposeNextStep({ versionId: detail.version.id, index: 1, as: 'insight' }).view
    const task = env.gen.reviews.proposeNextStep({ versionId: detail.version.id, index: 0, as: 'task' }).view
    const outcome = env.ai.proposals.confirm({ items: [{ id: insight.proposal.id }] })[0]
    expect(outcome?.ok).toBe(true)
    env.gen.reviews.remove({ id: detail.summary.id, rejectPending: true })
    expect(count(env.db, 'reviews')).toBe(0)
    expect(count(env.db, 'review_versions')).toBe(0)
    expect(env.ai.proposals.find(task.proposal.id)?.status).toBe('rejected')
    const entryId = outcome?.ok === true ? outcome.result[0]?.id ?? '' : ''
    expect(env.s.entries.get({ id: entryId })).toMatchObject({ entry: { sourceKind: 'review_insight', sourceRef: detail.summary.id }, sourceDeleted: true })
    expect(env.ai.proposals.list({ tab: 'processed' }).find(view => view.proposal.id === insight.proposal.id)?.originDeleted).toBe(true)
    expectError(() => env.gen.reviews.remove({ id: detail.summary.id, rejectPending: false }), 'daybook/not-found')
  })
})

// ───────────────────────────── 复盘：下一步与导出 ─────────────────────────────

describe('复盘的下一步承接（V-05、AT-20）与导出（V-06）', () => {
  it('「作为任务」「保留为认识」生成待确认建议，确定的幂等键，同一次点击返回同一条；三条只选一条只创建一个对象', async () => {
    const detail = await generateReview()
    const versionId = detail.version.id
    const before = { tasks: count(env.db, 'tasks'), entries: count(env.db, 'entries') }
    const changes = env.changes.count
    const task = env.gen.reviews.proposeNextStep({ versionId, index: 0, as: 'task' }).view
    expect(task).toMatchObject({
      proposal: {
        kind: 'create_task', origin: 'review', originId: detail.summary.id, status: 'pending',
        data: { kind: 'create_task', fields: { title: '明天先跑一个 30 分钟的对照', projectId: data.a.project } },
      },
      flags: [],
      originLabel: '项目「项目甲」',
    })
    expect(env.changes.count).toBe(changes + 1)
    const key = env.db.prepare('SELECT idempotency_key FROM proposals WHERE id = ?').get(task.proposal.id)?.['idempotency_key']
    expect(key).toBe(`review:${versionId}:0:task`)
    expect(env.gen.reviews.proposeNextStep({ versionId, index: 0, as: 'task' }).view.proposal.id).toBe(task.proposal.id)
    const insight = env.gen.reviews.proposeNextStep({ versionId, index: 0, as: 'insight' }).view
    expect(insight.proposal).toMatchObject({ kind: 'save_entry', data: { fields: { body: '明天先跑一个 30 分钟的对照', target: { kind: 'project', id: data.a.project } } } })
    expect(insight.proposal.id).not.toBe(task.proposal.id)
    // 待确认页里能看到（来源是复盘），不像规划那样只在自己的页面上
    expect(env.ai.proposals.list({ tab: 'pending' }).map(view => view.proposal.id).sort()).toEqual([task.proposal.id, insight.proposal.id].sort())
    // 未选择的不入库：只确认一条，只创建一个对象
    env.ai.proposals.confirm({ items: [{ id: task.proposal.id }] })
    expect({ tasks: count(env.db, 'tasks'), entries: count(env.db, 'entries') }).toEqual({ tasks: before.tasks + 1, entries: before.entries })
    const created = env.ai.proposals.find(task.proposal.id)
    expect(created?.status).toBe('created')
    expect(env.s.tasks.detail({ id: created?.result?.[0]?.id ?? '' }).item.task).toMatchObject({ source: 'ai', proposalId: task.proposal.id })
    // 编辑过的下一步用编辑后的文字
    env.gen.reviews.editItem({ versionId, section: 'nextSteps', index: 2, text: '约导师下周聊一次\n顺便带上对照结果' })
    const edited = env.gen.reviews.proposeNextStep({ versionId, index: 2, as: 'task' }).view
    expect(edited.proposal.data).toMatchObject({ fields: { title: '约导师下周聊一次', description: '约导师下周聊一次\n顺便带上对照结果' } })
    expectError(() => env.gen.reviews.proposeNextStep({ versionId, index: 7, as: 'task' }), 'daybook/invalid-params', 'index')
  })

  it('复盘详情带着各条下一步转成的建议的状态；再点返回原来那一条并说明不是新建的，被拒绝的也不另建', async () => {
    const detail = await generateReview()
    const versionId = detail.version.id
    expect(env.gen.reviews.get({ id: detail.summary.id }).nextSteps).toEqual({})
    const task = env.gen.reviews.proposeNextStep({ versionId, index: 0, as: 'task' })
    expect(task.created).toBe(true)
    env.gen.reviews.proposeNextStep({ versionId, index: 1, as: 'insight' })
    expect(env.gen.reviews.get({ id: detail.summary.id }).nextSteps).toEqual({ '0:task': 'pending', '1:entry': 'pending' })
    env.ai.proposals.reject({ ids: [task.view.proposal.id] })
    expect(env.gen.reviews.get({ id: detail.summary.id }).nextSteps).toEqual({ '0:task': 'rejected', '1:entry': 'pending' })
    const again = env.gen.reviews.proposeNextStep({ versionId, index: 0, as: 'task' })
    expect(again.created).toBe(false)
    expect(again.view.proposal).toMatchObject({ id: task.view.proposal.id, status: 'rejected' })
    expect(count(env.db, 'proposals')).toBe(2)
    env.ai.proposals.confirm({ items: [{ id: env.ai.proposals.list({ tab: 'pending' })[0]?.proposal.id ?? '' }] })
    expect(env.gen.reviews.get({ id: detail.summary.id }).nextSteps['1:entry']).toBe('created')
  })

  it('多项目的日期范围复盘：下一步默认不挂项目、认识存到收件箱（用户确认前可以改）', async () => {
    const range: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project, data.b.project], includeInbox: false }
    const detail = await generateReview({ nextSteps: [{ text: '下周排一次对照' }] }, reviewRequest(range))
    const task = env.gen.reviews.proposeNextStep({ versionId: detail.version.id, index: 0, as: 'task' }).view
    const insight = env.gen.reviews.proposeNextStep({ versionId: detail.version.id, index: 0, as: 'insight' }).view
    expect(task.proposal.data).toMatchObject({ fields: { projectId: null } })
    expect(insight.proposal.data).toMatchObject({ fields: { target: { kind: 'inbox' } } })
  })

  it('导出 Markdown 可以指定版本：复盘页停在旧版本时导出的是那一版；批量导出、别的复盘的版本被拒绝', async () => {
    const first = await generateReview({ goal: { text: '第一版目标', missing: false } })
    const second = await generateReview({ goal: { text: '第二版目标', missing: false } }, reviewRequest(), first.summary.id)
    expect(second.version.id).not.toBe(first.version.id)
    const path = join(env.dir, 'old.md')
    env.savePath.value = path
    await env.gen.reviews.exportMarkdown({ reviewIds: [first.summary.id], versionId: first.version.id })
    expect(readFileSync(path, 'utf8')).toContain('第一版目标')
    // 不带 versionId 仍是当前（最新）版本
    await env.gen.reviews.exportMarkdown({ reviewIds: [first.summary.id] })
    expect(readFileSync(path, 'utf8')).toContain('第二版目标')
    await expect(env.gen.reviews.exportMarkdown({ projectId: data.a.project, versionId: first.version.id })).rejects.toMatchObject({ code: 'daybook/invalid-params' })
    const other = await generateReview({ goal: { text: '另一份', missing: false } })
    await expect(env.gen.reviews.exportMarkdown({ reviewIds: [other.summary.id], versionId: first.version.id })).rejects.toMatchObject({ code: 'daybook/not-found' })
  })

  it('导出 Markdown：先经保存对话框，文件 0600，有范围、各部分和来源列表，不重复记录正文；取消时不写文件', async () => {
    const detail = await generateReview()
    env.gen.reviews.editItem({ versionId: detail.version.id, section: 'facts', index: 0, text: '用户改过的事实' })
    expect(await env.gen.reviews.exportMarkdown({ reviewIds: [detail.summary.id] })).toEqual({ path: null })
    expect(env.saves).toEqual([{
      title: '导出复盘',
      message: '复盘可能含敏感工作内容，请妥善保存导出的文件。',
      defaultName: 'daybook-review-2026-11-11.md',
      filterName: 'Markdown 文本',
    }])
    const path = join(env.dir, 'review.md')
    env.savePath.value = path
    expect(await env.gen.reviews.exportMarkdown({ reviewIds: [detail.summary.id] })).toEqual({ path })
    const text = readFileSync(path, 'utf8')
    expect(text).toContain('# 复盘 · 项目「项目甲」')
    expect(text).toContain('## 事实回顾')
    expect(text).toContain('用户改过的事实')
    expect(text).toContain('## 来源')
    // 来源列表只有类型、时间（或标题），不重复记录正文；没发给模型的乙的记录没有任何内容
    expect(text).not.toContain('评价标准还没定（')
    expect(text).not.toContain('甲项目层面的想法')
    expectNoProjectB(text.replace(data.b.entry, ''))
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)

    // 按项目批量：每份复盘一段
    await generateReview({ goal: { text: '第二份', missing: false } })
    env.savePath.value = join(env.dir, 'batch.md')
    await env.gen.reviews.exportMarkdown({ projectId: data.a.project })
    expect(env.saves.at(-1)?.defaultName).toBe('daybook-reviews-2026-11-11.md')
    expect(readFileSync(join(env.dir, 'batch.md'), 'utf8').split('\n---\n')).toHaveLength(2)
    await expect(env.gen.reviews.exportMarkdown({ projectId: data.b.project })).rejects.toMatchObject({ code: 'daybook/not-found' })
    await expect(env.gen.reviews.exportMarkdown({})).rejects.toMatchObject({ code: 'daybook/invalid-params' })
    env.savePath.value = join(env.dir, 'missing-dir', 'x.md')
    await expect(env.gen.reviews.exportMarkdown({ reviewIds: [detail.summary.id] })).rejects.toMatchObject({ code: 'daybook/export/write-failed' })
  })

  it('删除确认框的复盘引用数和复盘页一致：只算正文引用过的，发送了没引用的不算（审查 S3-data-3）', async () => {
    const uncited = env.s.entries.create({ body: '发送了但模型没引用', target: { kind: 'task', id: data.a.task } })
    const detail = await generateReview({
      goal: { text: '验证', missing: false },
      facts: [{ text: '评价标准还没定', sources: [data.a.entry] }],
    })
    expect(detail.version.snapshot.items.map(item => item.id)).toEqual(expect.arrayContaining([data.a.entry, uncited.id]))
    expect(env.s.entries.references({ id: data.a.entry }).reviews).toBe(1)
    expect(env.s.entries.references({ id: uncited.id }).reviews).toBe(0)

    expect(env.s.entries.remove({ id: uncited.id }).referencedBy.reviews).toBe(0)
    const afterUncited = env.gen.reviews.get({ id: detail.summary.id })
    expect(afterUncited.version.output.facts.flatMap(fact => fact.sources)).not.toContain(uncited.id)

    expect(env.s.entries.remove({ id: data.a.entry }).referencedBy.reviews).toBe(1)
    expect(env.gen.reviews.get({ id: detail.summary.id }).sources[data.a.entry]?.status).toBe('deleted')
  })

  it('按项目导出只含这个项目范围的复盘：选中甲、乙的日期范围复盘不进甲的文件，份数和列表分组一致（审查 S4-ai-ui-2）', async () => {
    const goal = (text: string): Record<string, unknown> => ({ goal: { text, missing: false } })
    await generateReview(goal('甲的第一份复盘'))
    env.clock.now += MINUTE
    const range: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project, data.b.project], includeInbox: false }
    const mixed = await generateReview(
      { ...goal('甲乙一起的日期范围复盘'), facts: [{ text: '乙项目的细节', sources: [data.b.entry] }] },
      reviewRequest(range),
    )
    env.clock.now += MINUTE
    await generateReview(goal('甲的第二份复盘'))

    // 时间线的口径里日期范围复盘也算甲的；列表分组和确认框的份数不算
    expect(env.gen.reviews.list({ projectId: data.a.project }).map(review => review.id)).toContain(mixed.summary.id)
    const groups = groupReviews(env.gen.reviews.list({}))
    const groupA = groups.find(group => group.projectId === data.a.project)
    expect(groupA?.reviews).toHaveLength(2)

    const path = join(env.dir, 'project-a.md')
    env.savePath.value = path
    expect(await env.gen.reviews.exportMarkdown({ projectId: data.a.project })).toEqual({ path })
    const text = readFileSync(path, 'utf8')
    expect(text.split('\n---\n')).toHaveLength(groupA?.reviews.length ?? 0)
    expect(text).not.toContain('甲乙一起的日期范围复盘')
    expect(text).not.toContain('乙项目的细节')
    expectNoProjectB(text)
    // 顺序和原来一样，旧的在前
    expect(text.indexOf('甲的第一份复盘')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('甲的第一份复盘')).toBeLessThan(text.indexOf('甲的第二份复盘'))
    expect(env.saves.at(-1)?.defaultName).toBe('daybook-reviews-2026-11-11.md')

    // 乙只被日期范围复盘选中：列表里没有乙的分组，按项目导出也没有东西可导
    expect(groups.find(group => group.projectId === data.b.project)).toBeUndefined()
    await expect(env.gen.reviews.exportMarkdown({ projectId: data.b.project })).rejects.toMatchObject({ code: 'daybook/not-found' })
    // 这份复盘本身照常能单独导出
    env.savePath.value = join(env.dir, 'mixed.md')
    await env.gen.reviews.exportMarkdown({ reviewIds: [mixed.summary.id] })
    expect(readFileSync(join(env.dir, 'mixed.md'), 'utf8')).toContain('甲乙一起的日期范围复盘')
  })
})

// ───────────────────────────── 规划 ─────────────────────────────

const DAY = '2026-11-12'

function planRequest(extra: Partial<PlanRequest> = {}): PlanRequest {
  return {
    horizon: 'day',
    startDate: DAY,
    windows: [{ date: DAY, start: '09:00', end: '12:00' }, { date: DAY, start: '14:00', end: '18:00' }],
    taskIds: [data.a.task, data.a.task2],
    includeEntries: false,
    exclusions: [],
    truncate: false,
    ...extra,
  }
}

interface PlanSeed {
  /** 乙的任务（未选）在规划那天的块：只发起止。 */
  otherBlock: Id
  /** 忙碌块：只发起止。 */
  busy: Id
  /** 所选任务在规划那天的块：带任务标题。 */
  ownBlock: Id
}

function seedPlanDay(): PlanSeed {
  const t = (time: string): number => at(SHANGHAI, DAY, time)
  return {
    otherBlock: env.s.blocks.create({ kind: 'task', taskId: data.b.task, title: '', startAt: t('10:00'), endAt: t('10:30'), note: '' }).id,
    busy: env.s.blocks.create({ kind: 'routine', taskId: null, title: '客户会议 B-MEETING', startAt: t('15:00'), endAt: t('16:00'), note: '' }).id,
    ownBlock: env.s.blocks.create({ kind: 'task', taskId: data.a.task, title: '', startAt: t('16:30'), endAt: t('17:00'), note: '' }).id,
  }
}

/** 规划输出：一条与乙的块重叠、一条正常、一条引用新任务、一条在窗口外。 */
function planOutput(): Record<string, unknown> {
  return {
    blocks: [
      { taskId: data.a.task, newTaskIndex: -1, start: `${DAY}T09:30`, end: `${DAY}T11:00`, reason: '截止前先做', assumptions: ['预计 90 分钟'], sources: [] },
      { taskId: data.a.task2, newTaskIndex: -1, start: `${DAY}T14:00`, end: `${DAY}T15:00`, reason: '下午整块时间', assumptions: [], sources: [] },
      { taskId: null, newTaskIndex: 0, start: `${DAY}T11:00`, end: `${DAY}T12:00`, reason: '先把标准写下来', assumptions: [], sources: [] },
      { taskId: data.a.task2, newTaskIndex: -1, start: `${DAY}T19:00`, end: `${DAY}T20:00`, reason: '晚上补', assumptions: [], sources: [] },
    ],
    newTasks: [{ title: '整理评价标准', estimateMinutes: 60, reason: '拆出来单独做' }],
    unscheduled: [{ taskId: data.a.task2, title: '甲任务二', reason: '没有预计投入' }],
    assumptions: ['只安排工作日'],
  }
}

function planJson(output: unknown = planOutput()): string {
  return `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``
}

async function generatePlan(
  request: PlanRequest = planRequest(),
  output: unknown = planOutput(),
  extra: { planId?: Id; note?: string; baseVersionId?: Id } = {},
): Promise<PlanDetail> {
  const { jobId } = await env.gen.plans.generate({ request, ...extra })
  env.port.done(jobId, planJson(output))
  const done = lastProgress()
  if (done?.state !== 'done' || done.kind !== 'plan') throw new Error(`generation did not finish: ${JSON.stringify(done)}`)
  return env.gen.plans.get({ id: done.planId, versionId: done.versionId })
}

function issueCodes(detail: PlanDetail, index: number): { errors: string[]; warnings: string[] } {
  const check = detail.version.checks[index]
  return { errors: check?.errors.map(e => e.code) ?? [], warnings: check?.warnings.map(w => w.code) ?? [] }
}

describe('规划的预览与生成（P-01、P-02、10.8）', () => {
  it('在预览后跨过午夜：旧的单日新建请求不发给模型', async () => {
    const request = planRequest({ horizon: 'day', startDate: DAY, windows: [{ date: DAY, start: '09:30', end: '12:00' }] })
    env.clock.now = at(SHANGHAI, DAY, '23:59')
    expect(env.gen.plans.preview({ request }).scopeLabel).toBeTruthy()
    env.clock.now += 2 * MINUTE

    await expect(env.gen.plans.generate({ request })).rejects.toMatchObject({ code: 'daybook/plan/past-date' })
    expect(env.port.starts).toEqual([])
  })

  it('为今天做规划：发给模型的窗口把已经过去的部分截掉（起点取整到 15 分钟），其他日子的窗口原样（审查 #164）', async () => {
    seedPlanDay()
    const TODAY = '2026-11-11'
    env.clock.now = at(SHANGHAI, TODAY, '14:07')
    const windows = [
      { date: TODAY, start: '09:00', end: '12:00' },
      { date: TODAY, start: '13:00', end: '14:10' },
      { date: TODAY, start: '14:00', end: '18:00' },
      { date: TODAY, start: '20:00', end: '24:00' },
      { date: DAY, start: '09:00', end: '12:00' },
    ]
    const request = planRequest({ horizon: 'next7', startDate: TODAY, windows })
    const detail = await generatePlan(request)
    const payload = materialsOf(env.port.last().user) as PlanPayload
    expect(payload.windows).toEqual([
      { date: TODAY, start: '14:15', end: '18:00' },
      { date: TODAY, start: '20:00', end: '24:00' },
      { date: DAY, start: '09:00', end: '12:00' },
    ])
    // 请求里存的是用户填的窗口，不动它
    expect(detail.version.request.windows).toEqual(windows)
  })

  it('提示词只有所选任务；所选任务的块带标题，未选任务的块和忙碌块只有起止（D16）；不含乙的任何文字', async () => {
    const day = seedPlanDay()
    await env.gen.plans.generate({ request: planRequest() })
    const sent = env.port.last()
    expect(sent.purpose).toBe('daybook-plan')
    expectNoProjectB(sent.system + sent.user)
    for (const id of [day.otherBlock, day.busy, day.ownBlock]) expect(sent.user).not.toContain(id)
    const payload = materialsOf(sent.user) as PlanPayload
    expect(payload).toMatchObject({ today: '2026-11-11', timeZone: SHANGHAI, horizon: { from: DAY, to: DAY }, notes: [], excludedCount: 0, truncatedCount: 0 })
    expect(payload.tasks).toEqual([
      { id: data.a.task, title: '甲任务一', project: '项目甲', status: 'todo', dueDate: null, estimateMinutes: null, description: '甲任务的说明' },
      { id: data.a.task2, title: '甲任务二', project: '项目甲', status: 'todo', dueDate: null, estimateMinutes: null },
    ])
    expect(payload.existingBlocks).toEqual([
      { start: `${DAY}T10:00`, end: `${DAY}T10:30`, busy: true },
      { start: `${DAY}T15:00`, end: `${DAY}T16:00`, busy: true },
      { start: `${DAY}T16:30`, end: `${DAY}T17:00`, taskId: data.a.task, taskTitle: '甲任务一' },
    ])
    expect(payload.windows).toEqual(planRequest().windows)
    // 没选的甲的任务（已归档的旧任务）也一样不发
    expect(sent.user).not.toContain('甲的旧任务')
    expect(sent.user).not.toContain(data.a.archivedTask)
  })

  it('预览：所选任务（说明可单独排除）、已有安排的数量和形式（未选的不带标题）、勾选时的记录；排除的说明不发', async () => {
    seedPlanDay()
    const preview = env.gen.plans.preview({ request: planRequest({ includeEntries: true, exclusions: [data.a.task] }) })
    const group = (type: string): PreviewItem[] => preview.groups.find(g => g.type === type)?.items ?? []
    expect(group('task').map(item => [item.label, item.excluded])).toEqual([['甲任务一', true], ['甲任务二', false]])
    // 每组写明排除意味着什么（红线 4）：任务只排除说明，已有安排不能排除，记录整条排除
    expect(preview.groups.map(g => [g.type, g.exclusion ?? 'item'])).toEqual([
      ['project', 'item'], ['task', 'description'], ['block', 'none'], ['session', 'item'], ['entry', 'item'],
    ])
    expect(group('block')).toHaveLength(3)
    expect(group('block').map(item => item.label)).toEqual([`${DAY} 10:00–10:30`, `${DAY} 15:00–16:00`, `${DAY} 16:30–17:00 甲任务一`])
    expect(group('block')[0]?.excerpt).toBe('已有安排（只发送起止时间，不发送标题）')
    expect(JSON.stringify(preview)).not.toContain('B-MEETING')
    expect(group('entry').map(item => item.excerpt)).toEqual(['甲的记录：评价标准还没定'])
    expect(preview).toMatchObject({ scopeLabel: `${DAY} 的规划`, overBudget: false, noEntries: false, rememberedExclusions: 0 })
    // 没有窗口、没有任务时预览照常给出（生成时才拒绝）
    expect(env.gen.plans.preview({ request: planRequest({ windows: [], taskIds: [] }) }).groups.find(g => g.type === 'task')?.items).toEqual([])

    await env.gen.plans.generate({ request: planRequest({ includeEntries: true, exclusions: [data.a.task] }) })
    const payload = materialsOf(env.port.last().user) as PlanPayload
    expect(payload.tasks[0]?.description).toBeUndefined()
    expect(payload.notes.map(note => note.id)).toEqual([data.a.entry])
    expect(env.port.last().user).not.toContain('甲任务的说明')
  })

  it('没有窗口、没有任务不能生成；窗口不在规划的日期里或起止颠倒是参数错误；任务不存在报不存在', async () => {
    await expect(env.gen.plans.generate({ request: planRequest({ windows: [] }) })).rejects.toMatchObject({ code: 'daybook/plan/no-windows' })
    await expect(env.gen.plans.generate({ request: planRequest({ taskIds: [] }) })).rejects.toMatchObject({ code: 'daybook/plan/no-tasks' })
    await expect(env.gen.plans.generate({ request: planRequest({ windows: [{ date: '2026-11-13', start: '09:00', end: '10:00' }] }) }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'request.windows[0].date' })
    await expect(env.gen.plans.generate({ request: planRequest({ windows: [{ date: DAY, start: '10:00', end: '09:00' }] }) }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'request.windows[0].end' })
    await expect(env.gen.plans.generate({ request: planRequest({ taskIds: [`tsk_${'9'.repeat(32)}`] }) })).rejects.toMatchObject({ code: 'daybook/not-found' })
    expect(env.port.starts).toHaveLength(0)
    // 未来七天：窗口可以落在七天里的任何一天
    await env.gen.plans.generate({ request: planRequest({ horizon: 'next7', windows: [{ date: '2026-11-18', start: '09:00', end: '10:00' }] }) })
    expect((materialsOf(env.port.last().user) as PlanPayload).horizon).toEqual({ from: DAY, to: '2026-11-18' })
  })

  it('记录超出预算：没选截取不能发；选了截取从最旧的记录去掉；任务和已有安排本身超出时只能少选任务', async () => {
    for (let i = 0; i < 30; i++) {
      env.clock.now += MINUTE
      env.s.entries.create({ body: `记录 ${i} ${'推进'.repeat(100)}`, target: { kind: 'task', id: data.a.task } })
    }
    env.budget.value = 2_500
    const request = planRequest({ includeEntries: true })
    const preview = env.gen.plans.preview({ request })
    expect(preview.overBudget).toBe(true)
    expect(preview.truncated.length).toBeGreaterThan(0)
    await expect(env.gen.plans.generate({ request })).rejects.toMatchObject({ code: 'daybook/scope/over-budget' })
    await env.gen.plans.generate({ request: { ...request, truncate: true } })
    const payload = materialsOf(env.port.last().user) as PlanPayload
    expect(payload.truncatedCount).toBe(preview.truncated.length)
    // 截掉的是最旧的：最早的那条（种子里的记录）不在，最新的一条还在
    expect(payload.notes.map(note => note.id)).not.toContain(data.a.entry)
    expect(payload.notes.at(-1)?.fields.body).toContain('记录 29')
    env.budget.value = 50
    await expect(env.gen.plans.generate({ request: { ...request, truncate: true } })).rejects.toMatchObject({ code: 'daybook/scope/base-over-budget' })
  })

  it('成功存为新规划；解析失败不存、原文留到看过；失败不改日历（AT-24）', async () => {
    seedPlanDay()
    const before = objectCounts()
    const { jobId } = await env.gen.plans.generate({ request: planRequest() })
    env.port.done(jobId, '今天就做甲任务一吧')
    expect(lastProgress()).toEqual({ jobId, kind: 'plan', state: 'parse-failed', raw: '今天就做甲任务一吧' })
    const failed = await env.gen.plans.generate({ request: planRequest() })
    env.port.error(failed.jobId, 'daybook/llm/timeout')
    expect(objectCounts()).toEqual(before)

    const detail = await generatePlan()
    expect(detail.summary).toMatchObject({ horizon: 'day', startDate: DAY, versionCount: 1 })
    expect(detail.version).toMatchObject({ versionNo: 1, model: MODEL, usage: USAGE, edits: {}, request: { ...planRequest(), note: '' } })
    expect(detail.version.output.blocks).toHaveLength(4)
    expect(detail.taskTitles).toEqual({ [data.a.task]: '甲任务一', [data.a.task2]: '甲任务二' })
    expect(detail.version.snapshot.items.map(ref => ref.id)).toEqual([data.a.task, data.a.task2])
    expect(env.gen.plans.list().map(plan => plan.id)).toEqual([detail.summary.id])
    // 日历没有变
    expect(count(env.db, 'time_blocks')).toBe(before.time_blocks)
  })
})

describe('读取已保存的生成版本', () => {
  it('保留超过现有模型输出限额的历史复盘正文与条目', async () => {
    const detail = await generateReview()
    const output = {
      ...detail.version.output,
      facts: Array.from({ length: 61 }, (_, index) => ({ text: `${'长'.repeat(2_001)}${index}`, sources: [data.a.entry] })),
    }
    const stored = JSON.stringify(output)
    expect(parseReviewOutput(stored)).toEqual({ ok: false, reason: 'invalid-shape' })
    // 已通过过去限制的 parsed_json，和恢复旧备份时写入的列一致。
    env.db.prepare('UPDATE review_versions SET parsed_json = ? WHERE id = ?').run(stored, detail.version.id)

    expect(env.gen.reviews.get({ id: detail.summary.id }).version.output).toEqual(output)
  })

  it('保留超过现有模型输出限额的历史规划标题与条目', async () => {
    const detail = await generatePlan()
    const output = {
      ...detail.version.output,
      newTasks: Array.from({ length: 101 }, (_, index) => ({
        title: `${'长'.repeat(201)}${index}`, estimateMinutes: null, reason: '一条旧建议',
      })),
    }
    const stored = JSON.stringify(output)
    expect(parsePlanOutput(stored)).toEqual({ ok: false, reason: 'invalid-shape' })
    env.db.prepare('UPDATE plan_versions SET parsed_json = ? WHERE id = ?').run(stored, detail.version.id)

    expect(env.gen.plans.get({ id: detail.summary.id }).version.output).toEqual(output)
  })
})

describe('规划的校验、编辑与确认（P-02 至 P-04、AT-22、AT-23）', () => {
  it('按当前日历校验：与已有块重叠、窗口外被标出；模型自称不冲突不算数', async () => {
    const day = seedPlanDay()
    const detail = await generatePlan()
    expect(issueCodes(detail, 0)).toEqual({ errors: [], warnings: ['overlap'] })
    expect(detail.version.checks[0]?.warnings[0]?.detail).toBe(day.otherBlock)
    expect(issueCodes(detail, 1)).toEqual({ errors: [], warnings: [] })
    expect(issueCodes(detail, 2)).toEqual({ errors: [], warnings: [] })
    expect(issueCodes(detail, 3)).toEqual({ errors: ['outside-window'], warnings: [] })
  })

  it('生成期间用户加了一个忙碌块：读取和确认都按当前日历，和它重叠的被标出、不覆盖（AT-23）', async () => {
    seedPlanDay()
    const { jobId } = await env.gen.plans.generate({ request: planRequest() })
    // 生成在途：在周视图里加一个与「下午整块时间」重叠的忙碌块
    const meeting = env.s.blocks.create({ kind: 'routine', taskId: null, title: '临时会议', startAt: at(SHANGHAI, DAY, '14:30'), endAt: at(SHANGHAI, DAY, '15:00'), note: '' })
    env.port.done(jobId, planJson())
    const done = lastProgress()
    if (done?.state !== 'done' || done.kind !== 'plan') throw new Error('not done')
    const detail = env.gen.plans.get({ id: done.planId })
    expect(issueCodes(detail, 1).warnings).toEqual(['overlap'])
    expect(detail.version.checks[1]?.warnings[0]?.detail).toBe(meeting.id)
    const blocksBefore = count(env.db, 'time_blocks')
    const [outcome] = env.gen.plans.confirmSelected({ versionId: detail.version.id, items: [{ kind: 'block', index: 1 }] })
    expect(outcome).toMatchObject({ ok: false, error: { code: 'daybook/proposal/needs-decision' } })
    expect(outcome?.ok === false ? outcome.overlaps?.map(o => o.block.id) : []).toEqual([meeting.id])
    expect(count(env.db, 'time_blocks')).toBe(blocksBefore)
    // 用户选「仍然创建」：建出来，已有的块原样不动
    const [accepted] = env.gen.plans.confirmSelected({ versionId: detail.version.id, items: [{ kind: 'block', index: 1, acceptOverlap: true }] })
    expect(accepted?.ok).toBe(true)
    expect(env.s.blocks.get({ id: meeting.id }).block.block).toMatchObject({ startAt: meeting.startAt, endAt: meeting.endAt })
    expect(count(env.db, 'time_blocks')).toBe(blocksBefore + 1)
  })

  it('确认所选：新任务和引用它的块一起建（来源「已确认的 AI 建议」）；连按两次只建一批；不进待确认页，确认后在「已处理」', async () => {
    seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    const tasksBefore = count(env.db, 'tasks')
    const blocksBefore = count(env.db, 'time_blocks')
    expect(detail.items).toEqual({})
    const outcomes = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }, { kind: 'block', index: 1 }] })
    expect(outcomes.map(o => o.ok)).toEqual([true, true])
    const viaNewTask = outcomes[0] as Extract<ConfirmOutcome, { ok: true }>
    expect(viaNewTask.result.map(r => r.type)).toEqual(['task', 'block'])
    expect(count(env.db, 'tasks')).toBe(tasksBefore + 1)
    expect(count(env.db, 'time_blocks')).toBe(blocksBefore + 2)
    const newTask = env.s.tasks.detail({ id: viaNewTask.result[0]?.id ?? '' }).item.task
    expect(newTask).toMatchObject({ title: '整理评价标准', estimateMinutes: 60, source: 'ai', projectId: null })
    const block = env.s.blocks.get({ id: viaNewTask.result[1]?.id ?? '' }).block.block
    expect(block).toMatchObject({ taskId: newTask.id, source: 'ai', startAt: at(SHANGHAI, DAY, '11:00'), endAt: at(SHANGHAI, DAY, '12:00') })
    expect(block.proposalId).toBe(viaNewTask.id)

    const again = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }, { kind: 'block', index: 1 }] })
    expect(again.map(o => (o.ok ? o.alreadyDone : null))).toEqual([true, true])
    expect(again.map(o => o.id)).toEqual(outcomes.map(o => o.id))
    expect(count(env.db, 'time_blocks')).toBe(blocksBefore + 2)
    // 勾了新任务本身：已经随块建好了，不再建第二个
    const [task] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'newTask', index: 0 }] })
    expect(task).toMatchObject({ ok: true, alreadyDone: true, result: [{ type: 'task', id: newTask.id }] })
    expect(count(env.db, 'tasks')).toBe(tasksBefore + 1)
    const keys = env.db.prepare("SELECT idempotency_key FROM proposals WHERE origin_kind = 'plan' ORDER BY idempotency_key").all()
      .map(row => String(row['idempotency_key']))
    expect(keys).toEqual([`plan:${versionId}:block:1`, `plan:${versionId}:block:2`, `plan:${versionId}:newTask:0`])

    expect(env.ai.proposals.list({ tab: 'pending' })).toEqual([])
    expect(env.ai.proposals.count({})).toEqual({ pending: 0 })
    const processed = env.ai.proposals.list({ tab: 'processed' })
    expect(processed.map(view => view.proposal.origin)).toEqual(['plan', 'plan', 'plan'])
    expect(processed[0]?.originLabel).toBe(`${DAY} 的规划`)
    expect(processed.find(view => view.proposal.id === viaNewTask.id)?.taskTitle).toBe(newTask.title)
    // 读回来时自己建出来的块不算重叠
    const after = env.gen.plans.get({ id: detail.summary.id })
    expect(issueCodes(after, 1).warnings).toEqual([])
    expect(issueCodes(after, 2).warnings).toEqual([])
    // 重新打开规划页也能标出已经创建的条目和建出来的对象（PlanDetail.items）；没确认过的条目不出现
    const blockOne = outcomes[1] as Extract<ConfirmOutcome, { ok: true }>
    expect(after.items).toEqual({
      'block.1': { proposalId: blockOne.id, status: 'created', result: blockOne.result },
      'block.2': { proposalId: viaNewTask.id, status: 'created', result: viaNewTask.result },
      'newTask.0': { proposalId: task?.id, status: 'created', result: [{ type: 'task', id: newTask.id }] },
    })
    expect(after.items['block.0']).toBeUndefined()
  })

  it.each([true, false])('规划块确认失败时，只在新任务单独勾选时创建它（只随块确认：%s）', async (onlyWithBlock) => {
    seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    env.s.blocks.create({
      kind: 'routine', taskId: null, title: '新增的重叠', startAt: at(SHANGHAI, DAY, '11:30'), endAt: at(SHANGHAI, DAY, '12:30'), note: '',
    }, { acceptOverlap: true })
    const tasks = count(env.db, 'tasks')
    const blocks = count(env.db, 'time_blocks')
    const task = { kind: 'newTask' as const, index: 0, onlyWithBlock }
    const failed = env.gen.plans.confirmSelected({ versionId, items: [task, { kind: 'block', index: 2 }] })
    expect(failed.map(outcome => outcome.ok ? 'ok' : outcome.error.code)).toEqual([
      onlyWithBlock ? 'daybook/proposal/dependent-block-failed' : 'ok', 'daybook/proposal/needs-decision',
    ])
    expect(count(env.db, 'tasks')).toBe(tasks + (onlyWithBlock ? 0 : 1))
    expect(count(env.db, 'time_blocks')).toBe(blocks)
    const confirmed = env.gen.plans.confirmSelected({ versionId, items: [task, { kind: 'block', index: 2, acceptOverlap: true }] })
    expect(confirmed.map(outcome => outcome.ok)).toEqual([true, true])
    expect(count(env.db, 'tasks')).toBe(tasks + 1)
    expect(count(env.db, 'time_blocks')).toBe(blocks + 1)
  })

  it('新任务建不出来时引用它的块也不建；同一个事务，失败的写明原因、成功的照常（P-03）', async () => {
    seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    const archived = env.s.projects.create({ name: '要归档的项目' }).project.id
    env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { newTaskProjectId: archived } })
    env.s.projects.archive({ id: archived })
    const tasksBefore = count(env.db, 'tasks')
    const blocksBefore = count(env.db, 'time_blocks')
    const outcomes = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'newTask', index: 0 }, { kind: 'block', index: 2 }, { kind: 'block', index: 1 }] })
    expect(outcomes.map(o => (o.ok ? 'ok' : o.error.code))).toEqual(['daybook/proposal/target-changed', 'daybook/proposal/dependency-failed', 'ok'])
    expect(count(env.db, 'tasks')).toBe(tasksBefore)
    expect(count(env.db, 'time_blocks')).toBe(blocksBefore + 1)
    // 改回没有项目之后再确认：这次一起建出来（建议按现在的草案同步）
    env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { newTaskProjectId: null } })
    const [retry] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }] })
    expect(retry?.ok && retry.result.map(r => r.type)).toEqual(['task', 'block'])
  })

  it('草案可以编辑：改一条时间立即重新校验，模型原文不变；已经创建的条目不能再改；时间块改选已有任务', async () => {
    const day = seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    env.clock.now += MINUTE
    const edited = env.gen.plans.editItem({ versionId, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:00'), endAt: at(SHANGHAI, DAY, '16:30') } })
    expect(edited.version.edits['block.3']).toEqual({ startAt: at(SHANGHAI, DAY, '16:00'), endAt: at(SHANGHAI, DAY, '16:30') })
    expect(edited.version.output.blocks[3]).toMatchObject({ start: `${DAY}T19:00`, end: `${DAY}T20:00` })
    expect(issueCodes(edited, 3)).toEqual({ errors: [], warnings: [] })
    // 编辑存在这一版里，读回来一样
    expect(env.gen.plans.get({ id: detail.summary.id }).version.edits).toEqual(edited.version.edits)
    // 改成与所选任务的已有块重叠：立即标出
    const overlapping = env.gen.plans.editItem({ versionId, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:30'), endAt: at(SHANGHAI, DAY, '17:00') } })
    expect(overlapping.version.checks[3]?.warnings).toEqual([{ code: 'overlap', detail: day.ownBlock }])
    // 只改一个字段时和之前的修改合并
    const merged = env.gen.plans.editItem({ versionId, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:00'), endAt: at(SHANGHAI, DAY, '16:30') } })
    expect(env.gen.plans.editItem({ versionId, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:00') } }).version.edits).toEqual(merged.version.edits)
    const [created] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 3 }] })
    expect(created?.ok).toBe(true)
    expectError(() => env.gen.plans.editItem({ versionId, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '09:00') } }), 'daybook/proposal/not-pending')
    // 引用新任务的块改选一个已有任务；新任务改标题和项目
    const retargeted = env.gen.plans.editItem({ versionId, key: 'block.2', edit: { taskId: data.a.task2 } })
    expect(retargeted.version.checks[2]).toMatchObject({ errors: [], warnings: [] })
    const renamed = env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { newTaskTitle: '  写下评价标准  ', newTaskProjectId: data.a.project } })
    expect(renamed.version.edits['newTask.0']).toEqual({ newTaskTitle: '写下评价标准', newTaskProjectId: data.a.project })
    const [viaExisting] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }] })
    expect(viaExisting?.ok && viaExisting.result.map(r => r.type)).toEqual(['block'])
    // 参数：键的种类和字段要对得上，序号在范围内，引用的对象存在
    expectError(() => env.gen.plans.editItem({ versionId, key: 'block.9', edit: { startAt: 1 } }), 'daybook/invalid-params', 'key')
    expectError(() => env.gen.plans.editItem({ versionId, key: 'block.0', edit: { newTaskTitle: 'x' } }), 'daybook/invalid-params', 'edit')
    expectError(() => env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { startAt: 1 } }), 'daybook/invalid-params', 'edit')
    expectError(() => env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { newTaskTitle: '   ' } }), 'daybook/invalid-params', 'edit.newTaskTitle')
    expectError(() => env.gen.plans.editItem({ versionId, key: 'block.0', edit: { taskId: `tsk_${'9'.repeat(32)}` } }), 'daybook/not-found', 'task')
    expectError(() => env.gen.plans.editItem({ versionId, key: 'other.0', edit: {} }), 'daybook/invalid-params', 'key')
  })

  it('上次确认失败后改了这一条：同一条建议按现在的草案同步字段和依赖，从不替用户拒绝', async () => {
    seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    // 块 0 与乙的块重叠：确认失败，留下一条待确认的建议
    const [first] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 0 }] })
    expect(first).toMatchObject({ ok: false, error: { code: 'daybook/proposal/needs-decision' } })
    env.gen.plans.editItem({ versionId, key: 'block.0', edit: { startAt: at(SHANGHAI, DAY, '09:00'), endAt: at(SHANGHAI, DAY, '10:00') } })
    const [second] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 0 }] })
    expect(second).toMatchObject({ ok: true, id: first?.id })
    const created = second?.ok === true ? env.s.blocks.get({ id: second.result[0]?.id ?? '' }).block.block : null
    expect(created).toMatchObject({ startAt: at(SHANGHAI, DAY, '09:00'), endAt: at(SHANGHAI, DAY, '10:00') })

    // 块 2 先改成已有任务、确认失败（时间已过），再改回新任务：还是那一条建议，依赖指回新任务建议，任务和块一起建出来
    env.gen.plans.editItem({ versionId, key: 'block.2', edit: { taskId: data.a.task2 } })
    env.clock.now = at(SHANGHAI, DAY, '11:30')
    const [past] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }] })
    expect(past).toMatchObject({ ok: false, error: { code: 'daybook/proposal/in-past' } })
    expect(env.ai.proposals.find(past?.id ?? '')).toMatchObject({
      status: 'pending', dependsOn: null, data: { fields: { taskId: data.a.task2 } },
    })
    env.clock.now = at(SHANGHAI, '2026-11-11', '10:00')
    env.gen.plans.editItem({ versionId, key: 'block.2', edit: { taskId: null } })
    const [back] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }] })
    expect(back?.ok && back.result.map(r => r.type)).toEqual(['task', 'block'])
    expect(back?.id).toBe(past?.id)
    const newTaskProposal = env.db.prepare('SELECT id FROM proposals WHERE idempotency_key = ?').get(`plan:${versionId}:newTask:0`)
    expect(newTaskProposal?.['id']).toEqual(expect.any(String))
    expect(env.ai.proposals.find(back?.id ?? '')).toMatchObject({
      status: 'created', dependsOn: newTaskProposal?.['id'], data: { fields: { taskId: null } },
    })
    const keys = env.db.prepare('SELECT idempotency_key FROM proposals WHERE instr(idempotency_key, ?) = 1 ORDER BY rowid').all(`plan:${versionId}:block:2`)
      .map(row => String(row['idempotency_key']))
    expect(keys).toEqual([`plan:${versionId}:block:2`])
    // 「已处理」里没有用户从没拒绝过的「已拒绝」
    expect(env.ai.proposals.list({ tab: 'processed' }).map(view => view.proposal.status)).toEqual(['created', 'created', 'created'])
    const [repeat] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 2 }] })
    expect(repeat).toMatchObject({ ok: true, alreadyDone: true, id: back?.id })
  })

  it('建议经 proposals.reject 拒绝过（界面不给这个按钮）：另建 <键>#<n>；时钟往回调过也按写入先后认最新的那条', async () => {
    seedPlanDay()
    const detail = await generatePlan()
    const versionId = detail.version.id
    env.clock.now = at(SHANGHAI, DAY, '14:30')
    const [past] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 1 }] })
    expect(past).toMatchObject({ ok: false, error: { code: 'daybook/proposal/in-past' } })
    env.ai.proposals.reject({ ids: [past?.id ?? ''] })
    env.clock.now = at(SHANGHAI, '2026-11-11', '10:00')
    const [again] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 1 }] })
    expect(again?.ok).toBe(true)
    expect(again?.id).not.toBe(past?.id)
    const keys = env.db.prepare('SELECT idempotency_key FROM proposals WHERE instr(idempotency_key, ?) = 1 ORDER BY rowid').all(`plan:${versionId}:block:1`)
      .map(row => String(row['idempotency_key']))
    expect(keys).toEqual([`plan:${versionId}:block:1`, `plan:${versionId}:block:1#1`])
    // 新的那条比被拒绝的那条「创建得更早」（时钟往回调过）：仍然认它，不再另建
    const [repeat] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 1 }] })
    expect(repeat).toMatchObject({ ok: true, alreadyDone: true, id: again?.id })
    expect(count(env.db, 'proposals')).toBe(2)
  })

  it('已经创建的块按它现在的位置比：挪走后和别的条目的真实重叠被标出（和确认的结果一致），删掉后不再留下重叠', async () => {
    const t = (time: string): number => at(SHANGHAI, DAY, time)
    const detail = await generatePlan(planRequest(), {
      blocks: [
        { taskId: data.a.task, newTaskIndex: -1, start: `${DAY}T09:30`, end: `${DAY}T10:30`, reason: '', assumptions: [], sources: [] },
        { taskId: data.a.task2, newTaskIndex: -1, start: `${DAY}T14:00`, end: `${DAY}T15:00`, reason: '', assumptions: [], sources: [] },
        { taskId: data.a.task2, newTaskIndex: -1, start: `${DAY}T09:45`, end: `${DAY}T10:15`, reason: '', assumptions: [], sources: [] },
      ],
    })
    const versionId = detail.version.id
    const planId = detail.summary.id
    const warnings = (read: PlanDetail, index: number): unknown => read.version.checks[index]?.warnings
    expect(warnings(detail, 0)).toEqual([{ code: 'overlap', detail: 'plan:2' }])
    expect(warnings(detail, 2)).toEqual([{ code: 'overlap', detail: 'plan:0' }])

    const [confirmed] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 0 }] })
    const blockId = confirmed?.ok === true ? confirmed.result[0]?.id ?? '' : ''
    expect(blockId).not.toBe('')
    // 建出来的块就是日历上的块：别的条目和它重叠写成块 ID；建出它的条目不和自己比
    let read = env.gen.plans.get({ id: planId })
    expect(warnings(read, 2)).toEqual([{ code: 'overlap', detail: blockId }])
    expect(warnings(read, 0)).toEqual([{ code: 'overlap', detail: 'plan:2' }])

    // 用户在周视图里把它挪到下午，正好和条目 1 重叠：草案马上标出，确认时同样要用户决定
    env.s.blocks.update(blockId, { kind: 'task', taskId: data.a.task, title: '', startAt: t('14:00'), endAt: t('15:00'), note: '' })
    read = env.gen.plans.get({ id: planId })
    expect(warnings(read, 1)).toEqual([{ code: 'overlap', detail: blockId }])
    expect(warnings(read, 2)).toEqual([])
    expect(warnings(read, 0)).toEqual([{ code: 'overlap', detail: 'plan:2' }])
    const [decide] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 1 }] })
    expect(decide).toMatchObject({ ok: false, error: { code: 'daybook/proposal/needs-decision' } })
    expect(decide?.ok === false ? decide.overlaps?.map(o => o.block.id) : []).toEqual([blockId])

    // 删掉它：不存在的重叠不再留着（那一条也就不会因此默认不勾选）
    env.s.blocks.remove({ id: blockId })
    read = env.gen.plans.get({ id: planId })
    expect(warnings(read, 1)).toEqual([])
    expect(warnings(read, 2)).toEqual([])
    // 编辑后的重新校验同样按现在的日历
    const edited = env.gen.plans.editItem({ versionId, key: 'block.2', edit: { startAt: t('09:30'), endAt: t('10:00') } })
    expect(warnings(edited, 2)).toEqual([])
  })

  it('每条引用的来源按这一版实际发送的条目查（10.6）：没发过的、编出来的 ID 列为无效', async () => {
    // 契约的 PlanBlockCheck 还没有 invalidSources（已提契约请求），主进程先多带这个字段
    const sources = (read: PlanDetail): unknown[] => read.version.checks
      .map(check => (check as typeof check & { invalidSources?: Id[] }).invalidSources)
    const fake = `ent_${'0'.repeat(32)}`
    const block = (hour: string, cited: Id[]): Record<string, unknown> => {
      const window = { start: `${DAY}T${hour}:00`, end: `${DAY}T${hour}:30` }
      return { taskId: data.a.task, newTaskIndex: -1, ...window, reason: '', assumptions: [], sources: cited }
    }
    const output = {
      blocks: [
        block('09', [data.a.entry]),
        block('10', [data.b.entry, data.a.entry, fake]),
        block('11', [data.a.task]),
        block('14', [data.a.projectEntry]),
      ],
    }
    const withNotes = await generatePlan(planRequest({ includeEntries: true }), output)
    expect(withNotes.version.snapshot.items.map(ref => ref.id)).toEqual([data.a.task, data.a.task2, data.a.entry])
    expect(sources(withNotes)).toEqual([[], [data.b.entry, fake], [], [data.a.projectEntry]])
    // 没纳入记录的一版：同一条记录没发过，引用它就是无效的
    const withoutNotes = await generatePlan(planRequest(), output)
    expect(sources(withoutNotes)).toEqual([[data.a.entry], [data.b.entry, data.a.entry, fake], [], [data.a.projectEntry]])
    // 读回来、编辑之后一样
    expect(sources(env.gen.plans.get({ id: withNotes.summary.id }))).toEqual(sources(withNotes))
    const edited = env.gen.plans.editItem({ versionId: withNotes.version.id, key: 'block.0', edit: { startAt: at(SHANGHAI, DAY, '09:15') } })
    expect(sources(edited)).toEqual(sources(withNotes))
  })

  it('确认的参数：重复的条目、序号越界是参数错误；起止认不出的条目报「内容不完整」', async () => {
    const detail = await generatePlan(planRequest(), {
      blocks: [{ taskId: data.a.task, newTaskIndex: -1, start: 'tomorrow morning', end: `${DAY}T10:00`, reason: '', assumptions: [], sources: [] }],
    })
    const versionId = detail.version.id
    expect(issueCodes(detail, 0).errors).toEqual(['invalid-range'])
    const [bad] = env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 0 }] })
    expect(bad).toEqual({ id: '', ok: false, error: { code: 'daybook/proposal/invalid' } })
    expectError(() => env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'block', index: 0 }, { kind: 'block', index: 0 }] }),
      'daybook/invalid-params', 'items[1]')
    expectError(() => env.gen.plans.confirmSelected({ versionId, items: [{ kind: 'newTask', index: 0 }] }), 'daybook/invalid-params', 'items[0].index')
    expectError(() => env.gen.plans.confirmSelected({ versionId: `plv_${'9'.repeat(32)}`, items: [{ kind: 'block', index: 0 }] }), 'daybook/not-found')
  })

  it('两个块引用同一个新任务、其中一个的时间存不下：那一条报「内容不完整」，另一条和新任务照常一起建出来', async () => {
    const detail = await generatePlan(planRequest(), {
      blocks: [
        { taskId: null, newTaskIndex: 0, start: '1969-12-31T09:00', end: '1969-12-31T10:00', reason: '', assumptions: [], sources: [] },
        { taskId: null, newTaskIndex: 0, start: `${DAY}T11:00`, end: `${DAY}T12:00`, reason: '', assumptions: [], sources: [] },
      ],
      newTasks: [{ title: '整理评价标准', estimateMinutes: 5_000_000, reason: '' }],
    })
    const outcomes = env.gen.plans.confirmSelected({ versionId: detail.version.id, items: [{ kind: 'block', index: 0 }, { kind: 'block', index: 1 }] })
    expect(outcomes[0]).toEqual({ id: '', ok: false, error: { code: 'daybook/proposal/invalid' } })
    expect(outcomes[1]?.ok && outcomes[1].result.map(r => r.type)).toEqual(['task', 'block'])
    // 模型给的超大预计投入按「没有给出」处理，任务照样建得出来
    const taskId = outcomes[1]?.ok === true ? outcomes[1].result[0]?.id ?? '' : ''
    expect(env.s.tasks.detail({ id: taskId }).item.task.estimateMinutes).toBeNull()
  })

  it('修改要求再生成：上一版（带用户的修改）和要求进提示词，结果是新版本，旧版本和它的编辑保留', async () => {
    seedPlanDay()
    const first = await generatePlan()
    env.gen.plans.editItem({ versionId: first.version.id, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:00'), endAt: at(SHANGHAI, DAY, '16:30') } })
    env.clock.now += HOUR
    const second = await generatePlan(planRequest(), { blocks: [], unscheduled: [], newTasks: [] }, { planId: first.summary.id, note: '把下午空出来' })
    const user = env.port.last().user
    const revision = /<daybook_revision>\n([\s\S]*?)\n<\/daybook_revision>/.exec(user)?.[1] ?? ''
    const parsed = JSON.parse(revision) as { previousDraft: { blocks: Array<{ start: string }> }; userRequest: string }
    expect(parsed.userRequest).toBe('把下午空出来')
    expect(parsed.previousDraft.blocks[3]?.start).toBe(`${DAY}T16:00`)
    expect(second.summary).toMatchObject({ id: first.summary.id, versionCount: 2 })
    expect(second.version).toMatchObject({ versionNo: 2, request: { note: '把下午空出来' } })
    expect(second.versions.map(v => v.versionNo)).toEqual([1, 2])
    const old = env.gen.plans.get({ id: first.summary.id, versionId: first.version.id })
    expect(old.version.edits['block.3']).toMatchObject({ startAt: at(SHANGHAI, DAY, '16:00') })
    expect(old.version.output.blocks).toHaveLength(4)
    // 没写要求的再生成：同一个规划的新版本，提示词里没有上一版
    await generatePlan(planRequest(), planOutput(), { planId: first.summary.id })
    expect(env.port.last().user).not.toContain('daybook_revision')
    expect(env.gen.plans.get({ id: first.summary.id }).summary.versionCount).toBe(3)
  })

  it('修改要求再生成可以指定在哪一版上改（界面上正在看的旧版本）；别的规划的版本、没有规划时都是参数错误', async () => {
    seedPlanDay()
    const first = await generatePlan()
    env.gen.plans.editItem({ versionId: first.version.id, key: 'block.3', edit: { startAt: at(SHANGHAI, DAY, '16:00'), endAt: at(SHANGHAI, DAY, '16:30') } })
    const second = await generatePlan(planRequest(), { blocks: [], unscheduled: [], newTasks: [] }, { planId: first.summary.id, note: '把下午空出来' })
    expect(second.version.versionNo).toBe(2)
    const previousOf = (): { blocks: Array<{ start: string }> } => {
      const revision = /<daybook_revision>\n([\s\S]*?)\n<\/daybook_revision>/.exec(env.port.last().user)?.[1] ?? ''
      return (JSON.parse(revision) as { previousDraft: { blocks: Array<{ start: string }> } }).previousDraft
    }
    // 在第 1 版上改：提示词里是第 1 版（带用户的修改）的草案，不是当前的第 2 版（它一条块都没有）
    const third = await generatePlan(planRequest(), planOutput(), { planId: first.summary.id, note: '上午留给写作', baseVersionId: first.version.id })
    expect(previousOf().blocks).toHaveLength(4)
    expect(previousOf().blocks[3]?.start).toBe(`${DAY}T16:00`)
    expect(third.version.versionNo).toBe(3)
    // 不给 baseVersionId 时照旧用当前版本（第 3 版，四条块，没有修改）
    await generatePlan(planRequest(), planOutput(), { planId: first.summary.id, note: '再紧凑一点' })
    expect(previousOf().blocks[3]?.start).not.toBe(`${DAY}T16:00`)

    const other = await generatePlan()
    const startsBefore = env.port.starts.length
    await expect(env.gen.plans.generate({ request: planRequest(), planId: first.summary.id, note: '改', baseVersionId: other.version.id }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'baseVersionId' })
    await expect(env.gen.plans.generate({ request: planRequest(), note: '改', baseVersionId: first.version.id }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'baseVersionId' })
    expect(env.port.starts).toHaveLength(startsBefore)
  })

  it('读回来认不出的数据（只可能来自恢复的导出文件）：照常显示，不报错', async () => {
    const detail = await generatePlan()
    env.db.prepare("UPDATE plan_versions SET request_json = '{}', parsed_json = 'not json', edits_json = '[]', snapshot_json = '{}', usage_json = '{}'")
      .run()
    const read = env.gen.plans.get({ id: detail.summary.id })
    expect(read.version).toMatchObject({
      output: { blocks: [] }, edits: {}, checks: [], usage: null, request: { windows: [], taskIds: [] },
    })
    const review = await generateReview()
    env.db.prepare("UPDATE review_versions SET parsed_json = '[]', check_json = '1', edits_json = 'x', snapshot_json = 'null', usage_json = NULL").run()
    const readReview = env.gen.reviews.get({ id: review.summary.id })
    expect(readReview.version).toMatchObject({ output: { facts: [] }, edits: {}, usage: null, check: { hasProblems: false } })
    expect(readReview.version.snapshot.items).toEqual([])
  })
})

describe('修改要求再生成：上一版用到的材料被拿掉时草案只回传结构（红线 4、D19）', () => {
  const PARAPHRASE = '转述ACME预算'
  const OMITTED = '上一版的说明文字因材料变化已省略'
  const said = (what: string): string => `${PARAPHRASE}${what}`

  /** 第一版：模型在每个文字字段里都转述了甲的记录、引用了它的 ID；三个新任务各有一个块。 */
  function paraphrased(): PlanOutput {
    const block = (taskId: Id | null, newTaskIndex: number, start: string, end: string): PlanOutput['blocks'][number] => ({
      taskId,
      newTaskIndex,
      start: `${DAY}T${start}`,
      end: `${DAY}T${end}`,
      reason: said('理由'),
      assumptions: [said('假设')],
      sources: [data.a.entry],
    })
    return {
      blocks: [
        block(data.a.task, -1, '09:30', '10:00'),
        block(data.a.task2, -1, '10:00', '10:30'),
        block(null, 0, '10:30', '11:00'),
        block(null, 1, '11:00', '11:30'),
        block(null, 2, '14:00', '14:30'),
      ],
      newTasks: [
        { title: said('新任务零'), estimateMinutes: 30, reason: said('理由') },
        { title: said('新任务一'), estimateMinutes: 45, reason: said('理由') },
        { title: said('新任务二'), estimateMinutes: null, reason: said('理由') },
      ],
      unscheduled: [
        { taskId: data.a.task2, title: said('未安排'), reason: said('理由') },
        { taskId: null, title: said('没有任务的未安排'), reason: said('理由') },
      ],
      assumptions: [said('总假设')],
    }
  }

  const withEntries = (extra: Partial<PlanRequest> = {}): PlanRequest => planRequest({ includeEntries: true, ...extra })
  const firstVersion = (): Promise<PlanDetail> => generatePlan(withEntries(), paraphrased())

  /** 在这一版上修改要求再生成，取发出去的提示词；生成任务随即取消，同一个用例里可以再发一次。 */
  async function revise(detail: PlanDetail, request: PlanRequest): Promise<{ user: string; revision: string; draft: PlanOutput }> {
    const { jobId } = await env.gen.plans.generate({ request, planId: detail.summary.id, note: '把上午留给写作', baseVersionId: detail.version.id })
    const { user } = env.port.last()
    env.gen.plans.cancel({ jobId })
    const revision = /<daybook_revision>\n([\s\S]*?)\n<\/daybook_revision>/.exec(user)?.[1] ?? ''
    return { user, revision, draft: (JSON.parse(revision) as { previousDraft: PlanOutput }).previousDraft }
  }

  // 第二列：这种方式之后记录本身不再发送（排除任务说明、改记录时记录还在材料里，只是草案不能再带它的 ID 和转述）
  const removals: Array<[string, boolean, () => PlanRequest]> = [
    ['排除记录', true, () => withEntries({ exclusions: [data.a.entry] })],
    ['排除任务说明', false, () => withEntries({ exclusions: [data.a.task] })],
    ['取消勾选任务', true, () => withEntries({ taskIds: [data.a.task2] })],
    ['不再纳入记录', true, () => planRequest()],
    ['删除记录', true, () => {
      env.s.entries.remove({ id: data.a.entry })
      return withEntries()
    }],
    ['改记录', false, () => {
      env.clock.now += MINUTE
      env.s.entries.update({ id: data.a.entry, body: '改过的记录' })
      return withEntries()
    }],
    ['这条记录被截取', true, () => {
      for (let i = 0; i < 30; i++) {
        env.clock.now += MINUTE
        env.s.entries.create({ body: `记录 ${i} ${'推进'.repeat(100)}`, target: { kind: 'task', id: data.a.task } })
      }
      env.budget.value = 2_500
      return withEntries({ truncate: true })
    }],
  ]

  it.each(removals)('%s：修订块里没有记录 ID 和转述，提示词写明说明文字已省略', async (_way, entryGone, change) => {
    const detail = await firstVersion()
    const { user, revision, draft } = await revise(detail, change())
    expect(user).not.toContain(PARAPHRASE)
    expect(revision).not.toContain(data.a.entry)
    if (entryGone) expect(user).not.toContain(data.a.entry)
    expect(user).toContain(OMITTED)
    expect(draft.assumptions).toEqual([])
    expect(draft.newTasks).toEqual([])
    expect(draft.blocks.length).toBeGreaterThan(0)
    for (const block of draft.blocks) expect(block).toMatchObject({ newTaskIndex: -1, reason: '', assumptions: [], sources: [] })
  })

  it('结构：块只留任务引用和起止（带用户的修改）；未安排换成任务现在的标题，没有任务的去掉', async () => {
    const detail = await firstVersion()
    env.gen.plans.editItem({
      versionId: detail.version.id, key: 'block.0', edit: { startAt: at(SHANGHAI, DAY, '09:45'), endAt: at(SHANGHAI, DAY, '10:00') },
    })
    env.clock.now += MINUTE
    env.s.tasks.update({ id: data.a.task2, title: '甲任务二（改名）' })
    const { draft } = await revise(detail, withEntries())
    const kept = (taskId: Id, start: string, end: string): PlanOutput['blocks'][number] => ({
      taskId, newTaskIndex: -1, start: `${DAY}T${start}`, end: `${DAY}T${end}`, reason: '', assumptions: [], sources: [],
    })
    expect(draft).toEqual({
      blocks: [kept(data.a.task, '09:45', '10:00'), kept(data.a.task2, '10:00', '10:30')],
      newTasks: [],
      unscheduled: [{ taskId: data.a.task2, title: '甲任务二（改名）', reason: '' }],
      assumptions: [],
    })
  })

  it('用户改过标题的新任务留下并重新编号，块的 newTaskIndex 同步；只改了项目的还是模型写的标题，连同它的块一起去掉', async () => {
    const detail = await firstVersion()
    const versionId = detail.version.id
    // 界面保存新任务时总带上标题框的值：只改项目时 newTaskTitle 就是模型写的标题
    env.gen.plans.editItem({ versionId, key: 'newTask.0', edit: { newTaskTitle: said('新任务零'), newTaskProjectId: data.a.project } })
    env.gen.plans.editItem({ versionId, key: 'newTask.1', edit: { newTaskTitle: '用户写的标题一' } })
    env.gen.plans.editItem({ versionId, key: 'newTask.2', edit: { newTaskTitle: '用户写的标题二' } })
    const { revision, draft } = await revise(detail, withEntries({ exclusions: [data.a.entry] }))
    expect(revision).not.toContain(PARAPHRASE)
    expect(draft.newTasks).toEqual([
      { title: '用户写的标题一', estimateMinutes: 45, reason: '' },
      { title: '用户写的标题二', estimateMinutes: null, reason: '' },
    ])
    // 原来序号 0 的块（10:30）跟着新任务零去掉；序号 1、2 的块变成 0、1，已有任务的块还是 -1
    expect(draft.blocks.map(block => [block.start, block.taskId, block.newTaskIndex])).toEqual([
      [`${DAY}T09:30`, data.a.task, -1],
      [`${DAY}T10:00`, data.a.task2, -1],
      [`${DAY}T11:00`, null, 0],
      [`${DAY}T14:00`, null, 1],
    ])
  })

  it('改选到没选任务的块、起止认不出的块、没有任务的块、未选任务的未安排都不带', async () => {
    const stranger = `tsk_${'7'.repeat(32)}`
    const bare = { reason: '', assumptions: [], sources: [] }
    const output = paraphrased()
    output.blocks.push(
      // 起止认不出：手里只有模型写的原文，可能是任意文字
      { taskId: data.a.task, newTaskIndex: -1, start: said('那天'), end: `${DAY}T15:30`, ...bare },
      { taskId: null, newTaskIndex: -1, start: `${DAY}T16:00`, end: `${DAY}T16:30`, ...bare },
      { taskId: null, newTaskIndex: 9, start: `${DAY}T16:30`, end: `${DAY}T17:00`, ...bare },
      { taskId: stranger, newTaskIndex: -1, start: `${DAY}T17:00`, end: `${DAY}T17:30`, ...bare },
    )
    output.unscheduled.push({ taskId: data.b.task, title: said('乙的未安排'), reason: said('理由') })
    const detail = await generatePlan(withEntries(), output)
    // 用户把第二条改到一个没选的任务上：这个 ID 也不带
    env.gen.plans.editItem({ versionId: detail.version.id, key: 'block.1', edit: { taskId: data.b.task } })
    const { revision, draft } = await revise(detail, withEntries({ exclusions: [data.a.entry] }))
    expect(draft.blocks.map(block => block.taskId)).toEqual([data.a.task])
    expect(draft.unscheduled).toEqual([{ taskId: data.a.task2, title: '甲任务二', reason: '' }])
    for (const text of [PARAPHRASE, data.b.task, stranger]) expect(revision).not.toContain(text)
  })

  it('上一版的快照读不出来：说不清用过什么，按有材料被拿掉处理', async () => {
    const detail = await firstVersion()
    env.db.prepare("UPDATE plan_versions SET snapshot_json = '{}' WHERE id = ?").run(detail.version.id)
    const { user, revision, draft } = await revise(detail, withEntries())
    expect(revision).not.toContain(PARAPHRASE)
    expect(revision).not.toContain(data.a.entry)
    expect(user).toContain(OMITTED)
    expect(draft.blocks).toHaveLength(2)
  })

  it('材料都还在：上一版连同用户的修改原样发送，提示词不提省略；多选任务、新增记录不算拿掉', async () => {
    const detail = await firstVersion()
    env.gen.plans.editItem({
      versionId: detail.version.id, key: 'block.0', edit: { startAt: at(SHANGHAI, DAY, '09:45'), endAt: at(SHANGHAI, DAY, '10:00') },
    })
    env.gen.plans.editItem({ versionId: detail.version.id, key: 'newTask.1', edit: { newTaskTitle: '用户写的标题' } })
    const expected = paraphrased()
    expected.blocks = expected.blocks.map((block, index) => (index === 0 ? { ...block, start: `${DAY}T09:45`, end: `${DAY}T10:00` } : block))
    expected.newTasks = expected.newTasks.map((task, index) => (index === 1 ? { ...task, title: '用户写的标题' } : task))

    const same = await revise(detail, withEntries())
    expect(same.draft).toEqual(expected)
    expect(same.user).not.toContain(OMITTED)

    const added = env.s.tasks.create({ title: '新加的任务', projectId: data.a.project }).id
    env.clock.now += MINUTE
    env.s.entries.create({ body: '新的一条记录', target: { kind: 'task', id: data.a.task } })
    const more = await revise(detail, withEntries({ taskIds: [data.a.task, data.a.task2, added] }))
    expect(more.draft).toEqual(expected)
    expect(more.user).not.toContain(OMITTED)
  })

  it('拿掉之后的下一版比的是它自己发过的材料：沿用同样的排除项时全量发送', async () => {
    const first = await firstVersion()
    const excluded = withEntries({ exclusions: [data.a.entry] })
    const secondOutput = {
      blocks: [{ taskId: data.a.task, newTaskIndex: -1, start: `${DAY}T09:30`, end: `${DAY}T10:00`, reason: '第二版的理由', assumptions: [], sources: [] }],
    }
    const second = await generatePlan(excluded, secondOutput, { planId: first.summary.id, note: '改', baseVersionId: first.version.id })
    expect(env.port.last().user).toContain(OMITTED)
    const { user, draft } = await revise(second, excluded)
    expect(user).not.toContain(OMITTED)
    expect(draft.blocks[0]?.reason).toBe('第二版的理由')
    expect(user).not.toContain(data.a.entry)
  })

  it('两版都排除同一条任务说明：上一版没发过它，草案连新任务和理由全量带上；再多排除一条说明才算拿掉', async () => {
    // 甲任务二也要有说明，预览里才排除得了它
    env.s.tasks.update({ id: data.a.task2, description: '任务二的说明' })
    const excluded = withEntries({ exclusions: [data.a.task] })
    const first = await generatePlan(excluded, paraphrased())
    const same = await revise(first, excluded)
    expect(same.user).not.toContain(OMITTED)
    expect(same.user).not.toContain('甲任务的说明')
    expect(same.draft).toEqual(paraphrased())

    const more = await revise(first, withEntries({ exclusions: [data.a.task, data.a.task2] }))
    expect(more.user).toContain(OMITTED)
    expect(more.revision).not.toContain(PARAPHRASE)
  })

  it('上一版的请求读不出来：说不清当时排除了什么，沿用的排除项也按新增处理', async () => {
    const excluded = withEntries({ exclusions: [data.a.task] })
    const first = await generatePlan(excluded, paraphrased())
    env.db.prepare("UPDATE plan_versions SET request_json = '{}' WHERE id = ?").run(first.version.id)
    const { user, revision } = await revise(first, excluded)
    expect(user).toContain(OMITTED)
    expect(revision).not.toContain(PARAPHRASE)
  })

  it('第一版发过说明、第二版才排除：这一步只回传结构；第三版沿用时比的是第二版，切回第一版再排除还是只回传结构', async () => {
    const first = await firstVersion()
    const excluded = withEntries({ exclusions: [data.a.task] })
    const secondOutput = {
      blocks: [{ taskId: data.a.task, newTaskIndex: -1, start: `${DAY}T09:30`, end: `${DAY}T10:00`, reason: '第二版的理由', assumptions: [], sources: [] }],
    }
    const second = await generatePlan(excluded, secondOutput, { planId: first.summary.id, note: '改', baseVersionId: first.version.id })
    expect(env.port.last().user).toContain(OMITTED)
    const third = await revise(second, excluded)
    expect(third.user).not.toContain(OMITTED)
    expect(third.draft.blocks[0]?.reason).toBe('第二版的理由')
    const back = await revise(first, excluded)
    expect(back.user).toContain(OMITTED)
    expect(back.revision).not.toContain(PARAPHRASE)
  })

  it('模型标题里有 U+0000、用户只改了项目：存下的标题去掉 NUL 后还是模型写的，不算改过', async () => {
    const nul = String.fromCharCode(0)
    const output = paraphrased()
    output.newTasks[0] = { title: `  ${PARAPHRASE}${nul}新任务零 `, estimateMinutes: 30, reason: said('理由') }
    const detail = await generatePlan(withEntries(), output)
    const stored = detail.version.output.newTasks[0]?.title ?? ''
    expect(stored).toContain(nul)
    // 界面保存时带上标题框的值（title.trim()），editItem 再去掉 NUL
    env.gen.plans.editItem({ versionId: detail.version.id, key: 'newTask.0', edit: { newTaskTitle: stored.trim(), newTaskProjectId: data.a.project } })
    const { revision, draft } = await revise(detail, withEntries({ exclusions: [data.a.entry] }))
    expect(revision).not.toContain(PARAPHRASE)
    expect(draft.newTasks).toEqual([])
    expect(draft.blocks.map(block => block.taskId)).toEqual([data.a.task, data.a.task2])
  })

  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])('模型标题里有换行（%s）、用户只碰过标题框：输入框去掉换行后还是模型写的，不算改过', async (_name, lineBreak) => {
    const output = paraphrased()
    output.newTasks[0] = { title: `${PARAPHRASE}${lineBreak}新任务零`, estimateMinutes: 30, reason: said('理由') }
    const detail = await generatePlan(withEntries(), output)
    // <input> 的值里没有换行，保存时带上的就是去掉换行的模型原文
    env.gen.plans.editItem({ versionId: detail.version.id, key: 'newTask.0', edit: { newTaskTitle: `${PARAPHRASE}新任务零`, newTaskProjectId: data.a.project } })
    const { revision, draft } = await revise(detail, withEntries({ exclusions: [data.a.entry] }))
    expect(revision).not.toContain(PARAPHRASE)
    expect(draft.newTasks).toEqual([])
  })

  it.each([['全角空格', '　'], ['制表符', '\t']])('模型标题里的%s换成半角空格后，材料被排除时修订不带该标题', async (_name, whitespace) => {
    const output = paraphrased()
    output.newTasks[0] = { title: `${PARAPHRASE}${whitespace}新任务零`, estimateMinutes: 30, reason: said('理由') }
    const detail = await generatePlan(withEntries(), output)
    env.gen.plans.editItem({ versionId: detail.version.id, key: 'newTask.0', edit: { newTaskTitle: `${PARAPHRASE} 新任务零` } })
    const { revision, draft } = await revise(detail, withEntries({ exclusions: [data.a.entry] }))
    expect(revision).not.toContain(PARAPHRASE)
    expect(draft.newTasks).toEqual([])
  })

  it('用户把输入框吞掉的空白补回去不算改过；真改过的标题照样留下', async () => {
    const output = paraphrased()
    output.newTasks[0] = { title: `${PARAPHRASE}\n新任务零`, estimateMinutes: 30, reason: said('理由') }
    const spaced = await generatePlan(withEntries(), output)
    env.gen.plans.editItem({ versionId: spaced.version.id, key: 'newTask.0', edit: { newTaskTitle: `${PARAPHRASE} 新任务零`, newTaskProjectId: data.a.project } })
    const touched = await revise(spaced, withEntries({ exclusions: [data.a.entry] }))
    expect(touched.revision).not.toContain(PARAPHRASE)
    expect(touched.draft.newTasks).toEqual([])

    const retitled = await generatePlan(withEntries(), output)
    env.gen.plans.editItem({ versionId: retitled.version.id, key: 'newTask.0', edit: { newTaskTitle: '我自己写的标题', newTaskProjectId: data.a.project } })
    const rewritten = await revise(retitled, withEntries({ exclusions: [data.a.entry] }))
    expect(rewritten.draft.newTasks.map(task => task.title)).toEqual(['我自己写的标题'])
  })

  it('所选任务的项目改过名：材料里已经是新名字，草案不再带模型写的旧名；没选任务的项目改名不算', async () => {
    const output = paraphrased()
    output.assumptions = ['项目甲本周收尾']
    const detail = await generatePlan(withEntries(), output)

    env.clock.now += MINUTE
    env.s.projects.update({ id: data.b.project, name: '项目乙的新名字' })
    const unrelated = await revise(detail, withEntries())
    expect(unrelated.user).not.toContain(OMITTED)
    expect(unrelated.draft.assumptions).toEqual(['项目甲本周收尾'])

    env.clock.now += MINUTE
    env.s.projects.update({ id: data.a.project, name: '客户甲' })
    const { user, revision } = await revise(detail, withEntries())
    expect(user).toContain(OMITTED)
    expect(user).toContain('客户甲')
    expect(user).not.toContain('项目甲')
    expect(revision).not.toContain(PARAPHRASE)
  })

  it('记录归属的项目和任务的不同（只可能来自恢复的数据）：这个项目改名也算', async () => {
    env.db.prepare('UPDATE entries SET project_id = ? WHERE id = ?').run(data.b.project, data.a.entry)
    const detail = await generatePlan(withEntries(), paraphrased())
    env.clock.now += MINUTE
    env.s.projects.update({ id: data.b.project, name: '项目乙的新名字' })
    const { user, revision } = await revise(detail, withEntries())
    expect(user).toContain(OMITTED)
    expect(revision).not.toContain(PARAPHRASE)
  })

  it('上一版的块引用了它没发送的条目（修复前的修订留下的版本）：按有材料被拿掉处理', async () => {
    const first = await firstVersion()
    const excluded = withEntries({ exclusions: [data.a.entry] })
    // 修复前的修订把转述带回模型，第二版又照抄了它和记录 ID：快照里没有这条记录，正文里却有
    const second = await generatePlan(excluded, paraphrased(), { planId: first.summary.id, note: '改', baseVersionId: first.version.id })
    expect(second.version.checks[0]?.invalidSources).toContain(data.a.entry)
    const { user, revision } = await revise(second, excluded)
    expect(user).toContain(OMITTED)
    expect(revision).not.toContain(PARAPHRASE)
    expect(user).not.toContain(data.a.entry)
  })
})
