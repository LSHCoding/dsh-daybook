// 快速新建浮层（V0.1.2 spec 5.1「快速新建浮层」）：周视图在格子上单击或拖选、「安排时间」、⌘N、把待办拖进时间格都开这一个，
// 月视图在选中的日子上也用它（timeEditable：时段能直接改）。贴着选区，宽 300：类型分段（任务 / 忙碌）、标题输入框
// （输入即在「安排已有任务」里过滤，最多 3 条）、时段、和已有安排重叠的提示、「更多选项…」「取消」和主按钮。
// 有重叠时回车不新建：第一下只把焦点交给「仍然新建」，提示描一圈橙线，再按一次回车或点它才创建。
// 新建走已有的写入：选了已有任务或忙碌是 blocks.create，新标题是 tasks.create 带 schedule（任务和第一段一次写入）；建好的气泡带「撤销」
// （blocks.remove；新任务是 tasks.remove，它这时只有这一段计划）。浮层不碰选区：选区、浮层开关和「更多选项…」的去向由调用方管。

import { useRef, useState, type ReactElement } from 'react'
import { addDays, localDateMinutesToEpoch } from '../../../../shared/time.ts'
import { overlaps as rangesOverlap } from '../../../../shared/time-rules.ts'
import type { BlockDraft, CalendarBlock, Id, LocalDate, TaskListItem } from '../../../../shared/types.ts'
import { useHint } from '../../agent/client.ts'
import { rangePointed } from '../../agent/words.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { minuteLabel } from '../../calendar.ts'
import { colorClass, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Popover, type PopoverRect } from '../../ui/Popover.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { adjustedBlockTimes, fieldsFromInitial, hhmm, minuteSpan, selectionDraft, type BlockFormInitial } from '../block-form-model.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { dueShort } from '../pages/due-short.ts'
import { blockWhen, focusBlockLater } from './BlockForm.tsx'

const SUGGESTION_LIMIT = 3

/** 选区：某一天的一段时间（分钟数 0–1440）。 */
export interface QuickSelection {
  day: LocalDate
  startMin: number
  endMin: number
}

/** 「更多选项…」的去向：打开完整表单，或（任务模式填了新标题）交给新建任务表单。 */
export type QuickMore =
  | { kind: 'block'; initial: BlockFormInitial; taskTitle: string | null }
  | { kind: 'task'; title: string; schedule: QuickSelection }

export interface QuickNewProps {
  selection: QuickSelection
  /** 选区这一天已有的块（算重叠）；只要 blocks.range 读到的这一周或这一月的就行，组件自己按选区挑。 */
  blocks: readonly CalendarBlock[]
  anchorRect: () => PopoverRect | null
  /** 候选的已有任务（未完成、未归档）；调用方已经读过就传进来，不传时自己读一份。 */
  tasks?: readonly TaskListItem[]
  /** 预先选好的已有任务（待办栏里选中的、拖进来的）。 */
  taskId?: Id | null
  /** 月视图：时段是两个 TimeField，可以直接改；周视图的选区就是网格上拖出来的，只读。 */
  timeEditable?: boolean
  /** timeEditable 时起止改变并且能新建：把新的选区交给调用方（月历格里的占位跟着变）。 */
  onSelectionChange?: (selection: QuickSelection) => void
  /** 创建成功（onClose 之前）：已有任务被安排时 taskId 是它，调用方据此清掉待办栏里的选中。 */
  onCreated?: (created: { taskId: Id | null }) => void
  /** 取消、Esc、点外面；创建成功后也会调用（调用方清选区）。 */
  onClose: () => void
  onMore: (request: QuickMore) => void
}

