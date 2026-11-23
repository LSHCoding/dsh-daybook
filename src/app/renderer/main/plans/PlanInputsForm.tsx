// 规划的输入（需求 P-01、5.9、4.6 第 1 至 4 步，design-spec 10.8）：
// 一天（选日期）或未来七天；每天可以填多段可用窗口（起止 HH:mm），默认全空，没有窗口不能生成（提示先给出可用时间）；
// 考虑的任务默认全部未完成、未归档，可以取消勾选；可以勾选「纳入这些任务的记录」。
// 生成前总有预览（需求覆盖审查 1）：将发送的任务、已有安排的数量和形式、可用窗口、（勾选时）记录，可以逐条排除；
// 按钮旁写「将发送到：{profile} · {模型名}」。输入存在总控里，离开规划页、生成失败都不丢（AT-24）。
// 新建规划的生成任务的卡片也在这里，挨着发送目标行：失败后「重试」由这里的「生成」来做，发出的是上面现在显示、预览过的输入
// （红线 4），不是第一次的请求。

import { useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import { weekdayOf } from '../../../../shared/time.ts'
import type { LocalDate, PlanRequest, TaskListItem } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dueText, shortDate } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { isTerminal, type GenJob } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { SendTargetLine, useAiAvailability } from '../ai/SendTarget.tsx'
import type { VersionKind } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import {
  copyToEmptyWeekdays, horizonDates, initialPlanInputs, invalidWindowCount, planBlocker, plannableTasks, planRequest, startDateOf,
  windowMinutes, type PlanBlocker, type PlanInputs, type WindowRow,
} from './plan-model.ts'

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

export function PlanInputsForm({ jobs }: { jobs: readonly GenJob[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const today = useToday()
  const [inputs, setInputsState] = useState<PlanInputs>(() => controller.planInputs ?? initialPlanInputs(today))
  // 窗口行的键：接着已有的最大值往下排（从总控里恢复的输入已经用了一些）。
  const keySeq = useRef(Math.max(0, ...Object.values(inputs.windows).flatMap(rows => rows.map(row => row.key))))
  const nextKey = (): number => {
    keySeq.current += 1
    return keySeq.current
  }
  const setInputs = (next: PlanInputs): void => {
    setInputsState(next)
    controller.planInputs = next
  }
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const open = plannableTasks(tasks.data ?? [])
  const request = planRequest(inputs, open, today)
  const blocker = planBlocker(request, invalidWindowCount(inputs, today))
  const dates = horizonDates(inputs.horizon, startDateOf(inputs, today))
  // 预览按「哪些任务、哪几天、是否纳入记录」保留上一次的结果（改窗口、勾排除项时不整个闪一下）。
  const retainKey = `${request.horizon}:${request.startDate}:${request.taskIds.join(',')}:${request.includeEntries ? 'entries' : 'none'}`
  const preview = useRetainedQuery('plans.preview', blocker === null ? { request } : null, PLAN_PREVIEW_KINDS, retainKey)
  const data = preview.data
  const basis = preview.dataParams === null ? null : planSelectionOf(preview.dataParams.request)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const running = jobs.some(job => !isTerminal(job.state))
  const [busy, setBusy] = useState(false)
  const [startError, setStartError] = useState<ErrorInfo | null>(null)
  const sending = useRef(false)
  // 只有显示的就是这次输入的预览时才能生成（同 CoachPanel：发送前看到的就是要发出的，红线 4）。
  const canGenerate = blocker === null && data !== null && !preview.loading && preview.error === null
    && budget !== null && budgetAllowsSending(budget) && availability.kind === 'ready' && !busy && !running

  const generate = async (): Promise<void> => {
    if (!canGenerate || sending.current) return
    sending.current = true
    const host = availability.host
    try {
      if (!(await controller.ensureAiNotice(host))) return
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
    setInputs({ ...inputs, selection })
  }

  return (
    <section className="db-section db-plan-inputs" aria-labelledby="db-plan-inputs">
      <h2 className="db-section-title" id="db-plan-inputs">{t('plan.inputs')}</h2>
      <HorizonPicker inputs={inputs} today={today} onChange={setInputs} />
      <WindowsEditor inputs={inputs} dates={dates} nextKey={nextKey} onChange={setInputs} />
      <TaskPicker tasks={open} loaded={tasks.data !== null} inputs={inputs} onChange={setInputs} />
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={inputs.includeEntries}
          onChange={(event) => {
            setInputs({ ...inputs, includeEntries: event.target.checked })
          }}
        />
        {t('plan.includeEntries')}
      </label>
      <p className="db-field-hint">{t('plan.includeEntriesHint')}</p>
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
            noEntriesNote={t('preview.noEntries.plan')}
          />
        )
        : <p className="db-notice" role="note" data-blocker={blocker}>{t(BLOCKER_KEYS[blocker])}</p>}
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
            run: () => {
              run(generate())
            },
            disabled: !canGenerate,
          }}
        />
      ))}
      {/* 发送目标行紧挨着卡片的「重试」和下面的「生成规划」：两个都按它发送。 */}
      <SendTargetLine availability={availability} />
      {startError === null ? null : <ErrorText error={startError} />}
      <div className="db-row">
        <span className="db-spacer" />
        <button
          type="button"
          className="db-button db-button-primary"
          disabled={!canGenerate}
          onClick={() => {
            run(generate())
          }}
        >
          {busy ? t('plan.generating') : t('plan.generate')}
        </button>
      </div>
    </section>
  )
}

