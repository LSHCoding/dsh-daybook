// 数据库结构（design-spec 7.2）。结构版本记在 PRAGMA user_version，MIGRATIONS[n - 1] 把库从版本 n - 1 升到 n，
// 每个迁移在 db.ts 里各自一个事务。版本 1 是首版结构，版本 2 新增 session_originals，版本 3 支持独立专注，版本 4 保存常用专注事项，版本 5 加项目文件夹，版本 6 加任务截止时间，
// 版本 7 加外部 Agent（MCP）的四种建议和补记专注的建议 ID，版本 8 把时间块类型 busy 改名 routine（日常）并给日常块加项目，版本 9 加项目笔记，
// 版本 10 让独立专注可以直接归到一个项目，版本 11 存和内置 Agent 的对话。
//
// 约定：时间点一律存 UTC 毫秒整数，旁边存创建时的 IANA 时区名；截止日期存本机日历日 YYYY-MM-DD。
// 没有任何 ON DELETE CASCADE 指向 projects、tasks：归档只写 archived_at，不级联删除历史（7.3、AT-27）。

import type { DatabaseSync } from 'node:sqlite'

/** 代码认识的最高结构版本。 */
export const SCHEMA_VERSION = 11

/** meta 里记默认「生活」项目 ID 的键（V0.1.5）：新建日常块默认挂到这个项目；导出文件带着它，恢复时写回。 */
export const ROUTINE_PROJECT_KEY = 'routine_project_id'
/**
 * meta 里的「待挂」标记（V0.1.5）：有它才把没挂项目的日常块挂到「生活」，挂完就删。
 * 只在版本 8 迁移、恢复旧备份时，原来确实有忙碌块才打：别的时候没挂项目的日常块是用户自己的选择，不能改写（红线 1）。
 */
export const ROUTINE_ASSIGN_PENDING_KEY = 'routine_assign_pending'
/** meta 里「收个尾」最近几天点过什么（V0.1.9，domain/talks/day.ts）：只是当天页面上的选择，不进导出，恢复时清掉。 */
export const TALK_WRAPS_KEY = 'talk_wraps'
/** meta 里当天的对话是哪一个 dsh 会话（V0.1.9，domain/talks/chat.ts）：只在这台电脑上有意思，不进导出，恢复时清掉。 */
export const TALK_CHAT_KEY = 'talk_chat'

/**
 * 全文索引表（版本 1 的原文，V1_TABLES 里嵌的就是它）。恢复数据时整表重建要用同一句（domain/dataio/tables.ts 的 deleteBusinessRows），
 * 不然 schemaMatchesMigrations 会认为结构变了。
 */
export const SEARCH_INDEX_DDL = "CREATE VIRTUAL TABLE search_index USING fts5(text, tokenize = 'trigram');"

/** FTS5 的 secure-delete 是持久配置（存在 search_index_config 里）：删改记录后旧正文不留在索引的旧段里（审查 SEC-04）。建表后都要调。 */
export function enableSearchSecureDelete(db: DatabaseSync): void {
  db.exec("INSERT INTO search_index(search_index, rank) VALUES ('secure-delete', 1)")
}

const V1_TABLES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, intent TEXT NOT NULL DEFAULT '',
  color INTEGER NOT NULL, archived_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id),
  title TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('todo','doing','done')),
  description TEXT NOT NULL DEFAULT '',
  due_date TEXT CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  estimate_minutes INTEGER CHECK (estimate_minutes IS NULL OR estimate_minutes > 0),
  archived_at INTEGER, completed_at INTEGER,
  source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user','ai')), proposal_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE time_blocks (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('task','busy')),
  task_id TEXT REFERENCES tasks(id), title TEXT NOT NULL DEFAULT '',
  start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, tz TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('user','ai')), proposal_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK (end_at > start_at),
  CHECK ((kind = 'task' AND task_id IS NOT NULL) OR (kind = 'busy' AND task_id IS NULL)));

CREATE TABLE time_block_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  block_id TEXT NOT NULL REFERENCES time_blocks(id) ON DELETE CASCADE,
  old_start INTEGER NOT NULL, old_end INTEGER NOT NULL, new_start INTEGER NOT NULL, new_end INTEGER NOT NULL,
  changed_at INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('user','ai')), proposal_id TEXT);

