// 待确认页的一条行动建议（需求 P-03、5.9、4.7，design-spec 10.6、10.9）：类型、草案字段、理由、来源（对话、
// 未附加范围的 dsh 会话、复盘、规划）、来源校验的标记，以及每个标记要用户做的事：
// 来源无效 → 「去掉无效来源」后才能确认（AT-16）；无范围来源 → 先选归属；目标已变化 → 编辑；需要决定 → 「仍然创建」。
// 编辑只改草案（proposals.edit，主进程改完重新校验）；确认、拒绝由页面统一执行（批量和依赖清单在页面上）。

import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { materialTypeName, tCommon } from '../../../../shared/i18n/common.ts'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { CalendarBlock, Id, ProposalView } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { datedRange, dateTimeLabel, targetText } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { TargetPicker, type PickerChoice } from '../../ui/TargetPicker.tsx'
import { materialTypeOf, openCreated, openSource } from '../ai/sources.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import {
  acceptsOverlap, confirmBlockers, dependencyOf, entryTargetText, FLAG_HINT_KEYS, FLAG_KEYS, KIND_KEYS, needsScopeChoice, overlapDecision,
  overlapsOf, proposalFields, proposalTitle, STATUS_KEYS, type Decision, type Failure, type FieldRow, type ProposalLookups,
} from './proposal-model.ts'
import { ProposalEditor, type EditorOptions } from './ProposalEditor.tsx'

const CREATED_KEYS = { task: 'proposals.openTask', block: 'proposals.openBlock', entry: 'proposals.openEntry' } as const

