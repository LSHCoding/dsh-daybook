// 补记专注的表单（任务详情「实际专注」行内、专注页的对话框共用）：日期按钮 + 起止 TimeField + 时长 + 取消 + 补记。
// 补记的是真实做过但没有开计时的时间：存成一段已结束的会话，和计时记下的一样显示、一样计入统计，不改任务状态，不碰计划块。
// 起止都落在所选这一天（不跨午夜）；校验在两处：这里先拦下明显的错误（结束不晚于开始、结束晚于现在），
// 其余（任务已归档、事项不存在）由 sessions.add 在主进程里判断，错误码的文案原样显示。

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatLocalTime, localDateMinutesToEpoch, parseHhMm } from '../../../../shared/time.ts'
import type { Id, LocalDate, WorkSession } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { datedRange } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { hhmm } from '../block-form-model.ts'
import { useController, useMain, useToday } from '../hooks.ts'

/** 补记到哪里：任务和常用事项二选一，都不给是独立专注。 */
export interface FocusTarget {
  taskId?: Id
  focusItemId?: Id
}

const STEP_MIN = 5
const DEFAULT_LENGTH_MIN = 30

/**
 * 默认起止：今天是「现在向下取整到 5 分钟」往前 30 分钟（不早于 0:00），别的日子 9:00–10:00。
 * 向下取整是为了让结束时刻一定不晚于现在，打开表单就能直接补记。
 */
function defaultTimes(date: LocalDate, today: LocalDate, now: number, tz: string): { start: string; end: string } {
  if (date !== today) return { start: '09:00', end: '10:00' }
  const [hours, minutes] = formatLocalTime(now, tz).split(':').map(Number)
  const nowMin = (hours ?? 0) * 60 + (minutes ?? 0)
  // 0:01–0:04 向下取整会得到 0:00、起止相同，这时直接用现在。0:00 那一分钟里结束仍是 0:00，会被当成当天 24:00、
  // 补记时提示「结束不能晚于现在」，改一下时间即可：一天只有这一分钟，不为它改默认日期。
  const endMin = nowMin - (nowMin % STEP_MIN) || nowMin
  return { start: hhmm(Math.max(0, endMin - DEFAULT_LENGTH_MIN)), end: hhmm(endMin) }
}

export interface AddFocusFormProps {
  /** null：还没选好目标（专注页对话框里选了「常用事项」或「任务」但没点具体的一项），补记时提示先选。 */
  target: FocusTarget | null
  /** 打开时焦点放到日期按钮（行内表单用；对话框由 Modal 管焦点）。 */
  autoFocus?: boolean
  /** 取消、补记另起一行靠右（专注页对话框宽 520，和日期、起止放一行会把「补记」单独挤到下一行）。 */
  actionsBelow?: boolean
  /** 补记成功（提示已经弹出）或点了取消、按了 Esc。 */
  onClose: () => void
}

