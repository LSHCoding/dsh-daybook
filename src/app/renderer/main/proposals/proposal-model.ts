// 行动建议在界面上的判断与显示（需求 P-03、X-05，design-spec 10.6、10.9）。纯函数，待确认页、对话记录页、确认清单共用。
// 「来源无效」「无范围来源」「目标已变化」「需要决定」等标记由主进程在每次列出时现算（D21）；界面只决定：
// 用户这一次的选择（去掉无效来源、补选的归属、仍然创建）够不够确认，确认时带上哪些选择，确认清单里先建什么。
// 确认时主进程按当前数据重新校验（P-04、AT-23），界面判断只用来挡住明知会失败的请求、说明还差什么。
// 这些选择是对着当时看到的草案和重叠做的：编辑保存后整条作废（页面清掉），「仍然创建」只对勾选时列出的重叠块有效。

import type { ErrorInfo } from '../../../../shared/errors.ts'
import type {
  CalendarBlock, ConfirmItem, ConfirmOutcome, EntryTarget, Id, LocalDate, ProposalFlag, ProposalResultBefore, ProposalView, TaskStatus,
  TaskUpdateChanges,
} from '../../../../shared/types.ts'
import { formatDuration, taskStatusName, tCommon } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { localDateOf } from '../../../../shared/time.ts'
import { datedRange, dateTimeLabel, shortDate, timeRange } from '../../format.ts'
import type { Translate } from '../../i18n.ts'

/** 用户在一条建议上这一次做的选择（不存盘，确认时随请求带上；只查看、取消都不产生写入）。 */
export interface Decision {
  /** 「去掉无效来源」后确认（AT-16）。 */
  removeInvalid?: boolean
  /**
   * 与已有安排重叠时「仍然创建」（AT-22：已有块从不被移动或删除）：记下勾选时列出的重叠块 ID，null 是取消了勾选。
   * 之后又多出别的重叠（同一页先确认了另一条建议、建出了新块）时这次勾选不再算数，要对着新的重叠重新决定（10.8「逐条选」）。
   */
  acceptOverlap?: readonly Id[] | null
  /** 无范围来源的记录建议补选的归属。 */
  target?: { target: EntryTarget; label: string }
  /** 无范围来源的任务建议补选的项目；null 是明确选了「无项目」。 */
  projectId?: Id | null
}

/** 上一次确认这条建议失败的结果（留在那一条上说明原因；「需要决定」时带着主进程当时找到的重叠块）。 */
export interface Failure {
  error: ErrorInfo
  overlaps?: CalendarBlock[]
}

/**
 * 这条建议现在要不要对重叠做决定、和哪些块重叠；不用决定时为 null。以列表现算的标记为准（列表每次刷新都按当前日历重算）；
 * 列表没标、确认时主进程却报了「需要决定」的（两次之间日历变了），用确认结果里的重叠块，主进程没给时为空列表。
 */
export function overlapsOf(view: ProposalView, failure: Failure | null): readonly CalendarBlock[] | null {
  if (view.flags.includes('needs-decision')) return view.overlaps
  if (failure?.error.code === 'daybook/proposal/needs-decision') return failure.overlaps ?? []
  return null
}

/** 「仍然创建」是否还算数：勾选过，而且现在的每个重叠块都在勾选时列出的那些里。 */
export function acceptsOverlap(decision: Decision | undefined, overlaps: readonly CalendarBlock[] | null): boolean {
  const accepted = decision?.acceptOverlap
  if (overlaps === null || accepted === undefined || accepted === null) return false
  return overlaps.every(item => accepted.includes(item.block.id))
}

/** 勾选、取消「仍然创建」时记下的选择。 */
export function overlapDecision(overlaps: readonly CalendarBlock[], accept: boolean): Pick<Decision, 'acceptOverlap'> {
  return { acceptOverlap: accept ? overlaps.map(item => item.block.id) : null }
}

