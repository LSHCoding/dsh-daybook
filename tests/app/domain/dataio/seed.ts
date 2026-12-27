// dataio 单测的种子数据：每张业务表都有行、每一列都取非默认值（导出与恢复的对应表漏了哪一列，往返比较时就能看出来）。
// 路径 A 的对象经领域服务写入（含全文索引），对话记录、复盘、规划、行动建议、范围记忆的服务还没有，直接写表。
// 哨兵字符串混在正文、标题、说明、意图、对话开场问题、复盘原文、建议理由里：全量清除后检查原始字节时用。

import type { DatabaseSync } from 'node:sqlite'
import { newId } from '../../../../src/app/main/store/ids.ts'
import type { DataIoHarness } from './harness.ts'

/** 小写 ASCII：全文索引规范化（NFKC、转小写）之后还是它，索引的影子表里也能按原样找到。 */
export const SENTINEL = 'sentinel-q8z4k2-private-notes'
/** 假装是 API Key 的哨兵：放在业务表以外的地方（口令文件、偏好、日志、草稿、meta 表、环境变量），导出文件里不能有。 */
export const SECRET = 'sk-daybook-secret-sentinel-7c1e9d'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** 时间块放在种子数据「今天」之后几天，不和会话的时刻纠缠。 */
const START_BLOCK = Date.UTC(2026, 10, 13, 1, 0)
export interface Seeded {
  projectA: string
  projectB: string
  taskDoing: string
  taskDone: string
  taskAi: string
  endedSession: string
  openSession: string
  entryInSession: string
  conversation: string
  unscopedConversation: string
  review: string
  plan: string
  proposals: string[]
}

function run(db: DatabaseSync, sql: string, ...params: Array<string | number | null>): void {
  db.prepare(sql).run(...params)
}

