// 对话记录与 daybook_* 工具（需求 X-03、X-04、X-06、AT-13、AT-38、AT-39；design-spec 10.3、10.4、10.6；
// testing-plan 3「conversations-tools」与 3.2 的补充用例）：真实的临时库，Host 换成按真实顺序先绑定再发消息的替身；
// 最后一组经真实的 socket 服务和 FakeHost 走一遍接线（bindSession 只接受同一条连接上在途的请求）。

import { mkdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wireAi } from '../../../src/app/main/ai-wiring.ts'
import { Companion } from '../../../src/app/main/companion.ts'
import { conversationOfSession } from '../../../src/app/main/domain/ai/records.ts'
import { readExportData, replaceAllData } from '../../../src/app/main/domain/dataio.ts'
import { AI_STRINGS, tAi } from '../../../src/app/main/domain/ai/strings.ts'
import { openDatabase } from '../../../src/app/main/store/db.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { placeholders } from '../../../src/shared/i18n/index.ts'
import { MAX_PENDING_PER_CONVERSATION } from '../../../src/app/main/domain/proposals.ts'
import { buildPackage, escapeJsonForModel, scopeKey, toSnapshot } from '../../../src/shared/materials.ts'
import type { MaterialsToolResult, ProposeToolResult, ScopeToolResult, SearchToolResult, StatsToolResult } from '../../../src/shared/tools.ts'
import type { AppStatus, ConversationSummary, MaterialItem, Scope } from '../../../src/shared/types.ts'
import { collectScopeRows } from '../../../src/app/main/domain/materials.ts'
import { START_TIME, startCompanion, type Harness, type HarnessOptions } from '../main/infra/companion-harness.ts'
import { trapProcessErrors, useTempDir, waitUntil } from '../main/infra/helpers.ts'
import {
  B_MARKERS, call, CALLER, createAiEnv, MODEL, request, seed, startConversation, type AiEnv, type Seed,
} from './ai/helpers.ts'
import { at, count, expectError, MINUTE, SHANGHAI } from './helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('ai-wiring')

let env: AiEnv
let data: Seed

beforeEach(() => {
  env = createAiEnv()
  data = seed(env)
})

afterEach(() => {
  env.close()
})

const taskScope = (): Scope => ({ kind: 'task', taskId: data.a.task })
const projectScope = (): Scope => ({ kind: 'project', projectId: data.a.project })

function status(id: string): string {
  return String(env.db.prepare('SELECT status FROM conversations WHERE id = ?').get(id)?.['status'])
}

function scopeTool(chain: string[]): ScopeToolResult {
  return env.ai.tools.scope(call({}, chain), CALLER)
}

function materials(chain: string[], args: Record<string, unknown> = {}): MaterialsToolResult {
  return env.ai.tools.materials(call(args, chain), CALLER)
}

function search(chain: string[], query: string, limit?: number): SearchToolResult {
  return env.ai.tools.search(call(limit === undefined ? { query } : { query, limit }, chain), CALLER)
}

function stats(chain: string[]): StatsToolResult {
  return env.ai.tools.stats(call({}, chain), CALLER)
}

function propose(chain: string[], proposals: unknown[], callId = 'call_0'): ProposeToolResult {
  return env.ai.tools.propose(call({ proposals }, chain, callId), CALLER)
}

/** 读完全部页。 */
function allMaterials(chain: string[], args: Record<string, unknown> = {}): MaterialsToolResult['items'] {
  const items: MaterialsToolResult['items'] = []
  let cursor = ''
  for (let page = 0; page < 100; page++) {
    const result = materials(chain, cursor === '' ? args : { ...args, cursor })
    items.push(...result.items)
    cursor = result.nextCursor
    if (cursor === '') break
  }
  return items
}

function returned(conversationId: string): string[] {
  return env.db.prepare('SELECT material_id FROM conversation_returned_ids WHERE conversation_id = ? ORDER BY material_id')
    .all(conversationId).map(row => String(row['material_id']))
}

function expectNoProjectB(text: string): void {
  for (const marker of B_MARKERS) expect(text).not.toContain(marker)
  for (const id of [data.b.project, data.b.task, data.b.block, data.b.session, data.b.entry, data.busy]) expect(text).not.toContain(id)
}

/**
 * 按入口 index.ts 的顺序起一个小程序：先 wireAi 再 start（扩展在 socket 服务建立、数据库打开之前就接上）。
 * startCompanion 自己调用 start()，这里只在那一次调用里先接上 AI，之后还原。
 */
async function startWired(home: string, options: HarnessOptions = {}): Promise<Harness> {
  const start = vi.spyOn(Companion.prototype, 'start').mockImplementationOnce(function (this: Companion): void {
    start.mockRestore()
    wireAi(this)
    this.start()
  })
  try {
    return await startCompanion(home, options)
  } finally {
    start.mockRestore()
  }
}

describe('AI 链路的文案字典', () => {
  it('中英两份键一致、同一键的占位符一致、没有空串', () => {
    expect(Object.keys(AI_STRINGS.en).sort()).toEqual(Object.keys(AI_STRINGS.zh).sort())
    for (const key of Object.keys(AI_STRINGS.zh) as Array<keyof typeof AI_STRINGS.zh>) {
      expect(AI_STRINGS.zh[key], key).not.toBe('')
      expect(AI_STRINGS.en[key], key).not.toBe('')
      expect(placeholders(AI_STRINGS.en[key]), key).toEqual(placeholders(AI_STRINGS.zh[key]))
    }
  })
})

// ───────────────────────────── 开对话 ─────────────────────────────