export const KIND_KEYS: Record<ProposalView['proposal']['kind'], UiKey> = {
  create_task: 'proposals.kind.create_task',
  create_time_block: 'proposals.kind.create_time_block',
  save_entry: 'proposals.kind.save_entry',
  add_focus_session: 'proposals.kind.add_focus_session',
  update_task: 'proposals.kind.update_task',
  set_task_status: 'proposals.kind.set_task_status',
  update_time_block: 'proposals.kind.update_time_block',
}

/** 外部 Agent（MCP）才会提出的四种建议：待确认页上只能确认或拒绝，不能编辑（V0.1.4 design-spec 4.2）。 */
const READONLY_KINDS: readonly ProposalView['proposal']['kind'][] = ['add_focus_session', 'update_task', 'set_task_status', 'update_time_block']

export function isReadonlyKind(kind: ProposalView['proposal']['kind']): boolean {
  return READONLY_KINDS.includes(kind)
}

export const STATUS_KEYS: Record<ProposalView['proposal']['status'], UiKey> = {
  pending: 'proposals.status.pending',
  created: 'proposals.status.created',
  rejected: 'proposals.status.rejected',
}

/** 写进去以后又在「今天」里撤回了：东西已经不在、或者改回去了，不写「已创建」，也不给点开。 */
export function isUndone(proposal: ProposalView['proposal']): boolean {
  return proposal.status === 'created' && proposal.result?.some(item => item.undone === true) === true
}

/** 已处理状态的文案：修改类（Agent 的四种建议）确认后没有新建对象，不能写「已创建」。 */
export function statusKeyOf(kind: ProposalView['proposal']['kind'], status: ProposalView['proposal']['status']): UiKey {
  return status === 'created' && isReadonlyKind(kind) ? 'proposals.status.applied' : STATUS_KEYS[status]
}

export const FLAG_KEYS: Record<ProposalFlag, UiKey> = {
  'invalid-sources': 'proposals.flag.invalid-sources',
  'no-scope': 'proposals.flag.no-scope',
  'target-changed': 'proposals.flag.target-changed',
  'needs-decision': 'proposals.flag.needs-decision',
  'in-past': 'proposals.flag.in-past',
  'crosses-midnight': 'proposals.flag.crosses-midnight',
  'session-open': 'proposals.flag.session-open',
  'invalid': 'proposals.flag.invalid',
}

export const FLAG_HINT_KEYS: Record<ProposalFlag, UiKey> = {
  'invalid-sources': 'proposals.flagHint.invalid-sources',
  'no-scope': 'proposals.flagHint.no-scope',
  'target-changed': 'proposals.flagHint.target-changed',
  'needs-decision': 'proposals.flagHint.needs-decision',
  'in-past': 'proposals.flagHint.in-past',
  'crosses-midnight': 'proposals.flagHint.crosses-midnight',
  'session-open': 'proposals.flagHint.session-open',
  'invalid': 'proposals.flagHint.invalid',
}

/** 要编辑才能确认的标记（目标已变化、时间已过去、跨午夜、内容不完整）；时间已过去有例外，见 pastIsHint。 */
const EDIT_FLAGS: readonly ProposalFlag[] = ['target-changed', 'in-past', 'crosses-midnight', 'invalid']
/** 暂时挡着确认、不用编辑的标记：任务有进行中的专注，结束后标记自己消失。 */
const WAIT_FLAGS: readonly ProposalFlag[] = ['session-open']

/** 时间已过去只作提示、不拦确认：对话来的建议（dsh 会话、MCP 的 Agent）可以用来补记（V0.1.7 需求 5）；规划、复盘来的仍要改时间。 */
export function pastIsHint(view: ProposalView): boolean {
  return view.flags.includes('in-past') && view.proposal.origin === 'conversation'
}

/** 这条建议现在有哪些要编辑才能确认的标记。 */
export function editFlags(view: ProposalView): ProposalFlag[] {
  return EDIT_FLAGS.filter(flag => view.flags.includes(flag) && !(flag === 'in-past' && pastIsHint(view)))
}

