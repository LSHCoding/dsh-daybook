// 记录的批量动作（V0.1.2 inbox 组）：改归属（拖到侧栏项目、指定归属对话框共用）、可撤销、删除确认。
// 领域层只有逐条的 entries.reassign / entries.remove，批量就是界面里逐条调，有一条失败就停下：已成功的照常生效（红线 1：不静默丢失）。

import type { EntryTarget, EntryView, Id } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { pluralUiKey } from '../../../shared/i18n/ui.ts'
import { describeError } from '../i18n.ts'
import type { Translate } from '../i18n.ts'
import type { ConfirmImpactRow, MainController } from './controller.ts'

/** 拖到侧栏项目上用的自定义类型：只认本窗口拖出来的记录。 */
export const ENTRY_DRAG_TYPE = 'application/x-daybook-entries'

/** 改归属之前的样子，撤销时照它还原。 */
export interface EntrySnapshot {
  id: Id
  restore: EntryTarget
}

/**
 * 记录现在的归属，写成撤销时 entries.reassign 能用的目标：挂在会话上的用会话（没有任务的会话，领域服务给的任务、项目都为空，
 * 记录回到收件箱并留着会话；任务的会话回到那个任务和会话），其余照原来的任务 / 项目 / 收件箱。
 */
export function snapshotOf(view: EntryView): EntrySnapshot {
  const { entry } = view
  const restore: EntryTarget = entry.sessionId !== null
    ? { kind: 'session', id: entry.sessionId }
    : entry.taskId !== null
      ? { kind: 'task', id: entry.taskId }
      : entry.projectId !== null
        ? { kind: 'project', id: entry.projectId }
        : { kind: 'inbox' }
  return { id: entry.id, restore }
}

export interface MoveResult {
  /** 已经改好的。 */
  done: EntrySnapshot[]
  /** 停下的那一次的失败；全部成功时为 null。 */
  error: unknown
}

/** 逐条改归属，有一条失败就停（已成功的不回滚）。无论结果如何，数据变了就通知各页重读。 */
export async function moveEntries(
  controller: MainController,
  snapshots: readonly EntrySnapshot[],
  target: EntryTarget,
): Promise<MoveResult> {
  const done: EntrySnapshot[] = []
  let error: unknown = null
  for (const snapshot of snapshots) {
    try {
      await controller.api.call('entries.reassign', { id: snapshot.id, target })
      done.push(snapshot)
    } catch (failure: unknown) {
      error = failure
      break
    }
  }
  if (done.length > 0) controller.bump(['entries'])
  return { done, error }
}

/** 撤销：逐条还原到改之前的归属。 */
export async function undoMove(controller: MainController, snapshots: readonly EntrySnapshot[]): Promise<void> {
  for (const snapshot of snapshots) {
    try {
      await controller.api.call('entries.reassign', { id: snapshot.id, target: snapshot.restore })
    } catch (failure: unknown) {
      controller.toastError(failure)
      break
    }
  }
  controller.bump(['entries'])
}

/** 带「撤销」的提示气泡（⌘Z 也能点）。 */
export function toastMoved(controller: MainController, t: Translate, text: string, snapshots: readonly EntrySnapshot[]): void {
  controller.toast(text, 'info', {
    label: t('inbox.undo'),
    undo: true,
    run: () => {
      run(undoMove(controller, snapshots))
    },
  })
}

/** 「{c} 段对话记录、{r} 份复盘」：只写不为 0 的那一类。 */
function whoText(t: Translate, conversations: number, reviews: number): string {
  const parts = [
    conversations === 0 ? '' : conversations === 1 ? t('inbox.del.who.c1') : t('inbox.del.who.c', { c: conversations }),
    reviews === 0 ? '' : reviews === 1 ? t('inbox.del.who.r1') : t('inbox.del.who.r', { r: reviews }),
  ]
  return parts.filter(Boolean).join(t('inbox.del.who.and'))
}

/** 单条记录的影响行：两类引用都有时沿用原来的一句话，只有一类时不写「0 段」；查到没有引用时写没有，查不到时不写。 */
function markText(t: Translate, locale: Locale, refs: { conversations: number; reviews: number }): string {
  const { conversations, reviews } = refs
  if (conversations === 0 && reviews === 0) return t('inbox.del.noRefs')
  if (reviews === 0) return t(pluralUiKey(locale, 'confirm.entry.markC', conversations), { conversations })
  if (conversations === 0) return t(pluralUiKey(locale, 'confirm.entry.markR', reviews), { reviews })
  return t('confirm.entry.mark', { who: whoText(t, conversations, reviews) })
}

type Refs = { conversations: number; reviews: number } | null

async function referencesOf(controller: MainController, id: Id): Promise<Refs> {
  try {
    return await controller.api.call('entries.references', { id })
  } catch {
    // 数量只是提示，不是删除的前提：查不到就不写这一行。
    return null
  }
}

/**
 * 删除记录（一条或多条）：先查引用数，再一次确认（问句标题、引文、影响表、脚注，默认焦点「取消」），确认后逐条删。
 * 有一条失败时停下，说明已删几条、剩几条、原因；剩下的留在原处。返回实际删掉的条数。
 */
