// 导出文件的行与数据库表之间的对应（design-spec 7.2、11.1）。导出（读表）和恢复（写表）都按这一份对应表走，两边不会各写各的：
// 字段名 camelCase ↔ 列名 snake_case；JSON 列在文件里是解析后的值；0 / 1 列在文件里是布尔值。
// 不导出的：meta（结构版本、写过这个库的最高小程序版本；默认项目「生活」的 ID 放在文件头，由 domain/dataio.ts 读写）、search_index / search_map（恢复时按领域服务的规则重建）、
// work_sessions.open_marker（由 status 推出）。

import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { DaybookError } from '../../../../shared/errors.ts'
import { EXPORT_TABLES, type ExportData, type ExportTable } from '../../../../shared/export-format.ts'
import { enableSearchSecureDelete, SEARCH_INDEX_DDL } from '../../store/schema.ts'
import { dropNul } from '../params.ts'
import { joinFields, upsertIndex } from '../search-index.ts'
import { each, exec, flag, int, intOrNull, str, strOrNull, type Row } from '../sql.ts'

/** 列在文件里的形态：带 ? 的可以为 null（数据库里是 NULL）。 */
type Kind = 'text' | 'text?' | 'int' | 'int?' | 'bool' | 'json' | 'json?'

type Column<T> = readonly [field: keyof T & string, column: string, kind: Kind]

interface TableSpec<T> {
  table: string
  columns: ReadonlyArray<Column<T>>
  /**
   * 恢复时不照抄文件、由这里决定的列（可以是文件里没有的列）。文件来自用户手里，
   * 这些列关系到隐私和会话核对，按恢复的规则写（design-spec 11.2）。
   */
  restored?: Readonly<Record<string, (row: T) => SQLInputValue>>
}

type Specs = { readonly [K in ExportTable]: TableSpec<ExportData[K][number]> }

