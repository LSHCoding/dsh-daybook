// 全文索引的维护（design-spec 7.5、D26）。search_index 是 FTS5 trigram 表，search_map 记 (类型, 对象 ID) → FTS 行号。
// 领域服务在写源表的同一个事务里调用这里，按行号增删改（不用触发器；按 UNINDEXED 列维护要扫全表，审查 API G-17）。
// 索引里存规范化后的文本（NFKC + 转小写 + 控制字符换空格），查询词做同样的规范化。

import type { DatabaseSync } from 'node:sqlite'
import { exec, intOrNull, one } from './sql.ts'

export type IndexKind = 'entry' | 'task' | 'project'

// 控制字符（Unicode 类别 Cc：U+0000–U+001F、U+007F–U+009F）
const CONTROL_CHARS = /\p{Cc}/gu

/**
 * 搜索用的规范化：全角半角统一（NFKC），转小写，控制字符换成空格（一个换一个，长度不变，片段定位依赖这一点）。
 * 换掉控制字符是为了绕开 SQLite 的坑：U+0000 进了 FTS5 的 MATCH 会报「unterminated string」，进了 LIKE 则只比到它为止。
 * 查询词（粘贴来的文本里可能带着）和索引文本用同一个规范化，两边一致。
 */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(CONTROL_CHARS, ' ')
}

// 标题与说明、名称与意图之间用换行连起来，只为不让两段的字粘成一个词
const FIELD_SEPARATOR = String.fromCharCode(10)

export function joinFields(...fields: readonly string[]): string {
  return fields.join(FIELD_SEPARATOR)
}

/** 新建或更新一个对象的索引行。 */
export function upsertIndex(db: DatabaseSync, kind: IndexKind, refId: string, text: string): void {
  const normalized = normalizeText(text)
  const rowid = intOrNull(one(db, 'SELECT fts_rowid FROM search_map WHERE kind = ? AND ref_id = ?', kind, refId) ?? {}, 'fts_rowid')
  if (rowid !== null) {
    exec(db, 'UPDATE search_index SET text = ? WHERE rowid = ?', normalized, rowid)
    return
  }
  const inserted = exec(db, 'INSERT INTO search_index (text) VALUES (?)', normalized)
  exec(db, 'INSERT INTO search_map (kind, ref_id, fts_rowid) VALUES (?, ?, ?)', kind, refId, inserted.lastInsertRowid)
}

/** 删除一个对象的索引行（secure-delete 已开启，旧正文不留在索引段里）。 */
export function removeIndex(db: DatabaseSync, kind: IndexKind, refId: string): void {
  const rowid = intOrNull(one(db, 'SELECT fts_rowid FROM search_map WHERE kind = ? AND ref_id = ?', kind, refId) ?? {}, 'fts_rowid')
  if (rowid === null) return
  exec(db, 'DELETE FROM search_index WHERE rowid = ?', rowid)
  exec(db, 'DELETE FROM search_map WHERE kind = ? AND ref_id = ?', kind, refId)
}
