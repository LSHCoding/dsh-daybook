import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { afterCommit, openDatabase, SCHEMA_VERSION, tx } from '../../../src/app/main/store/db.ts'
import { newId } from '../../../src/app/main/store/ids.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { idKind } from '../../../src/shared/ids.ts'
import { compareSemver } from '../../../src/shared/version.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'daybook-db-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function pragma(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get()
  return row === undefined ? undefined : Object.values(row)[0]
}

function digest(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function openError(file: string): DaybookError {
  try {
    openDatabase(file).close()
  } catch (error) {
    expect(error).toBeInstanceOf(DaybookError)
    return error as DaybookError
  }
  throw new Error('openDatabase should have failed')
}

const V1_TABLES = [
  'conversation_returned_ids', 'conversations', 'entries', 'meta', 'plan_versions', 'plans', 'projects', 'proposals', 'review_versions',
  'reviews', 'scope_memory', 'search_index', 'search_map', 'session_corrections', 'session_intervals', 'tasks', 'time_block_changes',
  'time_blocks', 'work_sessions',
]
const ALL_TABLES = [...V1_TABLES, 'focus_items', 'notes', 'project_folders', 'session_originals', 'talks', 'talk_objects'].sort()

/** 全部业务表的行（版本 1 就有的表），比较迁移前后用。 */
function dumpV1Tables(db: DatabaseSync): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {}
  for (const table of V1_TABLES) {
    out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => {
      delete row['focus_title']
      delete row['folder_id']
      delete row['due_time']
      // 版本 7 给会话加的建议 ID；tasks、time_blocks 从版本 1 起就有同名列，不能一起删
      if (table === 'work_sessions') delete row['proposal_id']
      // 版本 8 给时间块加的项目（迁移来的一律为空，schema-v8.spec.ts 单独查）；tasks、entries 等从版本 1 起就有同名列，不能一起删
      // 版本 10 给会话加的项目同理，schema-v10.spec.ts 单独查
      if (table === 'time_blocks' || table === 'work_sessions') delete row['project_id']
      return row
    })
  }
  return out
}

/** 建一个结构版本 1 的库（只跑版本 1 的迁移），写一套带会话和修正记录的数据。 */
function createV1Database(file: string): void {
  const raw = new DatabaseSync(file)
  const v1 = MIGRATIONS[0]
  if (v1 === undefined) throw new Error('missing migration 1')
  raw.exec('PRAGMA foreign_keys = ON')
  v1(raw)
  raw.exec('PRAGMA user_version = 1')
  raw.exec(`
    INSERT INTO meta (key, value) VALUES ('max_app_version', '0.1.0');
    INSERT INTO projects (id, name, intent, color, archived_at, created_at, updated_at)
      VALUES ('prj_${'1'.repeat(32)}', '论文实验', '', 2, NULL, 1000, 1000);
    INSERT INTO tasks (id, project_id, title, status, description, source, created_at, updated_at)
      VALUES ('tsk_${'1'.repeat(32)}', 'prj_${'1'.repeat(32)}', '整理结果', 'doing', '', 'user', 1000, 1000);
    INSERT INTO time_blocks (id, kind, task_id, start_at, end_at, tz, source, created_at, updated_at)
      VALUES ('blk_${'1'.repeat(32)}', 'task', 'tsk_${'1'.repeat(32)}', 1000, 28000, 'Asia/Shanghai', 'user', 1000, 28000);
    INSERT INTO time_block_changes (block_id, old_start, old_end, new_start, new_end, changed_at, source)
      VALUES ('blk_${'1'.repeat(32)}', 2000, 30000, 1000, 28000, 1000, 'user');
    INSERT INTO work_sessions (id, task_id, block_id, status, open_marker, reconcile_pending, started_at, ended_at, last_activity_at, tz,
      pause_count, created_at, updated_at)
      VALUES ('wss_${'1'.repeat(32)}', 'tsk_${'1'.repeat(32)}', 'blk_${'1'.repeat(32)}', 'ended', NULL, 0, 1000, 28000, 28000, 'Asia/Shanghai', 1, 1000, 28000);
    INSERT INTO session_intervals (session_id, start_at, end_at) VALUES ('wss_${'1'.repeat(32)}', 1000, 10000), ('wss_${'1'.repeat(32)}', 19000, 28000);
    INSERT INTO session_corrections (session_id, kind, old_value, new_value, corrected_at, note)
      VALUES ('wss_${'1'.repeat(32)}', 'end', '30000', '28000', 40000, '记错了');
  `)
  raw.close()
}