export async function deleteEntries(controller: MainController, t: Translate, views: readonly EntryView[]): Promise<number> {
  const first = views[0]
  if (first === undefined) return 0
  const refs = await Promise.all(views.map(view => referencesOf(controller, view.entry.id)))
  const known = refs.filter((item): item is NonNullable<Refs> => item !== null)
  const total = {
    conversations: known.reduce((sum, item) => sum + item.conversations, 0),
    reviews: known.reduce((sum, item) => sum + item.reviews, 0),
  }
  const cited = known.filter(item => item.conversations + item.reviews > 0).length
  const single = views.length === 1
  let impact: ConfirmImpactRow[] = []
  if (single) {
    const only = refs[0]
    if (only !== null && only !== undefined) impact = [{ kind: 'mark', value: markText(t, controller.state.locale, only) }]
  } else if (known.length === views.length) {
    const value = total.conversations + total.reviews === 0
      ? t('inbox.del.noRefsN')
      : t(cited === 1 ? 'inbox.del.refsN1' : 'inbox.del.refsN', { k: cited, who: whoText(t, total.conversations, total.reviews) })
    impact = [{ kind: 'mark', value }]
  }
  const quote = single
    ? first.entry.body
    : [...views.slice(0, 3).map(view => view.entry.body.split('\n')[0] ?? ''), ...(views.length > 3 ? [t('inbox.del.more', { n: views.length - 3 })] : [])].join('\n')
  const choice = await controller.confirm({
    title: single ? t('entry.delete.title') : t('inbox.del.titleN', { n: views.length }),
    quote,
    quoteBlock: true,
    impact,
    footnote: t('confirm.footnote.delete'),
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      { id: 'delete', label: single ? t('sheet.entry.deleteConfirm') : t('inbox.del.okN', { n: views.length }), tone: 'danger' },
    ],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice !== 'delete') return 0

  let deleted = 0
  let deletedConversations = 0
  let deletedReviews = 0
  let failure: unknown = null
  for (const view of views) {
    try {
      const result = await controller.api.call('entries.remove', { id: view.entry.id })
      deleted += 1
      deletedConversations += result.referencedBy.conversations
      deletedReviews += result.referencedBy.reviews
    } catch (error: unknown) {
      failure = error
      break
    }
  }
  if (deleted > 0) controller.bump(['entries'])
  if (failure !== null) {
    const why = describeError(controller.state.locale, errorInfoOf(failure))
    const rest = views.length - deleted
    controller.toast(
      deleted === 0
        ? why
        : t(rest === 1 ? 'inbox.del.partial1' : 'inbox.del.partial', { d: deleted, r: rest, why }),
      'error',
    )
    return deleted
  }
  const marked = deletedConversations + deletedReviews > 0
  if (single) {
    controller.toast(
      !marked
        ? t('entry.deleted')
        : deletedReviews === 0
          ? t(pluralUiKey(controller.state.locale, 'entry.deletedRefsC', deletedConversations), { conversations: deletedConversations })
          : deletedConversations === 0
            ? t(pluralUiKey(controller.state.locale, 'entry.deletedRefsR', deletedReviews), { reviews: deletedReviews })
            : t('entry.deletedRefs', {
              conversations: t(pluralUiKey(controller.state.locale, 'entry.refPhrase.c', deletedConversations), { n: deletedConversations }),
              reviews: t(pluralUiKey(controller.state.locale, 'entry.refPhrase.r', deletedReviews), { n: deletedReviews }),
            }),
    )
  } else {
    controller.toast(marked
      ? t('inbox.del.doneNRefs', { n: deleted, who: whoText(t, deletedConversations, deletedReviews) })
      : t('inbox.del.doneN', { n: deleted }))
  }
  return deleted
}

/** 拖动中的东西是不是本窗口拖出来的记录（dragover 时读不到内容，只能看类型）。 */
export function hasEntryDrag(transfer: DataTransfer | null): boolean {
  return transfer !== null && Array.from(transfer.types).includes(ENTRY_DRAG_TYPE)
}

/** 松手：把拖来的记录归到这个项目（entries.reassign，目标 project），气泡「已归到「…」 · 撤销」。 */
export async function dropEntriesOnProject(
  controller: MainController,
  t: Translate,
  project: { id: Id; name: string },
  transfer: DataTransfer,
): Promise<void> {
  let snapshots: EntrySnapshot[]
  try {
    const parsed: unknown = JSON.parse(transfer.getData(ENTRY_DRAG_TYPE))
    snapshots = Array.isArray(parsed)
      ? parsed.filter((item): item is EntrySnapshot => typeof item === 'object' && item !== null && typeof (item as { id?: unknown }).id === 'string')
      : []
  } catch {
    return
  }
  if (snapshots.length === 0) return
  const result = await moveEntries(controller, snapshots, { kind: 'project', id: project.id })
  if (result.done.length > 0) {
    toastMoved(
      controller,
      t,
      result.done.length === 1 ? t('inbox.dropped', { project: project.name }) : t('inbox.droppedN', { n: result.done.length, project: project.name }),
      result.done,
    )
  }
  if (result.error !== null) controller.toastError(result.error)
}
