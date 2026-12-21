import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveCaptureTarget } from '../../../src/shared/attribution.ts'
import { count, createEnv, expectError, fakeId, insertConversation, insertReview, MINUTE, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv
let projectId: string
let taskId: string

beforeEach(() => {
  env = createEnv()
  projectId = env.s.projects.create({ name: '完成一个小规模方案验证' }).project.id
  taskId = env.s.tasks.create({ title: '实现最小对照', projectId }).id
})

afterEach(() => {
  env.close()
})

const search = (text: string): string[] =>
  env.s.search.query({ text, includeInbox: true, includeArchived: true, limit: 50, offset: 0 }).hits.map(h => h.id)

describe('新增与归属（R-02、R-03、AT-01、AT-07、AT-08）', () => {
  it('新增不要求会话、dsh、归属：无上下文时进收件箱', () => {
    const entry = env.s.entries.create({ body: '突然想到的一件事', target: { kind: 'inbox' } })
    expect(entry).toMatchObject({ projectId: null, taskId: null, sessionId: null, sourceKind: 'user', sourceRef: null, tz: SHANGHAI })
    expect(entry.recordedAt).toBe(env.clock.now)
    expect(env.s.entries.inbox().map(v => v.entry.id)).toEqual([entry.id])
    expect(env.emitted.at(-1)).toEqual(['entries'])
  })

  it('收件箱数量只取数，口径和 inbox 一致（归到任务或项目的记录不算）', () => {
    expect(env.s.entries.inboxCount()).toBe(0)
    env.s.entries.create({ body: 'a', target: { kind: 'inbox' } })
    env.s.entries.create({ body: 'b', target: { kind: 'inbox' } })
    env.s.entries.create({ body: 'c', target: { kind: 'task', id: taskId } })
    expect(env.s.entries.inboxCount()).toBe(2)
    expect(env.s.entries.inboxCount()).toBe(env.s.entries.inbox().length)
  })

  it('归属由服务推导：会话 → 任务和项目；任务 → 项目；项目只挂项目', () => {
    const session = env.s.sessions.start({ taskId })
    const onSession = env.s.entries.create({ body: 'a', target: { kind: 'session', id: session.id } })
    expect(onSession).toMatchObject({ sessionId: session.id, taskId, projectId })
    const onTask = env.s.entries.create({ body: 'b', target: { kind: 'task', id: taskId } })
    expect(onTask).toMatchObject({ sessionId: null, taskId, projectId })
    const onProject = env.s.entries.create({ body: 'c', target: { kind: 'project', id: projectId } })
    expect(onProject).toMatchObject({ sessionId: null, taskId: null, projectId })
    const loose = env.s.tasks.create({ title: '无项目的任务' })
    expect(env.s.entries.create({ body: 'd', target: { kind: 'task', id: loose.id } })).toMatchObject({ taskId: loose.id, projectId: null })
  })

  it('有运行会话时快速记录自动关联该任务与会话，原文可在项目时间线找回（AT-07）', () => {
    const session = env.s.sessions.start({ taskId })
    const label = resolveCaptureTarget({ explicit: null, session: env.s.sessions.attributionSession(), pageContext: null })
    expect(label).toMatchObject({ rule: 'running-session', title: '实现最小对照', projectName: '完成一个小规模方案验证' })
    const entry = env.s.entries.create({ body: '今天原本要实现，但发现评价标准还没有明确。', target: label.target }, { clientRequestId: 'req-1' })
    expect(entry.sessionId).toBe(session.id)
    const timeline = env.s.projects.get({ id: projectId }).timeline
    expect(timeline.some(i => i.kind === 'entry' && i.entry.entry.body === entry.body)).toBe(true)
  })

  it('会话暂停时不自动挂到暂停的会话，可以自选归属（AT-09）；无会话无页面时进收件箱（AT-08）', () => {
    expect(resolveCaptureTarget({ explicit: null, session: env.s.sessions.attributionSession(), pageContext: null }).target).toEqual({ kind: 'inbox' })
    const session = env.s.sessions.start({ taskId })
    env.s.sessions.pause({ id: session.id })
    const auto = resolveCaptureTarget({ explicit: null, session: env.s.sessions.attributionSession(), pageContext: null })
    expect(auto.target).toEqual({ kind: 'inbox' })
    const inboxEntry = env.s.entries.create({ body: '休息时想到的', target: auto.target })
    expect(inboxEntry.taskId).toBeNull()
    // 用户在选择器里明确选了那个会话
    const explicit = env.s.entries.labelFor({ kind: 'session', id: session.id })!
    const chosen = env.s.entries.create({ body: '还是记到会话里', target: explicit.target })
    expect(chosen.sessionId).toBe(session.id)
  })

  it('独立专注期间快速记录归到会话，结束后仍可补记', () => {
    const { id } = env.s.sessions.start({})
    const pageContext = env.s.entries.labelFor({ kind: 'task', id: taskId })
    const target = { kind: 'session', id } as const
    const label = resolveCaptureTarget({ explicit: null, session: env.s.sessions.attributionSession(), pageContext })
    expect(label).toMatchObject({ target, rule: 'running-session' })
    const first = env.s.entries.create({ body: '专注时记一条', target: label.target })
    env.s.sessions.end({ id })
    expect(env.s.entries.labelFor(target)).toMatchObject({ target, projectName: null })
    const second = env.s.entries.create({ body: '结束后补记', target })
    for (const entry of [first, second]) expect(entry).toMatchObject({ sessionId: id, taskId: null, projectId: null })
    expect(env.s.entries.inbox().map(item => item.entry.id).sort()).toEqual([first.id, second.id].sort())
  })

  it('正文只有空白时报内容为空；正文原样保存（不去首尾空白、不截断）', () => {
    for (const body of ['', '   ', '\n\t  ']) expectError(() => env.s.entries.create({ body, target: { kind: 'inbox' } }), 'daybook/entry/empty')
    const long = `  前后有空格  ${'很长的记录'.repeat(5000)}`
    expect(env.s.entries.create({ body: long, target: { kind: 'inbox' } }).body).toBe(long)
    expect(count(env.db, 'entries')).toBe(1)
  })

  it('正文里的 U+0000 保存前去掉：读回来是完整的正文，不在它那里截断（红线 1）', () => {
    const nul = String.fromCharCode(0)
    const entry = env.s.entries.create({ body: `从 PDF 粘贴${nul}的后半段`, target: { kind: 'inbox' }, clientRequestId: 'nul-1' })
    expect(entry.body).toBe('从 PDF 粘贴的后半段')
    expect(env.s.entries.get({ id: entry.id }).entry.body).toBe('从 PDF 粘贴的后半段')
    // 重试带不带 U+0000 都是同一次保存
    expect(env.s.entries.create({ body: '从 PDF 粘贴的后半段', target: { kind: 'inbox' }, clientRequestId: 'nul-1' })).toEqual(entry)
    expect(env.s.entries.update({ id: entry.id, body: `改过${nul}之后` }).body).toBe('改过之后')
    expectError(() => env.s.entries.create({ body: `${nul} ${nul}`, target: { kind: 'inbox' } }), 'daybook/entry/empty')
    // 标题、说明、名称、意图、块的标题与备注同样处理
    const project = env.s.projects.create({ name: `项目${nul}名`, intent: `意${nul}图` }).project
    expect(project).toMatchObject({ name: '项目名', intent: '意图' })
    const task = env.s.tasks.create({ title: `任务${nul}名`, description: `说${nul}明`, projectId: project.id })
    expect(task).toMatchObject({ title: '任务名', description: '说明' })
    expect(env.s.tasks.update({ id: task.id, description: `新${nul}说明` }).description).toBe('新说明')
    expect(env.s.projects.update({ id: project.id, intent: `新${nul}意图` }).intent).toBe('新意图')
    const block = env.s.blocks.create({ kind: 'routine', taskId: null, title: `会${nul}议`, startAt: env.clock.now, endAt: env.clock.now + MINUTE,
      note: `备${nul}注` })
    expect(block).toMatchObject({ title: '会议', note: '备注' })
    expectError(() => env.s.tasks.create({ title: nul }), 'daybook/task/title-required')
  })

  it('归属目标失效时报 target-invalid，绝不改落到收件箱（R-02 边界）', () => {
    const archivedTask = env.s.tasks.create({ title: '已归档的任务', projectId })
    env.s.tasks.archive({ id: archivedTask.id })
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'task', id: archivedTask.id } }), 'daybook/entry/target-invalid')
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'task', id: fakeId('tsk', 9) } }), 'daybook/entry/target-invalid')
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'session', id: fakeId('wss', 9) } }), 'daybook/entry/target-invalid')
    const other = env.s.projects.create({ name: '周会纪要' }).project
    const taskInOther = env.s.tasks.create({ title: '任务', projectId: other.id })
    env.s.projects.archive({ id: other.id })
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'project', id: other.id } }), 'daybook/entry/target-invalid')
    // 任务没归档、但所在项目归档了：同样失效
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'task', id: taskInOther.id } }), 'daybook/entry/target-invalid')
    expect(count(env.db, 'entries')).toBe(0)
    expect(env.s.entries.inbox()).toEqual([])
    // ID 前缀和类型对不上是参数错误
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'task', id: projectId } }), 'daybook/invalid-params', 'target.id')
  })

  it('正文超过 1,000,000 个字符：新建和编辑都报 entry/too-long（带上限说明），不报 invalid-params，原文不变', () => {
    const entry = env.s.entries.create({ body: '原文', target: { kind: 'inbox' } })
    const long = 'a'.repeat(1_000_001)
    expectError(() => env.s.entries.create({ body: long, target: { kind: 'inbox' } }), 'daybook/entry/too-long')
    expectError(() => env.s.entries.update({ id: entry.id, body: long }), 'daybook/entry/too-long')
    expect(count(env.db, 'entries')).toBe(1)
    expect(env.s.entries.update({ id: entry.id, body: 'a'.repeat(1_000_000) }).body).toHaveLength(1_000_000)
  })

  it('会话目标：会话的任务或项目在输入期间被归档，同样失效（R-02 边界），不落进已归档的任务', () => {
    const session = env.s.sessions.start({ taskId })
    const target = { kind: 'session', id: session.id } as const
    env.s.tasks.archive({ id: taskId })
    expectError(() => env.s.entries.create({ body: 'x', target }), 'daybook/entry/target-invalid')
    expect(env.s.entries.labelFor(target)).toBeNull()
    env.s.tasks.unarchive({ id: taskId })
    env.s.projects.archive({ id: projectId })
    expectError(() => env.s.entries.create({ body: 'x', target }), 'daybook/entry/target-invalid')
    expect(env.s.entries.labelFor(target)).toBeNull()
    const loose = env.s.entries.create({ body: '收件箱里的', target: { kind: 'inbox' } })
    expectError(() => env.s.entries.reassign({ id: loose.id, target }), 'daybook/entry/target-invalid')
    expect(count(env.db, 'entries', 'task_id IS NOT NULL')).toBe(0)
    // 恢复之后照常可以记到会话里
    env.s.projects.unarchive({ id: projectId })
    expect(env.s.entries.create({ body: 'y', target })).toMatchObject({ sessionId: session.id, taskId, projectId })
  })
})

