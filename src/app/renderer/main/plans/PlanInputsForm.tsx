// 规划的输入（需求 P-01、5.9、4.6 第 1 至 4 步，design-spec 10.8；V0.1.2 spec 5.12 新的规划）：
// 一天（选日期）或未来七天；可用时间在迷你周历上铺（拖动、点日期头加一段、点一段改起止），默认全空，没有窗口不能生成（发送条写先给出可用时间）；
// 要排的任务默认全部未完成、未归档，可以取消勾选；可以打开「纳入这些任务的记录」。
// 生成前总有预览（需求覆盖审查 1）：将发送的任务、已有安排的数量和形式、可用窗口、（打开时）记录，可以逐条排除；
// 底部发送条写「将发送到：{profile} · {模型名}」。输入存在总控里，离开规划页、生成失败都不丢（AT-24）。
// 新建规划的生成任务的卡片在发送条上方：失败后「重试」由这里的「生成」来做，发出的是上面现在显示、预览过的输入（红线 4），
// 不是第一次的请求。

import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { addDays, dayRange, formatLocalTime, parseHhMm, weekdayOf } from '../../../../shared/time.ts'
import type { LocalDate, PlanRequest, TaskListItem } from '../../../../shared/types.ts'
import { chosenName } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, shortDate } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { isTerminal, type GenJob } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { AiNotice } from '../ai/AiNotice.tsx'
import { MaterialPreviewPanel } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { useAiAvailability, useGenModel } from '../ai/SendTarget.tsx'
import type { VersionKind } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useNow, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import { dueShort } from '../pages/due-short.ts'
import {
  copyToEmptyWeekdays, dayLabel, horizonDates, initialPlanInputs, invalidWindowCount, mergeDay, minutesText, newWindowAt, planBlocker,
  plannableTasks, planRequest, startDateOf, unionMinutes, windowMinutes, type PlanBlocker, type PlanInputs, type WindowRow,
} from './plan-model.ts'
import { PlanWeekGrid } from './PlanWeekGrid.tsx'
import { planNoticeRows } from './notice-rows.ts'
import { previewReason, SendStatus } from './SendBar.tsx'
import { useRoving } from './roving.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 规划的预览依赖的数据：任务、项目（任务的项目名）、已有安排、记录。 */
export const PLAN_PREVIEW_KINDS: readonly VersionKind[] = ['projects', 'tasks', 'blocks', 'entries']

const BLOCKER_KEYS = {
  'no-windows': 'plan.blocker.no-windows',
  'invalid-windows': 'plan.blocker.invalid-windows',
  'no-tasks': 'plan.blocker.no-tasks',
} as const satisfies Record<PlanBlocker, string>

/** 规划请求里的勾选（预览面板据此判断显示的预览是按哪组勾选读的）；规划不能整类排除。 */
export function planSelectionOf(request: PlanRequest): PreviewSelection {
  return { exclusions: request.exclusions, excludeTypes: [], truncate: request.truncate }
}

/** 输入周历画 07:00 到 24:00（凌晨不画，和周视图一样折叠掉）。 */
const GRID_FROM = 7 * 60
const GRID_TO = 24 * 60
const HOUR_PX = 24

function Section({ id, title, meta, right, first, children }: {
  id: string
  title: string
  meta?: ReactNode
  right?: ReactNode
  first?: boolean
  children: ReactNode
}): ReactElement {
  return (
    <section className={`db-plan-sec${first === true ? ' db-plan-sec-first' : ''}`} aria-labelledby={`db-plan-h-${id}`}>
      <div className="db-plan-sec-head">
        <h2 className="db-plan-sec-title" id={`db-plan-h-${id}`}>{title}</h2>
        {meta === undefined ? null : <span className="db-plan-sec-meta">{meta}</span>}
        {right === undefined ? null : <span className="db-plan-sec-right">{right}</span>}
      </div>
      {children}
    </section>
  )
}

