// 任务详情的「计划」（需求 T-03、C-03；V0.1.2 spec 5.5「计划 / 实际行」「添加时段」）：一个任务可以排多段计划。
// - 每段一行（.db-trow）：悬停或聚焦出三个图标（在日历中查看、修改、移除）；「修改」打开核心的时间块表单（叠在 Sheet 上），「移除」走确认框；
// - 「添加时段」在行内展开一个表单：日期按钮 + 起止 TimeField + 时长 + 取消 + 添加；重叠提示放在这一行上方；
// - 结束早于开始是错误（时间块不能跨过午夜），旁边给「拆成两段」：表单变成两行，保存时按两个普通的创建分别保存，不新增领域方法。
// 校验与保存用 block-editor.ts，和时间块表单是同一份：错误不能保存，重叠要用户选「仍然添加」，超过截止日期只提醒。
// 移除只删这段计划，不删任务、会话或记录（从这段开始的会话保留，block_id 由外键置空）。
// 任务或项目已归档时 blocks.check 会报 task-archived：不能添加和修改，已有的时段可以移除（C-03 的归档边界）。

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { addDays, localDateOf, parseHhMm } from '../../../../shared/time.ts'
import type { CalendarBlock, LocalDate, TaskDetail, TimeBlock } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { datedRange, dayLabel, relativeDay, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { useBlockEditor } from '../block-editor.ts'
import { initialFromBlock, toDraft, type BlockFormInitial } from '../block-form-model.ts'
import { issueText } from '../dialogs/BlockForm.tsx'
import { useController, useMain, useNow, useToday } from '../hooks.ts'
import { defaultSlot } from './default-slot.ts'

interface Editing {
  /** 每次打开表单换一个，表单重新挂载、从初值开始。 */
  seq: number
  initial: BlockFormInitial
  /** 拆成两段保存时第二段没存成：表单带着没存的那一段重新打开，这里写原因。 */
  notice?: string
}

export function PlanSection({ detail, readOnly }: { detail: TaskDetail; readOnly: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = useNow(30_000)
  const [editing, setEditing] = useState<Editing | null>(null)
  const seq = useRef(0)
  // 表单关掉后焦点回到哪里：「添加时段」按钮（键盘用户不用从页首重新找起）。
  const focusAfter = useRef<string | null>(null)
  const section = useRef<HTMLElement>(null)
  const { task } = detail.item
  const blocks = [...detail.blocks].sort((a, b) => a.block.startAt - b.block.startAt || a.block.endAt - b.block.endAt)
  const totalMs = blocks.reduce((sum, item) => sum + (item.block.endAt - item.block.startAt), 0)

  useEffect(() => {
    if (editing !== null || focusAfter.current === null) return
    const selector = focusAfter.current
    focusAfter.current = null
    section.current?.querySelector<HTMLElement>(selector)?.focus()
  }, [editing])

  const closeForm = (): void => {
    focusAfter.current = '[data-plan-add]'
    setEditing(null)
  }

  const startAdd = (): void => {
    // 点击时才取当前时间（见 default-slot.ts）。
    const slot = defaultSlot(controller.now(), tz, blocks.map(item => item.block), task.estimateMinutes)
    setEditing({
      seq: ++seq.current,
      initial: { kind: 'task', taskId: task.id, title: '', date: slot.date, startMin: slot.startMin, endMin: slot.endMin, note: '' },
    })
  }

  const remove = async (item: CalendarBlock): Promise<void> => {
    const range = datedRange(item.block.startAt, item.block.endAt, tz, today)
    const choice = await controller.confirm({
      title: t('blockDetail.remove.title'),
      quote: range,
      impact: [
        { kind: 'remove', value: t('confirm.block.remove') },
        { kind: 'none', value: t('confirm.block.keep') },
      ],
      footnote: t('confirm.footnote.remove'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'remove', label: t('sheet.plan.removeConfirm'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'remove') return
    try {
      await controller.api.call('blocks.remove', { id: item.block.id })
      controller.bump(['blocks', 'tasks'])
      controller.toast(t('task.plan.removed', { range }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const saved = (created: TimeBlock[]): void => {
    closeForm()
    const ranges = created.map(block => datedRange(block.startAt, block.endAt, tz, today))
    controller.toast(ranges.length === 1
      ? t('task.plan.added', { range: ranges[0] ?? '' })
      : t('sheet.plan.addedTwo', { first: ranges[0] ?? '', second: ranges[1] ?? '' }))
  }

  const meta = blocks.length === 0
    ? ''
    : [
      t('task.plan.meta', { count: blocks.length, duration: formatDuration(locale, totalMs) }),
      ...(task.estimateMinutes === null ? [] : [t('task.plan.metaEstimate', { duration: formatDuration(locale, task.estimateMinutes * 60_000) })]),
    ].join(' · ')

  return (
    <section className="db-tsec" aria-labelledby="db-plan-title" data-testid="planned" ref={section}>
      <div className="db-tsec-head">
        <h3 className="db-tsec-title" id="db-plan-title">{t('task.plan.title')}</h3>
        <span className="db-tsec-meta">{meta}</span>
        {readOnly || editing !== null
          ? null
          : <Button variant="quiet" size="sm" icon="plus" label={t('task.plan.add')} data-plan-add="" onClick={startAdd} />}
      </div>
      {blocks.map(item => (
        <SlotRow
          key={item.block.id}
          item={item}
          changes={detail.blockChanges.filter(change => change.blockId === item.block.id).length}
          now={now}
          editable={!readOnly}
          onEdit={() => {
            controller.openBlockForm(initialFromBlock(item, tz), item.block.id, task.title)
          }}
          onRemove={() => {
            run(remove(item))
          }}
        />
      ))}
      {editing === null
        ? null
        : (
          <SlotForm
            key={editing.seq}
            initial={editing.initial}
            notice={editing.notice}
            onSaved={saved}
            onCancel={closeForm}
            onRetry={(initial, notice) => {
              setEditing({ seq: ++seq.current, initial, notice })
            }}
          />
        )}
      {blocks.length === 0 && editing === null ? <div className="db-related-empty">{t('sheet.plan.empty')}</div> : null}
    </section>
  )
}

/** Esc（不在输入法组字中）时取消，不让它冒泡出去关掉外层的 Sheet 或隐藏窗口。 */
function cancelOnEscape(onCancel: () => void): (event: KeyboardEvent<HTMLElement>) => void {
  return (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    event.stopPropagation()
    onCancel()
  }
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
  const taskLabel = useMain(state => state.taskDialog?.label ?? '')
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
    <div className="db-trow" role="group" aria-label={label} data-slot={block.id} data-past={block.endAt <= now ? '' : undefined}>
      <Glyph kind="plan" />
      <span className="db-trow-date">
        {dayLabel(locale, date, today)}
        {relative === null ? null : <span className="db-trow-rel">{relative}</span>}
      </span>
      <span>{timeRange(block.startAt, block.endAt, tz)}</span>
      <span className="db-trow-dur">{formatDuration(locale, block.endAt - block.startAt)}</span>
      <span className="db-trow-note">
        {current ? <span className="db-tag db-trow-changed">{t('task.plan.now')}</span> : null}
        {changes > 0 ? <span className="db-tag db-trow-changed" title={t('task.plan.changed', { count: changes })}>{t('task.plan.changed', { count: changes })}</span> : null}
        {item.archived ? <span className="db-tag db-trow-changed">{t('calendar.archived')}</span> : null}
        {block.source === 'ai'
          ? <span className="db-ai-src" title={t('blockDetail.source.ai')}><Sparkle /><span>{t('blockDetail.source.ai')}</span></span>
          : block.note}
      </span>
      <span className="db-trow-tools">
        <Button
          iconOnly
          size="sm"
          icon="calendar"
          label={t('task.plan.viewInCalendar')}
          onClick={() => {
            controller.jump({ name: 'week', date }, taskLabel)
          }}
        />
        {editable ? <Button iconOnly size="sm" icon="pencil" label={t('task.plan.editSlot')} onClick={onEdit} /> : null}
        <Button iconOnly size="sm" icon="trash" label={t('task.plan.removeSlot')} onClick={onRemove} />
      </span>
    </div>
  )
}

interface SlotFormProps {
  initial: BlockFormInitial
  notice: string | undefined
  onSaved: (created: TimeBlock[]) => void
  onCancel: () => void
  onRetry: (initial: BlockFormInitial, notice: string) => void
}

/** 拆开以后的第二段（第二行）。 */
interface SecondSegment {
  date: LocalDate
  start: string
  end: string
}

type FieldErrors = Record<'start' | 'end' | 'start2' | 'end2', string | null>

function SlotForm({ initial, notice, onSaved, onCancel, onRetry }: SlotFormProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const editor = useBlockEditor(initial, null)
  const { fields, set, draft, adjustedTimes, current, errors, overlap, otherWarnings, checkError, saveError } = editor
  const [split, setSplit] = useState<SecondSegment | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({ start: null, end: null, start2: null, end2: null })
  const form = useRef<HTMLDivElement>(null)
  const inputs = {
    start: useRef<HTMLInputElement>(null),
    end: useRef<HTMLInputElement>(null),
    start2: useRef<HTMLInputElement>(null),
    end2: useRef<HTMLInputElement>(null),
  }
  const split2 = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    // 打开时焦点在日期按钮。
    form.current?.querySelector<HTMLElement>('.db-picker-btn')?.focus()
  }, [])

  const errorOf = (key: keyof FieldErrors) => (message: string | null): void => {
    setFieldErrors(value => (value[key] === message ? value : { ...value, [key]: message }))
  }
  const crossing = errors.find(issue => issue.code === 'crosses-midnight')
  const otherErrors = errors.filter(issue => issue.code !== 'crosses-midnight')
  const start2Min = split === null ? null : parseHhMm(split.start)
  const end2Raw = split === null ? null : parseHhMm(split.end)
  const end2Min = end2Raw === 0 ? 24 * 60 : end2Raw
  const crosses2 = start2Min !== null && end2Min !== null && end2Min < start2Min
  const anyFieldError = Object.values(fieldErrors).some(message => message !== null)
  const lengthMs = draft !== null && draft.endAt > draft.startAt && crossing === undefined ? draft.endAt - draft.startAt : null
  const blocked = editor.blocked || anyFieldError || (split !== null && (crosses2 || start2Min === null || end2Min === null))

  const doSplit = (): void => {
    set({ end: '00:00' })
    setSplit({ date: addDays(fields.date, 1), start: '00:00', end: fields.end })
    // 焦点到第二行的日期按钮。
    setTimeout(() => {
      split2.current?.querySelector<HTMLElement>('.db-picker-btn')?.focus()
    }, 0)
  }

  const save = async (acceptOverlap: boolean): Promise<void> => {
    if (anyFieldError) {
      const first = (['start', 'end', 'start2', 'end2'] as const).find(key => fieldErrors[key] !== null)
      if (first !== undefined) inputs[first].current?.focus()
      return
    }
    if (blocked) return
    const first = await editor.save(acceptOverlap)
    if (first === null) return
    if (split === null) {
      onSaved([first])
      return
    }
    // 第二段：普通的创建。失败时第一段已经存下，不回滚；表单带着没存的这一段重新打开，写出原因。
    const secondDraft = toDraft({ ...fields, date: split.date, start: split.start, end: split.end }, tz)
    const rest: BlockFormInitial = {
      ...initial,
      date: split.date,
      startMin: start2Min ?? 0,
      endMin: end2Min ?? 24 * 60,
    }
    const reason = (message: string): string => t('sheet.plan.secondFailed', { range: datedRange(first.startAt, first.endAt, tz, today), reason: message })
    if (secondDraft === null) {
      controller.bump(['blocks', 'tasks'])
      onRetry(rest, reason(t('block.incomplete')))
      return
    }
    try {
      const second = await controller.api.call('blocks.create', { draft: secondDraft, acceptOverlap })
      controller.bump(['blocks', 'tasks'])
      onSaved([first, second])
    } catch (failure: unknown) {
      controller.bump(['blocks', 'tasks'])
      onRetry(rest, reason(describeError(locale, errorInfoOf(failure))))
    }
  }

  return (
    <div className="db-slot-form" role="group" aria-label={t('task.plan.add')} ref={form} onKeyDown={cancelOnEscape(onCancel)}>
      {notice === undefined ? null : <p className="db-field-error" role="alert">{notice}</p>}
      {overlap === null || current === null
        ? null
        : (
          <div className="db-quick-warn" role="alert">
            <Icon name="warning" />
            <span>
              {issueText(t, overlap)}
              {' '}
              {current.overlaps.map(item => (
                <span key={item.block.id}>
                  {`${timeRange(item.block.startAt, item.block.endAt, tz)} ${item.block.kind === 'busy' ? `${item.block.title} · ${t('calendar.busy')}` : item.taskTitle ?? ''}`}
                  {' '}
                </span>
              ))}
              {t('sheet.plan.overlapHint')}
            </span>
          </div>
        )}
      <div className="db-slot-form-row">
        <DateField
          label={t('block.date')}
          value={fields.date}
          today={today}
          clearLabel={null}
          onChange={(date) => {
            if (date !== null) set({ date })
          }}
        />
        <span className="db-timefield-range">
          <TimeField
            label={t('block.start')}
            value={fields.start}
            inputRef={inputs.start}
            showError={false}
            errorId="db-slot-start-error"
            onErrorChange={errorOf('start')}
            onChange={(start) => {
              set({ start })
            }}
          />
          <span>–</span>
          <TimeField
            label={t('block.end')}
            value={fields.end}
            end
            startValue={fields.start}
            inputRef={inputs.end}
            showError={false}
            errorId="db-slot-end-error"
            onErrorChange={errorOf('end')}
            onChange={(end) => {
              set({ end })
            }}
          />
        </span>
        <span className="db-field-hint" aria-live="polite">{lengthMs === null || anyFieldError ? '' : formatDuration(locale, lengthMs)}</span>
        <Button size="sm" label={t('common.cancel')} onClick={onCancel} />
        {overlap === null
          ? (
            <Button
              size="sm"
              variant="primary"
              label={t('task.plan.save')}
              aria-disabled={blocked ? true : undefined}
              onClick={() => {
                run(save(false))
              }}
            />
          )
          : (
            <Button
              size="sm"
              variant="primary"
              label={t('task.plan.addAnyway')}
              aria-disabled={blocked ? true : undefined}
              onClick={() => {
                run(save(true))
              }}
            />
          )}
      </div>
      <div className="db-time-errors">
        {fieldErrors.start === null ? null : <span className="db-field-error db-time-error" id="db-slot-start-error" role="alert">{fieldErrors.start}</span>}
        {fieldErrors.end === null ? null : <span className="db-field-error db-time-error" id="db-slot-end-error" role="alert">{fieldErrors.end}</span>}
      </div>
      {crossing === undefined || anyFieldError
        ? null
        : (
          <div className="db-bf-cross">
            <span className="db-field-error" role="alert">{issueText(t, crossing)}</span>
            {split === null ? <Button size="sm" label={t('sheet.slot.split')} onClick={doSplit} /> : null}
          </div>
        )}
      {split === null
        ? null
        : (
          <>
            <div className="db-bf-split" role="group" aria-label={t('sheet.slot.split')} ref={split2}>
              <span className="db-timefield-range">
                <DateField
                  label={t('sheet.slot.date2')}
                  value={split.date}
                  today={today}
                  clearLabel={null}
                  onChange={(date) => {
                    if (date !== null) setSplit({ ...split, date })
                  }}
                />
                <TimeField
                  label={t('sheet.slot.start2')}
                  value={split.start}
                  inputRef={inputs.start2}
                  showError={false}
                  errorId="db-slot-start2-error"
                  onErrorChange={errorOf('start2')}
                  onChange={(start) => {
                    setSplit({ ...split, start })
                  }}
                />
                <span>–</span>
                <TimeField
                  label={t('sheet.slot.end2')}
                  value={split.end}
                  end
                  startValue={split.start}
                  inputRef={inputs.end2}
                  showError={false}
                  errorId="db-slot-end2-error"
                  onErrorChange={errorOf('end2')}
                  onChange={(end) => {
                    setSplit({ ...split, end })
                  }}
                />
              </span>
              <Button
                iconOnly
                size="sm"
                icon="close"
                label={t('sheet.slot.splitRemove')}
                onClick={() => {
                  setSplit(null)
                  setTimeout(() => {
                    inputs.end.current?.focus()
                  }, 0)
                }}
              />
            </div>
            <div className="db-time-errors">
              {fieldErrors.start2 === null ? null : <span className="db-field-error db-time-error" id="db-slot-start2-error" role="alert">{fieldErrors.start2}</span>}
              {fieldErrors.end2 === null ? null : <span className="db-field-error db-time-error" id="db-slot-end2-error" role="alert">{fieldErrors.end2}</span>}
              {crosses2 ? <span className="db-field-error db-time-error" role="alert">{t('block.issue.crosses-midnight')}</span> : null}
            </div>
            <span className="db-field-hint db-bf-split-hint">{t('sheet.slot.splitHint')}</span>
          </>
        )}
      {draft === null && !anyFieldError ? <p className="db-field-error">{t('block.incomplete')}</p> : null}
      {otherErrors.map(issue => <p key={issue.code} className="db-field-error" role="alert">{issueText(t, issue)}</p>)}
      {otherWarnings.map(issue => <p key={issue.code} className="db-bf-warn" role="note"><Icon name="warning" />{issueText(t, issue)}</p>)}
      {adjustedTimes === null ? null : <p className="db-bf-warn" role="note"><Icon name="warning" />{t('block.timeAdjusted', adjustedTimes)}</p>}
      {checkError === null ? null : <p className="db-field-error" role="alert">{checkError}</p>}
      {saveError === null ? null : <p className="db-field-error" role="alert">{saveError}</p>}
    </div>
  )
}