describe('幂等与草稿竞态（7.6、审查 SEC-06）', () => {
  it('同一个幂等键、同样的内容：返回已有记录，不重复写', () => {
    const first = env.s.entries.create({ body: '只保存一次', target: { kind: 'task', id: taskId }, clientRequestId: 'capture-1' })
    const again = env.s.entries.create({ body: '只保存一次', target: { kind: 'task', id: taskId }, clientRequestId: 'capture-1' })
    expect(again).toEqual(first)
    expect(count(env.db, 'entries')).toBe(1)
    // 选项里的幂等键与参数里的等价
    expect(env.s.entries.create({ body: '只保存一次', target: { kind: 'task', id: taskId } }, { clientRequestId: 'capture-1' })).toEqual(first)
  })

  it('同一个幂等键带着不同的正文或归属：request-reused，原记录不变', () => {
    const first = env.s.entries.create({ body: '原文', target: { kind: 'inbox' }, clientRequestId: 'capture-2' })
    expectError(() => env.s.entries.create({ body: '改过的正文', target: { kind: 'inbox' }, clientRequestId: 'capture-2' }), 'daybook/entry/request-reused')
    expectError(() => env.s.entries.create({ body: '原文', target: { kind: 'task', id: taskId }, clientRequestId: 'capture-2' }),
      'daybook/entry/request-reused')
    expect(env.s.entries.get({ id: first.id }).entry).toEqual(first)
    expect(count(env.db, 'entries')).toBe(1)
  })

  it('幂等键先于归属校验：第一次已保存、之后目标被归档，重试仍拿到原记录', () => {
    const first = env.s.entries.create({ body: '重试', target: { kind: 'task', id: taskId }, clientRequestId: 'capture-3' })
    env.s.tasks.archive({ id: taskId })
    expect(env.s.entries.create({ body: '重试', target: { kind: 'task', id: taskId }, clientRequestId: 'capture-3' })).toEqual(first)
  })

  it('保存之后，同一个幂等键的草稿写入可以被识别并拒绝（requestIdExists）', () => {
    expect(env.s.entries.requestIdExists('capture-4')).toBe(false)
    env.s.entries.create({ body: '保存了', target: { kind: 'inbox' }, clientRequestId: 'capture-4' })
    expect(env.s.entries.requestIdExists('capture-4')).toBe(true)
    expectError(() => env.s.entries.requestIdExists(''), 'daybook/invalid-params')
  })
})