const SPECS: Specs = {
  projectFolders: {
    table: 'project_folders',
    columns: [['id', 'id', 'text'], ['name', 'name', 'text']],
  },
  projects: {
    table: 'projects',
    columns: [
      ['id', 'id', 'text'], ['folderId', 'folder_id', 'text?'], ['name', 'name', 'text'], ['intent', 'intent', 'text'], ['color', 'color', 'int'],
      ['archivedAt', 'archived_at', 'int?'], ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'],
    ],
  },
  notes: {
    table: 'notes',
    columns: [
      ['id', 'id', 'text'], ['projectId', 'project_id', 'text'], ['title', 'title', 'text'], ['body', 'body', 'text'],
      ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'],
    ],
  },
  tasks: {
    table: 'tasks',
    columns: [
      ['id', 'id', 'text'], ['projectId', 'project_id', 'text?'], ['title', 'title', 'text'], ['status', 'status', 'text'],
      ['description', 'description', 'text'], ['dueDate', 'due_date', 'text?'], ['dueTime', 'due_time', 'text?'], ['estimateMinutes', 'estimate_minutes', 'int?'],
      ['archivedAt', 'archived_at', 'int?'], ['completedAt', 'completed_at', 'int?'], ['source', 'source', 'text'],
      ['proposalId', 'proposal_id', 'text?'], ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'],
    ],
  },
  timeBlocks: {
    table: 'time_blocks',
    columns: [
      ['id', 'id', 'text'], ['kind', 'kind', 'text'], ['taskId', 'task_id', 'text?'], ['projectId', 'project_id', 'text?'], ['title', 'title', 'text'],
      ['startAt', 'start_at', 'int'], ['endAt', 'end_at', 'int'], ['tz', 'tz', 'text'], ['note', 'note', 'text'],
      ['source', 'source', 'text'], ['proposalId', 'proposal_id', 'text?'], ['createdAt', 'created_at', 'int'],
      ['updatedAt', 'updated_at', 'int'],
    ],
  },
  timeBlockChanges: {
    table: 'time_block_changes',
    columns: [
      ['id', 'id', 'int'], ['blockId', 'block_id', 'text'], ['oldStart', 'old_start', 'int'], ['oldEnd', 'old_end', 'int'],
      ['newStart', 'new_start', 'int'], ['newEnd', 'new_end', 'int'], ['changedAt', 'changed_at', 'int'], ['source', 'source', 'text'],
      ['proposalId', 'proposal_id', 'text?'],
    ],
  },
  focusItems: {
    table: 'focus_items',
    columns: [['id', 'id', 'text'], ['title', 'title', 'text']],
  },
  workSessions: {
    table: 'work_sessions',
    columns: [
      ['id', 'id', 'text'], ['taskId', 'task_id', 'text?'], ['blockId', 'block_id', 'text?'], ['focusTitle', 'focus_title', 'text?'],
      ['status', 'status', 'text'],
      ['reconcilePending', 'reconcile_pending', 'bool'], ['startedAt', 'started_at', 'int'], ['endedAt', 'ended_at', 'int?'],
      ['lastActivityAt', 'last_activity_at', 'int'], ['tz', 'tz', 'text'], ['pauseCount', 'pause_count', 'int'],
      ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'], ['proposalId', 'proposal_id', 'text?'],
      ['projectId', 'project_id', 'text?'],
    ],
    restored: {
      // 文件里未结束的会话一律置为待核对（11.2 第 4 步）：导出之后过了多久无从知道，空白时长要用户确认
      reconcile_pending: row => (row.status === 'ended' ? Number(row.reconcilePending) : 1),
      // 同一时间最多一个未结束会话靠这一列的唯一约束（7.3），不在文件里，由状态推出
      open_marker: row => (row.status === 'ended' ? null : 1),
    },
  },
  sessionIntervals: {
    table: 'session_intervals',
    columns: [['id', 'id', 'int'], ['sessionId', 'session_id', 'text'], ['startAt', 'start_at', 'int'], ['endAt', 'end_at', 'int?']],
  },
  sessionCorrections: {
    table: 'session_corrections',
    columns: [
      ['id', 'id', 'int'], ['sessionId', 'session_id', 'text'], ['kind', 'kind', 'text'], ['oldValue', 'old_value', 'text?'],
      ['newValue', 'new_value', 'text?'], ['correctedAt', 'corrected_at', 'int'], ['note', 'note', 'text'],
    ],
  },
  sessionOriginals: {
    table: 'session_originals',
    columns: [['sessionId', 'session_id', 'text'], ['startedAt', 'started_at', 'int'], ['endedAt', 'ended_at', 'int'], ['intervals', 'intervals_json', 'json']],
  },
  entries: {
    table: 'entries',
    columns: [
      ['id', 'id', 'text'], ['body', 'body', 'text'], ['recordedAt', 'recorded_at', 'int'], ['tz', 'tz', 'text'],
      ['projectId', 'project_id', 'text?'], ['taskId', 'task_id', 'text?'], ['sessionId', 'session_id', 'text?'],
      ['sourceKind', 'source_kind', 'text'], ['sourceRef', 'source_ref', 'text?'], ['clientRequestId', 'client_request_id', 'text?'],
      ['requestHash', 'request_hash', 'text?'], ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'],
    ],
  },
  conversations: {
    table: 'conversations',
    columns: [
      ['id', 'id', 'text'], ['status', 'status', 'text'], ['mode', 'mode', 'text'], ['scope', 'scope_json', 'json?'],
      ['scopeKey', 'scope_key', 'text?'], ['snapshot', 'snapshot_json', 'json?'], ['sharing', 'sharing', 'bool'],
      ['includeNew', 'include_new', 'bool'], ['projectId', 'project_id', 'text?'], ['taskId', 'task_id', 'text?'],
      ['openingQuestion', 'opening_question', 'text'], ['dshSessionId', 'dsh_session_id', 'text?'], ['hostProfile', 'host_profile', 'text?'],
      ['model', 'model_json', 'json?'], ['startedAt', 'started_at', 'int'], ['createdAt', 'created_at', 'int'],
      ['updatedAt', 'updated_at', 'int'],
    ],
    // 恢复出来的对话一律停止共享范围（审查加固 9）：文件可能来自别的机器，那边的 dsh 会话不该接着读这里的数据
    restored: { sharing: () => 0 },
  },
  conversationReturnedIds: {
    table: 'conversation_returned_ids',
    columns: [['conversationId', 'conversation_id', 'text'], ['materialId', 'material_id', 'text'], ['firstReturnedAt', 'first_returned_at', 'int']],
  },
  reviews: {
    table: 'reviews',
    columns: [
      ['id', 'id', 'text'], ['scope', 'scope_json', 'json'], ['scopeKey', 'scope_key', 'text'], ['projectIds', 'project_ids_json', 'json'],
      ['status', 'status', 'text'], ['currentVersionId', 'current_version_id', 'text?'], ['createdAt', 'created_at', 'int'],
      ['updatedAt', 'updated_at', 'int'],
    ],
  },
  reviewVersions: {
    table: 'review_versions',
    columns: [
      ['id', 'id', 'text'], ['reviewId', 'review_id', 'text'], ['versionNo', 'version_no', 'int'], ['snapshot', 'snapshot_json', 'json'],
      ['rawText', 'raw_text', 'text'], ['parsed', 'parsed_json', 'json'], ['check', 'check_json', 'json'], ['edits', 'edits_json', 'json'],
      ['model', 'model_json', 'json?'], ['usage', 'usage_json', 'json?'], ['generatedAt', 'generated_at', 'int'],
    ],
  },
  plans: {
    table: 'plans',
    columns: [
      ['id', 'id', 'text'], ['request', 'request_json', 'json'], ['currentVersionId', 'current_version_id', 'text?'],
      ['createdAt', 'created_at', 'int'], ['updatedAt', 'updated_at', 'int'],
    ],
  },
  planVersions: {
    table: 'plan_versions',
    columns: [
      ['id', 'id', 'text'], ['planId', 'plan_id', 'text'], ['versionNo', 'version_no', 'int'], ['request', 'request_json', 'json'],
      ['snapshot', 'snapshot_json', 'json'], ['rawText', 'raw_text', 'text'], ['parsed', 'parsed_json', 'json'], ['edits', 'edits_json', 'json'],
      ['model', 'model_json', 'json?'], ['usage', 'usage_json', 'json?'], ['generatedAt', 'generated_at', 'int'],
    ],
  },
  proposals: {
    table: 'proposals',
    columns: [
      ['id', 'id', 'text'], ['kind', 'kind', 'text'], ['originKind', 'origin_kind', 'text'], ['originId', 'origin_id', 'text'],
      ['fields', 'fields_json', 'json'], ['sourceIds', 'source_ids_json', 'json'], ['reason', 'reason', 'text'],
      ['sourceCheck', 'source_check_json', 'json'], ['dependsOn', 'depends_on', 'text?'], ['status', 'status', 'text'],
      ['result', 'result_json', 'json?'], ['idempotencyKey', 'idempotency_key', 'text?'], ['argsHash', 'args_hash', 'text?'],
      ['createdAt', 'created_at', 'int'], ['decidedAt', 'decided_at', 'int?'],
    ],
  },
  scopeMemory: {
    table: 'scope_memory',
    columns: [['scopeKey', 'scope_key', 'text'], ['excluded', 'excluded_json', 'json'], ['updatedAt', 'updated_at', 'int']],
  },
  talks: {
    table: 'talks',
    columns: [
      ['id', 'id', 'text'], ['date', 'date', 'text'], ['startedAt', 'started_at', 'int'], ['kind', 'kind', 'text'], ['state', 'state', 'text'],
      ['live', 'live', 'bool'], ['sessionId', 'session_id', 'text?'], ['mergedInto', 'merged_into', 'text?'],
      ['data', 'data_json', 'json'], ['updatedAt', 'updated_at', 'int'],
    ],
    // 文件可能来自别的机器，那边的 dsh 会话在这里不存在：接着商量时另开一个
    restored: { session_id: () => null },
  },
  talkObjects: {
    table: 'talk_objects',
    columns: [
      ['objectId', 'object_id', 'text'], ['talkId', 'talk_id', 'text'], ['n', 'n', 'int'], ['created', 'created', 'bool'], ['date', 'date', 'text?'],
    ],
  },
}

