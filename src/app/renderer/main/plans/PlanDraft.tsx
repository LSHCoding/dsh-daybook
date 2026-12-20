// 规划草案（需求 P-02、P-03、P-04、5.9、4.6 第 5 至 7 步，design-spec 10.8；V0.1.2 spec 5.12 草案详情）：
// - 迷你周历：虚线草案块画在已有安排旁边，同屏对照；
// - 建议时间块按天列出（一天一块 AI 浅底），每条带理由、假设和程序校验的结果（问题逐条写明原因），有问题的默认不勾选，
//   确认不了的（时间已过、跨午夜、任务不存在……）要先编辑；可以改起止和任务（存进这一版，改后主进程立即重新校验）；
// - 候选新任务列成可勾选的行，可以改标题和项目；无法安排的事项和总的假设单独列出；
// - 「确认所选」（在页头）先列出将创建的清单（PlanConfirmDialog），确认后汇总已创建和没创建的（不显示全部完成），已创建的可以打开。
//   规划产生的建议在这里确认，不进待确认页的「全部」（第 19 节冲突 7）；规划失败、取消或只查看都不改日历。

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { CalendarBlock, ConfirmOutcome, Id, PlanDetail } from '../../../../shared/types.ts'
import { addDays, dayRange, formatLocalTime, localDateOf, parseHhMm, weekdayOf } from '../../../../shared/time.ts'
import { crossesLocalMidnight } from '../../../../shared/time-rules.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, relativeDay, shortDate, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { SelectButton } from '../../ui/SelectButton.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { useDirtyReport, type ReportDirty } from '../ai/VersionSelect.tsx'
import { adjustedBlockTimes, blockTimeFields, toDraft } from '../block-form-model.ts'
import type { MainController } from '../controller.ts'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import {
  blockSelected, confirmEntries, confirmItems, countOutcomes, createdKeys, dayLabel, draftBlocks, draftNewTasks, groupByDay, horizonDates,
  matchOutcomes, newTaskSelected, taskTitleOf, type ConfirmEntry, type DraftBlock, type DraftNewTask, type Touched,
} from './plan-model.ts'
import { PlanConfirmDialog } from './PlanConfirmDialog.tsx'
import { IssueList } from './PlanIssues.tsx'
import { PlanWeekGrid, type DraftState, type GridDraft, type GridWindow } from './PlanWeekGrid.tsx'
import { useRoving } from './roving.ts'

/** 确认结果的汇总（P-03「失败时说明已成功和未成功的部分」）。 */
type Summary =
  | {
    kind: 'result'
    created: Array<{ key: string; label: string; already: boolean }>
    failed: Array<{ key: string; label: string; reason: string; decide: boolean }>
  }
  | { kind: 'counts'; created: number; notCreated: number }
  | { kind: 'error'; reason: string }

const NEW_TASK_VALUE = '#new'

interface CreatedTarget {
  type: 'task' | 'block' | 'entry' | 'session'
  id: Id
}

/**
 * 从结果横幅的「查看」跳走、再「‹ 返回」回来时，规划页要原样摆回去（plan.md 154）：横幅、「勾上并重新确认」还在，看的版本不变。
 * 返回只是把页面重新挂载，草案的确认结果只在组件 state 里，所以点「查看」的那一刻记下来，回来挂载时读一次就清掉。
 * 按总控分开放（测试里每个总控一份）；backLength 是跳走之前返回栈的长度，回来时栈长度回到它才算「是返回回来的」，
 * 从侧栏等别处重新进入时不会把很久以前的横幅带出来。
 */
interface ResultMemo {
  versionId: Id
  backLength: number
  summary: Summary | null
  mustDecide: ReadonlySet<string>
  failedOverlaps: Readonly<Record<string, CalendarBlock[]>>
  confirmedHere: ReadonlySet<string>
  createdTargets: Readonly<Record<string, CreatedTarget>>
}
const resultMemos = new WeakMap<object, Map<Id, ResultMemo>>()

function peekResultMemo(controller: MainController, planId: Id): ResultMemo | null {
  const memo = resultMemos.get(controller)?.get(planId)
  return memo !== undefined && memo.backLength === controller.state.back.length ? memo : null
}

/** 规划详情页挂载时用：返回回来的话，看的是跳走前那一版。 */
export function restoredPlanVersion(controller: MainController, planId: Id): Id | null {
  return peekResultMemo(controller, planId)?.versionId ?? null
}

interface PlanDraftProps {
  detail: PlanDetail
  /** 编辑框的内容相对打开时有改动：页面据此固定在这一版，不让新版本盖掉（useVersionHold）。 */
  onDirtyChange: ReportDirty
  /** 页头里放「确认所选」的位置（主按钮在页头吸顶，状态在这里）。 */
  confirmSlot: HTMLElement | null
  /** 从这里跳出去（查看创建的时间块）时「‹ 返回」悬停里写的名字。 */
  backLabel: string
}

