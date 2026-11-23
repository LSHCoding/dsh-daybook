// 规划草案（需求 P-02、P-03、P-04、5.9、4.6 第 5 至 7 步，design-spec 10.8）：
// - 建议时间块按天列出，每条带理由、假设和程序校验的结果（问题逐条写明原因），有问题的默认不勾选，确认不了的（时间已过、跨午夜、
//   任务不存在……）要先编辑；可以改起止和任务（存进这一版，改后主进程立即重新校验）；
// - 候选新任务列成可勾选的行，可以改标题和项目；无法安排的事项和总的假设单独列出；
// - 「确认所选」先列出将创建的清单（PlanConfirmDialog），确认后汇总已创建和没创建的（不显示全部完成），已创建的可以打开。
//   规划产生的建议在这里确认，不进待确认页的「全部」（第 19 节冲突 7）；规划失败、取消或只查看都不改日历。

import { useRef, useState, type ReactElement } from 'react'
import type { CalendarBlock, ConfirmOutcome, Id, LocalDate, PlanDetail } from '../../../../shared/types.ts'
import { weekdayName } from '../../../../shared/i18n/common.ts'
import { dayRange, formatLocalTime, localDateOf, weekdayOf } from '../../../../shared/time.ts'
import { crossesLocalMidnight } from '../../../../shared/time-rules.ts'
import { errorInfoOf, run } from '../../api.ts'
import { shortDate, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { openCreated } from '../ai/sources.ts'
import { useDirtyReport, type ReportDirty } from '../ai/VersionSelect.tsx'
import { adjustedBlockTimes, blockTimeFields, toDraft } from '../block-form-model.ts'
import { useController, useMain, useQuery } from '../hooks.ts'
import {
  blockSelected, confirmEntries, confirmItems, countOutcomes, createdKeys, draftBlocks, draftNewTasks, groupByDay, horizonDates,
  matchOutcomes, newTaskSelected, taskTitleOf, type ConfirmEntry, type DraftBlock, type DraftNewTask, type Touched,
} from './plan-model.ts'
import { PlanConfirmDialog } from './PlanConfirmDialog.tsx'
import { IssueList } from './PlanIssues.tsx'

/** 确认结果的汇总（P-03「失败时说明已成功和未成功的部分」）。 */
type Summary =
  | { kind: 'result'; created: Array<{ key: string; label: string; open: { type: 'task' | 'block' | 'entry'; id: Id } | null; already: boolean }>; failed: Array<{ key: string; label: string; reason: string }> }
  | { kind: 'counts'; created: number; notCreated: number }
  | { kind: 'error'; reason: string }

const NEW_TASK_VALUE = '#new'

interface PlanDraftProps {
  detail: PlanDetail
  /** 编辑框的内容相对打开时有改动：页面据此固定在这一版，不让新版本盖掉（useVersionHold）。 */
  onDirtyChange: ReportDirty
}

export function PlanDraft({ detail, onDirtyChange }: PlanDraftProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const { version } = detail
  const blocks = draftBlocks(detail, tz)
  const newTasks = draftNewTasks(detail)
  const [touched, setTouched] = useState<Touched>({})
  const [confirmedHere, setConfirmedHere] = useState<ReadonlySet<string>>(new Set())
  const created = createdKeys(detail, confirmedHere)
  const [mustDecide, setMustDecide] = useState<ReadonlySet<string>>(new Set())
  const [failedOverlaps, setFailedOverlaps] = useState<Readonly<Record<string, CalendarBlock[]>>>({})
  const [entries, setEntries] = useState<ConfirmEntry[] | null>(null)
  const [busy, setBusy] = useState(false)
  const executing = useRef(false)
  const [summary, setSummary] = useState<Summary | null>(null)
  const dates = horizonDates(version.request.horizon, version.request.startDate)
  const first = dates.at(0)
  const last = dates.at(-1)
  const range = first === undefined || last === undefined ? null : dayRange(first, last, tz)
  // 重叠的已有块只给了 ID：读规划范围里的日历，写出「与『周会』重叠」。
  const calendar = useQuery('blocks.range', range === null ? null : { from: range.start, to: range.end }, ['blocks', 'tasks'])
  const existing = new Map((calendar.data?.blocks ?? []).map(item => [item.block.id, item]))
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const projectNames = new Map((projects.data ?? []).map(project => [project.id, project.name]))

  const taskLabel = (block: DraftBlock): string => {
    if (block.taskId !== null) return taskTitleOf(detail.taskTitles, block.taskId) ?? t('proposals.unknownTask')
    const task = newTasks[block.newTaskIndex]
    return task === undefined ? t('plan.noTask') : t('proposals.newTask', { title: task.title })
  }
  const blockText = (index: number): string => {
    const other = blocks[index]
    if (other === undefined || other.startAt === null || other.endAt === null) return t('plan.invalidTime')
    return `${shortDate(localDateOf(other.startAt, tz))} ${timeRange(other.startAt, other.endAt, tz)} · ${taskLabel(other)}`
  }
  const overlapsOf = (block: DraftBlock): CalendarBlock[] => {
    const found = block.overlapIds.flatMap((id) => {
      const item = existing.get(id)
      return item === undefined ? [] : [item]
    })
    const extra = (failedOverlaps[block.key] ?? []).filter(item => !found.some(known => known.block.id === item.block.id))
    return [...found, ...extra]
  }
  const projectName = (id: Id | null): string => (id === null ? t('common.noProject') : (projectNames.get(id) ?? t('proposals.unknownProject')))

  const chosenCount = blocks.filter(block => blockSelected(block, touched, created)).length
    + newTasks.filter(task => newTaskSelected(task, touched, created)).length

  const touch = (key: string, value: boolean): void => {
    setTouched(prev => ({ ...prev, [key]: value }))
  }
  /** 编辑过的一条按新的校验结果重新取默认勾选，之前确认时报的重叠也作废。 */
  const resetItem = (key: string): void => {
    setTouched(prev => Object.fromEntries(Object.entries(prev).filter(([item]) => item !== key)))
    setMustDecide(prev => new Set([...prev].filter(item => item !== key)))
    setFailedOverlaps(prev => Object.fromEntries(Object.entries(prev).filter(([item]) => item !== key)))
  }

  const labelOf = (entry: ConfirmEntry): string => {
    if (entry.kind === 'newTask') return t('proposals.newTask', { title: entry.task.title })
    return blockText(entry.index)
  }

  const apply = (planned: readonly ConfirmEntry[], outcomes: readonly ConfirmOutcome[]): void => {
    const matched = matchOutcomes(planned, outcomes)
    if (matched === null) {
      setSummary({ kind: 'counts', ...countOutcomes(outcomes) })
      return
    }
    const done = new Set(created)
    const decide = new Set(mustDecide)
    const overlapsByKey: Record<string, CalendarBlock[]> = { ...failedOverlaps }
    const createdItems: Extract<Summary, { kind: 'result' }>['created'] = []
    const failed: Extract<Summary, { kind: 'result' }>['failed'] = []
    for (const { entry, outcome } of matched) {
      if (outcome.ok) {
        done.add(entry.key)
        decide.delete(entry.key)
        createdItems.push({ key: entry.key, label: labelOf(entry), open: outcome.result.at(-1) ?? null, already: outcome.alreadyDone })
        continue
      }
      if (outcome.error.code === 'daybook/proposal/needs-decision') {
        decide.add(entry.key)
        if (outcome.overlaps !== undefined) overlapsByKey[entry.key] = outcome.overlaps
      }
      failed.push({ key: entry.key, label: labelOf(entry), reason: describeError(locale, outcome.error) })
    }
    setConfirmedHere(done)
    setMustDecide(decide)
    setFailedOverlaps(overlapsByKey)
    setSummary({ kind: 'result', created: createdItems, failed })
  }

  const execute = async (planned: readonly ConfirmEntry[], accepted: ReadonlySet<string>): Promise<void> => {
    // 用同步的标记挡住连点：busy 要等重新渲染才生效。主进程按幂等键不会重复创建，但第二次的结果全是「之前已经创建过」，
    // 会盖掉第一次的汇总，用户看不到这次到底建了什么。
    if (executing.current) return
    executing.current = true
    setBusy(true)
    try {
      const outcomes = await controller.api.call('plans.confirmSelected', { versionId: version.id, items: confirmItems(planned, accepted) })
      apply(planned, outcomes)
    } catch (error: unknown) {
      // 整个请求失败、没有逐条结果：不知道哪些已经建好，不报任何「已创建」；再点一次确认时主进程按幂等键返回已有的结果。
      setSummary({ kind: 'error', reason: describeError(locale, errorInfoOf(error)) })
    } finally {
      executing.current = false
      setBusy(false)
      setEntries(null)
      controller.bump(['plans', 'blocks', 'tasks', 'proposals'])
    }
  }

  return (
    <section className="db-section db-plan-draft" aria-labelledby="db-plan-draft">
      <div className="db-section-head">
        <h2 className="db-section-title" id="db-plan-draft">{t('plan.draft', { no: version.versionNo })}</h2>
        <button
          type="button"
          className="db-button db-button-primary"
          disabled={busy || chosenCount === 0}
          onClick={() => {
            setSummary(null)
            setEntries(confirmEntries(blocks, newTasks, touched, created, mustDecide))
          }}
        >
          {t('plan.confirmSelected', { count: chosenCount })}
        </button>
      </div>
      <p className="db-field-hint">{t('plan.draftHint')}</p>
      {summary === null
        ? null
        : (
          <OutcomeBanner
            summary={summary}
            onDismiss={() => {
              setSummary(null)
            }}
          />
        )}
      {blocks.length === 0 ? <p className="db-empty db-empty-small">{t('plan.noBlocks')}</p> : null}
      {groupByDay(blocks).map(group => (
        <div key={group.date ?? 'invalid'} className="db-plan-group">
          <h3 className="db-subtitle">{group.date === null ? t('plan.invalidTime') : `${shortDate(group.date)} ${weekdayName(locale, weekdayOf(group.date))}`}</h3>
          <ul className="db-plan-blocks">
            {group.blocks.map(block => (
              <BlockRow
                key={block.key}
                block={block}
                detail={detail}
                newTasks={newTasks}
                selected={blockSelected(block, touched, created)}
                created={created.has(block.key)}
                label={taskLabel(block)}
                overlaps={overlapsOf(block)}
                blockText={blockText}
                onSelect={(value) => {
                  touch(block.key, value)
                }}
                onEdited={() => {
                  resetItem(block.key)
                }}
                onDirtyChange={onDirtyChange}
              />
            ))}
          </ul>
        </div>
      ))}
      {newTasks.length === 0
        ? null
        : (
          <div className="db-plan-group">
            <h3 className="db-subtitle">{t('plan.newTasks', { count: newTasks.length })}</h3>
            <ul className="db-plan-blocks">
              {newTasks.map(task => (
                <NewTaskRow
                  key={task.key}
                  task={task}
                  versionId={version.id}
                  usedBy={blocks.filter(block => block.taskId === null && block.newTaskIndex === task.index).length}
                  selected={newTaskSelected(task, touched, created)}
                  created={created.has(task.key)}
                  projectName={projectName}
                  onSelect={(value) => {
                    touch(task.key, value)
                  }}
                  onEdited={() => {
                    resetItem(task.key)
                  }}
                  onDirtyChange={onDirtyChange}
                />
              ))}
            </ul>
          </div>
        )}
      {version.output.unscheduled.length === 0
        ? null
        : (
          <div className="db-plan-group" data-testid="plan-unscheduled">
            <h3 className="db-subtitle">{t('plan.unscheduled', { count: version.output.unscheduled.length })}</h3>
            <ul className="db-summary-list">
              {version.output.unscheduled.map((item, index) => {
                const title = (item.taskId === null ? undefined : taskTitleOf(detail.taskTitles, item.taskId)) ?? (item.title === '' ? t('common.untitled') : item.title)
                return <li key={`${item.taskId ?? 'none'}:${index}`}>{item.reason === '' ? title : t('plan.unscheduledItem', { title, reason: item.reason })}</li>
              })}
            </ul>
          </div>
        )}
      {version.output.assumptions.length === 0
        ? null
        : (
          <div className="db-plan-group" data-testid="plan-assumptions">
            <h3 className="db-subtitle">{t('plan.assumptions')}</h3>
            <ul className="db-summary-list">
              {version.output.assumptions.map((text, index) => <li key={index}>{text}</li>)}
            </ul>
          </div>
        )}
      {entries === null
        ? null
        : (
          <PlanConfirmDialog
            entries={entries}
            taskLabel={taskLabel}
            projectName={projectName}
            overlapsOf={overlapsOf}
            blockText={blockText}
            busy={busy}
            onConfirm={(accepted) => {
              run(execute(entries, accepted))
            }}
            onCancel={() => {
              setEntries(null)
            }}
          />
        )}
    </section>
  )
}

interface BlockRowProps {
  block: DraftBlock
  detail: PlanDetail
  newTasks: readonly DraftNewTask[]
  selected: boolean
  created: boolean
  label: string
  overlaps: readonly CalendarBlock[]
  blockText: (index: number) => string
  onSelect: (value: boolean) => void
  onEdited: () => void
  onDirtyChange: ReportDirty
}

function BlockRow(props: BlockRowProps): ReactElement {
  const { block, selected, created, label } = props
  const t = useT()
  const tz = useMain(state => state.tz)
  const [editing, setEditing] = useState(false)
  const time = block.startAt === null || block.endAt === null ? t('plan.invalidTime') : timeRange(block.startAt, block.endAt, tz)
  return (
    <li
      className="db-plan-block"
      data-key={block.key}
      data-problem={block.problem ? 'true' : undefined}
      data-blocked={block.blocked ? 'true' : undefined}
      data-created={created ? 'true' : undefined}
    >
      <div className="db-plan-block-head">
        <input
          type="checkbox"
          checked={selected}
          disabled={block.blocked || created}
          aria-label={t('plan.selectBlock', { block: `${time} ${label}` })}
          onChange={(event) => {
            props.onSelect(event.target.checked)
          }}
        />
        <span className="db-plan-time">{time}</span>
        <span className="db-proposal-title">{label}</span>
        {block.edited ? <span className="db-marker" data-mark="edited">{t('plan.editedMark')}</span> : null}
        {created ? <span className="db-marker" data-mark="created">{t('plan.createdMark')}</span> : null}
        {block.problem && !created ? <span className="db-marker db-marker-warn" data-mark="problem">{t('plan.problemMark')}</span> : null}
        <span className="db-spacer" />
        {created || editing
          ? null
          : (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                setEditing(true)
              }}
            >
              {t('common.edit')}
            </button>
          )}
      </div>
      {block.reason === '' ? null : <p className="db-proposal-reason">{t('proposals.reason', { reason: block.reason })}</p>}
      {block.assumptions.length === 0 ? null : <p className="db-proposal-reason">{t('plan.blockAssumptions', { text: block.assumptions.join(t('common.listSeparator')) })}</p>}
      {created ? null : <IssueList block={block} overlaps={props.overlaps} blockText={props.blockText} showOverlap />}
      {block.blocked && !created ? <p className="db-field-hint">{t('plan.blockedHint')}</p> : null}
      {editing
        ? (
          <BlockEditor
            {...props}
            onClose={() => {
              setEditing(false)
            }}
          />
        )
        : null}
    </li>
  )
}

