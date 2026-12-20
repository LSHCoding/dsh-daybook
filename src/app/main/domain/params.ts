// 领域服务的参数校验（design-spec 8.1）：渲染进程、行动建议确认、主进程外壳都经同一套方法写入，参数校验就放在这里。
// 不合格抛 daybook/invalid-params，detail 是出错字段的路径（不带值，值可能是用户内容）。

import { DaybookError } from '../../../shared/errors.ts'
import { isIdOf, type IdKind } from '../../../shared/ids.ts'
import { SEARCH_QUERY_MAX_LENGTH, TITLE_MAX_LENGTH } from '../../../shared/limits.ts'
import { parseLocalDate } from '../../../shared/time.ts'
import { v, validate, type Check } from '../../../shared/validate.ts'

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
  title: TITLE_MAX_LENGTH,
  text: 20_000,
  body: 1_000_000,
  note: 20_000,
  query: SEARCH_QUERY_MAX_LENGTH,
  requestId: 200,
} as const

/**
 * 时间点（UTC 毫秒）的上限：9999-12-31T00:00:00Z。
 * shared/validate.ts 的 checks.epoch 只有下限：过大的整数会一路通过校验，到 localDateOf 里被 Intl 报 RangeError
 * （Invalid time value），调用方只能拿到 internal，看不出是哪个参数错了。留一天余量：时区偏移最多 ±14 小时，
 * 本地日期在任何时区都还落在 9999 年内，LocalDate 的四位年份表示得了。
 */
export const MAX_EPOCH = Date.UTC(9999, 11, 31)

/** 时间点：checks.epoch 的规则（非负整数）再加上限。领域服务里所有时间点参数都用它。 */
export const EPOCH = v.number({ integer: true, min: 0, max: MAX_EPOCH })

/** 记录的归属目标。ID 的前缀必须和 kind 一致。 */
export const TARGET_CHECK: Check = v.union('kind', {
  inbox: v.object({ kind: v.literal('inbox') }),
  project: v.object({ kind: v.literal('project'), id: idOf('project') }),
  task: v.object({ kind: v.literal('task'), id: idOf('task') }),
  session: v.object({ kind: v.literal('session'), id: idOf('session') }),
})

const NUL = String.fromCharCode(0)

/**
 * 去掉用户文本里的 U+0000 再写库。坑：node:sqlite 读 TEXT 列时按 C 字符串取值，遇到 U+0000 就截断
 * （库里存着完整字节，读回来的字符串只剩它前面的部分）。带着它保存的记录在界面上只显示前半段，
 * 用户再编辑保存，后半段就真的没了（红线 1）。U+0000 不可见、在文本里没有含义（多半是从 PDF、终端粘贴带进来的），
 * 去掉它是对原文最小的改动。所有写进 TEXT 列的用户文本（正文、标题、说明、备注）都先经过这里。
 */
export function dropNul(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, '') : text
}

/** 真实存在的日历日（2026-02-30 不算）。 */
export function isRealLocalDate(value: string): boolean {
  return parseLocalDate(value) !== null
}
