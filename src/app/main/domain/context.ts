// 领域服务的运行环境（design-spec 8.1）。时钟和时区由外面注入：主进程用 Date.now() 和当前系统时区，
// 单测注入假时钟和固定时区（上海、纽约的夏令时切换日等）。领域服务只依赖这里的接口，不 import Electron。

import type { DatabaseSync } from 'node:sqlite'
import type { DataKind, ReconcileInfo } from '../../../shared/types.ts'
import { afterCommit, tx } from '../store/db.ts'

/** 日志字段只放方法名、数量、错误码这类状态信息，绝不放用户内容（第 14 节）。 */
export type LogFields = Readonly<Record<string, string | number | boolean | null>>

export interface DomainLog {
  info(message: string, fields?: LogFields): void
  warn(message: string, fields?: LogFields): void
  error(message: string, fields?: LogFields): void
}

export interface DomainContext {
  db: DatabaseSync
  /** 当前时间（UTC 毫秒）。 */
  now(): number
  /** 当前系统时区（IANA 名）：新对象记下它，日期与跨午夜规则按它计算（7.4）。 */
  tz(): string
  /** 写入提交后通知界面刷新（data.changed）。 */
  emit(kinds: DataKind[]): void
  log: DomainLog
  /**
   * 会话转为待核对（或在待核对期间又收到状态变化请求）时调用，主进程据此推 reconcile.needed 打开核对对话框（9.7）。
   * 在事务提交后调用；不提供时只靠界面轮询 sessions.pendingReconcile。
   */
  reconcileNeeded?: (info: ReconcileInfo) => void
}

/**
 * 写入的统一入口：在事务里执行 fn，最外层事务提交后发一次 data.changed。
 * fn 可以经 also() 追加这次写入影响的数据类别（例如保存记录时会话转为待核对，追加 sessions）。
 * 嵌套在别的事务里（行动建议确认）时，通知推迟到最外层提交；外层回滚则不通知。
 */
export function write<T>(ctx: DomainContext, kinds: readonly DataKind[], fn: (also: (kind: DataKind) => void) => T): T {
  const changed = new Set<DataKind>(kinds)
  return tx(ctx.db, () => {
    const result = fn((kind) => {
      changed.add(kind)
    })
    afterCommit(ctx.db, () => {
      safeEmit(ctx, [...changed])
    })
    return result
  })
}

/** 最外层事务提交后执行；用于提交后的通知（reconcileNeeded 等）。 */
export function onCommit(ctx: DomainContext, callback: () => void): void {
  afterCommit(ctx.db, () => {
    try {
      callback()
    } catch (error) {
      ctx.log.warn('domain: post-commit callback failed', { error: errorName(error) })
    }
  })
}

function safeEmit(ctx: DomainContext, kinds: DataKind[]): void {
  if (kinds.length === 0) return
  try {
    ctx.emit(kinds)
  } catch (error) {
    ctx.log.warn('domain: emit failed', { error: errorName(error) })
  }
}

/** 日志里只记错误的类名，不记 message（message 可能带着用户内容）。 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}