/** 无范围来源要补选归属的建议类型：记录补归属，任务补项目；时间块本来就指向一个任务。 */
export function needsScopeChoice(view: ProposalView): boolean {
  return view.flags.includes('no-scope') && view.proposal.kind !== 'create_time_block'
}

/**
 * 还挡着确认的标记。「需要决定」不在里面：重叠以确认那一刻的日历为准（AT-23），主进程会再判一次，
 * 界面给出「仍然创建」，没选时由主进程返回「需要决定」并列出重叠的块。
 */
export function confirmBlockers(view: ProposalView, decision: Decision = {}): ProposalFlag[] {
  if (view.proposal.status !== 'pending') return []
  const blockers: ProposalFlag[] = []
  if (view.flags.includes('invalid-sources') && decision.removeInvalid !== true) blockers.push('invalid-sources')
  if (needsScopeChoice(view)) {
    const chosen = view.proposal.kind === 'save_entry' ? decision.target !== undefined : decision.projectId !== undefined
    if (!chosen) blockers.push('no-scope')
  }
  blockers.push(...editFlags(view))
  for (const flag of WAIT_FLAGS) if (view.flags.includes(flag)) blockers.push(flag)
  return blockers
}

export function canConfirm(view: ProposalView, decision: Decision = {}): boolean {
  return view.proposal.status === 'pending' && confirmBlockers(view, decision).length === 0
}

/**
 * 确认请求里的一项：只带用户明确做过、现在还算数的选择（exactOptionalPropertyTypes：没选的字段不写）。
 * overlaps 是 overlapsOf 的结果：「仍然创建」只在现在的重叠都是勾选时看到的那些时才带上。
 */
export function confirmItem(view: ProposalView, decision: Decision = {}, overlaps: readonly CalendarBlock[] | null = null): ConfirmItem {
  const item: ConfirmItem = { id: view.proposal.id }
  if (acceptsOverlap(decision, overlaps)) item.acceptOverlap = true
  if (decision.removeInvalid === true && view.flags.includes('invalid-sources')) item.removeInvalidSources = true
  if (view.proposal.kind === 'save_entry' && decision.target !== undefined) item.target = decision.target.target
  if (view.proposal.kind === 'create_task' && decision.projectId !== undefined) item.projectId = decision.projectId
  return item
}

/** 时间块依赖的同一批新任务建议（还在待确认里时）。 */
export function dependencyOf(view: ProposalView, pending: ReadonlyMap<Id, ProposalView>): ProposalView | null {
  const dependsOn = view.proposal.dependsOn
  if (dependsOn === null) return null
  const dependency = pending.get(dependsOn)
  return dependency !== undefined && dependency.proposal.status === 'pending' ? dependency : null
}

export interface PlannedItem {
  view: ProposalView
  /** 用户没勾、但它引用的时间块勾了，所以一起创建的新任务（design-spec 10.9「将同时创建任务『X』」）。 */
  pulledIn: boolean
}

/**
 * 确认清单的顺序：被时间块依赖的新任务排在最前（同一事务里先建任务，失败则块也不建），其余按列表顺序。
 * 依赖的任务没勾也一起带上并标出来，确认前就列在清单里，不在背后多建东西。
 */
export function planConfirmation(selected: readonly ProposalView[], pending: ReadonlyMap<Id, ProposalView>): PlannedItem[] {
  const chosen = new Set(selected.map(view => view.proposal.id))
  const seen = new Set<Id>()
  const out: PlannedItem[] = []
  for (const view of selected) {
    const dependency = dependencyOf(view, pending)
    if (dependency === null || seen.has(dependency.proposal.id)) continue
    seen.add(dependency.proposal.id)
    out.push({ view: dependency, pulledIn: !chosen.has(dependency.proposal.id) })
  }
  for (const view of selected) {
    if (seen.has(view.proposal.id)) continue
    seen.add(view.proposal.id)
    out.push({ view, pulledIn: false })
  }
  return out
}

