// 规划页（需求 P-01 至 P-04、5.9、路径 D 4.6，design-spec 10.8；V0.1.2 spec 5.12）：
// - 没有指定规划时：页头分段「新的规划 / 已有的规划」。新的规划是输入（PlanInputsForm：规划哪几天、迷你周历上铺可用时间、要排的任务、
//   发给模型的材料，底部发送条，新建规划的进度、失败和重试也在里面），新建的生成完成时总控跳到那份规划；已有的规划是按更新时间倒序的一列；
// - 指定了规划时：文档页。页头「‹ 规划」、版本菜单、「修改要求再生成」、「确认所选」；正文眉题、大标题、元信息一行（详情浮层：可用时间、任务、
//   记录、覆盖、排除、模型与用量）、迷你周历和建议（PlanDraft）、「修改要求再生成」的表单（生成前同样先看预览）。
//   修改再生成失败、取消后修改要求不丢（AT-24）：卡片上写着那句要求，「重试」打开表单、按那次的输入预填，用户看过预览再发（红线 4）。
// 规划失败、取消或只查看都不改日历；生成任务由主进程持有，完成时有提示（总控）。

import { useEffect, useId, useRef, useState, type MutableRefObject, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { Id, PlanDetail } from '../../../../shared/types.ts'
import { chosenName, noHostText, tokenText, type AiAvailability } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { HeadSeparator, PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { canRetry, isTerminal, jobsForPlan, usageParts, type GenJob } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel, RefList, statsText } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { AiNotice } from '../ai/AiNotice.tsx'
import { useAiAvailability, useGenModel } from '../ai/SendTarget.tsx'
import { useVersionHold, VersionSelect, type VersionHold } from '../ai/VersionSelect.tsx'
import type { VersionKind } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useBack, useController, useMain, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import { dayLabel, horizonDates, requestOf, windowsByDate } from '../plans/plan-model.ts'
import { planNoticeRows } from '../plans/notice-rows.ts'
import { PlanDraft, restoredPlanVersion } from '../plans/PlanDraft.tsx'
import { PLAN_PREVIEW_KINDS, PlanInputsForm, planSelectionOf } from '../plans/PlanInputsForm.tsx'
import { previewReason, SendStatus } from '../plans/SendBar.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 草案的校验按当前日历重算（AT-23）：时间块、任务变了都要重读。 */
const DETAIL_KINDS: readonly VersionKind[] = ['plans', 'blocks', 'tasks', 'projects']

/**
 * 从「已有的规划」打开一份、再点页头「‹ 规划」回来时回到那一行：点列表那一刻记下，点「‹ 规划」时转成返回目标，
 * 新挂上的规划页读一次就清掉。从侧栏进来、没点过「‹ 规划」的时候总是「新的规划」。
 */
let lastOpenedFromList: Id | null = null
let returnToList: Id | null = null

export function PlanPage({ id }: { id?: Id | undefined }): ReactElement {
  return id === undefined ? <NewPlan /> : <PlanDetailPage key={id} id={id} />
}

function NewPlan(): ReactElement {
  const controller = useController()
  const t = useT()
  const back = useBack()
  const allJobs = useMain(state => state.jobs)
  // 新建的、不知道属于哪份规划的生成任务：卡片在 PlanInputsForm 里，挨着它的「生成」（重试由它来发）。
  const jobs = jobsForPlan(allJobs, null)
  const plans = useQuery('plans.list', {}, ['plans'])
  const [restore] = useState(() => {
    const value = returnToList
    returnToList = null
    return value
  })
  const [tab, setTab] = useState<'new' | 'list'>(restore === null ? 'new' : 'list')
  const [listKey, setListKey] = useState(0)
  useEffect(() => {
    // 打开规划页时再读一次主进程持有的任务（同复盘列表）。
    run(controller.refreshJobs())
  }, [controller])
  return (
    <section className="db-plan-page" data-view={tab}>
      <PageHead
        title={t('plan.title')}
        column
        back={back}
        after={(
          <Segmented
            className="db-plan-tabs"
            mode="tabs"
            label={t('plan.tab.label')}
            value={tab}
            items={[
              { value: 'new', label: t('plan.tab.new') },
              { value: 'list', label: t('plan.tab.list'), ...(plans.data === null ? {} : { count: plans.data.length }) },
            ]}
            onChange={(value) => {
              setTab(value)
              setListKey(key => key + 1)
            }}
          />
        )}
      />
      {tab === 'new'
        ? <PlanInputsForm jobs={jobs} />
        : <PlanList key={listKey} plans={plans} jobs={jobs} restore={restore} onNew={() => {
          setTab('new')
        }}
        />}
    </section>
  )
}

/** 规划覆盖的日子：「一天 · 11-12」「未来七天 · 11-11 至 11-17」。 */
function horizonText(t: Translate, horizon: 'day' | 'next7', startDate: string): string {
  const dates = horizonDates(horizon, startDate)
  const first = dates.at(0) ?? startDate
  const last = dates.at(-1) ?? startDate
  const range = first === last ? shortDate(first) : t('plan.headingRange', { from: shortDate(first), to: shortDate(last) })
  return `${t(horizon === 'day' ? 'plans.horizon.day' : 'plans.horizon.next7')} · ${range}`
}

function PlanList({ plans, jobs, restore, onNew }: {
  plans: ReturnType<typeof useQuery<'plans.list'>>
  jobs: readonly GenJob[]
  restore: Id | null
  onNew: () => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const body = useRef<HTMLDivElement>(null)
  const sorted = [...(plans.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
  const loaded = plans.data !== null
  // 从草案页「‹ 规划」回来：焦点回到那一行。
  useEffect(() => {
    if (restore === null || !loaded) return
    body.current?.querySelector<HTMLElement>(`[data-fk="planItem:${restore}"]`)?.focus()
  }, [restore, loaded])
  // 一组一个 Tab 停点：第一行（或聚焦过的那行），↑↓ Home End 移动。
  useEffect(() => {
    const items = [...(body.current?.querySelectorAll<HTMLElement>('.db-plan-item') ?? [])]
    const [first] = items
    if (first !== undefined && !items.some(item => item.tabIndex === 0)) first.tabIndex = 0
  })
  return (
    <div className="db-page-scroll" data-keep-scroll="plan-list" ref={body}>
      <div className="db-col db-plan-col">
        <div className="db-plan-listwrap" role="tabpanel" aria-label={t('plan.tab.list')}>
          {/* 新规划生成中切到这一栏：进度和失败原因也要看得到（总控按「在规划页」判为在眼前，不会另弹提示）；重试在「新的规划」里 */}
          {jobs.map(job => (
            <JobStatus
              key={job.jobId}
              job={job}
              onOpen={job.target === null
                ? undefined
                : () => {
                  const target = job.target
                  if (target === null) return
                  controller.navigate({ name: 'plan', id: target.id })
                  controller.markJobSeen(job.jobId)
                }}
            />
          ))}
          {plans.error === null
            ? null
            : (
              <div className="db-inline-error" role="alert">
                <Icon name="warning" />
                <span>{t('common.loadFailed', { reason: describeError(locale, plans.error) })}</span>
                <Button size="sm" label={t('common.reload')} onClick={plans.reload} />
              </div>
            )}
          {!loaded && plans.error === null
            ? (
              <div className="db-plan-list" aria-busy="true">
                {[0, 1, 2].map(index => (
                  <div key={index} className="db-plan-item-skel">
                    <Skeleton width={16} height={16} />
                    <span>
                      <Skeleton width={220} height={12} />
                      <Skeleton width={140} height={10} style={{ marginTop: 8 }} />
                    </span>
                  </div>
                ))}
              </div>
            )
            : null}
          {loaded && sorted.length === 0
            ? (
              <EmptyState
                icon={<Icon name="calendar" />}
                title={t('plan.list.empty')}
                text={t('plan.list.emptyText')}
                action={<Button variant="primary" icon="plus" label={t('plan.tab.new')} onClick={onNew} />}
              />
            )
            : null}
          {sorted.length === 0
            ? null
            : (
              <ul
                className="db-plan-list"
                aria-label={t('plan.tab.list')}
                onFocus={(event) => {
                  const target = event.target
                  if (!(target instanceof HTMLElement) || !target.matches('.db-plan-item')) return
                  body.current?.querySelectorAll<HTMLElement>('.db-plan-item').forEach((item) => {
                    item.tabIndex = -1
                  })
                  target.tabIndex = 0
                }}
                onKeyDown={(event) => {
                  const target = event.target
                  if (!(target instanceof HTMLElement) || !target.matches('.db-plan-item')) return
                  const items = [...(body.current?.querySelectorAll<HTMLElement>('.db-plan-item') ?? [])]
                  const at = items.indexOf(target)
                  let next = -1
                  if (event.key === 'ArrowDown') next = Math.min(items.length - 1, at + 1)
                  else if (event.key === 'ArrowUp') next = Math.max(0, at - 1)
                  else if (event.key === 'Home') next = 0
                  else if (event.key === 'End') next = items.length - 1
                  if (next === -1) return
                  event.preventDefault()
                  items[next]?.focus()
                }}
              >
                {sorted.map(plan => (
                  <li key={plan.id}>
                    <button
                      type="button"
                      className="db-plan-item"
                      data-fk={`planItem:${plan.id}`}
                      tabIndex={-1}
                      onClick={() => {
                        lastOpenedFromList = plan.id
                        controller.navigate({ name: 'plan', id: plan.id })
                      }}
                    >
                      <Icon name="calendar" className="db-plan-item-icon" />
                      <span className="db-plan-item-main">
                        <span className="db-plan-item-title">{horizonText(t, plan.horizon, plan.startDate)}</span>
                        <span className="db-plan-item-sub">{t(pluralUiKey(locale, 'plan.list.meta', plan.versionCount), { at: dateTimeLabel(plan.updatedAt, tz, today), n: plan.versionCount })}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
        </div>
      </div>
    </div>
  )
}

/** 页头左边没有返回栈时的「‹ 规划」：回规划页；从列表进来的回到列表那一行。 */
function ListCrumb(): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <button
      type="button"
      className="db-btn db-btn-quiet db-back"
      data-fk="planBack"
      onClick={() => {
        returnToList = lastOpenedFromList
        lastOpenedFromList = null
        controller.navigate({ name: 'plan' })
      }}
    >
      <Icon name="left" className="db-icon-12" />
      {t('plan.title')}
    </button>
  )
}

function PlanDetailPage({ id }: { id: Id }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  // null：最新的版本。修改要求再生成完成（版本数变多）时回到最新的一版；有未保存的编辑时例外，固定在正在改的这一版（useVersionHold）。
  // 从结果横幅的「查看」返回回来时，初始就是跳走前看的那一版（restoredPlanVersion）。
  const [versionId, setVersionId] = useState<Id | null>(() => restoredPlanVersion(controller, id))
  // 换版本时留着正在显示的这一版，读到了再换（VersionSelect 的说明）。
  const detail = useRetainedQuery('plans.get', versionId === null ? { id } : { id, versionId }, DETAIL_KINDS, id)
  const hold = useVersionHold('plan', id, detail.data, versionId, setVersionId)
  if (detail.data === null) {
    return (
      <section className="db-plan-page" data-view="detail">
        <PageHead column="doc" back={back} crumb={<ListCrumb />} />
        <div className="db-page-scroll">
          <div className="db-col db-col-doc db-plan-docwrap">
            {detail.error === null
              ? (
                <div className="db-plan-doc" aria-busy="true">
                  <Skeleton width={80} height={12} />
                  <Skeleton width={320} height={26} style={{ marginTop: 6 }} />
                  <Skeleton width={420} height={12} style={{ marginTop: 6 }} />
                  <Skeleton width="100%" height={300} style={{ marginTop: 20 }} />
                </div>
              )
              : (
                <div className="db-inline-error" role="alert" style={{ marginTop: 12 }}>
                  <Icon name="warning" />
                  <span>{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</span>
                  <Button
                    size="sm"
                    label={t('plan.backToNew')}
                    onClick={() => {
                      controller.navigate({ name: 'plan' })
                    }}
                  />
                </div>
              )}
          </div>
        </div>
      </section>
    )
  }
  return (
    <PlanDetailView
      detail={detail.data}
      requested={versionId}
      loading={detail.loading}
      loadError={detail.error}
      hold={hold}
      onVersion={(next) => {
        hold.requestVersion(next, () => {
          // 再选一次上次没读到的那一版：参数没变，重新读。
          if (next === versionId) detail.reload()
          else setVersionId(next)
        })
      }}
      onReload={detail.reload}
    />
  )
}

interface PlanDetailViewProps {
  detail: PlanDetail
  /** 版本菜单里选的版本（null 是最新的）；正在读时页面还显示上一版。 */
  requested: Id | null
  loading: boolean
  /** 换版本、重读没读到：页面留着上一次读到的，写明原因。 */
  loadError: ErrorInfo | null
  /** 编辑框有未保存的改动时固定在这一版（useVersionHold）。 */
  hold: VersionHold
  onVersion: (id: Id | null) => void
  onReload: () => void
}

/** 开着的「修改要求再生成」表单：seq 每次打开都不同（重新挂载）；from 是它接着改的那次失败、取消了的修改再生成。 */
interface ReviseOpen {
  seq: number
  from: string | null
}

/** 修改再生成的卡片上写那句修改要求：失败后用户知道输入还在、「重试」会预填什么（AT-24）。 */
function noteLabel(t: Translate, job: GenJob): string | undefined {
  return job.origin?.kind === 'plan' && job.origin.note !== '' ? t('job.note', { note: job.origin.note }) : undefined
}

/** AI 入口不可用时的一句原因（同 AiEntryButton 的提示）。 */
function unavailableText(t: Translate, locale: ReturnType<typeof useLocale>, availability: AiAvailability): string | null {
  if (availability.kind === 'no-host') return noHostText(t, locale, availability.connection, availability.error)
  if (availability.kind === 'target-offline') return availability.profile === null ? t('ai.noTarget') : t('topbar.profileOffline', { profile: availability.profile })
  if (availability.kind === 'no-model') return t('settings.target.noModel')
  return null
}

function PlanDetailView({ detail, requested, loading, loadError, hold, onVersion, onReload }: PlanDetailViewProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
  const availability = useAiAvailability()
  const { summary, version } = detail
  // 完成了的就是正在看的这份规划，记为看过，不再挂「规划已生成」；进行中、失败的照常显示（同复盘页）。
  // 有未保存的编辑、新版本还没换上去时用户还没看到它，先不记，等切到最新的一版。
  const related = jobsForPlan(allJobs, summary.id)
  const jobs = related.filter(job => job.state !== 'done')
  const doneHere = related.filter(job => job.state === 'done').map(job => job.jobId).join(',')
  const unseenHeld = hold.dirty || hold.held
  useEffect(() => {
    if (unseenHeld) return
    for (const jobId of doneHere.split(',')) if (jobId !== '') controller.markJobSeen(jobId)
  }, [controller, doneHere, unseenHeld])
  const generating = jobs.some(job => !isTerminal(job.state))
  const latest = detail.versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const { snapshot, request } = version
  const [revise, setRevise] = useState<ReviseOpen | null>(null)
  const [metaOpen, setMetaOpen] = useState(false)
  const [confirmSlot, setConfirmSlot] = useState<HTMLElement | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const reviseSeq = useRef(0)
  const openRevise = (from: GenJob | null): void => {
    reviseSeq.current += 1
    setRevise({ seq: reviseSeq.current, from: from?.jobId ?? null })
  }
  // 表单接着改的那一次：它的卡片放进表单里，挨着表单的「生成新版本」（重试就是它），外面不再列一次。
  const fromId = revise === null ? null : revise.from
  const from = fromId === null ? null : (jobs.find(job => job.jobId === fromId) ?? null)
  // 最近一次失败、取消了、知道原来输入的修改再生成：页头的「修改要求再生成」也从它接着改，修改要求不用重写。
  const lastFailed = jobs.findLast(job => canRetry(job)) ?? null

  const dates = horizonDates(summary.horizon, summary.startDate)
  const first = dates.at(0) ?? summary.startDate
  const lastDate = dates.at(-1) ?? summary.startDate
  const rangeText = first === lastDate ? dayLabel(locale, first) : t('plan.headingRange', { from: shortDate(first), to: shortDate(lastDate) })
  const horizonName = t(summary.horizon === 'day' ? 'plans.horizon.day' : 'plans.horizon.next7')
  const fullTitle = t('plan.heading', { range: horizonText(t, summary.horizon, summary.startDate) })
  const generatedAt = dateTimeLabel(version.generatedAt, tz, today)
  const windowDays = windowsByDate(request.windows)
  const windowMinutes = request.windows.reduce((sum, window) => {
    const start = Number(window.start.slice(0, 2)) * 60 + Number(window.start.slice(3))
    const end = window.end === '24:00' ? 24 * 60 : Number(window.end.slice(0, 2)) * 60 + Number(window.end.slice(3))
    return sum + (end - start)
  }, 0)
  const usage = usageParts(version.usage)
  const usageText = usage === null
    ? null
    : [
      t('usage.input', { count: tokenText(usage.input) }),
      usage.cacheHit > 0 ? t('usage.cacheHit', { count: tokenText(usage.cacheHit) }) : '',
      t('usage.output', { count: tokenText(usage.output) }),
      usage.total === null ? '' : t('usage.total', { count: tokenText(usage.total) }),
    ].filter(part => part !== '').join(' · ')
  const unavailable = unavailableText(t, locale, availability)
  const metaParts = [
    generatedAt,
    t('plan.metaLine', {
      tasks: request.taskIds.length,
      days: t(pluralUiKey(locale, 'plan.dayCount', windowDays.length), { n: windowDays.length }),
      ranges: t(pluralUiKey(locale, 'plan.rangeCount', request.windows.length), { n: request.windows.length }),
      d: formatDuration(locale, windowMinutes * 60_000),
    }),
    request.includeEntries ? t('plan.entriesIncluded') : '',
  ].filter(part => part !== '')

  return (
    <section className="db-plan-page" data-view="detail">
      <PageHead
        column="doc"
        back={back}
        crumb={<ListCrumb />}
        actions={(
          <>
            <VersionSelect
              versions={detail.versions}
              shown={version.id}
              requested={requested}
              loading={loading}
              locked={hold.dirty}
              onSelect={onVersion}
            />
            <HeadSeparator />
            <Tooltip text={generating ? t('plan.reviseBusy') : (unavailable ?? t('plan.revise'))}>
              <button
                type="button"
                className="db-btn db-btn-quiet db-ai-entry"
                data-fk="planRevise"
                aria-expanded={revise !== null && !generating}
                aria-disabled={unavailable === null ? undefined : true}
                disabled={generating}
                aria-label={unavailable === null ? undefined : `${t('plan.revise')}（${unavailable}）`}
                onClick={() => {
                  if (unavailable !== null) {
                    controller.toast(unavailable)
                    return
                  }
                  if (revise === null) openRevise(lastFailed)
                  else setRevise(null)
                }}
              >
                <Icon name="review" className="db-ai-entry-icon" />
                <span>{t('plan.revise')}</span>
              </button>
            </Tooltip>
            {/* 「确认所选」是草案的状态（勾选、清单），由 PlanDraft 画进这个位置。 */}
            <span ref={setConfirmSlot} style={{ display: 'contents' }} />
          </>
        )}
      />
      <div className="db-page-scroll" data-keep-scroll="plan-detail">
        <div className="db-col db-col-doc db-plan-docwrap">
          <article className="db-plan-doc">
            <div className="db-review-head">
              <div className="db-review-eyebrow">
                <span>{t('plan.title')}</span>
                <span>·</span>
                <span>{horizonName}</span>
              </div>
              <h1 className="db-doc-title" tabIndex={-1} ref={title} aria-label={fullTitle}>{rangeText}</h1>
              <div className="db-review-meta db-plan-meta">
                <span className="db-ai-mark db-ai-mark-tag"><Sparkle />{t('plan.aiGenerated')}</span>
                <span className="db-plan-meta-text">
                  {metaParts.flatMap((part, index) => (index === 0 ? [<span key={part}>{part}</span>] : [<span key={`dot${index}`} className="db-plan-sep" aria-hidden="true">·</span>, <span key={part}>{part}</span>]))}
                </span>
                <Popover
                  open={metaOpen}
                  onClose={() => {
                    setMetaOpen(false)
                  }}
                  label={t('plan.details')}
                  className="db-meta-pop db-plan-meta-pop"
                  trigger={(
                    <button
                      type="button"
                      className="db-btn db-btn-quiet"
                      aria-haspopup="dialog"
                      aria-expanded={metaOpen}
                      onClick={() => {
                        setMetaOpen(value => !value)
                      }}
                    >
                      {t('plan.details')}
                      <Icon name="chevron-down" className="db-icon-12" />
                    </button>
                  )}
                >
                  <div className="db-popover-title" tabIndex={-1} data-autofocus="">{t('plan.metaPop.title')}</div>
                  <dl className="db-meta-list">
                    <dt>{t('plan.metaPop.version')}</dt>
                    <dd>{t('review.versionItem', { no: version.versionNo, time: generatedAt })}</dd>
                    <dt>{t('plan.windows')}</dt>
                    <dd>
                      {request.windows.length === 0
                        ? t('plan.noWindow')
                        : windowDays.map(group => (
                          <div key={group.date}>
                            <span className="db-plan-nowrap">{dayLabel(locale, group.date)}</span>
                            {' '}
                            {group.windows.map((window, index) => (
                              <span key={index} className="db-plan-nowrap">{`${index === 0 ? '' : t('common.listSeparator')}${window.start}–${window.end}`}</span>
                            ))}
                          </div>
                        ))}
                    </dd>
                    <dt>{t('plan.metaPop.tasks')}</dt>
                    <dd>{t('plan.tasksCount', { count: request.taskIds.length })}</dd>
                    <dt>{t('plan.metaPop.entries')}</dt>
                    <dd>{request.includeEntries ? t('plan.entriesIncluded') : t('plan.entriesNotIncluded')}</dd>
                    <dt>{t('plan.metaPop.coverage')}</dt>
                    <dd>{statsText(t, locale, snapshot.stats)}</dd>
                    <dt>{t('plan.metaPop.excluded')}</dt>
                    <dd>
                      {snapshot.excluded.length === 0
                        ? t('plan.metaPop.none')
                        : <RefList refs={snapshot.excluded} label={t('conversation.excludedList')} summary={t('review.detail.count', { count: snapshot.excluded.length })} />}
                    </dd>
                    <dt>{t('plan.metaPop.cut')}</dt>
                    <dd>
                      {snapshot.truncated.length === 0
                        ? t('plan.metaPop.none')
                        : <RefList refs={snapshot.truncated} label={t('conversation.truncatedList')} summary={t('review.detail.count', { count: snapshot.truncated.length })} />}
                    </dd>
                    <dt>{t('plan.metaPop.material')}</dt>
                    <dd>{t('conversation.budget', { estimated: tokenText(snapshot.budget.estimated), limit: tokenText(snapshot.budget.limit) })}</dd>
                    <dt>{t('plan.metaPop.model')}</dt>
                    <dd>{version.model === null ? t('review.detail.none') : version.model.name}</dd>
                    <dt>{t('plan.metaPop.usage')}</dt>
                    <dd data-testid="usage">{usageText ?? t('review.detail.none')}</dd>
                  </dl>
                  <Notice role="note">{t('plan.checkedNote')}</Notice>
                </Popover>
              </div>
              {request.note === ''
                ? null
                : (
                  <div className="db-plan-note">
                    <Icon name="pencil" className="db-icon-12" />
                    <span>
                      <b>{t('plan.noteShort')}</b>
                      <span className="db-prewrap">{request.note}</span>
                    </span>
                  </div>
                )}
            </div>
            {loadError === null && version.versionNo === latest && !(hold.held && hold.dirty)
              ? null
              : (
                <div className="db-review-notices">
                  {loadError === null
                    ? null
                    : (
                      <div className="db-inline-error" role="alert">
                        <Icon name="warning" />
                        <span>{t('common.loadFailed', { reason: describeError(locale, loadError) })}</span>
                        <Button size="sm" label={t('common.reload')} onClick={onReload} />
                      </div>
                    )}
                  {version.versionNo === latest
                    ? null
                    : (
                      <Notice
                        role="note"
                        action={(
                          <Button
                            size="sm"
                            label={t('plan.toLatest')}
                            // 有未保存的编辑时走 aria-disabled：点了只出提示（requestVersion），不换版本。
                            aria-disabled={hold.dirty ? true : undefined}
                            aria-label={hold.dirty ? `${t('plan.toLatest')}（${t('review.versionLockedLabel')}）` : undefined}
                            onClick={() => {
                              onVersion(null)
                            }}
                          />
                        )}
                      >
                        {t('plan.oldVersion', { no: version.versionNo, latest })}
                      </Notice>
                    )}
                  {hold.held && hold.dirty
                    ? (
                      <div data-testid="version-held">
                        <Notice tone="warn" role="status">
                          {t('review.versionHeld')}
                        </Notice>
                      </div>
                    )
                    : null}
                </div>
              )}
            {jobs.filter(job => job.jobId !== from?.jobId).length === 0
              ? null
              : (
                <div className="db-review-jobs db-rv-pagejobs">
                  {jobs.filter(job => job.jobId !== from?.jobId).map(job => (
                    <JobStatus
                      key={job.jobId}
                      job={job}
                      label={noteLabel(t, job)}
                      // 这里没有预览：「重试」打开修改要求的表单，按那次的输入预填，用户看过将发送的内容再发（红线 4）。
                      retry={{
                        run: () => {
                          openRevise(job)
                        },
                      }}
                    />
                  ))}
                </div>
              )}
            {revise !== null && !generating
              ? (
                <ReviseForm
                  key={revise.seq}
                  detail={detail}
                  from={from}
                  onStarted={() => {
                    setRevise(null)
                  }}
                  onCancel={() => {
                    setRevise(null)
                    document.querySelector<HTMLElement>('[data-fk="planRevise"]')?.focus()
                  }}
                />
              )
              : null}
            <PlanDraft key={version.id} detail={detail} onDirtyChange={hold.report} confirmSlot={confirmSlot} backLabel={fullTitle} />
          </article>
        </div>
      </div>
    </section>
  )
}

interface ReviseFormProps {
  detail: PlanDetail
  /**
   * 接着改的那次失败、取消了的修改再生成：修改要求和排除项按它预填，它的卡片放在表单里，「重试」就是表单的生成；
   * 发起成功后它被新的取代。
   */
  from: GenJob | null
  onStarted: () => void
  onCancel: () => void
}

/** 这个表单这次打开的发送状态：一次一份，不随版本重置（见 ReviseForm）。 */
interface ReviseSending {
  busy: boolean
  setBusy: (value: boolean) => void
  error: ErrorInfo | null
  setError: (value: ErrorInfo | null) => void
  /** 同步的占位：busy 要等下一次渲染才生效，连点两下靠它挡住第二次。 */
  inFlight: MutableRefObject<boolean>
}

/**
 * 修改要求再生成（P-02、4.6）：写一句修改要求，按这一版的输入重新生成新版本，提示词里带上上一版和要求；旧版本保留。
 * 输入框放在这一层、不随版本重新挂载：写到一半时新版本到了（或者换了版本），文字和光标都还在。
 * 发送状态也放在这一层：请求在途时版本变了（用户换版本、恢复的任务完成），下面的 ReviseSend 重新挂载，
 * 状态放在它里面的话新实例的按钮又能点，主进程不去重，多点一次就多一次模型调用、多一个版本；这次的失败也写到已卸载的实例上，页面看不到。
 * 预览里的排除项也放在这一层（红线 4）：放在 ReviseSend 里的话版本一变就重置，修改要求和发送按钮却都还在，
 * 用户点一次「生成新版本」，刚排除的记录就发给了模型。
 */
function ReviseForm({ detail, from, onStarted, onCancel }: ReviseFormProps): ReactElement {
  const t = useT()
  const platform = useMain(state => state.platform)
  const noteId = useId()
  const titleId = useId()
  // 预填只在打开时取一次，之后用户自己改；那条卡片关掉了（「关闭这条」）也不清掉已经填进来的。
  const [note, setNote] = useState(() => (from?.origin?.kind === 'plan' ? from.origin.note : ''))
  const [selection, setSelection] = useState<PreviewSelection>(() => planSelectionOf(
    from?.origin?.kind === 'plan' ? from.origin.request : requestOf(detail.version),
  ))
  // 版本变了：表单已有的排除项留着，再并上新的这一版自己的排除项，截取沿用用户的选择。
  // 在渲染时调整：放到 effect 里的话，ReviseSend 重新挂载后第一次读预览用的还是没合并的排除项。
  const [selectionVersion, setSelectionVersion] = useState(detail.version.id)
  if (selectionVersion !== detail.version.id) {
    setSelectionVersion(detail.version.id)
    setSelection({ ...selection, exclusions: [...new Set([...selection.exclusions, ...detail.version.request.exclusions])] })
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)
  const inFlight = useRef(false)
  const send = useRef<(() => void) | null>(null)
  return (
    <section
      className="db-plan-revise"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          onCancel()
        }
      }}
    >
      <h2 className="db-plan-revise-title" id={titleId}>
        <Icon name="review" className="db-icon-12" />
        {t('plan.revise')}
      </h2>
      <div className="db-field">
        <label className="db-field-label" htmlFor={noteId}>{t('plan.noteLabel')}</label>
        <textarea
          id={noteId}
          className="db-textarea"
          rows={2}
          value={note}
          placeholder={t('plan.notePlaceholder')}
          aria-keyshortcuts={platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'}
          autoFocus
          onChange={(event) => {
            setNote(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              send.current?.()
            }
          }}
        />
        <span className="db-field-hint">{t('plan.reviseHint')}</span>
      </div>
      {/* 换版本时这部分重新开始，只重置预览：预览按新的这一版的输入和表单里的排除项重新读。 */}
      <ReviseSend
        key={detail.version.id}
        detail={detail}
        from={from}
        note={note}
        sending={{ busy, setBusy, error, setError, inFlight }}
        selection={selection}
        onSelectionChange={setSelection}
        sendRef={send}
        onStarted={onStarted}
        onCancel={onCancel}
      />
    </section>
  )
}

/**
 * 生成前同样先看将发送的内容（发送前总有预览，需求覆盖审查 1）。排除项在 ReviseForm 里：
 * 打开时沿用这一版的（接着改时是那次的），可以再改，换版本时不丢。
 */
function ReviseSend({ detail, from, note, sending, selection, onSelectionChange, sendRef, onStarted, onCancel }: ReviseFormProps & {
  note: string
  sending: ReviseSending
  selection: PreviewSelection
  onSelectionChange: (next: PreviewSelection) => void
  sendRef: MutableRefObject<(() => void) | null>
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const { busy, setBusy, error, setError, inFlight } = sending
  const base = requestOf(detail.version)
  const request = { ...base, exclusions: [...selection.exclusions], truncate: selection.truncate }
  const preview = useRetainedQuery('plans.preview', { request }, PLAN_PREVIEW_KINDS, `revise:${detail.version.id}`)
  const data = preview.data
  const basis = preview.dataParams === null ? null : planSelectionOf(preview.dataParams.request)
  const availability = useAiAvailability()
  const model = useGenModel()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const canSend = note.trim() !== '' && data !== null && !preview.loading && preview.error === null && budget !== null && budgetAllowsSending(budget)
    && availability.kind === 'ready' && !busy

  // 第一次使用 AI：发送条上方换成说明那一屏，点「知道了，继续」才发送。
  const [notice, setNotice] = useState(false)
  // 取消（按钮和 Esc 共用）：关掉说明，焦点回到发送按钮
  const cancelNotice = (): void => {
    setNotice(false)
    setTimeout(() => sendButton.current?.focus(), 0)
  }
  const sendButton = useRef<HTMLButtonElement>(null)
  const requestSend = (): void => {
    if (!canSend || inFlight.current) return
    if (controller.needsAiNotice()) {
      setNotice(true)
      return
    }
    run(generate())
  }
  const acknowledge = async (): Promise<void> => {
    if (inFlight.current) return
    await controller.acknowledgeAiNotice()
    setNotice(false)
    await generate()
  }

  const generate = async (): Promise<void> => {
    if (!canSend || inFlight.current) return
    inFlight.current = true
    const host = availability.host
    try {
      setBusy(true)
      setError(null)
      // 改的是页面上正在看的这一版（可能是旧版本），提示词里带的就是它的草案（plans.generate 的 baseVersionId）
      await controller.generatePlan({
        request, planId: detail.summary.id, note: note.trim(), baseVersionId: detail.version.id, hostId: host.id,
      })
      // 接着改的那次失败的被这一次取代：它的提示一起关掉。
      if (from !== null) controller.dismissJob(from.jobId)
      onStarted()
    } catch (failure: unknown) {
      run(controller.refreshStatus())
      setError(errorInfoOf(failure))
      preview.reload()
    } finally {
      setBusy(false)
      inFlight.current = false
    }
  }
  sendRef.current = requestSend

  const reason = note.trim() === ''
    ? { kind: 'info' as const, text: t('plan.reviseNeedNote') }
    : previewReason(t, { data, basis, loading: preview.loading, error: preview.error })

  return (
    <>
      <MaterialPreviewPanel
        preview={data}
        basis={basis}
        loading={preview.loading}
        error={preview.error}
        onReload={preview.reload}
        selection={selection}
        onSelectionChange={onSelectionChange}
        typeExclusion={false}
        noEntriesNote={base.includeEntries ? t('preview.noEntries.plan') : t('plan.pv.noEntriesOff')}
      />
      {from === null
        ? null
        : (
          <JobStatus
            key={from.jobId}
            job={from}
            retry={{
              run: requestSend,
              disabled: !canSend,
            }}
          />
        )}
      {error === null ? null : <ErrorText error={error} />}
      {notice && availability.kind === 'ready'
        ? (
          <div className="db-plan-noticewrap" data-where="revise">
            <AiNotice
              rows={planNoticeRows(t, locale, {
                request,
                data,
                selection,
                basis,
                target: `${availability.host.profile} · ${chosenName(t, model, availability.host)}`,
                note: note.trim(),
              })}
              profile={availability.host.profile}
              model={chosenName(t, model, availability.host)}
              onCancel={cancelNotice}
              actions={(
                <>
                  <Button label={t('plan.cancel')} onClick={cancelNotice} />
                  <Button
                    variant="primary"
                    label={t('aiNotice.continue')}
                    data-autofocus=""
                    onClick={() => {
                      run(acknowledge())
                    }}
                  />
                </>
              )}
            />
          </div>
        )
        : null}
      <div className="db-plan-bar db-plan-revise-bar">
        <SendStatus availability={availability} reason={reason} model={model} />
        <span className="db-spacer" />
        <Button label={t('common.cancel')} onClick={onCancel} />
        <Button
          ref={sendButton}
          variant="primary"
          label={t('plan.reviseGenerate')}
          disabled={!canSend}
          onClick={requestSend}
        />
      </div>
    </>
  )
}
