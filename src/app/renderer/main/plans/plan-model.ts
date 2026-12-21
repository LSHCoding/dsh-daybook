// 规划在界面上的判断与显示（需求 P-01 至 P-04、5.9、4.6，design-spec 10.8）。纯函数，规划页和测试共用：
// - 输入：一天或未来七天，每天可以填多段可用窗口（HH:mm），默认全空，没有窗口不能生成；考虑的任务默认全部未完成、未归档，
//   可以取消勾选；可以勾选「纳入这些任务的记录」；
// - 草案：每条建议块带程序校验的结果（主进程算好的 checks，按当前日历，模型自称「不冲突」不算数），有问题的默认不勾选；
// - 确认：勾选的条目先列出将创建的清单（新任务列出全部字段，被勾选的时间块引用、没勾的新任务一起带上并标出来），
//   重叠的条目要逐条选「仍然创建」才会创建（AT-22：已有安排从不被移动或删除）。

import { weekdayName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { effectiveBlock } from '../../../../shared/plan-output.ts'
import { addDays, isLocalDate, localDateOf, parseHhMm, weekdayOf } from '../../../../shared/time.ts'
import type {
  BlockIssue, BlockIssueCode, ConfirmOutcome, Id, LocalDate, PlanDetail, PlanRequest, PlanWindow, TaskListItem,
} from '../../../../shared/types.ts'
import { EMPTY_SELECTION, type PreviewSelection } from '../ai/preview-model.ts'

// ───────────────────────────── 输入 ─────────────────────────────

export type Horizon = PlanRequest['horizon']

export interface WindowRow {
  /** 界面里这一行的键（增删时 React 用）。 */
  key: number
  start: string
  end: string
}

export interface PlanInputs {
  horizon: Horizon
  /** 「一天」选的日期；未来七天从今天开始，不用它。 */
  date: LocalDate
  /** 按日期的可用窗口，默认全空（P-01：不默认「日历空白就是可以工作」）。 */
  windows: Readonly<Record<LocalDate, readonly WindowRow[]>>
  /** 取消勾选的任务（默认全部未完成、未归档的任务都考虑）。 */
  uncheckedTasks: readonly Id[]
  includeEntries: boolean
  /** 预览里逐条排除的条目和是否截取（规划的预览不能整类排除，plans.preview 的请求里没有 excludeTypes）。 */
  selection: PreviewSelection
}

export function initialPlanInputs(today: LocalDate): PlanInputs {
  return { horizon: 'next7', date: today, windows: {}, uncheckedTasks: [], includeEntries: false, selection: EMPTY_SELECTION }
}

export function startDateOf(inputs: PlanInputs, today: LocalDate): LocalDate {
  // 表单可能在后台跨过午夜，或从离开页面前的输入恢复。
  return inputs.horizon === 'day' && (inputs.date === '' || inputs.date >= today) ? inputs.date : today
}

/** 规划覆盖的日期：一天，或从今天起的七天。 */
export function horizonDates(horizon: Horizon, startDate: LocalDate): LocalDate[] {
  if (!isLocalDate(startDate)) return []
  return Array.from({ length: horizon === 'day' ? 1 : 7 }, (_, i) => addDays(startDate, i))
}

export type WindowIssue = 'incomplete' | 'invalid-range'

/**
 * 一段窗口的起止（分钟数）。时间框写不出 24:00：结束填 00:00 表示到当天结束（同时间块表单，D32）。
 */
export function windowMinutes(row: Pick<WindowRow, 'start' | 'end'>): { start: number; end: number } | WindowIssue {
  if (row.start === '' || row.end === '') return 'incomplete'
  const start = parseHhMm(row.start)
  let end = parseHhMm(row.end)
  if (start === null || end === null) return 'incomplete'
  if (end === 0) end = 24 * 60
  return end > start ? { start, end } : 'invalid-range'
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 一天里的分钟数写成时刻；1440 写 24:00（周历、元信息里到当天结束的写法）。 */
export function minutesText(minutes: number): string {
  return minutes >= 24 * 60 ? '24:00' : hhmm(minutes)
}

/** 规划里一天的显示（「11-11 周三」）。 */
export function dayLabel(locale: Locale, date: LocalDate): string {
  return `${date.slice(5)} ${weekdayName(locale, weekdayOf(date))}`
}

/** 输入里存的结束时刻：到当天结束存 00:00（同时间块表单）。 */
function endField(minutes: number): string {
  return minutes >= 24 * 60 ? '00:00' : hhmm(minutes)
}

/**
 * 在周历上拖出来的一段和同一天已有的段搭上时并成一段（相接也算）；写错的段不参与合并，留在最后。
 * keepKey 是新拖出的那一段的键：并进别的段时，合并后的段沿用它的键，页面据此选中合并后的结果。
 */
export function mergeDay(rows: readonly WindowRow[], keepKey: number): WindowRow[] {
  const good: Array<{ key: number; start: number; end: number }> = []
  const bad: WindowRow[] = []
  for (const row of rows) {
    const minutes = windowMinutes(row)
    if (typeof minutes === 'string') bad.push(row)
    else good.push({ key: row.key, ...minutes })
  }
  good.sort((a, b) => a.start - b.start)
  const merged: Array<{ key: number; start: number; end: number }> = []
  for (const item of good) {
    const last = merged.at(-1)
    if (last !== undefined && item.start <= last.end) {
      last.end = Math.max(last.end, item.end)
      if (item.key === keepKey) last.key = keepKey
    } else {
      merged.push({ ...item })
    }
  }
  return [...merged.map(item => ({ key: item.key, start: hhmm(item.start), end: endField(item.end) })), ...bad]
}

/**
 * 点日期头新加的一段：这天还空着给 09:00–12:00；今天给现在（取整到 15 分钟）以后的一小时；
 * 已经有段时接在最后一段后面一小时。键入就能改。
 * 排不下时（最后一段已到 24:00、今天已过了 24:00 前的最后一刻）从空档里找：今天的空档从现在取整以后算，
 * 找不到就返回 null，由调用方提示「这天已排满」，不再堆出重叠的窗口。
 */
export function newWindowAt(rows: readonly WindowRow[], isToday: boolean, nowMinutes: number, key: number): WindowRow | null {
  const DAY = 24 * 60
  // 今天不能排到现在以前：起点的下限是现在取整以后，不再压到 23:00（那样 23:00 以后新窗口会落在过去）
  const floor = isToday ? Math.ceil(nowMinutes / 15) * 15 : 0
  const taken = unionMinutes(rows)
  const last = taken.at(-1)?.end ?? -1
  let start = last >= 0 ? Math.max(floor, last + 60) : isToday ? floor : 9 * 60
  let end = last >= 0 ? start + 60 : isToday ? start + 60 : 12 * 60
  if (start >= DAY) {
    // 接在最后一段后面放不下：找第一个不早于 floor 的空档
    let cursor = floor
    start = -1
    for (const item of taken) {
      if (item.start - cursor > 0 && cursor < DAY) {
        start = cursor
        end = Math.min(item.start, cursor + 60)
        break
      }
      cursor = Math.max(cursor, item.end)
    }
    if (start < 0 && cursor < DAY) {
      start = cursor
      end = Math.min(DAY, cursor + 60)
    }
    if (start < 0) return null
  }
  return { key, start: hhmm(start), end: endField(Math.min(DAY, end)) }
}

/**
 * 一天里填完整、合法的窗口按并集合并，开始早的在前。只合并真正重叠的（相接的仍是两段）。
 * 检查器改出来的重叠在收起检查器时并掉（mergeDay），这里是兜底：起止改到一半的重叠不能原样发给模型，也不能让合计重复算。
 */
export function unionMinutes(rows: readonly WindowRow[]): Array<{ start: number; end: number }> {
  const good: Array<{ start: number; end: number }> = []
  for (const row of rows) {
    const minutes = windowMinutes(row)
    if (typeof minutes === 'object') good.push(minutes)
  }
  good.sort((a, b) => a.start - b.start)
  const merged: Array<{ start: number; end: number }> = []
  for (const item of good) {
    const last = merged.at(-1)
    if (last !== undefined && item.start < last.end) last.end = Math.max(last.end, item.end)
    else merged.push({ ...item })
  }
  return merged
}

/** 输入里规划范围内、填完整且合法的窗口（发给主进程的形式，结束可以是 24:00；重叠的合并成一段）。 */
export function planWindows(inputs: PlanInputs, today: LocalDate): PlanWindow[] {
  const out: PlanWindow[] = []
  for (const date of horizonDates(inputs.horizon, startDateOf(inputs, today))) {
    for (const minutes of unionMinutes(inputs.windows[date] ?? [])) {
      out.push({ date, start: hhmm(minutes.start), end: hhmm(minutes.end) })
    }
  }
  return out
}

/** 规划范围内有问题的窗口行数（不完整、结束不晚于开始）：有问题时不能生成，免得用户以为填了的时间被悄悄丢掉。 */
export function invalidWindowCount(inputs: PlanInputs, today: LocalDate): number {
  let count = 0
  for (const date of horizonDates(inputs.horizon, startDateOf(inputs, today))) {
    for (const row of inputs.windows[date] ?? []) if (typeof windowMinutes(row) === 'string') count += 1
  }
  return count
}

/**
 * 把一天的时间段复制到规划范围里其余空着的工作日（周一到周五）：已经填了的日子不动，周末留空（4.6 第 2 步），
 * 只是省得逐天重填。nextKey 给新行分配界面里的键。
 */
export function copyToEmptyWeekdays(inputs: PlanInputs, from: LocalDate, dates: readonly LocalDate[], nextKey: () => number): PlanInputs {
  const rows = inputs.windows[from] ?? []
  if (rows.length === 0) return inputs
  const windows: Record<LocalDate, readonly WindowRow[]> = { ...inputs.windows }
  for (const date of dates) {
    const weekday = weekdayOf(date)
    if (date === from || weekday === 0 || weekday === 6 || (windows[date] ?? []).length > 0) continue
    windows[date] = rows.map(row => ({ key: nextKey(), start: row.start, end: row.end }))
  }
  return { ...inputs, windows }
}

/** 已发出的窗口按日期分组（规划页上写明这一版用的可用时间）。 */
export function windowsByDate(windows: readonly PlanWindow[]): Array<{ date: LocalDate; windows: PlanWindow[] }> {
  const groups: Array<{ date: LocalDate; windows: PlanWindow[] }> = []
  for (const window of [...windows].sort((a, b) => (a.date === b.date ? a.start.localeCompare(b.start) : a.date.localeCompare(b.date)))) {
    const last = groups.at(-1)
    if (last !== undefined && last.date === window.date) last.windows.push(window)
    else groups.push({ date: window.date, windows: [window] })
  }
  return groups
}

/** 可以考虑的任务：未完成、未归档、所属项目也没有归档。 */
export function plannableTasks(items: readonly TaskListItem[]): TaskListItem[] {
  return items.filter(item => item.task.status !== 'done' && item.task.archivedAt === null && !item.projectArchived)
}

export function planRequest(inputs: PlanInputs, tasks: readonly TaskListItem[], today: LocalDate): PlanRequest {
  return {
    horizon: inputs.horizon,
    startDate: startDateOf(inputs, today),
    windows: planWindows(inputs, today),
    taskIds: plannableTasks(tasks).map(item => item.task.id).filter(id => !inputs.uncheckedTasks.includes(id)),
    includeEntries: inputs.includeEntries,
    exclusions: [...inputs.selection.exclusions],
    truncate: inputs.selection.truncate,
  }
}

/** 还不能生成的原因（按先后，界面只说第一条）。 */
export type PlanBlocker = 'no-windows' | 'invalid-windows' | 'no-tasks'

export function planBlocker(request: PlanRequest, invalidWindows: number): PlanBlocker | null {
  if (invalidWindows > 0) return 'invalid-windows'
  if (request.windows.length === 0) return 'no-windows'
  if (request.taskIds.length === 0) return 'no-tasks'
  return null
}

/** 修改要求再生成：上一版的请求原样再用（note 另传）。 */
export function requestOf(version: PlanDetail['version']): PlanRequest {
  const { horizon, startDate, windows, taskIds, includeEntries, exclusions, truncate } = version.request
  return { horizon, startDate, windows, taskIds, includeEntries, exclusions, truncate }
}

// ───────────────────────────── 草案 ─────────────────────────────

/**
 * 确认不了、要先编辑的问题：起止不合法、跨午夜、已经过去、任务不存在或已归档、没有任务。界面只挡明知会失败的；
 * 超出窗口、任务已完成、重叠、超过截止日期标出来、默认不勾选（超过截止日期只提醒），由用户决定，确认时主进程再按当前日历校验。
 */
const BLOCKING: readonly BlockIssueCode[] = ['invalid-range', 'crosses-midnight', 'in-past', 'task-missing', 'task-archived', 'task-required']

export interface DraftBlock {
  index: number
  /** edits 的键：block.<序号>。 */
  key: string
  startAt: number | null
  endAt: number | null
  /** 起点的本地日期；起止不合法时为 null。 */
  date: LocalDate | null
  taskId: Id | null
  /** 引用的候选新任务序号；引用已有任务时为 -1。 */
  newTaskIndex: number
  reason: string
  assumptions: readonly string[]
  errors: readonly BlockIssue[]
  warnings: readonly BlockIssue[]
  /** 重叠的已有时间块。 */
  overlapIds: readonly Id[]
  /** 重叠的草案里的其他建议块（序号）。 */
  clashes: readonly number[]
  /** 模型为这一条引用的来源里不属于这一版实际发送的条目（10.6）：只提示，不影响确认。 */
  invalidSources: readonly Id[]
  edited: boolean
  /** 有确认不了的问题。 */
  blocked: boolean
  /** 有问题（默认不勾选）：任何错误，或和已有安排、其他建议重叠。 */
  problem: boolean
}

export interface DraftNewTask {
  index: number
  /** edits 的键：newTask.<序号>。 */
  key: string
  title: string
  projectId: Id | null
  estimateMinutes: number | null
  reason: string
  edited: boolean
}

function overlapTargets(warnings: readonly BlockIssue[]): { overlapIds: Id[]; clashes: number[] } {
  const overlapIds: Id[] = []
  const clashes: number[] = []
  for (const warning of warnings) {
    if (warning.code !== 'overlap') continue
    for (const part of (warning.detail ?? '').split(',')) {
      if (part === '') continue
      // 和草案里其他建议的重叠写成 plan:<序号>（shared/plan-output.ts 的 checkPlan）。
      if (part.startsWith('plan:')) {
        const index = Number(part.slice(5))
        if (Number.isInteger(index)) clashes.push(index)
      } else {
        overlapIds.push(part)
      }
    }
  }
  return { overlapIds, clashes }
}

export function draftBlocks(detail: PlanDetail, tz: string): DraftBlock[] {
  const { version } = detail
  return version.output.blocks.map((suggestion, index) => {
    const effective = effectiveBlock(version.output, index, version.edits, tz)
    const check = version.checks.find(item => item.index === index)
    const errors = check?.errors ?? []
    const warnings = check?.warnings ?? []
    const startAt = check?.startAt ?? effective.startAt
    const endAt = check?.endAt ?? effective.endAt
    const { overlapIds, clashes } = overlapTargets(warnings)
    const key = `block.${index}`
    return {
      index,
      key,
      startAt,
      endAt,
      date: startAt === null ? null : localDateOf(startAt, tz),
      taskId: effective.taskId,
      newTaskIndex: effective.newTaskIndex,
      reason: suggestion.reason,
      assumptions: suggestion.assumptions,
      errors,
      warnings,
      overlapIds,
      clashes,
      invalidSources: check?.invalidSources ?? [],
      edited: version.edits[key] !== undefined,
      blocked: errors.some(issue => BLOCKING.includes(issue.code)),
      problem: errors.length > 0 || warnings.some(issue => issue.code === 'overlap'),
    }
  })
}

/**
 * 已经创建的条目：主进程记着的（PlanDetail.items 里已创建的，重新打开规划页时也在）加上这次在页面上刚确认成功的
 * （确认的结果先到，重新读取的详情后到）。
 */
export function createdKeys(detail: PlanDetail, confirmedHere: ReadonlySet<string>): ReadonlySet<string> {
  const keys = new Set(confirmedHere)
  for (const [key, state] of Object.entries(detail.items)) {
    if (state.status === 'created') keys.add(key)
  }
  return keys
}

export function draftNewTasks(detail: PlanDetail): DraftNewTask[] {
  const { version } = detail
  return version.output.newTasks.map((task, index) => {
    const key = `newTask.${index}`
    const edit = version.edits[key]
    return {
      index,
      key,
      title: edit?.newTaskTitle ?? task.title,
      projectId: edit?.newTaskProjectId ?? null,
      estimateMinutes: task.estimateMinutes,
      reason: task.reason,
      edited: edit !== undefined,
    }
  })
}

/**
 * 按任务 ID 查现在的标题；查不到时返回 undefined，由调用方写「任务不存在」或模型给的标题。
 * ID 是模型写的，解析时只查字符串长度，可能是 __proto__、constructor：普通对象上直接取会拿到 Object.prototype 或函数，
 * 不是 undefined，?? 的兜底不走，React 渲染它时抛错、主窗口整个白屏，所以只认对象自己的键。
 */
export function taskTitleOf(titles: PlanDetail['taskTitles'], id: Id): string | undefined {
  return Object.hasOwn(titles, id) ? titles[id] : undefined
}

/** 按日期分组（起止不合法的放在最后一组，date 为 null），组内按开始时间。 */
export function groupByDay(blocks: readonly DraftBlock[]): Array<{ date: LocalDate | null; blocks: DraftBlock[] }> {
  const startOf = (block: DraftBlock): number => block.startAt ?? Number.MAX_SAFE_INTEGER
  const sorted = [...blocks].sort((a, b) => startOf(a) - startOf(b) || a.index - b.index)
  const groups: Array<{ date: LocalDate | null; blocks: DraftBlock[] }> = []
  for (const block of sorted) {
    const last = groups.at(-1)
    if (last !== undefined && last.date === block.date) last.blocks.push(block)
    else groups.push({ date: block.date, blocks: [block] })
  }
  return groups
}

// ───────────────────────────── 勾选 ─────────────────────────────

/**
 * 勾选：用户没动过的条目按默认值（建议块没问题才勾，候选新任务默认勾选）；用户勾过、取消过的按用户的。
 * 编辑一条后页面清掉它的记录，按新的校验结果重新取默认值。确认不了的块和已经创建的条目不算勾选。
 */
export type Touched = Readonly<Record<string, boolean>>

export function blockSelected(block: DraftBlock, touched: Touched, created: ReadonlySet<string>): boolean {
  if (block.blocked || created.has(block.key)) return false
  return touched[block.key] ?? !block.problem
}

export function newTaskSelected(task: DraftNewTask, touched: Touched, created: ReadonlySet<string>): boolean {
  if (created.has(task.key)) return false
  return touched[task.key] ?? true
}

// ───────────────────────────── 确认清单 ─────────────────────────────

export type ConfirmEntry =
  | {
    kind: 'newTask'
    index: number
    key: string
    task: DraftNewTask
    /** 没勾、但勾选的时间块引用它，所以一起创建（10.9「将同时创建任务『X』」）。 */
    pulledIn: boolean
  }
  | {
    kind: 'block'
    index: number
    key: string
    block: DraftBlock
    /** 要用户决定「仍然创建」的重叠：和已有安排、或和这一批里（或之前已经创建的）其他建议块重叠。 */
    needsDecision: boolean
  }

/**
 * 确认清单：候选新任务在前（同一事务里先建任务，失败则引用它的块也不建），时间块按开始时间排；
 * 勾选的块引用、但没勾的新任务一起带上并标出来，确认前就列在清单里，不在背后多建东西。
 * mustDecide：上一次确认时主进程按当时的日历报了「需要决定」的块（生成之后日历变了，AT-23），草案的校验结果没标重叠也要再问。
 */
export function confirmEntries(
  blocks: readonly DraftBlock[],
  newTasks: readonly DraftNewTask[],
  touched: Touched,
  created: ReadonlySet<string>,
  mustDecide: ReadonlySet<string> = new Set(),
): ConfirmEntry[] {
  const chosenBlocks = blocks.filter(block => blockSelected(block, touched, created))
  const needed = new Set(chosenBlocks.filter(block => block.taskId === null && block.newTaskIndex >= 0).map(block => block.newTaskIndex))
  const entries: ConfirmEntry[] = []
  for (const task of newTasks) {
    if (created.has(task.key)) continue
    const chosen = newTaskSelected(task, touched, created)
    if (!chosen && !needed.has(task.index)) continue
    entries.push({ kind: 'newTask', index: task.index, key: task.key, task, pulledIn: !chosen })
  }
  const batch = new Set(chosenBlocks.map(block => block.index))
  const ordered = [...chosenBlocks].sort((a, b) => (a.startAt ?? 0) - (b.startAt ?? 0) || a.index - b.index)
  for (const block of ordered) {
    const clash = block.clashes.some(index => batch.has(index) || created.has(`block.${index}`))
    const needsDecision = block.overlapIds.length > 0 || clash || mustDecide.has(block.key)
    entries.push({ kind: 'block', index: block.index, key: block.key, block, needsDecision })
  }
  return entries
}

/** plans.confirmSelected 的条目：选了「仍然创建」的重叠条目带上 acceptOverlap（exactOptionalPropertyTypes：没选不写）。 */
export function confirmItems(
  entries: readonly ConfirmEntry[],
  accepted: ReadonlySet<string>,
): Array<{ kind: 'block' | 'newTask'; index: number; acceptOverlap?: boolean; onlyWithBlock?: boolean }> {
  return entries.map((entry) => {
    if (entry.kind === 'newTask' && entry.pulledIn) return { kind: 'newTask', index: entry.index, onlyWithBlock: true }
    if (entry.kind === 'block' && entry.needsDecision && accepted.has(entry.key)) return { kind: 'block', index: entry.index, acceptOverlap: true }
    return { kind: entry.kind, index: entry.index }
  })
}

/**
 * 确认结果对回清单里的条目。主进程按请求的顺序逐条返回（契约 plans.confirmSelected 写明，同 proposals.confirm）；条数对不上时不猜，
 * 结果只按条数汇总，不标到具体条目上。
 */
export function matchOutcomes(
  entries: readonly ConfirmEntry[],
  outcomes: readonly ConfirmOutcome[],
): Array<{ entry: ConfirmEntry; outcome: ConfirmOutcome }> | null {
  if (entries.length !== outcomes.length) return null
  const matched: Array<{ entry: ConfirmEntry; outcome: ConfirmOutcome }> = []
  entries.forEach((entry, i) => {
    const outcome = outcomes[i]
    if (outcome !== undefined) matched.push({ entry, outcome })
  })
  return matched
}

/** 结果的条数：已创建（含之前已经创建过的）和没创建的。 */
export function countOutcomes(outcomes: readonly ConfirmOutcome[]): { created: number; notCreated: number } {
  const created = outcomes.filter(outcome => outcome.ok).length
  return { created, notCreated: outcomes.length - created }
}
