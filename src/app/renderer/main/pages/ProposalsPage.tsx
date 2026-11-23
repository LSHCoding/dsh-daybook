// 待确认页（需求 P-03、5.9、4.7，design-spec 10.9）：「全部」是待确认的建议，「已处理」是已创建和已拒绝的。
// 每条显示类型、草案字段、理由、来源和来源校验的标记，可以编辑、确认、拒绝，或一次拒绝某个对话的全部建议。
// 确认前列出将创建什么（时间块依赖同一批里的新任务时，单条确认也先列出那个任务的全部字段）；逐条执行，
// 成功的标出来，失败的留在列表里写明原因，最后汇总「已创建 N 条，M 条未创建」，有没创建的就不说全部完成。
// 确认是本地写入，dsh 离线也能做（AT-36）；拒绝、取消、只查看都不产生写入。

import { useRef, useState, type ReactElement } from 'react'
import type { ConfirmOutcome, Id, ProposalView } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { useFocusRecovery } from '../../ui/focus.ts'
import { Icon } from '../../ui/icons.tsx'
import { openCreated } from '../ai/sources.ts'
import type { VersionKind } from '../controller.ts'
import { useController, useQuery } from '../hooks.ts'
import { ConfirmListDialog } from '../proposals/ConfirmListDialog.tsx'
import { useProposalLookups } from '../proposals/lookups.ts'
import { PendingProposalCard, ProcessedProposalCard } from '../proposals/ProposalCard.tsx'
import {
  confirmItem, FLAG_KEYS, overlapsOf, prepareConfirmation, proposalTitle, summarizeOutcomes, type Decision, type Failure, type PlannedItem,
  type SkippedItem,
} from '../proposals/proposal-model.ts'

/** 标记在每次列出时现算（D21）：任务、项目、时间块变了（归档、删除、新的重叠）都要重新列。 */
const LIST_KINDS: readonly VersionKind[] = ['proposals', 'tasks', 'projects', 'blocks', 'entries']
/** 确认后变化的数据：建议本身和它创建的对象。 */
const CONFIRM_KINDS = ['proposals', 'tasks', 'blocks', 'entries'] as const

/** 创建出来的一项：标题和可以打开的对象（确认结果里最后一项是这条建议自己的对象，前面可能是先建的依赖任务）。 */
interface CreatedItem {
  id: Id
  title: string
  open: { type: 'task' | 'block' | 'entry'; id: Id } | null
}

/**
 * 确认结果的汇总（P-03「失败时说明已成功和未成功的部分」）：已创建的逐条列出、可以打开，没创建的写明原因；
 * 整个请求失败、没有逐条结果时只说明原因，不报任何「已创建」，以重新读到的列表为准。
 */
type Summary =
  | { kind: 'result'; created: CreatedItem[]; notCreated: number; failures: Array<{ id: Id; title: string; reason: string }> }
  | { kind: 'error'; reason: string }

interface Plan {
  items: PlannedItem[]
  skipped: SkippedItem[]
  batch: boolean
}

function without<T>(record: Readonly<Record<Id, T>>, ids: ReadonlySet<Id>): Record<Id, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => !ids.has(id)))
}

/** 获得焦点的元素在哪一条建议里、那一条排第几（不在某一条里时为 null 和 0）。 */
interface FocusAnchor {
  id: Id | null
  index: number
}

const CARD = 'li[data-proposal-id]'

function focusAnchor(element: HTMLElement, root: HTMLElement): FocusAnchor | null {
  // 确认清单、确认框里的焦点由对话框自己管（Modal）。
  if (element.closest('[role="dialog"]') !== null) return null
  const card = element.closest<HTMLElement>(CARD)
  if (card === null) return { id: null, index: 0 }
  return { id: card.getAttribute('data-proposal-id'), index: [...root.querySelectorAll(CARD)].indexOf(card) }
}

