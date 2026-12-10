// 记录列表（需求 R-03、R-04、T-04、T-05；V0.1.2 spec 5.5「记录」）：任务详情、项目时间线、对话记录页、收件箱共用的记录行。
// 每条两列（小图形 + 内容），竖线连接；元信息行照 EntryList 的真实数据：时刻 ·（归属）·（有会话时）会话 · 来源类型，AI 来源的再接来源小标，
// 正文在 AI 浅底里。来源被删除时显示「来源已删除」，不静默改写（红线 1）。
// 编辑、改归属、删除三个 24 图标浮在元信息行右端，悬停或聚焦才出现，不占位；readOnly 时不渲染（已归档、会话详情里的记录列表只读）。
// 不显示「已编辑」：updated_at 在改归属时也会变（收件箱指定归属正是这个操作），拿它判断会把只换了归属、正文没动的
// 记录（包括 AI 来源的）都标成编辑过，反而模糊了用户原文与 AI 内容的区分；需求也没有要这个标记。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { sourceKindName, tCommon } from '../../../shared/i18n/common.ts'
import type { EntryView } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { dateTimeLabel } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, matchesShortcut } from '../shortcuts.ts'
import { AiSource } from '../ui/AiSource.tsx'
import { Button } from '../ui/Button.tsx'
import { Glyph } from '../ui/Glyph.tsx'
import { ReassignDialog } from './dialogs/ReassignDialog.tsx'
import { useController, useMain, useToday } from './hooks.ts'

export interface EntryListProps {
  entries: readonly EntryView[]
  /** 是否显示归属（收件箱、搜索、项目时间线要显示；任务页里已知任务，只显示会话）。 */
  showTarget: boolean
  emptyText?: string
  reassignLabel?: string
  /** 只读：不画编辑、改归属、删除（已归档的任务、会话详情里的记录）。 */
  readOnly?: boolean
  /** 记录行的外形：默认是任务详情的记录行（.db-note）；项目时间线里用 timeline（.db-tl-item）。 */
  variant?: 'note' | 'timeline'
  /** 点来源链接跳走时「‹ 返回」里写的名字；任务详情开着时用任务名，不用这个。 */
  backLabel?: string
}

export function EntryList({ entries, showTarget, emptyText, reassignLabel, readOnly = false, variant = 'note', backLabel }: EntryListProps): ReactElement {
  const t = useT()
  if (entries.length === 0) return <p className="db-related-empty">{emptyText ?? t('task.entriesEmpty')}</p>
  return (
    <div className={variant === 'timeline' ? undefined : 'db-notes'}>
      {entries.map(view => (
        <EntryItem
          key={view.entry.id}
          view={view}
          showTarget={showTarget}
          reassignLabel={reassignLabel ?? t('entry.reassign')}
          readOnly={readOnly}
          variant={variant}
          backLabel={backLabel}
        />
      ))}
    </div>
  )
}

interface EntryItemProps {
  view: EntryView
  showTarget: boolean
  reassignLabel: string
  readOnly: boolean
  variant: 'note' | 'timeline'
  backLabel: string | undefined
}

