// 结构版本 10（V0.1.6）：会话加 project_id，只给独立专注用，已有数据不动。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../../../src/app/main/store/db.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'daybook-v10-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const PRJ = `prj_${'1'.repeat(32)}`
const TSK = `tsk_${'2'.repeat(32)}`
const WITH_TASK = `wss_${'3'.repeat(32)}`
const STANDALONE = `wss_${'4'.repeat(32)}`

describe('结构版本 10', () => {
  it('版本 9 的库升级：已有会话一字不变、project_id 为空；只有独立专注能存项目，项目必须存在', () => {
    const file = join(dir, 'daybook.db')
    const old = new DatabaseSync(file)
    old.exec('PRAGMA foreign_keys = OFF')
    for (const step of MIGRATIONS.slice(0, 9)) step(old)
    old.exec('PRAGMA user_version = 9')
    old.exec('PRAGMA foreign_keys = ON')
    old.prepare("INSERT INTO projects (id, name, intent, color, created_at, updated_at) VALUES (?, '工作', '', 0, 1, 1)").run(PRJ)
    old.prepare("INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, '写周报', 'todo', 1, 1)").run(TSK, PRJ)
    const insert = old.prepare(`INSERT INTO work_sessions (id, task_id, focus_title, status, started_at, ended_at, last_activity_at, tz, created_at, updated_at)
      VALUES (?, ?, ?, 'ended', 1000, 2000, 2000, 'Asia/Shanghai', 1000, 2000)`)
    insert.run(WITH_TASK, TSK, null)
    insert.run(STANDALONE, null, '阅读')
    const before = old.prepare('SELECT * FROM work_sessions ORDER BY id').all()
    old.close()

    const db = openDatabase(file)
    try {
      expect(SCHEMA_VERSION).toBe(10)
      expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(10)
      expect(db.prepare('SELECT * FROM work_sessions ORDER BY id').all()).toEqual(before.map(row => ({ ...row, project_id: null })))
      expect(db.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type = 'index' AND name = 'work_sessions_project'").get()).toEqual({ found: 1 })
      const setProject = db.prepare('UPDATE work_sessions SET project_id = ? WHERE id = ?')
      setProject.run(PRJ, STANDALONE)
      expect(() => setProject.run(PRJ, WITH_TASK)).toThrow(/CHECK constraint failed/)
      expect(() => setProject.run(`prj_${'9'.repeat(32)}`, STANDALONE)).toThrow(/FOREIGN KEY/)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })
})
