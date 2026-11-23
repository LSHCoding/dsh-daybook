// 范围与材料预览的界面状态（需求 X-01，design-spec 10.1、10.2）：这次在面板里排除的条目、整类排除、是否最新优先截取。
// 哪些材料真正被排除以主进程重新预览的结果（PreviewItem.excluded）为准：排除任务连带它的时间块、会话、记录，
// 同一范围记住的排除项自动带上，这两种都在主进程里算，界面不自己推（PreviewItem 里也没有所属任务）。
// 这里只放纯函数，面板组件和测试共用。

import type { EntrySourceKind, Id, MaterialPreview, MaterialType, NoProjectActivity, PreviewItem } from '../../../../shared/types.ts'

export interface PreviewSelection {
  /** 这次在面板里逐条排除的材料 ID（发送时会记进同一范围的记忆）。 */
  exclusions: readonly Id[]
  excludeTypes: readonly MaterialType[]
  /** 超限时选择了「最新优先截取」。 */
  truncate: boolean
}

export const EMPTY_SELECTION: PreviewSelection = { exclusions: [], excludeTypes: [], truncate: false }

/** 预览请求里的勾选（面板记下显示的预览是按哪组勾选读出来的）。 */
export function selectionOf(request: PreviewSelection): PreviewSelection {
  return { exclusions: request.exclusions, excludeTypes: request.excludeTypes, truncate: request.truncate }
}

export function withExclusion(selection: PreviewSelection, id: Id, exclude: boolean): PreviewSelection {
  const has = selection.exclusions.includes(id)
  if (has === exclude) return selection
  return { ...selection, exclusions: exclude ? [...selection.exclusions, id] : selection.exclusions.filter(value => value !== id) }
}

export function withTypeExcluded(selection: PreviewSelection, type: MaterialType, exclude: boolean): PreviewSelection {
  const has = selection.excludeTypes.includes(type)
  if (has === exclude) return selection
  const excludeTypes = exclude ? [...selection.excludeTypes, type] : selection.excludeTypes.filter(value => value !== type)
  return { ...selection, excludeTypes }
}

/**
 * 一条材料在面板里的状态：
 * - included：会发送；
 * - excluded：用户在这个面板里排除的，可以勾回；
 * - excluded-type：整类排除了，由这一类的勾选框控制；
 * - excluded-other：主进程报告已排除，但不是这个面板里排除的——随所属任务一起排除，或是这个范围记住的排除项。
 *   单独勾这一条没有用（主进程照样排除），所以不能勾，界面说明怎样恢复。
 * 用户刚改过、主进程还没返回（或这次没读到）时先按用户的选择显示，免得勾选框在两次预览之间来回跳：basis 是显示的预览
 * 读取时的勾选，一条在那时是用户自己排除的（逐条或整类）、现在勾回了，就按会发送显示，不当成随任务排除、锁住不让勾。
 */
export type ItemState = 'included' | 'excluded' | 'excluded-type' | 'excluded-other'

export function itemState(
  item: PreviewItem,
  type: MaterialType,
  selection: PreviewSelection,
  basis: PreviewSelection = selection,
): ItemState {
  if (selection.excludeTypes.includes(type)) return 'excluded-type'
  if (selection.exclusions.includes(item.ref.id)) return 'excluded'
  if (!item.excluded) return 'included'
  return basis.exclusions.includes(item.ref.id) || basis.excludeTypes.includes(type) ? 'included' : 'excluded-other'
}

/**
 * 预算状态（design-spec 10.2、AT-15）：
 * - ok：不超预算；
 * - over：超出预算，没有选截取，不能直接发送；
 * - truncated：选了最新优先截取，截取后不超预算，可以发送（未覆盖的条目要列出来）；
 * - base-over：项目意图、任务列表和统计本身就超出预算，截取也不够，只能缩小范围。
 * selection 必须是这份预览读取时的勾选（面板的 basis）：拿新勾选配旧预览，会在下一次预览回来之前
 * 报出不存在的状态（刚选了截取就说「本身就超出预算」，刚取消截取就说截取后的估算超出预算）。
 */
export type BudgetState = 'ok' | 'over' | 'truncated' | 'base-over'

export function budgetState(preview: MaterialPreview, selection: PreviewSelection): BudgetState {
  if (!preview.overBudget) return 'ok'
  if (!selection.truncate) return 'over'
  return preview.budget.estimated <= preview.budget.limit ? 'truncated' : 'base-over'
}

export function budgetAllowsSending(state: BudgetState): boolean {
  return state === 'ok' || state === 'truncated'
}

/** 过程记录按来源类型的条数（「手写 2 · 用户确认的 AI 内容 1」），只数会发送的。 */
export function entrySourceCounts(
  items: readonly PreviewItem[],
  selection: PreviewSelection,
  basis: PreviewSelection = selection,
): Array<{ kind: EntrySourceKind; count: number }> {
  const order: EntrySourceKind[] = ['user', 'ai_conversation', 'review_insight']
  const counts = new Map<EntrySourceKind, number>()
  for (const item of items) {
    if (itemState(item, 'entry', selection, basis) !== 'included') continue
    const kind = item.sourceKind ?? 'user'
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return order.filter(kind => (counts.get(kind) ?? 0) > 0).map(kind => ({ kind, count: counts.get(kind) ?? 0 }))
}

/** 新项目的预览只有项目意图（需求 X-01 边界：仍可发起，预览说明「只有项目意图」）。 */
export function onlyProjectIntent(preview: MaterialPreview): boolean {
  let intent = false
  for (const group of preview.groups) {
    if (group.items.length === 0) continue
    if (group.type !== 'project') return false
    intent = true
  }
  return intent
}

/** 这段时间无项目任务上有活动、又没算进范围时的数量（提示去勾「含无项目任务」）；没有要提示的时为 null。 */
export function missedNoProjectActivity(preview: MaterialPreview): NoProjectActivity | null {
  const activity = preview.noProjectActivity
  if (activity === undefined) return null
  return activity.blocks + activity.sessions + activity.entries > 0 ? activity : null
}

/** 超限时「排除一类材料」提供的类型：可以截取的那几类（项目意图和任务列表本来就总是保留）。 */
export const HEAVY_TYPES: readonly MaterialType[] = ['entry', 'session', 'block']
