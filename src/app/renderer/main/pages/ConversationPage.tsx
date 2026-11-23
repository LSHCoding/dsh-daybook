// 对话记录页（需求 X-06、X-05、A-07，design-spec 10.3）：范围、开始时间、方式、模型、dsh 会话；开对话时的材料快照，
// 每条来源按现在的数据标出「未变 / 已修改 / 来源已删除」（AT-19 的同一套比对），以及排除、未覆盖的条目；
// 它产生的行动建议和保存的记录；「在 dsh 里打开」（所属 profile 不在线时说明属于哪个 profile、会话 ID 和开始时间）；
// 写明「对话内容未经来源校验」（Q8）；停止 / 恢复共享范围和「允许读取对话开始后新增的材料」（SEC-08）；
// 删除时可以一起拒绝它产生的待确认建议（需求覆盖审查 14）。
// 没开成（starting）、结果不明（unknown）的记录按 10.3 第 7 步给出重试、放弃、在 dsh 中查看。
// 对话正文由 dsh 保存，这里不复制（X-06）。

import { useState, type ReactElement } from 'react'
import { materialTypeName, tCommon } from '../../../../shared/i18n/common.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { ConversationDetail, ConversationSummary, MaterialRef, MaterialSnapshot, MaterialType, SourceStatus, UiPage } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { conversationState, type ConversationState } from '../ai/conversation-state.ts'
import { ConversationMarkers } from '../ai/ConversationRow.tsx'
import { RefList, refText, statsText } from '../ai/PreviewPanel.tsx'
import { openSource } from '../ai/sources.ts'
import type { CoachRequest, VersionKind } from '../controller.ts'
import { EntryList } from '../EntryList.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { useProposalLookups } from '../proposals/lookups.ts'
import { ProposalSummaryRow } from '../proposals/ProposalCard.tsx'

/** 来源的状态按现在的数据比对：记录、任务、时间块、会话、项目变了都要重读；建议、保存的记录也在这一页。 */
const DETAIL_KINDS: readonly VersionKind[] = ['conversations', 'proposals', 'entries', 'tasks', 'projects', 'blocks', 'sessions']
const TYPE_ORDER: readonly MaterialType[] = ['project', 'task', 'block', 'session', 'entry']

const MODE_KEYS: Record<ConversationSummary['mode'], UiKey> = {
  'materials': 'conversation.mode.materials',
  'scope-only': 'conversation.mode.scopeOnly',
  'unscoped': 'conversation.mode.unscoped',
}

export function ConversationPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const detail = useQuery('conversations.get', { id }, DETAIL_KINDS)
  if (detail.data === null) {
    return (
      <div className="db-page db-page-padded">
        {detail.error === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
      </div>
    )
  }
  return <ConversationView detail={detail.data} />
}

/** 对话记录所在的页面：任务、项目；未附加范围的会话没有，回到待确认页（它的建议在那里）。 */
function homeOf(summary: ConversationSummary): UiPage {
  if (summary.taskId !== null) return { name: 'task', id: summary.taskId }
  if (summary.projectId !== null) return { name: 'project', id: summary.projectId }
  return { name: 'proposals' }
}

/** 「重试」用的范围：优先取快照里的范围（任务或项目，10.1），没有快照时按记录上的任务、项目。 */
function retryScope(detail: ConversationDetail): CoachRequest['scope'] | null {
  const scope = detail.snapshot?.scope
  if (scope?.kind === 'task' || scope?.kind === 'project') return scope
  if (detail.summary.taskId !== null) return { kind: 'task', taskId: detail.summary.taskId }
  if (detail.summary.projectId !== null) return { kind: 'project', projectId: detail.summary.projectId }
  return null
}