CREATE TABLE work_sessions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  block_id TEXT REFERENCES time_blocks(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('running','paused','ended')),
  open_marker INTEGER UNIQUE CHECK (open_marker IS NULL OR open_marker = 1),
  reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_pending IN (0,1)),
  started_at INTEGER NOT NULL, ended_at INTEGER, last_activity_at INTEGER NOT NULL, tz TEXT NOT NULL,
  pause_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK ((status = 'ended') = (open_marker IS NULL)),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL)));

CREATE TABLE session_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
  start_at INTEGER NOT NULL, end_at INTEGER, CHECK (end_at IS NULL OR end_at >= start_at));

CREATE TABLE session_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('start','end','reconcile')),
  old_value TEXT, new_value TEXT, corrected_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '');

CREATE TABLE entries (
  id TEXT PRIMARY KEY, body TEXT NOT NULL,
  recorded_at INTEGER NOT NULL, tz TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id), task_id TEXT REFERENCES tasks(id),
  session_id TEXT REFERENCES work_sessions(id) ON DELETE SET NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('user','ai_conversation','review_insight')),
  source_ref TEXT,
  client_request_id TEXT UNIQUE,
  request_hash TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

${SEARCH_INDEX_DDL}
CREATE TABLE search_map (
  kind TEXT NOT NULL CHECK (kind IN ('entry','task','project')), ref_id TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL UNIQUE, PRIMARY KEY (kind, ref_id));

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('starting','active','unknown')),
  mode TEXT NOT NULL CHECK (mode IN ('materials','scope-only','unscoped')),
  scope_json TEXT, scope_key TEXT, snapshot_json TEXT,
  sharing INTEGER NOT NULL DEFAULT 1 CHECK (sharing IN (0,1)),
  include_new INTEGER NOT NULL DEFAULT 0 CHECK (include_new IN (0,1)),
  project_id TEXT, task_id TEXT,
  opening_question TEXT NOT NULL DEFAULT '',
  dsh_session_id TEXT UNIQUE, host_profile TEXT, model_json TEXT,
  started_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE conversation_returned_ids (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  material_id TEXT NOT NULL, first_returned_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, material_id));

CREATE TABLE reviews (
  id TEXT PRIMARY KEY, scope_json TEXT NOT NULL, scope_key TEXT NOT NULL,
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('draft','saved')), current_version_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE review_versions (
  id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
  raw_text TEXT NOT NULL, parsed_json TEXT NOT NULL, check_json TEXT NOT NULL, edits_json TEXT NOT NULL DEFAULT '{}',
  model_json TEXT, usage_json TEXT, generated_at INTEGER NOT NULL,
  UNIQUE (review_id, version_no));

CREATE TABLE plans (
  id TEXT PRIMARY KEY, request_json TEXT NOT NULL, current_version_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE plan_versions (
  id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL, request_json TEXT NOT NULL, snapshot_json TEXT NOT NULL,
  raw_text TEXT NOT NULL, parsed_json TEXT NOT NULL, edits_json TEXT NOT NULL DEFAULT '{}',
  model_json TEXT, usage_json TEXT, generated_at INTEGER NOT NULL,
  UNIQUE (plan_id, version_no));

CREATE TABLE proposals (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('create_task','create_time_block','save_entry')),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('conversation','review','plan')), origin_id TEXT NOT NULL,
  fields_json TEXT NOT NULL, source_ids_json TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
  source_check_json TEXT NOT NULL DEFAULT '{}',
  depends_on TEXT REFERENCES proposals(id),
  status TEXT NOT NULL CHECK (status IN ('pending','created','rejected')),
  result_json TEXT,
  idempotency_key TEXT UNIQUE,
  args_hash TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER);