describe('openDatabase：新建与迁移', () => {
  it('新建库：父目录 0700、文件 0600，迁移到当前结构版本，建出全部表', () => {
    const file = join(dir, 'nested', 'data', 'daybook.db')
    const db = openDatabase(file)
    try {
      expect(MIGRATIONS).toHaveLength(SCHEMA_VERSION)
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_index_%'")
        .all().map(row => row['name'])
      expect([...tables].sort()).toEqual(ALL_TABLES)
      // FTS5 trigram 表开启了 secure-delete（审查 SEC-04）
      expect(db.prepare("SELECT v FROM search_index_config WHERE k = 'secure-delete'").get()?.['v']).toBe(1)
      expect(String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'search_index'").get()?.['sql'])).toContain('trigram')
      // 迁移建了查询需要的索引
      const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all().map(row => row['name'])
      expect(indexes).toEqual(expect.arrayContaining(['tasks_project', 'time_blocks_start', 'time_blocks_task', 'work_sessions_task',
        'entries_task', 'entries_project', 'entries_session', 'entries_recorded', 'proposals_status', 'proposals_origin']))
    } finally {
      db.close()
    }
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'nested', 'data')).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
  })

  it('连接参数：WAL、synchronous=FULL、外键、busy_timeout、secure_delete', () => {
    const db = openDatabase(join(dir, 'daybook.db'), { platform: 'linux' })
    try {
      expect(pragma(db, 'journal_mode')).toBe('wal')
      expect(pragma(db, 'synchronous')).toBe(2)
      expect(pragma(db, 'foreign_keys')).toBe(1)
      expect(pragma(db, 'busy_timeout')).toBe(5000)
      expect(pragma(db, 'secure_delete')).toBe(1)
      expect(pragma(db, 'fullfsync')).toBe(0)
    } finally {
      db.close()
    }
  })

  it('macOS 上另开 fullfsync 与 checkpoint_fullfsync', () => {
    const db = openDatabase(join(dir, 'daybook.db'), { platform: 'darwin' })
    try {
      expect(pragma(db, 'fullfsync')).toBe(1)
      expect(pragma(db, 'checkpoint_fullfsync')).toBe(1)
    } finally {
      db.close()
    }
  })

  it('重新打开已有的库：数据还在，不重复迁移', () => {
    const file = join(dir, 'daybook.db')
    const first = openDatabase(file)
    first.prepare("INSERT INTO meta (key, value) VALUES ('probe', 'kept')").run()
    first.close()
    const second = openDatabase(file)
    try {
      expect(second.prepare("SELECT value FROM meta WHERE key = 'probe'").get()?.['value']).toBe('kept')
      expect(pragma(second, 'user_version')).toBe(SCHEMA_VERSION)
    } finally {
      second.close()
    }
  })

  it('带数据的版本 1 库升到当前版本：已有表的行一字不变，新表是空的，再打开不重复迁移（红线 1）', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const raw = new DatabaseSync(file)
    const before = dumpV1Tables(raw)
    const schemaBefore = raw.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    raw.close()
    expect(before['work_sessions']).toHaveLength(1)
    expect(before['session_intervals']).toHaveLength(2)

    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(dumpV1Tables(db)).toEqual(before)
      expect(db.prepare('SELECT COUNT(*) AS n FROM session_originals').get()?.['n']).toBe(0)
      // 新表、新索引和变化的表定义单独检查。
      const after = db.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
      // 版本 8 重建了 time_blocks（kind 改名、加 project_id），加了 time_blocks_project 索引
      const changed = new Set(['projects', 'tasks', 'work_sessions', 'proposals', 'time_blocks'])
      // 版本 9 加了 notes 表和 notes_project 索引，版本 10 加了 work_sessions_project 索引，版本 11 加了对话的两张表
      const added = new Set(['focus_items', 'project_folders', 'projects_folder', 'session_originals', 'work_sessions_started', 'time_blocks_project',
        'notes', 'notes_project', 'work_sessions_project', 'talks', 'talks_date', 'talks_live', 'talk_objects', 'talk_objects_talk', 'talk_objects_date',
        'talk_objects_created'])
      expect(after.filter(row => !added.has(String(row['name'])) && !changed.has(String(row['name']))))
        .toEqual(schemaBefore.filter(row => !changed.has(String(row['name']))))
      expect(after.map(row => row['name'])).toContain('session_originals')
      // 外键：删除会话时原始行一起删
      db.prepare("INSERT INTO session_originals (session_id, started_at, ended_at, intervals_json) VALUES (?, 1, 2, '[]')").run(`wss_${'1'.repeat(32)}`)
      db.prepare('DELETE FROM work_sessions WHERE id = ?').run(`wss_${'1'.repeat(32)}`)
      expect(db.prepare('SELECT COUNT(*) AS n FROM session_originals').get()?.['n']).toBe(0)
    } finally {
      db.close()
    }
    const again = openDatabase(file)
    try {
      expect(pragma(again, 'user_version')).toBe(SCHEMA_VERSION)
    } finally {
      again.close()
    }
  })

  it('结构版本 4 的项目和任务升级后保留原数据，项目可加入文件夹', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const previous = new DatabaseSync(file)
    previous.exec('PRAGMA foreign_keys = OFF')
    for (const step of MIGRATIONS.slice(1, 4)) step(previous)
    previous.exec('PRAGMA user_version = 4')
    const before = dumpV1Tables(previous)
    previous.close()

    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(dumpV1Tables(db)).toEqual(before)
      expect(db.prepare('SELECT folder_id, color FROM projects').get()).toEqual({ folder_id: null, color: 2 })
      const folderId = `pfd_${'1'.repeat(32)}`
      db.prepare('INSERT INTO project_folders (id, name) VALUES (?, ?)').run(folderId, '科研')
      db.prepare('UPDATE projects SET folder_id = ?').run(folderId)
      expect(db.prepare('SELECT folder_id FROM projects').get()?.['folder_id']).toBe(folderId)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('结构版本 5 的任务升级后保留原数据，截止时间为空，且必须配截止日期', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const previous = new DatabaseSync(file)
    previous.exec('PRAGMA foreign_keys = OFF')
    for (const step of MIGRATIONS.slice(1, 5)) step(previous)
    previous.exec('PRAGMA user_version = 5')
    previous.prepare(`INSERT INTO tasks (id, project_id, title, status, description, due_date, created_at, updated_at)
      VALUES (?, NULL, '带截止日期的任务', 'todo', '', '2026-11-20', 1000, 1000)`).run(`tsk_${'2'.repeat(32)}`)
    const before = previous.prepare('SELECT * FROM tasks ORDER BY rowid').all()
    previous.close()

    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      const after = db.prepare('SELECT * FROM tasks ORDER BY rowid').all()
      expect(after).toHaveLength(before.length)
      expect(after.map(({ due_time: dueTime, ...row }) => ({ ...row, dueTimeIsNull: dueTime === null })))
        .toEqual(before.map(row => ({ ...row, dueTimeIsNull: true })))
      db.prepare("UPDATE tasks SET due_time = '14:30' WHERE id = ?").run(`tsk_${'2'.repeat(32)}`)
      expect(db.prepare('SELECT due_time FROM tasks WHERE id = ?').get(`tsk_${'2'.repeat(32)}`)?.['due_time']).toBe('14:30')
      // 格式不对、或者没有截止日期却有截止时间，都被 CHECK 挡住
      expect(() => {
        db.exec("UPDATE tasks SET due_time = '9:5' WHERE due_date IS NOT NULL")
      }).toThrow(/CHECK constraint failed/)
      expect(() => {
        db.exec('UPDATE tasks SET due_date = NULL WHERE due_time IS NOT NULL')
      }).toThrow(/CHECK constraint failed/)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('结构版本 6 的建议（各种状态、带依赖）升到 7：行和顺序不变、三个索引在、外键仍指回自己，可以存四种新建议，会话多一列建议 ID', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const previous = new DatabaseSync(file)
    previous.exec('PRAGMA foreign_keys = OFF')
    for (const step of MIGRATIONS.slice(1, 6)) step(previous)
    previous.exec('PRAGMA user_version = 6')
    previous.exec('PRAGMA foreign_keys = ON')
    const conversation = `cnv_${'1'.repeat(32)}`
    previous.prepare(`INSERT INTO conversations (id, status, mode, sharing, include_new, opening_question, dsh_session_id, host_profile,
      started_at, created_at, updated_at) VALUES (?, 'active', 'unscoped', 1, 0, '', 'session-1', 'web', 1000, 1000, 1000)`).run(conversation)
    const proposal = (n: number): string => `prp_${String(n).repeat(32)}`
    const insert = previous.prepare(`INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason,
      source_check_json, depends_on, status, result_json, idempotency_key, args_hash, created_at, decided_at)
      VALUES (?, ?, 'conversation', ?, '{}', '[]', ?, '{}', ?, ?, ?, ?, ?, ?, ?)`)
    insert.run(proposal(3), 'create_task', conversation, '理由三', null, 'pending', null, 'session-1:c:0', 'h3', 3000, null)
    insert.run(proposal(1), 'create_time_block', conversation, '', proposal(3), 'pending', null, 'session-1:c:1', 'h1', 3000, null)
    insert.run(proposal(2), 'save_entry', conversation, '', null, 'created', `[{"type":"entry","id":"ent_${'2'.repeat(32)}"}]`, null, null, 2000, 2500)
    insert.run(proposal(4), 'create_task', conversation, '', null, 'rejected', null, 'session-1:c:2', 'h4', 4000, 4500)
    const before = previous.prepare('SELECT * FROM proposals ORDER BY rowid').all()
    previous.close()

    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(db.prepare('SELECT * FROM proposals ORDER BY rowid').all()).toEqual(before)
      const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'proposals' AND sql IS NOT NULL ORDER BY name")
        .all().map(row => row['name'])
      expect(indexes).toEqual(['proposals_depends', 'proposals_origin', 'proposals_status'])
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare('SELECT proposal_id FROM work_sessions').get()?.['proposal_id']).toBeNull()
      const add = db.prepare(`INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, depends_on, status, created_at)
        VALUES (?, ?, 'conversation', ?, '{}', '[]', ?, 'pending', 5000)`)
      for (const [n, kind] of (['add_focus_session', 'update_task', 'set_task_status', 'update_time_block'] as const).entries()) {
        add.run(`prp_${String.fromCharCode(97 + n).repeat(32)}`, kind, conversation, null)
      }
      expect(() => add.run(`prp_${'f'.repeat(32)}`, 'delete_task', conversation, null)).toThrow(/CHECK constraint failed/)
      // depends_on 仍是指向 proposals 自己的外键
      expect(() => add.run(`prp_${'e'.repeat(32)}`, 'create_time_block', conversation, `prp_${'9'.repeat(32)}`)).toThrow(/FOREIGN KEY/)
      // 幂等键仍唯一
      expect(() => {
        db.prepare("UPDATE proposals SET idempotency_key = 'session-1:c:0' WHERE id = ?").run(proposal(4))
      }).toThrow(/UNIQUE/)
      db.prepare('UPDATE work_sessions SET proposal_id = ?').run(proposal(3))
      expect(db.prepare('SELECT proposal_id FROM work_sessions').get()?.['proposal_id']).toBe(proposal(3))
    } finally {
      db.close()
    }
  })

  it('版本 3 库升级后保留已关联的旧会话，并支持给独立会话命名', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const raw = new DatabaseSync(file)
    raw.exec('PRAGMA foreign_keys = OFF')
    MIGRATIONS[1]!(raw)
    MIGRATIONS[2]!(raw)
    raw.exec('PRAGMA user_version = 3')
    const before = dumpV1Tables(raw)
    raw.close()

    const db = openDatabase(file)
    try {
      expect(dumpV1Tables(db)).toEqual(before)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare('SELECT focus_title FROM work_sessions').get()?.['focus_title']).toBeNull()
      expect(db.prepare('SELECT COUNT(*) AS n FROM focus_items').get()?.['n']).toBe(0)
      expect(() => {
        db.exec("UPDATE work_sessions SET focus_title = '阅读'")
      }).toThrow(/CHECK constraint failed/)
      db.prepare(`INSERT INTO work_sessions (id, focus_title, status, open_marker, started_at, last_activity_at, tz, created_at, updated_at)
        VALUES (?, '阅读', 'running', 1, 40000, 40000, 'Asia/Shanghai', 40000, 40000)`).run(`wss_${'2'.repeat(32)}`)
      expect(db.prepare('SELECT task_id, block_id, focus_title FROM work_sessions WHERE open_marker = 1').get())
        .toEqual({ task_id: null, block_id: null, focus_title: '阅读' })
    } finally {
      db.close()
    }
  })

  it('版本 2 库升级后保留会话和引用，并允许独立专注', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const sessionId = `wss_${'1'.repeat(32)}`
    const blockId = `blk_${'1'.repeat(32)}`
    const raw = new DatabaseSync(file)
    MIGRATIONS[1]!(raw)
    raw.exec('PRAGMA user_version = 2')
    raw.prepare(`INSERT INTO session_originals (session_id, started_at, ended_at, intervals_json)
      VALUES (?, 1000, 30000, '[{"startAt":1000,"endAt":10000},{"startAt":19000,"endAt":30000}]')`).run(sessionId)
    raw.prepare(`INSERT INTO entries (id, body, recorded_at, tz, project_id, task_id, session_id, source_kind, created_at, updated_at)
      VALUES (?, '核对结果', 2000, 'Asia/Shanghai', ?, ?, ?, 'user', 2000, 2000)`)
      .run(`ent_${'1'.repeat(32)}`, `prj_${'1'.repeat(32)}`, `tsk_${'1'.repeat(32)}`, sessionId)
    const before = dumpV1Tables(raw)
    const originals = raw.prepare('SELECT * FROM session_originals').all()
    raw.close()

    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
      expect(dumpV1Tables(db)).toEqual(before)
      expect(db.prepare('SELECT * FROM session_originals').all()).toEqual(originals)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

      const insert = db.prepare(`INSERT INTO work_sessions (id, block_id, status, open_marker, started_at, last_activity_at, tz, created_at, updated_at)
        VALUES (?, ?, 'running', 1, 40000, 40000, 'Asia/Shanghai', 40000, 40000)`)
      const standaloneId = `wss_${'2'.repeat(32)}`
      expect(() => insert.run(standaloneId, blockId)).toThrow(/CHECK constraint failed/)
      insert.run(standaloneId, null)
      expect(db.prepare('SELECT task_id, block_id FROM work_sessions WHERE id = ?').get(standaloneId))
        .toEqual({ task_id: null, block_id: null })
      expect(() => insert.run(`wss_${'3'.repeat(32)}`, null)).toThrow(/UNIQUE constraint failed/)
    } finally {
      db.close()
    }
  })

  it('迁移重建时间块表时保留改期历史和会话关联', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const raw = new DatabaseSync(file)
    const before = dumpV1Tables(raw)
    raw.close()
    expect(before['time_block_changes']).toHaveLength(1)
    expect(before['work_sessions']?.[0]).toMatchObject({ block_id: `blk_${'1'.repeat(32)}` })

    const v2 = MIGRATIONS[1]!
    const mock = vi.spyOn(MIGRATIONS, 1).mockImplementationOnce((db) => {
      const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'time_blocks'").get()?.['sql']
      if (typeof schema !== 'string') throw new Error('missing time_blocks schema')
      const replacement = schema.replace('CREATE TABLE time_blocks', 'CREATE TABLE time_blocks_new')
      db.exec(`
        ${replacement};
        INSERT INTO time_blocks_new SELECT * FROM time_blocks;
        DROP TABLE time_blocks;
        ALTER TABLE time_blocks_new RENAME TO time_blocks;
        CREATE INDEX time_blocks_start ON time_blocks(start_at);
        CREATE INDEX time_blocks_task ON time_blocks(task_id);
      `)
      v2(db)
    })

    try {
      const db = openDatabase(file)
      try {
        expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
        expect(pragma(db, 'foreign_keys')).toBe(1)
        expect(dumpV1Tables(db)).toEqual(before)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      mock.mockRestore()
    }
  })

  it('迁移遗漏被引用的时间块时拒绝提交，恢复原有数据和结构版本', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const raw = new DatabaseSync(file)
    const before = dumpV1Tables(raw)
    raw.close()

    const v2 = MIGRATIONS[1]!
    const mock = vi.spyOn(MIGRATIONS, 1).mockImplementationOnce((db) => {
      v2(db)
      db.exec('DELETE FROM time_blocks')
    })
    try {
      expect(openError(file)).toMatchObject({ code: 'daybook/db/unavailable', detail: 'foreign key violation in migration 2' })
    } finally {
      mock.mockRestore()
    }

    const db = new DatabaseSync(file)
    try {
      expect(pragma(db, 'user_version')).toBe(1)
      expect(dumpV1Tables(db)).toEqual(before)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'session_originals'").get()).toBeUndefined()
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('迁移失败时整体回滚：结构版本和数据都停在迁移之前', () => {
    const file = join(dir, 'daybook.db')
    createV1Database(file)
    const raw = new DatabaseSync(file)
    const before = dumpV1Tables(raw)
    // 已经有一张同名的表：版本 2 的 CREATE TABLE 报错
    raw.exec('CREATE TABLE session_originals (id INTEGER)')
    raw.exec('PRAGMA journal_mode = DELETE')
    raw.close()
    expect(openError(file).code).toBe('daybook/db/unavailable')
    const check = new DatabaseSync(file)
    try {
      expect(pragma(check, 'user_version')).toBe(1)
      expect(dumpV1Tables(check)).toEqual(before)
    } finally {
      check.close()
    }
  })

  it.skipIf(process.platform === 'win32')('已有文件的权限偏宽时收紧到只有自己可读写', () => {
    const file = join(dir, 'daybook.db')
    openDatabase(file).close()
    chmodSync(file, 0o644)
    openDatabase(file).close()
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('崩溃后留下的空文件按新库初始化', () => {
    const file = join(dir, 'daybook.db')
    writeFileSync(file, '')
    const db = openDatabase(file)
    try {
      expect(pragma(db, 'user_version')).toBe(SCHEMA_VERSION)
    } finally {
      db.close()
    }
  })

  it('meta.max_app_version 只增不减', () => {
    const file = join(dir, 'daybook.db')
    const read = (): unknown => {
      const db = new DatabaseSync(file)
      try {
        return db.prepare("SELECT value FROM meta WHERE key = 'max_app_version'").get()?.['value']
      } finally {
        db.close()
      }
    }
    openDatabase(file).close()
    expect(read()).toBeUndefined()
    openDatabase(file, { appVersion: '0.1.0' }).close()
    expect(read()).toBe('0.1.0')
    openDatabase(file, { appVersion: '0.0.9' }).close()
    expect(read()).toBe('0.1.0')
    openDatabase(file, { appVersion: '0.2.0-rc.1' }).close()
    expect(read()).toBe('0.2.0-rc.1')
    openDatabase(file, { appVersion: '0.2.0' }).close()
    expect(read()).toBe('0.2.0')
  })
})

describe('openDatabase：打不开时不覆盖原文件（红线 1、7.1）', () => {
  it('结构版本比代码新：daybook/db/too-new，detail 写出版本，文件不变', () => {
    const file = join(dir, 'daybook.db')
    openDatabase(file, { appVersion: '0.3.0' }).close()
    const raw = new DatabaseSync(file)
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    raw.exec('PRAGMA journal_mode = DELETE')
    raw.close()
    const before = digest(file)
    const error = openError(file)
    expect(error.code).toBe('daybook/db/too-new')
    expect(error.detail).toBe(`schema ${SCHEMA_VERSION + 1}, daybook 0.3.0`)
    expect(digest(file)).toBe(before)
  })

  it('新版数据库报告实际写过库的最高预发布版本', () => {
    const file = join(dir, 'daybook.db')
    openDatabase(file, { appVersion: '0.2.0-rc.9' }).close()
    const newer = openDatabase(file, { appVersion: '0.2.0-rc.10' })
    newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    newer.close()

    expect(openError(file).detail).toBe(`schema ${SCHEMA_VERSION + 1}, daybook 0.2.0-rc.10`)
  })

  it('损坏的文件：daybook/db/unavailable，原字节不变、不新建', () => {
    const file = join(dir, 'daybook.db')
    const garbage = Buffer.alloc(8192)
    for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 31 + 7) % 251
    writeFileSync(file, garbage)
    const error = openError(file)
    expect(error.code).toBe('daybook/db/unavailable')
    expect(error.detail).toMatch(/not a database/i)
    expect(readFileSync(file).equals(garbage)).toBe(true)
  })

  it('别的程序的 SQLite 库（user_version 为 0 却有表）：不往里面建表', () => {
    const file = join(dir, 'daybook.db')
    const raw = new DatabaseSync(file)
    raw.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)')
    raw.exec('PRAGMA journal_mode = DELETE')
    raw.close()
    const before = digest(file)
    const error = openError(file)
    expect(error.code).toBe('daybook/db/unavailable')
    expect(error.detail).toBe('unrecognized schema')
    expect(digest(file)).toBe(before)
  })

  it('路径是目录：daybook/db/unavailable，目录的权限不被改动', () => {
    const file = join(dir, 'daybook.db')
    mkdirSync(file, { mode: 0o755 })
    const mode = statSync(file).mode & 0o777
    expect(openError(file).code).toBe('daybook/db/unavailable')
    expect(statSync(file).mode & 0o777).toBe(mode)
  })
})