function ConversationView({ detail }: { detail: ConversationDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const hosts = useMain(state => state.status?.hosts)
  const starts = useMain(state => state.coachStarts)
  const { summary } = detail
  const state = conversationState(summary, starts)
  const pending = detail.proposals.filter(view => view.proposal.status === 'pending').length
  // 「在 dsh 里打开」发给对话所属的 profile（需求覆盖审查 18）：它不在线时不发给别的 profile，改为说明怎样自己找。
  const profileOnline = summary.hostProfile === null
    ? (hosts?.length ?? 0) > 0
    : (hosts ?? []).some(host => host.profile === summary.hostProfile)
  const elsewhere = summary.dshSessionId !== null && !profileOnline ? controller.conversationElsewhere(summary) : null

  const remove = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('conversation.delete.title'),
      message: pending > 0 ? t('conversation.delete.messagePending', { count: pending }) : t('conversation.delete.message'),
      buttons: pending > 0
        ? [
          { id: 'cancel', label: t('common.cancel') },
          { id: 'keep', label: t('conversation.delete.keepProposals', { count: pending }) },
          { id: 'reject', label: t('conversation.delete.rejectProposals', { count: pending }), tone: 'danger' },
        ]
        : [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice === 'cancel') return
    try {
      await controller.api.call('conversations.remove', { id: summary.id, rejectPending: choice === 'reject' })
      controller.bump(['conversations', 'proposals', 'entries'])
      controller.toast(choice === 'reject' ? t('conversation.deletedRejected', { count: pending }) : t('conversation.deleted'))
      controller.navigate(homeOf(summary))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-conversation" aria-labelledby="db-conversation-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-conversation-title">{t('conversation.heading', { scope: summary.scopeLabel })}</h1>
          <ConversationMarkers summary={summary} />
          <span className="db-spacer" />
          {summary.dshSessionId === null || elsewhere !== null
            ? null
            : (
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  run(controller.openConversationInDsh(summary.id, summary))
                }}
              >
                {t('conversation.openInDsh')}
              </button>
            )}
          <button
            type="button"
            className="db-button db-button-danger"
            onClick={() => {
              run(remove())
            }}
          >
            {t('conversation.delete')}
          </button>
        </div>
        <StatePanel detail={detail} state={state} />
        <p className="db-notice" role="note">{t('conversation.unchecked')}</p>
        {elsewhere === null ? null : <p className="db-notice" role="note" data-testid="conversation-elsewhere">{elsewhere}</p>}
        <dl className="db-facts">
          <div>
            <dt>{t('conversation.startedAt')}</dt>
            <dd>{dateTimeLabel(summary.startedAt, tz, today)}</dd>
          </div>
          <div>
            <dt>{t('conversation.scope')}</dt>
            <dd>
              {summary.taskId === null && summary.projectId === null
                ? summary.scopeLabel
                : (
                  <button
                    type="button"
                    className="db-link"
                    onClick={() => {
                      controller.navigate(homeOf(summary))
                    }}
                  >
                    {summary.scopeLabel}
                  </button>
                )}
            </dd>
          </div>
          <div>
            <dt>{t('conversation.mode')}</dt>
            <dd>{t(MODE_KEYS[summary.mode])}</dd>
          </div>
          <div>
            <dt>{t('conversation.model')}</dt>
            <dd>{summary.model === null ? t('conversation.unrecorded') : summary.model.name}</dd>
          </div>
          <div>
            <dt>{t('conversation.profile')}</dt>
            <dd>{summary.hostProfile ?? t('conversation.unrecorded')}</dd>
          </div>
          <div>
            <dt>{t('conversation.session')}</dt>
            <dd className="db-break">{summary.dshSessionId ?? t('conversation.noSession')}</dd>
          </div>
          {detail.openingQuestion === ''
            ? null
            : (
              <div className="db-facts-wide">
                <dt>{t('conversation.question')}</dt>
                <dd className="db-prewrap">{detail.openingQuestion}</dd>
              </div>
            )}
        </dl>
        {summary.mode !== 'unscoped' && state === 'active' ? <SharingSection summary={summary} /> : null}
        {detail.snapshot === null
          ? <NoSnapshotSection sources={detail.sources} />
          : <SnapshotSection detail={detail} snapshot={detail.snapshot} />}
        <section className="db-section" aria-labelledby="db-conversation-proposals">
          <div className="db-section-head">
            <h2 className="db-section-title" id="db-conversation-proposals">{t('conversation.proposals', { count: detail.proposals.length })}</h2>
            {pending > 0 ? <RejectAllButton conversationId={summary.id} count={pending} /> : null}
          </div>
          {detail.proposals.length === 0 ? <p className="db-empty db-empty-small">{t('conversation.proposalsEmpty')}</p> : <ProposalRows detail={detail} />}
        </section>
        <section className="db-section" aria-labelledby="db-conversation-entries">
          <h2 className="db-section-title" id="db-conversation-entries">{t('conversation.savedEntries', { count: detail.savedEntries.length })}</h2>
          <EntryList entries={detail.savedEntries} showTarget emptyText={t('conversation.savedEntriesEmpty')} />
        </section>
      </section>
    </div>
  )
}