/** 某张表在文件里的字段名（测试用来核对对应表没有漏列）。 */
export function exportFields(table: ExportTable): string[] {
  return SPECS[table].columns.map(([field]) => field)
}

// ───────────────────────────── 导出：读表 ─────────────────────────────

function parseJsonColumn(text: string, table: string, column: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // 库里的 JSON 是小程序自己写的，读不出来说明数据坏了。错误里只带表名和列名，不带内容（第 14 节）
    throw new DaybookError('daybook/internal', `json ${table}.${column}`)
  }
}

function readValue(row: Row, table: string, column: string, kind: Kind): unknown {
  switch (kind) {
    case 'text': return str(row, column)
    case 'text?': return strOrNull(row, column)
    case 'int': return int(row, column)
    case 'int?': return intOrNull(row, column)
    case 'bool': return flag(row, column)
    case 'json': return parseJsonColumn(str(row, column), table, column)
    case 'json?': {
      const text = strOrNull(row, column)
      return text === null ? null : parseJsonColumn(text, table, column)
    }
  }
}

function readTable<K extends ExportTable>(db: DatabaseSync, name: K): ExportData[K] {
  const spec: TableSpec<ExportData[K][number]> = SPECS[name]
  const rows: Array<Record<string, unknown>> = []
  // 按 rowid 排序：就是创建的先后，恢复时按文件顺序插入，再导出时顺序不变
  for (const row of each(db, `SELECT ${spec.columns.map(([, column]) => column).join(', ')} FROM ${spec.table} ORDER BY rowid`)) {
    const out: Record<string, unknown> = {}
    for (const [field, column, kind] of spec.columns) out[field] = readValue(row, spec.table, column, kind)
    rows.push(out)
  }
  // 每一列都按对应表的形态取出，形状由对应表保证（测试按文件格式的校验器核对）
  return rows as unknown as ExportData[K]
}