function EntryItem({ view, showTarget, reassignLabel, readOnly, variant, backLabel }: EntryItemProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const sheetLabel = useMain(state => state.taskDialog?.label)
  const today = useToday()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(view.entry.body)
  const [error, setError] = useState<string | null>(null)
  const [reassigning, setReassigning] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const { entry } = view
  const ai = entry.sourceKind !== 'user'
  const timeline = variant === 'timeline'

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

  const cancelEdit = (): void => {
    setEditing(false)
    setDraft(entry.body)
    setError(null)
  }

  const remove = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('entry.delete.title'),
      message: await deleteMessage(),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('sheet.entry.deleteConfirm'), tone: 'danger' }],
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

  const metaParts: string[] = [dateTimeLabel(entry.recordedAt, tz, today)]
  if (showTarget) {
    const target: string[] = []
    if (view.projectName !== null) target.push(view.projectName)
    if (view.taskTitle !== null) target.push(view.taskTitle)
    if (view.projectName === null && view.taskTitle === null) target.push(tCommon(locale, 'inbox'))
    metaParts.push(target.join(' / '))
  }
  if (entry.sessionId !== null) metaParts.push(t('entry.session'))
  const kind = sourceKindName(locale, entry.sourceKind)

  const source = (): ReactElement | null => {
    if (!ai) return null
    if (view.sourceDeleted || entry.sourceRef === null) {
      return <AiSource label={tCommon(locale, 'sourceStatus.deleted')} deleted deletedLabel={tCommon(locale, 'sourceStatus.deleted')} />
    }
    const ref = entry.sourceRef
    return (
      <AiSource
        label={t(entry.sourceKind === 'review_insight' ? 'entry.fromReview' : 'entry.fromConversation')}
        onOpen={() => {
          controller.jump(entry.sourceKind === 'review_insight' ? { name: 'review', id: ref } : { name: 'conversation', id: ref }, sheetLabel ?? backLabel ?? '')
        }}
      />
    )
  }

  const tools = readOnly || editing
    ? null
    : (
      <span className={timeline ? 'db-tl-tools' : 'db-note-tools'}>
        <Button
          ref={editButton}
          iconOnly
          size="sm"
          icon="pencil"
          label={t('common.edit')}
          onClick={() => {
            setDraft(entry.body)
            setEditing(true)
          }}
        />
        <Button
          iconOnly
          size="sm"
          icon="folder"
          label={reassignLabel}
          onClick={() => {
            setReassigning(true)
          }}
        />
        <Button
          iconOnly
          size="sm"
          icon="trash"
          label={t('common.delete')}
          onClick={() => {
            run(remove())
          }}
        />
      </span>
    )

  const body = editing
    ? (
      <div className="db-desc-edit db-inbox-edit" role="group" aria-label={t('common.edit')}>
        <textarea
          className="db-textarea"
          rows={4}
          aria-label={t('common.edit')}
          aria-invalid={error === null ? undefined : true}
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
              cancelEdit()
            }
          }}
        />
        {error === null ? null : <span className="db-field-error" role="alert">{error}</span>}
        <div className="db-desc-edit-foot">
          <span className="db-field-hint">{t('sheet.saveHint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })}</span>
          <Button size="sm" label={t('common.cancel')} onClick={cancelEdit} />
          <Button
            size="sm"
            variant="primary"
            label={t('common.save')}
            onClick={() => {
              run(saveEdit())
            }}
          />
        </div>
      </div>
    )
    : <div className={timeline ? 'db-tl-body' : 'db-note-body'}>{entry.body}</div>

  // 遮罩是 absolute 定位：放在记录行里只盖住这一行，挂到 .db-app 上才盖住整个窗口（Nav.tsx 的对话框同一个做法）。
  const host = reassigning ? document.querySelector('.db-app') : null
  const dialog = host === null
    ? null
    : createPortal(
      <ReassignDialog
        entry={view}
        title={reassignLabel}
        onClose={() => {
          setReassigning(false)
        }}
      />,
      host,
    )

  const meta = (
    <>
      <span className="db-note-metatext">
        {`${metaParts.join(' · ')} · `}
        <span className={ai ? 'db-note-kind' : undefined}>{kind}</span>
      </span>
      {source()}
    </>
  )

  if (timeline) {
    return (
      <div className="db-tl-item" data-ai={ai ? '' : undefined} data-entry={entry.id} data-source={entry.sourceKind}>
        <span className="db-tl-mark"><Glyph kind="note" ai={ai} /></span>
        <div>
          <div className="db-tl-meta">{meta}</div>
          {body}
        </div>
        {tools}
        {dialog}
      </div>
    )
  }
  return (
    <div className="db-note" data-ai={ai ? '' : undefined} data-entry={entry.id} data-source={entry.sourceKind}>
      <span className="db-note-mark"><Glyph kind="note" ai={ai} /></span>
      <div>
        <div className="db-note-meta">
          {meta}
          {tools}
        </div>
        {body}
      </div>
      {dialog}
    </div>
  )
}
