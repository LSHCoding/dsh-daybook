// 待确认页（需求 P-03、5.9、4.7，design-spec 10.9）：「全部」是待确认的建议，「已处理」是已创建和已拒绝的。
// 每条显示类型、草案字段、理由、来源和来源校验的标记，可以编辑、确认、拒绝，或一次拒绝某个对话的全部建议。
// 确认前列出将创建什么（时间块依赖同一批里的新任务时，单条确认也先列出那个任务的全部字段）；逐条执行，
// 成功的标出来，失败的留在列表里写明原因，最后汇总「已创建 N 条，M 条未创建」，有没创建的就不说全部完成。
// 确认是本地写入，dsh 离线也能做（AT-36）；拒绝、取消、只查看都不产生写入。

import { useRef, useState, type ReactElement } from 'react'
import { MAX_CONFIRM_ITEMS, MAX_REJECT_IDS } from '../../../../shared/app-api.ts'
import type { ConfirmOutcome, Id, ProposalView } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { AiMark, Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { useFocusRecovery } from '../../ui/focus.ts'
import { Icon } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { SkeletonRows } from '../../ui/Skeleton.tsx'
import { openCreated } from '../ai/sources.ts'
import type { VersionKind } from '../controller.ts'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import { ConfirmListDialog } from '../proposals/ConfirmListDialog.tsx'
import { useProposalLookups } from '../proposals/lookups.ts'
import { OriginLink, originText, PendingProposalCard, ProcessedProposalCard, TYPE_KEYS } from '../proposals/ProposalCard.tsx'
import {
  chunks, confirmBatches, confirmItem, FLAG_KEYS, isReadonlyKind, overlapsOf, prepareConfirmation, proposalTitle, summarizeOutcomes,
  type Decision, type Failure, type PlannedItem, type SkippedItem,
} from '../proposals/proposal-model.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 标记在每次列出时现算（D21）：任务、项目、时间块变了（归档、删除、新的重叠）都要重新列。 */
const LIST_KINDS: readonly VersionKind[] = ['proposals', 'tasks', 'projects', 'blocks', 'entries']
/** 确认后变化的数据：建议本身和它创建的对象。 */
const CONFIRM_KINDS = ['proposals', 'tasks', 'blocks', 'entries'] as const

/** 创建出来的一项：标题和可以打开的对象（确认结果里最后一项是这条建议自己的对象，前面可能是先建的依赖任务）。 */
interface CreatedItem {
  id: Id
  kind: ProposalView['proposal']['kind']
  title: string
  open: { type: 'task' | 'block' | 'entry' | 'session'; id: Id } | null
}

/**
 * 确认结果的汇总（P-03「失败时说明已成功和未成功的部分」）：已创建的逐条列出、可以打开，没创建的写明原因；
 * 整个请求失败、没有逐条结果时只说明原因，不报任何「已创建」，以重新读到的列表为准。
 */
type Summary =
  | { kind: 'result'; created: CreatedItem[]; notCreated: number; failures: Array<{ id: Id; kind: ProposalView['proposal']['kind']; title: string; reason: string }> }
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
 * 同一位置的那一条（排在最后的处理掉了就是新的最后一条）本身；列表空了交给页面标题。
 */
function recoverFocus(anchor: FocusAnchor, root: HTMLElement): HTMLElement | null {
  const cards = [...root.querySelectorAll<HTMLElement>(CARD)]
  const same = anchor.id === null ? undefined : cards.find(card => card.getAttribute('data-proposal-id') === anchor.id)
  if (same !== undefined) return same
  const next = cards.at(Math.min(anchor.index, cards.length - 1))
  if (next !== undefined) return next
  return root.querySelector<HTMLElement>('.db-pagehead-title')
}

export function ProposalsPage({ tab }: { tab?: 'pending' | 'processed' | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const section = useRef<HTMLElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const back = useBack()
  const total = useMain(state => state.status?.pendingProposals ?? 0)
  useFocusRecovery(section, focusAnchor, recoverFocus)
  // 标签页跟着地址走（导航、菜单栏、提示条的「查看」、对话记录页都可能带着标签页跳过来），不另存一份。
  const current = tab ?? 'pending'
  const list = useQuery('proposals.list', { tab: current }, LIST_KINDS)
  return (
    <section ref={section} style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHead
        column
        back={back}
        title={t('proposals.title')}
        // 列表处理空了时焦点交给标题（tabIndex -1：可以由程序聚焦，不进 Tab 顺序）。
        titleRef={titleRef}
        after={(
          <Segmented
            mode="tabs"
            label={t('proposals.tabs')}
            value={current}
            items={[
              { value: 'pending', label: t('proposals.tab.pending'), ...(total > 0 ? { count: total } : {}) },
              { value: 'processed', label: t('proposals.tab.processed') },
            ]}
            onChange={(value) => {
              controller.replacePage({ name: 'proposals', tab: value })
            }}
          />
        )}
      />
      <div className="db-page-scroll" data-keep-scroll="proposals">
        <div className="db-proposals db-col">
          {list.error === null ? null : <Notice tone="error">{t('common.loadFailed', { reason: describeError(locale, list.error) })}</Notice>}
          {list.data === null && list.error === null ? <SkeletonRows /> : null}
          {list.data === null
            ? null
            : current === 'pending'
              ? <PendingList key="pending" views={list.data} />
              : <ProcessedList key="processed" views={list.data} />}
        </div>
      </div>
    </section>
  )
}

function ProcessedList({ views }: { views: readonly ProposalView[] }): ReactElement {
  const t = useT()
  const { lookups } = useProposalLookups(views, false)
  if (views.length === 0) {
    return <div style={{ marginTop: 56 }}><EmptyState title={t('proposals.emptyProcessed')} text={t('proposals.emptyProcessedText')} /></div>
  }
  return (
    <ul className="db-prop-group" aria-label={t('proposals.tab.processed')}>
      {views.map(view => <ProcessedProposalCard key={view.proposal.id} view={view} lookups={lookups} />)}
    </ul>
  )
}

function PendingList({ views }: { views: readonly ProposalView[] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { lookups, editor } = useProposalLookups(views, true)
  // 新到的建议不插进正在看的列表（不挪动卡片）：页面打开时就有的才显示，后来的由「有 N 条新的行动建议 · 显示」带进来。
  const [known, setKnown] = useState<ReadonlySet<Id>>(() => new Set(views.map(view => view.proposal.id)))
  const [stop, setStop] = useState<Id | null>(null)
  const [decisions, setDecisions] = useState<Record<Id, Decision>>({})
  const [selected, setSelected] = useState<ReadonlySet<Id>>(new Set())
  const [failures, setFailures] = useState<Record<Id, Failure>>({})
  const [summary, setSummary] = useState<Summary | null>(null)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const pendingViews = views.filter(view => view.proposal.status === 'pending' && known.has(view.proposal.id))
  const held = views.filter(view => view.proposal.status === 'pending' && !known.has(view.proposal.id))
  const stopId = pendingViews.some(view => view.proposal.id === stop) ? stop : (pendingViews[0]?.proposal.id ?? null)
  const chosen = pendingViews.filter(view => selected.has(view.proposal.id))
  const allChosen = pendingViews.length > 0 && chosen.length === pendingViews.length

  const decide = (id: Id, patch: Partial<Decision>): void => {
    setDecisions(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  const titleOf = (id: Id): string => {
    const view = views.find(item => item.proposal.id === id)
    return view === undefined ? id : proposalTitle(t, view, lookups)
  }

  const kindOf = (id: Id): ProposalView['proposal']['kind'] => views.find(item => item.proposal.id === id)?.proposal.kind ?? 'create_task'

  /** 去掉已经处理掉的建议在本页的选择、决定和失败说明。 */
  const forget = (ids: ReadonlySet<Id>): void => {
    if (ids.size === 0) return
    setSelected(prev => new Set([...prev].filter(id => !ids.has(id))))
    setDecisions(prev => without(prev, ids))
    setFailures(prev => without(prev, ids))
    // 汇总里没创建的那几条之后被处理掉（拒绝、确认）时从汇总里去掉，不再说它们「没有创建」；都去掉了就只留下已创建的部分。
    setSummary((prev) => {
      if (prev === null || prev.kind !== 'result') return prev
      const failures = prev.failures.filter(item => !ids.has(item.id))
      const notCreated = Math.max(0, prev.notCreated - (prev.failures.length - failures.length))
      return prev.created.length === 0 && notCreated === 0 ? null : { ...prev, failures, notCreated }
    })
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
    const reasons: Array<{ id: Id; kind: ProposalView['proposal']['kind']; title: string; reason: string }> = []
    for (const outcome of outcomes) {
      if (outcome.ok) {
        created.push({ id: outcome.id, kind: kindOf(outcome.id), title: titleOf(outcome.id), open: outcome.result.at(-1) ?? null })
        continue
      }
      failed[outcome.id] = outcome.overlaps === undefined ? { error: outcome.error } : { error: outcome.error, overlaps: outcome.overlaps }
      reasons.push({ id: outcome.id, kind: kindOf(outcome.id), title: titleOf(outcome.id), reason: describeError(locale, outcome.error) })
    }
    for (const item of skipped) {
      reasons.push({
        id: item.view.proposal.id,
        kind: item.view.proposal.kind,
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
      controller.toast(first.alreadyDone ? t('proposals.alreadyDone') : t(isReadonlyKind(kindOf(first.id)) ? 'proposals.applied' : 'proposals.created', { title: titleOf(first.id) }), 'info', open === undefined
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
    const outcomes: ConfirmOutcome[] = []
    try {
      // 超过一次请求的上限时分批发（审查 #29），块和它依赖的新任务在同一批；各批的结果合起来再一起显示
      for (const batch of confirmBatches(items, MAX_CONFIRM_ITEMS)) {
        const requests = batch.map(item => (item.pulledIn ? { ...requestItem(item.view), onlyWithBlock: true } : requestItem(item.view)))
        outcomes.push(...await controller.api.call('proposals.confirm', { items: requests }))
      }
      applyOutcomes(outcomes, skipped, showSummary)
    } catch (error: unknown) {
      // 某一批的请求整个失败、没有逐条结果：这一批不知道哪些已经建好，不报任何「已创建」，以重新读到的列表为准。
      // 之前几批已经确认的从选择里去掉，免得再点一次时把它们当成还要确认的。
      forget(new Set(outcomes.filter(outcome => outcome.ok).map(outcome => outcome.id)))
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
        title: t(pluralUiKey(locale, 'proposals.rejectSelected.title', ids.length), { count: ids.length }),
        message: t('conversation.rejectAll.message'),
        buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'reject', label: t('proposals.action.reject'), tone: 'danger' }],
        defaultButton: 'cancel',
        cancelButton: 'cancel',
      })
      if (choice !== 'reject') return
    }
    const rejected: Id[] = []
    try {
      // 超过一次请求的上限时分批发（审查 #29）
      for (const batch of chunks(ids, MAX_REJECT_IDS)) {
        await controller.api.call('proposals.reject', { ids: batch })
        rejected.push(...batch)
      }
      forget(new Set(ids))
      controller.bump(['proposals'])
      controller.toast(ids.length === 1 ? t('proposals.rejectedOne') : t('proposals.rejectedMany', { count: ids.length }))
    } catch (error: unknown) {
      // 前几批已经拒绝了：从选择里去掉并刷新列表，失败的那批和之后的留着
      if (rejected.length > 0) {
        forget(new Set(rejected))
        controller.bump(['proposals'])
      }
      controller.toastError(error)
    }
  }

  const rejectConversation = async (view: ProposalView): Promise<void> => {
    const conversationId = view.proposal.originId
    // 只拒绝页面上已经显示的这几条，按 ID 调 proposals.reject。
    // 不用 rejectByConversation：它按对话 ID 拒绝库里全部待确认的，会把还藏在「有新的建议」后面、用户没看过的也一起拒绝。
    const ids = pendingViews
      .filter(item => item.proposal.origin === 'conversation' && item.proposal.originId === conversationId)
      .map(item => item.proposal.id)
    const count = ids.length
    if (count === 0) return
    const choice = await controller.confirm({
      title: t(pluralUiKey(locale, 'conversation.rejectAll.title', count), { count }),
      message: t('conversation.rejectAll.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'reject', label: t('conversation.rejectAll'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'reject') return
    try {
      await controller.api.call('proposals.reject', { ids })
      forget(new Set(ids))
      controller.bump(['proposals'])
      controller.toast(t(pluralUiKey(locale, 'conversation.rejected', count), { count }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  // 按来源分组（同一个对话、复盘、规划的建议放在一起），顺序按第一次出现；组头的时间取这一组最新的建议。
  const groups: Array<{ key: string; first: ProposalView; views: ProposalView[]; at: number }> = []
  for (const view of pendingViews) {
    const key = `${view.proposal.origin}:${view.proposal.originId}`
    const group = groups.find(item => item.key === key)
    if (group === undefined) groups.push({ key, first: view, views: [view], at: view.proposal.createdAt })
    else {
      group.views.push(view)
      group.at = Math.max(group.at, view.proposal.createdAt)
    }
  }
  // 「已选 N 条」里的 N 加粗：先用占位符取到前后两段文字。
  const selectedText = t('proposals.selectedCount', { count: '\u0000' }).split('\u0000')

  return (
    <>
      {/* 汇总放在最前：列表处理空了时空状态不会把它挤到下面去。 */}
      {summary === null ? null : <SummaryBanner summary={summary} onDismiss={() => {
        setSummary(null)
      }}
      />}
      {pendingViews.length === 0 && held.length === 0
        ? (
          <div style={{ marginTop: 56 }}>
            <EmptyState
              title={t('proposals.empty')}
              text={t('proposals.emptyText')}
              action={(
                <Button
                  label={t('proposals.toReviews')}
                  onClick={() => {
                    controller.navigate({ name: 'reviews' })
                  }}
                />
              )}
            />
          </div>
        )
        : (
          <div className="db-batchbar">
            <Checkbox
              checked={allChosen}
              mixed={chosen.length > 0 && !allChosen}
              label={t('proposals.selectAll')}
              disabled={pendingViews.length === 0}
              onChange={(checked) => {
                setSelected(checked ? new Set(pendingViews.map(view => view.proposal.id)) : new Set())
              }}
            />
            <span className="db-batchbar-text">
              {chosen.length === 0 ? t('proposals.selectAll') : <>{selectedText[0]}<b>{chosen.length}</b>{selectedText[1]}</>}
            </span>
            <span style={{ flex: 1 }} />
            <Button
              variant="quiet"
              label={chosen.length === 0 ? t('proposals.rejectSelectedNone') : t('proposals.rejectSelected', { count: chosen.length })}
              disabled={busy || chosen.length === 0}
              onClick={() => {
                run(reject(chosen.map(view => view.proposal.id), true))
              }}
            />
            <Button
              variant="primary"
              label={chosen.length === 0 ? t('proposals.confirmSelectedNone') : t('proposals.confirmSelected', { count: chosen.length })}
              disabled={busy || chosen.length === 0}
              onClick={confirmChosen}
            />
          </div>
        )}
      <div className="db-arrival" role="status" aria-live="polite">
        {held.length === 0
          ? null
          : (
            <button
              type="button"
              className="db-btn db-btn-sm"
              data-fk="arrived"
              onClick={() => {
                setKnown(new Set(views.map(view => view.proposal.id)))
              }}
            >
              <Sparkle className="db-icon-12" />
              {t(pluralUiKey(locale, 'proposals.arrivedShow', held.length), { count: held.length })}
            </button>
          )}
      </div>
      {groups.map(group => (
        <section key={group.key} className="db-prop-group" aria-label={originText(t, group.first)}>
          <div className="db-prop-group-head">
            <AiMark />
            <OriginLink view={group.first} />
            <span>{dateTimeLabel(group.at, tz, today)}</span>
            {group.first.proposal.origin === 'conversation'
              ? (
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('proposals.rejectGroup')}
                  disabled={busy}
                  onClick={() => {
                    run(rejectConversation(group.first))
                  }}
                />
              )
              : null}
          </div>
          <ul>
            {group.views.map((view) => {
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
                  tabStop={id === stopId}
                  onStop={() => {
                    setStop(id)
                  }}
                  onConfirm={() => {
                    confirmOne(view)
                  }}
                  onReject={() => {
                    run(reject([id], false))
                  }}
                  onEdited={() => {
                    resetChoices(id)
                  }}
                />
              )
            })}
          </ul>
        </section>
      ))}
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
    text = t('proposals.resultAll', { created: summary.created.length })
    ok = true
  } else text = t('proposals.resultTitle', { created: summary.created.length, failed: summary.notCreated })
  return (
    <section className="db-result" role={ok ? 'status' : 'alert'} aria-label={t('proposals.resultLabel')} data-testid="confirm-summary">
      <div className="db-result-head">
        {text}
        <Button iconOnly size="sm" icon="close" label={t('common.dismiss')} onClick={onDismiss} />
      </div>
      {summary.kind === 'result' && summary.created.length > 0
        ? (
          <ul aria-label={t('proposals.result.createdList')}>
            {summary.created.map(item => (
              <li key={item.id} data-result="created">
                <Icon name="check" />
                <span>{t('proposals.itemLabel', { kind: t(TYPE_KEYS[item.kind]), title: item.title })}</span>
                {item.open === null
                  ? <span />
                  : (
                    <Button
                      size="sm"
                      variant="quiet"
                      label={t('proposals.resultOpen')}
                      onClick={() => {
                        const target = item.open
                        if (target !== null) run(openCreated(controller, target))
                      }}
                    />
                  )}
              </li>
            ))}
          </ul>
        )
        : null}
      {summary.kind === 'result' && summary.failures.length > 0
        ? (
          <ul aria-label={t('proposals.result.failedList')}>
            {summary.failures.map(item => (
              <li key={item.id} data-result="failed" data-failed="">
                <Icon name="warning" />
                <span>
                  {t('proposals.itemLabel', { kind: t(TYPE_KEYS[item.kind]), title: item.title })}
                  <br />
                  <span className="db-result-why">{item.reason}</span>
                </span>
                <span />
              </li>
            ))}
          </ul>
        )
        : null}
    </section>
  )
}
