// 记录列表（需求 R-03、R-04、T-04、T-05；V0.1.2 spec 5.5「记录」）：任务详情、项目时间线、对话记录页、收件箱共用的记录行。
// 每条两列（小图形 + 内容），竖线连接；元信息行照 EntryList 的真实数据：时刻 ·（归属）·（有会话时）会话 · 来源类型，AI 来源的再接来源小标，
// 正文在 AI 浅底里；项目时间线里元信息只写类别小标签、时刻和所属任务，来源小标在正文下面。来源被删除时显示「来源已删除」，不静默改写（红线 1）。
// 编辑、改归属、删除三个 24 图标浮在元信息行右端，悬停或聚焦才出现，不占位；readOnly 时不渲染（已归档、会话详情里的记录列表只读）。
// 不显示「已编辑」：updated_at 在改归属时也会变（收件箱指定归属正是这个操作），拿它判断会把只换了归属、正文没动的
// 记录（包括 AI 来源的）都标成编辑过，反而模糊了用户原文与 AI 内容的区分；需求也没有要这个标记。

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { EntryView } from '../../../shared/types.ts'
import { useSaidIds } from '../agent/client.ts'
import { EntryOrigin } from '../agent/Things.tsx'
import { run } from '../api.ts'
import { timelineTime } from '../format.ts'
import { useLocale, useT } from '../i18n.ts'
import { Button } from '../ui/Button.tsx'
import { Glyph } from '../ui/Glyph.tsx'
import { Icon } from '../ui/icons.tsx'
import { MarkdownView } from '../ui/MarkdownView.tsx'
import { ReassignDialog } from './dialogs/ReassignDialog.tsx'
import { deleteEntries } from './entry-actions.ts'
import { EntryEditor, EntryMeta, useEntryHighlight } from './entry-parts.tsx'
import { useController, useMain, useToday } from './hooks.ts'
import { InboxList } from './inbox/InboxList.tsx'

export interface EntryListProps {
  entries: readonly EntryView[]
  /** 是否显示归属（收件箱、搜索、项目时间线要显示；任务页里已知任务，只显示会话）。 */
  showTarget: boolean
  emptyText?: string
  reassignLabel?: string
  /** 只读：不画编辑、改归属、删除（已归档的任务、会话详情里的记录）。 */
  readOnly?: boolean
  /** 记录行的外形：默认是任务详情的记录行（.db-note）；项目时间线里用 timeline（.db-tl-item）。 */
  variant?: 'note' | 'timeline' | 'inbox'
  /** 点来源链接跳走时「‹ 返回」里写的名字；任务详情开着时用任务名，不用这个。 */
  backLabel?: string
  /**
   * 记录离开（删除、改到别处）而焦点还在这一行里或已经掉到 body 时，焦点交给这个落点（inbox spec E4）；返回 null 表示不处理。
   * 参数是离开的那一行：它这时还在文档里，落点要找它的下一条时可以从它出发（对话记录页）。
   */
  focusAfterLeave?: (row: HTMLElement | null) => HTMLElement | null
}

export function EntryList({ entries, showTarget, emptyText, reassignLabel, readOnly = false, variant = 'note', backLabel, focusAfterLeave }: EntryListProps): ReactElement {
  const t = useT()
  // 收件箱：可多选的列表，有自己的批量条、行菜单、拖动和键盘（V0.1.2 inbox 组）。
  if (variant === 'inbox') return <InboxList entries={entries} />
  if (entries.length === 0) return <p className="db-related-empty">{emptyText ?? t('task.entriesEmpty')}</p>
  const rows = entries.map(view => (
    <EntryItem
      key={view.entry.id}
      view={view}
      showTarget={showTarget}
      reassignLabel={reassignLabel ?? t('entry.reassign')}
      readOnly={readOnly}
      variant={variant}
      backLabel={backLabel}
      focusAfterLeave={focusAfterLeave}
    />
  ))
  // 时间线里不包一层：和别的行是兄弟元素，行与行之间的竖线才接得上（.db-tl-item:last-child 不画竖线）
  return variant === 'timeline' ? <>{rows}</> : <div className="db-notes">{rows}</div>
}

interface EntryItemProps {
  view: EntryView
  showTarget: boolean
  reassignLabel: string
  readOnly: boolean
  variant: 'note' | 'timeline'
  backLabel: string | undefined
  focusAfterLeave: ((row: HTMLElement | null) => HTMLElement | null) | undefined
}