/** 没开成、正在开、结果不明的说明和下一步（10.3 第 7 步）。正常的对话不显示。 */
function StatePanel({ detail, state }: { detail: ConversationDetail; state: ConversationState }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const { summary } = detail
  if (state === 'active') return null
  if (state === 'starting') return <p className="db-notice" role="status" data-state="starting">{t('conversation.startingNote')}</p>

  const retry = (): void => {
    const scope = retryScope(detail)
    if (scope === null) return
    const request: CoachRequest = {
      scope,
      label: summary.scopeLabel,
      question: detail.openingQuestion,
      replaces: { id: summary.id, bound: summary.dshSessionId !== null },
    }
    // 原来那次的排除项一起带上，重试发出的材料和上次一样（按现在的数据重新收集，X-01 边界）。
    const excluded = detail.snapshot?.excluded.map(ref => ref.id) ?? []
    if (excluded.length > 0) request.exclusions = excluded
    controller.openCoach(request)
  }

  const giveUp = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('conversation.giveUp.title'),
      message: t('conversation.giveUp.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'giveUp', label: t('conversation.giveUp'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'giveUp') return
    try {
      await controller.api.call('conversations.remove', { id: summary.id, rejectPending: false })
      controller.bump(['conversations', 'proposals'])
      controller.toast(t('conversation.gaveUp'))
      controller.navigate(homeOf(summary))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  if (state === 'unknown') {
    return (
      <div className="db-notice db-notice-warn" role="alert" data-state="unknown">
        <p>{t('conversation.unknownNote')}</p>
        {summary.dshSessionId === null
          ? null
          : (
            <div className="db-row">
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  run(controller.openConversationInDsh(summary.id, summary))
                }}
              >
                {t('conversation.viewInDsh')}
              </button>
            </div>
          )}
      </div>
    )
  }
  return (
    <div className="db-notice db-notice-warn" role="alert" data-state="failed">
      <p>{t('conversation.failedNote')}</p>
      <div className="db-row">
        {retryScope(detail) === null
          ? null
          : <button type="button" className="db-button db-button-primary" onClick={retry}>{t('conversation.retry')}</button>}
        <button
          type="button"
          className="db-button"
          onClick={() => {
            run(giveUp())
          }}
        >
          {t('conversation.giveUp')}
        </button>
        {summary.dshSessionId === null
          ? null
          : (
            <button
              type="button"
              className="db-button"
              onClick={() => {
                run(controller.openConversationInDsh(summary.id, summary))
              }}
            >
              {t('conversation.viewInDsh')}
            </button>
          )}
      </div>
    </div>
  )
}

/**
 * 停止 / 恢复共享范围，和「允许读取对话开始后新增的材料」（审查 SEC-08、D15）：停止后这段 dsh 会话里的 daybook 工具
 * 按未附加范围处理，只能看到标题；新增材料的开关默认关闭，只在共享时有意义。都可以随时改回来，不需要确认。
 */
