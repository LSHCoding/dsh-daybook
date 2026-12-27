// 待确认页的一条行动建议（需求 P-03、5.9、4.7，design-spec 10.6、10.9；V0.1.2 spec 5.7）：类型、草案字段、理由、来源编号、
// 来源校验的标记，以及每个标记要用户做的事：
// 来源无效 → 「去掉无效来源」后才能确认（AT-16）；无范围来源 → 先选归属；目标已变化 → 编辑；需要决定 → 「仍然创建」。
// 编辑只改草案（proposals.edit，主进程改完重新校验）；确认、拒绝由页面统一执行（批量和依赖清单在页面上）。
// 来源（对话、复盘、规划）在页面的分组头里，不在卡片上；已处理的卡片自己带一行来源。

import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { materialTypeName, tCommon, formatDuration } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import { pluralUiKey, type UiKey } from '../../../../shared/i18n/ui.ts'
import type { CalendarBlock, Id, ProposalView } from '../../../../shared/types.ts'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import { run } from '../../api.ts'
import { colorClass, datedRange, dateTimeLabel, dayLabel, relativeDay, targetText, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Cite } from '../../ui/Cite.tsx'
import { Icon, type IconName } from '../../ui/icons.tsx'
import { SelectButton } from '../../ui/SelectButton.tsx'
import { materialTypeOf, openCreated, openSource } from '../ai/sources.ts'
import { useController, useMain, useToday } from '../hooks.ts'
import {
  acceptsOverlap, confirmBlockers, dependencyOf, editFlags, entryTargetText, FLAG_HINT_KEYS, FLAG_KEYS, isReadonlyKind, needsScopeChoice,
  isUndone, overlapDecision, overlapsOf, pastIsHint, proposalChangeLine, proposalTitle, STATUS_KEYS, statusKeyOf,
  type Decision, type Failure, type FieldRow, type ProposalLookups,
} from './proposal-model.ts'
import { ProposalEditor, TargetSelect, type EditorOptions } from './ProposalEditor.tsx'

const CREATED_KEYS = { task: 'proposals.openTask', block: 'proposals.openBlock', entry: 'proposals.openEntry', session: 'proposals.openSession' } as const

/** 卡片、确认清单、已处理里的类型名和图标（对话记录页的紧凑行仍用 KIND_KEYS）。 */
export const TYPE_KEYS: Record<ProposalView['proposal']['kind'], UiKey> = {
  create_task: 'proposals.type.create_task',
  create_time_block: 'proposals.type.create_time_block',
  save_entry: 'proposals.type.save_entry',
  add_focus_session: 'proposals.type.add_focus_session',
  update_task: 'proposals.type.update_task',
  set_task_status: 'proposals.type.set_task_status',
  update_time_block: 'proposals.type.update_time_block',
}
const TYPE_ICONS: Record<ProposalView['proposal']['kind'], IconName> = {
  create_task: 'task',
  create_time_block: 'calendar',
  save_entry: 'note',
  add_focus_session: 'clock',
  update_task: 'pencil',
  set_task_status: 'check',
  update_time_block: 'calendar',
}

/** 类型小标：图标 + 12 / 600 的 AI 色文字。 */
export function TypeLabel({ kind }: { kind: ProposalView['proposal']['kind'] }): ReactElement {
  const t = useT()
  return (
    <span className="db-pcard-type">
      <Icon name={TYPE_ICONS[kind]} />
      {t(TYPE_KEYS[kind])}
    </span>
  )
}

