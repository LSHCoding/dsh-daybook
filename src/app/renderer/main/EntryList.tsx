// 记录列表（需求 R-03、R-04、T-04、T-05）：时间、正文、归属（项目 / 任务 / 会话）、来源类型。
// AI 来源的记录样式不同，并带上来源链接；来源被删除时显示「来源已删除」，不静默改写（红线 1）。
// 操作：编辑正文、改归属、删除（提示引用它的对话或复盘不会自动改写）。正文只以文本渲染（13）。
// 不显示「已编辑」：updated_at 在改归属时也会变（收件箱指定归属正是这个操作），拿它判断会把只换了归属、正文没动的
// 记录（包括 AI 来源的）都标成编辑过，反而模糊了用户原文与 AI 内容的区分；需求也没有要这个标记。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { sourceKindName, tCommon } from '../../../shared/i18n/common.ts'
import type { EntryView } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { dateTimeLabel } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { CAPTURE_SHORTCUTS, matchesShortcut } from '../shortcuts.ts'
import { ReassignDialog } from './dialogs/ReassignDialog.tsx'
import { useController, useMain, useToday } from './hooks.ts'

export interface EntryListProps {
  entries: readonly EntryView[]
  /** 是否显示归属（收件箱、搜索、项目时间线要显示；任务页里已知任务，只显示会话）。 */
  showTarget: boolean
  emptyText?: string
  reassignLabel?: string
}

export function EntryList({ entries, showTarget, emptyText, reassignLabel }: EntryListProps): ReactElement {
  const t = useT()
  if (entries.length === 0) return <p className="db-empty">{emptyText ?? t('task.entriesEmpty')}</p>
  return (
    <ul className="db-entry-list">
      {entries.map(view => <EntryItem key={view.entry.id} view={view} showTarget={showTarget} reassignLabel={reassignLabel ?? t('entry.reassign')} />)}
    </ul>
  )
}

function EntryItem({ view, showTarget, reassignLabel }: { view: EntryView; showTarget: boolean; reassignLabel: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const today = useToday()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(view.entry.body)
  const [error, setError] = useState<string | null>(null)
  const [reassigning, setReassigning] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const { entry } = view
  const ai = entry.sourceKind !== 'user'

  useEffect(() => {
    // 编辑框保存或取消后会被拆掉，焦点落到 body 上，键盘用户得从头找起：还给「编辑」按钮（N-08）。
    if (wasEditing.current && !editing) editButton.current?.focus()
    wasEditing.current = editing
  }, [editing])

  /**
   * 删除确认的说明（T-05）：先查有多少对话记录、复盘用到了这条记录（口径见 entries.ts 的 countReferences），写明它们不会被改写、引用会标为「来源已删除」。
   * 查不到数量时退回不带数量的说明，删除照样可以进行（数量只是提示，不是删除的前提）。
   */
  const deleteMessage = async (): Promise<string> => {
    try {
      const refs = await controller.api.call('entries.references', { id: entry.id })
      if (refs.conversations + refs.reviews === 0) return t('entry.delete.messageNoRefs')
      return t('entry.delete.messageRefs', { conversations: refs.conversations, reviews: refs.reviews })
    } catch {
      return t('entry.delete.message')
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (draft.trim() === '') {
      setError(t('composer.empty'))
      return
    }
    try {
      await controller.api.call('entries.update', { id: entry.id, body: draft })
      controller.bump(['entries'])
      setEditing(false)
      setError(null)
      controller.toast(t('entry.saved'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }

  const remove = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('entry.delete.title'),
      message: await deleteMessage(),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      const result = await controller.api.call('entries.remove', { id: entry.id })
      controller.bump(['entries'])
      const { conversations, reviews } = result.referencedBy
      controller.toast(conversations + reviews === 0 ? t('entry.deleted') : t('entry.deletedRefs', { conversations, reviews }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const targetParts: string[] = []
  if (showTarget) {
    if (view.projectName !== null) targetParts.push(view.projectName)
    if (view.taskTitle !== null) targetParts.push(view.taskTitle)
    if (view.projectName === null && view.taskTitle === null) targetParts.push(tCommon(locale, 'inbox'))
  }
  if (entry.sessionId !== null) targetParts.push(t('entry.session'))

  const sourceLink = (): ReactElement | null => {
    if (!ai) return null
    if (view.sourceDeleted || entry.sourceRef === null) {
      return <span className="db-entry-source db-entry-source-deleted">{tCommon(locale, 'sourceStatus.deleted')}</span>
    }
    const ref = entry.sourceRef
    return (
      <button
        type="button"
        className="db-link db-entry-source"
        onClick={() => {
          controller.navigate(entry.sourceKind === 'review_insight' ? { name: 'review', id: ref } : { name: 'conversation', id: ref })
        }}
      >
        {t(entry.sourceKind === 'review_insight' ? 'entry.fromReview' : 'entry.fromConversation')}
      </button>
    )
  }

  return (
    <li className={`db-entry${ai ? ' db-entry-ai' : ''}`} data-source={entry.sourceKind}>
      <div className="db-entry-meta">
        <time>{dateTimeLabel(entry.recordedAt, tz, today)}</time>
        {targetParts.length === 0 ? null : <span>{targetParts.join(' / ')}</span>}
        <span className={ai ? 'db-entry-kind db-entry-kind-ai' : 'db-entry-kind'}>{sourceKindName(locale, entry.sourceKind)}</span>
        {sourceLink()}
        {editing
          ? null
          : (
            <div className="db-entry-actions">
              <button
                ref={editButton}
                type="button"
                className="db-link"
                onClick={() => {
                  setDraft(entry.body)
                  setEditing(true)
                }}
              >
                {t('common.edit')}
              </button>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  setReassigning(true)
                }}
              >
                {reassignLabel}
              </button>
              <button
                type="button"
                className="db-link db-link-danger"
                onClick={() => {
                  run(remove())
                }}
              >
                {t('common.delete')}
              </button>
            </div>
          )}
      </div>
      {editing
        ? (
          <div className="db-entry-edit">
            <textarea
              className="db-textarea"
              rows={4}
              aria-label={t('common.edit')}
              value={draft}
              autoFocus
              onChange={(event) => {
                setDraft(event.target.value)
              }}
              onKeyDown={(event) => {
                if (isComposingKey(event.nativeEvent)) return
                if (matchesShortcut(event, CAPTURE_SHORTCUTS.save, platform)) {
                  event.preventDefault()
                  run(saveEdit())
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setEditing(false)
                  setDraft(entry.body)
                  setError(null)
                }
              }}
            />
            <div className="db-row">
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  setEditing(false)
                  setDraft(entry.body)
                  setError(null)
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="db-button db-button-primary"
                onClick={() => {
                  run(saveEdit())
                }}
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        )
        : <p className="db-entry-body">{entry.body}</p>}
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      {reassigning
        ? (
          <ReassignDialog
            entry={view}
            title={reassignLabel}
            onClose={() => {
              setReassigning(false)
            }}
          />
        )
        : null}
    </li>
  )
}