CREATE TABLE scope_memory (scope_key TEXT PRIMARY KEY, excluded_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
`

// 索引按查询需要建（7.2 末尾的清单），另外给每个外键的子表一侧建索引：删除父行时 SQLite 要按它找子行。
const V1_INDEXES = `
CREATE INDEX tasks_project ON tasks(project_id);
CREATE INDEX time_blocks_start ON time_blocks(start_at);
CREATE INDEX time_blocks_task ON time_blocks(task_id);
CREATE INDEX time_block_changes_block ON time_block_changes(block_id);
CREATE INDEX work_sessions_task ON work_sessions(task_id);
CREATE INDEX work_sessions_block ON work_sessions(block_id);
CREATE INDEX session_intervals_session ON session_intervals(session_id);
CREATE INDEX session_corrections_session ON session_corrections(session_id);
CREATE INDEX entries_task ON entries(task_id);
CREATE INDEX entries_project ON entries(project_id);
CREATE INDEX entries_session ON entries(session_id);
CREATE INDEX entries_recorded ON entries(recorded_at);
CREATE INDEX entries_inbox ON entries(recorded_at) WHERE project_id IS NULL AND task_id IS NULL;
CREATE INDEX conversations_project ON conversations(project_id);
CREATE INDEX conversations_task ON conversations(task_id);
CREATE INDEX proposals_status ON proposals(status);
CREATE INDEX proposals_origin ON proposals(origin_id);
CREATE INDEX proposals_depends ON proposals(depends_on);
`

/** 版本 1：完整的首版结构。 */
function migrateToV1(db: DatabaseSync): void {
  db.exec(V1_TABLES)
  db.exec(V1_INDEXES)
  enableSearchSecureDelete(db)
}

/**
 * 版本 2：记下会话第一次修正之前的起止和运行区间（审查 S3-data-2）。
 * 修正只会裁剪或延长区间，裁掉的运行段和暂停从当前区间里算不回来，所以每次修正都要从这份原始数据重新算。
 * 只加一张表、不动已有的表，已有数据不用改写：版本 1 里修正过的会话没有这一行，下次修正时以当前区间作基线。
 */
function migrateToV2(db: DatabaseSync): void {
  db.exec(`CREATE TABLE session_originals (
  session_id TEXT PRIMARY KEY REFERENCES work_sessions(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, intervals_json TEXT NOT NULL);`)
}

/** 版本 3：独立专注允许任务和时间块都为空。外键动作在迁移期间暂停，子表仍引用 work_sessions。 */
function migrateToV3(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE work_sessions_new (
      id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id),
      block_id TEXT REFERENCES time_blocks(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK (status IN ('running','paused','ended')),
      open_marker INTEGER UNIQUE CHECK (open_marker IS NULL OR open_marker = 1),
      reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_pending IN (0,1)),
      started_at INTEGER NOT NULL, ended_at INTEGER, last_activity_at INTEGER NOT NULL, tz TEXT NOT NULL,
      pause_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      CHECK (task_id IS NOT NULL OR block_id IS NULL),
      CHECK ((status = 'ended') = (open_marker IS NULL)),
      CHECK ((status = 'ended') = (ended_at IS NOT NULL)));
    INSERT INTO work_sessions_new (id, task_id, block_id, status, open_marker, reconcile_pending, started_at, ended_at,
      last_activity_at, tz, pause_count, created_at, updated_at)
      SELECT id, task_id, block_id, status, open_marker, reconcile_pending, started_at, ended_at,
        last_activity_at, tz, pause_count, created_at, updated_at FROM work_sessions;
    DROP TABLE work_sessions;
    ALTER TABLE work_sessions_new RENAME TO work_sessions;
    CREATE INDEX work_sessions_task ON work_sessions(task_id);
    CREATE INDEX work_sessions_block ON work_sessions(block_id);
  `)
}

/** 版本 4：会话存开始时的事项名称，删除常用事项后仍可按原名称查看历史。 */
function migrateToV4(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE focus_items (
      id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200));
    ALTER TABLE work_sessions ADD COLUMN focus_title TEXT
      CHECK (focus_title IS NULL OR (task_id IS NULL AND block_id IS NULL AND length(focus_title) BETWEEN 1 AND 200));
    CREATE INDEX work_sessions_started ON work_sessions(started_at DESC, id DESC);
  `)
}

/** 版本 5：项目可以加入文件夹，已有项目默认保留在文件夹外。 */
function migrateToV5(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE project_folders (
      id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200));
    ALTER TABLE projects ADD COLUMN folder_id TEXT REFERENCES project_folders(id) ON DELETE SET NULL;
    CREATE INDEX projects_folder ON projects(folder_id);
  `)
}