/**
 * 把确认清单切成每批不超过 max 条（proposals.confirm 的上限 MAX_CONFIRM_ITEMS，审查 #29）。时间块和它依赖的新任务必须在同一批：
 * 主进程在块的事务里先建任务，只随块一起建的任务（pulledIn）要和块在同一次请求里才找得到它的选择。
 * 依赖关系只有一层（块 → 新任务），按「依赖的任务在清单里就跟着它」分组，组内保持清单顺序，组按第一次出现的顺序装批。
 */
export function confirmBatches(items: readonly PlannedItem[], max: number): PlannedItem[][] {
  const listed = new Set(items.map(item => item.view.proposal.id))
  const groups = new Map<Id, PlannedItem[]>()
  for (const item of items) {
    const dependsOn = item.view.proposal.dependsOn
    const key = dependsOn !== null && listed.has(dependsOn) ? dependsOn : item.view.proposal.id
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [item])
    else group.push(item)
  }
  const batches: PlannedItem[][] = []
  let current: PlannedItem[] = []
  for (const group of groups.values()) {
    if (current.length > 0 && current.length + group.length > max) {
      batches.push(current)
      current = []
    }
    current.push(...group)
  }
  if (current.length > 0) batches.push(current)
  return batches
}

export function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

export interface SkippedItem {
  view: ProposalView
  /** 挡着它的问题；依赖的新任务还有问题时是那条任务的问题。 */
  blockers: ProposalFlag[]
}

/**
 * 勾选的建议分成两份：这次发出去的（依赖的新任务排在前面）和还有问题、这次不发的。
 * 依赖的新任务自己还有问题（例如还没选项目）时，引用它的时间块也不发：先建任务再建块，任务建不了块也建不了。
 */
export function prepareConfirmation(
  selected: readonly ProposalView[],
  pending: ReadonlyMap<Id, ProposalView>,
  decisions: Readonly<Record<Id, Decision>>,
): { items: PlannedItem[]; skipped: SkippedItem[] } {
  const skipped: SkippedItem[] = []
  const ready: ProposalView[] = []
  for (const view of selected) {
    const blockers = confirmBlockers(view, decisions[view.proposal.id])
    if (blockers.length > 0) {
      skipped.push({ view, blockers })
      continue
    }
    const dependency = dependencyOf(view, pending)
    const dependencyBlockers = dependency === null ? [] : confirmBlockers(dependency, decisions[dependency.proposal.id])
    if (dependencyBlockers.length > 0) {
      skipped.push({ view, blockers: dependencyBlockers })
      continue
    }
    ready.push(view)
  }
  return { items: planConfirmation(ready, pending), skipped }
}

export interface ConfirmSummary {
  created: number
  /** 没有创建的：确认失败的，加上因为还有问题没有发出去的。 */
  notCreated: number
}

export function summarizeOutcomes(outcomes: readonly ConfirmOutcome[], skipped = 0): ConfirmSummary {
  const created = outcomes.filter(outcome => outcome.ok).length
  return { created, notCreated: outcomes.length - created + skipped }
}

// ───────────────────────────── 显示 ─────────────────────────────

export interface ProposalLookups {
  projects: ReadonlyMap<Id, string>
  tasks: ReadonlyMap<Id, string>
  /** 待确认的建议（时间块引用同一批里的新任务时取它的标题）。 */
  pending: ReadonlyMap<Id, ProposalView>
  tz: string
  today: LocalDate
}