describe('来源类型（R-04）', () => {
  it('AI 来源必须带来源引用；来源被删除后显示「来源已删除」，引用保留原值', () => {
    const conversationId = fakeId('cnv', 1)
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'task', id: taskId } }, { sourceKind: 'ai_conversation' }),
      'daybook/invalid-params', 'sourceRef')
    // 来源类型与引用的对象要配套：对话内容引用对话记录，复盘认识引用复盘，手写的没有引用
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'inbox' } }, { sourceKind: 'ai_conversation', sourceRef: fakeId('rev', 1) }),
      'daybook/invalid-params', 'sourceRef')
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'inbox' } }, { sourceKind: 'review_insight', sourceRef: conversationId }),
      'daybook/invalid-params', 'sourceRef')
    expectError(() => env.s.entries.create({ body: 'x', target: { kind: 'inbox' } }, { sourceRef: conversationId }), 'daybook/invalid-params', 'sourceRef')
    insertConversation(env.db, { id: conversationId, taskId, startedAt: env.clock.now })
    const saved = env.s.entries.create({ body: '从对话保存的认识', target: { kind: 'task', id: taskId } },
      { sourceKind: 'ai_conversation', sourceRef: conversationId })
    expect(saved).toMatchObject({ sourceKind: 'ai_conversation', sourceRef: conversationId })
    expect(env.s.entries.get({ id: saved.id }).sourceDeleted).toBe(false)
    env.db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId)
    const view = env.s.entries.get({ id: saved.id })
    expect(view.sourceDeleted).toBe(true)
    expect(view.entry.sourceRef).toBe(conversationId)

    const reviewId = fakeId('rev', 1)
    const insight = env.s.entries.create({ body: '从复盘保留的认识', target: { kind: 'project', id: projectId } },
      { sourceKind: 'review_insight', sourceRef: reviewId })
    expect(env.s.entries.get({ id: insight.id }).sourceDeleted).toBe(true)
    expect(env.s.entries.create({ body: '手写', target: { kind: 'inbox' } }).sourceKind).toBe('user')
  })

  it('编辑 AI 来源记录的正文，来源标记不变；搜索按新正文', () => {
    const conversationId = fakeId('cnv', 2)
    insertConversation(env.db, { id: conversationId, taskId, startedAt: env.clock.now })
    const saved = env.s.entries.create({ body: '原来的认识', target: { kind: 'task', id: taskId } },
      { sourceKind: 'ai_conversation', sourceRef: conversationId })
    env.clock.now += MINUTE
    const edited = env.s.entries.update({ id: saved.id, body: '改写后的认识' })
    expect(edited).toMatchObject({ body: '改写后的认识', sourceKind: 'ai_conversation', sourceRef: conversationId, updatedAt: env.clock.now })
    expect(search('原来的')).toEqual([])
    expect(search('改写后')).toEqual([saved.id])
    expectError(() => env.s.entries.update({ id: saved.id, body: '  ' }), 'daybook/entry/empty')
  })
})