/**
 * 版本 6：任务可以带截止时间（HH:MM）。只加一列，已有任务的 due_time 为空，行为和以前一样。
 * 截止时间必须配截止日期，CHECK 在数据库里也兜一层。
 */
function migrateToV6(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE tasks ADD COLUMN due_time TEXT
      CHECK (due_time IS NULL OR (due_date IS NOT NULL AND due_time GLOB '[0-2][0-9]:[0-5][0-9]'));
  `)
}

/**
 * 版本 7（V0.1.4 design-spec 4.4）：外部 Agent 经 MCP 写入的四种新建议，以及补记专注的建议 ID。
 * - proposals 的 kind 有 CHECK，SQLite 改不了 CHECK，只能重建表：其余列与约束照抄，按原列顺序搬数据，三个索引照原名重建
 *   （写法同版本 3）。depends_on 的外键指向 proposals 自己，旧表删掉、新表改名之后照样指回自己；迁移期间外键动作关着
 *   （db.ts 的 migrate），删旧表不会清空新表的引用，迁移末尾的 foreign_key_check 兜底。
 * - work_sessions.proposal_id：确认补记专注建议时写入（同 tasks、time_blocks 的 proposal_id，没有外键：建议被删后保留原值）。
 *   只加一列，已有会话为 NULL。
 */
function migrateToV7(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE proposals_new (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('create_task','create_time_block','save_entry',
        'add_focus_session','update_task','set_task_status','update_time_block')),
      origin_kind TEXT NOT NULL CHECK (origin_kind IN ('conversation','review','plan')), origin_id TEXT NOT NULL,
      fields_json TEXT NOT NULL, source_ids_json TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
      source_check_json TEXT NOT NULL DEFAULT '{}',
      depends_on TEXT REFERENCES proposals(id),
      status TEXT NOT NULL CHECK (status IN ('pending','created','rejected')),
      result_json TEXT,
      idempotency_key TEXT UNIQUE,
      args_hash TEXT,
      created_at INTEGER NOT NULL, decided_at INTEGER);
    INSERT INTO proposals_new (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on,
      status, result_json, idempotency_key, args_hash, created_at, decided_at)
      SELECT id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json, depends_on,
        status, result_json, idempotency_key, args_hash, created_at, decided_at FROM proposals ORDER BY rowid;
    DROP TABLE proposals;
    ALTER TABLE proposals_new RENAME TO proposals;
    CREATE INDEX proposals_status ON proposals(status);
    CREATE INDEX proposals_origin ON proposals(origin_id);
    CREATE INDEX proposals_depends ON proposals(depends_on);
    ALTER TABLE work_sessions ADD COLUMN proposal_id TEXT;
  `)
}

/**
 * 版本 8（V0.1.5）：时间块类型 busy 改名 routine（日常），日常块可以挂项目。
 * - kind 的 CHECK 改不了，只能重建表（写法同版本 3、7）：其余列与约束照抄，旧的 busy 行搬成 routine，project_id 一律为空；
 *   旧的忙碌块挂到默认项目「生活」由打开数据库之后的一次性步骤做（domain/projects.ts 的 ensureRoutineProject），
 *   因为项目名要按小程序的语言取，迁移里拿不到。迁移前确实有忙碌块时才打「待挂」标记，那一步只认这个标记。
 * - 任务块的项目跟着任务走，所以 project_id 只给日常块用，任务块恒为空（CHECK 兜底）。
 * - time_block_changes、work_sessions 引用 time_blocks：迁移期间外键动作关着（db.ts 的 migrate），删旧表不会级联删除
 *   改期记录、也不会把会话的 block_id 置空，新表改名后照样被引用；迁移末尾的 foreign_key_check 兜底。
 */
