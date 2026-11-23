// 复盘在界面上的判断与显示（需求 V-01、V-03、V-04、5.8，design-spec 10.6、10.7）。纯函数，复盘页、复盘列表、
// 新建复盘的面板和测试共用：
// - 范围：项目 / 日期范围 / 项目 + 日期范围，日期预设今天、昨天、本周、上周、自定义（日 / 周回顾只是日期预设）；
// - 条目：有用户编辑就显示编辑后的文字并标「已编辑」，模型原文留着可以查看（原文存在 edits 里）；
// - 来源芯片：快照不带记录正文（D19），芯片写类型和时间（记录、会话、时间块）或标题（任务、项目），
//   状态按快照的更新时间比对：正常 / 已修改 / 已删除（AT-19）；模型引用了不在这次材料里的 ID 时标「来源无效」。

import { STAT_METRICS } from '../../../../shared/prompts/review.ts'
import { addDays, compareLocalDate, diffDays, isLocalDate, startOfWeek } from '../../../../shared/time.ts'
import type {
  Id, LocalDate, MaterialRef, MaterialType, ReviewDetail, ReviewEdit, ReviewSection, ReviewSummary, ReviewVersion, Scope, SourceStatus,
  WeekStart,
} from '../../../../shared/types.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { Translate } from '../../i18n.ts'
import { materialTypeOf } from '../ai/sources.ts'

// ───────────────────────────── 范围 ─────────────────────────────

export type DatePreset = 'today' | 'yesterday' | 'thisWeek' | 'lastWeek' | 'custom'
export const DATE_PRESETS: readonly DatePreset[] = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'custom']

/**
 * 日期预设的范围。本周、上周按设置的周起始；本周只到今天：之后几天的计划块还没发生，算进来会让「计划了没做」的统计失真。
 */
export function presetRange(preset: Exclude<DatePreset, 'custom'>, today: LocalDate, weekStart: WeekStart): { from: LocalDate; to: LocalDate } {
  switch (preset) {
    case 'today': return { from: today, to: today }
    case 'yesterday': {
      const day = addDays(today, -1)
      return { from: day, to: day }
    }
    case 'thisWeek': return { from: startOfWeek(today, weekStart), to: today }
    case 'lastWeek': {
      const start = addDays(startOfWeek(today, weekStart), -7)
      return { from: start, to: addDays(start, 6) }
    }
  }
}

export type ScopeKind = 'project' | 'range' | 'project-range'

/** 新建复盘面板里的范围表单。 */
export interface ScopeForm {
  kind: ScopeKind
  /** 项目、项目 + 日期范围用。 */
  projectId: Id | null
  preset: DatePreset
  /** 自定义的起止（其他预设时不用）。 */
  from: string
  to: string
  /** 日期范围里取消勾选的项目（默认勾选全部未归档项目，10.1）。 */
  uncheckedProjects: readonly Id[]
  /**
   * 按一个已有的日期范围预填时（失败后在复盘列表上「重试」）勾选的项目：只勾这些（其中仍未归档的）。null 时按默认，
   * 全部未归档项目减去取消勾选的。预填时项目列表还在读，算不出取消勾选了哪些，先记下勾选的；用户改勾选时换成默认的形式。
   */
  checkedProjects: readonly Id[] | null
  includeInbox: boolean
  /** 含不属于任何项目的任务（它们的时间块、会话、记录），默认不勾（红线 4：未显式选择的不发送）。 */
  includeNoProject: boolean
}

export function initialScopeForm(scope: Scope | null, today: LocalDate): ScopeForm {
  const base: ScopeForm = {
    kind: 'project', projectId: null, preset: 'thisWeek', from: today, to: today, uncheckedProjects: [], checkedProjects: null, includeInbox: false,
    includeNoProject: false,
  }
  if (scope === null) return base
  switch (scope.kind) {
    case 'project': return { ...base, projectId: scope.projectId }
    case 'project-range': return { ...base, kind: 'project-range', projectId: scope.projectId, preset: 'custom', from: scope.from, to: scope.to }
    case 'range': return {
      ...base, kind: 'range', preset: 'custom', from: scope.from, to: scope.to, checkedProjects: [...scope.projectIds], includeInbox: scope.includeInbox,
      includeNoProject: scope.includeNoProject === true,
    }
    case 'task': return base
  }
}