describe('改归属与收件箱（R-03、T-04）', () => {
  it('收件箱指定到任务：收件箱少一条，任务时间线多一条', () => {
    const entry = env.s.entries.create({ body: '待整理', target: { kind: 'inbox' } })
    expect(env.s.entries.inbox()).toHaveLength(1)
    const moved = env.s.entries.reassign({ id: entry.id, target: { kind: 'task', id: taskId } })
    expect(moved).toMatchObject({ taskId, projectId, sessionId: null })
    expect(env.s.entries.inbox()).toEqual([])
    expect(env.s.tasks.detail({ id: taskId }).entries.map(e => e.entry.id)).toEqual([entry.id])
  })

  it('改到另一个任务时解除原会话；选那个任务的会话时关联它；同一个任务保留原会话', () => {
    const other = env.s.tasks.create({ title: '整理结果', projectId })
    const session = env.s.sessions.start({ taskId })
    const entry = env.s.entries.create({ body: '会话里的记录', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })

    const sameTask = env.s.entries.reassign({ id: entry.id, target: { kind: 'task', id: taskId } })
    expect(sameTask.sessionId).toBe(session.id)

    const toOther = env.s.entries.reassign({ id: entry.id, target: { kind: 'task', id: other.id } })
    expect(toOther).toMatchObject({ taskId: other.id, sessionId: null })
    // 改归属后原会话里不再显示这条记录
    expect(env.s.sessions.detail({ id: session.id }).entries).toEqual([])
    expect(env.s.tasks.detail({ id: other.id }).entries.map(e => e.entry.id)).toEqual([entry.id])

    const otherSession = env.s.sessions.start({ taskId: other.id })
    env.s.sessions.end({ id: otherSession.id })
    const toSession = env.s.entries.reassign({ id: entry.id, target: { kind: 'session', id: otherSession.id } })
    expect(toSession).toMatchObject({ taskId: other.id, sessionId: otherSession.id })

    const toProject = env.s.entries.reassign({ id: entry.id, target: { kind: 'project', id: projectId } })
    expect(toProject).toMatchObject({ projectId, taskId: null, sessionId: null })
    const toInbox = env.s.entries.reassign({ id: entry.id, target: { kind: 'inbox' } })
    expect(toInbox).toMatchObject({ projectId: null, taskId: null, sessionId: null })
  })

  it('改到失效的目标被拒绝，记录不变', () => {
    const entry = env.s.entries.create({ body: 'x', target: { kind: 'task', id: taskId } })
    const archived = env.s.tasks.create({ title: '归档的' })
    env.s.tasks.archive({ id: archived.id })
    expectError(() => env.s.entries.reassign({ id: entry.id, target: { kind: 'task', id: archived.id } }), 'daybook/entry/target-invalid')
    expect(env.s.entries.get({ id: entry.id }).entry).toEqual(entry)
  })
})

