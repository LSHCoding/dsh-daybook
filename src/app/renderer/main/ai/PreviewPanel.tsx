// 范围与材料预览面板（需求 X-01、5.7，design-spec 10.1、10.2）：「和教练聊」、复盘、规划共用。
// 按类型分组列出将发送的材料和数量，每类可以展开逐条查看、逐条排除，也可以整类排除；排除任务时连带它的时间块、
// 会话和记录（面板写明这一点）；同一范围记住的排除项可以一键恢复；预算写明是估算。超出预算时不能直接发送，
// 给出三种处理：缩小范围、排除一类材料、最新优先截取（截取后列出未覆盖的条目）。
// 哪些材料被排除以主进程的预览结果为准（preview-model.ts 的说明）；数据由调用方读取，这里只负责显示和交互。

import { useEffect, useId, useState, type ReactElement, type ReactNode } from 'react'
import type { AppMethod, AppParams, AppResult } from '../../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatDuration, materialTypeName, sourceKindName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { MaterialPreview, MaterialRef, MaterialType, PreviewItem, ProgramStats } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import type { VersionKind } from '../controller.ts'
import { useQuery, type Query } from '../hooks.ts'
import {
  budgetAllowsSending, budgetState, entrySourceCounts, HEAVY_TYPES, itemState, onlyProjectIntent, withExclusion, withTypeExcluded,
  type BudgetState, type ItemState, type PreviewSelection,
} from './preview-model.ts'

/** 预览依赖的数据：任一种变化都重新收集（需求 X-01 边界「预览期间修改了数据」）。 */
export const PREVIEW_KINDS: readonly VersionKind[] = ['projects', 'tasks', 'blocks', 'sessions', 'entries']

const TYPE_DESC: Record<MaterialType, UiKey> = {
  project: 'preview.desc.project',
  task: 'preview.desc.task',
  block: 'preview.desc.block',
  session: 'preview.desc.session',
  entry: 'preview.desc.entry',
}

const EXCLUDE_TYPE_KEYS: Record<MaterialType, UiKey> = {
  project: 'preview.excludeType.project',
  task: 'preview.excludeType.task',
  block: 'preview.excludeType.block',
  session: 'preview.excludeType.session',
  entry: 'preview.excludeType.entry',
}

export interface RetainedQuery<M extends AppMethod> extends Query<AppResult<M>> {
  /**
   * data 是按哪组参数读出来的。保留上一次结果期间（新参数还在读，或者读失败了）是上一组参数：这时显示的不是这次要发出的，
   * 调用方据此判断状态，也不能发送（loading 或 error 不为空）。
   */
  dataParams: AppParams<M> | null
}

/**
 * 读预览：每次勾选都会换参数，useQuery 换参数时先清空结果，面板会整个闪一下。这里在同一个范围里保留上一次的结果和它的参数，
 * 新结果到了再换；换了范围（例如从项目改为只看一个任务）就不保留，免得显示另一个范围的材料。
 */
export function useRetainedQuery<M extends AppMethod>(
  method: M,
  params: AppParams<M> | null,
  kinds: readonly VersionKind[],
  retainKey: string,
): RetainedQuery<M> {
  const query = useQuery(method, params, kinds)
  const [last, setLast] = useState<{ key: string; data: AppResult<M>; params: AppParams<M> } | null>(null)
  useEffect(() => {
    // useQuery 只在结果属于当前参数时给出 data，所以和它同一次渲染的 params 就是这份结果的参数。
    if (query.data !== null && params !== null) setLast({ key: retainKey, data: query.data, params })
    // params 每次渲染都是新对象，只在结果换了时记一次。
  }, [query.data, retainKey])
  if (query.data !== null) return { ...query, dataParams: params }
  const retained = last !== null && last.key === retainKey ? last : null
  return { ...query, data: retained?.data ?? null, dataParams: retained?.params ?? null }
}

export interface MaterialPreviewPanelProps {
  preview: MaterialPreview | null
  /**
   * 显示的这份预览读取时的勾选（useRetainedQuery 的 dataParams）。预算状态按它判断，免得新勾选配旧预览报出不存在的状态；
   * 勾回了、新预览还没到（或没读到）的条目也按它显示成会发送。
   */
  basis: PreviewSelection | null
  loading: boolean
  error: ErrorInfo | null
  /** 读预览失败时「重新读取」。 */
  onReload?: (() => void) | undefined
  selection: PreviewSelection
  onSelectionChange: (next: PreviewSelection) => void
  /** 「恢复记住的排除项」；不支持按范围记住排除项的预览（规划）不传。 */
  onRestoreRemembered?: (() => void) | undefined
  /** 超限时「缩小范围」的控件，由调用方决定怎样缩小（复盘改日期范围，从项目开的对话改为只看一个任务）；不传时说明不能再缩小。 */
  narrow?: ReactNode
  /** 是否可以整类排除（plans.preview 的请求里没有 excludeTypes）。 */
  typeExclusion?: boolean
  /** 范围里没有任何过程记录时的说明：对话、复盘各有说法（AT-17）。 */
  noEntriesNote: string
}