function clip(text: string, max: number): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max)}…` : single
}

/** 时间块建议的任务名：已有任务，或同一批里的新任务「X」。 */
export function blockTaskText(t: Translate, view: ProposalView, lookups: ProposalLookups): string {
  const { data } = view.proposal
  if (data.kind !== 'create_time_block') return ''
  const taskId = data.fields.taskId
  if (view.taskTitle !== null) return view.taskTitle
  if (taskId !== null) return lookups.tasks.get(taskId) ?? t('proposals.unknownTask')
  const dependsOn = view.proposal.dependsOn
  const dependency = dependsOn === null ? undefined : lookups.pending.get(dependsOn)
  if (dependency?.proposal.data.kind === 'create_task') return t('proposals.newTask', { title: dependency.proposal.data.fields.title })
  return t('proposals.unknownTask')
}

/** 日常块建议的名字；没有标题（只可能来自恢复的数据）时写「（无标题）」。 */
function routineTitle(t: Translate, title: string): string {
  return title.trim() === '' ? t('common.untitled') : title
}

function projectText(t: Translate, projectId: Id | null, lookups: ProposalLookups): string {
  return projectId === null ? t('common.noProject') : (lookups.projects.get(projectId) ?? t('proposals.unknownProject'))
}

/** 记录归属的显示。taskTitle 是主进程给的显示名（任务或会话所属的任务）。 */
export function entryTargetText(
  t: Translate,
  locale: Locale,
  target: EntryTarget | null,
  view: ProposalView,
  lookups: ProposalLookups,
): string {
  if (target === null) return t('proposals.noTarget')
  switch (target.kind) {
    case 'inbox': return tCommon(locale, 'inbox')
    case 'project': return lookups.projects.get(target.id) ?? t('proposals.unknownProject')
    case 'task': return view.taskTitle ?? lookups.tasks.get(target.id) ?? t('proposals.unknownTask')
    case 'session': return t('proposals.sessionTarget', { title: view.taskTitle ?? t('proposals.unknownTask') })
  }
}

/** 改任务、改状态建议指向的任务名：主进程给的显示名，没有时按任务表查。 */
function taskNameOf(t: Translate, view: ProposalView, taskId: Id, lookups: ProposalLookups): string {
  return view.taskTitle ?? lookups.tasks.get(taskId) ?? t('proposals.unknownTask')
}

/** 补记专注的名字：关联了任务时是任务名，没有时是专注自己的名字。 */
function focusName(t: Translate, view: ProposalView, lookups: ProposalLookups): string {
  const { data } = view.proposal
  if (data.kind !== 'add_focus_session') return ''
  const { taskId, title } = data.fields
  if (taskId !== null) return taskNameOf(t, view, taskId, lookups)
  return title.trim() === '' ? t('common.untitled') : title
}

/** 改时间块建议指向的块：任务名，或「日常「标题」」。 */
function updatedBlockName(t: Translate, view: ProposalView): string {
  if (view.routineTitle !== undefined) return t('proposals.routineBlock', { title: routineTitle(t, view.routineTitle) })
  return view.taskTitle ?? t('proposals.type.create_time_block')
}

/** 一条建议的标题（列表、清单、提示里用）。 */
export function proposalTitle(t: Translate, view: ProposalView, lookups: ProposalLookups): string {
  const { data } = view.proposal
  switch (data.kind) {
    case 'create_task': return data.fields.title.trim() === '' ? t('common.untitled') : data.fields.title
    case 'create_time_block': {
      const { startAt, endAt, routine } = data.fields
      const name = routine === undefined ? blockTaskText(t, view, lookups) : t('proposals.routineBlock', { title: routineTitle(t, routine.title) })
      return `${datedRange(startAt, endAt, lookups.tz, lookups.today)} · ${name}`
    }
    case 'save_entry': return clip(data.fields.body, 40)
    case 'add_focus_session': return focusName(t, view, lookups)
    case 'update_task': return taskNameOf(t, view, data.fields.taskId, lookups)
    case 'set_task_status': return taskNameOf(t, view, data.fields.taskId, lookups)
    // 块所属的任务名或日常的标题（块已不存在时用类型名）：原起止写在下面的改动说明里
    case 'update_time_block': return updatedBlockName(t, view)
  }
}

export interface FieldRow {
  label: string
  value: string
  /** 正文、说明这类长文本按原样换行显示。 */
  long?: boolean
}

/** 草案的全部字段（P-03「每条显示类型、草案字段」；单条确认的依赖清单也要列出全部字段，10.9）。 */
export function proposalFields(t: Translate, locale: Locale, view: ProposalView, lookups: ProposalLookups): FieldRow[] {
  const { data } = view.proposal
  switch (data.kind) {
    case 'create_task': {
      const f = data.fields
      return [
        { label: t('task.form.name'), value: f.title.trim() === '' ? t('common.untitled') : f.title },
        { label: t('task.description'), value: f.description === '' ? t('task.noDescription') : f.description, long: true },
        { label: t('task.project'), value: projectText(t, f.projectId, lookups) },
        { label: t('task.dueDate'), value: f.dueDate === null ? t('task.noDue') : `${shortDate(f.dueDate)}${f.dueTime == null ? '' : ` ${f.dueTime}`}` },
        { label: t('task.estimate'), value: f.estimateMinutes === null ? t('task.noEstimate') : t('common.minutes', { minutes: f.estimateMinutes }) },
      ]
    }
    case 'create_time_block': {
      const f = data.fields
      const rows: FieldRow[] = [
        ...(f.routine === undefined
          ? [{ label: t('block.task'), value: blockTaskText(t, view, lookups) }]
          : [
            { label: t('block.kind.routine'), value: routineTitle(t, f.routine.title) },
            { label: t('task.project'), value: projectText(t, f.routine.projectId, lookups) },
          ]),
        {
          label: t('proposals.field.time'),
          value: t('proposals.field.timeValue', { range: datedRange(f.startAt, f.endAt, lookups.tz, lookups.today), duration: formatDuration(locale, f.endAt - f.startAt) }),
        },
        { label: t('block.tz'), value: f.tz },
      ]
      if (f.note !== '') rows.push({ label: t('block.note'), value: f.note, long: true })
      return rows
    }
    case 'save_entry': {
      const f = data.fields
      return [
        { label: t('proposals.field.body'), value: f.body, long: true },
        { label: t('proposals.field.target'), value: entryTargetText(t, locale, f.target, view, lookups) },
      ]
    }
    case 'add_focus_session': {
      const f = data.fields
      return [
        { label: f.taskId === null ? t('proposals.field.focusName') : t('block.task'), value: focusName(t, view, lookups) },
        ...(f.projectId === undefined ? [] : [{ label: t('task.project'), value: projectText(t, f.projectId, lookups) }]),
        {
          label: t('proposals.field.time'),
          value: t('proposals.field.timeValue', { range: datedRange(f.startAt, f.endAt, lookups.tz, lookups.today), duration: formatDuration(locale, f.endAt - f.startAt) }),
        },
        { label: t('block.tz'), value: f.tz },
      ]
    }
    case 'update_task':
      return [{ label: t('block.task'), value: taskNameOf(t, view, data.fields.taskId, lookups) }, ...taskChangeRows(t, data.fields.changes, lookups, resultBefore(view))]
    case 'set_task_status':
      return [
        { label: t('block.task'), value: taskNameOf(t, view, data.fields.taskId, lookups) },
        statusRow(t, locale, view, data.fields.status, lookups),
      ]
    case 'update_time_block': {
      const rows: FieldRow[] = [view.routineTitle === undefined
        ? { label: t('block.task'), value: updatedBlockName(t, view) }
        : { label: t('block.kind.routine'), value: routineTitle(t, view.routineTitle) }]
      const time = blockTimeChange(t, view, lookups)
      if (time !== null) rows.push({ label: t('proposals.field.time'), value: time })
      rows.push(...routineChangeRows(t, view, lookups))
      if (data.fields.note !== undefined) rows.push({ label: t('block.note'), value: (data.fields.note === '' ? t('common.none') : data.fields.note) + noteWas(t, view, null), long: true })
      return rows
    }
  }
}

/**
 * 已确认的改任务、改状态、改时间块备注建议，确认时存下的被改字段原值（红线 1：AI 的改动留下原值，用户原文不静默丢失）；
 * 还没确认、已拒绝或没有原值时为 null。
 */
function resultBefore(view: ProposalView): ProposalResultBefore | null {
  if (view.proposal.status !== 'created') return null
  return view.proposal.result?.find(item => item.before !== undefined)?.before ?? null
}

/** 「（原：xxx）」：这个字段没有原值（建议还没确认，或旧数据）时为空串。 */
type BeforeValue = string | number | boolean | null

function wasText(t: Translate, before: ProposalResultBefore | null, key: string, format: (value: BeforeValue) => string): string {
  if (before === null || !(key in before)) return ''
  return t('proposals.change.was', { value: format(before[key] ?? null) })
}

/** 改状态：已确认的带原状态；原来是已完成、这次重新打开的，原状态后面带上被清掉的完成时间（审查 #31）。 */
function statusRow(t: Translate, locale: Locale, view: ProposalView, status: TaskStatus, lookups: ProposalLookups): FieldRow {
  const before = resultBefore(view)
  const completedAt = before?.completedAt
  const was = wasText(t, before, 'status', (value) => {
    const name = value === 'todo' || value === 'doing' || value === 'done' ? taskStatusName(locale, value) : t('common.none')
    return typeof completedAt === 'number' ? t('proposals.change.completedAt', { status: name, time: dateTimeLabel(completedAt, lookups.tz, lookups.today) }) : name
  })
  return { label: t('task.status'), value: taskStatusName(locale, status) + was }
}

/** 改时间块备注的原文（确认时存下的）；原来没有备注写「无」。 */
function noteWas(t: Translate, view: ProposalView, max: number | null): string {
  return wasText(t, resultBefore(view), 'note', value => (typeof value === 'string' && value !== '' ? (max === null ? value : clip(value, max)) : t('common.none')))
}

/** 改任务的每一项改动：只列要改的字段；null 表示清空（截止、预计）或移出项目。已确认的在新值后面带上原值。 */
function taskChangeRows(
  t: Translate,
  changes: TaskUpdateChanges,
  lookups: ProposalLookups,
  before: ProposalResultBefore | null = null,
): FieldRow[] {
  const none = t('common.none')
  const text = (value: string | number | boolean | null): string => (typeof value === 'string' && value !== '' ? value : none)
  const rows: FieldRow[] = []
  if (changes.title !== undefined) {
    rows.push({
      label: t('task.form.name'),
      value: (changes.title.trim() === '' ? t('common.untitled') : changes.title) + wasText(t, before, 'title', value => (typeof value === 'string' && value !== '' ? value : t('common.untitled'))),
    })
  }
  if (changes.dueDate !== undefined) {
    // 日期和时刻写在一起（「12-20 14:00」）；这次只改了时刻时，时刻单独一行
    const time = changes.dueTime === undefined || changes.dueTime === null ? '' : ` ${changes.dueTime}`
    rows.push({
      label: t('task.dueDate'),
      value: (changes.dueDate === null ? none : `${shortDate(changes.dueDate)}${time}`)
        // 清掉日期时连带清掉的时刻也存在 before 里（审查 #31），和日期写在一起
        + wasText(t, before, 'dueDate', value => (typeof value === 'string' ? `${shortDate(value)}${typeof before?.dueTime === 'string' ? ` ${before.dueTime}` : ''}` : none)),
    })
  } else if (changes.dueTime !== undefined) {
    rows.push({ label: t('proposals.change.dueTime'), value: (changes.dueTime === null ? none : changes.dueTime) + wasText(t, before, 'dueTime', text) })
  }
  if (changes.estimateMinutes !== undefined) {
    rows.push({
      label: t('task.estimate'),
      value: (changes.estimateMinutes === null ? none : t('common.minutes', { minutes: changes.estimateMinutes }))
        + wasText(t, before, 'estimateMinutes', value => (typeof value === 'number' ? t('common.minutes', { minutes: value }) : none)),
    })
  }
  if (changes.projectId !== undefined) {
    rows.push({
      label: t('task.project'),
      value: projectText(t, changes.projectId, lookups) + wasText(t, before, 'projectId', value => projectText(t, typeof value === 'string' ? value : null, lookups)),
    })
  }
  if (changes.archived !== undefined) {
    rows.push({ label: t('proposals.change.archive'), value: t(changes.archived ? 'proposals.change.archived' : 'proposals.change.unarchived') })
  }
  return rows
}

/** 改日常块的标题、项目（V0.1.9）：只列要改的，已确认的在新值后面带上原值。 */
function routineChangeRows(t: Translate, view: ProposalView, lookups: ProposalLookups): FieldRow[] {
  const { data } = view.proposal
  if (data.kind !== 'update_time_block' || data.fields.routine === undefined) return []
  const { title, projectId } = data.fields.routine
  const before = resultBefore(view)
  const rows: FieldRow[] = []
  if (title !== undefined) {
    rows.push({ label: t('block.title'), value: routineTitle(t, title) + wasText(t, before, 'title', value => routineTitle(t, typeof value === 'string' ? value : '')) })
  }
  if (projectId !== undefined) {
    rows.push({
      label: t('task.project'),
      value: projectText(t, projectId, lookups) + wasText(t, before, 'projectId', value => projectText(t, typeof value === 'string' ? value : null, lookups)),
    })
  }
  return rows
}

/**
 * 改时间块的起止：「12-16 14:00–15:30 → 15:00–16:30」。原起止是主进程从现有块读出来的（ProposalView.blockBefore），
 * 块已经不存在时只写新的；只给了起或止的，另一端用原块的。新旧同一天时后半段不再重复日期。只改备注时返回 null。
 */
function blockTimeChange(t: Translate, view: ProposalView, lookups: ProposalLookups): string | null {
  const { data } = view.proposal
  if (data.kind !== 'update_time_block') return null
  const { startAt: newStart, endAt: newEnd } = data.fields
  if (newStart === undefined && newEnd === undefined) return null
  const before = view.blockBefore ?? null
  const startAt = newStart ?? before?.startAt
  const endAt = newEnd ?? before?.endAt
  if (startAt === undefined || endAt === undefined) return null
  const { tz, today } = lookups
  if (before === null) return datedRange(startAt, endAt, tz, today)
  const sameDay = localDateOf(before.startAt, tz) === localDateOf(startAt, tz)
  return t('proposals.change.field', {
    name: datedRange(before.startAt, before.endAt, tz, today),
    value: sameDay ? timeRange(startAt, endAt, tz) : datedRange(startAt, endAt, tz, today),
  })
}

/**
 * 卡片上标题下面的一行改动说明（只有新四种建议有；其余返回 null）：
 * 补记专注写时段（独立专注归了项目时加上项目），改任务列出每项改动（「截止 → 12-20 14:00；项目 → daybook」），改状态写新状态，调整时间块写原起止到新起止、日常块改的标题和项目。
 */
export function proposalChangeLine(t: Translate, locale: Locale, view: ProposalView, lookups: ProposalLookups): string | null {
  const { data } = view.proposal
  const joined = (rows: readonly FieldRow[]): string => rows.map(row => t('proposals.change.field', { name: row.label, value: row.value })).join(t('proposals.change.separator'))
  switch (data.kind) {
    case 'add_focus_session': {
      const { startAt, endAt, projectId } = data.fields
      const time = t('common.withNote', { text: datedRange(startAt, endAt, lookups.tz, lookups.today), note: formatDuration(locale, endAt - startAt) })
      if (projectId === undefined) return time
      return [time, joined([{ label: t('task.project'), value: projectText(t, projectId, lookups) }])].join(t('proposals.change.separator'))
    }
    case 'update_task':
      return joined(taskChangeRows(t, data.fields.changes, lookups, resultBefore(view)))
    case 'set_task_status':
      return joined([statusRow(t, locale, view, data.fields.status, lookups)])
    case 'update_time_block': {
      const parts: string[] = []
      const time = blockTimeChange(t, view, lookups)
      if (time !== null) parts.push(time)
      const routine = routineChangeRows(t, view, lookups)
      if (routine.length > 0) parts.push(joined(routine))
      if (data.fields.note !== undefined) parts.push(t('proposals.change.field', { name: t('block.note'), value: (data.fields.note === '' ? t('common.none') : clip(data.fields.note, 30)) + noteWas(t, view, 30) }))
      return parts.join(t('proposals.change.separator'))
    }
    default: return null
  }
}