describe('删除（T-05、AT-19）', () => {
  /** 复盘版本的模型输出：一条事实引用了这些 ID。 */
  const citing = (...ids: string[]): unknown => ({ facts: [{ text: '事实', sources: ids }] })

  it('删除后返回引用它的对话和复盘数；快照不改写，引用仍在、对象已不存在', () => {
    const entry = env.s.entries.create({ body: '已写出评价标准；实现尚未开始。', target: { kind: 'task', id: taskId } })
    const other = env.s.entries.create({ body: '另一条', target: { kind: 'task', id: taskId } })
    const snapshot = { version: 1, scopeLabel: '任务：实现最小对照', items: [{ type: 'entry', id: entry.id, updatedAt: entry.updatedAt }] }
    insertConversation(env.db, { id: fakeId('cnv', 1), taskId, snapshot, startedAt: env.clock.now })
    insertConversation(env.db, { id: fakeId('cnv', 2), taskId, snapshot: { version: 1, items: [] }, startedAt: env.clock.now })
    insertReview(env.db, {
      id: fakeId('rev', 1),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      versions: [
        { id: fakeId('rvv', 1), snapshot, generatedAt: env.clock.now, parsed: citing(entry.id) },
        { id: fakeId('rvv', 2), snapshot, generatedAt: env.clock.now, parsed: citing(entry.id) },
      ],
    })
    // 删除确认框先问引用数（只读，不改任何东西），删除时返回的数和它一致
    const before = env.h['entries.references']({ id: entry.id })
    expect(before).toEqual({ conversations: 1, reviews: 1 })
    expect(env.s.entries.references({ id: other.id })).toEqual({ conversations: 0, reviews: 0 })
    expect(env.s.entries.get({ id: entry.id }).entry).toEqual(entry)
    const result = env.s.entries.remove({ id: entry.id })
    expect(result).toEqual({ referencedBy: before })
    expectError(() => env.s.entries.get({ id: entry.id }), 'daybook/not-found', 'entry')
    // 快照只存引用：还在，界面按 ID 查不到即显示「来源已删除」
    const stored = env.db.prepare('SELECT snapshot_json FROM conversations WHERE id = ?').get(fakeId('cnv', 1))?.['snapshot_json']
    expect(String(stored)).toContain(entry.id)
    expect(search('评价标准')).toEqual([])
    expect(search('另一条')).toEqual([other.id])
    expectError(() => env.s.entries.remove({ id: entry.id }), 'daybook/not-found', 'entry')
    expectError(() => env.s.entries.references({ id: entry.id }), 'daybook/not-found', 'entry')
    expectError(() => env.h['entries.references']({ id: taskId }), 'daybook/invalid-params', 'id')
  })

  it('引用数按带引号的 ID 精确匹配：ID 里的 _ 不当通配符，别的 ID 的前缀也不算', () => {
    const entry = env.s.entries.create({ body: '被引用的记录', target: { kind: 'task', id: taskId } })
    // 把 ID 的 _ 换成别的字符、或者 ID 只是更长字符串的一部分，都不是引用
    const lookalike = entry.id.replace('_', 'x')
    insertConversation(env.db, { id: fakeId('cnv', 5), taskId, snapshot: { items: [{ type: 'entry', id: lookalike }] }, startedAt: env.clock.now })
    insertConversation(env.db, { id: fakeId('cnv', 6), taskId, snapshot: { note: `${entry.id}0` }, startedAt: env.clock.now })
    insertReview(env.db, {
      id: fakeId('rev', 5),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      versions: [{ id: fakeId('rvv', 5), snapshot: { items: [{ type: 'entry', id: entry.id }] }, generatedAt: env.clock.now, parsed: citing(entry.id) }],
    })
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 0, reviews: 1 })
  })

  it('引用只数实际发送的条目：快照里被排除、被截取或别的字段提到它都不算（审查 S3-data-3）', () => {
    const entry = env.s.entries.create({ body: '没发给模型的记录', target: { kind: 'task', id: taskId } })
    const ref = { type: 'entry', id: entry.id, updatedAt: entry.updatedAt }
    const elsewhere = [
      { items: [], excluded: [ref], truncated: [] },
      { items: [], excluded: [], truncated: [ref] },
      { items: [], sources: { [entry.id]: { status: 'ok' } } },
    ]
    elsewhere.forEach((snapshot, i) => {
      insertConversation(env.db, { id: fakeId('cnv', 10 + i), taskId, snapshot, startedAt: env.clock.now })
    })
    insertReview(env.db, {
      id: fakeId('rev', 10),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      // 模型写了这个 ID 也不算：引用了材料以外的 ID，复盘页标的是「来源无效」
      versions: elsewhere.map((snapshot, i) => ({ id: fakeId('rvv', 10 + i), snapshot, generatedAt: env.clock.now, parsed: citing(entry.id) })),
    })
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 0, reviews: 0 })

    // 同一份复盘的另一个版本发送并引用了它：按份数算一次
    insertReview(env.db, {
      id: fakeId('rev', 11),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      versions: [
        { id: fakeId('rvv', 20), snapshot: { items: [ref] }, generatedAt: env.clock.now, parsed: citing(entry.id) },
        { id: fakeId('rvv', 21), snapshot: { items: [ref], excluded: [ref] }, generatedAt: env.clock.now, parsed: citing(entry.id) },
      ],
    })
    insertConversation(env.db, { id: fakeId('cnv', 20), taskId, snapshot: { items: [ref], truncated: [] }, startedAt: env.clock.now })
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 1, reviews: 1 })
  })

  it('复盘发送了但正文没引用的记录不算引用：复盘页不给它画芯片，确认框不能说引用会标为来源已删除（审查 S3-data-3）', () => {
    const cited = env.s.entries.create({ body: '模型引用了这条', target: { kind: 'task', id: taskId } })
    const uncited = env.s.entries.create({ body: '发送了但没被引用', target: { kind: 'task', id: taskId } })
    const items = [cited, uncited].map(entry => ({ type: 'entry', id: entry.id, updatedAt: entry.updatedAt }))
    insertReview(env.db, {
      id: fakeId('rev', 50),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      versions: [{ id: fakeId('rvv', 50), snapshot: { items }, generatedAt: env.clock.now, parsed: citing(cited.id) }],
    })
    expect(env.s.entries.references({ id: cited.id })).toEqual({ conversations: 0, reviews: 1 })
    expect(env.s.entries.references({ id: uncited.id })).toEqual({ conversations: 0, reviews: 0 })

    // 另一个版本引用了它：这份复盘切到那一版时看得到标记，算一份
    insertReview(env.db, {
      id: fakeId('rev', 51),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      versions: [
        { id: fakeId('rvv', 51), snapshot: { items }, generatedAt: env.clock.now, parsed: citing(cited.id) },
        { id: fakeId('rvv', 52), snapshot: { items }, generatedAt: env.clock.now, parsed: citing(uncited.id) },
      ],
    })
    expect(env.s.entries.references({ id: uncited.id })).toEqual({ conversations: 0, reviews: 1 })
    expect(env.s.entries.remove({ id: uncited.id })).toEqual({ referencedBy: { conversations: 0, reviews: 1 } })
  })

  it('工具返回过它的对话也算引用，和快照里发送过的是同一段对话时只算一次（审查 S3-data-3）', () => {
    const entry = env.s.entries.create({ body: '模型经工具读过的记录', target: { kind: 'task', id: taskId } })
    const other = env.s.entries.create({ body: '没人读过的记录', target: { kind: 'task', id: taskId } })
    const markReturned = (conversationId: string): void => {
      env.db.prepare('INSERT INTO conversation_returned_ids (conversation_id, material_id, first_returned_at) VALUES (?, ?, ?)')
        .run(conversationId, entry.id, env.clock.now)
    }
    insertConversation(env.db, { id: fakeId('cnv', 30), taskId, snapshot: { items: [] }, startedAt: env.clock.now })
    markReturned(fakeId('cnv', 30))
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 1, reviews: 0 })
    insertConversation(env.db, { id: fakeId('cnv', 31), taskId, snapshot: { items: [{ type: 'entry', id: entry.id }] }, startedAt: env.clock.now })
    markReturned(fakeId('cnv', 31))
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 2, reviews: 0 })
    expect(env.s.entries.references({ id: other.id })).toEqual({ conversations: 0, reviews: 0 })
    expect(env.s.entries.remove({ id: entry.id })).toEqual({ referencedBy: { conversations: 2, reviews: 0 } })
  })

  it('坏快照挡不住删除：不是合法 JSON、items 含非对象元素、没有 items，都按没有引用算（审查 S3-data-3）', () => {
    const entry = env.s.entries.create({ body: '要删除的记录', target: { kind: 'task', id: taskId } })
    const quoted = `"${entry.id}"`
    const broken = [
      `{ not json ${quoted}`,
      JSON.stringify({ items: ['abc', 1, null, ['x']], note: entry.id }),
      JSON.stringify({ other: entry.id }),
      JSON.stringify({ items: null, excluded: [entry.id] }),
    ]
    broken.forEach((text, i) => {
      const id = fakeId('cnv', 40 + i)
      insertConversation(env.db, { id, taskId, snapshot: { items: [] }, startedAt: env.clock.now })
      env.db.prepare('UPDATE conversations SET snapshot_json = ? WHERE id = ?').run(text, id)
    })
    insertReview(env.db, {
      id: fakeId('rev', 40),
      scope: { kind: 'project', projectId },
      projectIds: [projectId],
      // 正文引用了它、快照却读不出来：一样按没有引用算，不能抛错
      versions: broken.map((snapshot, i) => ({ id: fakeId('rvv', 40 + i), snapshot, generatedAt: env.clock.now, parsed: citing(entry.id) })),
    })
    expect(env.s.entries.references({ id: entry.id })).toEqual({ conversations: 0, reviews: 0 })
    expect(env.s.entries.remove({ id: entry.id })).toEqual({ referencedBy: { conversations: 0, reviews: 0 } })
    expectError(() => env.s.entries.get({ id: entry.id }), 'daybook/not-found', 'entry')
  })
})

