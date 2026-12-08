// 任务详情的「计划」（需求 T-03、C-03；V0.1.1 设计 task-detail.md「计划时段」）：一个任务可以排多段计划，在列表里就地添加、修改、移除。
// 校验与保存用 block-editor.ts，和时间块表单是同一份：错误不能保存，重叠要用户选「仍然添加 / 仍然保存」，超过截止日期只提醒。
// 移除只删这段计划，不删任务、会话或记录（从这段开始的会话保留，block_id 由外键置空）。
// 任务或项目已归档时 blocks.check 会报 task-archived：不能添加和修改，已有的时段可以移除（C-03 的归档边界）。

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { isLocalDate, localDateOf, parseHhMm } from '../../../../shared/time.ts'
import type { CalendarBlock, Id, TaskDetail, TimeBlock, TimeBlockChange } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { dateTimeLabel, datedRange, dayLabel, relativeDay, timeRange } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { useBlockEditor } from '../block-editor.ts'
import { endWithinDay, hhmm, initialFromBlock, type BlockFormInitial } from '../block-form-model.ts'
import { issueText } from '../dialogs/BlockForm.tsx'
import { useController, useMain, useNow, useToday } from '../hooks.ts'
import { defaultSlot } from './default-slot.ts'

interface Editing {
  /** 每次打开编辑器换一个，编辑器重新挂载、从初值开始。 */
  seq: number
  blockId: Id | null
  initial: BlockFormInitial
}