/** 改一条建议块的起止和任务（需求覆盖审查 4、4.6 第 6 步「改一条时间」）：存进这一版的 edits，主进程改完重新校验。 */
function BlockEditor({ block, detail, newTasks, onEdited, onDirtyChange, onClose }: BlockRowProps & { onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const original = detail.version.output.blocks[block.index]
  // 模型原来就排给候选新任务的块，才能在下拉框里选回那个新任务（PlanItemEdit 只能把 taskId 置空，不能指定别的新任务）。
  const canUseNewTask = original !== undefined && original.taskId === null
    && original.newTaskIndex >= 0 && original.newTaskIndex < newTasks.length
  const startAt = block.startAt
  const endAt = block.endAt
  const originalTimes = startAt === null || endAt === null ? undefined : { startAt, endAt }
  const [date, setDate] = useState<string>(block.date ?? detail.version.request.startDate)
  const [start, setStart] = useState(startAt === null ? '' : formatLocalTime(startAt, tz))
  // 时间框写不出 24:00：到当天结束的块显示 00:00（同时间块表单）。
  const [end, setEnd] = useState(() => (originalTimes === undefined
    ? (endAt === null ? '' : formatLocalTime(endAt, tz))
    : blockTimeFields(originalTimes, tz).end))
  // 任务已删除、或者模型写了查不到的 ID（C26）时，下拉框里没有这一项。值还留着这个 ID 的话，<select> 显示的是第一个可选任务，
  // 用户以为选的是它，保存发出去的却是这个 ID，主进程报「不存在」；只有一个可选任务时重选它不触发 change，这一块就改不到它。
  // 所以这里取空，显示占位项，保存时提示先选任务。
  const [taskValue, setTaskValue] = useState<string>(() => {
    if (block.taskId === null) return canUseNewTask ? NEW_TASK_VALUE : ''
    return taskTitleOf(detail.taskTitles, block.taskId) === undefined ? '' : block.taskId
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const taskOptions = Object.entries(detail.taskTitles).sort((a, b) => a[1].localeCompare(b[1]))
  // 打开时的值：编辑框只在打开时取一次，之后的重读不改它，和这里比才是「用户改过」。
  const [initial] = useState({ date, start, end, taskValue })
  const dirty = date !== initial.date || start !== initial.start || end !== initial.end || taskValue !== initial.taskValue
  useDirtyReport(block.key, dirty, onDirtyChange)
  const draft = toDraft({ kind: 'task', taskId: taskValue, title: '', date, start, end, note: '' }, tz, originalTimes)
  const adjustedTimes = adjustedBlockTimes({ start, end }, draft, tz)

  const save = async (): Promise<void> => {
    if (draft === null || taskValue === '') {
      setError(t('plan.edit.incomplete'))
      return
    }
    if (draft.endAt <= draft.startAt || crossesLocalMidnight(draft.startAt, draft.endAt, tz)) {
      setError(t('block.issue.invalid-range'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('plans.editItem', {
        versionId: detail.version.id,
        key: block.key,
        edit: {
          startAt: draft.startAt,
          endAt: draft.endAt,
          // null：回到模型提出的候选新任务（effectiveBlock 的约定）。
          taskId: taskValue === NEW_TASK_VALUE ? null : taskValue,
        },
      })
      controller.bump(['plans'])
      onEdited()
      onClose()
      controller.toast(t('plan.edit.saved'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="db-form db-proposal-editor"
      onSubmit={(event) => {
        event.preventDefault()
        run(save())
      }}
    >
      <div className="db-field-row">
        <label className="db-field">
          <span className="db-field-label">{t('block.date')}</span>
          <input
            type="date"
            className="db-input"
            value={date}
            onChange={(event) => {
              setDate(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('block.start')}</span>
          <input
            type="time"
            className="db-input"
            value={start}
            onChange={(event) => {
              setStart(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('block.end')}</span>
          <input
            type="time"
            className="db-input"
            value={end}
            onChange={(event) => {
              setEnd(event.target.value)
            }}
          />
        </label>
      </div>
      <p className="db-field-hint">{t('block.endHint')}</p>
      {adjustedTimes === null ? null : <p className="db-notice db-notice-warn" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
      <label className="db-field">
        <span className="db-field-label">{t('block.task')}</span>
        <select
          className="db-select"
          value={taskValue}
          onChange={(event) => {
            setTaskValue(event.target.value)
          }}
        >
          <option value="" disabled>{t('block.taskPlaceholder')}</option>
          {canUseNewTask
            ? <option value={NEW_TASK_VALUE}>{t('proposals.newTask', { title: newTasks[original.newTaskIndex]?.title ?? '' })}</option>
            : null}
          {taskOptions.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select>
      </label>
      <p className="db-field-hint">{t('plan.edit.hint')}</p>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      <div className="db-row">
        <button type="submit" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
        <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </form>
  )
}

interface NewTaskRowProps {
  task: DraftNewTask
  versionId: Id
  usedBy: number
  selected: boolean
  created: boolean
  projectName: (id: Id | null) => string
  onSelect: (value: boolean) => void
  onEdited: () => void
  onDirtyChange: ReportDirty
}

/** 候选新任务（需求覆盖审查 4）：可以勾选，可以改标题和项目。 */
function NewTaskRow(props: NewTaskRowProps): ReactElement {
  const { task, versionId, usedBy, selected, created, projectName, onSelect, onEdited, onDirtyChange } = props
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const projects = useQuery('projects.list', { includeArchived: false }, ['projects'])
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(task.title)
  const [projectId, setProjectId] = useState<string>(task.projectId ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useDirtyReport(task.key, editing && (title !== task.title || projectId !== (task.projectId ?? '')), onDirtyChange)

  const save = async (): Promise<void> => {
    if (title.trim() === '') {
      setError(describeError(locale, { code: 'daybook/task/title-required' }))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('plans.editItem', {
        versionId,
        key: task.key,
        edit: { newTaskTitle: title.trim(), newTaskProjectId: projectId === '' ? null : projectId },
      })
      controller.bump(['plans'])
      onEdited()
      setEditing(false)
      controller.toast(t('plan.edit.saved'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  return (
    <li className="db-plan-block db-plan-new-task" data-key={task.key} data-created={created ? 'true' : undefined}>
      <div className="db-plan-block-head">
        <input
          type="checkbox"
          checked={selected}
          disabled={created}
          aria-label={t('plan.selectNewTask', { title: task.title })}
          onChange={(event) => {
            onSelect(event.target.checked)
          }}
        />
        <span className="db-marker">{t('proposals.kind.create_task')}</span>
        <span className="db-proposal-title">{task.title}</span>
        {task.edited ? <span className="db-marker" data-mark="edited">{t('plan.editedMark')}</span> : null}
        {created ? <span className="db-marker" data-mark="created">{t('plan.createdMark')}</span> : null}
        <span className="db-spacer" />
        {created || editing
          ? null
          : (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                setTitle(task.title)
                setProjectId(task.projectId ?? '')
                setEditing(true)
              }}
            >
              {t('common.edit')}
            </button>
          )}
      </div>
      <p className="db-muted">
        {[
          t('plan.newTaskProject', { project: projectName(task.projectId) }),
          task.estimateMinutes === null ? t('task.noEstimate') : t('plan.newTaskEstimate', { minutes: task.estimateMinutes }),
          usedBy === 0 ? t('plan.newTaskUnused') : t('plan.newTaskUsedBy', { count: usedBy }),
        ].join(' · ')}
      </p>
      {task.reason === '' ? null : <p className="db-proposal-reason">{t('proposals.reason', { reason: task.reason })}</p>}
      {editing
        ? (
          <form
            className="db-form db-proposal-editor"
            onSubmit={(event) => {
              event.preventDefault()
              run(save())
            }}
          >
            <label className="db-field">
              <span className="db-field-label">{t('task.form.name')}</span>
              <input
                className="db-input"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value)
                }}
              />
            </label>
            <label className="db-field">
              <span className="db-field-label">{t('task.form.project')}</span>
              <select
                className="db-select"
                value={projectId}
                onChange={(event) => {
                  setProjectId(event.target.value)
                }}
              >
                <option value="">{t('common.noProject')}</option>
                {(projects.data ?? []).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
            {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
            <div className="db-row">
              <button type="submit" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  setEditing(false)
                  setError(null)
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )
        : null}
    </li>
  )
}

/** 确认结果：已创建的逐条列出、可以打开，没创建的写明原因；整个请求失败时只说明原因，不报任何「已创建」。 */
function OutcomeBanner({ summary, onDismiss }: { summary: Summary; onDismiss: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  let text: string
  let ok = false
  if (summary.kind === 'error') text = t('proposals.result.error', { reason: summary.reason })
  else {
    const created = summary.kind === 'counts' ? summary.created : summary.created.length
    const notCreated = summary.kind === 'counts' ? summary.notCreated : summary.failed.length
    if (notCreated === 0) {
      text = t('proposals.result.all', { created })
      ok = true
    } else if (created === 0) text = t('proposals.result.none', { notCreated })
    else text = t('proposals.result.partial', { created, notCreated })
  }
  return (
    <div className={`db-notice db-proposals-summary${ok ? '' : ' db-notice-warn'}`} role={ok ? 'status' : 'alert'} data-testid="plan-outcome">
      <div className="db-row">
        <span>{text}</span>
        <span className="db-spacer" />
        <button type="button" className="db-icon-button" aria-label={t('common.dismiss')} onClick={onDismiss}>
          <Icon name="close" />
        </button>
      </div>
      {summary.kind === 'result' && summary.created.length > 0
        ? (
          <ul className="db-summary-list" aria-label={t('proposals.result.createdList')}>
            {summary.created.map(item => (
              <li key={item.key} data-result="created">
                <span>{item.already ? t('plan.outcome.already', { title: item.label }) : t('proposals.result.createdItem', { title: item.label })}</span>
                {item.open === null
                  ? null
                  : (
                    <button
                      type="button"
                      className="db-link"
                      onClick={() => {
                        const target = item.open
                        if (target !== null) run(openCreated(controller, target))
                      }}
                    >
                      {t('proposals.view')}
                    </button>
                  )}
              </li>
            ))}
          </ul>
        )
        : null}
      {summary.kind === 'result' && summary.failed.length > 0
        ? (
          <ul className="db-summary-list" aria-label={t('proposals.result.failedList')}>
            {summary.failed.map(item => <li key={item.key} data-result="failed">{t('proposals.result.failure', { title: item.label, reason: item.reason })}</li>)}
          </ul>
        )
        : null}
    </div>
  )
}

/** 规划里一天的显示（「11-11 周三」）。 */
export function dayLabel(locale: ReturnType<typeof useLocale>, date: LocalDate): string {
  return `${shortDate(date)} ${weekdayName(locale, weekdayOf(date))}`
}