describe('归属选择器（9.6）', () => {
  it('列出未归档的任务和项目（所在项目也未归档）+ 收件箱；按名称搜索', () => {
    const archivedProject = env.s.projects.create({ name: '周会纪要' }).project
    const hidden = env.s.tasks.create({ title: '隐藏的任务', projectId: archivedProject.id })
    env.s.projects.archive({ id: archivedProject.id })
    const archivedTask = env.s.tasks.create({ title: '归档的任务' })
    env.s.tasks.archive({ id: archivedTask.id })
    const doing = env.s.tasks.create({ title: 'Baseline 对照' })
    env.s.tasks.setStatus({ id: doing.id, status: 'doing' })

    const all = env.s.entries.searchTargets('')
    const ids = all.map(o => (o.target.kind === 'inbox' ? 'inbox' : o.target.id))
    expect(ids).not.toContain(hidden.id)
    expect(ids).not.toContain(archivedTask.id)
    expect(ids).not.toContain(archivedProject.id)
    expect(ids[0]).toBe(doing.id)
    expect(ids).toContain(taskId)
    expect(ids).toContain(projectId)
    expect(all.at(-1)).toEqual({ target: { kind: 'inbox' }, title: '', projectName: null, projectId: null, projectColor: null })
    expect(all.find(o => o.target.kind === 'task' && o.target.id === taskId)?.projectName).toBe('完成一个小规模方案验证')

    // 大小写、全角半角不敏感；任务也按所在项目名匹配
    expect(env.s.entries.searchTargets('ＢＡＳＥ').map(o => o.title)).toEqual(['Baseline 对照', ''])
    const byProject = env.s.entries.searchTargets('方案验证').map(o => o.title)
    expect(byProject).toEqual(['实现最小对照', '完成一个小规模方案验证', ''])
  })

  it('labelFor：任务、会话显示任务名和项目名，项目显示项目名，收件箱为空串；失效时为 null', () => {
    const session = env.s.sessions.start({ taskId })
    expect(env.s.entries.labelFor({ kind: 'task', id: taskId })).toEqual({
      target: { kind: 'task', id: taskId }, title: '实现最小对照', projectName: '完成一个小规模方案验证',
    })
    expect(env.s.entries.labelFor({ kind: 'session', id: session.id })?.title).toBe('实现最小对照')
    expect(env.s.entries.labelFor({ kind: 'project', id: projectId })).toEqual({
      target: { kind: 'project', id: projectId }, title: '完成一个小规模方案验证', projectName: null,
    })
    expect(env.s.entries.labelFor({ kind: 'inbox' })).toEqual({ target: { kind: 'inbox' }, title: '', projectName: null })
    env.s.tasks.archive({ id: taskId })
    expect(env.s.entries.labelFor({ kind: 'task', id: taskId })).toBeNull()
    expect(env.s.entries.labelFor({ kind: 'session', id: fakeId('wss', 3) })).toBeNull()
  })
})