/** 日期范围里这个项目勾没勾。 */
export function projectChecked(form: ScopeForm, id: Id): boolean {
  return form.checkedProjects === null ? !form.uncheckedProjects.includes(id) : form.checkedProjects.includes(id)
}

/** 改一个项目的勾选。projects 是现在的未归档项目：预填的「只勾这些」按它换成默认的「取消勾选的」形式。 */
export function withProjectChecked(form: ScopeForm, projects: readonly Id[], id: Id, checked: boolean): ScopeForm {
  const unchecked = projects.filter(other => (other === id ? !checked : !projectChecked(form, other)))
  return { ...form, uncheckedProjects: unchecked, checkedProjects: null }
}

export type ScopeProblem = 'no-project' | 'invalid-range' | 'no-source'

/** 表单里的日期范围；自定义的起止不完整或起晚于止时为 null。 */
export function formRange(form: ScopeForm, today: LocalDate, weekStart: WeekStart): { from: LocalDate; to: LocalDate } | null {
  if (form.preset !== 'custom') return presetRange(form.preset, today, weekStart)
  if (!isLocalDate(form.from) || !isLocalDate(form.to) || compareLocalDate(form.from, form.to) > 0) return null
  return { from: form.from, to: form.to }
}

/**
 * 表单换成范围。日期范围里勾选的项目 = 全部未归档项目减去取消勾选的（预填的「只勾这些」时是其中仍未归档的）；
 * 一个项目都没勾、也没含收件箱和无项目任务时没有任何材料来源。projects 是可选的未归档项目（按列表顺序）。
 */
export function scopeFromForm(
  form: ScopeForm,
  projects: readonly Id[],
  today: LocalDate,
  weekStart: WeekStart,
): { scope: Scope; problem: null } | { scope: null; problem: ScopeProblem } {
  if (form.kind === 'project') {
    return form.projectId === null ? { scope: null, problem: 'no-project' } : { scope: { kind: 'project', projectId: form.projectId }, problem: null }
  }
  const range = formRange(form, today, weekStart)
  if (form.kind === 'project-range') {
    if (form.projectId === null) return { scope: null, problem: 'no-project' }
    if (range === null) return { scope: null, problem: 'invalid-range' }
    return { scope: { kind: 'project-range', projectId: form.projectId, from: range.from, to: range.to }, problem: null }
  }
  if (range === null) return { scope: null, problem: 'invalid-range' }
  const projectIds = projects.filter(id => projectChecked(form, id))
  if (projectIds.length === 0 && !form.includeInbox && !form.includeNoProject) return { scope: null, problem: 'no-source' }
  return {
    scope: {
      kind: 'range', from: range.from, to: range.to, projectIds, includeInbox: form.includeInbox,
      // 勾了才带这个字段：没勾时范围和范围键都和加这个选项之前一样
      ...(form.includeNoProject ? { includeNoProject: true } : {}),
    },
    problem: null,
  }
}

/**
 * 超出预算时「缩小范围」（X-01、AT-15）：只看项目时改为这个项目的最近 7 天；日期范围超过一天时缩小为后一半（含最后一天）；
 * 只剩一天时不能再缩小（返回 null）。
 */
export function narrowerScope(scope: Scope, today: LocalDate): Scope | null {
  switch (scope.kind) {
    case 'project': return { kind: 'project-range', projectId: scope.projectId, from: addDays(today, -6), to: today }
    case 'task': return null
    case 'range':
    case 'project-range': {
      const days = diffDays(scope.from, scope.to)
      if (days < 1) return null
      return { ...scope, from: addDays(scope.to, -Math.floor(days / 2)) }
    }
  }
}

/** 同一天的复盘（今天、昨天这类日回顾）：芯片上只写时刻。 */
export function singleDay(scope: Scope): boolean {
  return (scope.kind === 'range' || scope.kind === 'project-range') && scope.from === scope.to
}

// ───────────────────────────── 条目 ─────────────────────────────

export type ItemKind = 'observed' | 'interpretation' | 'hypothesis' | 'unknown'

export interface ReviewItemView {
  section: ReviewSection
  index: number
  /** edits、check.items 的键：`<section>.<index>`。 */
  key: string
  /** 显示的文字：用户编辑过就是编辑后的。 */
  text: string
  /** 模型原文（编辑过时取 edits 里存的原文）。 */
  original: string
  edit: ReviewEdit | null
  sources: readonly Id[]
  kind: ItemKind | null
  invalidSources: readonly Id[]
  /** 事实回顾里没有任何有效来源（10.6）。 */
  missingSources: boolean
}

