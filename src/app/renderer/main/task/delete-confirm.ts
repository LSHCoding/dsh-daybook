// 删除任务的确认框内容（任务详情和任务行菜单共用）：一起删除的、保留的、会标「来源已删除」的，脚注说明不能撤销、可以改为归档。

import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { TaskRemoveInfo } from '../../../../shared/types.ts'
import type { Translate } from '../../i18n.ts'
import type { ConfirmSpec } from '../controller.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

export function entriesTargetText(t: Translate, target: TaskRemoveInfo['entriesTo']): string {
  return target.kind === 'project' ? t('task.delete.toProject', { project: target.name }) : t('task.delete.toInbox')
}

export function taskDeleteContent(
  t: Translate,
  locale: Parameters<typeof formatDuration>[0],
  title: string,
  info: TaskRemoveInfo,
  canArchive = true,
): Pick<ConfirmSpec, 'quote' | 'impact' | 'footnote'> {
  const impact: NonNullable<ConfirmSpec['impact']> = [{
    kind: 'delete',
    value: t('confirm.task.delete', {
      blocks: t(pluralUiKey(locale, 'task.delete.blocks', info.blocks), { count: info.blocks }),
      focus: info.sessions === 0
        ? t('task.delete.noFocus')
        : t(pluralUiKey(locale, 'task.delete.focus', info.sessions), { count: info.sessions, duration: formatDuration(locale, info.focusMs) }),
    }),
  }]
  if (info.entries > 0) impact.push({ kind: 'keep', value: t(pluralUiKey(locale, 'confirm.task.keep', info.entries), { count: info.entries, target: entriesTargetText(t, info.entriesTo) }) })
  // 从这个任务发起的对话随任务所在的项目留在项目时间线上，没有项目时收件箱列出它们（审查 #39），和记录的去处一样
  // 只数 task_id 是这个任务的：快照里只是带到它的、别处发起的对话不会搬家，不在这里列
  if (info.ownConversations > 0) {
    impact.push({ kind: 'keep', value: t(pluralUiKey(locale, 'confirm.task.keepConversations', info.ownConversations), { count: info.ownConversations, target: entriesTargetText(t, info.entriesTo) }) })
  }
  const marked = [
    info.conversations > 0 ? t(pluralUiKey(locale, 'task.delete.conversations', info.conversations), { count: info.conversations }) : null,
    info.reviews > 0 ? t(pluralUiKey(locale, 'task.delete.reviews', info.reviews), { count: info.reviews }) : null,
    info.plans > 0 ? t(pluralUiKey(locale, 'task.delete.plans', info.plans), { count: info.plans }) : null,
  ].filter(item => item !== null)
  if (marked.length > 0) impact.push({ kind: 'mark', value: t('confirm.task.mark', { items: marked.join(t('common.listSeparator')) }) })
  return { quote: title, impact, footnote: t(canArchive ? 'confirm.footnote.deleteArchive' : 'confirm.footnote.delete') }
}