export function PlanSection({ detail }: { detail: TaskDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = useNow(30_000)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [confirming, setConfirming] = useState<Id | null>(null)
  const seq = useRef(0)
  // 编辑器关掉后焦点回到哪里：改过的那一行，或「添加时段」按钮（键盘用户不用从页首重新找起）。
  const focusAfter = useRef<string | null>(null)
  const section = useRef<HTMLElement>(null)
  const { task } = detail.item
  const locked = task.archivedAt !== null || detail.item.projectArchived
  const blocks = [...detail.blocks].sort((a, b) => a.block.startAt - b.block.startAt || a.block.endAt - b.block.endAt)
  const totalMs = blocks.reduce((sum, item) => sum + (item.block.endAt - item.block.startAt), 0)
  const adding = editing !== null && editing.blockId === null

  useEffect(() => {
    if (editing !== null || confirming !== null || focusAfter.current === null) return
    const selector = focusAfter.current
    focusAfter.current = null
    section.current?.querySelector<HTMLElement>(selector)?.focus()
  }, [editing, confirming])

  const close = (focusSelector: string): void => {
    focusAfter.current = focusSelector
    setEditing(null)
    setConfirming(null)
  }

  const startAdd = (): void => {
    // 点击时才取当前时间（见 default-slot.ts）。
    const slot = defaultSlot(controller.now(), tz, blocks.map(item => item.block), task.estimateMinutes)
    setConfirming(null)
    setEditing({
      seq: ++seq.current,
      blockId: null,
      initial: { kind: 'task', taskId: task.id, title: '', date: slot.date, startMin: slot.startMin, endMin: slot.endMin, note: '' },
    })
  }

  const startEdit = (item: CalendarBlock): void => {
    if (locked) return
    setConfirming(null)
    setEditing({ seq: ++seq.current, blockId: item.block.id, initial: initialFromBlock(item, tz) })
  }

  const remove = async (item: CalendarBlock): Promise<void> => {
    try {
      await controller.api.call('blocks.remove', { id: item.block.id })
      close('[data-plan-add]')
      controller.bump(['blocks', 'tasks'])
      controller.toast(t('task.plan.removed', { range: datedRange(item.block.startAt, item.block.endAt, tz, today) }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const saved = (block: TimeBlock, added: boolean): void => {
    close(added ? '[data-plan-add]' : `[data-slot="${block.id}"]`)
    const range = datedRange(block.startAt, block.endAt, tz, today)
    controller.toast(t(added ? 'task.plan.added' : 'task.plan.updated', { range }))
  }

  const addButton = (
    <button
      type="button"
      className="db-button db-button-small"
      data-plan-add=""
      disabled={locked}
      title={locked ? t('task.plan.addDisabled') : undefined}
      onClick={startAdd}
    >
      <Icon name="plus" />
      {t('task.plan.add')}
    </button>
  )

  const editor = (value: Editing): ReactElement => (
    <SlotEditor
      key={value.seq}
      initial={value.initial}
      blockId={value.blockId}
      changes={value.blockId === null ? [] : detail.blockChanges.filter(change => change.blockId === value.blockId)}
      estimateMinutes={task.estimateMinutes}
      onSaved={(block) => {
        saved(block, value.blockId === null)
      }}
      onCancel={() => {
        close(value.blockId === null ? '[data-plan-add]' : `[data-slot="${value.blockId}"]`)
      }}
    />
  )

  const meta = blocks.length === 0
    ? t('task.plan.none')
    : [
      t('task.plan.meta', { count: blocks.length, duration: formatDuration(locale, totalMs) }),
      ...(task.estimateMinutes === null ? [] : [t('task.plan.metaEstimate', { duration: formatDuration(locale, task.estimateMinutes * 60_000) })]),
    ].join(' · ')

  return (
    <section className="db-tsec" aria-labelledby="db-plan-title" data-testid="planned" ref={section}>
      <div className="db-tsec-head">
        <h2 className="db-tsec-title" id="db-plan-title">{t('task.plan.title')}</h2>
        <span className="db-tsec-meta">{meta}</span>
        {blocks.length === 0 || adding ? null : addButton}
      </div>
      {blocks.length === 0 && !adding
        ? (
          <div className="db-tsec-empty">
            <span>{t('task.plan.empty')}</span>
            {addButton}
          </div>
        )
        : null}
      {blocks.length === 0
        ? null
        : (
          <ul className="db-slots db-clean-card">
            {blocks.map((item) => {
              if (editing !== null && editing.blockId === item.block.id) return <li key={item.block.id}>{editor(editing)}</li>
              if (confirming === item.block.id) {
                return (
                  <RemoveConfirm
                    key={item.block.id}
                    text={t('task.plan.removeConfirm', { range: datedRange(item.block.startAt, item.block.endAt, tz, today) })}
                    onCancel={() => {
                      close(`[data-slot="${item.block.id}"]`)
                    }}
                    onRemove={() => {
                      run(remove(item))
                    }}
                  />
                )
              }
              return (
                <SlotRow
                  key={item.block.id}
                  item={item}
                  changes={detail.blockChanges.filter(change => change.blockId === item.block.id).length}
                  now={now}
                  editable={!locked}
                  onEdit={() => {
                    startEdit(item)
                  }}
                  onRemove={() => {
                    setEditing(null)
                    setConfirming(item.block.id)
                  }}
                />
              )
            })}
          </ul>
        )}
      {adding ? editor(editing) : null}
    </section>
  )
}

/** Esc（不在输入法组字中）时取消，不让它冒泡出去关掉外层的对话框或隐藏窗口。 */
function cancelOnEscape(onCancel: () => void): (event: KeyboardEvent<HTMLElement>) => void {
  return (event) => {
    if (event.key !== 'Escape' || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    event.stopPropagation()
    onCancel()
  }
}

interface RemoveConfirmProps {
  text: string
  onCancel: () => void
  onRemove: () => void
}

/** 行内的移除确认：不弹对话框，焦点先落在「移除」上，Esc 取消。 */
function RemoveConfirm({ text, onCancel, onRemove }: RemoveConfirmProps): ReactElement {
  const t = useT()
  const removeButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    removeButton.current?.focus()
  }, [])
  return (
    <li className="db-slot-confirm" role="group" aria-label={t('task.plan.removeSlot')} onKeyDown={cancelOnEscape(onCancel)}>
      <span>{text}</span>
      <button type="button" className="db-button db-button-small" onClick={onCancel}>{t('common.cancel')}</button>
      <button type="button" className="db-button db-button-small db-button-danger" ref={removeButton} onClick={onRemove}>{t('common.remove')}</button>
    </li>
  )
}

interface SlotRowProps {
  item: CalendarBlock
  changes: number
  now: number
  editable: boolean
  onEdit: () => void
  onRemove: () => void
}

function SlotRow({ item, changes, now, editable, onEdit, onRemove }: SlotRowProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { block } = item
  const date = localDateOf(block.startAt, tz)
  const relative = relativeDay(locale, date, today)
  const current = block.startAt <= now && now < block.endAt
  // 读屏念的整行：几列文字直接连起来会粘成一串，按「日期 · 起止 · 时长 · 标记 · 备注」念。
  const label = [
    relative === null ? dayLabel(locale, date, today) : `${dayLabel(locale, date, today)} ${relative}`,
    timeRange(block.startAt, block.endAt, tz),
    formatDuration(locale, block.endAt - block.startAt),
    current ? t('task.plan.now') : null,
    block.source === 'ai' ? t('blockDetail.source.ai') : null,
    changes > 0 ? t('task.plan.changed', { count: changes }) : null,
    item.archived ? t('calendar.archived') : null,
    block.note === '' ? null : block.note,
  ].filter(part => part !== null).join(' · ')
  return (
    <li className="db-slot" data-past={block.endAt <= now}>
      <button
        type="button"
        className="db-slot-main"
        data-slot={block.id}
        aria-label={label}
        disabled={!editable}
        title={editable ? t('task.plan.editSlot') : undefined}
        onClick={onEdit}
      >
        <span className="db-slot-date">
          {dayLabel(locale, date, today)}
          {relative === null ? null : <span className="db-slot-rel">{relative}</span>}
        </span>
        <span className="db-slot-time">{timeRange(block.startAt, block.endAt, tz)}</span>
        <span className="db-slot-info">
          <span>{formatDuration(locale, block.endAt - block.startAt)}</span>
          {current ? <span className="db-marker db-marker-success">{t('task.plan.now')}</span> : null}
          {block.source === 'ai' ? <span className="db-marker db-marker-ai" title={t('blockDetail.source.ai')}>{t('calendar.aiMarker')}</span> : null}
          {changes > 0 ? <span className="db-marker">{t('task.plan.changed', { count: changes })}</span> : null}
          {item.archived ? <span className="db-marker">{t('calendar.archived')}</span> : null}
          {block.note === '' ? null : <span className="db-slot-note">{block.note}</span>}
        </span>
      </button>
      <span className="db-row-actions">
        <button
          type="button"
          className="db-icon-button"
          aria-label={t('task.plan.viewInCalendar')}
          title={t('task.plan.viewInCalendar')}
          onClick={() => {
            controller.navigate({ name: 'week', date })
          }}
        >
          <Icon name="calendar" />
        </button>
        {editable
          ? (
            <button type="button" className="db-icon-button" aria-label={t('task.plan.editSlot')} title={t('task.plan.editSlot')} onClick={onEdit}>
              <Icon name="pencil" />
            </button>
          )
          : null}
        <button
          type="button"
          className="db-icon-button db-icon-button-danger"
          aria-label={t('task.plan.removeSlot')}
          title={t('task.plan.removeSlot')}
          onClick={onRemove}
        >
          <Icon name="trash" />
        </button>
      </span>
    </li>
  )
}

interface SlotEditorProps {
  initial: BlockFormInitial
  blockId: Id | null
  changes: TimeBlockChange[]
  estimateMinutes: number | null
  onSaved: (block: TimeBlock) => void
  onCancel: () => void
}

const QUICK_LENGTHS = [30, 60]

function SlotEditor({ initial, blockId, changes, estimateMinutes, onSaved, onCancel }: SlotEditorProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const editor = useBlockEditor(initial, blockId)
  const { fields, set, draft, adjustedTimes, current, errors, overlap, otherWarnings, checkError, saveError, crossDayStart } = editor
  const { blocked } = editor
  const dateField = useRef<HTMLInputElement>(null)
  const adding = blockId === null

  useLayoutEffect(() => {
    dateField.current?.focus()
  }, [])

  const lengthMs = draft !== null && draft.endAt > draft.startAt ? draft.endAt - draft.startAt : null
  const lengths = estimateMinutes === null || QUICK_LENGTHS.includes(estimateMinutes) ? QUICK_LENGTHS : [...QUICK_LENGTHS, estimateMinutes]

  const setLength = (minutes: number): void => {
    const startMin = parseHhMm(fields.start)
    if (!isLocalDate(fields.date) || startMin === null) return
    set({ end: hhmm(endWithinDay(fields.date, startMin, minutes, tz)) })
  }

  const save = async (acceptOverlap: boolean): Promise<void> => {
    const block = await editor.save(acceptOverlap)
    if (block !== null) onSaved(block)
  }

  return (
    <div className="db-slot-editor" role="group" aria-label={adding ? t('task.plan.add') : t('task.plan.editorEdit')} onKeyDown={cancelOnEscape(onCancel)}>
      {crossDayStart ? <p className="db-notice db-notice-warn" role="note">{t('block.crossDayNotice')}</p> : null}
      <div className="db-slot-editor-row">
        <label className="db-mini-field">
          <span>{t('block.date')}</span>
          <input
            ref={dateField}
            className="db-input db-input-date"
            type="date"
            value={fields.date}
            onChange={(event) => {
              set({ date: event.target.value })
            }}
          />
        </label>
        <label className="db-mini-field">
          <span>{t('block.start')}</span>
          <input
            className="db-input db-input-time"
            type="time"
            value={fields.start}
            onChange={(event) => {
              set({ start: event.target.value })
            }}
          />
        </label>
        <span className="db-slot-dash" aria-hidden="true">–</span>
        <label className="db-mini-field">
          <span>{t('block.end')}</span>
          <input
            className="db-input db-input-time"
            type="time"
            value={fields.end}
            title={t('block.endHint')}
            onChange={(event) => {
              set({ end: event.target.value })
            }}
          />
        </label>
        <span className="db-slot-length" aria-live="polite">{lengthMs === null ? '—' : formatDuration(locale, lengthMs)}</span>
      </div>
      <div className="db-quick" role="group" aria-label={t('task.plan.length')}>
        <span className="db-quick-label" aria-hidden="true">{t('task.plan.length')}</span>
        {lengths.map(minutes => (
          <button
            key={minutes}
            type="button"
            className="db-button db-button-small"
            onClick={() => {
              setLength(minutes)
            }}
          >
            {minutes === estimateMinutes && !QUICK_LENGTHS.includes(minutes)
              ? t('task.plan.byEstimate', { duration: formatDuration(locale, minutes * 60_000) })
              : formatDuration(locale, minutes * 60_000)}
          </button>
        ))}
      </div>
      <label className="db-mini-field">
        <span>{t('task.plan.note')}</span>
        <input
          className="db-input"
          value={fields.note}
          placeholder={t('task.plan.notePlaceholder')}
          onChange={(event) => {
            set({ note: event.target.value })
          }}
        />
      </label>
      {changes.length === 0
        ? null
        : (
          <div className="db-slot-history">
            <span>{t('task.plan.changed', { count: changes.length })}</span>
            <ul>
              {changes.map(change => (
                <li key={change.id}>
                  {t('blockDetail.change', {
                    from: datedRange(change.oldStart, change.oldEnd, tz, today),
                    to: datedRange(change.newStart, change.newEnd, tz, today),
                    at: dateTimeLabel(change.changedAt, tz, today),
                  })}
                  {' · '}
                  {t(change.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}
                </li>
              ))}
            </ul>
          </div>
        )}
      <div className="db-check" aria-live="polite">
        {draft === null ? <p className="db-form-error">{t('block.incomplete')}</p> : null}
        {errors.map(issue => <p key={issue.code} className="db-form-error" role="alert">{issueText(t, issue)}</p>)}
        {overlap === null || current === null
          ? null
          : (
            <div className="db-notice db-notice-warn" role="alert">
              <p>{issueText(t, overlap)}</p>
              <ul className="db-overlap-list">
                {current.overlaps.map(item => (
                  <li key={item.block.id}>
                    {timeRange(item.block.startAt, item.block.endAt, tz)}
                    {' '}
                    {item.block.kind === 'busy' ? `${item.block.title} · ${t('calendar.busy')}` : item.taskTitle ?? ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        {otherWarnings.map(issue => <p key={issue.code} className="db-notice db-notice-warn">{issueText(t, issue)}</p>)}
        {adjustedTimes === null ? null : <p className="db-notice db-notice-warn" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
        {checkError === null ? null : <p className="db-form-error" role="alert">{checkError}</p>}
        {saveError === null ? null : <p className="db-form-error" role="alert">{saveError}</p>}
      </div>
      <div className="db-slot-editor-foot">
        <span className="db-hint">{t('task.plan.editorHint')}</span>
        <button type="button" className="db-button" onClick={onCancel}>{t('common.cancel')}</button>
        {overlap === null
          ? (
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={blocked}
              onClick={() => {
                run(save(false))
              }}
            >
              {adding ? t('task.plan.save') : t('common.save')}
            </button>
          )
          : (
            <button
              type="button"
              className="db-button db-button-warn"
              disabled={blocked}
              onClick={() => {
                run(save(true))
              }}
            >
              {adding ? t('task.plan.addAnyway') : t('block.saveAnyway')}
            </button>
          )}
      </div>
    </div>
  )
}