export const SECTIONS: readonly ReviewSection[] = ['goal', 'facts', 'practices', 'explanations', 'questions', 'nextSteps']

function itemView(
  version: ReviewVersion,
  section: ReviewSection,
  index: number,
  text: string,
  sources: readonly Id[],
  kind: ItemKind | null,
): ReviewItemView {
  const key = `${section}.${index}`
  const edit = version.edits[key] ?? null
  const check = version.check.items[key]
  return {
    section,
    index,
    key,
    text: edit === null ? text : edit.text,
    original: edit === null ? text : edit.original,
    edit,
    sources,
    kind,
    invalidSources: check?.invalidSources ?? [],
    missingSources: check?.missingSources ?? false,
  }
}

/** 一个部分的条目。目标与范围只有一条（序号 0）。 */
export function sectionItems(version: ReviewVersion, section: ReviewSection): ReviewItemView[] {
  const { output } = version
  switch (section) {
    case 'goal': return [itemView(version, 'goal', 0, output.goal.text, [], null)]
    case 'facts': return output.facts.map((item, i) => itemView(version, section, i, item.text, item.sources, null))
    case 'practices': return output.practices.map((item, i) => itemView(version, section, i, item.text, item.sources, item.kind))
    case 'explanations': return output.explanations.map((item, i) => itemView(version, section, i, item.text, item.sources, item.kind))
    case 'questions': return output.questions.map((item, i) => itemView(version, section, i, item.text, [], null))
    case 'nextSteps': return output.nextSteps.map((item, i) => itemView(version, section, i, item.text, [], null))
  }
}

export interface ReviewProblems {
  /** 带无效来源的条目数。 */
  invalid: number
  /** 事实回顾里缺少来源的条目数。 */
  missing: number
  statsMismatches: number
}

export function reviewProblems(version: ReviewVersion): ReviewProblems {
  let invalid = 0
  let missing = 0
  for (const check of Object.values(version.check.items)) {
    if (check.invalidSources.length > 0) invalid += 1
    if (check.missingSources) missing += 1
  }
  return { invalid, missing, statsMismatches: version.check.statsMismatches.length }
}

// ───────────────────────────── 来源芯片 ─────────────────────────────

/** 芯片的状态：快照比对的三种，加上模型引用了这次材料以外的 ID（来源无效，X-05）。 */
export type ChipState = SourceStatus | 'invalid'

export interface SourceChip {
  id: Id
  state: ChipState
  /** 快照里的引用；来源无效、快照里没有时为 null。 */
  ref: MaterialRef | null
  /** 可以点开的材料类型（来源无效、已删除的不能点）。 */
  openType: MaterialType | null
}

export function itemChips(item: ReviewItemView, sources: ReviewDetail['sources']): SourceChip[] {
  const invalid = new Set(item.invalidSources)
  return item.sources.map((id) => {
    if (invalid.has(id)) return { id, state: 'invalid', ref: null, openType: null }
    // id 是模型写的，可能是 __proto__、constructor：只认对象自己的键，不然取到原型上的东西，芯片的状态和引用都是错的。
    const source = Object.hasOwn(sources, id) ? sources[id] : undefined
    // 校验通过的引用都在快照里；万一不在（不该发生），按 ID 前缀认类型，点开时由打开的那一步说明读不到。
    if (source === undefined) return { id, state: 'ok', ref: null, openType: materialTypeOf(id) }
    return { id, state: source.status, ref: source.ref, openType: source.status === 'deleted' ? null : source.ref.type }
  })
}

const CHIP_TYPE_KEYS: Record<MaterialType, UiKey> = {
  project: 'review.chipType.project',
  task: 'review.chipType.task',
  block: 'review.chipType.block',
  session: 'review.chipType.session',
  entry: 'review.chipType.entry',
}

const REF_TIME = /^(\d{4})-(\d{2}-\d{2})[ T](\d{2}:\d{2})/

/**
 * 芯片上的时间：只看一天的复盘只写时刻（「记录 10:42」）；跨天的写月日和时刻（「时间块 11-12 14:00」），不是今年的带年份。
 * 快照里的时间不是 YYYY-MM-DD HH:mm 的形式时原样显示。
 */
