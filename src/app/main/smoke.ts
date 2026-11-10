// 冒烟模式（--daybook-mode=smoke，testing-plan 第 4 节）用到的自检和统计。报告的组装和发送在 companion.ts：
// 认证完成、两个窗口的界面都就绪（界面自己经桥调用过方法，见 ipc.ts）之后发一次 smoke.report。

import { DatabaseSync } from 'node:sqlite'

/**
 * 主进程里 node:sqlite 的自检（审查 API G-18）：在内存库里建一张 FTS5 trigram 表，写一行中文，跑一次 MATCH。
 * 三平台的 Electron 自带的 SQLite 都要支持 trigram 分词，中文子串搜索（design-spec 7.5）才成立。
 */
export function sqliteSelfCheck(): boolean {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(':memory:')
    db.exec("CREATE VIRTUAL TABLE smoke_check USING fts5(body, tokenize = 'trigram')")
    db.prepare('INSERT INTO smoke_check (body) VALUES (?)').run('整理本周复盘材料 daybook')
    const row = db.prepare('SELECT count(*) AS n FROM smoke_check WHERE smoke_check MATCH ?').get('"复盘材"')
    return Number(row?.['n'] ?? 0) === 1
  } catch {
    return false
  } finally {
    try {
      db?.close()
    } catch {
      // 关不掉不影响自检结果。
    }
  }
}

/** 中位数（testing-plan 第 6 节：呼出耗时取 5 次的中位数）；没有数据时为 null。 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
  return value === undefined ? null : Math.round(value)
}