function SharingSection({ summary }: { summary: ConversationSummary }): ReactElement {
  const controller = useController()
  const t = useT()
  const [busy, setBusy] = useState(false)

  const update = async (sharing: boolean, includeNewMaterial?: boolean): Promise<void> => {
    setBusy(true)
    try {
      await controller.api.call('conversations.setSharing', includeNewMaterial === undefined
        ? { id: summary.id, sharing }
        : { id: summary.id, sharing, includeNewMaterial })
      controller.bump(['conversations'])
      let message: string
      if (includeNewMaterial !== undefined) message = includeNewMaterial ? t('conversation.includeNew.on') : t('conversation.includeNew.off')
      else message = sharing ? t('conversation.sharing.resumed') : t('conversation.sharing.stopped')
      controller.toast(message)
    } catch (error: unknown) {
      controller.toastError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="db-section" aria-labelledby="db-conversation-sharing">
      <h2 className="db-section-title" id="db-conversation-sharing">{t('conversation.sharing')}</h2>
      {/* 停止共享时用警告块（警告色的边框和底色、正文颜色的字）：整句警告色的字在浅色主题里读不清。 */}
      <p className={summary.sharing ? undefined : 'db-notice db-notice-warn'}>{summary.sharing ? t('conversation.sharing.on') : t('conversation.sharing.off')}</p>
      <div className="db-row">
        <button
          type="button"
          className="db-button"
          disabled={busy}
          onClick={() => {
            run(update(!summary.sharing))
          }}
        >
          {summary.sharing ? t('conversation.sharing.stop') : t('conversation.sharing.resume')}
        </button>
      </div>
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={summary.includeNewMaterial}
          disabled={busy || !summary.sharing}
          onChange={(event) => {
            run(update(summary.sharing, event.target.checked))
          }}
        />
        {t('conversation.includeNew')}
      </label>
      <p className="db-field-hint">{t('conversation.includeNew.hint')}</p>
    </section>
  )
}

const STATUS_KEYS: Record<SourceStatus, UiKey | null> = { ok: 'conversation.source.ok', modified: null, deleted: null }

function StatusChip({ status }: { status: SourceStatus }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const key = STATUS_KEYS[status]
  let text: string
  if (key !== null) text = t(key)
  else text = tCommon(locale, status === 'modified' ? 'sourceStatus.modified' : 'sourceStatus.deleted')
  return <span className={`db-marker${status === 'ok' ? '' : ' db-marker-warn'}`} data-status={status}>{text}</span>
}

/**
 * 没有材料快照的对话。快照读不出来（导出文件恢复来的异常快照）时，工具读过、现在已删除的来源仍在 detail.sources 里：
 * 删除确认框按它们算引用，这里要列出来，不然确认框说有引用、页面上却看不到「来源已删除」。
 */
function NoSnapshotSection({ sources }: { sources: ConversationDetail['sources'] }): ReactElement {
  const t = useT()
  return (
    <>
      <p className="db-muted">{t('conversation.noSnapshot')}</p>
      <ReturnedSources sources={sources} />
    </>
  )
}

/** 工具读过、现已删除的来源：它们不是开对话时发送的，有没有快照都单独列一组。 */
function ReturnedSources({ sources }: { sources: ConversationDetail['sources'] }): ReactElement | null {
  const t = useT()
  if (sources.length === 0) return null
  return (
    <section className="db-section" aria-labelledby="db-conversation-returned">
      <h2 className="db-section-title" id="db-conversation-returned">{t('conversation.sources.returned', { count: sources.length })}</h2>
      <SourceGroups sources={sources} />
    </section>
  )
}

/** 按类型分组列出来源：每条标现在的状态，还在的能点开到原文，已删除的只剩 ID（来源已删除），不能点。 */
function SourceGroups({ sources }: { sources: ConversationDetail['sources'] }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const groups = TYPE_ORDER
    .map(type => ({ type, items: sources.filter(source => source.ref.type === type) }))
    .filter(group => group.items.length > 0)
  return (
    <>
      {groups.length === 0 ? <p className="db-empty db-empty-small">{t('conversation.sources.empty')}</p> : null}
      {groups.map(group => (
        <div key={group.type} className="db-source-group">
          <h3 className="db-subtitle">{t('conversation.sources.group', { name: materialTypeName(locale, group.type), count: group.items.length })}</h3>
          <ul className="db-rows db-source-list" aria-label={materialTypeName(locale, group.type)}>
            {group.items.map(({ ref, status }) => (
              <li key={`${ref.type}:${ref.id}`} className="db-source-row" data-status={status}>
                <SourceLink sourceRef={ref} deleted={status === 'deleted'} onOpen={() => {
                  run(openSource(controller, ref.type, ref.id))
                }}
                />
                <StatusChip status={status} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  )
}

/**
 * 材料快照（X-02、D19）：快照只存引用，记录不带正文，所以每条显示类型和时间（任务、项目带标题），点开到原文所在页面；
 * 已删除的只剩 ID，如实标「来源已删除」，不能点。另列被排除、被截取（未覆盖）的条目和程序统计。
 */
function SnapshotSection({ detail, snapshot }: { detail: ConversationDetail; snapshot: MaterialSnapshot }): ReactElement {
  const t = useT()
  const locale = useLocale()
  // detail.sources 里除了快照条目，还有工具读过、现已删除的来源（可能是开对话之后才写的记录）。
  // 标题和主列表只算快照条目：把它们算进去的话，删掉一条记录，「发送的材料」的条数反而变多。
  const snapshotIds = new Set(snapshot.items.map(ref => ref.id))
  const sent = detail.sources.filter(source => snapshotIds.has(source.ref.id))
  const returned = detail.sources.filter(source => !snapshotIds.has(source.ref.id))
  const title = detail.summary.mode === 'scope-only'
    ? t('conversation.sources.scopeOnly', { count: sent.length })
    : t('conversation.sources.sent', { count: sent.length })
  return (
    <>
      <section className="db-section" aria-labelledby="db-conversation-sources">
        <h2 className="db-section-title" id="db-conversation-sources">{title}</h2>
        <p className="db-field-hint">{t('conversation.sources.hint')}</p>
        <SourceGroups sources={sent} />
        <div className="db-source-coverage">
          {/* 排除、截取各自有条目时才列出（X-01「明确列出未覆盖的条目」），0 条不占一行。 */}
          {snapshot.excluded.length === 0
            ? null
            : <RefList refs={snapshot.excluded} label={t('conversation.excludedList')} summary={t('conversation.excluded', { count: snapshot.excluded.length })} />}
          {snapshot.truncated.length === 0
            ? null
            : (
              <RefList
                refs={snapshot.truncated}
                label={t('conversation.truncatedList')}
                summary={t('conversation.truncated', { count: snapshot.truncated.length })}
              />
            )}
          <p className="db-muted">{t('conversation.stats', { stats: statsText(t, locale, snapshot.stats) })}</p>
          <p className="db-muted">{t('conversation.budget', { estimated: tokenText(snapshot.budget.estimated), limit: tokenText(snapshot.budget.limit) })}</p>
        </div>
      </section>
      <ReturnedSources sources={returned} />
    </>
  )
}

function SourceLink({ sourceRef, deleted, onOpen }: { sourceRef: MaterialRef; deleted: boolean; onOpen: () => void }): ReactElement {
  const locale = useLocale()
  const text = refText(locale, sourceRef)
  if (deleted) return <span className="db-muted">{text}</span>
  return <button type="button" className="db-link" onClick={onOpen}>{text}</button>
}

function ProposalRows({ detail }: { detail: ConversationDetail }): ReactElement {
  const { lookups } = useProposalLookups(detail.proposals, true)
  return (
    <ul className="db-rows">
      {detail.proposals.map(view => <ProposalSummaryRow key={view.proposal.id} view={view} lookups={lookups} />)}
    </ul>
  )
}

/** 「拒绝此对话的全部建议」（审查 SEC-13）：先确认，拒绝不产生任何写入。 */
function RejectAllButton({ conversationId, count }: { conversationId: string; count: number }): ReactElement {
  const controller = useController()
  const t = useT()
  const rejectAll = async (): Promise<void> => {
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
      controller.bump(['proposals', 'conversations'])
      controller.toast(t('conversation.rejected', { count: result.rejected }))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }
  return (
    <button
      type="button"
      className="db-button"
      onClick={() => {
        run(rejectAll())
      }}
    >
      {t('conversation.rejectAllCount', { count })}
    </button>
  )
}