/** 读出全部业务表（11.1）。调用方负责放在一个读事务里，拿到一致的快照。 */
export function readExportData(db: DatabaseSync): ExportData {
  return {
    projectFolders: readTable(db, 'projectFolders'),
    projects: readTable(db, 'projects'),
    notes: readTable(db, 'notes'),
    tasks: readTable(db, 'tasks'),
    timeBlocks: readTable(db, 'timeBlocks'),
    timeBlockChanges: readTable(db, 'timeBlockChanges'),
    focusItems: readTable(db, 'focusItems'),
    workSessions: readTable(db, 'workSessions'),
    sessionIntervals: readTable(db, 'sessionIntervals'),
    sessionCorrections: readTable(db, 'sessionCorrections'),
    sessionOriginals: readTable(db, 'sessionOriginals'),
    entries: readTable(db, 'entries'),
    conversations: readTable(db, 'conversations'),
    conversationReturnedIds: readTable(db, 'conversationReturnedIds'),
    reviews: readTable(db, 'reviews'),
    reviewVersions: readTable(db, 'reviewVersions'),
    plans: readTable(db, 'plans'),
    planVersions: readTable(db, 'planVersions'),
    proposals: readTable(db, 'proposals'),
    scopeMemory: readTable(db, 'scopeMemory'),
    talks: readTable(db, 'talks'),
    talkObjects: readTable(db, 'talkObjects'),
  }
}

// ───────────────────────────── 恢复：清表、写表、重建索引 ─────────────────────────────

/**
 * 写库的值。文本去掉 U+0000（domain/params.ts 的 dropNul：node:sqlite 读 TEXT 时在它那里截断，存进去的后半段就读不回来）；
 * JSON 列由 JSON.stringify 写成转义形式，不会出现裸的 U+0000。
 */
function writeValue(value: unknown, kind: Kind): SQLInputValue {
  switch (kind) {
    case 'text': return dropNul(value as string)
    case 'text?': return value === null ? null : dropNul(value as string)
    case 'int':
    case 'int?': return value as number | null
    case 'bool': return value === true ? 1 : 0
    case 'json': return JSON.stringify(value)
    case 'json?': return value === null ? null : JSON.stringify(value)
  }
}

function insertTable<K extends ExportTable>(db: DatabaseSync, name: K, rows: ExportData[K]): void {
  const spec: TableSpec<ExportData[K][number]> = SPECS[name]
  const restored = spec.restored ?? {}
  const columns = spec.columns.map(([, column]) => column)
  const extra = Object.keys(restored).filter(column => !columns.includes(column))
  const all = [...columns, ...extra]
  const sql = `INSERT INTO ${spec.table} (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`
  for (const row of rows as ReadonlyArray<ExportData[K][number]>) {
    const source = row as unknown as Readonly<Record<string, unknown>>
    const values = spec.columns.map(([field, column, kind]) => {
      const rule = restored[column]
      return rule === undefined ? writeValue(source[field], kind) : rule(row)
    })
    for (const column of extra) values.push(restored[column]?.(row) ?? null)
    exec(db, sql, ...values)
  }
}

/**
 * 删除全部业务行，被引用的表最后删。全文索引两张表一起清空（恢复时重建）。
 * 全文索引整表删掉再按迁移原文重建，不用 DELETE FROM search_index（审查 #30）：FTS5 开着 secure-delete，逐行 DELETE 要把每个词条
 * 从索引段里抹掉，成本推迟到下一次写索引时一次付清，1 万条记录时原位恢复在主进程里卡 5 秒以上，数据越多越慢。
 * DROP 在同一个事务里，失败随事务回滚；释放的页由连接级的 secure_delete = ON 清零（db.ts），删掉的正文同样不留在文件里。
 * 重建后要重新打开 secure-delete（它存在索引自己的配置表里，随表一起删了）。
 */
export function deleteBusinessRows(db: DatabaseSync): void {
  for (const name of [...EXPORT_TABLES].reverse()) exec(db, `DELETE FROM ${SPECS[name].table}`)
  exec(db, 'DELETE FROM search_map')
  db.exec('DROP TABLE search_index')
  db.exec(SEARCH_INDEX_DDL)
  enableSearchSecureDelete(db)
}

/** 按文件写入全部行（被引用的表在前），再按领域服务的规则重建全文索引（7.5：记录正文、任务标题与说明、项目名称与意图）。 */
export function insertExportData(db: DatabaseSync, data: ExportData): void {
  for (const name of EXPORT_TABLES) insertTable(db, name, data[name])
  // 索引文本和领域服务写入时一样，按存进库的值（去掉 U+0000 之后）算
  for (const project of data.projects) upsertIndex(db, 'project', project.id, joinFields(dropNul(project.name), dropNul(project.intent)))
  for (const task of data.tasks) upsertIndex(db, 'task', task.id, joinFields(dropNul(task.title), dropNul(task.description)))
  for (const entry of data.entries) upsertIndex(db, 'entry', entry.id, dropNul(entry.body))
}