function migrateToV8(db: DatabaseSync): void {
  // 标记要在重建之前查：重建之后 busy 已经改名，分不出哪些是原来的忙碌块
  if (db.prepare("SELECT 1 FROM time_blocks WHERE kind = 'busy' LIMIT 1").get() !== undefined) {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(ROUTINE_ASSIGN_PENDING_KEY)
  }
  db.exec(`
    CREATE TABLE time_blocks_new (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('task','routine')),
      task_id TEXT REFERENCES tasks(id), title TEXT NOT NULL DEFAULT '',
      start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, tz TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL CHECK (source IN ('user','ai')), proposal_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      project_id TEXT REFERENCES projects(id),
      CHECK (end_at > start_at),
      CHECK ((kind = 'task' AND task_id IS NOT NULL AND project_id IS NULL) OR (kind = 'routine' AND task_id IS NULL)));
    INSERT INTO time_blocks_new (id, kind, task_id, title, start_at, end_at, tz, note, source, proposal_id, created_at, updated_at,
      project_id)
      SELECT id, CASE kind WHEN 'busy' THEN 'routine' ELSE kind END, task_id, title, start_at, end_at, tz, note, source, proposal_id,
        created_at, updated_at, NULL FROM time_blocks ORDER BY rowid;
    DROP TABLE time_blocks;
    ALTER TABLE time_blocks_new RENAME TO time_blocks;
    CREATE INDEX time_blocks_start ON time_blocks(start_at);
    CREATE INDEX time_blocks_task ON time_blocks(task_id);
    CREATE INDEX time_blocks_project ON time_blocks(project_id);
  `)
}

/**
 * 版本 9（V0.1.5）：项目笔记。只新建一张表，已有数据不动。
 * 项目只能归档不能删除（domain/projects.ts），所以 project_id 的外键不需要级联规则；
 * 归档项目的笔记只读由 domain/notes.ts 保证。笔记不进全文索引，也没有 proposal_id 之类的来源列（这一版只有用户自己写）。
 */
function migrateToV9(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX notes_project ON notes(project_id, updated_at);
  `)
}

/**
 * 版本 10（V0.1.6）：独立专注可以直接归到一个项目。只加一列，已有会话的 project_id 为空。
 * 挂了任务的会话跟着任务的项目走，自己不存项目，CHECK 在数据库里也兜一层。
 */
function migrateToV10(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE work_sessions ADD COLUMN project_id TEXT REFERENCES projects(id)
      CHECK (project_id IS NULL OR task_id IS NULL);
    CREATE INDEX work_sessions_project ON work_sessions(project_id);
  `)
}

/**
 * 版本 11（V0.1.9）：和内置 Agent 的对话。只新建两张表，已有数据不动。
 * - talks 一段一行：来回的话、每一版预览、写进去的结果和撤回要用的旧值都在 data_json 里（形状和版本号见 domain/talks/record.ts），
 *   外面几列只为按天列、找没定的。live = 1 是还有没确认的预览，merged_into 是并进了哪一段。
 * - talk_objects：哪个对象是哪一段的第几条动过的（来处）。created 区分「这一段新建的」和「只改过的」：手动排的块后来在对话里挪了，
 *   它在当天的那一行还要留着；date 是写进去的那一天，别的日子说的、落在这天的（补记）按它找。对象删掉之后行还在，没有外键。
 */
function migrateToV11(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE talks (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, started_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('say','note')),
      state TEXT NOT NULL CHECK (state IN ('talking','written','dropped','undone')),
      live INTEGER NOT NULL CHECK (live IN (0,1)), session_id TEXT, merged_into TEXT, data_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX talks_date ON talks(date, merged_into);
    CREATE INDEX talks_live ON talks(live) WHERE live = 1;
    CREATE TABLE talk_objects (
      object_id TEXT NOT NULL, talk_id TEXT NOT NULL REFERENCES talks(id) ON DELETE CASCADE, n INTEGER NOT NULL,
      created INTEGER NOT NULL CHECK (created IN (0,1)), date TEXT,
      PRIMARY KEY (object_id, talk_id, n));
    CREATE INDEX talk_objects_created ON talk_objects(created, object_id);
    CREATE INDEX talk_objects_talk ON talk_objects(talk_id);
    CREATE INDEX talk_objects_date ON talk_objects(date);
  `)
}

export const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
  migrateToV1, migrateToV2, migrateToV3, migrateToV4, migrateToV5, migrateToV6, migrateToV7, migrateToV8, migrateToV9, migrateToV10,
  migrateToV11,
]
