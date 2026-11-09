// 领域服务的参数校验（design-spec 8.1）：渲染进程、行动建议确认、主进程外壳都经同一套方法写入，参数校验就放在这里。
// 不合格抛 daybook/invalid-params，detail 是出错字段的路径（不带值，值可能是用户内容）。

import { DaybookError } from '../../../shared/errors.ts'
import { isIdOf, type IdKind } from '../../../shared/ids.ts'
import { parseLocalDate } from '../../../shared/time.ts'
import { checks, v, validate, type Check } from '../../../shared/validate.ts'

/** 校验参数；不合格抛 daybook/invalid-params。 */
export function ensure(check: Check, value: unknown): void {
  const bad = validate(check, value)
  if (bad !== null) throw new DaybookError('daybook/invalid-params', bad)
}

/** 没有参数的方法：接受 {} 或 undefined（主进程外壳可能不传）。 */
export function ensureEmpty(value: unknown): void {
  if (value === undefined) return
  ensure(v.object({}), value)
}

/** 某类对象的 ID：前缀也要对得上（prj_…、tsk_…）。 */
export function idOf(kind: IdKind): Check {
  return v.test(value => isIdOf(kind, value))
}

// 字段长度上限。界面输入不截断（R-02「极长文本：允许」），这里的上限只挡明显异常的请求。
export const LIMITS = {
  title: 200,
  text: 20_000,
  body: 1_000_000,
  note: 20_000,
  query: 1_000,
  requestId: 200,
} as const

export const EPOCH = checks.epoch

/** 记录的归属目标。ID 的前缀必须和 kind 一致。 */
export const TARGET_CHECK: Check = v.union('kind', {
  inbox: v.object({ kind: v.literal('inbox') }),
  project: v.object({ kind: v.literal('project'), id: idOf('project') }),
  task: v.object({ kind: v.literal('task'), id: idOf('task') }),
  session: v.object({ kind: v.literal('session'), id: idOf('session') }),
})

/** 真实存在的日历日（2026-02-30 不算）。 */
export function isRealLocalDate(value: string): boolean {
  return parseLocalDate(value) !== null
}