describe('tx', () => {
  let db: DatabaseSync

  beforeEach(() => {
    db = openDatabase(join(dir, 'daybook.db'))
  })

  afterEach(() => {
    db.close()
  })

  const metaCount = (): number => Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'k%'").get()?.['n'])
  const put = (key: string): void => {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, 'v')
  }

  it('成功提交，返回 fn 的结果', () => {
    expect(tx(db, () => {
      put('k1')
      return 42
    })).toBe(42)
    expect(metaCount()).toBe(1)
    expect(db.isTransaction).toBe(false)
  })

  it('异常时回滚，并把原错误原样抛给调用方', () => {
    const boom = new Error('boom')
    expect(() => tx(db, () => {
      put('k1')
      throw boom
    })).toThrow(boom)
    expect(metaCount()).toBe(0)
    expect(db.isTransaction).toBe(false)
  })

  it('约束失败的写入整体回滚', () => {
    expect(() => {
      tx(db, () => {
        put('k1')
        put('k1')
      })
    }).toThrow()
    expect(metaCount()).toBe(0)
  })

  it('嵌套用 SAVEPOINT：内层失败只回滚内层，外层照常提交', () => {
    tx(db, () => {
      put('k1')
      expect(() => tx(db, () => {
        put('k2')
        throw new Error('inner')
      })).toThrow('inner')
      tx(db, () => {
        put('k3')
      })
    })
    const keys = db.prepare("SELECT key FROM meta WHERE key LIKE 'k%' ORDER BY key").all().map(row => row['key'])
    expect(keys).toEqual(['k1', 'k3'])
  })

  it('磁盘满让 SQLite 回滚了整个事务：吞掉内层错误继续写的调用方不会把后半批单独写进库，最外层以原错误失败', () => {
    // 用 max_page_count 模拟磁盘满（SQLITE_FULL 会回滚整个事务，不只是保存点）
    const pages = Number(db.prepare('PRAGMA page_count').get()?.['page_count'])
    db.exec(`PRAGMA max_page_count = ${pages + 2}`)
    let inner: unknown = null
    const big = 'x'.repeat(200_000)
    expect(() => {
      tx(db, () => {
        put('k1')
        try {
          tx(db, () => {
            db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('k-big', big)
          })
        } catch (error) {
          // 像逐条确认建议那样接住这一条的失败，接着处理下一条
          inner = error
        }
        expect(db.isTransaction).toBe(false)
        // 下一条（嵌套的 tx）被拒绝，不再自己开事务、自己提交
        expect(() => {
          tx(db, () => {
            put('k2')
          })
        }).toThrow(/full/)
      })
    }).toThrow(/full/)
    expect(String(inner)).toMatch(/full/)
    expect(metaCount()).toBe(0)
    expect(db.isTransaction).toBe(false)
    // 状态复原：磁盘有了空间之后照常写
    db.exec('PRAGMA max_page_count = 1073741823')
    tx(db, () => {
      put('k3')
    })
    expect(metaCount()).toBe(1)
  })

  it('外层回滚时内层已释放的写入一起撤销', () => {
    expect(() => tx(db, () => {
      tx(db, () => {
        put('k1')
      })
      throw new Error('outer')
    })).toThrow('outer')
    expect(metaCount()).toBe(0)
  })

  it('afterCommit：最外层提交后才执行；回滚的部分作废；不在事务里时立即执行', () => {
    const calls: string[] = []
    tx(db, () => {
      afterCommit(db, () => calls.push('outer'))
      expect(() => tx(db, () => {
        afterCommit(db, () => calls.push('rolled-back'))
        throw new Error('inner')
      })).toThrow()
      tx(db, () => {
        afterCommit(db, () => calls.push('inner'))
      })
      expect(calls).toEqual([])
    })
    expect(calls).toEqual(['outer', 'inner'])
    expect(() => tx(db, () => {
      afterCommit(db, () => calls.push('never'))
      throw new Error('x')
    })).toThrow()
    afterCommit(db, () => calls.push('now'))
    expect(calls).toEqual(['outer', 'inner', 'now'])
  })

  it('提交后回调出错不影响已提交的数据和返回值', () => {
    const result = tx(db, () => {
      put('k1')
      afterCommit(db, () => {
        throw new Error('callback')
      })
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(metaCount()).toBe(1)
  })
})

describe('版本比较与 ID', () => {
  it('compareSemver', () => {
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0)
    expect(compareSemver('0.1.1', '0.1.0')).toBe(1)
    expect(compareSemver('0.10.0', '0.9.9')).toBe(1)
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1)
    expect(compareSemver('1.0.0-rc.1', '1.0.0-rc.2')).toBe(-1)
    // 预发布标记取第一个连字符之后的全部
    expect(compareSemver('1.0.0-alpha-2', '1.0.0-alpha-2')).toBe(0)
    expect(compareSemver('1.0.0-alpha-2', '1.0.0-alpha-1')).toBe(1)
  })

  it('newId：<前缀>_<32 位十六进制>，每次不同', () => {
    const a = newId('entry')
    const b = newId('entry')
    expect(a).toMatch(/^ent_[0-9a-f]{32}$/)
    expect(a).not.toBe(b)
    expect(idKind(newId('session'))).toBe('session')
    expect(idKind(newId('project'))).toBe('project')
  })
})