/** 往 h 的库里写一套完整的数据。clock 会被往后拨（每步不超过 5 分钟，不触发会话的待核对）。 */
export function seedAll(h: DataIoHarness, options: { openSession?: boolean } = {}): Seeded {
  const s = h.s
  const tick = (ms = 2 * MINUTE): void => {
    h.clock.now += ms
  }
  const projectA = s.projects.create({ name: `论文实验 ${SENTINEL}`, intent: `弄清评价标准 ${SENTINEL}` }).project.id
  tick()
  const projectB = s.projects.create({ name: 'Side project', intent: '' }).project.id
  tick()
  // 项目笔记（V0.1.5）：标题和正文都带哨兵，全量清除后原始字节里也不能留下
  s.notes.create({ projectId: projectA, title: `实验记录 ${SENTINEL}`, body: `## 对照组\n\n- 第一轮跑完 ${SENTINEL}` })
  tick()
  const taskDoing = s.tasks.create({
    title: `整理结果 ${SENTINEL}`,
    projectId: projectA,
    description: `先写评价标准，再跑对照 ${SENTINEL}`,
    dueDate: '2026-11-20',
    estimateMinutes: 90,
  }).id
  s.tasks.setStatus({ id: taskDoing, status: 'doing' })
  tick()
  const taskDone = s.tasks.create({ title: '读两篇论文', projectId: projectB }).id
  tick()
  const taskAi = s.tasks.create({ title: '建议生成的任务', projectId: null }, { source: 'ai', proposalId: null }).id
  tick()

  // 时间块：任务块（移动过一次，留下变更记录）和忙碌块
  const block = s.blocks.create({ kind: 'task', taskId: taskDoing, title: '', startAt: START_BLOCK, endAt: START_BLOCK + HOUR, note: `块备注 ${SENTINEL}` })
  s.blocks.update(block.id, { kind: 'task', taskId: taskDoing, title: '', startAt: START_BLOCK + HOUR, endAt: START_BLOCK + 2 * HOUR, note: '改了时间' }, {
    acceptOverlap: true,
  })
  s.blocks.create({ kind: 'routine', taskId: null, title: '组会', startAt: START_BLOCK + 3 * HOUR, endAt: START_BLOCK + 4 * HOUR, note: '' })
  tick()

  // 已结束的会话：暂停过一次、改过开始时间（session_intervals、session_corrections 都有行）
  const endedSession = s.sessions.start({ taskId: taskDone }).id
  tick(3 * MINUTE)
  s.sessions.pause({ id: endedSession })
  tick(2 * MINUTE)
  s.sessions.resume({ id: endedSession })
  tick(3 * MINUTE)
  const entryInSession = s.entries.create({ body: `会话里的记录 ${SENTINEL}`, target: { kind: 'session', id: endedSession } }).id
  tick()
  s.sessions.end({ id: endedSession })
  s.tasks.setStatus({ id: taskDone, status: 'done' })
  tick()
  s.sessions.correct({ id: endedSession, startAt: h.clock.now - 20 * MINUTE, note: `忘了点开始 ${SENTINEL}` })
  tick()

  // 各种归属和来源的记录
  s.entries.create({ body: `收件箱里的记录 ${SENTINEL}`, target: { kind: 'inbox' }, clientRequestId: 'cap_seed_1' })
  s.entries.create({ body: '项目上的记录', target: { kind: 'project', id: projectB } })
  tick()

  // 对话记录、复盘、规划、行动建议、范围记忆：直接写表（这些服务在别的切片里）
  const db = h.db
  if (db === null) throw new Error('database is not open')
  const conversation = newId('conversation')
  const unscopedConversation = newId('conversation')
  const now = h.clock.now
  run(db, `INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
    opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
    VALUES (?, 'active', 'materials', ?, ?, ?, 1, 1, ?, ?, ?, 'ses_seed_1', 'web', ?, ?, ?, ?)`,
  conversation, JSON.stringify({ kind: 'task', taskId: taskDoing }), `task:${taskDoing}`,
  JSON.stringify({ items: [{ id: entryInSession, updatedAt: now }] }), projectA, taskDoing, `怎么推进 ${SENTINEL}`,
  JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek' }), now, now, now + 1)
  run(db, `INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
    opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
    VALUES (?, 'unknown', 'unscoped', NULL, NULL, NULL, 1, 0, NULL, NULL, '', NULL, NULL, NULL, ?, ?, ?)`, unscopedConversation, now, now, now)
  run(db, 'INSERT INTO conversation_returned_ids (conversation_id, material_id, first_returned_at) VALUES (?, ?, ?)', conversation, entryInSession, now)

  const review = newId('review')
  const reviewV1 = newId('reviewVersion')
  const reviewV2 = newId('reviewVersion')
  run(db, `INSERT INTO reviews (id, scope_json, scope_key, project_ids_json, status, current_version_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'saved', ?, ?, ?)`, review, JSON.stringify({ kind: 'project', projectId: projectA }), `project:${projectA}`,
  JSON.stringify([projectA]), reviewV2, now, now + 2)
  for (const [id, no] of [[reviewV1, 1], [reviewV2, 2]] as const) {
    run(db, `INSERT INTO review_versions (id, review_id, version_no, snapshot_json, raw_text, parsed_json, check_json, edits_json,
      model_json, usage_json, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, review, no,
    JSON.stringify({ items: [{ id: entryInSession }] }), `## 进展 ${SENTINEL} v${no}`, JSON.stringify({ progress: [{ text: 'ok', sources: [entryInSession] }] }),
    JSON.stringify({ ok: true }), no === 2 ? JSON.stringify({ 'progress.0': '改过' }) : '{}',
    JSON.stringify({ provider: 'deepseek', model: 'deepseek-chat' }),
    JSON.stringify({ inputTokens: 100, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 50, totalTokens: null }), now + no)
  }

  const plan = newId('plan')
  const planV1 = newId('planVersion')
  const request = { from: '2026-11-12', to: '2026-11-13', taskIds: [taskDoing] }
  run(db, 'INSERT INTO plans (id, request_json, current_version_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', plan, JSON.stringify(request),
    planV1, now, now)
  run(db, `INSERT INTO plan_versions (id, plan_id, version_no, request_json, snapshot_json, raw_text, parsed_json, edits_json, model_json,
    usage_json, generated_at) VALUES (?, ?, 1, ?, ?, ?, ?, '{}', NULL, NULL, ?)`, planV1, plan, JSON.stringify(request), JSON.stringify({ items: [] }),
  'plan raw', JSON.stringify({ blocks: [] }), now)

  // 行动建议：第一条依赖后面那条（文件里的行顺序不一定先被依赖、后依赖，恢复时外键检查要推迟到提交）
  const dependent = newId('proposal')
  const base = newId('proposal')
  const created = newId('proposal')
  run(db, `INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on, status,
    result_json, idempotency_key, args_hash, created_at, decided_at) VALUES (?, 'create_task', 'conversation', ?, ?, ?, ?, '{}', NULL, 'pending',
    NULL, ?, 'hash-base', ?, NULL)`, base, conversation, JSON.stringify({ title: '新任务' }), JSON.stringify([entryInSession, 'not-an-id']),
  `因为 ${SENTINEL}`, 'ses_seed_1:call_0:0', now)
  run(db, `INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on, status,
    result_json, idempotency_key, args_hash, created_at, decided_at) VALUES (?, 'create_time_block', 'plan', ?, ?, '[]', '', ?, ?, 'pending',
    NULL, NULL, NULL, ?, NULL)`, dependent, plan, JSON.stringify({ startAt: START_BLOCK, endAt: START_BLOCK + HOUR }),
  JSON.stringify({ ok: true, checked: 1 }), base, now)
  run(db, `INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on, status,
    result_json, idempotency_key, args_hash, created_at, decided_at) VALUES (?, 'save_entry', 'review', ?, '{}', '[]', '', '{}', NULL, 'created',
    ?, 'review:x:0:entry', NULL, ?, ?)`, created, reviewV2, JSON.stringify({ kind: 'entry', id: entryInSession }), now, now + 5)
  // 让依赖它的那条排在前面：按 rowid 导出时 dependent 在 base 之前
  run(db, 'UPDATE proposals SET rowid = rowid + 100 WHERE id = ?', base)

  run(db, 'INSERT INTO scope_memory (scope_key, excluded_json, updated_at) VALUES (?, ?, ?)', `task:${taskDoing}`, JSON.stringify([entryInSession]), now)

  // 和内置 Agent 的对话（V0.1.9）：一段没确认的、一段并进它的；话里带哨兵，全量清除后原始字节里也不能留下
  const talk = newId('talk')
  const merged = newId('talk')
  const insertTalk = `INSERT INTO talks (id, date, started_at, kind, state, live, session_id, merged_into, data_json, updated_at)
    VALUES (?, '2026-11-11', ?, 'say', ?, ?, ?, ?, ?, ?)`
  run(db, insertTalk, talk, now, 'talking', 1, 'ses_talk_1', null, JSON.stringify({ v: 1, messages: [{ text: `明天改图 ${SENTINEL}` }] }), now + 3)
  run(db, insertTalk, merged, now + 1, 'written', 0, null, talk, JSON.stringify({ v: 1, messages: [] }), now + 4)
  run(db, 'INSERT INTO talk_objects (object_id, talk_id, n, created, date) VALUES (?, ?, 1, 1, ?)', block.id, talk, '2026-11-13')
  run(db, 'INSERT INTO talk_objects (object_id, talk_id, n, created, date) VALUES (?, ?, 0, 0, NULL)', newId('block'), talk)

  // 归档一个项目（不级联：任务和记录照旧在）
  s.projects.archive({ id: projectB })
  tick()

  let openSession = ''
  if (options.openSession !== false) {
    openSession = s.sessions.start({ taskId: taskDoing }).id
    tick(MINUTE)
  }

  return {
    projectA, projectB, taskDoing, taskDone, taskAi, endedSession, openSession, entryInSession, conversation, unscopedConversation,
    review, plan, proposals: [dependent, base, created],
  }
}
