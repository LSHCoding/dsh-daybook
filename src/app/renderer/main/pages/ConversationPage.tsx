// 对话记录页（需求 X-06、X-05、A-07，design-spec 10.3；V0.1.2 spec 5.13）：阅读页，一根 680 的栏。
// 页头：「‹ 返回」或所属项目的面包屑，右边「在 dsh 里打开」和「⋯」（删除对话记录…）；大标题「对话 · 范围」，元信息一行（状态标记、开始时间、
// 发送了 N 条材料、「详情」浮层：方式、模型、profile、dsh 会话）；「经过」按一轮一轮往下：你的开场问题（纸面原样）、它提出的行动建议
// （待确认的拼成一块 AI 浅底，已处理的回到中性外观）、你保存的记录；附加的范围（停止 / 恢复共享、允许读取新增材料，SEC-08）；
// 发送的材料（按类型折叠，每条按现在的数据标出「未变 / 已修改 / 来源已删除」，AT-19 的同一套比对）以及排除、未覆盖的条目。
// 没开成（starting）、结果不明（unknown）的记录按 10.3 第 7 步给出重试、放弃、在 dsh 里查看。
// 对话正文由 dsh 保存，这里不复制（X-06）：「经过」只写 daybook 知道的几轮，dsh 里的回复只放一块说明，写明未经来源校验（Q8）。

