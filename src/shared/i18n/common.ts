// 各端共用的文案：星期、时长、对象类型、来源类型、状态等。界面和菜单栏的专用文案放在各自的字典文件里。

import { defineStrings, makeT, type Locale } from './index.ts'
import { splitDuration } from '../time.ts'
import type { EntrySourceKind, MaterialType, SessionStatus, TaskStatus } from '../types.ts'

export const COMMON_STRINGS = defineStrings({
  'weekday.0': '周日',
  'weekday.1': '周一',
  'weekday.2': '周二',
  'weekday.3': '周三',
  'weekday.4': '周四',
  'weekday.5': '周五',
  'weekday.6': '周六',
  'duration.hm': '{hours} 小时 {minutes} 分',
  'duration.h': '{hours} 小时',
  'duration.m': '{minutes} 分',
  'duration.short.hm': '{hours}h {minutes}m',
  'duration.short.h': '{hours}h',
  'duration.short.m': '{minutes}m',
  'inbox': '收件箱',
  'noProject': '无项目',
  'session.standalone': '独立专注',
  'task.status.todo': '待办',
  'task.status.doing': '进行中',
  'task.status.done': '已完成',
  'session.status.running': '计时中',
  'session.status.paused': '暂停中',
  'session.status.ended': '已结束',
  'source.user': '手写',
  'source.ai_conversation': '用户确认的 AI 内容',
  'source.review_insight': '从复盘保留的认识',
  'material.project': '项目意图',
  'material.task': '任务',
  'material.block': '计划时间块',
  'material.session': '专注',
  'material.entry': '想法',
  'sourceStatus.modified': '已修改',
  'sourceStatus.deleted': '来源已删除',
}, {
  'weekday.0': 'Sun',
  'weekday.1': 'Mon',
  'weekday.2': 'Tue',
  'weekday.3': 'Wed',
  'weekday.4': 'Thu',
  'weekday.5': 'Fri',
  'weekday.6': 'Sat',
  'duration.hm': '{hours}h {minutes}m',
  'duration.h': '{hours}h',
  'duration.m': '{minutes}m',
  'duration.short.hm': '{hours}h {minutes}m',
  'duration.short.h': '{hours}h',
  'duration.short.m': '{minutes}m',
  'inbox': 'Inbox',
  'noProject': 'No project',
  'session.standalone': 'Standalone focus',
  'task.status.todo': 'To do',
  'task.status.doing': 'In progress',
  'task.status.done': 'Done',
  'session.status.running': 'Running',
  'session.status.paused': 'Paused',
  'session.status.ended': 'Ended',
  'source.user': 'Written',
  'source.ai_conversation': 'AI content you confirmed',
  'source.review_insight': 'Insight kept from a review',
  'material.project': 'Project intent',
  'material.task': 'Tasks',
  'material.block': 'Planned time blocks',
  'material.session': 'Focus sessions',
  'material.entry': 'Notes',
  'sourceStatus.modified': 'Modified',
  'sourceStatus.deleted': 'Source deleted',
})

export const tCommon = makeT(COMMON_STRINGS)

/** 时长的显示：1 小时 48 分 / 1h 48m；不足一分钟显示 0 分。 */
export function formatDuration(locale: Locale, ms: number): string {
  const { hours, minutes } = splitDuration(ms)
  if (hours === 0) return tCommon(locale, 'duration.m', { minutes })
  if (minutes === 0) return tCommon(locale, 'duration.h', { hours })
  return tCommon(locale, 'duration.hm', { hours, minutes })
}

/** 时长的短写：5h 19m、45m、2h，两种语言写法相同。给月热力图的格子用：格子最窄约 50px，「5 小时 19 分」放不下。 */
export function formatDurationShort(locale: Locale, ms: number): string {
  const { hours, minutes } = splitDuration(ms)
  if (hours === 0) return tCommon(locale, 'duration.short.m', { minutes })
  if (minutes === 0) return tCommon(locale, 'duration.short.h', { hours })
  return tCommon(locale, 'duration.short.hm', { hours, minutes })
}

export function weekdayName(locale: Locale, weekday: number): string {
  return tCommon(locale, `weekday.${((weekday % 7) + 7) % 7}` as `weekday.${0 | 1 | 2 | 3 | 4 | 5 | 6}`)
}

export function taskStatusName(locale: Locale, status: TaskStatus): string {
  return tCommon(locale, `task.status.${status}`)
}

export function sessionStatusName(locale: Locale, status: SessionStatus): string {
  return tCommon(locale, `session.status.${status}`)
}

export function sessionName(locale: Locale, taskTitle: string | null, focusTitle?: string | null): string {
  return taskTitle ?? focusTitle ?? tCommon(locale, 'session.standalone')
}

export function sourceKindName(locale: Locale, kind: EntrySourceKind): string {
  return tCommon(locale, `source.${kind}`)
}

export function materialTypeName(locale: Locale, type: MaterialType): string {
  return tCommon(locale, `material.${type}`)
}