export function MaterialPreviewPanel(props: MaterialPreviewPanelProps): ReactElement {
  const { preview, loading, error, onReload } = props
  const t = useT()
  const locale = useLocale()
  const headingId = useId()
  // 预览总和它读取时的勾选一起用；调用方没给（不该发生）时按当前勾选。
  const basis = props.basis ?? props.selection
  return (
    <section className="db-preview" aria-labelledby={headingId} aria-busy={loading}>
      <div className="db-preview-head">
        <h3 className="db-subtitle" id={headingId}>{t('preview.title')}</h3>
        {preview === null
          ? null
          : (
            // 选了截取、截取后不超预算时不再标成超出（预算状态见 preview-model.ts 的 budgetState）。
            <span className="db-preview-budget" data-over={budgetAllowsSending(budgetState(preview, basis)) ? undefined : 'true'}>
              {t('preview.budget', { estimated: tokenText(preview.budget.estimated), limit: tokenText(preview.budget.limit) })}
            </span>
          )}
      </div>
      {error === null
        ? null
        : (
          <p className="db-form-error" role="alert">
            {t('common.loadFailed', { reason: describeError(locale, error) })}
            {onReload === undefined
              ? null
              : (
                <>
                  {' '}
                  <button type="button" className="db-link" onClick={onReload}>{t('preview.reload')}</button>
                </>
              )}
          </p>
        )}
      {preview === null
        ? (error === null ? <p className="db-muted">{t('preview.loading')}</p> : null)
        : <PreviewBody {...props} preview={preview} basis={basis} />}
    </section>
  )
}

function PreviewBody(props: MaterialPreviewPanelProps & { preview: MaterialPreview; basis: PreviewSelection }): ReactElement {
  const { preview, basis, selection, onSelectionChange, onRestoreRemembered, noEntriesNote } = props
  const t = useT()
  const locale = useLocale()
  const typeExclusion = props.typeExclusion ?? true
  const budget = budgetState(preview, basis)
  const intentOnly = onlyProjectIntent(preview)
  return (
    <>
      <p className="db-field-hint">{t('preview.estimateHint')}</p>
      {preview.rememberedExclusions > 0 && onRestoreRemembered !== undefined
        ? (
          <p className="db-notice" role="note">
            <span>{t('preview.remembered', { count: preview.rememberedExclusions })}</span>
            <button type="button" className="db-link" onClick={onRestoreRemembered}>{t('preview.restore')}</button>
          </p>
        )
        : null}
      {intentOnly ? <p className="db-notice" role="note">{t('preview.onlyIntent')}</p> : null}
      {preview.noEntries && !intentOnly ? <p className="db-notice" role="note">{noEntriesNote}</p> : null}
      <ul className="db-preview-groups">
        {preview.groups.map(group => (
          <PreviewGroup
            key={group.type}
            type={group.type}
            items={group.items}
            selection={selection}
            basis={basis}
            typeExclusion={typeExclusion}
            onSelectionChange={onSelectionChange}
          />
        ))}
        <li className="db-preview-group db-preview-stats" data-type="stats">
          <span className="db-preview-group-name">{t('preview.statsLabel')}</span>
          <span>{statsText(t, locale, preview.stats)}</span>
        </li>
      </ul>
      {onRestoreRemembered === undefined ? null : <p className="db-field-hint">{t('preview.rememberHint')}</p>}
      {budget === 'ok' ? null : <OverBudget {...props} budget={budget} typeExclusion={typeExclusion} />}
    </>
  )
}

/** 程序统计（X-02）：任务数、计划次数与时长、实际次数与时长、记录条数，有日期边界时写上。 */
export function statsText(t: Translate, locale: Locale, stats: ProgramStats): string {
  const line = t('preview.stats', {
    tasks: stats.tasks.total,
    blocks: stats.blocks.count,
    planned: formatDuration(locale, stats.blocks.plannedMinutes * 60_000),
    sessions: stats.sessions.count,
    actual: formatDuration(locale, stats.sessions.actualMinutes * 60_000),
    entries: stats.entries.total,
  })
  return stats.range === null ? line : `${line} · ${t('preview.statsRange', { from: stats.range.from, to: stats.range.to })}`
}