/**
 * 焦点所在的控件不见了以后交给谁（N-08，testing-plan 7.6「建议的确认全程可以只用键盘完成」）：那一条还在
 * （处理中按钮不可用、去掉无效来源后按钮换成了说明）时交给那一条本身；那一条处理掉了（确认、拒绝）时交给现在排在
 * 同一位置的那一条（排在最后的处理掉了就是新的最后一条）的勾选框；列表空了交给页面标题。
 */
function recoverFocus(anchor: FocusAnchor, root: HTMLElement): HTMLElement | null {
  const cards = [...root.querySelectorAll<HTMLElement>(CARD)]
  const same = anchor.id === null ? undefined : cards.find(card => card.getAttribute('data-proposal-id') === anchor.id)
  if (same !== undefined) return same
  const next = cards.at(Math.min(anchor.index, cards.length - 1))
  if (next !== undefined) return next.querySelector<HTMLElement>('input[type="checkbox"]') ?? next
  return root.querySelector<HTMLElement>('#db-proposals-title')
}

export function ProposalsPage({ tab }: { tab?: 'pending' | 'processed' | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const section = useRef<HTMLElement>(null)
  useFocusRecovery(section, focusAnchor, recoverFocus)
  // 标签页跟着地址走（导航、菜单栏、提示条的「查看」、对话记录页都可能带着标签页跳过来），不另存一份。
  const current = tab ?? 'pending'
  const list = useQuery('proposals.list', { tab: current }, LIST_KINDS)
  // 标题带上待确认的条数（需求 5.9「待确认（2）」）；已处理一栏不计数。
  const title = current === 'pending' && list.data !== null ? t('proposals.titleCount', { count: list.data.length }) : t('proposals.title')
  return (
    <div className="db-page">
      <section ref={section} className="db-page-main db-page-padded" aria-labelledby="db-proposals-title">
        <div className="db-toolbar">
          {/* 列表处理空了时焦点交给标题（tabIndex -1：可以由程序聚焦，不进 Tab 顺序）。 */}
          <h1 className="db-toolbar-title" id="db-proposals-title" tabIndex={-1}>{title}</h1>
          <div className="db-filter" role="group" aria-label={t('proposals.tabs')}>
            {(['pending', 'processed'] as const).map(value => (
              <button
                key={value}
                type="button"
                className="db-chip"
                aria-pressed={current === value}
                onClick={() => {
                  controller.navigate({ name: 'proposals', tab: value })
                }}
              >
                {t(value === 'pending' ? 'proposals.tab.pending' : 'proposals.tab.processed')}
              </button>
            ))}
          </div>
        </div>
        <p className="db-field-hint">{t('proposals.hint')}</p>
        {list.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, list.error) })}</p>}
        {list.data === null && list.error === null ? <p className="db-muted">{t('common.loading')}</p> : null}
        {list.data === null
          ? null
          : current === 'pending'
            ? <PendingList key="pending" views={list.data} />
            : <ProcessedList key="processed" views={list.data} />}
      </section>
    </div>
  )
}

function ProcessedList({ views }: { views: readonly ProposalView[] }): ReactElement {
  const t = useT()
  const { lookups } = useProposalLookups(views, false)
  if (views.length === 0) return <p className="db-empty">{t('proposals.emptyProcessed')}</p>
  return (
    <ul className="db-proposals">
      {views.map(view => <ProcessedProposalCard key={view.proposal.id} view={view} lookups={lookups} />)}
    </ul>
  )
}