interface HorizonPickerProps {
  inputs: PlanInputs
  today: LocalDate
  onChange: (next: PlanInputs) => void
}

function HorizonPicker({ inputs, today, onChange }: HorizonPickerProps): ReactElement {
  const t = useT()
  const name = useId()
  const dateId = useId()
  return (
    <div className="db-field">
      <span className="db-field-label">{t('plan.horizon')}</span>
      <div className="db-segmented" role="radiogroup" aria-label={t('plan.horizon')}>
        <label className="db-segmented-option">
          <input
            type="radio"
            name={name}
            checked={inputs.horizon === 'day'}
            onChange={() => {
              onChange({ ...inputs, horizon: 'day' })
            }}
          />
          {t('plans.horizon.day')}
        </label>
        <label className="db-segmented-option">
          <input
            type="radio"
            name={name}
            checked={inputs.horizon === 'next7'}
            onChange={() => {
              onChange({ ...inputs, horizon: 'next7' })
            }}
          />
          {t('plan.horizon.next7From', { date: shortDate(today) })}
        </label>
      </div>
      {inputs.horizon === 'day'
        ? (
          <label className="db-field-inline db-plan-date" htmlFor={dateId}>
            <span className="db-field-label">{t('plan.date')}</span>
            <input
              id={dateId}
              type="date"
              className="db-input db-input-date"
              value={startDateOf(inputs, today)}
              min={today}
              onChange={(event) => {
                onChange({ ...inputs, date: event.target.value })
              }}
            />
          </label>
        )
        : null}
    </div>
  )
}

interface WindowsEditorProps {
  inputs: PlanInputs
  dates: readonly LocalDate[]
  nextKey: () => number
  onChange: (next: PlanInputs) => void
}