interface PreviewGroupProps {
  type: MaterialType
  items: readonly PreviewItem[]
  selection: PreviewSelection
  /** 显示的预览读取时的勾选（itemState 的说明）。 */
  basis: PreviewSelection
  typeExclusion: boolean
  onSelectionChange: (next: PreviewSelection) => void
}

function PreviewGroup({ type, items, selection, basis, typeExclusion, onSelectionChange }: PreviewGroupProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  const typeExcluded = selection.excludeTypes.includes(type)
  const excludedCount = items.filter(item => itemState(item, type, selection, basis) !== 'included').length
  const name = materialTypeName(locale, type)
  const countText = excludedCount === 0 || typeExcluded
    ? t('preview.count', { name, count: items.length })
    : t('preview.countExcluded', { name, count: items.length, excluded: excludedCount })
  const sources = type === 'entry' && !typeExcluded ? entrySourceCounts(items, selection, basis) : []
  return (
    <li className="db-preview-group" data-type={type} data-excluded={typeExcluded ? 'type' : undefined}>
      <div className="db-preview-group-head">
        <label className="db-check-label">
          <input
            type="checkbox"
            checked={!typeExcluded}
            disabled={!typeExclusion || (items.length === 0 && !typeExcluded)}
            onChange={(event) => {
              onSelectionChange(withTypeExcluded(selection, type, !event.target.checked))
            }}
          />
          <span className="db-preview-group-name">{countText}</span>
        </label>
        <span className="db-muted">{t(TYPE_DESC[type])}</span>
        {sources.length === 0
          ? null
          : <span className="db-muted">{sources.map(item => `${sourceKindName(locale, item.kind)} ${item.count}`).join(' · ')}</span>}
        {typeExcluded ? <span className="db-marker">{t('preview.excludedType')}</span> : null}
        <span className="db-spacer" />
        {items.length === 0
          ? <span className="db-muted">{t('preview.empty')}</span>
          : (
            <button
              type="button"
              className="db-link"
              aria-expanded={expanded}
              aria-controls={expanded ? listId : undefined}
              aria-label={expanded ? t('preview.collapseGroup', { name }) : t('preview.expandGroup', { name })}
              onClick={() => {
                setExpanded(value => !value)
              }}
            >
              {expanded ? t('preview.collapse') : t('preview.expand')}
            </button>
          )}
      </div>
      {type === 'task' && items.length > 0 ? <p className="db-field-hint" data-note="task-cascade">{t('preview.taskCascade')}</p> : null}
      {expanded
        ? (
          <ul className="db-preview-items" id={listId} aria-label={name}>
            {items.map(item => (
              <PreviewRow
                key={item.ref.id}
                item={item}
                state={itemState(item, type, selection, basis)}
                onToggle={(exclude) => {
                  onSelectionChange(withExclusion(selection, item.ref.id, exclude))
                }}
              />
            ))}
          </ul>
        )
        : null}
    </li>
  )
}

const STATE_MARKERS: Record<Exclude<ItemState, 'included'>, UiKey> = {
  'excluded': 'preview.excluded',
  'excluded-type': 'preview.excludedType',
  'excluded-other': 'preview.excludedOther',
}

interface PreviewRowProps {
  item: PreviewItem
  state: ItemState
  onToggle: (exclude: boolean) => void
}

function PreviewRow({ item, state, onToggle }: PreviewRowProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const hintId = useId()
  const locked = state === 'excluded-type' || state === 'excluded-other'
  return (
    <li className={`db-preview-item${state === 'included' ? '' : ' db-preview-item-excluded'}`} data-state={state}>
      <label className="db-check-label db-preview-item-label">
        <input
          type="checkbox"
          checked={state === 'included'}
          disabled={locked}
          aria-describedby={state === 'excluded-other' ? hintId : undefined}
          onChange={(event) => {
            onToggle(!event.target.checked)
          }}
        />
        <span className="db-preview-item-text">
          <span>{item.label}</span>
          {item.excerpt === '' ? null : <span className="db-preview-excerpt">{item.excerpt}</span>}
        </span>
      </label>
      {item.sourceKind === undefined || item.sourceKind === 'user' ? null : <span className="db-marker">{sourceKindName(locale, item.sourceKind)}</span>}
      {state === 'included' ? null : <span className="db-marker">{t(STATE_MARKERS[state])}</span>}
      {state === 'excluded-other' ? <span className="db-field-hint" id={hintId}>{t('preview.excludedOtherHint')}</span> : null}
    </li>
  )
}

