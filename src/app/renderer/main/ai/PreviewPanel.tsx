// 范围与材料预览面板（需求 X-01、5.7，design-spec 10.1、10.2；V0.1.2 spec 4.19）：「和教练聊」、复盘、规划共用。
// 按类型分组列出将发送的材料和数量：整行的组名是展开按钮，左边的复选框排除整类；展开后逐条查看、逐条排除；排除任务时连带它的时间块、
// 会话和记录（面板写明这一点）；同一范围记住的排除项可以一键恢复；预算写明是估算，页头有用量条。超出预算时不能直接发送，
// 给出三种处理：缩小范围、排除一类材料、最新优先截取（截取后组头和条目标出不发送的，并列出未覆盖的条目）。
// 哪些材料被排除以主进程的预览结果为准（preview-model.ts 的说明）；数据由调用方读取，这里只负责显示和交互。

import { useId, useState, type ReactElement, type ReactNode } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatDuration, materialTypeName, sourceKindName } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { pluralUiKey, type UiKey } from '../../../../shared/i18n/ui.ts'
import type { MaterialPreview, MaterialRef, MaterialType, PreviewExclusion, PreviewItem, ProgramStats } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { InfoGlyph, InfoTip } from '../../ui/InfoTip.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Meter } from '../../ui/Meter.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import type { VersionKind } from '../controller.ts'
import {
  budgetAllowsSending, budgetState, entrySourceCounts, HEAVY_TYPES, itemState, missedNoProjectActivity, onlyProjectIntent, withExclusion,
  withTypeExcluded, type BudgetState, type ItemState, type PreviewSelection,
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

export interface MaterialPreviewPanelProps {
  preview: MaterialPreview | null
  /**
   * 显示的这份预览读取时的勾选（hooks.ts 的 useRetainedQuery 的 dataParams）。预算状态按它判断，免得新勾选配旧预览报出不存在的状态；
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
  /**
   * 面板上方有「含无项目任务」的复选框（新建复盘的日期范围）：这时才提示这段时间无项目任务上的活动没有算进来。
   * 重新生成的范围是固定的，没有这个复选框，提示了也照做不了。
   */
  noProjectOption?: boolean
  /** 项目色类（colorClass），给任务方块、计划、实际的小图形上色；不传时用中性色。 */
  projectClass?: string | undefined
}

export function MaterialPreviewPanel(props: MaterialPreviewPanelProps): ReactElement {
  const { preview, loading, error, onReload } = props
  const t = useT()
  const locale = useLocale()
  const headingId = useId()
  // 预览总和它读取时的勾选一起用；调用方没给（不该发生）时按当前勾选。
  const basis = props.basis ?? props.selection
  const state = preview === null ? null : budgetState(preview, basis)
  const over = state !== null && !budgetAllowsSending(state)
  return (
    <section className={`db-pv ${props.projectClass ?? 'db-pv-neutral'}`} aria-labelledby={headingId} aria-busy={loading}>
      <div className="db-pv-head">
        <h3 className="db-pv-title" id={headingId}>{t('preview.title')}</h3>
        {preview === null
          ? null
          : (
            <>
              {/* 选了截取、截取后不超预算时不再标成超出（预算状态见 preview-model.ts 的 budgetState）。 */}
              <span className="db-pv-budget" data-over={over ? '' : undefined}>
                {t('preview.budget', { estimated: tokenText(preview.budget.estimated), limit: tokenText(preview.budget.limit) })}
              </span>
              <Meter value={preview.budget.estimated} limit={preview.budget.limit} over={over} />
            </>
          )}
        <InfoTip text={t('preview.estimateHint')} className="db-pv-info" />
      </div>
      {error === null
        ? null
        : (
          <div className="db-inline-error db-pv-error" role="alert">
            <Icon name="warning" />
            <span>{t('common.loadFailed', { reason: describeError(locale, error) })}</span>
            {onReload === undefined ? null : <Button size="sm" label={t('preview.reload')} onClick={onReload} />}
          </div>
        )}
      {preview === null
        ? (error === null
          ? (
            <>
              <p className="db-pv-loading" role="status">{t('preview.loading')}</p>
              <ul className="db-pv-groups">
                {[30, 24, 36, 28, 32].map(width => (
                  <li key={width} className="db-pv-group db-pv-skel">
                    <Skeleton width={16} height={16} />
                    <span style={{ flex: 1, display: 'grid', gap: 6 }}>
                      <Skeleton width={`${width}%`} height={12} />
                      <Skeleton width={`${width + 18}%`} height={10} />
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )
          : null)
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
  const missed = props.noProjectOption === true ? missedNoProjectActivity(preview) : null
  // 选了截取、还在超限处理里时，截取会去掉的条目在组头写「截取 N」、条目上标「不发送（截取）」。
  const cutIds = new Set(selection.truncate && budget !== 'ok' ? preview.truncated.map(ref => ref.id) : [])
  const notes: ReactElement[] = []
  if (preview.rememberedExclusions > 0 && onRestoreRemembered !== undefined) {
    notes.push(
      <Notice
        key="remembered"
        role="note"
        action={<Button size="sm" label={t('preview.restore')} onClick={onRestoreRemembered} />}
      >
        {t(preview.rememberedExclusions === 1 ? 'preview.rememberedOne' : 'preview.remembered', { count: preview.rememberedExclusions })}
      </Notice>,
    )
  }
  if (intentOnly) notes.push(<Notice key="intent" role="note">{t('preview.onlyIntent')}</Notice>)
  else if (preview.noEntries) notes.push(<Notice key="entries" role="note">{noEntriesNote}</Notice>)
  if (missed !== null) {
    notes.push(
      <div key="missed" data-note="no-project-activity">
        <Notice role="note">{t('preview.noProjectActivity', { blocks: missed.blocks, sessions: missed.sessions, entries: missed.entries })}</Notice>
      </div>,
    )
  }
  const userExcluded = selection.exclusions.length > 0 || selection.excludeTypes.length > 0
  return (
    <>
      {notes.length === 0 ? null : <div className="db-pv-notes">{notes}</div>}
      <ul className="db-pv-groups">
        {preview.groups.map(group => (
          <PreviewGroup
            key={group.type}
            type={group.type}
            items={group.items}
            exclusion={group.exclusion}
            selection={selection}
            basis={basis}
            typeExclusion={typeExclusion}
            cutIds={cutIds}
            onSelectionChange={onSelectionChange}
          />
        ))}
        <li className="db-pv-stats" data-type="stats">
          <span className="db-pv-stats-label">{t('preview.statsLabel')}</span>
          <StatsItems stats={preview.stats} t={t} locale={locale} />
        </li>
      </ul>
      {userExcluded && onRestoreRemembered !== undefined ? <p className="db-pv-foot">{t('preview.rememberHint')}</p> : null}
      {budget === 'ok' ? null : <OverBudget {...props} budget={budget} typeExclusion={typeExclusion} />}
    </>
  )
}

/** 程序统计的一行：任务 · 计划（小图形）· 实际 · 记录，有日期边界时写在最后。 */
function StatsItems({ stats, t, locale }: { stats: ProgramStats; t: Translate; locale: Locale }): ReactElement {
  return (
    <span className="db-pv-stats-items">
      <span>{t('preview.statTasks', { n: stats.tasks.total })}</span>
      <span>
        <Glyph kind="plan" />
        {t('preview.statPlanned', { n: stats.blocks.count, d: formatDuration(locale, stats.blocks.plannedMinutes * 60_000) })}
      </span>
      <span>
        <Glyph kind="actual" />
        {t('preview.statActual', { n: stats.sessions.count, d: formatDuration(locale, stats.sessions.actualMinutes * 60_000) })}
      </span>
      <span>
        <Glyph kind="note" />
        {t('preview.statEntries', { n: stats.entries.total })}
      </span>
      {stats.range === null ? null : <span>{t('preview.statsRange', { from: stats.range.from, to: stats.range.to })}</span>}
    </span>
  )
}

/** 程序统计（X-02）的一整句：任务数、计划段数与时长、实际次数与时长、记录条数，有日期边界时写上。复盘页、对话记录页也用。 */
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

/** 条目前的小图形：项目是色点，任务是项目色小方块（预览条目不带任务状态），计划、实际、记录用统一的小图形。 */
function ItemGlyph({ item }: { item: PreviewItem }): ReactElement {
  switch (item.ref.type) {
    case 'block': return <Glyph kind="plan" />
    case 'session': return <Glyph kind="actual" />
    case 'entry': return <Glyph kind="note" ai={item.sourceKind !== undefined && item.sourceKind !== 'user'} />
    case 'task': return <span className="db-pv-glyph-task" aria-hidden="true" />
    case 'project': return <span className="db-dot db-pv-glyph-project" aria-hidden="true" />
  }
}

interface PreviewGroupProps {
  type: MaterialType
  items: readonly PreviewItem[]
  /** 排除一条意味着什么（MaterialPreview.groups 的 exclusion）：不写时整条不发送。 */
  exclusion: PreviewExclusion | undefined
  selection: PreviewSelection
  /** 显示的预览读取时的勾选（itemState 的说明）。 */
  basis: PreviewSelection
  typeExclusion: boolean
  /** 选了截取、截取会去掉的条目 ID。 */
  cutIds: ReadonlySet<string>
  onSelectionChange: (next: PreviewSelection) => void
}

function PreviewGroup({
  type, items, exclusion, selection, basis, typeExclusion, cutIds, onSelectionChange,
}: PreviewGroupProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  const typeExcluded = selection.excludeTypes.includes(type)
  // 不能排除的一组（规划预览里的已有安排）总会发送：勾选里带着它的 ID 也不算排除，不给勾选框（红线 4：显示的就是发出的）
  const fixed = exclusion === 'none'
  const descriptionOnly = exclusion === 'description'
  const excludedCount = fixed ? 0 : items.filter(item => itemState(item, type, selection, basis) !== 'included').length
  const cutCount = items.filter(item => cutIds.has(item.ref.id)).length
  const name = materialTypeName(locale, type)
  const countText = excludedCount === 0 || typeExcluded
    ? t('preview.count', { name, count: items.length })
    : t(descriptionOnly ? 'preview.countDescription' : 'preview.countExcluded', { name, count: items.length, excluded: excludedCount })
  const sources = type === 'entry' && !typeExcluded ? entrySourceCounts(items, selection, basis) : []
  const open = expanded && items.length > 0
  const locked = open && items.some(item => itemState(item, type, selection, basis) === 'excluded-other')
  const lockHintId = `${listId}-lock`
  return (
    <li className="db-pv-group" data-type={type} data-excluded={typeExcluded ? 'type' : undefined}>
      <div className="db-pv-group-head">
        <Checkbox
          checked={!typeExcluded}
          label={countText}
          disabled={!typeExclusion || fixed || (items.length === 0 && !typeExcluded)}
          onChange={(checked) => {
            onSelectionChange(withTypeExcluded(selection, type, !checked))
          }}
        />
        {items.length === 0
          ? (
            <span className="db-pv-toggle" data-static="">
              <span className="db-pv-name">{name}</span>
              <span className="db-count">0</span>
              <span className="db-spacer" />
              <span className="db-pv-none">{t('preview.empty')}</span>
            </span>
          )
          : (
            <button
              type="button"
              className="db-pv-toggle db-focus-inset"
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              aria-label={t(open ? 'preview.collapseGroup' : 'preview.expandGroup', { name })}
              onClick={() => {
                setExpanded(value => !value)
              }}
            >
              <span className="db-pv-name">{name}</span>
              <span className="db-count">{items.length}</span>
              {excludedCount > 0 && !typeExcluded ? <span className="db-pv-ex">{t(descriptionOnly ? 'preview.descExcludedN' : 'preview.excludedN', { n: excludedCount })}</span> : null}
              {cutCount > 0 && !typeExcluded ? <span className="db-pv-ex" data-cut="">{t('preview.cutN', { n: cutCount })}</span> : null}
              {typeExcluded ? <span className="db-tag">{t('preview.excludedType')}</span> : null}
              <span className="db-spacer" />
              <Icon name={open ? 'chevron-down' : 'chevron-right'} className="db-icon-12 db-pv-chev" />
            </button>
          )}
      </div>
      <div className="db-pv-desc">
        {t(TYPE_DESC[type])}
        {sources.map(item => (
          <span key={item.kind}>
            {' · '}
            <span className="db-pv-srcn">{`${sourceKindName(locale, item.kind)} ${item.count}`}</span>
          </span>
        ))}
      </div>
      {type === 'task' && items.length > 0 && exclusion === undefined
        ? <div className="db-pv-desc" data-note="task-cascade">{t('preview.taskCascade')}</div>
        : null}
      {descriptionOnly && items.length > 0 ? <div className="db-pv-desc" data-note="description-only">{t('preview.descriptionOnly')}</div> : null}
      {fixed && items.length > 0 ? <div className="db-pv-desc" data-note="always-sent">{t('preview.alwaysSent')}</div> : null}
      {open
        ? (
          <>
            <ul className="db-pv-items" id={listId} aria-label={name}>
              {items.map(item => (fixed
                ? <FixedRow key={item.ref.id} item={item} />
                : (
                  <PreviewRow
                    key={item.ref.id}
                    item={item}
                    state={itemState(item, type, selection, basis)}
                    descriptionOnly={descriptionOnly}
                    cut={cutIds.has(item.ref.id) && itemState(item, type, selection, basis) === 'included'}
                    lockHintId={lockHintId}
                    onToggle={(exclude) => {
                      onSelectionChange(withExclusion(selection, item.ref.id, exclude))
                    }}
                  />
                )))}
            </ul>
            {locked ? <p className="db-pv-lockhint" id={lockHintId}>{t('preview.excludedOtherHint')}</p> : null}
          </>
        )
        : null}
    </li>
  )
}

const STATE_MARKERS: Record<Exclude<ItemState, 'included'>, UiKey> = {
  'excluded': 'preview.excluded',
  'excluded-type': 'preview.excludedType',
  'excluded-other': 'preview.excludedOtherShort',
}

interface PreviewRowProps {
  item: PreviewItem
  state: ItemState
  /** 勾选只决定发不发它的说明（规划预览里所选的任务）：条目本身照常发送。 */
  descriptionOnly: boolean
  /** 选了截取、这一条会被截掉（复选框照旧勾着，右端写「不发送（截取）」）。 */
  cut: boolean
  lockHintId: string
  onToggle: (exclude: boolean) => void
}

function PreviewRow({ item, state, descriptionOnly, cut, lockHintId, onToggle }: PreviewRowProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  // 没有说明的任务没有可以不发的东西
  const locked = state === 'excluded-type' || state === 'excluded-other' || (descriptionOnly && item.excerpt === '')
  let marker: string | null = null
  if (cut) marker = t('preview.cutItem')
  else if (state !== 'included') marker = t(descriptionOnly && state === 'excluded' ? 'preview.descriptionExcluded' : STATE_MARKERS[state])
  return (
    <li className="db-pv-item" data-state={state} data-cut={cut ? '' : undefined} data-desc-only={descriptionOnly ? '' : undefined}>
      <label className="db-pv-item-label">
        <Checkbox
          checked={state === 'included'}
          disabled={locked}
          label={item.archived === true ? `${item.label} ${t('projects.archivedBadge')}` : item.label}
          aria-describedby={state === 'excluded-other' ? lockHintId : undefined}
          onChange={(checked) => {
            onToggle(!checked)
          }}
        />
        <span className="db-pv-item-glyph"><ItemGlyph item={item} /></span>
        <span className="db-pv-item-text">
          <span className="db-pv-item-line">
            <span className="db-pv-item-title db-truncate">{item.label}</span>
            {item.archived === true ? <span className="db-tag">{t('projects.archivedBadge')}</span> : null}
            {item.sourceKind === undefined || item.sourceKind === 'user'
              ? null
              : (
                <span className="db-pv-src">
                  <Sparkle className="db-icon-12" />
                  {sourceKindName(locale, item.sourceKind)}
                </span>
              )}
            {marker === null ? null : <span className="db-pv-marker">{marker}</span>}
          </span>
          {item.excerpt === '' ? null : <span className="db-pv-item-excerpt">{item.excerpt}</span>}
        </span>
      </label>
    </li>
  )
}

/** 总会发送、不能排除的一条（规划预览里的已有安排）：没有勾选框。 */
function FixedRow({ item }: { item: PreviewItem }): ReactElement {
  return (
    <li className="db-pv-item" data-state="fixed">
      <div className="db-pv-item-label" data-fixed="">
        <span />
        <span className="db-pv-item-glyph"><ItemGlyph item={item} /></span>
        <span className="db-pv-item-text">
          <span className="db-pv-item-line"><span className="db-pv-item-title db-truncate">{item.label}</span></span>
          {item.excerpt === '' ? null : <span className="db-pv-item-excerpt">{item.excerpt}</span>}
        </span>
      </div>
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
    <>
      <div className="db-coach-cov-line db-ref-list">
        <span>{summary}</span>
        {refs.length === 0
          ? null
          : (
            <Button
              size="sm"
              variant="quiet"
              label={open ? t('preview.hideList') : t('preview.showList')}
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              onClick={() => {
                setOpen(value => !value)
              }}
            />
          )}
      </div>
      {open
        ? (
          <ul className="db-coach-reflist db-ref-items" id={listId} aria-label={label}>
            {refs.map(ref => <li key={`${ref.type}:${ref.id}`}>{refText(locale, ref)}</li>)}
          </ul>
        )
        : null}
    </>
  )
}

interface OverBudgetProps extends MaterialPreviewPanelProps {
  preview: MaterialPreview
  budget: Exclude<BudgetState, 'ok'>
  typeExclusion: boolean
}

/** 超出预算（三行处理，标签在控件上面）：超了、选了截取还超是橙色块，选了截取够了是下沉底，「取消截取」在标题行右端。 */
function OverBudget(props: OverBudgetProps): ReactElement {
  const { preview, selection, onSelectionChange, narrow, budget, typeExclusion } = props
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const [cutOpen, setCutOpen] = useState(false)
  const estimated = tokenText(preview.budget.estimated)
  const limit = tokenText(preview.budget.limit)
  // 还能整类排除的：可以截取的那几类里没排除、也不是空的。
  const heavy = HEAVY_TYPES.filter(type => !selection.excludeTypes.includes(type)
    && preview.groups.some(group => group.type === type && group.items.length > 0))
  const cut = preview.truncated
  const truncateButton = (
    <Button
      size="sm"
      label={selection.truncate ? t('preview.truncateOff') : t('preview.truncateApply')}
      aria-pressed={selection.truncate}
      onClick={() => {
        onSelectionChange({ ...selection, truncate: !selection.truncate })
      }}
    />
  )
  const row = (label: string, control: ReactNode): ReactElement => (
    <li>
      <span className="db-pv-over-label">{label}</span>
      <div className="db-pv-over-ctl">{control}</div>
    </li>
  )
  const narrowRow = row(t('preview.narrow'), narrow ?? <span className="db-field-hint">{t('preview.narrowUnavailable')}</span>)
  let excludeRow: ReactElement | null = null
  if (typeExclusion) {
    // 选了截取还超：记录、会话、时间块已经全被截掉，再排除这几类也不会变少，这一行换成说明。
    if (budget === 'base-over' && selection.truncate) excludeRow = row(t('preview.excludeType'), <span className="db-field-hint">{t('preview.baseOverEx')}</span>)
    else {
      excludeRow = row(
        t('preview.excludeType'),
        heavy.length === 0
          ? <span className="db-field-hint">{t('preview.excludeTypeNone')}</span>
          : heavy.map(type => (
            <Button
              key={type}
              size="sm"
              label={t(EXCLUDE_TYPE_KEYS[type])}
              onClick={() => {
                onSelectionChange(withTypeExcluded(selection, type, true))
              }}
            />
          )),
      )
    }
  }
  const cutBlock = cut.length === 0
    ? null
    : (
      <>
        <div className="db-pv-cut">
          <span>{budget === 'truncated' ? t('preview.notCovered', { count: cut.length }) : t(pluralUiKey(locale, 'preview.willDrop', cut.length), { count: cut.length })}</span>
          <Button
            size="sm"
            variant="quiet"
            label={cutOpen ? t('preview.hideList') : t('preview.showList')}
            aria-expanded={cutOpen}
            aria-controls={cutOpen ? listId : undefined}
            onClick={() => {
              setCutOpen(value => !value)
            }}
          />
        </div>
        {cutOpen
          ? (
            <ul className="db-pv-cut-list" id={listId} aria-label={t('preview.cutList')}>
              {cut.map(ref => (
                <li key={`${ref.type}:${ref.id}`}>
                  <span className="db-pv-g" aria-hidden="true">{cutGlyph(ref)}</span>
                  <span>{refText(locale, ref)}</span>
                </li>
              ))}
            </ul>
          )
          : null}
      </>
    )
  if (budget === 'truncated') {
    return (
      <div className="db-pv-over" data-budget="truncated" role="status">
        <div className="db-pv-over-title">
          <InfoGlyph />
          <span>{t(pluralUiKey(locale, 'preview.truncateOn', cut.length), { count: cut.length })}</span>
          {truncateButton}
        </div>
        <ul className="db-pv-over-actions" aria-label={t('preview.overActions')}>
          {narrowRow}
          {excludeRow}
        </ul>
        {cutBlock}
      </div>
    )
  }
  const title = budget === 'over'
    ? t('preview.overBudget', { estimated, limit })
    : describeError(locale, { code: 'daybook/scope/base-over-budget' })
  return (
    <div className="db-pv-over" data-budget={budget} role="alert">
      <div className="db-pv-over-title">
        <Icon name="warning" />
        <span>{title}</span>
      </div>
      <ul className="db-pv-over-actions" aria-label={t('preview.overActions')}>
        {narrowRow}
        {excludeRow}
        {row(t('preview.truncate'), (
          <>
            <span className="db-field-hint">{t('preview.truncateHint')}</span>
            {truncateButton}
          </>
        ))}
      </ul>
      {cutBlock}
    </div>
  )
}

/** 未覆盖列表里一条前面的小图形（只有引用，没有状态，任务用小方块）。 */
function cutGlyph(ref: MaterialRef): ReactElement {
  switch (ref.type) {
    case 'block': return <Glyph kind="plan" />
    case 'session': return <Glyph kind="actual" />
    case 'entry': return <Glyph kind="note" />
    case 'task': return <span className="db-pv-glyph-task" />
    case 'project': return <span className="db-dot db-pv-glyph-project" />
  }
}