describe('开对话（10.3）', () => {
  it('成功：先绑定会话再发消息，记录变为 active；第一条消息首行是 /daybook-coach；requestId 由记录 ID 推出', async () => {
    const { conversationId, sessionId } = await startConversation(env, taskScope(), { question: '这周怎么推进？' })
    const params = env.coach.calls[0]!
    expect(params).toMatchObject({ conversationId, requestId: `daybook-${conversationId}`, clientTimeZone: SHANGHAI })
    expect(params.reuseSessionId).toBeUndefined()
    const lines = params.firstMessage.split('\n')
    expect(lines[0]).toBe('/daybook-coach')
    expect(lines[1]).toBe('这周怎么推进？')
    expect(params.firstMessage).toContain('<daybook_materials')
    expect(params.firstMessage).toContain(escapeJsonForModel('甲的记录：评价标准还没定'))
    const detail = env.ai.conversations.get({ id: conversationId })
    expect(detail.summary).toMatchObject({
      status: 'active', mode: 'materials', sharing: true, includeNewMaterial: false, taskId: data.a.task, projectId: null,
      dshSessionId: sessionId, hostProfile: 'web', model: MODEL, scopeLabel: '任务「甲任务一」',
    })
    expect(detail.openingQuestion).toBe('这周怎么推进？')
    expect(detail.sources.map(source => source.status)).toEqual(detail.sources.map(() => 'ok'))
    // 出现在任务页和项目页的时间线上（X-06）
    expect(env.s.tasks.detail({ id: data.a.task }).conversations.map(c => c.id)).toEqual([conversationId])
    expect(env.s.projects.get({ id: data.a.project }).timeline.some(i => i.kind === 'conversation' && i.conversation.id === conversationId)).toBe(true)
  })

  it('只附加范围：第一条消息只有范围标签、日期边界和统计，不带任何条目；引用依据里没有「实际发送的」', async () => {
    await startConversation(env, taskScope(), { mode: 'scope-only' })
    const message = env.coach.lastMessage()
    expect(message).toContain(escapeJsonForModel('"items":[]'))
    expect(message).toContain('daybook_materials')
    expect(message).not.toContain(escapeJsonForModel('甲的记录'))
    const result = propose(['session-1'], [{ type: 'save_entry', body: '认识', sourceIds: [data.a.entry], reason: '' }])
    expect(result.results[0]).toMatchObject({ sourceCheck: 'invalid', invalidSourceIds: [data.a.entry] })
    // 经工具读过之后就可以引用
    allMaterials(['session-1'])
    const later = propose(['session-1'], [{ type: 'save_entry', body: '认识', sourceIds: [data.a.entry], reason: '' }], 'call_1')
    expect(later.results[0]).toMatchObject({ sourceCheck: 'valid', invalidSourceIds: [] })
  })

  it('还没绑定就失败：删除对话记录，原因原样交回；dsh 不在线时连记录都不建', async () => {
    env.coach.behavior = 'create-fails'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ info: { code: 'daybook/coach/create-failed' } })
    expect(count(env.db, 'conversations')).toBe(0)
    env.coach.offline = 'offline'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ code: 'daybook/host/offline' })
    env.coach.offline = 'target-offline'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ code: 'daybook/host/target-offline' })
    expect(count(env.db, 'conversations')).toBe(0)
    expect(env.coach.calls).toHaveLength(1)
  })

  it('「和教练聊」的范围只能是任务或项目', async () => {
    const range: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    await expect(startConversation(env, range)).rejects.toMatchObject({ code: 'daybook/scope/invalid' })
    await expect(env.ai.conversations.start({ ...request(taskScope()), mode: 'unscoped', question: '' })).rejects.toMatchObject({ code: 'daybook/invalid-params' })
  })

  it('绑定后第一条消息明确失败：保留 starting 和会话 ID；重试复用那个会话，requestId 不变，成功后 active', async () => {
    env.coach.behavior = 'prompt-fails'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ info: { code: 'daybook/coach/prompt-failed' } })
    const [row] = env.db.prepare('SELECT id, status, dsh_session_id FROM conversations').all()
    const id = String(row?.['id'])
    expect(row).toMatchObject({ status: 'starting', dsh_session_id: 'session-1' })
    // 没开成的 starting 记录不算附加范围
    expect(scopeTool(['session-1'])).toMatchObject({ attached: false })
    env.coach.behavior = 'ok'
    const retried = await env.ai.conversations.start({ ...request(taskScope()), mode: 'materials', question: '', retryOf: id })
    expect(retried).toEqual({ conversationId: id, sessionId: 'session-1' })
    expect(env.coach.calls[1]).toMatchObject({ conversationId: id, requestId: `daybook-${id}`, reuseSessionId: 'session-1' })
    expect(status(id)).toBe('active')
    expect(count(env.db, 'conversations')).toBe(1)
    // 只能重试没开成、绑定过的记录
    await expect(env.ai.conversations.start({ ...request(taskScope()), mode: 'materials', question: '', retryOf: id }))
      .rejects.toMatchObject({ code: 'daybook/invalid-params', detail: 'retryOf' })
  })

  it('重试带上已改归属的排除项：不把它写回已清除的范围记忆', async () => {
    const scope = taskScope()
    const key = scopeKey(scope)
    env.coach.behavior = 'prompt-fails'
    await expect(startConversation(env, scope, { exclusions: [data.a.entry] }))
      .rejects.toMatchObject({ info: { code: 'daybook/coach/prompt-failed' } })
    const id = env.coach.calls[0]!.conversationId
    const exclusions = env.ai.conversations.get({ id }).snapshot?.excluded.map(ref => ref.id) ?? []
    expect(exclusions).toEqual([data.a.entry])
    const memory = env.db.prepare('SELECT excluded_json FROM scope_memory WHERE scope_key = ?')
    expect(memory.get(key)).toEqual({ excluded_json: JSON.stringify([data.a.entry]) })

    env.s.entries.reassign({ id: data.a.entry, target: { kind: 'task', id: data.b.task } })
    env.ai.materials.restoreExclusions({ scope })
    expect(memory.get(key)).toBeUndefined()

    env.coach.behavior = 'ok'
    await expect(env.ai.conversations.start({ ...request(scope, { exclusions }), mode: 'materials', question: '', retryOf: id }))
      .resolves.toEqual({ conversationId: id, sessionId: 'session-1' })
    expect(env.coach.lastMessage()).not.toContain(data.a.entry)
    expect(memory.get(key)).toBeUndefined()
  })

  it('绑定后超时或连接断开：结果不明，记录改为 unknown，工具按未附加范围处理', async () => {
    env.coach.behavior = 'timeout'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ code: 'daybook/conversation/unknown-result' })
    env.coach.behavior = 'closed'
    await expect(startConversation(env, projectScope())).rejects.toMatchObject({ code: 'daybook/conversation/unknown-result' })
    const rows = env.db.prepare('SELECT status, dsh_session_id FROM conversations ORDER BY dsh_session_id').all()
    expect(rows).toEqual([{ status: 'unknown', dsh_session_id: 'session-1' }, { status: 'unknown', dsh_session_id: 'session-2' }])
    expect(scopeTool(['session-1'])).toMatchObject({ attached: false })
  })

  it('Host 回复的会话和绑定的不是同一个：不当作附加了范围的对话，记录改为 unknown', async () => {
    env.coach.behavior = 'mismatch'
    await expect(startConversation(env, taskScope())).rejects.toMatchObject({ code: 'daybook/conversation/unknown-result' })
    expect(env.db.prepare('SELECT status, dsh_session_id FROM conversations').all()).toEqual([{ status: 'unknown', dsh_session_id: 'session-1' }])
    expect(scopeTool(['session-elsewhere'])).toMatchObject({ attached: false })
    expect(scopeTool(['session-1'])).toMatchObject({ attached: false })
  })

  it('小程序启动时：没绑定、超过 10 分钟的 starting 删除，没到的留着；绑定过的 starting 改为 unknown', () => {
    const insert = env.db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new,
      project_id, task_id, opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
      VALUES (?, ?, 'materials', NULL, NULL, NULL, 1, 0, NULL, ?, '', ?, NULL, NULL, ?, ?, ?)`)
    const old = env.clock.now - 11 * MINUTE
    const recent = env.clock.now - 2 * MINUTE
    insert.run('cnv_00000000000000000000000000000001', 'starting', data.a.task, null, old, old, old)
    insert.run('cnv_00000000000000000000000000000002', 'starting', data.a.task, null, recent, recent, recent)
    insert.run('cnv_00000000000000000000000000000003', 'starting', data.a.task, 'session-9', old, old, old)
    insert.run('cnv_00000000000000000000000000000004', 'active', data.a.task, 'session-8', old, old, old)
    expect(env.ai.conversations.cleanupOnStartup()).toEqual({ removed: 1, unknown: 1 })
    const rows = env.db.prepare('SELECT id, status FROM conversations ORDER BY id').all().map(r => [r['id'], r['status']])
    expect(rows).toEqual([
      ['cnv_00000000000000000000000000000002', 'starting'],
      ['cnv_00000000000000000000000000000003', 'unknown'],
      ['cnv_00000000000000000000000000000004', 'active'],
    ])
    expect(env.ai.conversations.cleanupOnStartup()).toEqual({ removed: 0, unknown: 0 })
  })

  it('bindSession 只接受正在开的对话、状态 starting、还没绑定或绑定的就是这个会话（审查 SEC-12）', async () => {
    const bind = (conversationId: string, sessionId: string): void => {
      env.ai.conversations.bindSession({ conversationId, sessionId, hostProfile: 'web', model: null }, CALLER)
    }
    env.coach.behavior = 'hold'
    const pending = startConversation(env, taskScope())
    await waitUntil(() => env.coach.calls.length === 1 && status(env.coach.calls[0]!.conversationId) === 'starting')
    const id = env.coach.calls[0]!.conversationId
    await waitUntil(() => conversationOfSession(env.db, 'session-1') !== null)
    // 同一个会话再绑一次没问题；换一个会话不行
    bind(id, 'session-1')
    expectError(() => {
      bind(id, 'session-other')
    }, 'daybook/invalid-params', 'conversation is bound to another session')
    // 绑定之后、Host 回复之前：Agent 第一步调用的工具已经能看到范围（先绑定再发消息的目的）
    expect(scopeTool(['session-1'])).toMatchObject({ attached: true, conversationId: id })
    env.coach.release()
    await pending
    // 已经开成的对话、不在开的对话都不接受
    expectError(() => {
      bind(id, 'session-1')
    }, 'daybook/invalid-params', 'conversation is not starting')
    expectError(() => {
      bind('cnv_00000000000000000000000000000077', 'session-5')
    }, 'daybook/invalid-params', 'conversation is not starting')
    expectError(() => {
      bind(id, 'bad session id')
    }, 'daybook/invalid-params', 'sessionId')
  })
})

// ───────────────────────────── 对话记录 ─────────────────────────────

describe('对话记录的查看与管理（X-06）', () => {
  it('删除任务后从它发起的对话仍能找到：有项目的留在项目时间线上，没有项目的列进收件箱（审查 #39）', async () => {
    const conversationIds = (projectId: string): string[] => env.s.projects.get({ id: projectId }).timeline
      .flatMap(item => (item.kind === 'conversation' ? [item.conversation.id] : []))
    const { conversationId } = await startConversation(env, { kind: 'task', taskId: data.a.task2 })
    const project = await startConversation(env, { kind: 'project', projectId: data.a.project })
    expect(conversationIds(data.a.project)).toEqual(expect.arrayContaining([conversationId, project.conversationId]))
    env.s.tasks.remove({ id: data.a.task2 })
    expect(conversationIds(data.a.project)).toEqual(expect.arrayContaining([conversationId, project.conversationId]))
    expect(env.ai.conversations.get({ id: conversationId }).summary).toMatchObject({ taskId: data.a.task2, projectId: data.a.project })
    expect(env.ai.conversations.orphaned()).toEqual([])

    // 没有项目的任务：删除后 project_id 仍为空，收件箱能列出
    const loose = env.s.tasks.create({ title: '收件箱里的任务' }).id
    const orphan = await startConversation(env, { kind: 'task', taskId: loose })
    expect(env.ai.conversations.orphaned()).toEqual([])
    env.s.tasks.remove({ id: loose })
    expect(env.ai.conversations.orphaned().map(item => item.id)).toEqual([orphan.conversationId])
    expect(env.ai.conversations.get({ id: orphan.conversationId }).summary).toMatchObject({ taskId: loose, projectId: null })
  })

  it('详情：快照里每条来源现在的状态（已修改、已删除）、产生的建议、确认后保存的记录', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    env.clock.now += MINUTE
    env.s.entries.update({ id: data.a.entry, body: '改过了' })
    env.s.blocks.remove({ id: data.a.block })
    const proposed = propose(['session-1'], [{ type: 'save_entry', body: '保留这个认识', sourceIds: [data.a.task], reason: '' }])
    const proposalId = proposed.results[0]!.id
    env.ai.proposals.confirm({ items: [{ id: proposalId }] })
    const detail = env.ai.conversations.get({ id: conversationId })
    const statusOf = (id: string): string | undefined => detail.sources.find(source => source.ref.id === id)?.status
    expect(statusOf(data.a.entry)).toBe('modified')
    expect(statusOf(data.a.block)).toBe('deleted')
    expect(statusOf(data.a.task)).toBe('ok')
    expect(detail.proposals.map(view => view.proposal.id)).toEqual([proposalId])
    expect(detail.savedEntries.map(view => view.entry.body)).toEqual(['保留这个认识'])
    expect(detail.savedEntries[0]?.entry).toMatchObject({ sourceKind: 'ai_conversation', sourceRef: conversationId, taskId: data.a.task })
    expectError(() => env.ai.conversations.get({ id: 'cnv_00000000000000000000000000000099' }), 'daybook/not-found', 'conversation')
  })

  it('删除：只删记录（可以同时拒绝待确认建议）；保存的记录显示「来源已删除」；之后那个会话的工具按未附加范围处理', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    const result = propose(['session-1'], [
      { type: 'create_task', title: '一', sourceIds: [], reason: '' },
      { type: 'save_entry', body: '二', sourceIds: [], reason: '' },
    ])
    env.ai.proposals.confirm({ items: [{ id: result.results[1]!.id }] })
    env.ai.conversations.remove({ id: conversationId, rejectPending: true })
    expect(count(env.db, 'conversations')).toBe(0)
    expect(count(env.db, 'conversation_returned_ids')).toBe(0)
    expect(env.ai.proposals.find(result.results[0]!.id)?.status).toBe('rejected')
    const saved = env.s.entries.listForTask(data.a.task).find(view => view.entry.body === '二')
    expect(saved?.sourceDeleted).toBe(true)
    expect(saved?.entry.sourceRef).toBe(conversationId)
    expect(scopeTool(['session-1'])).toMatchObject({ attached: false })
    // 不拒绝时建议留着
    await startConversation(env, taskScope())
    const kept = propose(['session-2'], [{ type: 'create_task', title: '三', sourceIds: [], reason: '' }])
    env.ai.conversations.remove({ id: conversationOfSession(env.db, 'session-2')!.id, rejectPending: false })
    expect(env.ai.proposals.find(kept.results[0]!.id)?.status).toBe('pending')
  })

  describe('删除记录的引用（审查 S3-data-3）', () => {
    const statusIn = (conversationId: string, id: string): string | undefined =>
      env.ai.conversations.get({ id: conversationId }).sources.find(source => source.ref.id === id)?.status

    it('工具读过的新记录：确认框报有引用，删除后对话页标来源已删除；还在的不多列', async () => {
      const { conversationId } = await startConversation(env, taskScope())
      env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
      env.clock.now += MINUTE
      const read = env.s.entries.create({ body: '开对话之后新增、经工具读到的记录', target: { kind: 'task', id: data.a.task } })
      const kept = env.s.entries.create({ body: '同样读到、一直留着的记录', target: { kind: 'task', id: data.a.task } })
      const unread = env.s.entries.create({ body: '没人读过的记录', target: { kind: 'project', id: data.b.project } })
      expect(allMaterials(['session-1'], { type: 'entry' }).map(item => item.id)).toEqual(expect.arrayContaining([read.id, kept.id]))
      expect(returned(conversationId)).toEqual(expect.arrayContaining([read.id, kept.id]))

      expect(env.s.entries.references({ id: read.id })).toEqual({ conversations: 1, reviews: 0 })
      expect(env.s.entries.references({ id: unread.id })).toEqual({ conversations: 0, reviews: 0 })
      // 删除之前对话页不多列工具读到的、还在的对象
      expect(statusIn(conversationId, read.id)).toBeUndefined()

      expect(env.s.entries.remove({ id: read.id })).toEqual({ referencedBy: { conversations: 1, reviews: 0 } })
      const detail = env.ai.conversations.get({ id: conversationId })
      const source = detail.sources.find(item => item.ref.id === read.id)
      expect(source).toMatchObject({ status: 'deleted', ref: { type: 'entry', id: read.id } })
      // 快照不改写；还在的工具结果不列；快照里发送过的条目照常列
      expect(detail.snapshot?.items.map(ref => ref.id)).not.toContain(read.id)
      expect(detail.sources.map(item => item.ref.id)).not.toContain(kept.id)
      expect(statusIn(conversationId, data.a.entry)).toBe('ok')
    })

    it('工具读过、也在快照里的条目只列一次；工具读过的非记录对象删除后同样标出，类型按 ID 前缀', async () => {
      const { conversationId } = await startConversation(env, taskScope())
      env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
      env.clock.now += MINUTE
      const block = env.s.blocks.create({
        kind: 'task', taskId: data.a.task, title: '', startAt: at(SHANGHAI, '2026-11-20', '09:00'), endAt: at(SHANGHAI, '2026-11-20', '10:00'), note: '',
      })
      allMaterials(['session-1'])
      expect(returned(conversationId)).toEqual(expect.arrayContaining([data.a.entry, block.id]))
      env.s.entries.remove({ id: data.a.entry })
      env.s.blocks.remove({ id: block.id })
      const detail = env.ai.conversations.get({ id: conversationId })
      expect(detail.sources.filter(item => item.ref.id === data.a.entry)).toHaveLength(1)
      expect(detail.sources.find(item => item.ref.id === block.id)).toMatchObject({ status: 'deleted', ref: { type: 'block' } })
      // 恢复来的表里认不出类型的 ID 不列出来
      env.db.prepare('INSERT INTO conversation_returned_ids (conversation_id, material_id, first_returned_at) VALUES (?, ?, ?)')
        .run(conversationId, 'not-a-material-id', env.clock.now)
      expect(env.ai.conversations.get({ id: conversationId }).sources.map(item => item.ref.id)).not.toContain('not-a-material-id')
    })

    it('开对话时被排除的记录不算引用，删除后对话页也没有来源已删除', async () => {
      const { conversationId } = await startConversation(env, taskScope(), { exclusions: [data.a.entry] })
      expect(env.ai.conversations.get({ id: conversationId }).snapshot?.excluded.map(ref => ref.id)).toContain(data.a.entry)
      expect(env.s.entries.references({ id: data.a.entry })).toEqual({ conversations: 0, reviews: 0 })
      expect(env.s.entries.remove({ id: data.a.entry })).toEqual({ referencedBy: { conversations: 0, reviews: 0 } })
      expect(env.ai.conversations.get({ id: conversationId }).sources.filter(item => item.status === 'deleted')).toEqual([])
    })

    it('超预算被截取、没发送的记录不算引用；工具后来读到它才算', async () => {
      const entries = Array.from({ length: 30 }, (_, i) => env.s.entries.create({
        body: `截取用的记录 ${String(i).padStart(2, '0')} ${'长文本'.repeat(40)}`,
        target: { kind: 'task', id: data.a.task },
      }))
      env.budget.value = 900
      const { conversationId } = await startConversation(env, taskScope(), { truncate: true })
      const { snapshot } = env.ai.conversations.get({ id: conversationId })
      const cut = entries.find(entry => snapshot?.truncated.some(ref => ref.id === entry.id))
      expect(cut).toBeDefined()
      if (cut === undefined) return
      expect(snapshot?.items.map(ref => ref.id)).not.toContain(cut.id)
      expect(env.s.entries.references({ id: cut.id })).toEqual({ conversations: 0, reviews: 0 })

      // 截取只影响第一条消息，工具还读得到它：读过之后就是引用了
      env.budget.value = 24_000
      allMaterials(['session-1'], { type: 'entry' })
      expect(returned(conversationId)).toContain(cut.id)
      expect(env.s.entries.references({ id: cut.id })).toEqual({ conversations: 1, reviews: 0 })
      env.s.entries.remove({ id: cut.id })
      expect(statusIn(conversationId, cut.id)).toBe('deleted')
    })
  })

  it('停止共享后工具按未附加范围处理，可以恢复（审查 SEC-08）', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    expect(scopeTool(['session-1'])).toMatchObject({ attached: true })
    const stopped = env.ai.conversations.setSharing({ id: conversationId, sharing: false })
    expect(stopped).toMatchObject<Partial<ConversationSummary>>({ sharing: false, includeNewMaterial: false })
    expect(scopeTool(['session-1'])).toMatchObject({ attached: false })
    expect(materials(['session-1'])).toMatchObject({ attached: false, items: [] })
    // 停止共享期间提交的建议：来源按无范围处理，仍挂在这条对话记录上
    const result = propose(['session-1'], [{ type: 'create_task', title: '停止共享时的建议', sourceIds: [data.a.entry], reason: '' }])
    expect(result.results[0]).toMatchObject({ sourceCheck: 'no-scope' })
    expect(env.ai.proposals.view(result.results[0]!.id).proposal.originId).toBe(conversationId)
    env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
    expect(scopeTool(['session-1'])).toMatchObject({ attached: true })
    expect(env.ai.conversations.get({ id: conversationId }).summary.includeNewMaterial).toBe(true)
  })

  it('在 dsh 里打开：发给记录所属的 profile；它不在线时说明「属于 profile X」；dsh 离线时说明', async () => {
    const { conversationId, sessionId } = await startConversation(env, taskScope())
    await expect(env.ai.conversations.openInDsh({ id: conversationId })).resolves.toEqual({ opened: true, navigated: true })
    expect(env.dsh.opened).toEqual([{ sessionId, profile: 'web' }])
    env.dsh.profiles = ['desktop']
    await expect(env.ai.conversations.openInDsh({ id: conversationId }))
      .resolves.toEqual({ opened: false, navigated: false, message: 'daybook/host/target-offline' })
    env.dsh.profiles = []
    await expect(env.ai.conversations.openInDsh({ id: conversationId }))
      .resolves.toEqual({ opened: false, navigated: false, message: 'daybook/host/offline' })
    expect(env.dsh.opened).toHaveLength(1)
  })
})

// ───────────────────────────── 工具：未附加范围 ─────────────────────────────

describe('工具：未附加范围（AT-39）', () => {
  it('daybook_scope 只给未归档项目和任务的标题与 ID；读材料、搜索、统计都是空的，结果里没有任何正文', () => {
    for (const chain of [['session-plain'], []]) {
      const scope = scopeTool(chain)
      expect(scope.attached).toBe(false)
      if (scope.attached) continue
      expect(scope.note).toBe(tAi('zh', 'tool.unattached'))
      expect(scope.projects.map(p => p.id).sort()).toEqual([data.a.project, data.b.project].sort())
      expect(scope.tasks.map(t => t.id).sort()).toEqual([data.a.task, data.a.task2, data.b.task].sort())
      expect(scope.tasks.find(t => t.id === data.a.task)).toEqual({ id: data.a.task, title: '甲任务一', projectId: data.a.project })
      const everything = JSON.stringify([scope, materials(chain), search(chain, '记录'), stats(chain)])
      for (const text of ['甲的意图', '甲任务的说明', '甲的记录', '收件箱里的一条', 'B-ENTRY', 'B-DESC', 'B-INTENT']) expect(everything).not.toContain(text)
      expect(materials(chain)).toEqual({ attached: false, items: [], nextCursor: '', note: tAi('zh', 'tool.unattached') })
      expect(search(chain, '记录')).toMatchObject({ attached: false, hits: [] })
      expect(stats(chain)).toEqual({ attached: false, note: tAi('zh', 'tool.unattached') })
    }
    expect(count(env.db, 'conversations')).toBe(0)
  })

  it('说明按小程序当前的界面语言', () => {
    env.locale.value = 'en'
    expect(scopeTool(['session-plain'])).toMatchObject({ attached: false, note: tAi('en', 'tool.unattached') })
  })

  /** 未附加范围时名单里的项目和任务 ID。 */
  function listed(chain: string[]): { projects: string[]; tasks: string[] } {
    const scope = scopeTool(chain)
    if (scope.attached) throw new Error('expected an unattached scope')
    return { projects: scope.projects.map(project => project.id), tasks: scope.tasks.map(task => task.id) }
  }

  it('停止共享后 daybook_scope 的名单里没有这段对话排除过的对象；没排除时和从未绑定的会话一样（D19、10.4）', async () => {
    await startConversation(env, taskScope())
    const plain = scopeTool(['session-plain'])
    env.ai.conversations.setSharing({ id: conversationOfSession(env.db, 'session-1')!.id, sharing: false })
    expect(scopeTool(['session-1'])).toEqual(plain)

    const excluded = await startConversation(env, projectScope(), { exclusions: [data.a.task2] })
    const chain = ['session-2']
    expect(JSON.stringify(scopeTool(chain))).not.toContain('甲任务二')
    env.ai.conversations.setSharing({ id: excluded.conversationId, sharing: false })
    const stopped = scopeTool(chain)
    expect(stopped.attached).toBe(false)
    expect(JSON.stringify(stopped)).not.toContain('甲任务二')
    expect(JSON.stringify(stopped)).not.toContain(data.a.task2)
    expect(listed(chain).tasks.sort()).toEqual([data.a.task, data.b.task].sort())
    expect(listed(chain).projects.sort()).toEqual([data.a.project, data.b.project].sort())
    // 子代理经会话链找到同一条记录；从未绑定的会话照 X-04 还是全部标题
    expect(listed(['subagent-1', 'session-2']).tasks).not.toContain(data.a.task2)
    expect(listed(['session-plain']).tasks).toContain(data.a.task2)
    // 恢复共享后回到已附加
    env.ai.conversations.setSharing({ id: excluded.conversationId, sharing: true })
    expect(scopeTool(chain)).toMatchObject({ attached: true })
  })

  it('停止共享后，被排除的项目不在名单里，它下面的任务不带项目 ID；任务范围排除项目同理（D19）', async () => {
    const { conversationId } = await startConversation(env, taskScope(), { exclusions: [data.a.project] })
    env.ai.conversations.setSharing({ id: conversationId, sharing: false })
    const stopped = scopeTool(['session-1'])
    if (stopped.attached) throw new Error('expected an unattached scope')
    expect(stopped.projects.map(project => project.id)).toEqual([data.b.project])
    expect(JSON.stringify(stopped)).not.toContain(data.a.project)
    expect(JSON.stringify(stopped)).not.toContain('项目甲')
    expect(stopped.tasks.find(task => task.id === data.a.task)).toEqual({ id: data.a.task, title: '甲任务一' })
    expect(stopped.tasks.find(task => task.id === data.a.task2)).toEqual({ id: data.a.task2, title: '甲任务二' })
    // 没被排除的项目下的任务照常带着
    expect(stopped.tasks.find(task => task.id === data.b.task)).toMatchObject({ projectId: data.b.project })
  })

  it('停止共享后，整类排除的类型按范围算：对话开始后新建的同类对象也不列，范围外的不受影响（D19）', async () => {
    const { conversationId } = await startConversation(env, projectScope(), { excludeTypes: ['task'] })
    env.clock.now += MINUTE
    const fresh = env.s.tasks.create({ title: '对话开始后新建的任务', projectId: data.a.project }).id
    env.ai.conversations.setSharing({ id: conversationId, sharing: false })
    const stopped = listed(['session-1'])
    for (const id of [data.a.task, data.a.task2, fresh]) expect(stopped.tasks).not.toContain(id)
    expect(stopped.tasks).toEqual([data.b.task])
    expect(stopped.projects.sort()).toEqual([data.a.project, data.b.project].sort())
    // 整类排除项目：范围里的项目不列、它的任务不带项目 ID
    const byProject = await startConversation(env, projectScope(), { excludeTypes: ['project'] })
    env.ai.conversations.setSharing({ id: byProject.conversationId, sharing: false })
    const noProject = scopeTool(['session-2'])
    if (noProject.attached) throw new Error('expected an unattached scope')
    expect(noProject.projects.map(project => project.id)).toEqual([data.b.project])
    expect(noProject.tasks.find(task => task.id === data.a.task)).toEqual({ id: data.a.task, title: '甲任务一' })
  })

  it('恢复导出文件后（对话都是停止共享），名单里同样没有排除过的对象（D19）', async () => {
    await startConversation(env, projectScope(), { exclusions: [data.a.task2] })
    replaceAllData(env.db, readExportData(env.db))
    expect(env.db.prepare('SELECT sharing FROM conversations').get()).toMatchObject({ sharing: 0 })
    const restored = scopeTool(['session-1'])
    expect(restored.attached).toBe(false)
    expect(JSON.stringify(restored)).not.toContain('甲任务二')
    expect(listed(['session-plain']).tasks).toContain(data.a.task2)
  })
})

// ───────────────────────────── 工具：已附加范围 ─────────────────────────────

describe('工具：已附加范围', () => {
  it('daybook_scope：范围摘要、当前标题、各类数量、排除与截取数、模式', async () => {
    const { conversationId } = await startConversation(env, taskScope(), { exclusions: [data.a.session] })
    const scope = scopeTool(['session-1'])
    expect(scope).toEqual({
      attached: true,
      conversationId,
      scopeKind: 'task',
      scopeLabel: '任务「甲任务一」',
      taskTitle: '甲任务一',
      projectTitle: '项目甲',
      counts: { projects: 1, tasks: 1, blocks: 1, sessions: 0, entries: 1, entriesUser: 1, entriesAi: 0, entriesInsight: 0 },
      excludedCount: 1,
      truncatedCount: 0,
      mode: 'materials',
      note: tAi('zh', 'tool.scope.attached'),
    })
  })

  it('daybook_scope 的范围标签不点名被排除的对象；没被排除时沿用开对话时的名字；会话芯片是给用户看的，一直是完整标签（D19）', async () => {
    await startConversation(env, taskScope(), { exclusions: [data.a.task] })
    const hiddenTask = scopeTool(['session-1'])
    expect(hiddenTask).toMatchObject({ attached: true, scopeLabel: '任务「已排除的任务」' })
    expect(hiddenTask).not.toHaveProperty('taskTitle')
    expect(JSON.stringify(hiddenTask)).not.toContain('甲任务一')
    expect(env.ai.tools.scopeSummary({ sessionId: 'session-1' })).toMatchObject({ scopeLabel: '任务「甲任务一」' })

    await startConversation(env, projectScope(), { excludeTypes: ['project'] })
    expect(scopeTool(['session-2'])).toMatchObject({ scopeLabel: '项目「已排除的项目」' })
    expect(JSON.stringify(scopeTool(['session-2']))).not.toContain('项目甲')
    expect(env.ai.tools.scopeSummary({ sessionId: 'session-2' })).toMatchObject({ scopeLabel: '项目「项目甲」' })

    // 标签点名的任务没被排除：对话开始后改了名，标签还是开对话时的
    await startConversation(env, { kind: 'task', taskId: data.a.task2 }, { exclusions: [data.a.project] })
    env.clock.now += MINUTE
    env.s.tasks.update({ id: data.a.task2, title: '甲任务二（改名）' })
    expect(scopeTool(['session-3'])).toMatchObject({ scopeLabel: '任务「甲任务二」', taskTitle: '甲任务二（改名）' })
  })

  it('daybook_materials：可读集合里的当前材料，带来源 ID 和更新时间；返回过的 ID 记进 conversation_returned_ids', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    env.clock.now += MINUTE
    env.s.entries.update({ id: data.a.entry, body: '对话开始后改过的记录' })
    const result = materials(['session-1'])
    expect(result.attached).toBe(true)
    expect(result.items.map(item => item.id)).toEqual([data.a.project, data.a.task, data.a.block, data.a.session, data.a.entry])
    const entry = result.items.find(item => item.type === 'entry')
    // 当前版本（10.4「快照里的对象以及它们的当前版本」）
    expect(entry?.fields).toMatchObject({ body: '对话开始后改过的记录', source: 'user' })
    expect(entry).toMatchObject({ taskId: data.a.task, taskTitle: '甲任务一', projectId: data.a.project, projectTitle: '项目甲' })
    expect(result.nextCursor).toBe('')
    expect(returned(conversationId)).toEqual([data.a.project, data.a.task, data.a.block, data.a.session, data.a.entry].sort())
    expect(materials(['session-1'], { type: 'entry' }).items.map(item => item.id)).toEqual([data.a.entry])
  })

  it('项目甲的对话：载荷和全部工具结果里都没有项目乙的标题、正文和 ID（AT-13）', async () => {
    await startConversation(env, projectScope())
    expectNoProjectB(env.coach.lastMessage())
    const everything = JSON.stringify([
      scopeTool(['session-1']), allMaterials(['session-1']), allMaterials(['session-1'], { from: '2026-11-01', to: '2026-11-30' }),
      search(['session-1'], '记录'), search(['session-1'], 'B-ENTRY'), search(['session-1'], '乙'), stats(['session-1']),
    ])
    expectNoProjectB(everything)
    expect(everything).toContain('甲的记录')
    expect(search(['session-1'], 'B-ENTRY').hits).toEqual([])
  })

  it('项目范围：对话开始后改挂到乙的记录、换成乙的任务的时间块不再可读，工具结果和会话芯片里都没有乙的标题和 ID（AT-13）', async () => {
    await startConversation(env, projectScope())
    env.clock.now += MINUTE
    // 用户在对话开始后把发送过的项目层面记录改挂到乙的任务上，把甲的时间块换成乙的任务
    env.s.entries.reassign({ id: data.a.projectEntry, target: { kind: 'task', id: data.b.task } })
    const block = env.s.blocks.find(data.a.block)!
    env.s.blocks.update(data.a.block, { kind: 'task', taskId: data.b.task, title: '', startAt: block.startAt, endAt: block.endAt, note: '' })
    const chain = ['session-1']
    expectNoProjectB(JSON.stringify([
      scopeTool(chain), allMaterials(chain), allMaterials(chain, { type: 'entry' }), allMaterials(chain, { from: '2026-11-01', to: '2026-11-30' }),
      search(chain, '项目层面'), search(chain, '记录'), search(chain, '乙'), stats(chain), env.ai.tools.scopeSummary({ sessionId: 'session-1' }),
    ]))
    const ids = allMaterials(chain).map(item => item.id)
    expect(ids).not.toContain(data.a.projectEntry)
    expect(ids).not.toContain(data.a.block)
    expect(search(chain, '项目层面').hits).toEqual([])
    // 数量和统计也按现在的范围算，不再把它们算在甲名下
    expect(scopeTool(chain)).toMatchObject({ counts: { blocks: 0, entries: 1 } })
    expect(stats(chain).stats).toMatchObject({ blocks: { count: 0, plannedMinutes: 0 }, entries: { total: 1 } })
    expect(env.ai.tools.scopeSummary({ sessionId: 'session-1' })).toMatchObject({ entryCount: 1 })
    // 改回来又能读到：判定只看当前数据
    env.s.entries.reassign({ id: data.a.projectEntry, target: { kind: 'project', id: data.a.project } })
    expect(allMaterials(chain).map(item => item.id)).toContain(data.a.projectEntry)
  })

  it('任务范围：时间块换成乙的任务、任务本身换到乙项目之后，乙的名称、意图和 ID 都不可读，打开新增材料的开关也一样（AT-13）', async () => {
    await startConversation(env, taskScope())
    // 甲任务二没有会话和记录，可以换项目（有执行历史的任务不能换，T-06）
    const second = await startConversation(env, { kind: 'task', taskId: data.a.task2 })
    env.clock.now += MINUTE
    const block = env.s.blocks.find(data.a.block)!
    env.s.blocks.update(data.a.block, { kind: 'task', taskId: data.b.task, title: '', startAt: block.startAt, endAt: block.endAt, note: '' })
    env.s.tasks.move({ id: data.a.task2, projectId: data.b.project })
    const everything = (sessionId: string): string => JSON.stringify([
      scopeTool([sessionId]), allMaterials([sessionId]), search([sessionId], '意图'), search([sessionId], '任务'), stats([sessionId]),
      env.ai.tools.scopeSummary({ sessionId }),
    ])
    expectNoProjectB(everything('session-1'))
    expect(allMaterials(['session-1']).map(item => item.id)).not.toContain(data.a.block)
    expectNoProjectB(everything('session-2'))
    // 换了项目的任务本身照样可读，只是不带它现在的项目；原来的项目甲也不再是它的项目，意图不再可读
    expect(scopeTool(['session-2'])).not.toHaveProperty('projectTitle')
    const task = allMaterials(['session-2']).find(item => item.id === data.a.task2)
    expect(task).toMatchObject({ taskTitle: '甲任务二' })
    expect(task).not.toHaveProperty('projectId')
    expect(everything('session-2')).not.toContain('甲的意图')
    env.ai.conversations.setSharing({ id: second.conversationId, sharing: true, includeNewMaterial: true })
    expectNoProjectB(everything('session-2'))
    // 建议的默认项目只认开对话时的那一个（不替用户猜成乙）；明确指向乙的标为范围外
    const proposed = propose(['session-2'], [
      { type: 'create_task', title: '下一步', sourceIds: [], reason: '' },
      { type: 'create_task', title: '放到乙', projectId: data.b.project, sourceIds: [], reason: '' },
    ])
    const first = env.ai.proposals.view(proposed.results[0]!.id).proposal.data
    expect(first.kind === 'create_task' ? first.fields.projectId : 'not a task').toBeNull()
    expect(proposed.results[1]?.problems).toContain(tAi('zh', 'tool.problem.outOfScope'))
  })

  it('材料上的所属任务、项目只在它们本身可读时返回：记录改挂到对话开始后新建的任务，开关打开前不带这个任务的标题和 ID（D15）', async () => {
    const { conversationId } = await startConversation(env, projectScope())
    env.clock.now += MINUTE
    const fresh = env.s.tasks.create({ title: '对话开始后新建的任务', projectId: data.a.project }).id
    env.s.entries.reassign({ id: data.a.projectEntry, target: { kind: 'task', id: fresh } })
    const entry = (): MaterialItem | undefined => allMaterials(['session-1']).find(item => item.id === data.a.projectEntry)
    expect(entry()).toMatchObject({ projectId: data.a.project, projectTitle: '项目甲' })
    expect(entry()).not.toHaveProperty('taskId')
    expect(entry()).not.toHaveProperty('taskTitle')
    const hits = search(['session-1'], '项目层面').hits
    expect(hits.map(hit => hit.id)).toEqual([data.a.projectEntry])
    expect(hits[0]).toMatchObject({ projectTitle: '项目甲' })
    expect(hits[0]).not.toHaveProperty('taskTitle')
    expect(JSON.stringify([allMaterials(['session-1']), hits, scopeTool(['session-1'])])).not.toContain(fresh)
    env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
    expect(entry()).toMatchObject({ taskId: fresh, taskTitle: '对话开始后新建的任务' })
  })

  it('子代理：会话 ID 链上的祖先会话绑定了范围时照样读得到（审查 API G-7）', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    expect(scopeTool(['subagent-1', 'session-1'])).toMatchObject({ attached: true, conversationId })
    expect(materials(['subagent-1', 'session-1']).items.length).toBeGreaterThan(0)
    // 链上第一个绑定了记录的会话说了算：它停止共享时不再往上找
    expect(scopeTool(['subagent-1', 'session-plain'])).toMatchObject({ attached: false })
  })

  it('可读集合默认只有快照里的对象；打开开关后才含新增材料；排除项（含整类排除、排除任务的连带）永远不可读', async () => {
    env.clock.now += MINUTE
    const excludedEntry = env.s.entries.create({ body: '不想给教练看的记录', target: { kind: 'task', id: data.a.task } }).id
    const { conversationId } = await startConversation(env, projectScope(), { exclusions: [excludedEntry, data.a.task2], excludeTypes: ['session'] })
    env.clock.now += MINUTE
    const newEntry = env.s.entries.create({ body: '对话开始后新写的记录', target: { kind: 'task', id: data.a.task } }).id
    const newOnExcludedTask = env.s.entries.create({ body: '排除的任务下新写的', target: { kind: 'task', id: data.a.task2 } }).id
    const newSession = env.s.sessions.start({ taskId: data.a.task })
    env.clock.now += MINUTE
    env.s.sessions.end({ id: newSession.id })
    const readable = (): string[] => allMaterials(['session-1']).map(item => item.id)
    expect(readable()).not.toContain(newEntry)
    expect(readable()).not.toContain(excludedEntry)
    env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
    const withNew = readable()
    expect(withNew).toContain(newEntry)
    for (const id of [excludedEntry, newOnExcludedTask, data.a.task2, newSession.id, data.a.session]) expect(withNew).not.toContain(id)
    expect(search(['session-1'], '不想给教练看').hits).toEqual([])
  })

  it('整类排除任务：第一条消息和工具结论一致，任务下的材料都不发、都不可读，对话开始后新建的任务也算在内（SEC-03）', async () => {
    const { conversationId } = await startConversation(env, projectScope(), { excludeTypes: ['task'] })
    const first = env.coach.lastMessage()
    for (const text of ['甲的记录', '甲任务一', data.a.block, data.a.session, data.a.entry]) expect(first).not.toContain(text)
    expect(first).toContain('甲项目层面的想法')
    expect(allMaterials(['session-1']).map(item => item.id)).toEqual([data.a.project, data.a.projectEntry])
    env.clock.now += MINUTE
    const fresh = env.s.tasks.create({ title: '对话开始后新建的任务', projectId: data.a.project }).id
    const note = env.s.entries.create({ body: '新任务下写的记录', target: { kind: 'task', id: fresh } }).id
    env.ai.conversations.setSharing({ id: conversationId, sharing: true, includeNewMaterial: true })
    const withNew = allMaterials(['session-1']).map(item => item.id)
    expect(withNew).toEqual([data.a.project, data.a.projectEntry])
    expect(withNew).not.toContain(note)
    expect(search(['session-1'], '新任务下').hits).toEqual([])
    expect(stats(['session-1']).stats).toMatchObject({ tasks: { total: 0 }, blocks: { count: 0 }, sessions: { count: 0 }, entries: { total: 1 } })
  })

  it('分页：cursor 只记位置，每一页都按当前数据重新判定范围', async () => {
    const { conversationId } = await startConversation(env, taskScope())
    const first = materials(['session-1'], { limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).toBe('2')
    expect(first.note).toBe(`${tAi('zh', 'tool.materials.page', { total: 5, count: 2 })} ${tAi('zh', 'tool.materials.more')}`)
    const second = materials(['session-1'], { limit: 2, cursor: first.nextCursor })
    expect(second.items.map(item => item.id)).toEqual([data.a.block, data.a.session])
    // 停止共享后，拿着 cursor 也读不到下一页
    env.ai.conversations.setSharing({ id: conversationId, sharing: false })
    expect(materials(['session-1'], { limit: 2, cursor: second.nextCursor })).toMatchObject({ attached: false, items: [] })
    env.ai.conversations.setSharing({ id: conversationId, sharing: true })
    // 对象删掉之后同一个位置读到的是现在的下一条
    env.s.blocks.remove({ id: data.a.block })
    expect(materials(['session-1'], { limit: 2, cursor: '2' }).items.map(item => item.id)).toEqual([data.a.session, data.a.entry])
    expect(materials(['session-1'], { cursor: '99' })).toMatchObject({ items: [], nextCursor: '' })
  })

  it('一页的大小也受材料预算约束：超出时这一页少给几条，至少一条', async () => {
    for (let i = 0; i < 6; i++) {
      env.clock.now += MINUTE
      env.s.entries.create({ body: `长记录 ${i}：${'内容'.repeat(400)}`, target: { kind: 'task', id: data.a.task } })
    }
    await startConversation(env, taskScope())
    env.budget.value = 1_500
    const page = materials(['session-1'], { type: 'entry' })
    expect(page.items.length).toBeGreaterThanOrEqual(1)
    expect(page.items.length).toBeLessThan(7)
    expect(page.nextCursor).toBe(String(page.items.length))
    expect(allMaterials(['session-1'], { type: 'entry' })).toHaveLength(7)
  })

  it('范围外的请求返回空并写明；参数不合格时给出模型看得懂、不带取值的说明', async () => {
    await startConversation(env, taskScope())
    expect(materials(['session-1'], { taskId: data.b.task })).toEqual({
      attached: true, items: [], nextCursor: '', note: tAi('zh', 'tool.outOfScope'),
    })
    expect(materials(['session-1'], { taskId: data.a.task2 }).items).toEqual([])
    expect(materials(['session-1'], { taskId: data.a.task }).items.map(item => item.type)).toEqual(['task', 'block', 'session', 'entry'])
    // 日期过滤只返回有时间的材料
    const dated = materials(['session-1'], { from: '2026-11-11', to: '2026-11-11' })
    expect(dated.items.map(item => item.type)).toEqual(['block', 'session', 'entry'])
    expect(dated.note).toContain(tAi('zh', 'tool.materials.dated'))
    expect(materials(['session-1'], { from: '2026-11-12' }).items).toEqual([])
    const bad = (args: Record<string, unknown>): string | undefined => {
      try {
        materials(['session-1'], args)
      } catch (error) {
        return (error as { code: string; detail?: string }).code === 'daybook/invalid-params' ? (error as { detail?: string }).detail : 'other'
      }
      return undefined
    }
    expect(bad({ limit: 0 })).toBe('limit must be an integer from 1 to 100.')
    expect(bad({ limit: 101 })).toBe('limit must be an integer from 1 to 100.')
    expect(bad({ limit: 1.5 })).toBe('limit must be an integer from 1 to 100.')
    expect(bad({ type: 'secret' })).toBe('type must be one of all, project, task, block, session, entry.')
    expect(bad({ taskId: 'tsk_1' })).toBe('taskId must be a task ID (tsk_ followed by 32 hex digits).')
    expect(bad({ from: '2026-11-31' })).toBe('from must be a local date written as YYYY-MM-DD, from 1970-01-02 to 9999-12-30.')
    expect(bad({ to: '9999-12-31' })).toBe('to must be a local date written as YYYY-MM-DD, from 1970-01-02 to 9999-12-30.')
    expect(bad({ to: '9999-12-30' })).toBeUndefined()
    expect(bad({ from: '2026-11-12', to: '2026-11-11' })).toBe('from must not be later than to.')
    expect(bad({ cursor: 'abc' })).toBe('cursor must be the nextCursor of a previous page.')
    expect(bad({ limit: 50 })).toBeUndefined()
    expectError(() => env.ai.tools.search(call({ query: 7 }, ['session-1']), CALLER), 'daybook/invalid-params', 'query must be text of at most 1000 characters.')
    expectError(() => env.ai.tools.scope({ sessionId: null, sessionChain: 'x', callId: 'c', args: {} } as never, CALLER), 'daybook/invalid-params')
  })

  it('日期范围的对话：要的日期和范围没有交集就是范围外', () => {
    // 「和教练聊」只开任务、项目范围；日期范围的对话记录（例如以后从复盘继续讨论）由数据直接造出来
    const scope: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [data.a.project], includeInbox: false }
    const rows = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    const built = buildPackage({
      scope, scopeLabel: '范围', rows, exclusions: new Set(), excludeTypes: new Set(), truncate: false, budget: 100_000, tz: env.clock.tz,
      now: env.clock.now, range: { from: scope.from, to: scope.to },
    })
    env.db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
      opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
      VALUES ('cnv_000000000000000000000000000000aa', 'active', 'materials', ?, 'k', ?, 1, 0, ?, NULL, '', 'session-range', 'web', NULL, 1, 1, 1)`)
      .run(JSON.stringify(scope), JSON.stringify(toSnapshot(built.package)), data.a.project)
    expect(scopeTool(['session-range'])).toMatchObject({ attached: true, scopeKind: 'range', range: { from: '2026-11-11', to: '2026-11-11' } })
    expect(materials(['session-range'], { from: '2026-11-12', to: '2026-11-20' })).toMatchObject({ items: [], note: tAi('zh', 'tool.outOfScope') })
    expect(materials(['session-range'], { from: '2026-11-01', to: '2026-11-11' }).items.length).toBeGreaterThan(0)
    expect(stats(['session-range']).stats?.range).toEqual({ from: '2026-11-11', to: '2026-11-11' })
  })

  it('含无项目任务的日期范围：工具的可读集合和材料一致；存储里的范围带着这个字段', () => {
    const day = '2026-11-11'
    const loose = env.s.tasks.create({ title: '没有项目的杂事' }).id
    const looseEntry = env.s.entries.create({ body: '杂事的记录', target: { kind: 'task', id: loose } }).id
    const scope: Scope = { kind: 'range', from: day, to: day, projectIds: [data.a.project], includeInbox: false, includeNoProject: true }
    const rows = collectScopeRows(env.db, scope, env.clock.tz, env.clock.now)
    const built = buildPackage({
      scope, scopeLabel: '范围', rows, exclusions: new Set(), excludeTypes: new Set(), truncate: false, budget: 100_000, tz: env.clock.tz,
      now: env.clock.now, range: { from: day, to: day },
    })
    env.db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
      opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
      VALUES ('cnv_000000000000000000000000000000ab', 'active', 'materials', ?, 'k', ?, 1, 0, ?, NULL, '', 'session-loose', 'web', NULL, 1, 1, 1)`)
      .run(JSON.stringify(scope), JSON.stringify(toSnapshot(built.package)), data.a.project)
    expect(conversationOfSession(env.db, 'session-loose')?.scope).toEqual(scope)
    const readable = allMaterials(['session-loose']).map(item => item.id)
    expect(readable.sort()).toEqual(built.package.items.map(item => item.id).sort())
    expect(readable).toContain(loose)
    expect(readable).toContain(looseEntry)
    expect(search(['session-loose'], '杂事').hits.map(hit => hit.id).sort()).toEqual([loose, looseEntry].sort())
    expect(stats(['session-loose']).stats).toMatchObject({ tasks: { total: 2 }, entries: { total: 3 } })
  })

  it('daybook_search 只在可读集合里找：带片段、来源 ID 和时间；命中的 ID 也记为返回过', async () => {
    const { conversationId } = await startConversation(env, projectScope())
    const result = search(['session-1'], '评价 标准')
    expect(result.attached).toBe(true)
    expect(result.hits).toEqual([{
      type: 'entry', id: data.a.entry, snippet: '甲的记录：评价标准还没定', time: expect.stringMatching(/^2026-11-11 \d\d:\d\d$/) as unknown as string,
      taskTitle: '甲任务一', projectTitle: '项目甲',
    }])
    expect(returned(conversationId)).toEqual([data.a.entry])
    expect(search(['session-1'], '甲', 1).hits).toHaveLength(1)
    expect(search(['session-1'], '   ')).toMatchObject({ hits: [], note: tAi('zh', 'tool.search.noTerms') })
    expect(search(['session-1'], '收件箱').hits).toEqual([])
  })

  it('daybook_stats 按可读集合的当前数据计算（模型引用数字时用它）', async () => {
    await startConversation(env, projectScope())
    const result = stats(['session-1'])
    expect(result).toMatchObject({ attached: true, note: tAi('zh', 'tool.stats.attached') })
    expect(result.stats).toEqual({
      tasks: { total: 3, todo: 3, doing: 0, done: 0 },
      blocks: { count: 1, plannedMinutes: 60 },
      sessions: { count: 1, actualMinutes: 5 },
      entries: { total: 2, user: 2, aiConversation: 0, reviewInsight: 0 },
      range: null,
    })
  })

  it('待核对的会话：daybook_stats、daybook_materials 的时长截止到最后活动时间，按日期过滤时空白的日子不算（R-01、9.7）', async () => {
    env.clock.now = at(SHANGHAI, '2026-11-12', '22:00')
    const session = env.s.sessions.start({ taskId: data.a.task2 })
    for (let i = 0; i < 40; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
    env.clock.now = at(SHANGHAI, '2026-11-13', '08:00')
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    await startConversation(env, { kind: 'task', taskId: data.a.task2 })
    expect(stats(['session-1']).stats?.sessions).toEqual({ count: 1, actualMinutes: 20 })
    expect(materials(['session-1'], { type: 'session' }).items[0]?.fields).toMatchObject({ minutes: 20, open: true })
    // 11-13 这天只有还没核对的空白，没有发生过的工作
    expect(materials(['session-1'], { type: 'session', from: '2026-11-13', to: '2026-11-13' }).items).toEqual([])
    expect(materials(['session-1'], { type: 'session', from: '2026-11-12', to: '2026-11-12' }).items.map(item => item.id)).toEqual([session.id])
  })

  it.each<[string, () => unknown]>([
    ['daybook_scope', () => scopeTool(['session-1'])],
    ['daybook_materials', () => materials(['session-1'], { type: 'session' })],
    ['daybook_search', () => search(['session-1'], '甲任务二')],
    ['daybook_stats', () => stats(['session-1'])],
    ['daybook_propose', () => propose(['session-1'], [{ type: 'save_entry', body: '想记下来的', sourceIds: [], reason: '理由' }])],
  ])('醒来后第一次心跳之前调 %s：先比对间隔转为待核对并通知外壳（9.7、N-09）', async (_name, invoke) => {
    env.clock.now = at(SHANGHAI, '2026-11-12', '22:00')
    env.s.sessions.start({ taskId: data.a.task2 })
    for (let i = 0; i < 40; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
    await startConversation(env, { kind: 'task', taskId: data.a.task2 })
    env.clock.now = at(SHANGHAI, '2026-11-13', '08:00')
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    invoke()
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(true)
    expect(env.reconcileEvents.map(info => info.reason)).toEqual(['long-gap'])
    expect(stats(['session-1']).stats?.sessions).toEqual({ count: 1, actualMinutes: 20 })
  })

  it('scope.summary：会话芯片按会话链找绑定的、已附加范围的记录（和工具同一条规则）', async () => {
    const { conversationId } = await startConversation(env, taskScope(), { mode: 'scope-only' })
    expect(env.ai.tools.scopeSummary({ sessionId: 'session-1' })).toEqual({
      attached: true, conversationId, scopeLabel: '任务「甲任务一」', entryCount: 1, mode: 'scope-only',
    })
    expect(env.ai.tools.scopeSummary({ sessionId: 'subagent' })).toEqual({ attached: false })
    // 旁支、子代理会话：按会话链找祖先绑定的记录，和工具（daybook_materials 等）同一条规则
    expect(env.ai.tools.scopeSummary({ sessionId: 'subagent', sessionChain: ['subagent', 'session-1'] })).toEqual({
      attached: true, conversationId, scopeLabel: '任务「甲任务一」', entryCount: 1, mode: 'scope-only',
    })
    expect(env.ai.tools.scopeSummary({ sessionId: 'subagent', sessionChain: ['subagent', 'unbound'] })).toEqual({ attached: false })
    env.ai.conversations.setSharing({ id: conversationId, sharing: false })
    expect(env.ai.tools.scopeSummary({ sessionId: 'session-1' })).toEqual({ attached: false })
  })
})

// ───────────────────────────── daybook_propose ─────────────────────────────

describe('工具按日期过滤会话（10.1、9.7、C35）', () => {
  const chain = ['session-1']
  const sessionsIn = (args: Record<string, unknown>): string[] => materials(chain, { type: 'session', ...args }).items.map(item => item.id)
  const sessionsOn = (date: string): string[] => sessionsIn({ from: date, to: date })

  function beat(minutes: number): void {
    for (let i = 0; i < minutes * 2; i++) {
      env.clock.now += 30_000
      env.s.sessions.heartbeat(env.clock.now)
    }
  }

  it('跨午夜回拨后选保留：两天都取得到，别的日子取不到；只给一端日期时按同一个判定', async () => {
    const taskId = env.s.tasks.create({ title: '回拨任务', projectId: data.a.project }).id
    env.clock.now = at(SHANGHAI, '2026-11-13', '00:05')
    const { id } = env.s.sessions.start({ taskId })
    beat(15)
    env.clock.now = at(SHANGHAI, '2026-11-12', '23:50')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    beat(5)
    await startConversation(env, { kind: 'task', taskId })
    expect(sessionsOn('2026-11-12')).toEqual([id])
    expect(sessionsOn('2026-11-13')).toEqual([id])
    expect(sessionsOn('2026-11-11')).toEqual([])
    expect(sessionsOn('2026-11-14')).toEqual([])
    expect(sessionsIn({ from: '2026-11-13' })).toEqual([id])
    expect(sessionsIn({ to: '2026-11-12' })).toEqual([id])
    expect(sessionsIn({ to: '2026-11-11' })).toEqual([])
    expect(sessionsIn({ from: '2026-11-14' })).toEqual([])
  })

  it('回拨跨过多天后选保留：中间没有工作的日子取不到', async () => {
    const taskId = env.s.tasks.create({ title: '跨多天回拨', projectId: data.a.project }).id
    env.clock.now = at(SHANGHAI, '2026-11-13', '10:00')
    const { id } = env.s.sessions.start({ taskId })
    beat(30)
    env.clock.now = at(SHANGHAI, '2026-11-10', '09:00')
    env.s.sessions.heartbeat()
    env.s.sessions.reconcile({ id, option: 'discard-gap' })
    beat(5)
    env.s.sessions.end({ id })
    await startConversation(env, { kind: 'task', taskId })
    expect(sessionsOn('2026-11-10')).toEqual([id])
    expect(sessionsOn('2026-11-11')).toEqual([])
    expect(sessionsOn('2026-11-12')).toEqual([])
    expect(sessionsOn('2026-11-13')).toEqual([id])
  })

  it('运行中跨午夜的会话（没有回拨）：按第二天过滤取得到', async () => {
    const taskId = env.s.tasks.create({ title: '跨午夜', projectId: data.a.project }).id
    env.clock.now = at(SHANGHAI, '2026-11-12', '23:50')
    const { id } = env.s.sessions.start({ taskId })
    beat(20)
    expect(env.s.sessions.current()?.session.reconcilePending).toBe(false)
    await startConversation(env, { kind: 'task', taskId })
    expect(sessionsOn('2026-11-12')).toEqual([id])
    expect(sessionsOn('2026-11-13')).toEqual([id])
    expect(sessionsOn('2026-11-14')).toEqual([])
  })
})

describe('daybook_propose', () => {
  it('未附加范围的会话第一次提交时建 unscoped 对话记录；之后只读工具仍按未附加范围；来源为「无范围来源」', () => {
    const result = propose(['session-plain'], [{ type: 'save_entry', body: '值得记下来的认识', sourceIds: [data.a.entry], reason: '用户想保存' }])
    expect(result.message).toBe(tAi('zh', 'tool.propose.message'))
    expect(result.results[0]).toMatchObject({ index: 0, status: 'pending', sourceCheck: 'no-scope', invalidSourceIds: [data.a.entry] })
    expect(result.results[0]?.problems).toContain(tAi('zh', 'tool.problem.noScope'))
    const record = conversationOfSession(env.db, 'session-plain')
    expect(record).toMatchObject({ mode: 'unscoped', status: 'active', scope: null, snapshot: null, hostProfile: 'web', taskId: null, projectId: null })
    expect(scopeTool(['session-plain'])).toMatchObject({ attached: false })
    propose(['session-plain'], [{ type: 'create_task', title: '第二条', sourceIds: [], reason: '' }], 'call_1')
    expect(count(env.db, 'conversations')).toBe(1)
    const views = env.ai.proposals.list({ tab: 'pending' })
    expect(views).toHaveLength(2)
    expect(views.every(view => view.flags.includes('no-scope') && view.proposal.originId === record?.id)).toBe(true)
    expect(views[0]?.originLabel).toMatch(/^dsh 会话 · 2026-11-11 \d\d:\d\d$/)
    // 没有会话（exec.agent 缺失）的调用没有可以挂的记录
    expectError(() => env.ai.tools.propose({ sessionId: null, sessionChain: [], callId: 'c', args: { proposals: [{ type: 'create_task', title: 'x', sourceIds: [], reason: '' }] } }, CALLER),
      'daybook/invalid-params', 'This call has no dsh session, so suggestions cannot be recorded.')
  })

  it('来源校验：快照里实际发送的 ∪ 工具返回过的 − 排除项；范围内但从未发给模型的无效（D22）', async () => {
    env.clock.now += MINUTE
    const hidden = env.s.entries.create({ body: '被排除的记录', target: { kind: 'task', id: data.a.task } }).id
    env.budget.value = 100_000
    await startConversation(env, taskScope(), { exclusions: [hidden] })
    const result = propose(['session-1'], [
      { type: 'create_task', title: '有效引用', sourceIds: [data.a.entry, data.a.task], reason: '' },
      { type: 'create_task', title: '排除项', sourceIds: [hidden], reason: '' },
      { type: 'create_task', title: '范围外', sourceIds: [data.b.entry, data.a.task2, 'not-an-id'], reason: '' },
    ])
    expect(result.results.map(r => [r.sourceCheck, r.invalidSourceIds])).toEqual([
      ['valid', []],
      ['invalid', [hidden]],
      ['invalid', [data.b.entry, data.a.task2, 'not-an-id']],
    ])
    const views = env.ai.proposals.list({ tab: 'pending' })
    expect(views.find(view => view.proposal.id === result.results[1]!.id)?.flags).toContain('invalid-sources')
    expect(views.find(view => view.proposal.id === result.results[0]!.id)?.flags).not.toContain('invalid-sources')
  })

  it('一次最多 10 条；结构不对时整次不写，给出能照着改的说明', async () => {
    await startConversation(env, taskScope())
    const task = (title: string): unknown => ({ type: 'create_task', title, sourceIds: [], reason: '' })
    const bad = (items: unknown[]): string | undefined => {
      try {
        propose(['session-1'], items)
      } catch (error) {
        return (error as { detail?: string }).detail
      }
      return undefined
    }
    expect(bad(Array.from({ length: 11 }, (_, i) => task(String(i))))).toBe('proposals must list 1 to 10 suggestions.')
    expect(bad([])).toBe('proposals must list 1 to 10 suggestions.')
    expect(bad([{ type: 'delete_everything', sourceIds: [], reason: '' }])).toBe('proposals[0].type must be create_task, create_time_block or save_entry.')
    expect(bad([{ type: 'create_task', title: '  ', sourceIds: [], reason: '' }])).toBe('proposals[0].title must be non-empty text.')
    expect(bad([task('a'), { type: 'create_time_block', taskProposalIndex: 0, taskId: data.a.task, start: '2026-11-12T09:00', end: '2026-11-12T10:00', sourceIds: [], reason: '' }]))
      .toBe('proposals[1] needs exactly one of taskId and taskProposalIndex.')
    expect(bad([{ type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T09:00', end: '2026-11-12T10:00', sourceIds: [], reason: '' }]))
      .toBe('proposals[0].taskProposalIndex must be the 0-based position of a create_task item in this call.')
    expect(bad([{ type: 'create_time_block', taskId: data.a.task, start: '2026-11-12 09:00', end: '2026-11-12T10:00', sourceIds: [], reason: '' }]))
      .toBe('proposals[0].start must be a local time written as YYYY-MM-DDTHH:mm.')
    expect(bad([{ type: 'create_time_block', taskId: data.a.task, start: '2026-11-12T10:00', end: '2026-11-12T10:00', sourceIds: [], reason: '' }]))
      .toBe('proposals[0].end must be later than start.')
    expect(bad([{ type: 'save_entry', body: 'x', targetTaskId: data.a.task, targetProjectId: data.a.project, sourceIds: [], reason: '' }]))
      .toBe('proposals[0] needs at most one of targetTaskId and targetProjectId.')
    expect(bad([{ type: 'create_task', title: 'x', sourceIds: 'ent', reason: '' }])).toBe('proposals[0].sourceIds must be a list of at most 100 IDs.')
    expect(bad([{ type: 'create_task', title: 'x', dueDate: '2026-02-30', sourceIds: [], reason: '' }])).toBe('proposals[0].dueDate must be a date written as YYYY-MM-DD.')
    expect(bad([{ type: 'create_task', title: 'x', estimateMinutes: 0, sourceIds: [], reason: '' }]))
      .toBe('proposals[0].estimateMinutes must be a whole number of minutes from 1 to 1000000.')
    expect(count(env.db, 'proposals')).toBe(0)
    expect(bad(Array.from({ length: 10 }, (_, i) => task(String(i))))).toBeUndefined()
    expect(count(env.db, 'proposals')).toBe(10)
  })

  it('每个对话最多 50 条待确认，超出时整次不写（daybook/proposal/pending-limit）；处理掉一些之后可以再提', async () => {
    await startConversation(env, taskScope())
    const batch = (n: number, prefix: string): unknown[] => Array.from({ length: n }, (_, i) => ({ type: 'create_task', title: `${prefix}${i}`, sourceIds: [], reason: '' }))
    for (let i = 0; i < 5; i++) propose(['session-1'], batch(10, `b${i}-`), `call_${i}`)
    expect(count(env.db, 'proposals', "status = 'pending'")).toBe(MAX_PENDING_PER_CONVERSATION)
    expectError(() => propose(['session-1'], batch(1, 'x'), 'call_9'), 'daybook/proposal/pending-limit')
    expect(count(env.db, 'proposals')).toBe(50)
    // 别的对话不受影响；重放不算新建议
    expect(propose(['session-1'], batch(10, 'b0-'), 'call_0').results).toHaveLength(10)
    const first = env.ai.proposals.list({ tab: 'pending' }).at(-1)!
    env.ai.proposals.reject({ ids: [first.proposal.id] })
    expect(propose(['session-1'], batch(1, 'x'), 'call_9').results).toHaveLength(1)
  })

  it('字段超长：截断到上限并在问题里说明（标题 200、说明 4,000、正文 20,000、理由 500）', async () => {
    await startConversation(env, taskScope())
    const result = propose(['session-1'], [
      { type: 'create_task', title: '题'.repeat(300), description: '说'.repeat(5_000), sourceIds: [], reason: '因'.repeat(600) },
      { type: 'save_entry', body: '文'.repeat(25_000), sourceIds: [], reason: '' },
    ])
    const [task, entry] = result.results
    expect(task?.problems).toEqual([
      tAi('zh', 'tool.problem.tooLong', { field: '理由', max: 500 }),
      tAi('zh', 'tool.problem.tooLong', { field: '标题', max: 200 }),
      tAi('zh', 'tool.problem.tooLong', { field: '说明', max: 4_000 }),
    ])
    expect(entry?.problems).toEqual([tAi('zh', 'tool.problem.tooLong', { field: '正文', max: 20_000 })])
    const stored = env.ai.proposals.view(task!.id)
    expect(stored.proposal.reason).toHaveLength(500)
    if (stored.proposal.data.kind !== 'create_task') throw new Error('kind')
    expect(stored.proposal.data.fields.title).toHaveLength(200)
    expect(stored.proposal.data.fields.description).toHaveLength(4_000)
    // 不劈开代理对（emoji）
    const emoji = propose(['session-1'], [{ type: 'create_task', title: `${'a'.repeat(199)}😀`, sourceIds: [], reason: '' }], 'call_1')
    const title = env.ai.proposals.view(emoji.results[0]!.id).proposal.data
    expect(title.kind === 'create_task' ? title.fields.title : '').toBe('a'.repeat(199))
  })

  it('幂等：同键同参数是重放，不重复写；同键不同参数另存为新建议，键后加 #哈希前 8 位（审查 SEC-17）', async () => {
    await startConversation(env, taskScope())
    const one = [{ type: 'create_task', title: '先做一个小验证', sourceIds: [], reason: '理由' }]
    const first = propose(['session-1'], one)
    const replay = propose(['session-1'], one)
    expect(replay.results[0]?.id).toBe(first.results[0]?.id)
    expect(replay.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.replayed')])
    expect(count(env.db, 'proposals')).toBe(1)
    expect(env.arrived).toEqual([{ count: 1, origin: 'conversation' }])
    const changed = propose(['session-1'], [{ ...one[0], title: '换了标题' }])
    expect(changed.results[0]?.id).not.toBe(first.results[0]?.id)
    expect(propose(['session-1'], [{ ...one[0], title: '换了标题' }]).results[0]?.id).toBe(changed.results[0]?.id)
    const keys = env.db.prepare('SELECT idempotency_key FROM proposals ORDER BY created_at, idempotency_key').all().map(r => String(r['idempotency_key']))
    expect(keys[0]).toBe('session-1:call_0:0')
    expect(keys[1]).toMatch(/^session-1:call_0:0#[0-9a-f]{8}$/)
    expect(env.arrived).toEqual([{ count: 1, origin: 'conversation' }, { count: 1, origin: 'conversation' }])
    // 用户处理过之后的重放：照样不重复，并说明已经处理过
    env.ai.proposals.reject({ ids: [first.results[0]!.id] })
    expect(propose(['session-1'], one).results[0]?.problems).toEqual([tAi('zh', 'tool.problem.replayed'), tAi('zh', 'tool.problem.handled')])
  })

  it('复用 callId、只换了新任务：依赖它的时间块另存并指向新任务，不当成重放（审查 #38）', async () => {
    await startConversation(env, taskScope())
    const blockArgs = { type: 'create_time_block', taskProposalIndex: 0, start: '2026-11-12T09:30', end: '2026-11-12T10:30', sourceIds: [], reason: '' }
    const first = propose(['session-1'], [{ type: 'create_task', title: '旧任务', sourceIds: [], reason: '' }, blockArgs])
    const firstOutcomes = env.ai.proposals.confirm({ items: [{ id: first.results[1]!.id }] })
    expect(firstOutcomes[0]?.ok).toBe(true)
    const second = propose(['session-1'], [{ type: 'create_task', title: '新任务', sourceIds: [], reason: '' }, blockArgs])
    const [newTask, newBlock] = second.results
    expect(newTask?.id).not.toBe(first.results[0]?.id)
    expect(newBlock?.id).not.toBe(first.results[1]?.id)
    expect(newBlock?.problems).not.toContain(tAi('zh', 'tool.problem.replayed'))
    expect(env.ai.proposals.view(newBlock!.id).proposal).toMatchObject({ status: 'pending', dependsOn: newTask!.id })
    // 和第一轮建出的块同一时段：选「仍然创建」
    const outcomes = env.ai.proposals.confirm({ items: [{ id: newBlock!.id, acceptOverlap: true }] })
    expect(outcomes[0]?.ok).toBe(true)
    const created = outcomes[0]?.ok === true ? outcomes[0].result : []
    const taskId = created.find(item => item.type === 'task')?.id ?? ''
    expect(env.s.tasks.find(taskId)?.title).toBe('新任务')
    expect(env.s.tasks.detail({ id: taskId }).blocks).toHaveLength(1)
    // 两个都没变时仍是重放
    expect(propose(['session-1'], [{ type: 'create_task', title: '新任务', sourceIds: [], reason: '' }, blockArgs]).results[1]?.id).toBe(newBlock?.id)
  })

  it('时间块：按本地时间解释起止，可以依赖同一批里的新任务建议；时间已过、跨午夜、与已有安排重叠随结果说明', async () => {
    await startConversation(env, taskScope())
    const result = propose(['session-1'], [
      { type: 'create_time_block', taskProposalIndex: 1, start: '2026-11-12T09:30', end: '2026-11-12T10:30', sourceIds: [], reason: '' },
      { type: 'create_task', title: '小验证', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskId: data.a.task, start: '2026-11-11T08:00', end: '2026-11-11T08:30', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskId: data.a.task, start: '2026-11-11T10:30', end: '2026-11-11T11:30', sourceIds: [], reason: '' },
      { type: 'create_time_block', taskId: data.b.task, start: '2026-11-13T09:00', end: '2026-11-13T10:00', sourceIds: [], reason: '' },
    ])
    const [dependent, task, past, overlap, outside] = result.results
    const block = env.ai.proposals.view(dependent!.id).proposal
    expect(block.dependsOn).toBe(task!.id)
    expect(block.data).toEqual({
      kind: 'create_time_block',
      fields: { taskId: null, startAt: at(SHANGHAI, '2026-11-12', '09:30'), endAt: at(SHANGHAI, '2026-11-12', '10:30'), tz: SHANGHAI, note: '' },
    })
    expect(dependent?.problems).toEqual([])
    // 新任务默认归到范围所在的项目
    const created = env.ai.proposals.view(task!.id).proposal.data
    expect(created.kind === 'create_task' ? created.fields.projectId : null).toBe(data.a.project)
    expect(past?.problems).toEqual([tAi('zh', 'tool.problem.inPast')])
    expect(overlap?.problems).toEqual([tAi('zh', 'tool.problem.overlap')])
    expect(outside?.problems).toEqual([tAi('zh', 'tool.problem.outOfScope')])
    const midnight = propose(['session-1'], [
      { type: 'create_time_block', taskId: data.a.task, start: '2026-11-12T23:30', end: '2026-11-13T00:30', sourceIds: [], reason: '' },
    ], 'call_1')
    expect(midnight.results[0]?.problems).toEqual([tAi('zh', 'tool.problem.crossesMidnight')])
    // 建议只是待确认：日历上什么都没有多
    expect(count(env.db, 'time_blocks')).toBe(3)
  })

  it('重叠只在和本会话可读的时间块重叠时告诉模型：忙碌块、别的项目的块、未附加范围的会话都不说（D16、X-04），待确认页照常列出', async () => {
    const block = (start: string, end: string): Record<string, unknown> => ({
      type: 'create_time_block', taskId: data.a.task2, start: `2026-11-11T${start}`, end: `2026-11-11T${end}`, sourceIds: [], reason: '',
    })
    // 未附加范围的会话：忙碌块所在的时段（16:00–17:00）和空闲时段得到一样的回答，问不出哪段时间有安排
    const plain = propose(['session-plain'], [block('16:15', '16:45'), block('18:15', '18:45')])
    expect(plain.results[0]?.problems).toEqual(plain.results[1]?.problems)
    expect(plain.results[0]?.problems).not.toContain(tAi('zh', 'tool.problem.overlap'))
    // 项目甲的对话：乙的块（14:00–15:00）和忙碌块都不说；甲自己的块（10:00–11:00，模型读得到）照说
    await startConversation(env, projectScope())
    const scoped = propose(['session-1'], [block('14:15', '14:45'), block('16:15', '16:45'), block('10:15', '10:45'), block('18:15', '18:45')])
    expect(scoped.results.map(result => result.problems)).toEqual([[], [], [tAi('zh', 'tool.problem.overlap')], []])
    // 用户在待确认页照常看到全部重叠，确认时决定是否仍然创建
    const overlapsOf = (id: string): string[] => env.ai.proposals.view(id).overlaps.map(overlap => overlap.block.id)
    expect(overlapsOf(plain.results[0]!.id)).toEqual([data.busy])
    expect(overlapsOf(scoped.results[0]!.id)).toEqual([data.b.block])
    expect(overlapsOf(scoped.results[1]!.id)).toEqual([data.busy])
    expect(env.ai.proposals.view(scoped.results[0]!.id).flags).toContain('needs-decision')
  })

  it('保存记录：没给归属时存到范围的任务；归属不在范围内时照样记下并说明', async () => {
    await startConversation(env, taskScope())
    const result = propose(['session-1'], [
      { type: 'save_entry', body: '默认归属', sourceIds: [], reason: '' },
      { type: 'save_entry', body: '范围外', targetProjectId: data.b.project, sourceIds: [], reason: '' },
    ])
    const first = env.ai.proposals.view(result.results[0]!.id).proposal.data
    expect(first.kind === 'save_entry' ? first.fields.target : null).toEqual({ kind: 'task', id: data.a.task })
    expect(result.results[1]?.problems).toEqual([tAi('zh', 'tool.problem.outOfScope')])
    expect(count(env.db, 'entries', "body = '默认归属'")).toBe(0)
  })

  it('范围自己的项目算在范围里：项目意图整类排除时工具不再返回它，指向它的建议也不标「范围外」', async () => {
    await startConversation(env, projectScope(), { excludeTypes: ['project'] })
    // 被排除的对象的 ID 和标题不随材料返回（D19）
    expect(allMaterials(['session-1']).filter(item => item.projectId !== undefined || item.projectTitle !== undefined)).toEqual([])
    const result = propose(['session-1'], [
      { type: 'save_entry', body: '项目层面的认识', targetProjectId: data.a.project, sourceIds: [], reason: '' },
      { type: 'create_task', title: '下一步', projectId: data.a.project, sourceIds: [], reason: '' },
      { type: 'save_entry', body: '放到乙', targetProjectId: data.b.project, sourceIds: [], reason: '' },
    ])
    expect(result.results.map(item => item.problems)).toEqual([[], [], [tAi('zh', 'tool.problem.outOfScope')]])
  })
})

// ───────────────────────────── 接进主进程 ─────────────────────────────

describe('接进主进程（真实的 socket 服务、FakeHost）', () => {
  it('工具请求经 socket 处理；bindSession 只接受同一条连接上在途的 coach.start；新建议推给主窗口并更新待确认数；确认不需要 Host', async () => {
    const harness = await startCompanion(tempDir())
    try {
      wireAi(harness.companion)
      const web = await harness.connect({ profile: 'web' })
      const desktop = await harness.connect({ profile: 'desktop' })
      const { project } = await harness.ok<{ project: { id: string } }>('projects.create', { name: '论文实验' })
      const task = await harness.ok<{ id: string }>('tasks.create', { title: '实现最小对照', projectId: project.id })
      await harness.ok('entries.create', { body: '评价标准还没定', target: { kind: 'task', id: task.id } })

      const unattached = await web.peer.request('tool.scope', { sessionId: 'session-x', sessionChain: ['session-x'], callId: 'c1', args: {} })
      expect(unattached).toMatchObject({ attached: false, tasks: [{ id: task.id, title: '实现最小对照', projectId: project.id }] })

      let foreignBind: unknown = null
      let midScope: unknown = null
      web.handle('coach.start', async (params) => {
        foreignBind = await desktop.peer.request('conversation.bindSession', {
          conversationId: params.conversationId, sessionId: 'session-evil', hostProfile: 'desktop', model: null,
        }).catch((error: unknown) => error)
        await web.peer.request('conversation.bindSession', { conversationId: params.conversationId, sessionId: 'session-web-1', hostProfile: 'web', model: null })
        midScope = await web.peer.request('tool.scope', { sessionId: 'session-web-1', sessionChain: ['session-web-1'], callId: 'c2', args: {} })
        return { sessionId: 'session-web-1', model: null }
      })
      const started = await harness.ok<{ conversationId: string; sessionId: string }>('conversations.start', {
        scope: { kind: 'task', taskId: task.id }, exclusions: [], excludeTypes: [], truncate: false, mode: 'materials', question: '',
      })
      expect(started.sessionId).toBe('session-web-1')
      expect(foreignBind).toMatchObject({ info: { code: 'daybook/invalid-params' } })
      expect(midScope).toMatchObject({ attached: true, conversationId: started.conversationId })
      await expect(desktop.peer.request('scope.summary', { sessionId: 'session-web-1', sessionChain: ['session-web-1'] })).resolves.toMatchObject({ attached: true, entryCount: 1 })
      // 两个 profile 读同一份数据（AT-40）
      const call = { sessionId: 'session-web-1', sessionChain: ['session-web-1'], callId: 'c3', args: {} }
      expect(await desktop.peer.request('tool.materials', call)).toEqual(await web.peer.request('tool.materials', call))

      const proposed = await web.peer.request('tool.propose', {
        sessionId: 'session-web-1', sessionChain: ['session-web-1'], callId: 'c4',
        args: { proposals: [{ type: 'create_task', title: '先做一个小验证', sourceIds: [], reason: '用户想先验证' }] },
      })
      const proposalId = proposed.results[0]!.id
      await waitUntil(() => harness.platform.window('main').sentOf('proposals.arrived').length === 1)
      expect(harness.platform.window('main').sentOf('proposals.arrived')).toEqual([{ count: 1, origin: 'conversation' }])
      expect((await harness.ok<AppStatus>('app.status')).pendingProposals).toBe(1)
      await expect(harness.ok('proposals.count')).resolves.toEqual({ pending: 1 })
      expect((await harness.ok<unknown[]>('proposals.list', { tab: 'pending' })).length).toBe(1)

      // dsh 离线时确认已有建议（AT-36）
      await web.close()
      await desktop.close()
      const outcomes = await harness.ok<Array<{ ok: boolean; result: Array<{ type: string; id: string }> }>>('proposals.confirm', { items: [{ id: proposalId }] })
      expect(outcomes[0]?.ok).toBe(true)
      const createdTask = await harness.ok<{ source: string; proposalId: string | null }>('tasks.detail', { id: outcomes[0]!.result[0]!.id })
      expect(createdTask).toMatchObject({ item: { task: { source: 'ai', proposalId } } })
      expect((await harness.ok<AppStatus>('app.status')).pendingProposals).toBe(0)
      await expect(harness.ok('conversations.get', { id: started.conversationId })).resolves.toMatchObject({ summary: { status: 'active' } })
      expect(harness.logger.dump()).not.toContain('评价标准')
      expect(harness.logger.dump()).not.toContain('先做一个小验证')
    } finally {
      await harness.close()
    }
  })

  it('入口的顺序（先 wireAi 再 start）：数据库打开后启动收尾只跑一次；Host 请求从第一条连接起就交给 AI 处理', async () => {
    const stale = 'cnv_00000000000000000000000000000001'
    const bound = 'cnv_00000000000000000000000000000002'
    const harness = await startWired(tempDir(), {
      before: (paths) => {
        // 上次运行留下的：没绑定、超过 10 分钟的 starting（删除）；绑定过会话的 starting（结果不明）
        const db = openDatabase(paths.dbFile)
        const insert = db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new,
          project_id, task_id, opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
          VALUES (?, 'starting', 'materials', NULL, NULL, NULL, 1, 0, NULL, NULL, '', ?, NULL, NULL, ?, ?, ?)`)
        const old = START_TIME - 11 * MINUTE
        insert.run(stale, null, old, old, old)
        insert.run(bound, 'session-left', old, old, old)
        db.close()
      },
    })
    try {
      expect(harness.logger.events().filter(event => event === 'domain.conversation.startup-cleanup')).toHaveLength(1)
      await expect(harness.call('conversations.get', { id: stale })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/not-found' } })
      await expect(harness.ok('conversations.get', { id: bound })).resolves.toMatchObject({ summary: { status: 'unknown' } })

      const web = await harness.connect({ profile: 'web' })
      const { project } = await harness.ok<{ project: { id: string } }>('projects.create', { name: '论文实验' })
      const task = await harness.ok<{ id: string }>('tasks.create', { title: '实现最小对照', projectId: project.id })
      let midScope: unknown = null
      web.handle('coach.start', async (params) => {
        await web.peer.request('conversation.bindSession', { conversationId: params.conversationId, sessionId: 'session-web-1', hostProfile: 'web', model: null })
        midScope = await web.peer.request('tool.scope', { sessionId: 'session-web-1', sessionChain: ['session-web-1'], callId: 'c1', args: {} })
        return { sessionId: 'session-web-1', model: null }
      })
      const started = await harness.ok<{ conversationId: string }>('conversations.start', {
        scope: { kind: 'task', taskId: task.id }, exclusions: [], excludeTypes: [], truncate: false, mode: 'materials', question: '',
      })
      expect(midScope).toMatchObject({ attached: true, conversationId: started.conversationId })
      await web.peer.request('tool.propose', {
        sessionId: 'session-web-1', sessionChain: ['session-web-1'], callId: 'c2',
        args: { proposals: [{ type: 'create_task', title: '先做一个小验证', sourceIds: [], reason: '' }] },
      })
      expect((await harness.ok<AppStatus>('app.status')).pendingProposals).toBe(1)
    } finally {
      await harness.close()
    }
  })

  it('第一条消息发送失败后经主进程的方法表重试：沿用那条记录和 requestId，复用那个空白会话（retryOf 还要加进 AppApi 契约）', async () => {
    const harness = await startCompanion(tempDir())
    try {
      wireAi(harness.companion)
      const web = await harness.connect({ profile: 'web' })
      const { project } = await harness.ok<{ project: { id: string } }>('projects.create', { name: '论文实验' })
      const task = await harness.ok<{ id: string }>('tasks.create', { title: '实现最小对照', projectId: project.id })
      const starts: Array<{ conversationId: string; requestId: string; reuseSessionId?: string }> = []
      let promptFails = true
      web.handle('coach.start', async (params) => {
        starts.push(params)
        const sessionId = params.reuseSessionId ?? 'session-blank'
        await web.peer.request('conversation.bindSession', { conversationId: params.conversationId, sessionId, hostProfile: 'web', model: null })
        // Host 建好、绑定了会话，第一条消息却没发出去（10.3 第 7 步）
        if (promptFails) throw new DaybookError('daybook/coach/prompt-failed', 'Error')
        return { sessionId, model: null }
      })
      const request = { scope: { kind: 'task', taskId: task.id }, exclusions: [], excludeTypes: [], truncate: false, mode: 'materials', question: '' }
      await expect(harness.call('conversations.start', request)).resolves.toMatchObject({ ok: false, error: { code: 'daybook/coach/prompt-failed' } })
      // 留下的记录在任务的时间线上（界面在这里找到它）：仍是 starting，带着那个空白会话
      const kept = (await harness.ok<{ conversations: ConversationSummary[] }>('tasks.detail', { id: task.id })).conversations
      expect(kept).toMatchObject([{ status: 'starting', dshSessionId: 'session-blank' }])
      const id = kept[0]!.id
      promptFails = false
      await expect(harness.ok('conversations.start', { ...request, retryOf: id })).resolves.toEqual({ conversationId: id, sessionId: 'session-blank' })
      expect(starts.map(start => [start.conversationId, start.requestId, start.reuseSessionId])).toEqual([
        [id, `daybook-${id}`, undefined],
        [id, `daybook-${id}`, 'session-blank'],
      ])
      const after = (await harness.ok<{ conversations: ConversationSummary[] }>('tasks.detail', { id: task.id })).conversations
      expect(after.map(summary => [summary.id, summary.status])).toEqual([[id, 'active']])
    } finally {
      await harness.close()
    }
  })

  it('数据库打不开时 AI 方法报数据不可用，不影响其他方法', async () => {
    const home = tempDir()
    const harness = await startCompanion(home, {
      before: (paths) => {
        // 把数据库文件换成一个目录：SQLite 打不开它，小程序照常运行（7.1）
        mkdirSync(paths.dbFile, { recursive: true })
      },
    })
    try {
      wireAi(harness.companion)
      await expect(harness.call('proposals.count')).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
      await expect(harness.call('materials.preview', { scope: { kind: 'project', projectId: `prj_${'0'.repeat(32)}` }, exclusions: [], excludeTypes: [], truncate: false }))
        .resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
      expect((await harness.ok<AppStatus>('app.status')).pendingProposals).toBe(0)
    } finally {
      await harness.close()
    }
  })
})
