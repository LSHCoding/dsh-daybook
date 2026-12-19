// 结构版本 8（V0.1.5）：time_blocks 重建，busy 改名 routine，加 project_id。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../../../src/app/main/store/db.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'daybook-v8-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const PRJ = `prj_${'1'.repeat(32)}`
const TSK = `tsk_${'2'.repeat(32)}`
const BUSY = `blk_${'3'.repeat(32)}`
const TASK_BLOCK = `blk_${'4'.repeat(32)}`
const SESSION = `ses_${'5'.repeat(32)}`

/** 按版本 1–7 的迁移建一个版本 7 的库，放一个忙碌块（busy 为 false 时不放）、一个任务块、一条改期记录和一个从任务块开始的会话。 */
function createV7Database(file: string, busy = true): void {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = OFF')
  for (const step of MIGRATIONS.slice(0, 7)) step(db)
  db.exec('PRAGMA user_version = 7')
  db.exec('PRAGMA foreign_keys = ON')
  db.prepare("INSERT INTO projects (id, name, intent, color, created_at, updated_at) VALUES (?, '工作', '', 0, 1, 1)").run(PRJ)
  db.prepare("INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, '写周报', 'todo', 1, 1)").run(TSK, PRJ)
  const block = db.prepare(`INSERT INTO time_blocks (id, kind, task_id, title, start_at, end_at, tz, note, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'Asia/Shanghai', '', 'user', 1, 1)`)
  if (busy) block.run(BUSY, 'busy', null, '午饭', 1000, 2000)
  block.run(TASK_BLOCK, 'task', TSK, '', 3000, 4000)
  db.prepare(`INSERT INTO time_block_changes (block_id, old_start, old_end, new_start, new_end, changed_at, source)
    VALUES (?, 2000, 3000, 3000, 4000, 5, 'user')`).run(TASK_BLOCK)
  db.prepare(`INSERT INTO work_sessions (id, task_id, block_id, status, started_at, ended_at, last_activity_at, tz, created_at, updated_at)
    VALUES (?, ?, ?, 'ended', 3000, 4000, 4000, 'Asia/Shanghai', 1, 1)`).run(SESSION, TSK, TASK_BLOCK)
  db.close()
}

function pendingFlag(db: DatabaseSync): unknown {
  return db.prepare("SELECT value FROM meta WHERE key = 'routine_assign_pending'").get()?.['value']
}

describe('结构版本 8', () => {
  it('迁移前有忙碌块才打「待挂」标记；没有忙碌块不打（之后没挂项目的日常块不会被改写）', () => {
    const withBusy = join(dir, 'busy.db')
    createV7Database(withBusy)
    const db = openDatabase(withBusy)
    try {
      expect(pendingFlag(db)).toBe('1')
    } finally {
      db.close()
    }
    const withoutBusy = join(dir, 'plain.db')
    createV7Database(withoutBusy, false)
    const plain = openDatabase(withoutBusy)
    try {
      expect(pendingFlag(plain)).toBeUndefined()
    } finally {
      plain.close()
    }
  })

  it('忙碌块迁成日常块、项目为空；任务块、改期记录和会话的引用都保留；索引在', () => {
    const file = join(dir, 'daybook.db')
    createV7Database(file)
    const db = openDatabase(file)
    try {
      // 这个文件只管版本 8 的迁移结果；库会继续迁到当前版本（版本 9 的测试在 schema-v9.spec.ts）
      expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(SCHEMA_VERSION)
      const rows = db.prepare('SELECT id, kind, task_id, project_id, title FROM time_blocks ORDER BY rowid').all()
      expect(rows).toEqual([
        { id: BUSY, kind: 'routine', task_id: null, project_id: null, title: '午饭' },
        { id: TASK_BLOCK, kind: 'task', task_id: TSK, project_id: null, title: '' },
      ])
      // 删旧表时外键动作关着：改期记录没被级联删除，会话的 block_id 没被置空
      expect(db.prepare('SELECT COUNT(*) AS n FROM time_block_changes').get()?.['n']).toBe(1)
      expect(db.prepare('SELECT block_id FROM work_sessions').get()?.['block_id']).toBe(TASK_BLOCK)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'time_blocks' AND sql IS NOT NULL ORDER BY name")
        .all().map(row => row['name'])
      expect(indexes).toEqual(['time_blocks_project', 'time_blocks_start', 'time_blocks_task'])
    } finally {
      db.close()
    }
  })

  it('约束：busy 不再合法；任务块不能带项目；日常块可以带项目，项目要存在', () => {
    const file = join(dir, 'daybook.db')
    createV7Database(file)
    const db = openDatabase(file)
    try {
      const insert = db.prepare(`INSERT INTO time_blocks (id, kind, task_id, project_id, title, start_at, end_at, tz, note, source, created_at,
        updated_at) VALUES (?, ?, ?, ?, '', 5000, 6000, 'Asia/Shanghai', '', 'user', 1, 1)`)
      expect(() => insert.run(`blk_${'a'.repeat(32)}`, 'busy', null, null)).toThrow(/CHECK constraint failed/)
      expect(() => insert.run(`blk_${'b'.repeat(32)}`, 'task', TSK, PRJ)).toThrow(/CHECK constraint failed/)
      expect(() => insert.run(`blk_${'c'.repeat(32)}`, 'routine', null, `prj_${'9'.repeat(32)}`)).toThrow(/FOREIGN KEY/)
      insert.run(`blk_${'d'.repeat(32)}`, 'routine', null, PRJ)
      expect(db.prepare('SELECT project_id FROM time_blocks WHERE id = ?').get(`blk_${'d'.repeat(32)}`)?.['project_id']).toBe(PRJ)
      // 删除块时改期记录仍随块删除（ON DELETE CASCADE 照抄）
      db.prepare('DELETE FROM time_blocks WHERE id = ?').run(TASK_BLOCK)
      expect(db.prepare('SELECT COUNT(*) AS n FROM time_block_changes').get()?.['n']).toBe(0)
      expect(db.prepare('SELECT block_id FROM work_sessions').get()?.['block_id']).toBeNull()
    } finally {
      db.close()
    }
  })
})