function hhmmMinutes(value: string, end: boolean): number {
  if (end && value === '24:00') return 24 * 60
  const minutes = parseHhMm(value) ?? 0
  return end && minutes === 0 ? 24 * 60 : minutes
}

export function PlanDraft({ detail, onDirtyChange, confirmSlot, backLabel }: PlanDraftProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = useNow(60_000)
  const { version } = detail
  const blocks = draftBlocks(detail, tz)
  const newTasks = draftNewTasks(detail)
  const [touched, setTouched] = useState<Touched>({})
  const [restored] = useState(() => {
    const memo = peekResultMemo(controller, detail.summary.id)
    return memo?.versionId === version.id ? memo : null
  })
  const [confirmedHere, setConfirmedHere] = useState<ReadonlySet<string>>(restored?.confirmedHere ?? new Set())
  const [createdTargets, setCreatedTargets] = useState<Readonly<Record<string, CreatedTarget>>>(restored?.createdTargets ?? {})
  const created = createdKeys(detail, confirmedHere)
  const [mustDecide, setMustDecide] = useState<ReadonlySet<string>>(restored?.mustDecide ?? new Set())
  const [failedOverlaps, setFailedOverlaps] = useState<Readonly<Record<string, CalendarBlock[]>>>(restored?.failedOverlaps ?? {})
  const [entries, setEntries] = useState<ConfirmEntry[] | null>(null)
  const [initialAccepted, setInitialAccepted] = useState<ReadonlySet<string> | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const executing = useRef(false)
  const [summary, setSummary] = useState<Summary | null>(restored?.summary ?? null)
  const [hovered, setHovered] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const roving = useRoving(root)
  const resultTitle = useRef<HTMLHeadingElement>(null)
  const dates = horizonDates(version.request.horizon, version.request.startDate)
  const first = dates.at(0)
  const last = dates.at(-1)
  const range = first === undefined || last === undefined ? null : dayRange(first, last, tz)
  // 重叠的已有块只给了 ID：读规划范围里的日历，写出「与『周会』重叠」；周历上也画它们。
  const calendar = useQuery('blocks.range', range === null ? null : { from: range.start, to: range.end }, ['blocks', 'tasks', 'projects'])
  const existing = new Map((calendar.data?.blocks ?? []).map(item => [item.block.id, item]))
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const projectNames = new Map((projects.data ?? []).map(project => [project.id, project.name]))
  const projectColors = new Map((projects.data ?? []).map(project => [project.id, project.color]))
  const taskList = useQuery('tasks.list', { includeDone: true, includeArchived: true }, ['tasks', 'projects'])
  const taskColors = new Map((taskList.data ?? []).map(item => [item.task.id, item.projectColor]))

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
  /** 行里和周历上用的标题：引用的候选新任务已经建好以后写那个任务的标题（再写「新任务「…」」像没建成）。 */
  const rowTitle = (block: DraftBlock): { text: string; madeNew: boolean } => {
    if (block.taskId === null) {
      const task = newTasks[block.newTaskIndex]
      if (task !== undefined && created.has(task.key)) return { text: task.title, madeNew: true }
    }
    return { text: taskLabel(block), madeNew: false }
  }
  const colorOf = (block: DraftBlock): string => {
    if (block.taskId !== null) return colorClass(taskColors.get(block.taskId) ?? null)
    const task = newTasks[block.newTaskIndex]
    return colorClass(task === undefined || task.projectId === null ? null : (projectColors.get(task.projectId) ?? null))
  }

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
    const targets: Record<string, CreatedTarget> = { ...createdTargets }
    const createdItems: Extract<Summary, { kind: 'result' }>['created'] = []
    const failed: Extract<Summary, { kind: 'result' }>['failed'] = []
    for (const { entry, outcome } of matched) {
      if (outcome.ok) {
        done.add(entry.key)
        decide.delete(entry.key)
        const target = outcome.result.at(-1)
        if (target !== undefined) targets[entry.key] = target
        createdItems.push({ key: entry.key, label: labelOf(entry), already: outcome.alreadyDone })
        continue
      }
      const needsDecision = outcome.error.code === 'daybook/proposal/needs-decision'
      if (needsDecision) {
        decide.add(entry.key)
        if (outcome.overlaps !== undefined) overlapsByKey[entry.key] = outcome.overlaps
      }
      failed.push({ key: entry.key, label: labelOf(entry), reason: describeError(locale, outcome.error), decide: needsDecision && entry.kind === 'block' })
    }
    setConfirmedHere(done)
    setCreatedTargets(targets)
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

  // 确认完成后焦点落在结果标题上。
  // 返回时摆回来的那一份不抢焦点：焦点由返回栈还给原来的「查看」
  useEffect(() => {
    if (summary !== null && summary !== restored?.summary) resultTitle.current?.focus()
  }, [summary, restored])
  // 记下的结果已经摆回来了，清掉：以后再打开这份规划不再带出来
  useEffect(() => {
    resultMemos.get(controller)?.delete(detail.summary.id)
  }, [controller, detail.summary.id])

  const openConfirm = (accept?: ReadonlySet<string>): void => {
    setSummary(null)
    setInitialAccepted(accept)
    setEntries(confirmEntries(blocks, newTasks, touched, created, mustDecide))
  }

  /** 结果里因为重叠没建成的那条：勾上这一行、打开清单，焦点在它的「仍然创建」上。 */
  const retryDecide = (key: string): void => {
    const nextTouched = { ...touched, [key]: true }
    const nextMust = new Set([...mustDecide, key])
    setTouched(nextTouched)
    setMustDecide(nextMust)
    setSummary(null)
    setInitialAccepted(new Set([key]))
    setEntries(confirmEntries(blocks, newTasks, nextTouched, created, nextMust))
  }

  /** 「查看」：时间块跳到周视图打开块详情（‹ 返回 回到这份规划），新任务就地打开任务详情。 */
  const viewCreated = (key: string): void => {
    const target = detail.items[key]?.result?.at(-1) ?? createdTargets[key]
    if (target === undefined) return
    const memos = resultMemos.get(controller) ?? new Map<Id, ResultMemo>()
    resultMemos.set(controller, memos)
    memos.set(detail.summary.id, {
      versionId: version.id, backLength: controller.state.back.length, summary, mustDecide, failedOverlaps, confirmedHere, createdTargets,
    })
    if (target.type === 'block') {
      const block = blocks.find(item => item.key === key)
      const date = block?.date
      controller.jump(date === null || date === undefined ? { name: 'week' } : { name: 'week', date }, backLabel)
      controller.openBlockDetail(target.id)
    } else if (target.type === 'task') {
      const task = newTasks.find(item => item.key === key)
      controller.openTaskDetails(target.id, task?.title ?? '')
    } else {
      controller.navigate({ name: 'inbox' })
    }
  }

  const focusRow = (key: string): void => {
    root.current?.querySelector<HTMLElement>(`.db-plan-row[data-key="${key}"]`)?.focus()
  }

  // 周历：草案块（有时间的那些）和规划范围里的已有安排（不含这份规划自己确认出来的，那些画成「已创建」的草案块）。
  const ownBlockIds = new Set(Object.values(detail.items).flatMap(item => (item.result ?? []).filter(target => target.type === 'block').map(target => target.id)))
  const gridExisting = (calendar.data?.blocks ?? []).filter(item => !ownBlockIds.has(item.block.id))
  const gridWindows: GridWindow[] = version.request.windows.map(window => ({
    date: window.date, startMin: hhmmMinutes(window.start, false), endMin: hhmmMinutes(window.end, true),
  }))
  const gridDrafts: GridDraft[] = []
  for (const block of blocks) {
    if (block.startAt === null || block.endAt === null || block.date === null) continue
    const state: DraftState = created.has(block.key)
      ? 'created'
      : block.blocked ? 'blocked' : blockSelected(block, touched, created) ? 'on' : block.problem ? 'problem' : 'off'
    const endDate = localDateOf(block.endAt, tz)
    gridDrafts.push({
      key: block.key,
      date: block.date,
      startMin: hhmmMinutes(formatLocalTime(block.startAt, tz), false),
      endMin: endDate === block.date ? hhmmMinutes(formatLocalTime(block.endAt, tz), true) : 24 * 60,
      title: rowTitle(block).text,
      pc: colorOf(block),
      state,
    })
  }
  const spans = [...gridWindows, ...gridDrafts].flatMap(item => [item.startMin, item.endMin])
  const gridFrom = spans.length === 0 ? 0 : Math.max(0, (Math.floor(Math.min(...spans) / 60) - 1) * 60)
  const gridTo = spans.length === 0 ? 24 * 60 : Math.min(24 * 60, (Math.ceil(Math.max(...spans) / 60) + 1) * 60)
  const nowMin = hhmmMinutes(formatLocalTime(now, tz), false)

  const groups = groupByDay(blocks)
  return (
    <div ref={root} onFocus={roving.onFocus} onKeyDown={roving.onKeyDown}>
      {confirmSlot === null
        ? null
        : createPortal(
          <Button
            variant="primary"
            label={t('plan.confirmSelected', { count: chosenCount })}
            disabled={busy || chosenCount === 0}
            tip={t('plan.draftHint')}
            data-fk="planConfirm"
            onClick={() => {
              openConfirm()
            }}
          />,
          confirmSlot,
        )}
      {summary === null
        ? null
        : (
          <OutcomeBanner
            summary={summary}
            titleRef={resultTitle}
            onView={viewCreated}
            onRetry={retryDecide}
            onDismiss={() => {
              setSummary(null)
              document.querySelector<HTMLElement>('[data-fk="planConfirm"]')?.focus()
            }}
          />
        )}
      {blocks.length > 0 && spans.length > 0
        ? (
          <PlanWeekGrid
            mode="draft"
            dates={dates}
            existing={gridExisting}
            tz={tz}
            today={today}
            nowMin={nowMin}
            from={gridFrom}
            to={gridTo}
            hourPx={30}
            windows={gridWindows}
            drafts={gridDrafts}
            hovered={hovered}
            onPick={focusRow}
          />
        )
        : null}
      <div className="db-plan-draft">
        {blocks.length === 0
          ? (
            <section className="db-plan-dsec">
              <p className="db-plan-empty-title">{t('plan.noBlocks')}</p>
              <p className="db-field-hint">{t('plan.noBlocksText')}</p>
            </section>
          )
          : (
            <section className="db-plan-dsec" aria-labelledby="db-plan-blocks">
              <div className="db-plan-dsec-head">
                <h2 className="db-plan-dsec-title" id="db-plan-blocks">{t('plan.blocksTitle')}</h2>
                <span className="db-count">{blocks.length}</span>
                <span className="db-plan-dsec-meta">{t('plan.selMeta', { n: chosenCount })}</span>
              </div>
              {groups.map((group) => {
                const heading = group.date === null ? t('plan.invalidTime') : dayLabel(locale, group.date)
                const relative = group.date === null ? null : relativeDay(locale, group.date, today)
                return (
                  <div key={group.date ?? 'invalid'} className="db-plan-day">
                    <h3 className="db-plan-day-title">
                      <span>{heading}</span>
                      {relative === null ? null : <span>{` · ${relative}`}</span>}
                    </h3>
                    <ul className="db-plan-rows" aria-label={heading}>
                      {group.blocks.map(block => (
                        <BlockRow
                          key={block.key}
                          block={block}
                          detail={detail}
                          newTasks={newTasks}
                          selected={blockSelected(block, touched, created)}
                          created={created.has(block.key)}
                          title={rowTitle(block)}
                          pc={colorOf(block)}
                          highlighted={hovered === block.key}
                          overlaps={overlapsOf(block)}
                          blockText={blockText}
                          onSelect={(value) => {
                            touch(block.key, value)
                          }}
                          onEdited={() => {
                            resetItem(block.key)
                          }}
                          onView={() => {
                            viewCreated(block.key)
                          }}
                          onHover={setHovered}
                          onDirtyChange={onDirtyChange}
                        />
                      ))}
                    </ul>
                  </div>
                )
              })}
            </section>
          )}
        {newTasks.length === 0
          ? null
          : (
            <section className="db-plan-dsec" aria-labelledby="db-plan-newtasks">
              <div className="db-plan-dsec-head">
                <h2 className="db-plan-dsec-title" id="db-plan-newtasks">{t('plan.newTasksTitle')}</h2>
                <span className="db-count">{newTasks.length}</span>
              </div>
              <ul className="db-plan-rows">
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
                    onView={() => {
                      viewCreated(task.key)
                    }}
                    onDirtyChange={onDirtyChange}
                  />
                ))}
              </ul>
            </section>
          )}
        {version.output.unscheduled.length === 0
          ? null
          : (
            <section className="db-plan-dsec" aria-labelledby="db-plan-unscheduled" data-testid="plan-unscheduled">
              <div className="db-plan-dsec-head">
                <h2 className="db-plan-dsec-title" id="db-plan-unscheduled">{t('plan.unscheduledTitle')}</h2>
                <span className="db-count">{version.output.unscheduled.length}</span>
              </div>
              <ul className="db-plan-other">
                {version.output.unscheduled.map((item, index) => {
                  const title = (item.taskId === null ? undefined : taskTitleOf(detail.taskTitles, item.taskId)) ?? (item.title === '' ? t('common.untitled') : item.title)
                  return (
                    <li key={`${item.taskId ?? 'none'}:${index}`}>
                      {item.reason === '' ? <b>{title}</b> : <span>{t('plan.unscheduledItem', { title, reason: item.reason })}</span>}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        {version.output.assumptions.length === 0
          ? null
          : (
            <section className="db-plan-dsec" aria-labelledby="db-plan-assumptions" data-testid="plan-assumptions">
              <div className="db-plan-dsec-head">
                <h2 className="db-plan-dsec-title" id="db-plan-assumptions">{t('plan.assumptions')}</h2>
                <span className="db-count">{version.output.assumptions.length}</span>
              </div>
              <ul className="db-plan-other">
                {version.output.assumptions.map((text, index) => <li key={index}><span>{text}</span></li>)}
              </ul>
            </section>
          )}
      </div>
      {entries === null
        ? null
        : (
          <PlanConfirmDialog
            entries={entries}
            taskLabel={taskLabel}
            projectName={projectName}
            overlapsOf={overlapsOf}
            blockText={blockText}
            {...(initialAccepted === undefined ? {} : { initialAccepted })}
            busy={busy}
            onConfirm={(accepted) => {
              run(execute(entries, accepted))
            }}
            onCancel={() => {
              setEntries(null)
              document.querySelector<HTMLElement>('[data-fk="planConfirm"]')?.focus()
            }}
          />
        )}
    </div>
  )
}

interface BlockRowProps {
  block: DraftBlock
  detail: PlanDetail
  newTasks: readonly DraftNewTask[]
  selected: boolean
  created: boolean
  title: { text: string; madeNew: boolean }
  pc: string
  highlighted: boolean
  overlaps: readonly CalendarBlock[]
  blockText: (index: number) => string
  onSelect: (value: boolean) => void
  onEdited: () => void
  onView: () => void
  onHover: (key: string | null) => void
  onDirtyChange: ReportDirty
}

/** 行的按键（行本身有焦点时）：空格勾选，回车打开编辑（已创建的是「查看」）。 */
function rowKeys(event: KeyboardEvent<HTMLLIElement>, actions: { toggle: (() => void) | null; open: () => void }): void {
  if (event.target !== event.currentTarget) return
  if (event.key === ' ') {
    event.preventDefault()
    actions.toggle?.()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    actions.open()
  }
}

function BlockRow(props: BlockRowProps): ReactElement {
  const { block, selected, created, title, pc, highlighted } = props
  const t = useT()
  const tz = useMain(state => state.tz)
  const row = useRef<HTMLLIElement>(null)
  const [editing, setEditing] = useState(false)
  const time = block.startAt === null || block.endAt === null ? t('plan.invalidTime') : timeRange(block.startAt, block.endAt, tz)
  let stateText = t('plan.rowState.off')
  if (created) stateText = t('plan.rowState.created')
  else if (block.blocked) stateText = t('plan.rowState.blocked')
  else if (selected) stateText = t('plan.rowState.on')
  else if (block.problem) stateText = t('plan.rowState.problem')
  return (
    <li
      ref={row}
      className="db-plan-row"
      data-key={block.key}
      data-state={editing ? 'editing' : created ? 'created' : 'ai'}
      data-problem={block.problem && !created ? '' : undefined}
      data-blocked={block.blocked ? 'true' : undefined}
      data-created={created ? 'true' : undefined}
      data-hl={highlighted ? '' : undefined}
      data-roving="plan-rows"
      tabIndex={-1}
      aria-label={`${time} ${title.text} · ${stateText}`}
      aria-keyshortcuts="Space Enter"
      onMouseEnter={() => {
        props.onHover(block.key)
      }}
      onMouseLeave={() => {
        props.onHover(null)
      }}
      onFocus={() => {
        props.onHover(block.key)
      }}
      onBlur={() => {
        props.onHover(null)
      }}
      onKeyDown={(event) => {
        rowKeys(event, {
          toggle: created || block.blocked ? null : () => {
            props.onSelect(!selected)
          },
          open: created ? props.onView : () => {
            setEditing(true)
          },
        })
      }}
    >
      {created
        ? <span className="db-plan-row-check" aria-hidden="true"><Icon name="check" className="db-icon-12" /></span>
        : (
          <Checkbox
            checked={selected}
            disabled={block.blocked}
            label={t('plan.selectBlock', { block: `${time} ${title.text}` })}
            tabIndex={-1}
            onChange={props.onSelect}
          />
        )}
      <div className="db-plan-row-main">
        <div className="db-plan-row-top">
          <span className="db-plan-row-time">{time}</span>
          <span className={`db-plan-row-task ${pc}`}>
            <span className="db-plan-glyph" data-state={created ? 'created' : 'draft'} aria-hidden="true" />
            <span className="db-plan-row-title" title={title.text}>{title.text}</span>
          </span>
          {title.madeNew
            ? <span className="db-plan-mark" data-mark="newtask"><Icon name="check" className="db-icon-12" />{t('plan.newTaskCreated')}</span>
            : null}
          {block.edited ? <span className="db-plan-mark" data-mark="edited"><Icon name="pencil" className="db-icon-12" />{t('plan.editedMark')}</span> : null}
          {block.problem && !created
            ? <span className="db-tag db-tag-orange" data-mark="problem">{block.blocked ? t('plan.blockedMark') : t('plan.problemMark')}</span>
            : null}
          {created
            ? (
              <span className="db-plan-created" data-mark="created">
                <Icon name="check" className="db-icon-12" />
                {t('plan.createdMark')}
                <Button size="sm" variant="quiet" label={t('plan.view')} tabIndex={-1} onClick={props.onView} />
              </span>
            )
            : null}
        </div>
        {block.reason === '' ? null : <div className="db-plan-row-why">{t('proposals.reason', { reason: block.reason })}</div>}
        {block.assumptions.length === 0 ? null : <div className="db-plan-row-why">{t('plan.blockAssumptions', { text: block.assumptions.join(t('common.listSeparator')) })}</div>}
        {created
          ? null
          : (
            <IssueList
              block={block}
              overlaps={props.overlaps}
              blockText={props.blockText}
              showOverlap
              compact={editing}
              onFix={() => {
                setEditing(true)
              }}
            />
          )}
        {editing
          ? (
            <BlockEditor
              {...props}
              onClose={() => {
                setEditing(false)
                row.current?.focus()
              }}
            />
          )
          : null}
      </div>
      {created || editing
        ? null
        : (
          <span className="db-plan-row-tools">
            <Button
              iconOnly
              size="sm"
              icon="pencil"
              label={t('common.edit')}
              tabIndex={-1}
              onClick={() => {
                setEditing(true)
              }}
            />
          </span>
        )}
    </li>
  )
}

/** 改一条建议块的日期、起止和任务（需求覆盖审查 4、4.6 第 6 步「改一条时间」）：存进这一版的 edits，主进程改完重新校验。 */
function BlockEditor({ block, detail, newTasks, onEdited, onDirtyChange, onClose }: BlockRowProps & { onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const original = detail.version.output.blocks[block.index]
  // 模型原来就排给候选新任务的块，才能在任务里选回那个新任务（PlanItemEdit 只能把 taskId 置空，不能指定别的新任务）。
  const canUseNewTask = original !== undefined && original.taskId === null
    && original.newTaskIndex >= 0 && original.newTaskIndex < newTasks.length
  const startAt = block.startAt
  const endAt = block.endAt
  const originalTimes = startAt === null || endAt === null ? undefined : { startAt, endAt }
  const [date, setDate] = useState<string>(block.date ?? detail.version.request.startDate)
  const [start, setStart] = useState(startAt === null ? '' : formatLocalTime(startAt, tz))
  // 时间框写 24:00 存成 00:00：到当天结束的块显示 24:00（同时间块表单）。
  const [end, setEnd] = useState(() => (originalTimes === undefined
    ? (endAt === null ? '' : formatLocalTime(endAt, tz))
    : blockTimeFields(originalTimes, tz).end))
  // 任务已删除、或者模型写了查不到的 ID（C26）时，选项里没有这一项。值还留着这个 ID 的话，按钮上显示的不是它，保存发出去的却是这个 ID，
  // 主进程报「不存在」。所以这里取空，显示占位，保存时提示先选任务。
  const [taskValue, setTaskValue] = useState<string>(() => {
    if (block.taskId === null) return canUseNewTask ? NEW_TASK_VALUE : ''
    return taskTitleOf(detail.taskTitles, block.taskId) === undefined ? '' : block.taskId
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [timeErrors, setTimeErrors] = useState<{ start: string | null; end: string | null }>({ start: null, end: null })
  const taskOptions = Object.entries(detail.taskTitles).sort((a, b) => a[1].localeCompare(b[1]))
  // 打开时的值：编辑框只在打开时取一次，之后的重读不改它，和这里比才是「用户改过」。
  const [initial] = useState({ date, start, end, taskValue })
  const dirty = date !== initial.date || start !== initial.start || end !== initial.end || taskValue !== initial.taskValue
  useDirtyReport(block.key, dirty, onDirtyChange)
  const draft = toDraft({ kind: 'task', taskId: taskValue, title: '', date, start, end, note: '' }, tz, originalTimes)
  const adjustedTimes = adjustedBlockTimes({ start, end }, draft, tz)
  const dates = horizonDates(detail.version.request.horizon, detail.version.request.startDate)
  const tomorrow = addDays(today, 1)
  // 规划范围里没有晚于明天的日子时取下周一；周日的下周一就是明天，和「明天」重复，这时再往后一周。
  const nextMonday = addDays(today, ((8 - weekdayOf(today)) % 7) || 7)
  const later = dates.find(item => item > tomorrow) ?? (nextMonday > tomorrow ? nextMonday : addDays(nextMonday, 7))
  const taskId = useId()
  const form = useRef<HTMLFormElement>(null)
  // 打开编辑时焦点进日期按钮。
  useEffect(() => {
    form.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus({ preventScroll: true })
  }, [])

  const save = async (): Promise<void> => {
    if (timeErrors.start !== null || timeErrors.end !== null) return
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

  const options = [
    ...(canUseNewTask
      ? [{ value: NEW_TASK_VALUE, label: t('proposals.newTask', { title: newTasks[original.newTaskIndex]?.title ?? '' }), hint: t('plan.pick.newHint') }]
      : []),
    ...taskOptions.map(([id, label]) => ({ value: id, label })),
  ]
  return (
    <form
      ref={form}
      className="db-plan-edit"
      aria-label={t('plan.edit.label')}
      onSubmit={(event) => {
        event.preventDefault()
        run(save())
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          run(save())
        }
      }}
    >
      <div className="db-plan-edit-row">
        <span className="db-field-label">{t('plan.edit.date')}</span>
        <span>
          <DateField
            label={t('block.date')}
            value={date === '' ? null : date}
            today={today}
            min={today}
            clearLabel={null}
            quick={[
              { label: t('plan.date.today'), date: today },
              { label: t('plan.date.tomorrow'), date: tomorrow },
              { label: dayLabel(locale, later), date: later },
            ]}
            onChange={(value) => {
              if (value !== null) setDate(value)
            }}
          />
        </span>
      </div>
      <div className="db-plan-edit-row">
        <span className="db-field-label">{t('plan.edit.time')}</span>
        <span className="db-timefield-range">
          <TimeField
            label={t('block.start')}
            value={start}
            onChange={setStart}
            onErrorChange={(message) => {
              setTimeErrors(prev => ({ ...prev, start: message }))
            }}
          />
          <span aria-hidden="true">–</span>
          <TimeField
            label={t('block.end')}
            value={end}
            end
            startValue={start}
            onChange={setEnd}
            onErrorChange={(message) => {
              setTimeErrors(prev => ({ ...prev, end: message }))
            }}
          />
        </span>
      </div>
      {adjustedTimes === null ? null : <p className="db-notice db-notice-warn" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
      <div className="db-plan-edit-row">
        <span className="db-field-label" id={taskId}>{t('plan.edit.task')}</span>
        <span>
          <SelectButton
            label={t('block.task')}
            value={taskValue}
            options={options}
            placeholder={t('plan.edit.taskPh')}
            searchable={options.length > 10}
            searchPlaceholder={t('plan.pick.filter')}
            emptyText={t('plan.pick.none')}
            onChange={(value) => {
              setTaskValue(value)
              setError(null)
            }}
          />
        </span>
      </div>
      {error === null ? null : <div className="db-plan-edit-row"><span /><span className="db-field-error" role="alert">{error}</span></div>}
      <div className="db-plan-edit-foot">
        <span className="db-field-hint">{t('plan.edit.hint')}</span>
        <Button label={t('common.cancel')} onClick={onClose} />
        <Button variant="primary" label={t('common.save')} disabled={saving} type="submit" />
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
  onView: () => void
  onDirtyChange: ReportDirty
}

/** 候选新任务（需求覆盖审查 4）：可以勾选，可以改标题和项目。 */
function NewTaskRow(props: NewTaskRowProps): ReactElement {
  const { task, versionId, usedBy, selected, created, projectName, onSelect, onEdited, onDirtyChange } = props
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const projects = useQuery('projects.list', { includeArchived: false }, ['projects'])
  const row = useRef<HTMLLIElement>(null)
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
      row.current?.focus()
      controller.toast(t('plan.edit.saved'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }
  const startEdit = (): void => {
    setTitle(task.title)
    setProjectId(task.projectId ?? '')
    setEditing(true)
  }
  const stopEdit = (): void => {
    setEditing(false)
    setError(null)
    row.current?.focus()
  }

  return (
    <li
      ref={row}
      className="db-plan-row"
      data-key={task.key}
      data-state={editing ? 'editing' : created ? 'created' : 'ai'}
      data-created={created ? 'true' : undefined}
      data-roving="plan-rows"
      tabIndex={-1}
      aria-label={`${t('plan.newTaskType')}：${task.title} · ${created ? t('plan.rowState.created') : selected ? t('plan.rowState.on') : t('plan.rowState.off')}`}
      aria-keyshortcuts="Space Enter"
      onKeyDown={(event) => {
        rowKeys(event, {
          toggle: created ? null : () => {
            onSelect(!selected)
          },
          open: created ? props.onView : startEdit,
        })
      }}
    >
      {created
        ? <span className="db-plan-row-check" aria-hidden="true"><Icon name="check" className="db-icon-12" /></span>
        : <Checkbox checked={selected} label={t('plan.selectNewTask', { title: task.title })} tabIndex={-1} onChange={onSelect} />}
      <div className="db-plan-row-main">
        <div className="db-plan-row-top">
          <span className="db-plan-row-type"><Icon name="task" className="db-icon-12" />{t('plan.newTaskType')}</span>
          <span className="db-plan-row-title" title={task.title}>{task.title}</span>
          {task.edited ? <span className="db-plan-mark" data-mark="edited"><Icon name="pencil" className="db-icon-12" />{t('plan.editedMark')}</span> : null}
          {created
            ? (
              <span className="db-plan-created" data-mark="created">
                <Icon name="check" className="db-icon-12" />
                {t('plan.createdMark')}
                <Button size="sm" variant="quiet" label={t('plan.view')} tabIndex={-1} onClick={props.onView} />
              </span>
            )
            : null}
        </div>
        <div className="db-plan-row-meta">
          {[
            t('plan.newTaskProject', { project: projectName(task.projectId) }),
            task.estimateMinutes === null ? t('task.noEstimate') : t('plan.newTaskEstimate', { minutes: task.estimateMinutes }),
            usedBy === 0 ? t('plan.newTaskUnused') : t('plan.newTaskUsedBy', { count: usedBy }),
          ].join(' · ')}
        </div>
        {task.reason === '' ? null : <div className="db-plan-row-why">{t('proposals.reason', { reason: task.reason })}</div>}
        {editing
          ? (
            <form
              className="db-plan-edit"
              aria-label={t('plan.edit.ntLabel')}
              onSubmit={(event) => {
                event.preventDefault()
                run(save())
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  stopEdit()
                }
              }}
            >
              <div className="db-plan-edit-row">
                <span className="db-field-label">{t('plan.edit.title')}</span>
                <input
                  className="db-input"
                  aria-label={t('task.form.name')}
                  value={title}
                  autoFocus
                  onChange={(event) => {
                    setTitle(event.target.value)
                  }}
                />
              </div>
              <div className="db-plan-edit-row">
                <span className="db-field-label">{t('plan.edit.project')}</span>
                <span>
                  <SelectButton
                    label={t('task.form.project')}
                    value={projectId}
                    options={[
                      { value: '', label: t('common.noProject') },
                      ...(projects.data ?? []).map(project => ({
                        value: project.id, label: project.name, dotClass: colorClass(project.color),
                      })),
                    ]}
                    onChange={setProjectId}
                  />
                </span>
              </div>
              {error === null ? null : <div className="db-plan-edit-row"><span /><span className="db-field-error" role="alert">{error}</span></div>}
              <div className="db-plan-edit-foot">
                <span className="db-field-hint">{t('plan.edit.hint')}</span>
                <Button label={t('common.cancel')} onClick={stopEdit} />
                <Button variant="primary" label={t('common.save')} disabled={saving} type="submit" />
              </div>
            </form>
          )
          : null}
      </div>
      {created || editing
        ? null
        : (
          <span className="db-plan-row-tools">
            <Button iconOnly size="sm" icon="pencil" label={t('common.edit')} tabIndex={-1} onClick={startEdit} />
          </span>
        )}
    </li>
  )
}

interface OutcomeBannerProps {
  summary: Summary
  titleRef: RefObject<HTMLHeadingElement>
  onView: (key: string) => void
  onRetry: (key: string) => void
  onDismiss: () => void
}

/** 确认结果：已创建的逐条列出、可以打开，没创建的写明原因；整个请求失败时只说明原因，不报任何「已创建」。 */
function OutcomeBanner({ summary, titleRef, onView, onRetry, onDismiss }: OutcomeBannerProps): ReactElement {
  const t = useT()
  const id = useId()
  let text: string
  let warn = true
  if (summary.kind === 'error') text = t('plan.result.error', { reason: summary.reason })
  else {
    const created = summary.kind === 'counts' ? summary.created : summary.created.length
    const notCreated = summary.kind === 'counts' ? summary.notCreated : summary.failed.length
    if (notCreated === 0) {
      text = t('plan.result.all', { n: created })
      warn = false
    } else if (created === 0) text = t('plan.result.none', { n: notCreated })
    else text = t('plan.result.partial', { n: created, m: notCreated })
  }
  return (
    <section
      className="db-result db-plan-result"
      data-warn={warn ? '' : undefined}
      role={warn ? 'alert' : 'status'}
      aria-labelledby={id}
      data-testid="plan-outcome"
    >
      <div className="db-result-head">
        <h2 className="db-plan-result-title" id={id} ref={titleRef} tabIndex={-1}>{text}</h2>
        <Button iconOnly size="sm" icon="close" label={t('common.dismiss')} onClick={onDismiss} />
      </div>
      {summary.kind === 'result' && summary.created.length > 0
        ? (
          <ul aria-label={t('plan.result.createdList')}>
            {summary.created.map(item => (
              <li key={item.key} data-result="created">
                <Icon name="check" />
                <span>{item.already ? t('plan.outcome.already', { title: item.label }) : t('plan.result.item', { title: item.label })}</span>
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('plan.view')}
                  data-fk={`planView:${item.key}`}
                  onClick={() => {
                    onView(item.key)
                  }}
                />
              </li>
            ))}
          </ul>
        )
        : null}
      {summary.kind === 'result' && summary.failed.length > 0
        ? (
          <ul aria-label={t('plan.result.failedList')}>
            {summary.failed.map(item => (
              <li key={item.key} data-result="failed" data-failed="">
                <Icon name="warning" />
                <span>
                  {item.label}
                  <br />
                  <span className="db-result-why">{item.reason}</span>
                </span>
                {item.decide
                  ? (
                    <Button
                      size="sm"
                      variant="quiet"
                      label={t('plan.result.retryDecide')}
                      onClick={() => {
                        onRetry(item.key)
                      }}
                    />
                  )
                  : <span />}
              </li>
            ))}
          </ul>
        )
        : null}
    </section>
  )
}