export function FieldList({ rows }: { rows: readonly FieldRow[] }): ReactElement {
  return (
    <dl className="db-facts db-proposal-fields">
      {rows.map(row => (
        <div key={row.label} className={row.long === true ? 'db-facts-wide' : undefined}>
          <dt>{row.label}</dt>
          <dd className={row.long === true ? 'db-prewrap' : undefined}>{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** 建议从哪里来：对话（含未附加范围的 dsh 会话）、复盘、规划；来源已删除时如实写出（需求覆盖审查 14）。 */
function OriginLine({ view }: { view: ProposalView }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { origin, originId } = view.proposal
  let text: string
  if (origin === 'conversation') {
    text = view.flags.includes('no-scope')
      ? t('proposals.origin.unscoped', { label: view.originLabel })
      : t('proposals.origin.conversation', { label: view.originLabel })
  } else if (origin === 'review') text = t('proposals.origin.review', { label: view.originLabel })
  else text = t('proposals.origin.plan', { label: view.originLabel })
  if (view.originDeleted) {
    return (
      <span className="db-proposal-origin">
        <span>{text}</span>
        <span className="db-marker">{tCommon(locale, 'sourceStatus.deleted')}</span>
      </span>
    )
  }
  return (
    <button
      type="button"
      className="db-link db-proposal-origin"
      onClick={() => {
        if (origin === 'conversation') controller.navigate({ name: 'conversation', id: originId })
        else if (origin === 'review') controller.navigate({ name: 'review', id: originId })
        else controller.navigate({ name: 'plan', id: originId })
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
 * 来源（X-05）：引用了几条、校验是否通过；展开后逐条列出，材料类的来源可以点开看原文（4.7 第 3 步）。
 * 选了「去掉无效来源」时，无效的那几条标为「确认时去掉」。
 */
function SourcesLine({ view, decision }: { view: ProposalView; decision: Decision }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const ids = view.proposal.sourceIds
  const invalid = new Set(view.invalidSourceIds)
  const removing = decision.removeInvalid === true
  if (ids.length === 0) return <p className="db-muted">{t('proposals.sourcesNone')}</p>
  return (
    <div className="db-proposal-sources">
      <span>{t('proposals.sources', { count: ids.length })}</span>
      {invalid.size === 0
        ? <span className="db-marker">{t('proposals.sourcesOk')}</span>
        : <span className="db-marker db-marker-warn">{t('proposals.sourcesInvalid', { count: invalid.size })}</span>}
      <button
        type="button"
        className="db-link"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => {
          setOpen(value => !value)
        }}
      >
        {open ? t('proposals.hideSources') : t('proposals.showSources')}
      </button>
      {open
        ? (
          <ul className="db-proposal-source-list" id={listId}>
            {ids.map((id) => {
              const type = materialTypeOf(id)
              const text = sourceIdText(locale, id)
              return (
                <li key={id} data-invalid={invalid.has(id) ? 'true' : undefined}>
                  {type === null
                    ? <span>{text}</span>
                    : (
                      <button
                        type="button"
                        className="db-link"
                        onClick={() => {
                          run(openSource(controller, type, id))
                        }}
                      >
                        {text}
                      </button>
                    )}
                  {invalid.has(id)
                    ? <span className="db-marker db-marker-warn">{removing ? t('proposals.sourceRemoving') : t('proposals.sourceInvalid')}</span>
                    : <span className="db-marker">{t('proposals.sourceValid')}</span>}
                </li>
              )
            })}
          </ul>
        )
        : null}
    </div>
  )
}

/** 与哪些已有安排重叠（待确认页的那一条、确认清单里的那一项都列出来，「仍然创建」是对着这些块做的决定）。 */
export function OverlapList({ overlaps }: { overlaps: readonly CalendarBlock[] }): ReactElement | null {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  if (overlaps.length === 0) return null
  return (
    <ul className="db-overlap-list">
      {overlaps.map(item => (
        <li key={item.block.id}>
          {`${datedRange(item.block.startAt, item.block.endAt, tz, today)} · ${item.block.kind === 'busy' ? (item.block.title === '' ? t('calendar.busy') : item.block.title) : (item.taskTitle ?? t('common.untitled'))}`}
        </li>
      ))}
    </ul>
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
  /** 拒绝同一个对话（含未附加范围的 dsh 会话）的全部待确认建议；不是来自对话时不传。 */
  onRejectConversation?: (() => void) | undefined
  /** 编辑已经保存：草案换了，页面清掉这条建议上做过的选择和上次确认失败的说明。 */
  onEdited: () => void
}

export function PendingProposalCard(props: PendingCardProps): ReactElement {
  const { view, decision, onDecision, failure, lookups, busy } = props
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const blockersId = useId()
  const [editing, setEditing] = useState(false)
  const item = useRef<HTMLLIElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const blockers = confirmBlockers(view, decision)
  const title = proposalTitle(t, view, lookups)
  const dependency = dependencyOf(view, lookups.pending)
  // 重叠以刷新后的列表为准：上次确认失败时列出的块可能已经不是现在的重叠（编辑过时间、日历变了）。
  const overlaps = overlapsOf(view, failure)

  useLayoutEffect(() => {
    // 编辑区保存或取消后会被拆掉，焦点落到 body 上（保存期间按钮不可用时，页面先把焦点交给了这一条本身）：
    // 还给「编辑」按钮，键盘用户不用从头找起（N-08，同 EntryList）。在布局阶段做，页面的焦点兜底就不会再挪一次。
    if (wasEditing.current && !editing) {
      const active = document.activeElement
      if (active === null || active === document.body || active === item.current) editButton.current?.focus()
    }
    wasEditing.current = editing
  }, [editing])

  return (
    <li
      ref={item}
      className="db-proposal"
      data-proposal-id={view.proposal.id}
      data-flags={view.flags.join(' ')}
      // 处理中的按钮不可用、编辑区关掉时焦点没处可去，页面把焦点交给这一条本身（ProposalsPage 的焦点兜底）。
      tabIndex={-1}
      aria-label={t('proposals.itemLabel', { kind: t(KIND_KEYS[view.proposal.kind]), title })}
    >
      <div className="db-proposal-head">
        <input
          type="checkbox"
          checked={props.selected}
          aria-label={t('proposals.selectItem', { title })}
          onChange={(event) => {
            props.onSelect(event.target.checked)
          }}
        />
        <span className="db-marker">{t(KIND_KEYS[view.proposal.kind])}</span>
        <span className="db-proposal-title">{title}</span>
        <span className="db-spacer" />
        <span className="db-muted">{t('proposals.createdAt', { time: dateTimeLabel(view.proposal.createdAt, tz, today) })}</span>
      </div>
      <div className="db-proposal-meta">
        <OriginLine view={view} />
        {view.flags.map(flag => <span key={flag} className="db-marker db-marker-warn" data-flag={flag}>{t(FLAG_KEYS[flag])}</span>)}
      </div>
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
        : <FieldList rows={proposalFields(t, locale, view, lookups)} />}
      {view.proposal.reason === '' ? null : <p className="db-proposal-reason">{t('proposals.reason', { reason: view.proposal.reason })}</p>}
      {dependency === null || dependency.proposal.data.kind !== 'create_task'
        ? null
        : <p className="db-field-hint">{t('proposals.dependsOn', { title: dependency.proposal.data.fields.title })}</p>}
      {view.afterDueDate === undefined
        ? null
        : <p className="db-proposal-issue" data-issue="after-due-date">{t('block.issue.after-due-date', { date: view.afterDueDate })}</p>}
      <SourcesLine view={view} decision={decision} />
      {view.flags.includes('invalid-sources')
        ? (
          <div className="db-proposal-issue" data-issue="invalid-sources">
            <p>{t('proposals.flagHint.invalid-sources')}</p>
            {decision.removeInvalid === true
              ? (
                <p className="db-row">
                  <span>{t('proposals.removeInvalidOn', { count: view.invalidSourceIds.length })}</span>
                  <button
                    type="button"
                    className="db-link"
                    onClick={() => {
                      onDecision({ removeInvalid: false })
                    }}
                  >
                    {t('proposals.keepInvalid')}
                  </button>
                </p>
              )
              : (
                <button
                  type="button"
                  className="db-button db-button-small"
                  onClick={() => {
                    onDecision({ removeInvalid: true })
                  }}
                >
                  {t('proposals.removeInvalid')}
                </button>
              )}
          </div>
        )
        : null}
      {needsScopeChoice(view)
        ? <ScopeChoice view={view} decision={decision} onDecision={onDecision} editor={props.editor} lookups={lookups} />
        : null}
      {(['target-changed', 'in-past', 'crosses-midnight', 'invalid'] as const).filter(flag => view.flags.includes(flag)).map(flag => (
        <p key={flag} className="db-proposal-issue" data-issue={flag}>{t(FLAG_HINT_KEYS[flag])}</p>
      ))}
      {overlaps === null
        ? null
        : (
          <div className="db-proposal-issue" data-issue="needs-decision">
            <p>{t('proposals.flagHint.needs-decision')}</p>
            <OverlapList overlaps={overlaps} />
            <label className="db-check-label">
              <input
                type="checkbox"
                checked={acceptsOverlap(decision, overlaps)}
                onChange={(event) => {
                  onDecision(overlapDecision(overlaps, event.target.checked))
                }}
              />
              {t('proposals.createAnyway')}
            </label>
          </div>
        )}
      {failure === null ? null : <ErrorText error={failure.error} />}
      {editing
        ? null
        : (
          <div className="db-row db-proposal-actions">
            <button
              ref={editButton}
              type="button"
              className="db-button"
              disabled={busy}
              onClick={() => {
                setEditing(true)
              }}
            >
              {t('common.edit')}
            </button>
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={busy || blockers.length > 0}
              aria-describedby={blockers.length > 0 ? blockersId : undefined}
              onClick={props.onConfirm}
            >
              {t('proposals.action.confirm')}
            </button>
            <button type="button" className="db-button" disabled={busy} onClick={props.onReject}>{t('proposals.action.reject')}</button>
            {props.onRejectConversation === undefined
              ? null
              : <button type="button" className="db-link" disabled={busy} onClick={props.onRejectConversation}>{t('conversation.rejectAll')}</button>}
            {blockers.length > 0
              ? <span className="db-field-hint" id={blockersId}>{t('proposals.cannotConfirm', { issues: blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator')) })}</span>
              : null}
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
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [picking, setPicking] = useState(false)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const { data } = view.proposal
  if (data.kind === 'save_entry') {
    const proposed = data.fields.target
    return (
      <div className="db-proposal-issue" data-issue="no-scope">
        <p>{t('proposals.flagHint.no-scope')}</p>
        {decision.target === undefined || picking
          ? null
          : (
            <p className="db-row">
              <span>{t('proposals.chosenTarget', { target: decision.target.label })}</span>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  setPicking(true)
                }}
              >
                {t('reassign.back')}
              </button>
            </p>
          )}
        {decision.target === undefined && !picking
          ? (
            <div className="db-row">
              {proposed === null
                ? null
                : (
                  <button
                    type="button"
                    className="db-button db-button-small"
                    onClick={() => {
                      onDecision({ target: { target: proposed, label: entryTargetText(t, locale, proposed, view, lookups) } })
                    }}
                  >
                    {t('proposals.useProposedTarget', { target: entryTargetText(t, locale, proposed, view, lookups) })}
                  </button>
                )}
              <button
                type="button"
                className="db-button db-button-small"
                onClick={() => {
                  setPicking(true)
                }}
              >
                {t('proposals.chooseTarget')}
              </button>
            </div>
          )
          : null}
        {picking
          ? (
            <TargetPicker
              search={search}
              onChoose={(choice: PickerChoice) => {
                const label = targetText(locale, choice.target, choice.title, choice.projectName)
                onDecision({ target: { target: choice.target, label } })
                setPicking(false)
              }}
              onCancel={() => {
                setPicking(false)
              }}
            />
          )
          : null}
      </div>
    )
  }
  const proposedProject = data.kind === 'create_task' ? data.fields.projectId : null
  const value = decision.projectId === undefined ? '' : (decision.projectId ?? NO_PROJECT)
  return (
    <div className="db-proposal-issue" data-issue="no-scope">
      <p>{t('proposals.flagHint.no-scope')}</p>
      <label className="db-field db-field-inline">
        <span className="db-field-label">{t('proposals.chooseProject')}</span>
        <select
          className="db-select"
          value={value}
          onChange={(event) => {
            const next = event.target.value
            onDecision({ projectId: next === NO_PROJECT ? null : next })
          }}
        >
          <option value="" disabled>{t('proposals.chooseProjectPlaceholder')}</option>
          <option value={NO_PROJECT}>{t('common.noProject')}</option>
          {editor.projects.filter(project => project.archivedAt === null).map(project => (
            <option key={project.id} value={project.id}>
              {project.id === proposedProject ? t('proposals.proposedOption', { name: project.name }) : project.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

/** 选择框里「无项目」的值：项目 ID 不会以 # 开头。 */
const NO_PROJECT = '#none'

/** 已处理（已创建、已拒绝）的建议：状态、处理时间、来源，已创建的链接到创建的对象（P-03）。 */
export function ProcessedProposalCard({ view, lookups }: { view: ProposalView; lookups: ProposalLookups }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { proposal } = view
  const title = proposalTitle(t, view, lookups)
  return (
    <li className="db-proposal db-proposal-processed" data-status={proposal.status} aria-label={t('proposals.itemLabel', { kind: t(KIND_KEYS[proposal.kind]), title })}>
      <div className="db-proposal-head">
        <span className="db-marker">{t(KIND_KEYS[proposal.kind])}</span>
        <span className="db-proposal-title">{title}</span>
        <span className="db-marker" data-status={proposal.status}>{t(STATUS_KEYS[proposal.status])}</span>
        <span className="db-spacer" />
        {proposal.decidedAt === null ? null : <span className="db-muted">{t('proposals.decidedAt', { time: dateTimeLabel(proposal.decidedAt, tz, today) })}</span>}
      </div>
      <div className="db-proposal-meta">
        <OriginLine view={view} />
      </div>
      <FieldList rows={proposalFields(t, locale, view, lookups)} />
      {proposal.status === 'created' && proposal.result !== null && proposal.result.length > 0
        ? (
          <div className="db-row">
            {proposal.result.map(item => (
              <button
                key={`${item.type}:${item.id}`}
                type="button"
                className="db-link"
                onClick={() => {
                  run(openCreated(controller, item))
                }}
              >
                {t(CREATED_KEYS[item.type])}
              </button>
            ))}
          </div>
        )
        : null}
    </li>
  )
}

/** 对话记录页里的一行：它产生的建议（类型、标题、状态、标记），点开到待确认页。 */
export function ProposalSummaryRow({ view, lookups }: { view: ProposalView; lookups: ProposalLookups }): ReactElement {
  const controller = useController()
  const t = useT()
  const { proposal } = view
  return (
    <li className="db-proposal-summary">
      <span className="db-marker">{t(KIND_KEYS[proposal.kind])}</span>
      <button
        type="button"
        className="db-link"
        onClick={() => {
          controller.navigate({ name: 'proposals', tab: proposal.status === 'pending' ? 'pending' : 'processed' })
        }}
      >
        {proposalTitle(t, view, lookups)}
      </button>
      <span className="db-marker" data-status={proposal.status}>{t(STATUS_KEYS[proposal.status])}</span>
      {proposal.status === 'pending' ? view.flags.map(flag => <span key={flag} className="db-marker db-marker-warn">{t(FLAG_KEYS[flag])}</span>) : null}
    </li>
  )
}