export function chipTime(time: string, oneDay: boolean, today: LocalDate): string {
  const m = REF_TIME.exec(time)
  if (m === null) return time
  const [, year = '', monthDay = '', clock = ''] = m
  if (oneDay) return clock
  return year === today.slice(0, 4) ? `${monthDay} ${clock}` : `${year}-${monthDay} ${clock}`
}

/** 芯片上的文字：类型 + 时间或标题；快照里没有引用时写类型和 ID 末尾几位。 */
export function chipText(t: Translate, chip: SourceChip, oneDay: boolean, today: LocalDate): string {
  if (chip.state === 'invalid') return t('review.chip.invalid', { id: `…${chip.id.slice(-6)}` })
  const type = chip.ref?.type ?? chip.openType
  const typeName = type === null ? t('review.chipType.unknown') : t(CHIP_TYPE_KEYS[type])
  const ref = chip.ref
  if (ref === null) return `${typeName} …${chip.id.slice(-6)}`
  const detail = ref.title ?? (ref.time === undefined ? '' : chipTime(ref.time, oneDay, today))
  return detail === '' ? typeName : `${typeName} ${detail}`
}

// ───────────────────────────── 程序统计 ─────────────────────────────

type StatMetric = typeof STAT_METRICS[number]

const METRIC_KEYS: Record<StatMetric, UiKey> = {
  'tasks.total': 'review.metric.tasks.total',
  'tasks.todo': 'review.metric.tasks.todo',
  'tasks.doing': 'review.metric.tasks.doing',
  'tasks.done': 'review.metric.tasks.done',
  'blocks.count': 'review.metric.blocks.count',
  'blocks.plannedMinutes': 'review.metric.blocks.plannedMinutes',
  'sessions.count': 'review.metric.sessions.count',
  'sessions.actualMinutes': 'review.metric.sessions.actualMinutes',
  'entries.total': 'review.metric.entries.total',
  'entries.user': 'review.metric.entries.user',
  'entries.aiConversation': 'review.metric.entries.aiConversation',
  'entries.reviewInsight': 'review.metric.entries.reviewInsight',
}

function isStatMetric(metric: string): metric is StatMetric {
  return (STAT_METRICS as readonly string[]).includes(metric)
}

/** 统计指标的名字；模型写了不认识的指标时原样显示。 */
export function metricName(t: Translate, metric: string): string {
  return isStatMetric(metric) ? t(METRIC_KEYS[metric]) : metric
}

// ───────────────────────────── 列表 ─────────────────────────────

export interface ReviewGroup {
  /** null：日期范围复盘（跨项目或含收件箱，不属于某一个项目）。 */
  projectId: Id | null
  reviews: ReviewSummary[]
}

/**
 * 复盘列表按项目和时间列出（V-04）：同一项目的放在一组、组内按生成时间从新到旧；各组按组里最新的一份排序，
 * 最近复盘过的项目在前。
 */
export function groupReviews(reviews: readonly ReviewSummary[]): ReviewGroup[] {
  const groups = new Map<Id | null, ReviewSummary[]>()
  for (const review of [...reviews].sort((a, b) => b.generatedAt - a.generatedAt)) {
    const list = groups.get(review.projectId)
    if (list === undefined) groups.set(review.projectId, [review])
    else list.push(review)
  }
  return [...groups.entries()].map(([projectId, list]) => ({ projectId, reviews: list }))
}

/** 一条下一步变成的行动建议：「作为任务」「保留为认识」（V-05）。 */
export type NextStepAs = 'task' | 'insight'

/** 语言无关的条目种类名（导出、测试用）：observed / interpretation / hypothesis / unknown 对应界面文案。 */
export const KIND_KEYS: Record<ItemKind, UiKey> = {
  observed: 'review.kind.observed',
  interpretation: 'review.kind.interpretation',
  hypothesis: 'review.kind.hypothesis',
  unknown: 'review.kind.unknown',
}

export const SECTION_KEYS: Record<ReviewSection, UiKey> = {
  goal: 'review.section.goal',
  facts: 'review.section.facts',
  practices: 'review.section.practices',
  explanations: 'review.section.explanations',
  questions: 'review.section.questions',
  nextSteps: 'review.section.nextSteps',
}