function EntryItem({ view, showTarget, reassignLabel, readOnly, variant, backLabel, focusAfterLeave }: EntryItemProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [editing, setEditing] = useState(false)
  const [reassigning, setReassigning] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const { entry } = view
  const ai = entry.sourceKind !== 'user'
  const timeline = variant === 'timeline'
  const { ref: rowRef, highlighted } = useEntryHighlight(entry.id)
  // 在「今天」里商量、只记下的那条写来处（V0.1.9）；只对这种条目查一次是哪一段
  const said = useSaidIds()

  useEffect(() => {
    // 编辑框保存或取消后会被拆掉，焦点落到 body 上，键盘用户得从头找起：还给「编辑」按钮（N-08）。
    if (wasEditing.current && !editing) editButton.current?.focus()
    wasEditing.current = editing
  }, [editing])

  // 行被删除或改到别处而卸载时，焦点还在行里（确认框关闭后焦点回到垃圾桶按钮）或已经落到 body：交给调用方给的落点。
  // 项目时间线一条记录一个 EntryList，列表整个卸载，所以不能放在列表层按 id 前后比较；清理函数里 DOM 还没摘掉，能判断焦点在不在行里。
  const leave = useRef(focusAfterLeave)
  leave.current = focusAfterLeave
  useLayoutEffect(() => {
    const row = rowRef.current
    return () => {
      const active = document.activeElement
      if (active !== null && active !== document.body && !(row?.contains(active) ?? false)) return
      leave.current?.(row)?.focus()
    }
  }, [rowRef])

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
          data-entry-edit=""
          onClick={() => {
            setEditing(true)
          }}
        />
        <Button
          iconOnly
          size="sm"
          icon="moveIn"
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
            run(deleteEntries(controller, t, [view]))
          }}
        />
      </span>
    )

  const body = editing
    ? (
      <EntryEditor
        view={view}
        onClose={() => {
          setEditing(false)
        }}
      />
    )
    : <MarkdownView className={timeline ? 'db-tl-body' : 'db-note-body'} text={entry.body} />

  // 任务详情、专注详情叠在页面上时先关掉，翻到那天才看得见
  const openSaid = (): void => {
    controller.closeSessionRecord()
    const sheet = controller.state.taskDialog
    if (sheet !== null) controller.closeTaskDetails(sheet.id)
  }
  const origin = !editing && said.has(entry.id) ? <EntryOrigin id={entry.id} onOpen={openSaid} /> : null

  // 遮罩是 absolute 定位：放在记录行里只盖住这一行，挂到 .db-app 上才盖住整个窗口（Nav.tsx 的对话框同一个做法）。
  const host = reassigning ? document.querySelector('.db-app') : null
  const dialog = host === null
    ? null
    : createPortal(
      <ReassignDialog
        entries={[view]}
        title={reassignLabel}
        onClose={() => {
          setReassigning(false)
        }}
      />,
      host,
    )

  if (timeline) {
    return (
      <div ref={rowRef} className="db-tl-item" data-kind="entry" data-ai={ai ? '' : undefined} data-entry={entry.id} data-source={entry.sourceKind} data-highlight={highlighted ? '' : undefined}>
        <span className="db-tl-mark"><Icon name="note" /></span>
        <div>
          <div className="db-tl-meta">
            <span className="db-tl-tag">{t('project.tl.entry')}</span>
            {/* 已经在这个项目里，只写属于哪个任务 */}
            <span className="db-tl-when">
              {timelineTime(locale, entry.recordedAt, null, tz, today)}
              {view.taskTitle === null ? null : ` · ${view.taskTitle}`}
            </span>
          </div>
          {body}
          {ai ? <div className="db-tl-src"><EntryMeta view={view} showTarget={showTarget} backLabel={backLabel} part="source" /></div> : null}
          {origin}
        </div>
        {tools}
        {dialog}
      </div>
    )
  }
  return (
    <div ref={rowRef} className="db-note" data-ai={ai ? '' : undefined} data-entry={entry.id} data-source={entry.sourceKind} data-highlight={highlighted ? '' : undefined}>
      <span className="db-note-mark"><Glyph kind="note" ai={ai} /></span>
      <div>
        <div className="db-note-meta">
          <EntryMeta view={view} showTarget={showTarget} backLabel={backLabel} />
          {tools}
        </div>
        {body}
        {origin}
      </div>
      {dialog}
    </div>
  )
}