/** 每天的可用窗口（P-01）：可以多段，默认全空；结束填 00:00 表示到当天结束。 */
function WindowsEditor({ inputs, dates, nextKey, onChange }: WindowsEditorProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const setRows = (date: LocalDate, rows: readonly WindowRow[]): void => {
    onChange({ ...inputs, windows: { ...inputs.windows, [date]: rows } })
  }
  return (
    <div className="db-field">
      <span className="db-field-label">{t('plan.windows')}</span>
      <p className="db-field-hint">{t('plan.windowsHint')}</p>
      <ul className="db-plan-days" aria-label={t('plan.windows')}>
        {dates.map((date) => {
          const rows = inputs.windows[date] ?? []
          const dayLabel = `${shortDate(date)} ${weekdayName(locale, weekdayOf(date))}`
          return (
            <li key={date} className="db-plan-day" data-date={date}>
              <span className="db-plan-day-label">{dayLabel}</span>
              <div className="db-plan-day-windows">
                {rows.length === 0 ? <span className="db-muted">{t('plan.noWindow')}</span> : null}
                {rows.map((row) => {
                  const issue = windowMinutes(row)
                  return (
                    <span key={row.key} className="db-plan-window" data-invalid={typeof issue === 'string' ? issue : undefined}>
                      <input
                        type="time"
                        className="db-input db-input-time"
                        aria-label={t('plan.windowStart', { day: dayLabel })}
                        value={row.start}
                        onChange={(event) => {
                          setRows(date, rows.map(item => (item.key === row.key ? { ...item, start: event.target.value } : item)))
                        }}
                      />
                      <span aria-hidden="true">–</span>
                      <input
                        type="time"
                        className="db-input db-input-time"
                        aria-label={t('plan.windowEnd', { day: dayLabel })}
                        value={row.end}
                        onChange={(event) => {
                          setRows(date, rows.map(item => (item.key === row.key ? { ...item, end: event.target.value } : item)))
                        }}
                      />
                      <button
                        type="button"
                        className="db-icon-button"
                        aria-label={t('plan.removeWindow', { day: dayLabel })}
                        onClick={() => {
                          setRows(date, rows.filter(item => item.key !== row.key))
                        }}
                      >
                        <Icon name="close" />
                      </button>
                      {typeof issue === 'string'
                        ? <span className="db-form-error">{issue === 'incomplete' ? t('plan.window.incomplete') : t('plan.window.invalid')}</span>
                        : null}
                    </span>
                  )
                })}
              </div>
              <span className="db-row db-plan-day-actions">
                <button
                  type="button"
                  className="db-button db-button-small"
                  aria-label={t('plan.addWindowFor', { day: dayLabel })}
                  onClick={() => {
                    setRows(date, [...rows, { key: nextKey(), start: '', end: '' }])
                  }}
                >
                  <Icon name="plus" />
                  {t('plan.addWindow')}
                </button>
                {rows.length > 0 && dates.length > 1
                  ? (
                    <button
                      type="button"
                      className="db-link"
                      onClick={() => {
                        onChange(copyToEmptyWeekdays(inputs, date, dates, nextKey))
                      }}
                    >
                      {t('plan.copyToWeekdays')}
                    </button>
                  )
                  : null}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

interface TaskPickerProps {
  tasks: readonly TaskListItem[]
  loaded: boolean
  inputs: PlanInputs
  onChange: (next: PlanInputs) => void
}

/** 考虑的任务（P-01）：默认全部未完成、未归档，可以取消勾选。 */
function TaskPicker({ tasks, loaded, inputs, onChange }: TaskPickerProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const chosen = tasks.filter(item => !inputs.uncheckedTasks.includes(item.task.id)).length
  return (
    <div className="db-field">
      <div className="db-row">
        <span className="db-field-label">{t('plan.tasks', { chosen, total: tasks.length })}</span>
        <span className="db-spacer" />
        <button
          type="button"
          className="db-link"
          onClick={() => {
            onChange({ ...inputs, uncheckedTasks: [] })
          }}
        >
          {t('plan.tasksAll')}
        </button>
        <button
          type="button"
          className="db-link"
          onClick={() => {
            onChange({ ...inputs, uncheckedTasks: tasks.map(item => item.task.id) })
          }}
        >
          {t('plan.tasksNone')}
        </button>
      </div>
      {loaded && tasks.length === 0 ? <p className="db-field-hint">{t('plan.tasksEmpty')}</p> : null}
      <ul className="db-check-list db-plan-tasks" aria-label={t('plan.tasksLabel')}>
        {tasks.map((item) => {
          const { task } = item
          const details = [
            item.projectName ?? t('common.noProject'),
            task.dueDate === null ? null : dueText(locale, task.dueDate, today, false),
            task.estimateMinutes === null ? t('plan.noEstimate') : t('common.minutes', { minutes: task.estimateMinutes }),
          ].filter(value => value !== null)
          return (
            <li key={task.id}>
              <label className="db-check-label">
                <input
                  type="checkbox"
                  checked={!inputs.uncheckedTasks.includes(task.id)}
                  onChange={(event) => {
                    const unchecked = event.target.checked
                      ? inputs.uncheckedTasks.filter(id => id !== task.id)
                      : [...inputs.uncheckedTasks, task.id]
                    onChange({ ...inputs, uncheckedTasks: unchecked })
                  }}
                />
                <span>{task.title}</span>
              </label>
              <span className="db-muted">{details.join(' · ')}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
