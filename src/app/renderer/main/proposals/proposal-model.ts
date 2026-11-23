// 行动建议在界面上的判断与显示（需求 P-03、X-05，design-spec 10.6、10.9）。纯函数，待确认页、对话记录页、确认清单共用。
// 「来源无效」「无范围来源」「目标已变化」「需要决定」等标记由主进程在每次列出时现算（D21）；界面只决定：
// 用户这一次的选择（去掉无效来源、补选的归属、仍然创建）够不够确认，确认时带上哪些选择，确认清单里先建什么。
// 确认时主进程按当前数据重新校验（P-04、AT-23），界面判断只用来挡住明知会失败的请求、说明还差什么。
// 这些选择是对着当时看到的草案和重叠做的：编辑保存后整条作废（页面清掉），「仍然创建」只对勾选时列出的重叠块有效。

import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { CalendarBlock, ConfirmItem, ConfirmOutcome, EntryTarget, Id, LocalDate, ProposalFlag, ProposalView } from '../../../../shared/types.ts'
import { formatDuration, tCommon } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { datedRange, shortDate } from '../../format.ts'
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
}

export const STATUS_KEYS: Record<ProposalView['proposal']['status'], UiKey> = {
  pending: 'proposals.status.pending',
  created: 'proposals.status.created',
  rejected: 'proposals.status.rejected',
}

export const FLAG_KEYS: Record<ProposalFlag, UiKey> = {
  'invalid-sources': 'proposals.flag.invalid-sources',
  'no-scope': 'proposals.flag.no-scope',
  'target-changed': 'proposals.flag.target-changed',
  'needs-decision': 'proposals.flag.needs-decision',
  'in-past': 'proposals.flag.in-past',
  'crosses-midnight': 'proposals.flag.crosses-midnight',
  'invalid': 'proposals.flag.invalid',
}

export const FLAG_HINT_KEYS: Record<ProposalFlag, UiKey> = {
  'invalid-sources': 'proposals.flagHint.invalid-sources',
  'no-scope': 'proposals.flagHint.no-scope',
  'target-changed': 'proposals.flagHint.target-changed',
  'needs-decision': 'proposals.flagHint.needs-decision',
  'in-past': 'proposals.flagHint.in-past',
  'crosses-midnight': 'proposals.flagHint.crosses-midnight',
  'invalid': 'proposals.flagHint.invalid',
}

/** 要编辑才能确认的标记（目标已变化、时间已过去、跨午夜、内容不完整）。 */
const EDIT_FLAGS: readonly ProposalFlag[] = ['target-changed', 'in-past', 'crosses-midnight', 'invalid']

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
  for (const flag of EDIT_FLAGS) if (view.flags.includes(flag)) blockers.push(flag)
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

/** 一条建议的标题（列表、清单、提示里用）。 */
export function proposalTitle(t: Translate, view: ProposalView, lookups: ProposalLookups): string {
  const { data } = view.proposal
  switch (data.kind) {
    case 'create_task': return data.fields.title.trim() === '' ? t('common.untitled') : data.fields.title
    case 'create_time_block': return `${datedRange(data.fields.startAt, data.fields.endAt, lookups.tz, lookups.today)} · ${blockTaskText(t, view, lookups)}`
    case 'save_entry': return clip(data.fields.body, 40)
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
        { label: t('task.project'), value: f.projectId === null ? t('common.noProject') : (lookups.projects.get(f.projectId) ?? t('proposals.unknownProject')) },
        { label: t('task.dueDate'), value: f.dueDate === null ? t('task.noDue') : shortDate(f.dueDate) },
        { label: t('task.estimate'), value: f.estimateMinutes === null ? t('task.noEstimate') : t('common.minutes', { minutes: f.estimateMinutes }) },
      ]
    }
    case 'create_time_block': {
      const f = data.fields
      const rows: FieldRow[] = [
        { label: t('block.task'), value: blockTaskText(t, view, lookups) },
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
  }
}
