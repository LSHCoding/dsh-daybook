// 结构版本 11（V0.1.9）：存和内置 Agent 的对话。只加两张表，已有数据不动。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../../../src/app/main/store/db.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'daybook-v11-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const TALK = `tlk_${'1'.repeat(32)}`

describe('结构版本 11', () => {
  it('版本 10 的库升级：已有数据一字不变；两张新表的取值有 CHECK，删一段连带它的对象行', () => {
    const file = join(dir, 'daybook.db')
    const old = new DatabaseSync(file)
    old.exec('PRAGMA foreign_keys = OFF')
    for (const step of MIGRATIONS.slice(0, 10)) step(old)
    old.exec('PRAGMA user_version = 10')
    old.prepare("INSERT INTO projects (id, name, intent, color, created_at, updated_at) VALUES (?, '工作', '', 0, 1, 1)").run(`prj_${'1'.repeat(32)}`)
    old.prepare("INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES (?, '写周报', 'todo', 1, 1)").run(`tsk_${'2'.repeat(32)}`)
    const read = (db: DatabaseSync): unknown[] => ['projects', 'tasks'].map(table => db.prepare(`SELECT * FROM ${table}`).all())
    const before = read(old)
    old.close()

    const db = openDatabase(file)
    try {
      expect(SCHEMA_VERSION).toBe(11)
      expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(11)
      expect(read(db)).toEqual(before)
      const insert = db.prepare("INSERT INTO talks (id, date, started_at, kind, state, live, data_json, updated_at) VALUES (?, '2026-12-23', 1, ?, ?, ?, '{}', 1)")
      insert.run(TALK, 'say', 'talking', 1)
      expect(() => insert.run(`tlk_${'2'.repeat(32)}`, 'chat', 'talking', 1)).toThrow(/CHECK constraint failed/)
      expect(() => insert.run(`tlk_${'2'.repeat(32)}`, 'say', 'open', 1)).toThrow(/CHECK constraint failed/)
      const object = db.prepare('INSERT INTO talk_objects (object_id, talk_id, n, created) VALUES (?, ?, 1, 1)')
      object.run(`blk_${'3'.repeat(32)}`, TALK)
      expect(() => object.run(`blk_${'3'.repeat(32)}`, `tlk_${'9'.repeat(32)}`)).toThrow(/FOREIGN KEY/)
      db.prepare('DELETE FROM talks WHERE id = ?').run(TALK)
      expect(db.prepare('SELECT COUNT(*) AS n FROM talk_objects').get()).toEqual({ n: 0 })
      // 数每天说过几段、找没定的都走索引，不读 data_json
      const plan = (sql: string): string => JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all())
      expect(plan('SELECT date, COUNT(*) FROM talks WHERE merged_into IS NULL GROUP BY date')).toContain('COVERING INDEX talks_date')
      expect(plan('SELECT id FROM talks WHERE live = 1')).toContain('talks_live')
    } finally {
      db.close()
    }
  })
})