export function QuickNew({
  selection, blocks, anchorRect, tasks, taskId = null, timeEditable = false, onSelectionChange, onCreated, onClose, onMore,
}: QuickNewProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const page = useMain(state => state.page)
  const today = useToday()
  const loaded = useQuery('tasks.list', tasks === undefined ? { includeDone: false, includeArchived: false } : null, ['tasks', 'projects'])
  // 日常模式不给项目选择，直接挂默认的「生活」（V0.1.5）；要换项目点「更多选项」进完整表单
  const routineDefault = useQuery('projects.routineDefault', {}, ['projects'])
  const routineProject = routineDefault.data?.projectId ?? null
  const [mode, setMode] = useState<'task' | 'routine'>('task')
  const [query, setQuery] = useState('')
  const [pick, setPick] = useState<Id | null>(taskId)
  const [times, setTimes] = useState({ start: hhmm(selection.startMin), end: hhmm(selection.endMin) })
  const [timeErrors, setTimeErrors] = useState<{ start: string | null; end: string | null }>({ start: null, end: null })
  const [warned, setWarned] = useState(false)
  const [serverOverlap, setServerOverlap] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const createButton = useRef<HTMLButtonElement>(null)
  const startInput = useRef<HTMLInputElement>(null)
  const endInput = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)

  const { day } = selection
  const items = tasks ?? loaded.data ?? []
  const picked = pick === null ? null : items.find(item => item.task.id === pick) ?? null
  const needle = query.trim().toLowerCase()
  const suggestions = items
    .filter(item => item.task.status !== 'done' && (needle === '' || item.task.title.toLowerCase().includes(needle)))
    .slice(0, SUGGESTION_LIMIT)

  // 时段：周视图就是选区；月视图读两个字段，生效的值才算。
  const span = timeEditable
    ? minuteSpan(times.start, times.end)
    : { startMin: selection.startMin, endMin: selection.endMin, crosses: false }
  const crosses = span?.crosses === true
  const timeFailed = timeErrors.start !== null || timeErrors.end !== null
  const timeOk = span !== null && !crosses && !timeFailed
  const startMin = span?.startMin ?? selection.startMin
  const endMin = span?.endMin ?? selection.endMin
  // 开着时按 ⌘J：把这段时间带进输入框（V0.1.9）
  useHint('quick', rangePointed(localDateMinutesToEpoch(day, startMin, tz), localDateMinutesToEpoch(day, endMin, tz)))

  const fieldsFor = (kind: 'task' | 'routine', id: Id | null, title: string, start: number, end: number) => fieldsFromInitial({
    kind, taskId: id, ...(kind === 'routine' ? { projectId: routineProject } : {}), title, date: day, startMin: start, endMin: end, note: '',
  })
  const draftFor = (kind: 'task' | 'routine', id: Id | null, title: string): BlockDraft | null => (
    timeOk ? selectionDraft(fieldsFor(kind, id, title, startMin, endMin), tz) : null
  )
  const probe = draftFor('routine', null, 'x')
  // 选的时段落在夏令时的空档里时，提交前把实际换算后的起止写出来
  const adjustedTimes = probe === null ? null : adjustedBlockTimes({ start: hhmm(startMin), end: hhmm(endMin) }, probe, tz)
  const clash = probe === null
    ? []
    : blocks.filter(item => rangesOverlap(probe.startAt, probe.endAt, item.block.startAt, item.block.endAt))
  const overlapped = clash.length > 0 || serverOverlap
  const typed = query.trim()
  const canCreate = timeOk && (mode === 'routine' ? typed !== '' : typed !== '' || pick !== null)
  const primaryLabel = t(overlapped ? 'quick.createAnyway' : pick !== null && mode === 'task' ? 'quick.schedule' : 'quick.create')

  const change = (next: { start: string; end: string }): void => {
    setTimes(next)
    setWarned(false)
    setServerOverlap(false)
    const parsed = minuteSpan(next.start, next.end)
    if (parsed !== null && !parsed.crosses) onSelectionChange?.({ day, startMin: parsed.startMin, endMin: parsed.endMin })
  }

  const create = async (): Promise<void> => {
    if (submitting.current) return
    const failed = timeErrors.start !== null ? startInput.current : timeErrors.end !== null ? endInput.current : null
    if (failed !== null) {
      failed.focus()
      return
    }
    if (!canCreate) return
    const kind = mode === 'routine' ? 'routine' : 'task'
    const draft = draftFor(kind, mode === 'task' ? pick : null, mode === 'routine' ? typed : '')
    if (draft === null) return
    submitting.current = true
    setSaving(true)
    setError(null)
    try {
      const when = blockWhen(locale, draft, tz, today)
      let text: string
      let undo: () => Promise<unknown>
      let blockId: Id | null = null
      if (mode === 'task' && pick === null) {
        const task = await controller.api.call('tasks.create', {
          title: typed,
          projectId: null,
          schedule: { startAt: draft.startAt, endAt: draft.endAt, acceptOverlap: overlapped },
        })
        controller.bump(['tasks', 'blocks'])
        text = t('quick.createdTask', { title: task.title, when })
        undo = async () => {
          await controller.api.call('tasks.remove', { id: task.id })
          controller.bump(['tasks', 'blocks'])
        }
      } else {
        const block = await controller.api.call('blocks.create', { draft, acceptOverlap: overlapped })
        controller.bump(['blocks'])
        blockId = block.id
        text = mode === 'routine' ? t('block.createdWhen', { when }) : t('quick.scheduledTask', { title: picked?.task.title ?? '', when })
        undo = async () => {
          await controller.api.call('blocks.remove', { id: block.id })
          controller.bump(['blocks'])
        }
      }
      onCreated?.({ taskId: mode === 'task' ? pick : null })
      onClose()
      controller.toast(text, 'info', {
        label: t('block.undo'),
        undo: true,
        run: () => {
          run(undo(), (failure: unknown) => {
            controller.toastError(failure)
          })
        },
      })
      if (blockId !== null && (page.name === 'week' || page.name === 'month')) focusBlockLater(blockId)
    } catch (failure: unknown) {
      if (isErrorCode(failure, 'daybook/block/overlap')) {
        // 选区之外也有重叠（前一天跨夜过来的块）：照样让用户选「仍然新建」。
        setServerOverlap(true)
      } else {
        setError(describeError(locale, errorInfoOf(failure)))
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }
  const send = (): void => {
    run(create())
  }

  const moreInitial = (): QuickMore => {
    const startOf = span?.startMin ?? selection.startMin
    const endOf = span?.endMin ?? selection.endMin
    if (mode === 'task' && pick === null && typed !== '') {
      return { kind: 'task', title: typed, schedule: { day, startMin: startOf, endMin: endOf } }
    }
    return {
      kind: 'block',
      initial: {
        kind: mode, taskId: mode === 'task' ? pick : null, ...(mode === 'routine' ? { projectId: routineProject } : {}),
        title: mode === 'routine' ? typed : '', date: day, startMin: startOf, endMin: endOf, note: '',
      },
      taskTitle: picked?.task.title ?? null,
    }
  }
  const splitMore = (): void => {
    if (span === null) return
    // 跨夜：第一段到 24:00，第二段从次日 00:00 到键入的结束；任务模式填了新标题时交给新建任务表单（带跨夜的时段，那张表单自己有「拆成两段」）。
    if (mode === 'task' && pick === null && typed !== '') {
      onMore({ kind: 'task', title: typed, schedule: { day, startMin: span.startMin, endMin: span.endMin } })
      return
    }
    onMore({
      kind: 'block',
      initial: {
        kind: mode,
        taskId: mode === 'task' ? pick : null,
        ...(mode === 'routine' ? { projectId: routineProject } : {}),
        title: mode === 'routine' ? typed : '',
        date: day,
        startMin: span.startMin,
        endMin: 1440,
        note: '',
        split: { date: addDays(day, 1), startMin: 0, endMin: span.endMin },
      },
      taskTitle: picked?.task.title ?? null,
    })
  }

  const warnText = clash.map(item => t('block.overlapItem', {
    title: item.block.kind === 'routine' ? item.block.title : item.taskTitle ?? '',
    range: timeRange(item.block.startAt, item.block.endAt, tz),
  })).join(t('block.overlapSep'))
  const placeholder = t(mode === 'routine' ? 'quick.routinePlaceholder' : 'quick.placeholder')

  return (
    <Popover
      open
      onClose={onClose}
      anchorRect={anchorRect}
      floating="right"
      label={t('quick.label')}
      className="db-quick"
    >
      <div className="db-quick-row">
        <Segmented
          label={t('block.kind')}
          mode="buttons"
          value={mode}
          items={[
            { value: 'task', label: t('quick.task'), icon: 'task' },
            { value: 'routine', label: t('quick.routine') },
          ]}
          onChange={(next) => {
            setMode(next)
            setPick(null)
            setWarned(false)
          }}
        />
      </div>
      <input
        className="db-input db-quick-title"
        data-autofocus=""
        value={pick !== null && picked !== null ? picked.task.title : query}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => {
          setPick(null)
          setQuery(event.target.value)
          setWarned(false)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (!canCreate) return
          // 有重叠时回车只把焦点交给主按钮，再按一次才创建。
          if (overlapped && !warned) {
            setWarned(true)
            createButton.current?.focus()
            return
          }
          send()
        }}
      />
      {timeEditable
        ? (
          <>
            <div className="db-quick-time">
              <Icon name="clock" className="db-icon-12" />
              <span>
                {dayLabel(locale, day, today)}
                {timeOk ? ` · ${formatDuration(locale, (span.endMin - span.startMin) * 60_000)}` : ''}
              </span>
            </div>
            <div className="db-quick-when" role="group" aria-label={t('block.time')}>
              <span className="db-timefield-range">
                <TimeField
                  label={t('block.start')}
                  value={times.start}
                  showError={false}
                  errorId="quick-err-start"
                  inputRef={startInput}
                  onErrorChange={(message) => {
                    setTimeErrors(prev => ({ ...prev, start: message }))
                  }}
                  onChange={(value) => {
                    // 改开始时长度不变（结束跟着挪，最多到 24:00）：不然改一下开始就先报跨夜。
                    const old = minuteSpan(times.start, times.end)
                    const next = minuteSpan(value, times.end)
                    if (old !== null && next !== null && !old.crosses) {
                      const end = Math.min(1440, next.startMin + (old.endMin - old.startMin))
                      if (end > next.startMin) {
                        change({ start: value, end: hhmm(end) })
                        return
                      }
                    }
                    change({ start: value, end: times.end })
                  }}
                />
                <span>–</span>
                <TimeField
                  label={t('block.end')}
                  value={times.end}
                  end
                  startValue={times.start}
                  showError={false}
                  errorId="quick-err-end"
                  inputRef={endInput}
                  onErrorChange={(message) => {
                    setTimeErrors(prev => ({ ...prev, end: message }))
                  }}
                  onChange={(value) => {
                    change({ start: times.start, end: value })
                  }}
                />
              </span>
            </div>
            {timeErrors.start === null ? null : <span className="db-field-error db-time-error" id="quick-err-start" role="alert">{timeErrors.start}</span>}
            {timeErrors.end === null ? null : <span className="db-field-error db-time-error" id="quick-err-end" role="alert">{timeErrors.end}</span>}
            {crosses
              ? (
                <div className="db-bf-cross">
                  <span className="db-field-error" role="alert" id="quick-cross">{t('block.crosses')}</span>
                  <Button size="sm" label={t('quick.split')} onClick={splitMore} />
                </div>
              )
              : null}
          </>
        )
        : (
          <div className="db-quick-time">
            <Icon name="clock" className="db-icon-12" />
            <span>{`${dayLabel(locale, day, today)} · ${minuteLabel(startMin)}–${minuteLabel(endMin)} · ${formatDuration(locale, (endMin - startMin) * 60_000)}`}</span>
          </div>
        )}
      {adjustedTimes === null ? null : <p className="db-field-hint" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
      {overlapped
        ? (
          <div className="db-quick-warn" role="alert" {...(warned ? { 'data-flash': '' } : {})}>
            <Icon name="warning" />
            <span>
              <b>{t('block.overlapLead')}</b>
              {warnText}
              {t('block.overlapTail')}
              {warned ? <><br />{t('block.overlapAgain', { button: primaryLabel })}</> : null}
            </span>
          </div>
        )
        : null}
      {mode === 'routine'
        ? null
        : (
          <>
            <div className="db-menu-label" style={{ paddingLeft: 0 }}>{t('quick.existing')}</div>
            <div className="db-quick-list" role="listbox" aria-label={t('quick.existing')}>
              {suggestions.map(item => (
                <button
                  key={item.task.id}
                  type="button"
                  className={`db-menu-item ${colorClass(item.projectColor)}`}
                  role="option"
                  aria-selected={pick === item.task.id}
                  onClick={() => {
                    setPick(pick === item.task.id ? null : item.task.id)
                    setWarned(false)
                  }}
                >
                  <span className="db-dot" aria-hidden="true" />
                  <span className="db-truncate">{item.task.title}</span>
                  {item.task.dueDate === null ? null : <span className="db-menu-hint">{dueShort(locale, item.task.dueDate, today, item.task.dueTime).when}</span>}
                </button>
              ))}
            </div>
          </>
        )}
      {error === null ? null : <p className="db-field-error" role="alert">{error}</p>}
      <div className="db-quick-foot">
        <Button
          variant="quiet"
          size="sm"
          label={t('quick.more')}
          onClick={() => {
            onMore(moreInitial())
          }}
        />
        <Button size="sm" label={t('common.cancel')} onClick={onClose} />
        <Button
          ref={createButton}
          variant="primary"
          size="sm"
          label={primaryLabel}
          disabled={!canCreate || saving}
          data-overlap={overlapped ? '' : undefined}
          onClick={send}
        />
      </div>
    </Popover>
  )
}