function PendingList({ views }: { views: readonly ProposalView[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { lookups, editor } = useProposalLookups(views, true)
  const [decisions, setDecisions] = useState<Record<Id, Decision>>({})
  const [selected, setSelected] = useState<ReadonlySet<Id>>(new Set())
  const [failures, setFailures] = useState<Record<Id, Failure>>({})
  const [summary, setSummary] = useState<Summary | null>(null)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const pendingViews = views.filter(view => view.proposal.status === 'pending')
  const chosen = pendingViews.filter(view => selected.has(view.proposal.id))
  const allChosen = pendingViews.length > 0 && chosen.length === pendingViews.length

  const decide = (id: Id, patch: Partial<Decision>): void => {
    setDecisions(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  const titleOf = (id: Id): string => {
    const view = views.find(item => item.proposal.id === id)
    return view === undefined ? id : proposalTitle(t, view, lookups)
  }

  /** 去掉已经处理掉的建议在本页的选择、决定和失败说明。 */
  const forget = (ids: ReadonlySet<Id>): void => {
    if (ids.size === 0) return
    setSelected(prev => new Set([...prev].filter(id => !ids.has(id))))
    setDecisions(prev => without(prev, ids))
    setFailures(prev => without(prev, ids))
  }

  /**
   * 编辑保存后草案换了：之前的「仍然创建」、去掉无效来源、补选的归属都是对着旧草案做的，上次确认失败的说明（列出的重叠块）
   * 也过时了，一起清掉；勾选留着（它只表示这条要不要一起确认）。不清的话，旧的「仍然创建」会让新时间段越过用户没看过的重叠，
   * 旧的归属会盖过刚改的项目或归属（AT-22、P-04）。
   */
  const resetChoices = (id: Id): void => {
    const ids = new Set([id])
    setDecisions(prev => without(prev, ids))
    setFailures(prev => without(prev, ids))
  }

  /** 确认请求里的一项：按刷新后的列表和上次确认的结果判断「仍然创建」还算不算数。 */
  const requestItem = (planned: ProposalView): ReturnType<typeof confirmItem> => {
    const id = planned.proposal.id
    const latest = views.find(item => item.proposal.id === id) ?? planned
    return confirmItem(latest, decisions[id], overlapsOf(latest, failures[id] ?? null))
  }

  const applyOutcomes = (outcomes: readonly ConfirmOutcome[], skipped: readonly SkippedItem[], showSummary: boolean): void => {
    const done = new Set(outcomes.filter(outcome => outcome.ok).map(outcome => outcome.id))
    const failed: Record<Id, Failure> = {}
    const created: CreatedItem[] = []
    const reasons: Array<{ id: Id; title: string; reason: string }> = []
    for (const outcome of outcomes) {
      if (outcome.ok) {
        created.push({ id: outcome.id, title: titleOf(outcome.id), open: outcome.result.at(-1) ?? null })
        continue
      }
      failed[outcome.id] = outcome.overlaps === undefined ? { error: outcome.error } : { error: outcome.error, overlaps: outcome.overlaps }
      reasons.push({ id: outcome.id, title: titleOf(outcome.id), reason: describeError(locale, outcome.error) })
    }
    for (const item of skipped) {
      reasons.push({
        id: item.view.proposal.id,
        title: titleOf(item.view.proposal.id),
        reason: item.blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator')),
      })
    }
    forget(done)
    setFailures(prev => ({ ...without(prev, done), ...failed }))
    if (showSummary) {
      setSummary({ kind: 'result', created, notCreated: summarizeOutcomes(outcomes, skipped.length).notCreated, failures: reasons })
      return
    }
    // 单条确认：成功用提示说明并可以打开创建的对象；失败的原因留在那一条上（ErrorText），不另弹提示。
    const first = outcomes[0]
    if (first?.ok === true) {
      const open = first.result.at(-1)
      controller.toast(first.alreadyDone ? t('proposals.alreadyDone') : t('proposals.created', { title: titleOf(first.id) }), 'info', open === undefined
        ? undefined
        : {
          label: t('proposals.view'),
          run: () => {
            run(openCreated(controller, open))
          },
        })
    }
  }

  const execute = async (items: readonly PlannedItem[], skipped: readonly SkippedItem[], showSummary: boolean): Promise<void> => {
    setBusy(true)
    try {
      const requests = items.map(item => (item.pulledIn ? { ...requestItem(item.view), onlyWithBlock: true } : requestItem(item.view)))
      const outcomes = await controller.api.call('proposals.confirm', { items: requests })
      applyOutcomes(outcomes, skipped, showSummary)
    } catch (error: unknown) {
      // 整个请求失败、没有逐条结果：不知道哪些已经建好，不报任何「已创建」，以重新读到的列表为准。
      setSummary({ kind: 'error', reason: describeError(locale, errorInfoOf(error)) })
    } finally {
      setBusy(false)
      setPlan(null)
      controller.bump([...CONFIRM_KINDS])
    }
  }

  const confirmOne = (view: ProposalView): void => {
    const prepared = prepareConfirmation([view], lookups.pending, decisions)
    const blocked = prepared.skipped[0]
    if (blocked !== undefined) {
      // 只会是依赖的新任务还有问题（这一条自己有问题时确认按钮本来就不可用）。
      const dependsOn = view.proposal.dependsOn
      controller.toast(t('proposals.dependencyBlocked', {
        title: dependsOn === null ? '' : titleOf(dependsOn),
        issues: blocked.blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator')),
      }), 'error')
      return
    }
    setSummary(null)
    // 依赖同一批里的新任务：先列出将同时创建的任务和它的全部字段，再确认（10.9）。
    if (prepared.items.length > 1) setPlan({ items: prepared.items, skipped: [], batch: false })
    else run(execute(prepared.items, [], false))
  }

  const confirmChosen = (): void => {
    setSummary(null)
    const prepared = prepareConfirmation(chosen, lookups.pending, decisions)
    setPlan({ ...prepared, batch: true })
  }

  const reject = async (ids: Id[], ask: boolean): Promise<void> => {
    if (ids.length === 0) return
    if (ask) {
      const choice = await controller.confirm({
        title: t('proposals.rejectSelected.title', { count: ids.length }),
        message: t('conversation.rejectAll.message'),
        buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'reject', label: t('proposals.action.reject'), tone: 'danger' }],
        defaultButton: 'cancel',
        cancelButton: 'cancel',
      })
      if (choice !== 'reject') return
    }
    try {
      await controller.api.call('proposals.reject', { ids })
      forget(new Set(ids))
      controller.bump(['proposals'])
      controller.toast(ids.length === 1 ? t('proposals.rejectedOne') : t('proposals.rejectedMany', { count: ids.length }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const rejectConversation = async (view: ProposalView): Promise<void> => {
    const conversationId = view.proposal.originId
    const count = pendingViews.filter(item => item.proposal.origin === 'conversation' && item.proposal.originId === conversationId).length
    const choice = await controller.confirm({
      title: t('conversation.rejectAll.title', { count }),
      message: t('conversation.rejectAll.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'reject', label: t('conversation.rejectAll'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'reject') return
    try {
      const result = await controller.api.call('proposals.rejectByConversation', { conversationId })
      forget(new Set(pendingViews.filter(item => item.proposal.origin === 'conversation' && item.proposal.originId === conversationId).map(item => item.proposal.id)))
      controller.bump(['proposals'])
      controller.toast(t('conversation.rejected', { count: result.rejected }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  return (
    <>
      {summary === null ? null : <SummaryBanner summary={summary} onDismiss={() => {
        setSummary(null)
      }}
      />}
      {pendingViews.length === 0
        ? <p className="db-empty">{t('proposals.empty')}</p>
        : (
          <div className="db-row db-proposals-bar">
            <label className="db-check-label">
              <input
                type="checkbox"
                checked={allChosen}
                ref={(input) => {
                  if (input !== null) input.indeterminate = chosen.length > 0 && !allChosen
                }}
                onChange={(event) => {
                  setSelected(event.target.checked ? new Set(pendingViews.map(view => view.proposal.id)) : new Set())
                }}
              />
              {t('proposals.selectAll')}
            </label>
            <span className="db-spacer" />
            <button type="button" className="db-button db-button-primary" disabled={busy || chosen.length === 0} onClick={confirmChosen}>
              {t('proposals.confirmSelected', { count: chosen.length })}
            </button>
            <button
              type="button"
              className="db-button"
              disabled={busy || chosen.length === 0}
              onClick={() => {
                run(reject(chosen.map(view => view.proposal.id), true))
              }}
            >
              {t('proposals.rejectSelected', { count: chosen.length })}
            </button>
          </div>
        )}
      <ul className="db-proposals">
        {pendingViews.map((view) => {
          const id = view.proposal.id
          return (
            <PendingProposalCard
              key={id}
              view={view}
              decision={decisions[id] ?? {}}
              onDecision={(patch) => {
                decide(id, patch)
              }}
              selected={selected.has(id)}
              onSelect={(value) => {
                setSelected(prev => (value ? new Set([...prev, id]) : new Set([...prev].filter(item => item !== id))))
              }}
              failure={failures[id] ?? null}
              lookups={lookups}
              editor={editor}
              busy={busy}
              onConfirm={() => {
                confirmOne(view)
              }}
              onReject={() => {
                run(reject([id], false))
              }}
              onRejectConversation={view.proposal.origin === 'conversation'
                ? () => {
                  run(rejectConversation(view))
                }
                : undefined}
              onEdited={() => {
                resetChoices(id)
              }}
            />
          )
        })}
      </ul>
      {plan === null
        ? null
        : (
          <ConfirmListDialog
            batch={plan.batch}
            items={plan.items}
            skipped={plan.skipped}
            decisions={decisions}
            onDecision={decide}
            overlapsOf={(planned) => {
              const latest = views.find(item => item.proposal.id === planned.proposal.id) ?? planned
              return overlapsOf(latest, failures[planned.proposal.id] ?? null)
            }}
            lookups={lookups}
            busy={busy}
            onConfirm={() => {
              run(execute(plan.items, plan.skipped, plan.batch || plan.items.length > 1))
            }}
            onCancel={() => {
              setPlan(null)
            }}
          />
        )}
    </>
  )
}

function SummaryBanner({ summary, onDismiss }: { summary: Summary; onDismiss: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  let text: string
  let ok = false
  if (summary.kind === 'error') text = t('proposals.result.error', { reason: summary.reason })
  else if (summary.notCreated === 0) {
    text = t('proposals.result.all', { created: summary.created.length })
    ok = true
  } else if (summary.created.length === 0) text = t('proposals.result.none', { notCreated: summary.notCreated })
  else text = t('proposals.result.partial', { created: summary.created.length, notCreated: summary.notCreated })
  return (
    <div className={`db-notice db-proposals-summary${ok ? '' : ' db-notice-warn'}`} role={ok ? 'status' : 'alert'} data-testid="confirm-summary">
      <div className="db-row">
        <span>{text}</span>
        <span className="db-spacer" />
        <button type="button" className="db-icon-button" aria-label={t('common.dismiss')} onClick={onDismiss}>
          <Icon name="close" />
        </button>
      </div>
      {summary.kind === 'result' && summary.created.length > 0
        ? (
          <ul className="db-summary-list" aria-label={t('proposals.result.createdList')}>
            {summary.created.map(item => (
              <li key={item.id} data-result="created">
                <span>{t('proposals.result.createdItem', { title: item.title })}</span>
                {item.open === null
                  ? null
                  : (
                    <button
                      type="button"
                      className="db-link"
                      onClick={() => {
                        const target = item.open
                        if (target !== null) run(openCreated(controller, target))
                      }}
                    >
                      {t('proposals.view')}
                    </button>
                  )}
              </li>
            ))}
          </ul>
        )
        : null}
      {summary.kind === 'result' && summary.failures.length > 0
        ? (
          <ul className="db-summary-list" aria-label={t('proposals.result.failedList')}>
            {summary.failures.map(item => <li key={item.id} data-result="failed">{t('proposals.result.failure', { title: item.title, reason: item.reason })}</li>)}
          </ul>
        )
        : null}
    </div>
  )
}
