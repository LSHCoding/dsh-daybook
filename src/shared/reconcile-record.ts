// 会话核对记录（session_corrections 里 kind = 'reconcile' 的 new_value）的编解码：
// 领域层写入时编码，界面显示修正记录时解码，两边共用同一个格式，不各自拼字符串。
// 格式沿用已落库的数据：选项名原样写；手动填写结束时间写成 `end-at:<毫秒>`。

import type { ReconcileOption } from './types.ts'

const OPTIONS: readonly ReconcileOption[] = ['end-at-last-activity', 'continue', 'end-at', 'discard-gap']
const END_AT_PREFIX = 'end-at:'

export interface ReconcileRecord {
  option: ReconcileOption
  /** 只有 end-at 带结束时间点；旧数据里没有时间点的 end-at 是 null。 */
  endAt: number | null
}

export function encodeReconcileRecord(option: ReconcileOption, endAt?: number): string {
  return option === 'end-at' && endAt !== undefined ? `${END_AT_PREFIX}${endAt}` : option
}

/** 认不出的值返回 null，由调用方原样显示（旧版本或手工改过的数据不丢信息）。 */
export function parseReconcileRecord(value: string): ReconcileRecord | null {
  if (value.startsWith(END_AT_PREFIX)) {
    const digits = value.slice(END_AT_PREFIX.length)
    return /^\d+$/.test(digits) ? { option: 'end-at', endAt: Number(digits) } : null
  }
  const option = OPTIONS.find(item => item === value)
  return option === undefined ? null : { option, endAt: null }
}
