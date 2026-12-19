// 结构版本 9（V0.1.5）：新建 notes 表和 (project_id, updated_at) 索引，已有数据不动。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../../../src/app/main/store/db.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'daybook-v9-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const PRJ = `prj_${'1'.repeat(32)}`
const TSK = `tsk_${'2'.repeat(32)}`

/** 按版本 1–8 的迁移建一个版本 8 的库，放一个项目和一个任务。 */
function createV8Database(file: string): void {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = OFF')
  for (const step of MIGRATIONS.slice(0, 8)) step(db)
  db.exec('PRAGMA user_version = 8')
  db.exec('PRAGMA foreign_keys = ON')
  db.prepare("INSERT INTO projects (id, name, intent, color, created_at, updated_at) VALUES (?, '工作', '', 0, 1, 1)").run(PRJ)
  db.prepare("INSERT INTO tasks (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, '写周报', 'todo', 1, 1)").run(TSK, PRJ)
  db.close()
}

describe('结构版本 9', () => {
  it('版本 8 的库升级：建出空的 notes 表和索引，已有的项目和任务一字不变', () => {
    const file = join(dir, 'daybook.db')
    createV8Database(file)
    const db = openDatabase(file)
    try {
      expect(SCHEMA_VERSION).toBe(9)
      expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(9)
      expect(db.prepare('SELECT COUNT(*) AS n FROM notes').get()?.['n']).toBe(0)
      expect(db.prepare('SELECT id, name FROM projects').all()).toEqual([{ id: PRJ, name: '工作' }])
      expect(db.prepare('SELECT id, title FROM tasks').all()).toEqual([{ id: TSK, title: '写周报' }])
      const columns = db.prepare("SELECT name FROM pragma_table_info('notes') ORDER BY cid").all().map(row => row['name'])
      expect(columns).toEqual(['id', 'project_id', 'title', 'body', 'created_at', 'updated_at'])
      const index = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'notes' AND sql IS NOT NULL").all()
      expect(index.map(row => row['name'])).toEqual(['notes_project'])
      expect(String(index[0]?.['sql'])).toContain('project_id, updated_at')
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
  })

  it('约束：项目必须存在；正文默认为空串；标题和时间不能为空', () => {
    const file = join(dir, 'daybook.db')
    createV8Database(file)
    const db = openDatabase(file)
    try {
      const insert = db.prepare('INSERT INTO notes (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, 1, 1)')
      expect(() => insert.run(`nte_${'a'.repeat(32)}`, `prj_${'9'.repeat(32)}`, '笔记')).toThrow(/FOREIGN KEY/)
      insert.run(`nte_${'b'.repeat(32)}`, PRJ, '笔记')
      expect(db.prepare('SELECT body FROM notes').get()?.['body']).toBe('')
      expect(() => db.prepare('INSERT INTO notes (id, project_id, body, created_at, updated_at) VALUES (?, ?, ?, 1, 1)')
        .run(`nte_${'c'.repeat(32)}`, PRJ, '')).toThrow(/NOT NULL/)
    } finally {
      db.close()
    }
    const again = openDatabase(file)
    try {
      expect(again.prepare('SELECT COUNT(*) AS n FROM notes').get()?.['n']).toBe(1)
    } finally {
      again.close()
    }
  })
})