export function AddFocusForm({ target, autoFocus = false, actionsBelow = false, onClose }: AddFocusFormProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [date, setDate] = useState<LocalDate>(today)
  const [times, setTimes] = useState(() => defaultTimes(today, today, controller.now(), tz))
  // 用户改过时刻以后，换日期不再把起止重置成默认值。
  const [touched, setTouched] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<{ start: string | null; end: string | null }>({ start: null, end: null })
  const [problem, setProblem] = useState<string | null>(null)
  const [error, setError] = useState<ErrorInfo | null>(null)
  const [saving, setSaving] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const startInput = useRef<HTMLInputElement>(null)
  const endInput = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    if (autoFocus) form.current?.querySelector<HTMLElement>('.db-picker-btn')?.focus()
  }, [autoFocus])

  const startMin = parseHhMm(times.start)
  // 结束的 00:00 是当天结束（TimeField 的约定，和修正会话的表单一致）。
  const endMin = times.end === '00:00' ? 24 * 60 : parseHhMm(times.end)
  const startAt = startMin === null ? null : localDateMinutesToEpoch(date, startMin, tz)
  const endAt = endMin === null ? null : localDateMinutesToEpoch(date, endMin, tz)
  const lengthMs = startAt !== null && endAt !== null && endAt > startAt ? endAt - startAt : null
  const anyFieldError = fieldErrors.start !== null || fieldErrors.end !== null

  const save = async (): Promise<void> => {
    if (saving) return
    if (fieldErrors.start !== null) {
      startInput.current?.focus()
      return
    }
    if (fieldErrors.end !== null) {
      endInput.current?.focus()
      return
    }
    if (target === null) {
      setProblem(t('focus.add.pickTarget'))
      return
    }
    if (startAt === null || endAt === null) {
      setProblem(t('block.incomplete'))
      return
    }
    if (endAt <= startAt) {
      setProblem(t('sheet.correct.endBeforeStart'))
      endInput.current?.focus()
      return
    }
    if (endAt > controller.now()) {
      setProblem(t('focus.add.future'))
      endInput.current?.focus()
      return
    }
    setProblem(null)
    setError(null)
    setSaving(true)
    try {
      const created: WorkSession = await controller.api.call('sessions.add', { ...target, startAt, endAt })
      // 任务详情的实际专注、专注页的记录与统计都靠这两类数据的变化刷新。
      controller.bump(['sessions', 'tasks'])
      controller.toast(t('focus.add.saved', { range: datedRange(created.startedAt, created.endedAt ?? endAt, tz, today) }))
      onClose()
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
      setSaving(false)
    }
  }

  // Esc（不在输入法组字中）只取消这张表单，不冒泡出去关掉外层的 Sheet。
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    event.stopPropagation()
    onClose()
  }

  const actions = (
    <>
      <Button size="sm" label={t('common.cancel')} onClick={onClose} />
      <Button
        size="sm"
        variant="primary"
        label={t('focus.add.save')}
        aria-disabled={saving ? true : undefined}
        onClick={() => {
          run(save())
        }}
      />
    </>
  )
  return (
    <div className="db-slot-form" role="group" aria-label={t('focus.add.title')} ref={form} onKeyDown={onKeyDown}>
      <div className="db-slot-form-row">
        <DateField
          label={t('block.date')}
          value={date}
          today={today}
          clearLabel={null}
          onChange={(next) => {
            if (next === null) return
            setProblem(null)
            setDate(next)
            if (!touched) setTimes(defaultTimes(next, today, controller.now(), tz))
          }}
        />
        <span className="db-timefield-range">
          <TimeField
            label={t('block.start')}
            value={times.start}
            inputRef={startInput}
            showError={false}
            errorId="db-focus-add-start-error"
            onErrorChange={(message) => {
              setFieldErrors(value => (value.start === message ? value : { ...value, start: message }))
            }}
            onChange={(start) => {
              setProblem(null)
              setTouched(true)
              setTimes(value => ({ ...value, start }))
            }}
          />
          <span>–</span>
          <TimeField
            label={t('block.end')}
            value={times.end}
            end
            // 不传开始时刻：补记不跨午夜，免得 TimeField 提示「次日的时刻直接键入」
            startValue={null}
            inputRef={endInput}
            showError={false}
            errorId="db-focus-add-end-error"
            onErrorChange={(message) => {
              setFieldErrors(value => (value.end === message ? value : { ...value, end: message }))
            }}
            onChange={(end) => {
              setProblem(null)
              setTouched(true)
              setTimes(value => ({ ...value, end }))
            }}
          />
        </span>
        <span className="db-field-hint" aria-live="polite">{lengthMs === null || anyFieldError ? '' : formatDuration(locale, lengthMs)}</span>
        {actionsBelow ? null : actions}
      </div>
      {actionsBelow ? <div className="db-slot-form-row" style={{ justifyContent: 'flex-end' }}>{actions}</div> : null}
      <div className="db-time-errors">
        {fieldErrors.start === null ? null : <span className="db-field-error db-time-error" id="db-focus-add-start-error" role="alert">{fieldErrors.start}</span>}
        {fieldErrors.end === null ? null : <span className="db-field-error db-time-error" id="db-focus-add-end-error" role="alert">{fieldErrors.end}</span>}
        {problem === null ? null : <span className="db-field-error db-time-error" role="alert">{problem}</span>}
      </div>
      {error === null ? null : <ErrorText error={error} onBeforeAction={onClose} />}
    </div>
  )
}
