// 周视图待办栏、快速新建里任务行尾的截止说明：「截止 今天」「截止 明天」「截止 12-12」。今天截止的 today 为真，用橙色。

import type { Locale } from '../../../../shared/i18n/index.ts'
import type { LocalDate } from '../../../../shared/types.ts'
import { relativeDay, shortDate } from '../../format.ts'
import { tUi } from '../../../../shared/i18n/ui.ts'

export function dueShort(locale: Locale, dueDate: LocalDate, today: LocalDate): { text: string; today: boolean } {
  const relative = relativeDay(locale, dueDate, today)
  return { text: tUi(locale, 'due.label', { date: relative ?? shortDate(dueDate) }), today: dueDate === today }
}
