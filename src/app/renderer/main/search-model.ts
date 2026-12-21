// 搜索页的状态和纯逻辑（V0.1.2 spec/search.md 4.4）：关键词、过滤、已加载的结果放在总控的 store 里，不放组件的 useState：
// 从结果跳出去再「‹ 返回」时页面组件重新挂载，本地状态会丢。

import type { ErrorInfo } from '../../../shared/errors.ts'
import { addDays } from '../../../shared/time.ts'
import type { MainController, VersionKind } from './controller.ts'
import type { EntrySourceKind, Id, LocalDate, SearchHit, SearchQuery, UiPage } from '../../../shared/types.ts'

export const SEARCH_PAGE_SIZE = 50
export const SOURCE_KINDS: readonly EntrySourceKind[] = ['user', 'ai_conversation', 'review_insight']

export interface SearchFilters {
  projectId: string
  taskId: string
  from: string
  to: string
  sourceKinds: EntrySourceKind[]
  includeInbox: boolean
  includeArchived: boolean
}

export const DEFAULT_FILTERS: SearchFilters = { projectId: '', taskId: '', from: '', to: '', sourceKinds: [], includeInbox: true, includeArchived: false }

export interface SearchPageState {
  text: string
  filters: SearchFilters
  /** 这份结果是哪次查询（关键词 + 过滤）的；和现在的一致且 done 时重新挂载不再查。 */
  key: string | null
  status: 'idle' | 'loading' | 'done' | 'error'
  hits: SearchHit[]
  hasMore: boolean
  /** 第一页就有下一页：整次查询按时间平铺，不分组；「加载更多」不改它。 */
  flat: boolean
  loadingMore: boolean
  error: ErrorInfo | null
  /** 这份结果是在数据版本（searchDataVersion）几的时候查的；现在的版本更高说明记录、任务、项目有过变化，要静默重查。 */
  version: number
  /** 已经按哪个 UiPage.query 初始化过（换了才重置，返回时页面重新挂载不重置）。 */
  applied: string | null
}

export function initialSearch(): SearchPageState {
  return { text: '', filters: DEFAULT_FILTERS, key: null, status: 'idle', hits: [], hasMore: false, flat: false, loadingMore: false, error: null, version: 0, applied: null }
}

export function isDefaultFilters(filters: SearchFilters): boolean {
  return filters.projectId === '' && filters.taskId === '' && filters.from === '' && filters.to === ''
    && filters.sourceKinds.length === 0 && filters.includeInbox && !filters.includeArchived
}

/** 只选了一部分来源：主进程只搜记录，任务和项目不参与。 */
export function restrictsToEntries(kinds: readonly EntrySourceKind[]): boolean {
  return kinds.length > 0 && !SOURCE_KINDS.every(kind => kinds.includes(kind))
}

/** 搜索结果依赖的数据：记录、任务、项目任一变了（含删除）结果都可能不对。 */
export function searchDataVersion(versions: Readonly<Record<VersionKind, number>>): number {
  return versions.entries + versions.tasks + versions.projects
}

export function searchKey(text: string, filters: SearchFilters): string {
  return JSON.stringify([text.trim(), filters])
}

export function buildQuery(text: string, filters: SearchFilters, offset: number): SearchQuery {
  const query: SearchQuery = {
    text: text.trim(),
    includeInbox: filters.includeInbox,
    includeArchived: filters.includeArchived,
    limit: SEARCH_PAGE_SIZE,
    offset,
  }
  if (filters.projectId !== '') query.projectId = filters.projectId
  if (filters.taskId !== '') query.taskId = filters.taskId
  if (filters.from !== '') query.from = filters.from
  if (filters.to !== '') query.to = filters.to
  if (filters.sourceKinds.length > 0) query.sourceKinds = filters.sourceKinds
  return query
}

/** 结果点开去哪里：记录到它的任务、项目或收件箱（并带上要高亮的那一条）；任务和项目到自己的页面。 */
export function pageForHit(hit: SearchHit): { page: UiPage; highlight: Id | null } {
  if (hit.kind === 'task') return { page: { name: 'task', id: hit.id }, highlight: null }
  if (hit.kind === 'project') return { page: { name: 'project', id: hit.id }, highlight: null }
  const highlight = hit.id
  if (hit.taskId !== null) return { page: { name: 'task', id: hit.taskId }, highlight }
  if (hit.projectId !== null) return { page: { name: 'project', id: hit.projectId }, highlight }
  return { page: { name: 'inbox' }, highlight }
}

/** 日期快捷项：不限 / 今天 / 最近 7 天（今天往前数 6 天）/ 最近 30 天。 */
export function quickRanges(today: LocalDate): Array<{ key: string; from: LocalDate | null; to: LocalDate | null; days: number }> {
  return [
    { key: 'any', from: null, to: null, days: 0 },
    { key: 'today', from: today, to: today, days: 1 },
    { key: '7', from: addDays(today, -6), to: today, days: 7 },
    { key: '30', from: addDays(today, -29), to: today, days: 30 },
  ]
}

/**
 * 打开一条搜索结果（spec/search.md 4.3）。任务和有任务的记录是叠在当前页上的 Sheet，不压返回栈；
 * 项目页、收件箱：搜索页来的压返回栈（页头出现「‹ 返回」，from = 'page'），快速查找来的是导航（from = 'finder'）。
 * 记录要高亮的那一条在目的地落定之后再设（navigate、jump 会清它）。
 */
export function openSearchHit(controller: MainController, hit: SearchHit, from: 'page' | 'finder', backLabel: string): void {
  const { page, highlight } = pageForHit(hit)
  landOn(controller, page, highlight, from === 'page' ? backLabel : null)
}

/**
 * 落到一个页面并（对记录）高亮那一条：搜索结果和引用的「打开原文」共用。
 * 任务是叠在当前页上的 Sheet，先高亮再开；别的页面 backLabel 不是 null 时压返回栈（页头出现「‹ 返回」），是 null 时换页。
 * 高亮要在目的地落定之后设（navigate、jump 会清它）；记录在项目页时间线上时顺手把时间线栏展开。
 */
export function landOn(controller: MainController, page: UiPage, highlight: Id | null, backLabel: string | null): void {
  if (page.name === 'task') {
    if (highlight !== null) controller.highlightEntryRow(highlight)
    controller.navigate(page)
    return
  }
  if (backLabel === null) controller.navigate(page)
  else controller.jump(page, backLabel)
  if (highlight !== null) controller.highlightEntryRow(highlight, page.name === 'project')
}