export function PlanInputsForm({ jobs }: { jobs: readonly GenJob[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const now = useNow(60_000)
  const [inputs, setInputsState] = useState<PlanInputs>(() => controller.planInputs ?? initialPlanInputs(today))
  const latest = useRef(inputs)
  // 窗口行的键：接着已有的最大值往下排（从总控里恢复的输入已经用了一些）。
  const keySeq = useRef(Math.max(0, ...Object.values(inputs.windows).flatMap(rows => rows.map(row => row.key))))
  const nextKey = (): number => {
    keySeq.current += 1
    return keySeq.current
  }
  const setInputs = (next: PlanInputs): void => {
    latest.current = next
    setInputsState(next)
    controller.planInputs = next
  }
  // 选中的一段（周历下面一行改它的起止）；focusStart：键盘选中时焦点进开始时刻。
  const [selected, setSelected] = useState<{ key: number; focusStart: boolean } | null>(null)
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const open = plannableTasks(tasks.data ?? [])
  const request = planRequest(inputs, open, today)
  const blocker = planBlocker(request, invalidWindowCount(inputs, today))
  const startDate = startDateOf(inputs, today)
  const dates = horizonDates(inputs.horizon, startDate)
  const range = dates.length === 0 ? null : dayRange(dates[0] ?? startDate, dates.at(-1) ?? startDate, tz)
  const calendar = useQuery('blocks.range', range === null ? null : { from: range.start, to: range.end }, ['blocks', 'tasks', 'projects'])
  // 预览按「哪些任务、哪几天、是否纳入记录」保留上一次的结果（改窗口、勾排除项时不整个闪一下）。
  const retainKey = `${request.horizon}:${request.startDate}:${request.taskIds.join(',')}:${request.includeEntries ? 'entries' : 'none'}`
  const preview = useRetainedQuery('plans.preview', blocker === null ? { request } : null, PLAN_PREVIEW_KINDS, retainKey)
  const data = preview.data
  const basis = preview.dataParams === null ? null : planSelectionOf(preview.dataParams.request)
  const availability = useAiAvailability()
  const model = useGenModel()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const running = jobs.some(job => !isTerminal(job.state))
  const [busy, setBusy] = useState(false)
  const [startError, setStartError] = useState<ErrorInfo | null>(null)
  const sending = useRef(false)
  const body = useRef<HTMLDivElement>(null)
  const roving = useRoving(body)
  // 只有显示的就是这次输入的预览时才能生成（同 CoachPanel：发送前看到的就是要发出的，红线 4）。
  const canGenerate = blocker === null && data !== null && !preview.loading && preview.error === null
    && budget !== null && budgetAllowsSending(budget) && availability.kind === 'ready' && !busy && !running

  // 第一次使用 AI：生成按钮上方换成说明那一屏，点「知道了，继续」才发送（取消什么都不发、不记偏好）。
  const [notice, setNotice] = useState(false)
  // 取消（按钮和 Esc 共用）：关掉说明，焦点回到发送按钮
  const cancelNotice = (): void => {
    setNotice(false)
    setTimeout(() => generateButton.current?.focus(), 0)
  }
  const generateButton = useRef<HTMLButtonElement>(null)
  const requestGenerate = (): void => {
    if (!canGenerate || sending.current) return
    if (controller.needsAiNotice()) {
      setNotice(true)
      return
    }
    run(generate())
  }
  const acknowledge = async (): Promise<void> => {
    if (sending.current) return
    await controller.acknowledgeAiNotice()
    setNotice(false)
    await generate()
  }

  const generate = async (): Promise<void> => {
    if (!canGenerate || sending.current) return
    sending.current = true
    const host = availability.host
    try {
      setBusy(true)
      setStartError(null)
      await controller.generatePlan({ request, planId: null, note: '', hostId: host.id })
      // 之前失败、取消的新建规划被这一次取代：它们的提示一起关掉（发起成功之后：没发出去的话它们的原因还要留着）。
      // 已经生成、还没看的那份不关，「查看」还在。
      for (const job of jobs) if (isTerminal(job.state) && job.state !== 'done') controller.dismissJob(job.jobId)
    } catch (failure: unknown) {
      run(controller.refreshStatus())
      setStartError(errorInfoOf(failure))
      preview.reload()
    } finally {
      setBusy(false)
      sending.current = false
    }
  }

  const setSelection = (selection: PreviewSelection): void => {
    setInputs({ ...latest.current, selection })
  }
  const setRows = (date: LocalDate, rows: readonly WindowRow[]): void => {
    const current = latest.current
    setInputs({ ...current, windows: { ...current.windows, [date]: rows } })
  }
  const nowMinutes = parseHhMm(formatLocalTime(now, tz)) ?? 0

  const refocus = useRef<string | null>(null)
  useEffect(() => {
    const fk = refocus.current
    if (fk === null) return
    refocus.current = null
    body.current?.querySelector<HTMLElement>(`[data-fk="${fk}"]`)?.focus()
  })

  // 检查器里改起止时先不合并：起止分两步改，中间态（比如先把开始提前盖住旁边一段）一合并就会悄悄吞掉别的窗口且不能撤销。
  // 收起检查器（点完成、选中别的窗口、取消选中、加窗口）时才把这一天搭上的窗口并成一段，和在周历上拖选一致。
  const settle = (): void => {
    if (selected === null) return
    const date = Object.keys(latest.current.windows).find(day => (latest.current.windows[day] ?? []).some(row => row.key === selected.key))
    if (date === undefined) return
    const rows = latest.current.windows[date] ?? []
    const merged = mergeDay(rows, selected.key)
    const same = merged.length === rows.length && merged.every((row, index) => {
      const old = rows[index]
      return old !== undefined && row.key === old.key && row.start === old.start && row.end === old.end
    })
    if (!same) setRows(date, merged)
  }
  const addWindow = (date: LocalDate): void => {
    settle()
    const rows = latest.current.windows[date] ?? []
    const row = newWindowAt(rows, date === today, nowMinutes, nextKey())
    if (row === null) {
      // 排满了（或今天只剩过去的时间）：不再堆出重叠的窗口
      controller.toast(t('plan.win.dayFull'))
      return
    }
    // 新窗口接在别的窗口旁边时并进去，同拖选
    const merged = mergeDay([...rows, row], row.key)
    setRows(date, merged)
    setSelected({ key: merged.find(item => item.key === row.key)?.key ?? row.key, focusStart: true })
  }
  const dragWindow = (date: LocalDate, start: number, end: number): void => {
    settle()
    const key = nextKey()
    const row: WindowRow = { key, start: minutesText(start), end: end >= 24 * 60 ? '00:00' : minutesText(end) }
    const merged = mergeDay([...(latest.current.windows[date] ?? []), row], key)
    setRows(date, merged)
    const kept = merged.find(item => item.key === key) ?? merged.find((item) => {
      const minutes = windowMinutes(item)
      return typeof minutes === 'object' && minutes.start <= start && minutes.end >= end
    })
    setSelected({ key: kept?.key ?? key, focusStart: false })
  }
  const removeWindow = (key: number): void => {
    const date = Object.keys(latest.current.windows).find(day => (latest.current.windows[day] ?? []).some(row => row.key === key))
    if (date === undefined) return
    const rows = latest.current.windows[date] ?? []
    const was = rows.find(row => row.key === key)
    if (was === undefined) return
    const remaining = rows.filter(row => row.key !== key)
    setRows(date, remaining)
    setSelected(null)
    // 被删的按钮（或检查器里的「删除」）卸载以后焦点会掉到 body，键盘用户要从页面顶部重新 Tab：
    // 交给同一天相邻的一段，没有就交给这一天的日期头（渲染完再移，见下面的 effect）
    const neighbour = remaining[Math.min(rows.indexOf(was), remaining.length - 1)]
    refocus.current = neighbour === undefined ? `planDay:${date}` : `planWin:${neighbour.key}`
    controller.toast(t('plan.win.removed', { w: `${dayLabel(locale, date)} ${was.start}–${was.end}` }), 'info', {
      label: t('block.undo'),
      undo: true,
      run: () => {
        const current = latest.current.windows[date] ?? []
        setRows(date, [...current, was])
      },
    })
  }

  // 周历下面一行改起止的那一段。
  const selectedRow = selected === null
    ? null
    : (() => {
      for (const [date, rows] of Object.entries(latest.current.windows)) {
        const row = rows.find(item => item.key === selected.key)
        if (row !== undefined) return { date, row }
      }
      return null
    })()
  const windowCount = dates.flatMap(date => inputs.windows[date] ?? [])
  const goodWindows = windowCount.map(row => windowMinutes(row)).filter(value => typeof value === 'object')
  const badCount = windowCount.length - goodWindows.length
  // 合计按每天的并集算：重叠的部分不重复计（和发给主进程的 planWindows 一致）
  const totalMinutes = dates
    .flatMap(date => unionMinutes(inputs.windows[date] ?? []))
    .reduce((sum, value) => sum + (value.end - value.start), 0)
  const windowDays = dates.filter(date => (inputs.windows[date] ?? []).length > 0).length
  const windowsMeta = windowCount.length === 0
    ? t('plan.win.none')
    : t(badCount > 0 ? 'plan.win.metaBad' : 'plan.win.meta', {
      days: t(pluralUiKey(locale, 'plan.dayCount', windowDays), { n: windowDays }),
      ranges: t(pluralUiKey(locale, 'plan.rangeCount', goodWindows.length), { n: goodWindows.length }),
      d: formatDuration(locale, totalMinutes * 60_000),
      bad: badCount,
    })

  const chosen = open.filter(item => !inputs.uncheckedTasks.includes(item.task.id)).length
  const reason = blocker === null
    ? previewReason(t, { data, basis, loading: preview.loading, error: preview.error })
    : { kind: blocker === 'invalid-windows' ? 'warn' as const : 'info' as const, text: t(BLOCKER_KEYS[blocker]) }

  return (
    <>
      <div className="db-page-scroll" data-keep-scroll="plan-new" ref={body} onFocus={roving.onFocus} onKeyDown={roving.onKeyDown}>
        <div className="db-col db-plan-col db-plan-inputs">
          <Section id="horizon" title={t('plan.horizon')} first>
            <HorizonPicker inputs={inputs} today={today} dates={dates} onChange={(next) => {
              setInputs(next)
              setSelected(null)
            }}
            />
          </Section>
          <Section
            id="windows"
            title={t('plan.windows')}
            meta={(
              <>
                {windowsMeta}
                <span className="db-plan-sec-note">{t('plan.windowsNote')}</span>
              </>
            )}
          >
            <PlanWeekGrid
              mode="input"
              dates={dates}
              existing={calendar.data?.blocks ?? []}
              tz={tz}
              today={today}
              nowMin={nowMinutes}
              from={GRID_FROM}
              to={GRID_TO}
              hourPx={HOUR_PX}
              windows={inputs.windows}
              selected={selectedRow === null ? null : selectedRow.row.key}
              onAdd={addWindow}
              onSelect={(key, viaKeyboard) => {
                settle()
                setSelected(selected?.key === key ? null : { key, focusStart: viaKeyboard })
              }}
              onRemove={removeWindow}
              onDrag={dragWindow}
            />
            {selectedRow === null || selected === null
              ? null
              : (
                <WindowInspector
                  key={selected.key}
                  date={selectedRow.date}
                  row={selectedRow.row}
                  autoFocus={selected.focusStart}
                  canCopy={inputs.horizon === 'next7'}
                  onChange={(next) => {
                    const rows = latest.current.windows[selectedRow.date] ?? []
                    setRows(selectedRow.date, rows.map(item => (item.key === next.key ? next : item)))
                  }}
                  onRemove={() => {
                    removeWindow(selectedRow.row.key)
                  }}
                  onDone={() => {
                    settle()
                    setSelected(null)
                  }}
                  onCopy={() => {
                    const before = latest.current
                    const next = copyToEmptyWeekdays(before, selectedRow.date, dates, nextKey)
                    const copied = dates.filter(date => (before.windows[date] ?? []).length === 0 && (next.windows[date] ?? []).length > 0)
                      .length
                    if (next !== before) setInputs(next)
                    controller.toast(copied > 0 ? t(pluralUiKey(locale, 'plan.win.copied', copied), { n: copied }) : t('plan.win.copiedNone'))
                  }}
                />
              )}
          </Section>
          <Section
            id="tasks"
            title={t('plan.tasksTitle')}
            meta={tasks.data === null ? undefined : `${chosen} / ${open.length}`}
            right={open.length === 0
              ? undefined
              : (
                <>
                  <Button
                    size="sm"
                    variant="quiet"
                    label={t('plan.tasksAll')}
                    onClick={() => {
                      setInputs({ ...inputs, uncheckedTasks: [] })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="quiet"
                    label={t('plan.tasksNone')}
                    onClick={() => {
                      setInputs({ ...inputs, uncheckedTasks: open.map(item => item.task.id) })
                    }}
                  />
                </>
              )}
          >
            <TaskPicker tasks={open} loaded={tasks.data !== null} inputs={inputs} onChange={setInputs} />
          </Section>
          <Section id="material" title={t('plan.material')}>
            <label className="db-plan-switch">
              <Switch
                checked={inputs.includeEntries}
                onChange={(checked) => {
                  setInputs({ ...inputs, includeEntries: checked })
                }}
              />
              <span>{t('plan.includeEntries')}</span>
            </label>
            <p className="db-plan-switch-hint">{t('plan.includeEntriesHint')}</p>
            {blocker === null
              ? (
                <MaterialPreviewPanel
                  preview={data}
                  basis={basis}
                  loading={preview.loading}
                  error={preview.error}
                  onReload={preview.reload}
                  selection={inputs.selection}
                  onSelectionChange={setSelection}
                  typeExclusion={false}
                  noEntriesNote={inputs.includeEntries ? t('preview.noEntries.plan') : t('plan.pv.noEntriesOff')}
                />
              )
              : (
                <div className="db-pv" data-blocker={blocker}>
                  <div className="db-pv-head"><span className="db-pv-title">{t('plan.pv.waitTitle')}</span></div>
                  <p className="db-pv-loading">{t('plan.pv.wait')}</p>
                </div>
              )}
          </Section>
        </div>
      </div>
      <footer className="db-plan-dock db-col" aria-label={t('plan.dock.label')}>
        {jobs.map(job => (
          <JobStatus
            key={job.jobId}
            job={job}
            // 在这一页上完成的新规划由总控直接跳过去；窗口重新载入后从 gen.jobs 恢复的、完成了还没看的，要能从这里打开。
            onOpen={job.target === null
              ? undefined
              : () => {
                const target = job.target
                if (target === null) return
                controller.navigate({ name: 'plan', id: target.id })
                controller.markJobSeen(job.jobId)
              }}
            retry={{
              run: requestGenerate,
              disabled: !canGenerate,
            }}
          />
        ))}
        {startError === null ? null : <ErrorText error={startError} />}
        {notice && availability.kind === 'ready'
          ? (
            <div className="db-plan-noticewrap" data-where="new">
              <AiNotice
                rows={planNoticeRows(t, locale, {
                  request,
                  data,
                  selection: inputs.selection,
                  basis,
                  target: `${availability.host.profile} · ${chosenName(t, model, availability.host)}`,
                })}
                profile={availability.host.profile}
                model={chosenName(t, model, availability.host)}
                onCancel={cancelNotice}
                actions={(
                  <>
                    <Button label={t('plan.cancel')} onClick={cancelNotice} />
                    <Button
                      variant="primary"
                      label={t('aiNotice.continue')}
                      data-autofocus=""
                      onClick={() => {
                        run(acknowledge())
                      }}
                    />
                  </>
                )}
              />
            </div>
          )
          : null}
        <div className="db-plan-bar">
          <SendStatus availability={availability} reason={reason} model={model} />
          <span className="db-spacer" />
          <Button
            ref={generateButton}
            variant="primary"
            label={busy ? t('plan.generating') : t('plan.generate')}
            disabled={!canGenerate}
            tip={t('plan.genNote')}
            onClick={requestGenerate}
          />
        </div>
      </footer>
    </>
  )
}

interface HorizonPickerProps {
  inputs: PlanInputs
  today: LocalDate
  dates: readonly LocalDate[]
  onChange: (next: PlanInputs) => void
}

function HorizonPicker({ inputs, today, dates, onChange }: HorizonPickerProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tomorrow = addDays(today, 1)
  const nextMonday = addDays(today, ((8 - weekdayOf(today)) % 7) || 7)
  return (
    <div className="db-plan-horizon">
      <Segmented
        label={t('plan.horizon')}
        value={inputs.horizon}
        items={[
          { value: 'day', label: t('plans.horizon.day') },
          { value: 'next7', label: t('plan.horizon.next7From', { date: shortDate(today) }) },
        ]}
        onChange={(horizon) => {
          onChange({ ...inputs, horizon })
        }}
      />
      {inputs.horizon === 'day'
        ? (
          <DateField
            label={t('plan.date')}
            value={startDateOf(inputs, today)}
            today={today}
            min={today}
            clearLabel={null}
            quick={[
              { label: t('plan.date.today'), date: today },
              { label: t('plan.date.tomorrow'), date: tomorrow },
              { label: t('plan.date.nextMon'), hint: shortDate(nextMonday), date: nextMonday },
            ]}
            onChange={(date) => {
              if (date !== null) onChange({ ...inputs, date })
            }}
          />
        )
        : (
          <span className="db-plan-range">
            {t('plan.rangeText', { from: dayLabel(locale, dates[0] ?? today), to: dayLabel(locale, dates.at(-1) ?? today) })}
          </span>
        )}
    </div>
  )
}

interface WindowInspectorProps {
  date: LocalDate
  row: WindowRow
  autoFocus: boolean
  canCopy: boolean
  onChange: (next: WindowRow) => void
  onRemove: () => void
  onDone: () => void
  onCopy: () => void
}

/** 周历下面一行：选中那一段的起止（TimeField，可以键入）、时长、复制到其余空着的工作日、删除、完成。 */
function WindowInspector({ date, row, autoFocus, canCopy, onChange, onRemove, onDone, onCopy }: WindowInspectorProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const day = dayLabel(locale, date)
  const minutes = windowMinutes(row)
  const root = useRef<HTMLDivElement>(null)
  // 键盘加窗口、选中窗口时焦点进开始时刻：TimeField 的 autoFocus 只是留个 data-autofocus 记号，
  // 只有 Popover、Modal 打开时会去找它，这里不在它们里面，要自己移焦点。检查器按选中的键重挂，所以只在刚出现时做一次。
  useEffect(() => {
    if (!autoFocus) return
    const input = root.current?.querySelector<HTMLInputElement>('[data-autofocus]')
    input?.focus({ preventScroll: true })
    input?.select()
  }, [])
  return (
    <div className="db-plan-insp" ref={root} role="group" aria-label={t('plan.insp.label', { day })}>
      <span className="db-plan-insp-day">{day}</span>
      <span className="db-timefield-range db-plan-insp-range">
        <TimeField
          label={t('plan.insp.start', { day })}
          value={row.start}
          autoFocus={autoFocus}
          onChange={(start) => {
            onChange({ ...row, start })
          }}
        />
        <span aria-hidden="true">–</span>
        <TimeField
          label={t('plan.insp.end', { day })}
          value={row.end}
          end
          startValue={row.start}
          onChange={(end) => {
            onChange({ ...row, end })
          }}
        />
      </span>
      <span className="db-plan-insp-dur">{typeof minutes === 'object' ? formatDuration(locale, (minutes.end - minutes.start) * 60_000) : ''}</span>
      <span className="db-plan-insp-actions">
        {canCopy ? <Button size="sm" variant="quiet" label={t('plan.copyToWeekdays')} onClick={onCopy} /> : null}
        <Button size="sm" variant="quiet" icon="trash" label={t('plan.insp.remove')} onClick={onRemove} />
        <Button size="sm" label={t('plan.insp.done')} onClick={onDone} />
      </span>
      {minutes === 'invalid-range' ? <span className="db-plan-insp-errs"><span className="db-field-error" role="alert">{t('plan.window.invalid')}</span></span> : null}
      {minutes === 'incomplete' ? <span className="db-plan-insp-errs"><span className="db-field-error" role="alert">{t('plan.window.incomplete')}</span></span> : null}
    </div>
  )
}

interface TaskPickerProps {
  tasks: readonly TaskListItem[]
  loaded: boolean
  inputs: PlanInputs
  onChange: (next: PlanInputs) => void
}

/** 要排的任务（P-01）：默认全部未完成、未归档，可以取消勾选。一组一个 Tab 停点，↑↓ Home End 移动。 */
function TaskPicker({ tasks, loaded, inputs, onChange }: TaskPickerProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  if (!loaded) {
    return (
      <div className="db-plan-tasks" aria-busy="true">
        {[78, 64, 86, 58, 72, 66].map(width => (
          <div key={width} className="db-plan-task-skel">
            <Skeleton width={16} height={16} />
            <Skeleton width={`${width}%`} height={12} />
          </div>
        ))}
      </div>
    )
  }
  if (tasks.length === 0) {
    return (
      <div className="db-plan-tasks-empty">
        <Icon name="info" className="db-icon-12" />
        <span>{t('plan.tasksEmpty')}</span>
      </div>
    )
  }
  return (
    <div className="db-plan-tasks" role="group" aria-label={t('plan.tasksLabel')}>
      {tasks.map((item) => {
        const { task } = item
        const due = task.dueDate === null ? null : dueShort(locale, task.dueDate, today)
        const overdue = task.dueDate !== null && task.dueDate < today
        return (
          <label key={task.id} className={`db-plan-task ${colorClass(item.projectColor)}`} title={task.title}>
            <Checkbox
              label={task.title}
              checked={!inputs.uncheckedTasks.includes(task.id)}
              data-roving="plan-tasks"
              tabIndex={-1}
              onChange={(checked) => {
                const others = inputs.uncheckedTasks.filter(id => id !== task.id)
                onChange({ ...inputs, uncheckedTasks: checked ? others : [...others, task.id] })
              }}
            />
            <span className="db-dot" aria-hidden="true" />
            <span className="db-plan-task-title">{task.title}</span>
            <span className="db-plan-task-meta">
              {item.projectName ?? t('common.noProject')}
              <span className="db-plan-sep" aria-hidden="true">·</span>
              {due === null ? null : <><span data-tone={due.today ? 'today' : overdue ? 'overdue' : undefined}>{due.text}</span><span className="db-plan-sep" aria-hidden="true">·</span></>}
              {task.estimateMinutes === null ? t('plan.noEstimate') : t('common.minutes', { minutes: task.estimateMinutes })}
            </span>
          </label>
        )
      })}
    </div>
  )
}