import { useId, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { formatDuration, materialTypeName, tCommon } from '../../../../shared/i18n/common.ts'
import { formatLocalTime, localDateOf } from '../../../../shared/time.ts'
import type {
  ConversationDetail, ConversationSummary, EntryView, MaterialRef, MaterialSnapshot, MaterialType, ProposalView, SourceStatus, UiPage,
} from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { run } from '../../api.ts'
import { colorClass, dateTimeLabel, datedRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { ActivityRounds, type ActivityRound } from '../../ui/ActivityRounds.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { ChoiceList } from '../../ui/ChoiceList.tsx'
import { ContextMenu, type MenuRect } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { ImpactList, type ImpactRow } from '../../ui/ImpactList.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { agentNameOf, conversationScopeName, conversationState, isFromToday, type ConversationState } from '../ai/conversation-state.ts'
import { ConversationMarkers, OpenInDshButton } from '../ai/ConversationRow.tsx'
import { RefList, refText } from '../ai/PreviewPanel.tsx'
import { openSource } from '../ai/sources.ts'
import type { CoachRequest, VersionKind } from '../controller.ts'
import { EntryList } from '../EntryList.tsx'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import { useProposalLookups } from '../proposals/lookups.ts'
import { ProposalSummaryRow } from '../proposals/ProposalCard.tsx'
import { ProjectIcon } from '../project/ProjectIcon.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 来源的状态按现在的数据比对：记录、任务、时间块、会话、项目变了都要重读；建议、保存的记录也在这一页。 */
const DETAIL_KINDS: readonly VersionKind[] = ['conversations', 'proposals', 'entries', 'tasks', 'projects', 'blocks', 'sessions']
const TYPE_ORDER: readonly MaterialType[] = ['project', 'task', 'block', 'session', 'entry']

export function ConversationPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const controller = useController()
  const back = useBack()
  const detail = useQuery('conversations.get', { id }, DETAIL_KINDS)
  // 记录已经删除（本页删除、放弃，或别处删了）时，useQuery 会保留同一组参数的旧结果：不能因为还有旧数据就继续显示整页旧内容。
  const gone = detail.error?.code === 'daybook/not-found'
  if (detail.data === null || gone) {
    return (
      <>
        <PageHead column="doc" back={back} crumb={<UnscopedCrumb />} />
        <div className="db-page-scroll">
          <div className="db-col db-col-doc">
            {detail.error === null
              ? (
                <div className="db-coach-loading" aria-busy="true">
                  <p className="db-live-region" role="status">{t('coach.c.loading')}</p>
                  <div className="db-review-head">
                    <Skeleton width="52%" height={26} style={{ margin: '6px 0' }} />
                    <Skeleton width={260} height={12} />
                  </div>
                  <div className="db-coach-skel">
                    {[0, 1, 2].map(index => (
                      <div key={index} className="db-coach-skel-row">
                        <Skeleton width={36} height={12} />
                        <Skeleton width={12} height={12} />
                        <div style={{ display: 'grid', gap: 8 }}>
                          <Skeleton width={[120, 96, 140][index] ?? 120} height={12} />
                          <Skeleton width={['86%', '72%', '64%'][index] ?? '80%'} height={40} ai={index === 1} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )
              : gone
                ? (
                  <EmptyState
                    icon={<ProjectIcon name="chat" className="db-icon-20" />}
                    title={t('coach.c.gone.title')}
                    text={t('coach.c.gone.text')}
                    action={(
                      <Button
                        label={t('coach.c.gone.action')}
                        onClick={() => {
                          controller.navigate({ name: 'proposals' })
                        }}
                      />
                    )}
                  />
                )
                : (
                  <div className="db-inline-error" role="alert" style={{ marginTop: 8 }}>
                    <Icon name="warning" />
                    <span>{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</span>
                    <Button size="sm" label={t('common.reload')} onClick={detail.reload} />
                  </div>
                )}
          </div>
        </div>
      </>
    )
  }
  return <ConversationView detail={detail.data} />
}

/** 还不知道对话所属的项目时（读取中、读取失败、记录已删）的页头面包屑。 */
function UnscopedCrumb(): ReactElement {
  const t = useT()
  return (
    <>
      <ProjectIcon name="chat" className="db-icon-12" />
      <span>{t('coach.c.crumbUnscoped')}</span>
    </>
  )
}

/**
 * 对话的「家」：任务范围的回任务页；任务已删除（快照里这个任务的来源状态是已删除）时回项目页（删除任务时项目补进了
 * 对话的 project_id），没有项目时回收件箱（那里列出这类对话，审查 #39）。
 */
function homeOf(detail: ConversationDetail): UiPage {
  const { summary } = detail
  const taskGone = summary.taskId !== null
    && detail.sources.some(source => source.ref.type === 'task' && source.ref.id === summary.taskId && source.status === 'deleted')
  if (summary.taskId !== null && !taskGone) return { name: 'task', id: summary.taskId }
  if (summary.projectId !== null) return { name: 'project', id: summary.projectId }
  return taskGone ? { name: 'inbox' } : { name: 'proposals' }
}

/**
 * 删除、放弃对话记录之后离开这一页。任务还在的：有返回栈就返回；否则落到任务所属的项目页再开任务详情。任务已删除的按 homeOf 去项目页或收件箱。
 * 不能直接 navigate({ name: 'task' })：任务现在只是一个 Sheet，它只会在当前页上叠一层，页面仍停在已经删除的记录上。
 */
function leaveConversation(controller: ReturnType<typeof useController>, detail: ConversationDetail): void {
  const home = homeOf(detail)
  if (home.name === 'task') {
    if (controller.state.back.length > 0) controller.goBack()
    else run(controller.showTask(home.id, true))
    return
  }
  controller.navigate(home)
}

/** 「重试」用的范围：优先取快照里的范围（任务或项目，10.1），没有快照时按记录上的任务、项目。 */
function retryScope(detail: ConversationDetail): CoachRequest['scope'] | null {
  const scope = detail.snapshot?.scope
  if (scope?.kind === 'task' || scope?.kind === 'project') return scope
  if (detail.summary.taskId !== null) return { kind: 'task', taskId: detail.summary.taskId }
  if (detail.summary.projectId !== null) return { kind: 'project', projectId: detail.summary.projectId }
  return null
}

/** 范围对象的名字：取快照里那个任务或项目的标题；取不到（被排除或快照缺失）时由调用方退回 scopeLabel。 */
function retryScopeName(detail: ConversationDetail, scope: CoachRequest['scope']): string | null {
  const id = scope.kind === 'task' ? scope.taskId : scope.projectId
  if (detail.snapshot === null) return null
  const ref = [...detail.snapshot.items, ...detail.snapshot.excluded].find(item => item.id === id && item.title !== undefined)
  return ref?.title ?? null
}

/** 把文案里的 {session}、{time} 各包进一个不断行的 span（Chrome 会在「12-」的连字符后断行，只换空格不够）。 */
function nowrapParts(text: (vars: Record<string, string>) => string, vars: Record<string, string>): ReactNode {
  const keys = Object.keys(vars)
  const marked = text(Object.fromEntries(keys.map(key => [key, `@@${key}@@`])))
  return marked.split(/(@@\w+@@)/).map((part, index) => {
    const key = /^@@(\w+)@@$/.exec(part)?.[1]
    return key === undefined ? part : <span key={index} className="db-coach-nowrap">{vars[key]}</span>
  })
}

function ConversationView({ detail }: { detail: ConversationDetail }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const hosts = useMain(state => state.status?.hosts)
  const starts = useMain(state => state.coachStarts)
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const { summary } = detail
  const state = conversationState(summary, starts)
  const pending = detail.proposals.filter(view => view.proposal.status === 'pending').length
  const [menu, setMenu] = useState<MenuRect | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const moreButton = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  // 「在 dsh 里打开」发给对话所属的 profile（需求覆盖审查 18）：它不在线时不发给别的 profile，改为说明怎样自己找。
  const profileOnline = summary.hostProfile === null
    ? (hosts?.length ?? 0) > 0
    : (hosts ?? []).some(host => host.profile === summary.hostProfile)
  // 外部 Agent（MCP）的记录：会话 ID 是 mcp:<agent>:<日期>，不是 dsh 会话，没有「在 dsh 里打开」，也谈不上 profile 不在线
  const agentName = agentNameOf(summary, locale)
  const elsewhere = summary.dshSessionId !== null && agentName === null && !profileOnline && (hosts?.length ?? 0) > 0
  const project = projects.data?.find(item => item.id === summary.projectId)
  const sent = detail.snapshot === null ? 0 : detail.snapshot.items.length
  let modeMeta = ''
  if (summary.mode === 'materials') {
    modeMeta = t(pluralUiKey(locale, state === 'active' ? 'coach.c.meta.sent' : state === 'unknown' ? 'coach.c.meta.maybeSent' : 'coach.c.meta.prepared', sent), { n: sent })
  }
  const startedText = dateTimeLabel(summary.startedAt, tz, today)

  const crumb = summary.projectId === null || project === undefined
    ? <UnscopedCrumb />
    : (
      <Tooltip text={t('coach.c.toProject', { p: project.name })}>
        <button
          type="button"
          className={`db-btn db-btn-quiet db-coach-crumb ${colorClass(project.color)}`}
          onClick={() => {
            controller.navigate({ name: 'project', id: project.id })
          }}
        >
          <span className="db-dot" aria-hidden="true" />
          <span className="db-truncate">{project.name}</span>
        </button>
      </Tooltip>
    )

  const goHome = (): void => {
    setDetailsOpen(false)
    controller.navigate(homeOf(detail))
  }

  return (
    <>
      <PageHead
        column="doc"
        back={back}
        crumb={crumb}
        actions={(
          <>
            {summary.dshSessionId === null || elsewhere || agentName !== null ? null : <OpenInDshButton conversation={summary} />}
            <Button
              ref={moreButton}
              iconOnly
              icon="more"
              variant="quiet"
              label={t('coach.c.more')}
              aria-haspopup="menu"
              aria-expanded={menu !== null}
              onClick={() => {
                setMenu(menu === null ? moreButton.current?.getBoundingClientRect() ?? null : null)
              }}
            />
            {menu === null
              ? null
              : (
                <ContextMenu
                  anchor={{ rect: menu }}
                  label={t('coach.c.more')}
                  triggerRef={moreButton}
                  onClose={() => {
                    setMenu(null)
                  }}
                  items={[{
                    key: 'delete',
                    label: t('coach.c.deleteMenu'),
                    icon: <Icon name="trash" />,
                    danger: true,
                    onSelect: () => {
                      setDeleting(true)
                    },
                  }]}
                />
              )}
          </>
        )}
      />
      <div className="db-page-scroll">
        <article className={`db-review-doc db-col db-col-doc db-coach-page${state === 'active' ? '' : ` db-coach-page-${state}`}`} aria-labelledby={titleId}>
          <div className="db-review-head db-coach-head">
            <h1 className="db-doc-title" id={titleId}>{t('conversation.heading', { scope: conversationScopeName(summary, locale) })}</h1>
            <div className="db-review-meta">
              <ConversationMarkers summary={summary} />
              <span>{t('coach.c.meta.started', { t: startedText })}</span>
              {modeMeta === '' ? null : <span>{modeMeta}</span>}
              <Popover
                open={detailsOpen}
                onClose={() => {
                  setDetailsOpen(false)
                }}
                label={t('coach.c.details')}
                className="db-meta-pop db-coach-details"
                trigger={(
                  <button
                    type="button"
                    className="db-btn db-btn-quiet db-coach-details-btn"
                    aria-haspopup="dialog"
                    aria-expanded={detailsOpen}
                    onClick={() => {
                      setDetailsOpen(value => !value)
                    }}
                  >
                    <span>{t('coach.c.details')}</span>
                    <Icon name="chevron-down" className="db-icon-12" />
                  </button>
                )}
              >
                <div className="db-popover-title" tabIndex={-1} data-autofocus="">{t('coach.c.details')}</div>
                <dl className="db-meta-list db-coach-facts">
                  <dt>{t('coach.c.f.startedAt')}</dt>
                  <dd>{startedText}</dd>
                  <dt>{t('coach.c.f.scope')}</dt>
                  <dd>
                    {summary.taskId === null && summary.projectId === null
                      ? summary.scopeLabel
                      : <button type="button" className="db-coach-fact-link" onClick={goHome}>{summary.scopeLabel}</button>}
                  </dd>
                  <dt>{t('coach.c.f.mode')}</dt>
                  <dd>{t(isFromToday(summary) ? 'conversation.mode.today' : agentName !== null ? 'conversation.mode.agent' : summary.mode === 'materials' ? 'conversation.mode.materials' : summary.mode === 'scope-only' ? 'conversation.mode.scopeOnly' : 'conversation.mode.unscoped')}</dd>
                  <dt>{t('coach.c.f.model')}</dt>
                  <dd>{summary.model === null ? t('coach.c.f.unrecorded') : summary.model.name}</dd>
                  {agentName === null
                    ? (
                      <>
                        <dt>{t('coach.c.f.profile')}</dt>
                        <dd>{summary.hostProfile ?? t('coach.c.f.unrecorded')}</dd>
                        <dt>{t('coach.c.f.session')}</dt>
                        <dd className="db-coach-mono">{summary.dshSessionId ?? t('coach.c.f.noSession')}</dd>
                      </>
                    )
                    : (
                      <>
                        {/* 会话 ID 的位置写 Agent 名：mcp:<agent>:<日期> 是 daybook 自己拼的键，对用户没有意义 */}
                        <dt>{t('coach.c.f.agent')}</dt>
                        <dd>{agentName}</dd>
                      </>
                    )}
                </dl>
              </Popover>
            </div>
          </div>
          <StatePanel detail={detail} state={state} elsewhere={elsewhere} />
          <RoundsSection detail={detail} state={state} pending={pending} />
          {summary.mode !== 'unscoped' ? <ScopeSection summary={summary} state={state} onHome={goHome} /> : null}
          <MaterialsSection detail={detail} state={state} />
        </article>
      </div>
      {deleting
        ? (
          <DeleteDialog
            detail={detail}
            pending={pending}
            onClose={() => {
              setDeleting(false)
            }}
          />
        )
        : null}
    </>
  )
}

/** 没开成、正在开、结果不明的说明和下一步（10.3 第 7 步）；所属的 profile 不在线时说明属于哪个 profile。正常的对话只在后一种情况下有这一块。 */
interface StatePanelProps {
  detail: ConversationDetail
  state: ConversationState
  elsewhere: boolean
}

function StatePanel({ detail, state, elsewhere }: StatePanelProps): ReactElement | null {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const locale = useLocale()
  const { summary } = detail
  const where = elsewhere && (state === 'active' || state === 'unknown') && summary.hostProfile !== null && summary.dshSessionId !== null
    ? (
      <div data-testid="conversation-elsewhere">
        <Notice role="note">
          {nowrapParts(
            vars => t('coach.c.elsewhere', { profile: summary.hostProfile ?? '', session: vars.session ?? '', time: vars.time ?? '' }),
            { session: summary.dshSessionId, time: dateTimeLabel(summary.startedAt, tz, today) },
          )}
        </Notice>
      </div>
    )
    : null
  const viewInDsh = summary.dshSessionId === null || agentNameOf(summary, locale) !== null
    ? null
    : (
      <Button
        size="sm"
        variant="quiet"
        label={t('coach.viewInDsh')}
        onClick={() => {
          run(controller.openConversationInDsh(summary.id, summary))
        }}
      />
    )

  const retry = (): void => {
    const scope = retryScope(detail)
    if (scope === null) return
    const request: CoachRequest = {
      scope,
      // CoachRequest.label 约定是裸名字（面板自己在后面加类型），不能传带「任务「X」」前缀的 scopeLabel，否则类型重复。
      label: retryScopeName(detail, scope) ?? summary.scopeLabel,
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
      title: t('coach.c.giveUp.title'),
      message: t('coach.c.giveUp.msg'),
      footnote: t('confirm.footnote.delete'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'giveUp', label: t('coach.c.giveUp'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'giveUp') return
    try {
      await controller.api.call('conversations.remove', { id: summary.id, rejectPending: false })
      controller.bump(['conversations', 'proposals'])
      controller.toast(t('coach.c.gaveUp'))
      leaveConversation(controller, detail)
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  if (state === 'active') return where === null ? null : <div className="db-coach-state">{where}</div>
  if (state === 'starting') {
    return (
      <div className="db-coach-state" data-state="starting">
        <Notice role="status" icon={<Icon name="half" />}>{t('coach.c.startingNote')}</Notice>
      </div>
    )
  }
  if (state === 'unknown') {
    return (
      <div className="db-coach-state" data-state="unknown">
        <Notice tone="warn" role="alert" action={viewInDsh === null ? undefined : <>{viewInDsh}</>}>{t('coach.c.unknownNote')}</Notice>
        {where}
      </div>
    )
  }
  return (
    <div className="db-coach-state" data-state="failed">
      <Notice
        tone="warn"
        role="alert"
        title={t('coach.c.failedNote')}
        actions={(
          <>
            {retryScope(detail) === null ? null : <Button size="sm" variant="primary" label={t('coach.c.retry')} onClick={retry} />}
            <Button
              size="sm"
              label={t('coach.c.giveUp')}
              onClick={() => {
                run(giveUp())
              }}
            />
            {viewInDsh}
          </>
        )}
      />
    </div>
  )
}

/** 「经过」：先一块说明（对话正文在 dsh、未经来源校验），再一轮一轮往下。 */
interface RoundsProps {
  detail: ConversationDetail
  state: ConversationState
  pending: number
}

/**
 * 你从这段对话保存的记录被删除（或改到别处）以后的焦点落点（inbox spec E4）：下一条的「编辑」，没有下一条就取上一条的，
 * 一条都不剩时落到「对话轮次」小节标题。落点要在卸载前找：删掉的那一行这时还在文档里，从它出发找相邻的一行。
 */
function savedEntryLanding(row: HTMLElement | null): HTMLElement | null {
  const rows = [...(row?.closest('.db-coach-notes-list')?.querySelectorAll<HTMLElement>('[data-entry]') ?? [])]
  const index = row === null ? -1 : rows.indexOf(row)
  const neighbour = index === -1 ? undefined : rows[index + 1] ?? rows[index - 1]
  return neighbour?.querySelector<HTMLElement>('[data-entry-edit]') ?? document.getElementById('db-coach-rounds-h')
}

function RoundsSection({ detail, state, pending }: RoundsProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { summary } = detail
  const unscoped = summary.mode === 'unscoped'
  const agentName = agentNameOf(summary, locale)
  const propsHead = useRef<HTMLHeadingElement>(null)
  const { lookups, editor } = useProposalLookups(detail.proposals, true)
  const rows: ActivityRound[] = []
  // 同一天只写时分，别的天带日期。
  const clock = (at: number): string => (
    localDateOf(at, tz) === localDateOf(summary.startedAt, tz) ? formatLocalTime(at, tz) : dateTimeLabel(at, tz, today)
  )
  const you = <span className="db-coach-you">{t('coach.c.you')}</span>
  const dsh = <span className="db-coach-you">{agentName ?? t('coach.c.dshSession')}</span>
  const coach = <span className="db-ai-mark"><Sparkle />{t('coach.c.coach')}</span>
  const sentCount = detail.snapshot?.items.length ?? 0
  const excludedCount = detail.snapshot?.excluded.length ?? 0

  // 第一轮：你的开场问题（用户原文，纸面原样）；未附加范围的 dsh 会话没有开场问题，写它是怎么来的。
  if (unscoped) {
    rows.push({
      key: 'start',
      who: { kind: 'dsh', label: dsh },
      time: clock(summary.startedAt),
      mark: <ProjectIcon name="chat" className="db-icon-12" />,
      what: t(isFromToday(summary) ? 'conversation.mode.today' : agentName === null ? 'coach.c.r.unscopedWhat' : 'coach.c.r.agentWhat'),
      body: <p className="db-coach-round-text">{isFromToday(summary) ? t('coach.c.r.todayStart') : agentName === null ? t('coach.c.r.unscopedStart') : t('coach.c.r.agentStart', { agent: agentName })}</p>,
    })
  } else {
    let attached: string
    if (summary.mode === 'scope-only') attached = t('coach.c.r.scopeOnlyAttached')
    else {
      const withExcluded = excludedCount > 0
      const keyBase = state === 'active' ? 'attached' : state === 'unknown' ? 'attachedMaybe' : 'attachedPrep'
      attached = t(`coach.c.r.${keyBase}${withExcluded ? '' : 'NoEx'}`, { n: sentCount, x: excludedCount })
    }
    rows.push({
      key: 'start',
      who: { kind: 'you', label: you },
      time: clock(summary.startedAt),
      mark: <ProjectIcon name="chat" className="db-icon-12" />,
      what: t('coach.c.r.question'),
      body: (
        <>
          {detail.openingQuestion === ''
            ? <p className="db-coach-round-text db-coach-muted">{t('coach.c.r.noQuestion')}</p>
            : <p className="db-coach-quote">{detail.openingQuestion}</p>}
          <div className="db-coach-round-foot">
            <span>{attached}</span>
            {detail.snapshot === null
              ? null
              : (
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('coach.c.r.seeMaterials')}
                  onClick={() => {
                    const target = document.getElementById('coach-materials')
                    target?.scrollIntoView({ block: 'start' })
                    target?.querySelector<HTMLElement>('[data-fk="coachMatHead"]')?.focus()
                  }}
                />
              )}
          </div>
        </>
      ),
    })
  }

  // 第二轮：提出的建议（时刻是建议的提出时刻）。
  const pendingViews = detail.proposals.filter(view => view.proposal.status === 'pending')
  const doneViews = detail.proposals.filter(view => view.proposal.status !== 'pending')
  const jumpLabel = t('conversation.heading', { scope: conversationScopeName(summary, locale) })
  const list = (views: readonly ProposalView[], kind: 'pending' | 'done', label: string): ReactElement | null => (views.length === 0
    ? null
    : (
      <ul className="db-coach-props" data-kind={kind} aria-label={label}>
        {views.map(view => <ProposalSummaryRow key={view.proposal.id} view={view} lookups={lookups} editor={editor} from={jumpLabel} />)}
      </ul>
    ))
  if (detail.proposals.length > 0) {
    const at = Math.min(...detail.proposals.map(view => view.proposal.createdAt))
    rows.push({
      key: 'proposals',
      who: { kind: unscoped ? 'dsh' : 'coach', label: unscoped ? dsh : coach },
      time: clock(at),
      mark: <Icon name="confirm" className="db-icon-12" />,
      what: <h3 className="db-coach-round-h" tabIndex={-1} ref={propsHead} data-fk="coachPropsHead">{t(pluralUiKey(locale, 'coach.c.r.proposals', detail.proposals.length), { n: detail.proposals.length })}</h3>,
      right: pending > 0 ? <RejectAllButton conversationId={summary.id} count={pending} headRef={propsHead} /> : undefined,
      body: (
        <>
          {list(pendingViews, 'pending', t('coach.c.p.pendingList', { n: pendingViews.length }))}
          {list(doneViews, 'done', t('coach.c.p.doneList', { n: doneViews.length }))}
        </>
      ),
    })
  } else if (state === 'active') {
    rows.push({
      key: 'proposals',
      time: '',
      mark: <Icon name="check" className="db-icon-12" />,
      what: <h3 className="db-coach-round-h">{t('coach.c.proposalsH')}</h3>,
      body: <p className="db-coach-round-text db-coach-muted">{t('coach.c.proposalsEmpty')}</p>,
    })
  }

  // 第三轮：你从这段对话保存的记录。
  if (detail.savedEntries.length > 0) {
    const first: EntryView | undefined = detail.savedEntries[0]
    rows.push({
      key: 'saved',
      who: { kind: 'you', label: you },
      time: first === undefined ? '' : clock(first.entry.createdAt),
      mark: <Glyph kind="note" ai />,
      what: <h3 className="db-coach-round-h">{t(pluralUiKey(locale, 'coach.c.r.saved', detail.savedEntries.length), { n: detail.savedEntries.length })}</h3>,
      body: (
        <div className="db-coach-notes-list" aria-label={t('coach.c.savedH')}>
          <EntryList entries={detail.savedEntries} showTarget variant="note" backLabel={jumpLabel} focusAfterLeave={savedEntryLanding} />
        </div>
      ),
    })
  } else if (state === 'active' && !unscoped) {
    rows.push({
      key: 'saved',
      time: '',
      mark: <Glyph kind="note" />,
      what: <h3 className="db-coach-round-h">{t('coach.c.savedH')}</h3>,
      body: <p className="db-coach-round-text db-coach-muted">{t('coach.c.savedEmpty')}</p>,
    })
  }
  return (
    <section className="db-review-sec db-coach-sec" aria-labelledby="db-coach-rounds-h">
      <h2 className="db-review-sec-title" id="db-coach-rounds-h" tabIndex={-1}>{t('coach.c.rounds')}</h2>
      {state === 'active' || state === 'unknown'
        ? (
          <div className="db-coach-ai" role="note">
            <p>{isFromToday(summary) ? t('coach.c.r.todayReplyText') : agentName === null ? t('coach.c.r.replyText') : t('coach.c.r.agentReplyText', { agent: agentName })}</p>
            {agentName === null ? <p className="db-coach-ai-note"><Icon name="info" className="db-icon-12" /><span>{t('coach.c.unchecked')}</span></p> : null}
          </div>
        )
        : null}
      <ActivityRounds rounds={rows} />
    </section>
  )
}

/** 「拒绝此对话的全部建议」（审查 SEC-13）：先确认，拒绝不产生任何写入；确认后按钮消失，焦点交给「提出了 N 条行动建议」标题。 */
interface RejectAllProps {
  conversationId: string
  count: number
  headRef: { current: HTMLHeadingElement | null }
}

function RejectAllButton({ conversationId, count, headRef }: RejectAllProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const rejectAll = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t(pluralUiKey(locale, 'coach.c.rejectAll.title', count), { n: count }),
      message: t('coach.c.rejectAll.msg'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'reject', label: t('coach.c.rejectAll.ok'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'reject') return
    try {
      const result = await controller.api.call('proposals.rejectByConversation', { conversationId })
      controller.bump(['proposals', 'conversations'])
      controller.toast(t(pluralUiKey(locale, 'coach.c.rejected', result.rejected), { n: result.rejected }))
      setTimeout(() => {
        headRef.current?.focus()
      }, 0)
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }
  return (
    <Button
      size="sm"
      variant="quiet"
      label={t('coach.c.rejectAllCount', { n: count })}
      data-fk="coachRejectAll"
      onClick={() => {
        run(rejectAll())
      }}
    />
  )
}

/**
 * 附加的范围：范围名（点开回到它所在的页面）、共享状态；停止 / 恢复共享范围和「允许读取对话开始后新增的材料」（审查 SEC-08、D15）：
 * 停止后这段 dsh 会话里的 daybook 工具按未附加范围处理，只能看到标题；新增材料的开关默认关闭，只在共享时有意义。
 * 都可以随时改回来，不需要确认。没开成、正在开的对话没有共享开关。
 */
interface ScopeProps {
  summary: ConversationSummary
  state: ConversationState
  onHome: () => void
}

function ScopeSection({ summary, state, onHome }: ScopeProps): ReactElement {
  const controller = useController()
  const t = useT()
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const [busy, setBusy] = useState(false)
  const hintId = useId()
  const project = projects.data?.find(item => item.id === summary.projectId)
  const link = (
    <button type="button" className={`db-coach-scope-link ${colorClass(project?.color ?? null)}`} data-fk="coachScopeLink" onClick={onHome}>
      <span className="db-dot" aria-hidden="true" />
      <span className="db-truncate">{summary.scopeLabel}</span>
    </button>
  )
  const update = async (sharing: boolean, includeNewMaterial?: boolean): Promise<void> => {
    setBusy(true)
    try {
      await controller.api.call('conversations.setSharing', includeNewMaterial === undefined
        ? { id: summary.id, sharing }
        : { id: summary.id, sharing, includeNewMaterial })
      controller.bump(['conversations'])
      let message: string
      if (includeNewMaterial !== undefined) message = includeNewMaterial ? t('coach.c.includeOn') : t('coach.c.includeOff')
      else message = sharing ? t('coach.c.sharingResumed') : t('coach.c.sharingStopped2')
      controller.toast(message)
    } catch (error: unknown) {
      controller.toastError(error)
    } finally {
      setBusy(false)
    }
  }
  const header = <h2 className="db-review-sec-title" id="db-coach-scope-h">{t('coach.c.scope')}</h2>
  if (state !== 'active') {
    return (
      <section className="db-review-sec db-coach-sec" aria-labelledby="db-coach-scope-h">
        {header}
        <div className="db-coach-scope"><div className="db-coach-scope-row">{link}</div></div>
      </section>
    )
  }
  return (
    <section className="db-review-sec db-coach-sec" aria-labelledby="db-coach-scope-h">
      {header}
      <div className="db-coach-scope">
        <div className="db-coach-scope-row">
          {link}
          <span className="db-coach-share" data-on={summary.sharing ? 'true' : 'false'}>
            <Icon name={summary.sharing ? 'dot' : 'ring'} className="db-icon-12" />
            {t(summary.sharing ? 'coach.c.shareOn' : 'coach.c.shareOff')}
          </span>
          <Button
            size="sm"
            label={t(summary.sharing ? 'coach.c.sharingStop' : 'coach.c.sharingResume')}
            disabled={busy}
            onClick={() => {
              run(update(!summary.sharing))
            }}
          />
        </div>
        {summary.sharing
          ? <p className="db-coach-scope-text">{t('coach.c.sharingOnText')}</p>
          : <Notice tone="warn" role="note">{t('coach.c.sharingOffText')}</Notice>}
        <label className="db-coach-check">
          <Checkbox
            checked={summary.includeNewMaterial}
            disabled={busy || !summary.sharing}
            aria-describedby={hintId}
            onChange={(checked) => {
              run(update(summary.sharing, checked))
            }}
          />
          <span>{t('coach.c.includeNew')}</span>
        </label>
        <p className="db-coach-note db-coach-check-hint" id={hintId}>{t('coach.c.includeNewHint')}</p>
      </div>
    </section>
  )
}

/** 一条快照引用的文字：任务、项目写标题，别的写时刻；已删除又没有文字时写类型名。 */
function refLabel(locale: ReturnType<typeof useLocale>, ref: MaterialRef, deleted: boolean): string {
  const text = ref.title ?? ref.time ?? ''
  return text === '' && deleted ? materialTypeName(locale, ref.type) : text
}

function SourceGlyph({ type }: { type: MaterialType }): ReactElement {
  switch (type) {
    case 'project': return <span className="db-dot db-pv-glyph-project" aria-hidden="true" />
    case 'task': return <span className="db-pv-glyph-task" aria-hidden="true" />
    case 'block': return <Glyph kind="plan" />
    case 'session': return <Glyph kind="actual" />
    case 'entry': return <Glyph kind="note" />
  }
}

function SourceStateText({ status }: { status: SourceStatus }): ReactElement {
  const t = useT()
  const locale = useLocale()
  if (status === 'ok') return <span className="db-coach-src-state" data-status="ok">{t('coach.c.src.ok')}</span>
  return (
    <span className="db-coach-src-state" data-status={status}>
      {status === 'modified' ? <Icon name="pencil" className="db-icon-12" /> : null}
      {tCommon(locale, status === 'modified' ? 'sourceStatus.modified' : 'sourceStatus.deleted')}
    </span>
  )
}

/** 一条来源：还在的能点开到原文，已删除的只剩类型（来源已删除），不能点。 */
function SourceRow({ source, status }: { source: MaterialRef; status: SourceStatus }): ReactElement {
  const ref = source
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const label = refLabel(locale, ref, status === 'deleted')
  return (
    <li className="db-coach-src db-source-row" data-status={status}>
      <span className="db-coach-src-glyph"><SourceGlyph type={ref.type} /></span>
      {status === 'deleted'
        ? <span className="db-coach-src-label" data-deleted="">{label}</span>
        : (
          <button
            type="button"
            className="db-coach-src-label"
            data-fk={`coachSrc:${ref.id}`}
            title={label}
            aria-label={refText(locale, ref)}
            onClick={() => {
              run(openSource(controller, ref.type, ref.id, t('conversation.title')))
            }}
          >
            {label}
          </button>
        )}
      <span />
      <SourceStateText status={status} />
    </li>
  )
}

/**
 * 发送的材料（X-02、D19）：快照只存引用，记录不带正文，所以每条显示类型和时间（任务、项目带标题），点开到原文所在页面；
 * 已删除的只剩 ID，如实标「来源已删除」，不能点。按类型折叠，有改动或删除的那类默认展开。另列被排除、被截取（未覆盖）的条目和程序统计。
 */
function MaterialsSection({ detail, state }: { detail: ConversationDetail; state: ConversationState }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const { summary, snapshot } = detail
  const [open, setOpen] = useState<Partial<Record<MaterialType, boolean>>>({})
  const headId = useId()
  // detail.sources 里除了快照条目，还有工具读过、现已删除的来源（可能是开对话之后才写的记录）。
  // 标题和主列表只算快照条目：把它们算进去的话，删掉一条记录，「发送的材料」的条数反而变多。
  const snapshotIds = new Set(snapshot?.items.map(ref => ref.id) ?? [])
  const sent = detail.sources.filter(source => snapshotIds.has(source.ref.id))
  const returned = detail.sources.filter(source => !snapshotIds.has(source.ref.id))
  const returnedSection = returned.length === 0
    ? null
    : (
      <section className="db-review-sec db-coach-sec" aria-labelledby="db-coach-returned-h">
        <h2 className="db-review-sec-title" id="db-coach-returned-h" aria-label={t('conversation.sources.returned', { count: returned.length })}>
          {t('coach.c.mat.returned')}
          <span className="db-count">{returned.length}</span>
        </h2>
        <ul className="db-coach-srcs">
          {returned.map(({ ref }) => <SourceRow key={`${ref.type}:${ref.id}`} source={ref} status="deleted" />)}
        </ul>
      </section>
    )
  if (snapshot === null) {
    return (
      <>
        <section className="db-review-sec db-coach-sec" id="coach-materials" aria-labelledby={headId}>
          <h2 className="db-review-sec-title" id={headId} tabIndex={-1} data-fk="coachMatHead">{t('coach.c.mat.title')}</h2>
          <p className="db-coach-round-text db-coach-muted">{t('coach.c.mat.none')}</p>
        </section>
        {returnedSection}
      </>
    )
  }
  const titleKey = summary.mode === 'scope-only' ? 'coach.c.mat.scopeOnly' : state === 'active' || state === 'unknown' ? 'coach.c.mat.sent' : 'coach.c.mat.prepared'
  const title = t(titleKey)
  return (
    <>
      <section className="db-review-sec db-coach-sec" id="coach-materials" aria-labelledby={headId}>
        <h2 className="db-review-sec-title" id={headId} tabIndex={-1} data-fk="coachMatHead" aria-label={`${title}（${sent.length}）`}>
          {title}
          <span className="db-count">{sent.length}</span>
        </h2>
        <p className="db-coach-note">{t('coach.c.mat.hint')}</p>
        <div className="db-coach-snaps">
          {sent.length === 0 ? <p className="db-coach-round-text db-coach-muted">{t('coach.c.mat.empty')}</p> : null}
          {TYPE_ORDER.map((type) => {
            const items = sent.filter(source => source.ref.type === type)
            if (items.length === 0) return null
            const modified = items.filter(source => source.status === 'modified').length
            const deleted = items.filter(source => source.status === 'deleted').length
            const expanded = open[type] ?? (modified + deleted > 0)
            const name = materialTypeName(locale, type)
            const listId = `${headId}-${type}`
            return (
              <div key={type} className="db-coach-snap" data-open={expanded ? '' : undefined}>
                <button
                  type="button"
                  className="db-coach-snap-head db-focus-inset"
                  aria-expanded={expanded}
                  aria-controls={expanded ? listId : undefined}
                  data-fk={`coachSnap:${type}`}
                  onClick={() => {
                    setOpen(value => ({ ...value, [type]: !expanded }))
                  }}
                >
                  <Icon name={expanded ? 'chevron-down' : 'chevron-right'} className="db-icon-12 db-coach-snap-chev" />
                  <span className="db-coach-snap-name">{name}</span>
                  <span className="db-count">{items.length}</span>
                  {modified + deleted === 0
                    ? null
                    : (
                      <span className="db-coach-snap-meta">
                        {modified > 0 ? <span data-kind="modified">{t('coach.c.mat.nMod', { n: modified })}</span> : null}
                        {modified > 0 && deleted > 0 ? <span>·</span> : null}
                        {deleted > 0 ? <span data-kind="deleted">{t('coach.c.mat.nDel', { n: deleted })}</span> : null}
                      </span>
                    )}
                </button>
                {expanded
                  ? (
                    <ul className="db-coach-srcs" id={listId} aria-label={name}>
                      {items.map(({ ref, status }) => <SourceRow key={`${ref.type}:${ref.id}`} source={ref} status={status} />)}
                    </ul>
                  )
                  : null}
              </div>
            )
          })}
        </div>
        <Coverage snapshot={snapshot} />
      </section>
      {returnedSection}
    </>
  )
}

/** 快照下的覆盖情况：排除了 N 条、未覆盖 N 条（最新优先截取）、程序统计、材料估算 / 预算。 */
function Coverage({ snapshot }: { snapshot: MaterialSnapshot }): ReactElement {
  const t = useT()
  const locale = useLocale()
  return (
    <div className="db-coach-cov">
      {snapshot.excluded.length === 0
        ? null
        : <RefList refs={snapshot.excluded} label={t('coach.c.excludedList')} summary={t('coach.c.excluded', { n: snapshot.excluded.length })} />}
      {snapshot.truncated.length === 0
        ? null
        : <RefList refs={snapshot.truncated} label={t('coach.c.truncatedList')} summary={t('coach.c.truncated', { n: snapshot.truncated.length })} />}
      <div className="db-coach-cov-line">
        {t('coach.c.stats', {
          s: t('coach.c.statsText', {
            tasks: snapshot.stats.tasks.total,
            blocks: snapshot.stats.blocks.count,
            planned: formatDuration(locale, snapshot.stats.blocks.plannedMinutes * 60_000),
            sessions: snapshot.stats.sessions.count,
            actual: formatDuration(locale, snapshot.stats.sessions.actualMinutes * 60_000),
            entries: snapshot.stats.entries.total,
          }),
        })}
      </div>
      <div className="db-coach-cov-line">{t('coach.c.budget', { e: tokenText(snapshot.budget.estimated), l: tokenText(snapshot.budget.limit) })}</div>
    </div>
  )
}

/** 删除对话记录的确认框（spec 4.13，和删除复盘同一个结构）：名字行、影响表；还有待确认的建议时两张单选卡片，按钮文字跟着选项变。 */
function DeleteDialog({ detail, pending, onClose }: { detail: ConversationDetail; pending: number; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const locale = useLocale()
  const { summary } = detail
  const agentName = agentNameOf(summary, locale)
  const [choice, setChoice] = useState<'keep' | 'reject' | null>(null)
  const [busy, setBusy] = useState(false)
  // 删除后会改写成「来源已删除」的东西：这段对话创建出来的任务、时间块和保存的记录。
  const marked: string[] = []
  for (const view of detail.proposals) {
    const { proposal } = view
    if (proposal.status !== 'created') continue
    if (proposal.data.kind === 'create_task') marked.push(t('coach.c.del.task', { t: proposal.data.fields.title }))
    else if (proposal.data.kind === 'create_time_block') marked.push(t('coach.c.del.block', { d: datedRange(proposal.data.fields.startAt, proposal.data.fields.endAt, tz, today).split('–')[0] ?? '' }))
  }
  if (detail.savedEntries.length > 0) marked.push(t(pluralUiKey(locale, 'coach.c.del.notes', detail.savedEntries.length), { n: detail.savedEntries.length }))
  const rows: ImpactRow[] = [
    { kind: 'delete', value: t(pluralUiKey(locale, 'coach.c.del.vDelete', detail.snapshot?.items.length ?? 0), { n: detail.snapshot?.items.length ?? 0 }) },
    { kind: 'keep', value: isFromToday(summary) ? t('coach.c.del.vKeepToday') : agentName === null ? t('coach.c.del.vKeep', { s: summary.dshSessionId ?? '—' }) : t('coach.c.del.vKeepAgent', { agent: agentName }) },
  ]
  if (marked.length > 0) rows.push({ kind: 'mark', value: t('coach.c.del.vMark', { list: marked.join(t('common.listSeparator')) }) })
  let label = t('coach.c.del.delete')
  if (choice === 'keep') label = t(pluralUiKey(locale, 'coach.c.del.okKeep', pending), { n: pending })
  if (choice === 'reject') label = t(pluralUiKey(locale, 'coach.c.del.okReject', pending), { n: pending })

  const remove = async (): Promise<void> => {
    setBusy(true)
    try {
      await controller.api.call('conversations.remove', { id: summary.id, rejectPending: choice === 'reject' })
      controller.bump(['conversations', 'proposals', 'entries'])
      controller.toast(choice === 'reject' ? t(pluralUiKey(locale, 'coach.c.deletedRejected', pending), { n: pending }) : t('coach.c.deleted'))
      // 先关掉删除框再离开：否则关掉任务详情之后它还开着，按钮还是不可用。
      onClose()
      leaveConversation(controller, detail)
    } catch (error: unknown) {
      setBusy(false)
      controller.toastError(error)
    }
  }

  return (
    <Modal
      title={t('coach.c.del.title')}
      wide
      role="alertdialog"
      onClose={onClose}
      footer={(
        <>
          <Button label={t('common.cancel')} data-autofocus="" onClick={onClose} />
          <Button
            label={label}
            variant="danger-solid"
            disabled={busy || (pending > 0 && choice === null)}
            onClick={() => {
              run(remove())
            }}
          />
        </>
      )}
    >
      <p className="db-modal-message db-modal-object"><b>{`${t('conversation.heading', { scope: conversationScopeName(summary, locale) })} · ${dateTimeLabel(summary.startedAt, tz, today)}`}</b></p>
      <ImpactList rows={rows} />
      {pending === 0
        ? null
        : (
          <>
            <p className="db-coach-del-q">{t(pluralUiKey(locale, 'coach.c.del.pendingQ', pending), { n: pending })}</p>
            <ChoiceList
              label={t('coach.c.del.choiceLabel')}
              value={choice}
              onChange={setChoice}
              items={[
                { value: 'keep', title: t(pluralUiKey(locale, 'coach.c.del.keep', pending), { n: pending }), sub: t('coach.c.del.keepSub') },
                { value: 'reject', title: t(pluralUiKey(locale, 'coach.c.del.reject', pending), { n: pending }), sub: t('coach.c.del.rejectSub'), danger: true },
              ]}
            />
          </>
        )}
      <p className="db-modal-note">{t('confirm.footnote.delete')}</p>
    </Modal>
  )
}
