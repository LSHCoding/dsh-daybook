// 周视图待办栏、快速新建、规划里任务行尾的截止说明。
// 照原型 dueShort：已过期写「已过期 N 天」，今天、明天，5 天内写星期，更远的写 MM-DD，不在今年的带上年份。
// 有截止时间时写在日期后面（「明天 14:30」）；已过期的只写天数，不带时间。「今天」「已过期」只按日期算。
// text 是带「截止」的整句（待办栏、读屏名用），when 是不带「截止」的短写（快速新建的行尾用）。今天截止的 today 为真，用橙色。

import type { Locale } from '../../../../shared/i18n/index.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import { pluralUiKey, tUi } from '../../../../shared/i18n/ui.ts'
import { diffDays, weekdayOf } from '../../../../shared/time.ts'
import { dueDateText } from '../../format.ts'

export interface DueShort { text: string; when: string; today: boolean; overdue: boolean }

export function dueShort(locale: Locale, dueDate: LocalDate, today: LocalDate, dueTime: string | null = null): DueShort {
  const days = diffDays(today, dueDate)
  let when: string
  if (days < 0) when = tUi(locale, pluralUiKey(locale, 'due.overdueDays', -days), { days: -days })
  else if (days === 0) when = tUi(locale, 'day.today')
  else if (days === 1) when = tUi(locale, 'day.tomorrow')
  else if (days <= 5) when = weekdayName(locale, weekdayOf(dueDate))
  else when = dueDateText(dueDate, today)
  if (dueTime !== null && days >= 0) when = `${when} ${dueTime}`
  return { text: days < 0 ? when : tUi(locale, 'due.label', { date: when }), when, today: days === 0, overdue: days < 0 }
}