/** 引用的显示：「过程记录 · 2026-11-11 10:42」「任务 · 实现最小对照」（快照不带记录正文，D19）。 */
export function refText(locale: Locale, ref: MaterialRef): string {
  const detail = ref.title ?? ref.time ?? ''
  const type = materialTypeName(locale, ref.type)
  return detail === '' ? type : `${type} · ${detail}`
}

/** 一组引用的列表，可以展开、收起（未覆盖的条目、被排除的条目）。 */
export function RefList({ refs, summary, label }: { refs: readonly MaterialRef[]; summary: string; label: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const [open, setOpen] = useState(false)
  return (
    <div className="db-ref-list">
      <span>{summary}</span>
      {refs.length === 0
        ? null
        : (
          <button
            type="button"
            className="db-link"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            onClick={() => {
              setOpen(value => !value)
            }}
          >
            {open ? t('preview.hideList') : t('preview.showList')}
          </button>
        )}
      {open
        ? (
          <ul className="db-ref-items" id={listId} aria-label={label}>
            {refs.map(ref => <li key={`${ref.type}:${ref.id}`}>{refText(locale, ref)}</li>)}
          </ul>
        )
        : null}
    </div>
  )
}

interface OverBudgetProps extends MaterialPreviewPanelProps {
  preview: MaterialPreview
  budget: Exclude<BudgetState, 'ok'>
  typeExclusion: boolean
}

function OverBudget(props: OverBudgetProps): ReactElement {
  const { preview, selection, onSelectionChange, narrow, budget, typeExclusion } = props
  const t = useT()
  const locale = useLocale()
  const estimated = tokenText(preview.budget.estimated)
  const limit = tokenText(preview.budget.limit)
  // 还能整类排除的：可以截取的那几类里没排除、也不是空的。
  const heavy = HEAVY_TYPES.filter(type => !selection.excludeTypes.includes(type)
    && preview.groups.some(group => group.type === type && group.items.length > 0))
  const cut = preview.truncated
  // 说明用正文颜色加粗（.db-preview-over-title）：警告色、错误色的字放在警告底色上，浅色主题里对比度不够。
  let headline: ReactElement
  if (budget === 'over') headline = <p className="db-preview-over-title">{t('preview.overBudget', { estimated, limit })}</p>
  else if (budget === 'truncated') headline = <p>{t('preview.truncateOn', { count: cut.length })}</p>
  else headline = <p className="db-preview-over-title">{describeError(locale, { code: 'daybook/scope/base-over-budget' })}</p>
  return (
    <div className="db-preview-over" data-budget={budget} role={budget === 'truncated' ? 'status' : 'alert'}>
      {headline}
      <ul className="db-preview-actions" aria-label={t('preview.overActions')}>
        <li className="db-preview-action">
          <span className="db-field-label">{t('preview.narrow')}</span>
          {narrow ?? <span className="db-field-hint">{t('preview.narrowUnavailable')}</span>}
        </li>
        {typeExclusion
          ? (
            <li className="db-preview-action">
              <span className="db-field-label">{t('preview.excludeType')}</span>
              {heavy.length === 0
                ? <span className="db-field-hint">{t('preview.excludeTypeNone')}</span>
                : heavy.map(type => (
                  <button
                    key={type}
                    type="button"
                    className="db-button db-button-small"
                    onClick={() => {
                      onSelectionChange(withTypeExcluded(selection, type, true))
                    }}
                  >
                    {t(EXCLUDE_TYPE_KEYS[type])}
                  </button>
                ))}
            </li>
          )
          : null}
        <li className="db-preview-action">
          <span className="db-field-label">{t('preview.truncate')}</span>
          <span className="db-field-hint">{t('preview.truncateHint')}</span>
          <button
            type="button"
            className="db-button db-button-small"
            aria-pressed={selection.truncate}
            onClick={() => {
              onSelectionChange({ ...selection, truncate: !selection.truncate })
            }}
          >
            {selection.truncate ? t('preview.truncateOff') : t('preview.truncateApply')}
          </button>
        </li>
      </ul>
      {cut.length === 0
        ? null
        : (
          <RefList
            refs={cut}
            label={t('preview.cutList')}
            summary={budget === 'truncated' ? t('preview.notCovered', { count: cut.length }) : t('preview.willDrop', { count: cut.length })}
          />
        )}
    </div>
  )
}
