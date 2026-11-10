// 领域服务内部用的 SQL 小工具：预编译语句缓存，以及把 node:sqlite 返回的行按列名取成确定的类型。
// 行的类型是 Record<string, SQLOutputValue>，这里在运行时核对每一列的类型，列名写错或结构不符时立刻报 internal，
// 不让类型断言把错误藏到界面上。

import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { ensureTransactionAlive } from '../store/db.ts'

export type Row = Record<string, SQLOutputValue>
export type Param = SQLInputValue

const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>()

/** 取（并缓存）预编译语句。只用于代码里固定的 SQL；拼接出来的动态 SQL 用 prepareOnce。 */
export function stmt(db: DatabaseSync, sql: string): StatementSync {
  let cache = statementCache.get(db)
  if (cache === undefined) {
    cache = new Map()
    statementCache.set(db, cache)
  }
  let statement = cache.get(sql)
  if (statement === undefined) {
    statement = db.prepare(sql)
    cache.set(sql, statement)
  }
  return statement
}

export function one(db: DatabaseSync, sql: string, ...params: Param[]): Row | undefined {
  return stmt(db, sql).get(...params)
}

export function many(db: DatabaseSync, sql: string, ...params: Param[]): Row[] {
  return stmt(db, sql).all(...params)
}

/**
 * 逐行读取：大列（例如所有复盘版本的快照 JSON）不一次全部读进主进程内存。
 * 循环体里不要再用同一条 SQL：缓存的是同一个语句对象，迭代到一半被重用会打乱它。
 */
export function each(db: DatabaseSync, sql: string, ...params: Param[]): Iterable<Row> {
  return stmt(db, sql).iterate(...params)
}

export function exec(db: DatabaseSync, sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
  // 事务已经被 SQLite 整个回滚时不再写：否则这条语句会自动提交，一批写入只落下后半截（store/db.ts）
  ensureTransactionAlive(db)
  const result = stmt(db, sql).run(...params)
  return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }
}

/** 动态拼出的 SQL（搜索的条件组合等）：不进缓存，避免缓存无限增长。 */
export function manyOnce(db: DatabaseSync, sql: string, params: readonly Param[]): Row[] {
  return db.prepare(sql).all(...params)
}

function columnError(key: string): DaybookError {
  return new DaybookError('daybook/internal', `unexpected column ${key}`)
}

export function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value === 'string') return value
  throw columnError(key)
}

export function strOrNull(row: Row, key: string): string | null {
  const value = row[key]
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  throw columnError(key)
}

export function int(row: Row, key: string): number {
  const value = row[key]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw columnError(key)
}

export function intOrNull(row: Row, key: string): number | null {
  const value = row[key]
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  throw columnError(key)
}

/** 0 / 1 列。 */
export function flag(row: Row, key: string): boolean {
  return int(row, key) !== 0
}

/** 宽松地取文本：JSON 里抽出来的值可能不是字符串（数据来自别的版本或导入），取不到时给默认值。 */
export function looseStr(row: Row, key: string, fallback: string): string {
  const value = row[key]
  return typeof value === 'string' ? value : fallback
}

/** 把字符串收窄到一组允许的取值；数据库里出现别的值说明数据损坏，报 internal。 */
export function oneOf<T extends string>(value: string, allowed: readonly T[]): T {
  const found = allowed.find(item => item === value)
  if (found === undefined) throw new DaybookError('daybook/internal', 'unexpected enum value')
  return found
}

/** IN (?, ?, …) 的占位符。 */
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}