/** 确认清单里的字段表（任务：项目、截止、预计；时间块：任务、时间、时区；记录：正文、归属），加上理由。 */
export function FieldList({ rows }: { rows: readonly FieldRow[] }): ReactElement {
  return (
    <dl className="db-clist-fields">
      {rows.map(row => (
        <div key={row.label} style={{ display: 'contents' }}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** 建议从哪里来的名字：对话（含未附加范围的 dsh 会话）、复盘、规划（需求覆盖审查 14）。 */
export function originText(t: ReturnType<typeof useT>, view: ProposalView): string {
  const { origin } = view.proposal
  if (origin === 'conversation') {
    return view.flags.includes('no-scope')
      ? t('proposals.origin.unscoped', { label: view.originLabel })
      : t('proposals.origin.conversation', { label: view.originLabel })
  }
  if (origin === 'review') return t('proposals.origin.review', { label: view.originLabel })
  return t('proposals.origin.plan', { label: view.originLabel })
}

/**
 * 来源：可点的下划线文字，点了跳到对话记录页、复盘、规划（压进返回栈，页头出现「‹ 返回」）；来源删了文字变三级色、
 * 不可点，后面跟「来源已删除」小牌。组头和已处理的卡片共用。
 */
export function OriginLink({ view, className = 'db-prop-origin' }: { view: ProposalView; className?: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { origin, originId } = view.proposal
  const text = originText(t, view)
  if (view.originDeleted) {
    return (
      <>
        <span className={className} data-deleted="">{text}</span>
        <span className="db-tag">{tCommon(locale, 'sourceStatus.deleted')}</span>
      </>
    )
  }
  return (
    <button
      type="button"
      className={className}
      data-fk={`origin:${origin}:${originId}`}
      onClick={() => {
        const label = t('proposals.title')
        if (origin === 'conversation') controller.jump({ name: 'conversation', id: originId }, label)
        else if (origin === 'review') controller.jump({ name: 'review', id: originId }, label)
        else controller.jump({ name: 'plan', id: originId }, label)
      }}
    >
      {text}
    </button>
  )
}

/** 来源 ID 的显示：对象类型 + ID 末尾几位（建议只带来源 ID，材料快照也不带记录正文，D19）。 */
function sourceIdText(locale: Locale, id: Id): string {
  const type = materialTypeOf(id)
  const tail = `…${id.slice(-6)}`
  if (type !== null) return `${materialTypeName(locale, type)} ${tail}`
  return id.length > 12 ? tail : id
}

/**
 * 来源（X-05）：「来源」后面直接是编号，材料类的来源点开看原文（4.7 第 3 步）；校验没通过的编号换成红色「!」。
 */
function Sources({ view }: { view: ProposalView }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const ids = view.proposal.sourceIds
  const invalid = new Set(view.invalidSourceIds)
  if (ids.length === 0) return <span>{t('proposals.sourcesNone')}</span>
  return (
    <span className="db-pcard-sources" data-count={ids.length}>
      <span>{t('proposals.sourcesLabel')}</span>
      {ids.map((id, index) => {
        const type = materialTypeOf(id)
        return (
          <Cite
            key={id}
            n={index + 1}
            label={sourceIdText(locale, id)}
            {...(invalid.has(id) ? { state: 'invalid' as const } : {})}
            {...(type === null
              ? {}
              : {
                onClick: () => {
                  run(openSource(controller, type, id, t('proposals.title')))
                },
              })}
          />
        )
      })}
    </span>
  )
}

/** 「需要决定」的说明：补记专注重叠的是已有的专注（没有可列的时间块），改时间块说「仍然修改」，其余说「仍然创建」。 */
function overlapHintKey(kind: ProposalView['proposal']['kind'], readonly: boolean): UiKey {
  if (kind === 'add_focus_session') return 'proposals.flagHint.needs-decision.focus'
  if (!readonly) return 'proposals.flagHint.needs-decision'
  return kind === 'update_time_block' ? 'proposals.flagHint.needs-decision.updateReadonly' : 'proposals.flagHint.needs-decision.readonly'
}

/** 与哪些已有安排重叠（待确认页的那一条、确认清单里的那一项都列出来，「仍然创建」是对着这些块做的决定）。 */
export function OverlapList({ overlaps }: { overlaps: readonly CalendarBlock[] }): ReactElement | null {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  if (overlaps.length === 0) return null
  return (
    <ul>
      {overlaps.map(item => (
        <li key={item.block.id}>
          {`${datedRange(item.block.startAt, item.block.endAt, tz, today)} · ${item.block.kind === 'routine' ? (item.block.title === '' ? t('calendar.routine') : item.block.title) : (item.taskTitle ?? t('common.untitled'))}`}
        </li>
      ))}
    </ul>
  )
}

/** 标记处理块：每个标记一块（橙浅底 + 左 2 橙线）。 */
function Issue({ flag, title, children }: { flag: string; title: string; children: ReactNode }): ReactElement {
  return (
    <div className="db-pcard-issue" data-issue={flag}>
      <div className="db-pcard-issue-head">
        <Icon name="warning" />
        {title}
      </div>
      {children}
    </div>
  )
}

/** 时间块的时间：「12-09 周三 明天 · 15:30–16:15 · 45 分」（原型写法；跨日的块 timeRange 自带日期）。 */
function blockWhen(locale: Locale, startAt: number, endAt: number, lookups: ProposalLookups): string {
  const date = localDateOf(startAt, lookups.tz)
  const relative = relativeDay(locale, date, lookups.today)
  const range = timeRange(startAt, endAt, lookups.tz)
  const head = range.includes(' ') ? '' : `${dayLabel(locale, date, lookups.today)}${relative === null ? '' : ` ${relative}`} · `
  return `${head}${range} · ${formatDuration(locale, endAt - startAt)}`
}

/** 卡片上的字段行（项目、截止、预计、时段、依赖、来源）；记录的正文单独画在标题下。 */
function CardFields({ view, lookups, editor, dependency }: {
  view: ProposalView
  lookups: ProposalLookups
  editor: EditorOptions
  dependency: ProposalView | null
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const { data } = view.proposal
  const projectSpan = (projectId: Id | null): ReactElement => {
    const project = projectId === null ? undefined : editor.projects.find(item => item.id === projectId)
    return (
      <span className={colorClass(project?.color ?? null)}>
        <span className="db-dot" aria-hidden="true" />
        <span>{projectId === null ? t('common.noProject') : (lookups.projects.get(projectId) ?? t('proposals.unknownProject'))}</span>
      </span>
    )
  }
  let fields: ReactElement | null = null
  if (data.kind === 'create_task') {
    const f = data.fields
    fields = (
      <>
        {projectSpan(f.projectId)}
        {f.dueDate === null
          ? null
          : (
            <span>
              <Icon name="flag" className="db-icon-12" />
              <span>{t('task.dueDate')}</span>
              <span>{`${dayLabel(locale, f.dueDate, lookups.today)}${f.dueTime == null ? '' : ` ${f.dueTime}`}`}</span>
            </span>
          )}
        {f.estimateMinutes === null
          ? null
          : (
            <span>
              <Icon name="clock" className="db-icon-12" />
              <span>{t('task.estimate')}</span>
              <span>{formatDuration(locale, f.estimateMinutes * 60_000)}</span>
            </span>
          )}
      </>
    )
  } else if (data.kind === 'create_time_block') {
    const f = data.fields
    fields = (
      <>
        <span className={colorClass(null)}>
          <span className="db-glyph-plan" style={{ width: 10, height: 12 }} aria-hidden="true" />
          <span>{blockWhen(locale, f.startAt, f.endAt, lookups)}</span>
        </span>
        {f.routine === undefined ? null : projectSpan(f.routine.projectId)}
        {f.note === '' ? null : <span>{f.note}</span>}
        {dependency !== null && dependency.proposal.data.kind === 'create_task'
          ? (
            <span className="db-pcard-dep">
              <Icon name="wait" className="db-icon-12" />
              {t('proposals.dependsOn', { title: dependency.proposal.data.fields.title })}
            </span>
          )
          : view.proposal.dependsOn !== null && !view.flags.includes('target-changed')
            ? (
              <span className="db-pcard-dep">
                <Icon name="check" className="db-icon-12" />
                {t('proposals.dependsDone')}
              </span>
            )
            : null}
      </>
    )
  } else if (data.kind === 'save_entry') {
    fields = (
      <span className={data.fields.target?.kind === 'project' ? colorClass(editor.projects.find(item => item.id === (data.fields.target as { id: Id }).id)?.color ?? null) : undefined}>
        <span>{t('proposals.saveTo')}</span>
        {data.fields.target?.kind === 'project' ? <span className="db-dot" aria-hidden="true" /> : null}
        <span>{entryTargetText(t, locale, data.fields.target, view, lookups)}</span>
      </span>
    )
  } else {
    // 外部 Agent 的四种建议：标题下一行写要改什么（补记的时段、改动的字段、新状态、原起止到新起止）
    fields = <span data-change="">{proposalChangeLine(t, locale, view, lookups)}</span>
  }
  return (
    <div className="db-pcard-fields">
      {fields}
      <Sources view={view} />
    </div>
  )
}

export interface PendingCardProps {
  view: ProposalView
  decision: Decision
  onDecision: (patch: Partial<Decision>) => void
  selected: boolean
  onSelect: (selected: boolean) => void
  failure: Failure | null
  lookups: ProposalLookups
  editor: EditorOptions
  busy: boolean
  onConfirm: () => void
  onReject: () => void
  /** 编辑已经保存：草案换了，页面清掉这条建议上做过的选择和上次确认失败的说明。 */
  onEdited: () => void
  /** 整个列表的 Tab 停点（roving）：是它就 tabindex=0，其余 -1。 */
  tabStop: boolean
  /** 卡片自己得到焦点：页面记下它是新的停点。 */
  onStop: () => void
}

const CARD = 'li[data-proposal-id]'

export function PendingProposalCard(props: PendingCardProps): ReactElement {
  const { view, decision, onDecision, failure, lookups, busy } = props
  const t = useT()
  // aria-keyshortcuts 按平台写：macOS 是 Meta（⌘），其余是 Control，处理函数两个都认。
  const confirmKeys = useMain(state => state.platform) === 'darwin' ? 'Meta+Enter' : 'Control+Enter'
  const locale = useLocale()
  const blockersId = useId()
  const [editing, setEditing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const item = useRef<HTMLLIElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const blockers = confirmBlockers(view, decision)
  const title = proposalTitle(t, view, lookups)
  const dependency = dependencyOf(view, lookups.pending)
  // 重叠以刷新后的列表为准：上次确认失败时列出的块可能已经不是现在的重叠（编辑过时间、日历变了）。
  const overlaps = overlapsOf(view, failure)
  const { data } = view.proposal
  const entryBody = data.kind === 'save_entry' ? data.fields.body : ''
  const bodyLong = entryBody.length / 46 + entryBody.split('\n').length - 1 > 4
  const description = data.kind === 'create_task' ? data.fields.description : ''
  // 外部 Agent 的新四种建议只能确认或拒绝：没有编辑入口，标记提示也换成不提编辑的说法
  const readonly = isReadonlyKind(view.proposal.kind)

  useLayoutEffect(() => {
    // 编辑区保存或取消后会被拆掉，焦点落到 body 上（保存期间按钮不可用时，页面先把焦点交给了这一条本身）：
    // 还给「编辑」按钮，键盘用户不用从头找起（N-08，同 EntryList）。在布局阶段做，页面的焦点兜底就不会再挪一次。
    if (wasEditing.current && !editing) {
      const active = document.activeElement
      if (active === null || active === document.body || active === item.current) editButton.current?.focus()
    }
    wasEditing.current = editing
  }, [editing])

  const edit = (): void => {
    setEditing(true)
  }

  /** 卡片本身的键盘：↑↓ Home End 在卡片间移动，回车编辑，⌘↩ 确认，⌫ 拒绝。 */
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      if (!busy && blockers.length === 0 && !editing) props.onConfirm()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!readonly) setEditing(value => !value)
      return
    }
    if (event.key === 'Backspace') {
      event.preventDefault()
      if (!busy) props.onReject()
      return
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    const cards = [...(event.currentTarget.closest('.db-proposals')?.querySelectorAll<HTMLElement>(CARD) ?? [])]
    const index = cards.indexOf(event.currentTarget)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? cards.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
    const target = cards[next]
    if (target === undefined) return
    event.preventDefault()
    target.focus()
  }

  return (
    <li
      ref={item}
      className="db-pcard"
      data-proposal-id={view.proposal.id}
      data-flags={view.flags.join(' ')}
      data-selected={props.selected ? '' : undefined}
      data-open={editing ? '' : undefined}
      data-fk={`pcard:${view.proposal.id}`}
      // 整个列表一个 Tab 停点；处理中的按钮不可用、编辑区关掉时焦点没处可去，页面把焦点交给这一条本身（ProposalsPage 的焦点兜底）。
      tabIndex={props.tabStop ? 0 : -1}
      aria-label={t('proposals.itemLabel', { kind: t(TYPE_KEYS[view.proposal.kind]), title })}
      aria-keyshortcuts={`${confirmKeys} Backspace`}
      onFocus={(event) => {
        if (event.target === event.currentTarget) props.onStop()
      }}
      onKeyDown={onKeyDown}
    >
      <Checkbox
        checked={props.selected}
        label={t('proposals.selectItem', { title })}
        onChange={props.onSelect}
      />
      <div className="db-pcard-main">
        {failure === null
          ? null
          : (
            <div className="db-pcard-fail" role="alert">
              <Icon name="warning" />
              {t('proposals.lastFail', { reason: describeError(locale, failure.error) })}
            </div>
          )}
        <div className="db-pcard-top">
          <TypeLabel kind={view.proposal.kind} />
          {data.kind === 'save_entry'
            ? null
            : readonly
              ? <span className="db-pcard-title" title={title}>{title}</span>
              : <button type="button" className="db-pcard-title" title={title} onClick={() => { setEditing(value => !value) }}>{title}</button>}
        </div>
        {data.kind === 'save_entry' && !editing
          ? (
            <>
              <div className="db-pcard-body" {...(expanded ? { 'data-full': '' } : {})}>{entryBody}</div>
              {bodyLong
                ? (
                  <Button
                    size="sm"
                    variant="quiet"
                    className="db-pcard-more"
                    aria-expanded={expanded}
                    label={expanded ? t('proposals.collapse') : t('proposals.expand')}
                    onClick={() => {
                      setExpanded(value => !value)
                    }}
                  />
                )
                : null}
            </>
          )
          : null}
        <CardFields view={view} lookups={lookups} editor={props.editor} dependency={dependency} />
        {description === '' ? null : <div className="db-pcard-reason">{description}</div>}
        {view.proposal.reason === '' ? null : <div className="db-pcard-reason">{t('proposals.reason', { reason: view.proposal.reason })}</div>}
        {editing
          ? (
            <ProposalEditor
              view={view}
              lookups={lookups}
              options={props.editor}
              onSaved={props.onEdited}
              onClose={() => {
                setEditing(false)
              }}
            />
          )
          : (
            <>
              {pastIsHint(view)
                ? (
                  <div className="db-pcard-dep" data-hint="in-past">
                    <Icon name="clock" className="db-icon-12" />
                    {t('proposals.pastHint')}
                  </div>
                )
                : null}
              {view.afterDueDate === undefined
                ? null
                : (
                  <div className="db-pcard-issue" data-issue="after-due-date">
                    <div className="db-pcard-issue-head">
                      <Icon name="warning" />
                      {t('block.issue.after-due-date', { date: view.afterDueDate })}
                    </div>
                  </div>
                )}
              {view.flags.includes('invalid-sources')
                ? (
                  <Issue flag="invalid-sources" title={t(FLAG_KEYS['invalid-sources'])}>
                    <div>{t('proposals.flagHint.invalid-sources')}</div>
                    <div className="db-pcard-issue-actions">
                      {decision.removeInvalid === true
                        ? (
                          <>
                            <span className="db-field-hint">{t(pluralUiKey(locale, 'proposals.removeInvalidOn', view.invalidSourceIds.length), { count: view.invalidSourceIds.length })}</span>
                            <Button
                              size="sm"
                              variant="quiet"
                              label={t('proposals.keepInvalid')}
                              onClick={() => {
                                onDecision({ removeInvalid: false })
                              }}
                            />
                          </>
                        )
                        : (
                          <Button
                            size="sm"
                            label={t('proposals.removeInvalid')}
                            onClick={() => {
                              onDecision({ removeInvalid: true })
                            }}
                          />
                        )}
                    </div>
                  </Issue>
                )
                : null}
              {needsScopeChoice(view)
                ? <ScopeChoice view={view} decision={decision} onDecision={onDecision} editor={props.editor} lookups={lookups} />
                : null}
              {view.flags.includes('session-open')
                ? (
                  <Issue flag="session-open" title={t(FLAG_KEYS['session-open'])}>
                    <div>{t(FLAG_HINT_KEYS['session-open'])}</div>
                  </Issue>
                )
                : null}
              {editFlags(view).map(flag => (
                <Issue key={flag} flag={flag} title={t(FLAG_KEYS[flag])}>
                  <div>{t(readonly ? 'proposals.flagHint.readonly' : FLAG_HINT_KEYS[flag])}</div>
                  {readonly
                    ? null
                    : (
                      <div className="db-pcard-issue-actions">
                        <Button
                          size="sm"
                          label={flag === 'in-past' || flag === 'crosses-midnight' ? t('proposals.editTime') : t('common.edit')}
                          onClick={edit}
                        />
                      </div>
                    )}
                </Issue>
              ))}
              {overlaps === null
                ? null
                : (
                  <Issue flag="needs-decision" title={t(FLAG_KEYS['needs-decision'])}>
                    <div>{t(overlapHintKey(view.proposal.kind, readonly))}</div>
                    <OverlapList overlaps={overlaps} />
                    <label className="db-check-line">
                      <Checkbox
                        checked={acceptsOverlap(decision, overlaps)}
                        label={t(view.proposal.kind === 'update_time_block' ? 'proposals.updateAnyway' : 'proposals.createAnyway')}
                        onChange={(checked) => {
                          onDecision(overlapDecision(overlaps, checked))
                        }}
                      />
                      {t(view.proposal.kind === 'update_time_block' ? 'proposals.updateAnyway' : 'proposals.createAnyway')}
                    </label>
                  </Issue>
                )}
            </>
          )}
      </div>
      {editing
        ? <div />
        : (
          <div className="db-pcard-actions">
            {blockers.length > 0
              ? <span className="db-pcard-cannot" id={blockersId}>{t('proposals.cannotConfirm', { issues: blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator')) })}</span>
              : null}
            {readonly ? null : <Button ref={editButton} iconOnly size="sm" icon="pencil" label={t('common.edit')} disabled={busy} onClick={edit} />}
            <Button size="sm" variant="quiet" label={t('proposals.action.reject')} keys="Backspace" disabled={busy} onClick={props.onReject} />
            <Button
              size="sm"
              icon="check"
              label={t('proposals.action.confirm')}
              keys={confirmKeys}
              disabled={busy || blockers.length > 0}
              aria-describedby={blockers.length > 0 ? blockersId : undefined}
              onClick={props.onConfirm}
            />
          </div>
        )}
    </li>
  )
}

/**
 * 无范围来源（来自没有附加范围的 dsh 会话）的建议，确认前补选归属（P-03 边界、X-04）：记录选任务、项目或收件箱，
 * 任务选项目或「无项目」。草案里已经带了归属的，提供「用建议的归属」，也要用户明确点一下才算选过。
 * 只改这一次的选择，不写数据：确认时随请求带上（ConfirmItem 的 target、projectId）。
 */
function ScopeChoice({ view, decision, onDecision, editor, lookups }: {
  view: ProposalView
  decision: Decision
  onDecision: (patch: Partial<Decision>) => void
  editor: EditorOptions
  lookups: ProposalLookups
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [picking, setPicking] = useState(false)
  const { data } = view.proposal
  if (data.kind === 'save_entry') {
    const proposed = data.fields.target
    return (
      <Issue flag="no-scope" title={t(FLAG_KEYS['no-scope'])}>
        <div>{t('proposals.flagHint.no-scope')}</div>
        <div className="db-pcard-issue-actions">
          {decision.target === undefined || picking
            ? null
            : (
              <>
                <span>{t('proposals.chosenTarget', { target: decision.target.label })}</span>
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('reassign.back')}
                  onClick={() => {
                    setPicking(true)
                  }}
                />
              </>
            )}
          {decision.target === undefined || picking
            ? (
              <>
                {proposed === null || picking
                  ? null
                  : (
                    <Button
                      size="sm"
                      label={t('proposals.useProposedTarget', { target: entryTargetText(t, locale, proposed, view, lookups) })}
                      onClick={() => {
                        onDecision({ target: { target: proposed, label: entryTargetText(t, locale, proposed, view, lookups) } })
                      }}
                    />
                  )}
                <TargetSelect
                  label={t('proposals.field.target')}
                  text={null}
                  placeholder={t('proposals.chooseTarget')}
                  onChoose={(choice) => {
                    const label = targetText(locale, choice.target, choice.title, choice.projectName)
                    onDecision({ target: { target: choice.target, label } })
                    setPicking(false)
                  }}
                />
              </>
            )
            : null}
        </div>
      </Issue>
    )
  }
  const proposedProject = data.kind === 'create_task' ? data.fields.projectId : null
  const value = decision.projectId === undefined ? '' : (decision.projectId ?? NO_PROJECT)
  return (
    <Issue flag="no-scope" title={t(FLAG_KEYS['no-scope'])}>
      <div>{t('proposals.flagHint.no-scope')}</div>
      <div className="db-pcard-issue-actions">
        <SelectButton
          label={t('proposals.chooseProject')}
          value={value}
          placeholder={t('proposals.chooseProjectPlaceholder')}
          onChange={(next) => {
            onDecision({ projectId: next === NO_PROJECT ? null : next })
          }}
          options={[
            { value: NO_PROJECT, label: t('common.noProject') },
            ...editor.projects.filter(project => project.archivedAt === null).map(project => ({
              value: project.id,
              label: project.id === proposedProject ? t('proposals.proposedOption', { name: project.name }) : project.name,
            })),
          ]}
        />
      </div>
    </Issue>
  )
}

/** 选择框里「无项目」的值：项目 ID 不会以 # 开头。 */
const NO_PROJECT = '#none'

/** 已处理（已创建、已拒绝）的建议：中性外观，状态、处理时间、来源，已创建的链接到创建的对象（P-03）。 */
export function ProcessedProposalCard({ view, lookups }: { view: ProposalView; lookups: ProposalLookups }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { proposal } = view
  const title = proposalTitle(t, view, lookups)
  const undone = isUndone(proposal)
  return (
    <li className="db-pcard" data-processed="" data-status={proposal.status} aria-label={t('proposals.itemLabel', { kind: t(TYPE_KEYS[proposal.kind]), title })}>
      <div className="db-pcard-main">
        <div className="db-pcard-top">
          <TypeLabel kind={proposal.kind} />
          <span className="db-pcard-title">{title}</span>
        </div>
        <div className="db-pcard-fields">
          {isReadonlyKind(proposal.kind) ? <span data-change="">{proposalChangeLine(t, locale, view, lookups)}</span> : null}
          <span className="db-pcard-status" data-state={undone ? 'undone' : proposal.status}>
            <Icon name={proposal.status === 'created' && !undone ? 'check' : 'close'} />
            <span>{t(undone ? 'proposals.status.undone' : statusKeyOf(proposal.kind, proposal.status))}</span>
            {proposal.decidedAt === null
              ? null
              : (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t('proposals.decidedAt', { time: dateTimeLabel(proposal.decidedAt, tz, today) })}</span>
                </>
              )}
          </span>
          <OriginLink view={view} className="db-prop-origin db-prop-origin-line" />
        </div>
      </div>
      <div className="db-pcard-actions">
        {proposal.status === 'created' && proposal.result !== null && !undone
          ? proposal.result.map(created => (
            <Button
              key={`${created.type}:${created.id}`}
              size="sm"
              variant="quiet"
              label={t(CREATED_KEYS[created.type])}
              onClick={() => {
                run(openCreated(controller, created))
              }}
            />
          ))
          : null}
      </div>
    </li>
  )
}

/**
 * 对话记录页里的一行：它产生的建议（V0.1.2 spec 5.13 的紧凑变体）。字段照待确认卡（项目色点、截止、预计、时段、保存到），
 * 去掉复选框和按钮；待确认的拼成一块 AI 浅底（外层 .db-coach-props[data-kind=pending]），已处理的回到中性外观。
 * 点标题：待确认的去待确认页，已创建的直接打开创建出来的对象（任务页、时间块详情、记录所在页），已拒绝的去「已处理」。
 */
export function ProposalSummaryRow({ view, lookups, editor, from }: {
  view: ProposalView
  lookups: ProposalLookups
  /** 取项目色用；不给时色点是中性色。 */
  editor?: EditorOptions | undefined
  /** 跳走后「‹ 返回」回到哪里（对话记录页的名字）；不给时是普通换页。 */
  from?: string | undefined
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const { proposal } = view
  const { data } = proposal
  const title = proposalTitle(t, view, lookups)
  const kind = t(TYPE_KEYS[proposal.kind])
  const undone = isUndone(proposal)
  const created = proposal.status === 'created' && proposal.result !== null && !undone ? (proposal.result.at(-1) ?? null) : null
  const open = (): void => {
    if (created !== null) {
      run(openCreated(controller, created))
      return
    }
    const page = { name: 'proposals', tab: proposal.status === 'pending' ? 'pending' : 'processed' } as const
    if (from === undefined) controller.navigate(page)
    else controller.jump(page, from)
  }
  const projectSpan = (projectId: Id | null): ReactElement => {
    const project = projectId === null ? undefined : editor?.projects.find(item => item.id === projectId)
    return (
      <span className={colorClass(project?.color ?? null)}>
        <span className="db-dot" aria-hidden="true" />
        <span>{projectId === null ? t('common.noProject') : (lookups.projects.get(projectId) ?? t('proposals.unknownProject'))}</span>
      </span>
    )
  }
  const dependency = dependencyOf(view, lookups.pending)
  let fields: ReactElement | null = null
  if (data.kind === 'create_task') {
    const f = data.fields
    fields = (
      <>
        {projectSpan(f.projectId)}
        {f.dueDate === null ? null : <span><Icon name="flag" className="db-icon-12" />{`${t('task.dueDate')} ${dayLabel(locale, f.dueDate, lookups.today)}${f.dueTime == null ? '' : ` ${f.dueTime}`}`}</span>}
        {f.estimateMinutes === null ? null : <span><Icon name="clock" className="db-icon-12" />{`${t('task.estimate')} ${formatDuration(locale, f.estimateMinutes * 60_000)}`}</span>}
      </>
    )
  } else if (data.kind === 'create_time_block') {
    const f = data.fields
    const taskProject = f.taskId === null
      ? (dependency?.proposal.data.kind === 'create_task' ? dependency.proposal.data.fields.projectId : null)
      : (editor?.tasks.find(item => item.task.id === f.taskId)?.task.projectId ?? null)
    const blockProject = f.routine === undefined ? taskProject : f.routine.projectId
    fields = (
      <>
        <span className={colorClass(editor?.projects.find(item => item.id === blockProject)?.color ?? null)}>
          <span className="db-glyph-plan" style={{ width: 10, height: 12 }} aria-hidden="true" />
          {blockWhen(locale, f.startAt, f.endAt, lookups)}
        </span>
        {f.routine === undefined ? null : projectSpan(f.routine.projectId)}
        {dependency?.proposal.data.kind === 'create_task'
          ? <span className="db-pcard-dep"><Icon name="link" className="db-icon-12" />{t('coach.c.p.depends')}</span>
          : null}
      </>
    )
  } else if (data.kind === 'save_entry') {
    const target = data.fields.target
    fields = (
      <span className={target?.kind === 'project' ? colorClass(editor?.projects.find(item => item.id === target.id)?.color ?? null) : undefined}>
        {t('proposals.saveTo')}
        {target?.kind === 'project' ? <span className="db-dot" aria-hidden="true" /> : null}
        {entryTargetText(t, locale, target, view, lookups)}
      </span>
    )
  } else {
    fields = <span data-change="">{proposalChangeLine(t, locale, view, lookups)}</span>
  }
  let state: ReactElement
  if (proposal.status === 'pending') {
    state = (
      <>
        <span className="db-coach-pstate" data-status="pending">{t(STATUS_KEYS.pending)}</span>
        {view.flags.map(flag => (
          <span key={flag} className={flag === 'in-past' && pastIsHint(view) ? 'db-tag' : 'db-tag db-tag-orange'}>{t(FLAG_KEYS[flag])}</span>
        ))}
      </>
    )
  } else if (undone) {
    state = (
      <span className="db-coach-pstate" data-status="undone">
        <Icon name="close" className="db-icon-12" />
        {t('proposals.status.undone')}
      </span>
    )
  } else if (proposal.status === 'created') {
    state = (
      <span className="db-coach-pstate" data-status="created">
        <Icon name="check" className="db-icon-12" />
        {proposal.decidedAt === null
          ? t(statusKeyOf(proposal.kind, 'created'))
          : t(isReadonlyKind(proposal.kind) ? 'coach.c.p.applied' : 'coach.c.p.created', { t: formatLocalTime(proposal.decidedAt, tz) })}
      </span>
    )
  } else {
    state = (
      <span className="db-coach-pstate" data-status="rejected">
        <Icon name="close" className="db-icon-12" />
        {t(STATUS_KEYS.rejected)}
      </span>
    )
  }
  let go: string
  if (proposal.status === 'pending') go = t('coach.c.p.goPending', { kind, t: title })
  else if (proposal.status === 'rejected' || undone) go = t('coach.c.p.goProcessed', { kind, t: title })
  else go = t('coach.c.p.goCreated', { kind, t: title })
  const isEntry = data.kind === 'save_entry'
  return (
    <li className="db-coach-prop" data-status={proposal.status} data-proposal-id={proposal.id}>
      <div className="db-coach-prop-main">
        <div className="db-coach-prop-top">
          <span className="db-coach-prop-type">
            <Icon name={TYPE_ICONS[proposal.kind]} />
            {kind}
          </span>
          {isEntry
            ? null
            : <button type="button" className="db-coach-prop-title" title={title} aria-label={go} data-fk={`coachProp:${proposal.id}`} onClick={open}>{title}</button>}
        </div>
        {isEntry
          ? <button type="button" className="db-coach-prop-body" aria-label={go} data-fk={`coachProp:${proposal.id}`} onClick={open}>{data.fields.body}</button>
          : null}
        <div className="db-pcard-fields db-coach-prop-fields">{fields}</div>
        {proposal.reason !== '' && proposal.status === 'pending' ? <div className="db-coach-prop-reason">{t('coach.c.p.reason', { r: proposal.reason })}</div> : null}
      </div>
      <div className="db-coach-prop-side">{state}</div>
    </li>
  )
}
