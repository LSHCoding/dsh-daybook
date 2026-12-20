// 复盘页（需求 V-02 至 V-06、5.8、路径 C 4.5，design-spec 10.6、10.7；V0.1.2 spec 5.6）：
// 页头：「‹ 复盘」、状态标签、版本菜单、「重新生成」、「标为已确定」（只有草稿有）、⋯（导出 .md、查看模型原文、删除复盘…）；
// 正文：眉题和大标题（按范围现算）、元信息一行（AI 生成、生成时间、覆盖统计、「详情」浮层：覆盖、排除、未覆盖、材料 / 预算、模型与用量）；
// 引用的校验结果（问题汇总、与程序统计不符、项目意图缺失、单条缺少来源）；重新生成的进度卡片；六个部分和文末的来源（ReviewSections）。
// 已有的复盘不需要 dsh 也能查看、编辑、标为已确定、导出、删除（A-05、N-05）；只有重新生成要用模型。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, ReviewDetail, Scope } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { run } from '../../api.ts'
import { dateTimeLabel, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { canRetry, isTerminal, jobsForReview, usageParts } from '../ai/generation-model.ts'
import { JobStatus, ReviewGenerating, ReviewSkeleton } from '../ai/GenerationStatus.tsx'
import { RefList, statsText } from '../ai/PreviewPanel.tsx'
import { useVersionHold, VersionSelect, type VersionHold } from '../ai/VersionSelect.tsx'
import type { VersionKind } from '../controller.ts'
import { useBack, useController, useMain, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import { exportReviews, pendingProposalCount, removeReview } from '../reviews/review-actions.ts'
import { metricName, reviewProblems, singleDay } from '../reviews/review-model.ts'
import { ReviewSections } from '../reviews/ReviewSections.tsx'
import { AiEntryButton } from '../ai/SendTarget.tsx'
import { AppPortal } from '../projects/project-actions.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { ChoiceList } from '../../ui/ChoiceList.tsx'
import { ContextMenu, type MenuRect } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Notice, Notices } from '../../ui/Notice.tsx'
import { HeadSeparator, PageHead } from '../../ui/PageHead.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 来源的状态按现在的数据比对：记录、任务、时间块、会话、项目变了都要重读（AT-19）；下一步转成的建议被确认、拒绝也要重读。 */
const DETAIL_KINDS: readonly VersionKind[] = ['reviews', 'entries', 'tasks', 'projects', 'blocks', 'sessions', 'proposals']

export function ReviewPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const controller = useController()
  const back = useBack()
  // null：最新的版本。重新生成完成（版本数变多）时回到最新的，免得用户还停在旧版本上、以为新版本没出来；
  // 有未保存的编辑时例外，固定在正在改的这一版（useVersionHold）。
  const [versionId, setVersionId] = useState<Id | null>(null)
  // 换版本时留着正在显示的这一版，读到了再换（VersionSelect 的说明）。
  const detail = useRetainedQuery('reviews.get', versionId === null ? { id } : { id, versionId }, DETAIL_KINDS, id)
  const hold = useVersionHold('review', id, detail.data, versionId, setVersionId)

  if (detail.data === null) {
    return (
      <>
        <PageHead column="doc" back={back} crumb={<ListCrumb />} />
        <div className="db-page-scroll">
          <div className="db-col db-col-doc">
            {detail.error === null
              ? <p className="db-muted" style={{ paddingTop: 16 }}>{t('common.loading')}</p>
              : (
                <EmptyState
                  icon={<Icon name="warning" />}
                  title={t('common.loadFailed', { reason: describeError(locale, detail.error) })}
                  action={(
                    <Button
                      label={t('review.backToList')}
                      onClick={() => {
                        controller.navigate({ name: 'reviews' })
                      }}
                    />
                  )}
                />
              )}
          </div>
        </div>
      </>
    )
  }
  return (
    <ReviewView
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

/** 页头左边没有返回栈时的「‹ 复盘」：回复盘列表。 */
function ListCrumb(): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <button
      type="button"
      className="db-btn db-btn-quiet db-back"
      onClick={() => {
        controller.navigate({ name: 'reviews' })
      }}
    >
      <Icon name="left" className="db-icon-12" />
      {t('nav.reviews')}
    </button>
  )
}

interface ReviewViewProps {
  detail: ReviewDetail
  /** 下拉框里选的版本（null 是最新的）；正在读时页面还显示上一版。 */
  requested: Id | null
  loading: boolean
  /** 换版本、重读没读到：页面留着上一次读到的，写明原因。 */
  loadError: ErrorInfo | null
  /** 编辑框有未保存的改动时固定在这一版（useVersionHold）。 */
  hold: VersionHold
  onVersion: (id: Id | null) => void
  onReload: () => void
}

/** 眉题和大标题按范围现算（存下来的 scopeLabel 不动，列表行名、来源名读它）。 */
function headParts(
  t: Translate,
  scope: Scope,
  scopeLabel: string,
  projectName: (id: Id) => string | null,
): { eyebrow: string[]; title: string } {
  const range = scope.kind === 'range' || scope.kind === 'project-range'
    ? t('review.rangeText', { from: shortDate(scope.from), to: shortDate(scope.to) })
    : ''
  if (scope.kind === 'range') {
    const names = scope.projectIds.map(projectName).filter((name): name is string => name !== null)
    const projects = scope.projectIds.length > 3 ? t('review.eyebrow.projects', { count: scope.projectIds.length }) : names.join(t('common.listSeparator'))
    return { eyebrow: [t('review.eyebrow.range'), projects].filter(text => text !== ''), title: range }
  }
  if (scope.kind === 'project' || scope.kind === 'project-range') {
    return {
      eyebrow: [t('review.eyebrow.project'), range].filter(text => text !== ''),
      title: projectName(scope.projectId) ?? scopeLabel,
    }
  }
  return { eyebrow: [], title: scopeLabel }
}

function ReviewView({ detail, requested, loading, loadError, hold, onVersion, onReload }: ReviewViewProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const back = useBack()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const { summary, version } = detail
  const backPage = useMain(state => state.back.at(-1)?.page)
  // 完成了的就是正在看的这份（新版本已经显示出来），记为看过，不再挂「复盘已生成」；进行中、失败的照常显示。
  // 有未保存的编辑、新版本还没换上去时用户还没看到它，先不记，等切到最新的一版。
  const related = jobsForReview(allJobs, summary.id)
  const jobs = related.filter(job => job.state !== 'done')
  const doneHere = related.filter(job => job.state === 'done').map(job => job.jobId).join(',')
  const unseenHeld = hold.dirty || hold.held
  useEffect(() => {
    if (unseenHeld) return
    for (const jobId of doneHere.split(',')) if (jobId !== '') controller.markJobSeen(jobId)
  }, [controller, doneHere, unseenHeld])
  const generating = jobs.some(job => !isTerminal(job.state))
  // 重新生成中（spec 5.6）：元信息行换成进度行，正文换成骨架。有未保存的编辑时不换：编辑框卸载会丢掉没保存的字，旧正文照留。
  const streamingJob = jobs.find(job => !isTerminal(job.state))
  const showSkeleton = generating && !hold.dirty
  const pageJobs = showSkeleton && streamingJob !== undefined ? jobs.filter(job => job !== streamingJob) : jobs
  const latest = detail.versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const latestVersion = detail.versions.find(item => item.versionNo === latest)
  const problems = reviewProblems(version)
  const final = summary.status === 'saved'
  const [saving, setSaving] = useState(false)
  const [menu, setMenu] = useState<MenuRect | null>(null)
  const [metaOpen, setMetaOpen] = useState(false)
  const [showOriginals, setShowOriginals] = useState(false)
  const [deleting, setDeleting] = useState<number | null>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const { snapshot } = version
  const edited = Object.keys(version.edits).length

  // 最近一次失败、取消了、知道原来输入的重新生成。
  const lastFailed = jobs.findLast(job => canRetry(job)) ?? null

  const regenerate = (): void => {
    // 上一次重新生成失败、取消了：接着那次的排除项（「范围和排除项都还在」），失败的那条在面板里，发出后被取代。
    if (lastFailed !== null) {
      controller.reopenReviewJob(lastFailed)
      return
    }
    controller.openReviewComposer({
      scope: detail.scope,
      reviewId: summary.id,
      label: summary.scopeLabel,
      // 带上这一版发送时用户自己逐条排除的条目（不含连带排除和整类排除，那些在 snapshot.excluded 里），
      // 否则连带的块、会话、记录会被当成用户逐条排除，记进范围记忆（按现在的数据重新收集，X-01 边界）。
      exclusions: snapshot.requestedExclusions ?? [],
      truncate: snapshot.truncated.length > 0,
    })
  }

  const markFinal = async (): Promise<void> => {
    setSaving(true)
    try {
      await controller.api.call('reviews.save', { id: summary.id })
      controller.bump(['reviews'])
      controller.toast(t('review.marked'))
    } catch (error: unknown) {
      controller.toastError(error)
    } finally {
      setSaving(false)
    }
  }

  const askDelete = async (): Promise<void> => {
    const pending = await pendingProposalCount(controller, summary)
    if (pending !== null) setDeleting(pending)
  }

  const head = headParts(t, detail.scope, summary.scopeLabel, id => projects.data?.find(project => project.id === id)?.name ?? null)
  const usage = usageParts(version.usage)
  const usageText = usage === null
    ? null
    : [
      t('usage.input', { count: tokenText(usage.input) }),
      usage.cacheHit > 0 ? t('usage.cacheHit', { count: tokenText(usage.cacheHit) }) : '',
      t('usage.output', { count: tokenText(usage.output) }),
      usage.total === null ? '' : t('usage.total', { count: tokenText(usage.total) }),
    ].filter(part => part !== '').join(' · ')
  const generatedAt = dateTimeLabel(version.generatedAt, tz, today)
  const regenLabel = generating ? `${t('review.regenerate')}（${t('review.regenBusy')}）` : undefined

  return (
    <>
      <PageHead
        column="doc"
        back={back}
        crumb={<ListCrumb />}
        actions={(
          <>
            {generating
              ? <span className="db-tag db-tag-accent">{t('review.generatingTag')}</span>
              : <span className="db-tag" data-final={final ? '' : undefined}>{t(final ? 'review.status.final' : 'review.status.draft')}</span>}
            <VersionSelect
              versions={detail.versions}
              shown={version.id}
              requested={requested}
              loading={loading}
              locked={hold.dirty}
              editCounts={{ [version.id]: edited }}
              onSelect={onVersion}
            />
            <HeadSeparator />
            {generating
              ? (
                <Tooltip text={t('review.regenBusy')}>
                  <button
                    type="button"
                    className="db-btn db-btn-quiet db-ai-entry"
                    aria-disabled="true"
                    aria-label={regenLabel}
                  >
                    <Icon name="review" className="db-ai-entry-icon" />
                    <span>{t('review.regenerate')}</span>
                  </button>
                </Tooltip>
              )
              : <AiEntryButton text={t('review.regenerate')} icon="review" onOpen={regenerate} />}
            {final
              ? null
              : (
                <Button
                  label={t('review.markFinal')}
                  variant="primary"
                  disabled={saving || generating || hold.dirty}
                  onClick={() => {
                    run(markFinal())
                  }}
                />
              )}
            <Button
              ref={moreButton}
              label={t('review.more')}
              iconOnly
              icon="more"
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
                  label={t('review.more')}
                  triggerRef={moreButton}
                  onClose={() => {
                    setMenu(null)
                  }}
                  items={[
                    {
                      key: 'export',
                      label: t('review.menu.export'),
                      icon: <Icon name="external" />,
                      onSelect: () => {
                        run(exportReviews(controller, { reviewIds: [summary.id], versionId: version.id }, 1))
                      },
                    },
                    ...(edited === 0
                      ? []
                      : [{
                        key: 'originals',
                        label: showOriginals ? t('review.menu.hideOriginals') : t('review.menu.showOriginals'),
                        onSelect: () => {
                          setShowOriginals(value => !value)
                        },
                      }]),
                    { separator: true },
                    {
                      key: 'delete',
                      label: t('review.menu.delete'),
                      icon: <Icon name="trash" />,
                      danger: true,
                      onSelect: () => {
                        run(askDelete())
                      },
                    },
                  ]}
                />
              )}
          </>
        )}
      />
      <div className="db-page-scroll">
        <article className="db-review-doc db-col db-col-doc" aria-labelledby="db-review-title">
          <div className="db-review-head">
            {head.eyebrow.length === 0
              ? null
              : <div className="db-review-eyebrow">{head.eyebrow.flatMap((text, index) => (index === 0 ? [<span key={text}>{text}</span>] : [<span key={`dot${index}`}>·</span>, <span key={text}>{text}</span>]))}</div>}
            <h1 className="db-doc-title" id="db-review-title">{head.title}</h1>
            {showSkeleton && streamingJob !== undefined ? <ReviewGenerating job={streamingJob} /> : null}
            <div className="db-review-meta" hidden={showSkeleton && streamingJob !== undefined}>
              <span className="db-ai-mark db-ai-mark-tag"><Sparkle />{t('review.aiGenerated')}</span>
              <span>{generatedAt}</span>
              <span data-testid="review-coverage">{statsText(t, locale, snapshot.stats)}</span>
              <Popover
                open={metaOpen}
                onClose={() => {
                  setMetaOpen(false)
                }}
                label={t('review.details')}
                className="db-meta-pop"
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
                    {t('review.details')}
                    <Icon name="chevron-down" className="db-icon-12" />
                  </button>
                )}
              >
                <div className="db-popover-title" tabIndex={-1} data-autofocus="">{t('review.detailsTitle')}</div>
                <dl className="db-meta-list">
                  <dt>{t('review.detail.version')}</dt>
                  <dd>{t('review.versionItem', { no: version.versionNo, time: generatedAt })}</dd>
                  <dt>{t('review.detail.coverage')}</dt>
                  <dd>{statsText(t, locale, snapshot.stats)}</dd>
                  <dt>{t('review.detail.excluded')}</dt>
                  <dd>
                    {snapshot.excluded.length === 0
                      ? t('review.detail.count', { count: 0 })
                      : <RefList refs={snapshot.excluded} label={t('conversation.excludedList')} summary={t('review.detail.count', { count: snapshot.excluded.length })} />}
                  </dd>
                  <dt>{t('review.detail.truncated')}</dt>
                  <dd>
                    {snapshot.truncated.length === 0
                      ? t('review.detail.count', { count: 0 })
                      : <RefList refs={snapshot.truncated} label={t('conversation.truncatedList')} summary={t('review.detail.count', { count: snapshot.truncated.length })} />}
                  </dd>
                  <dt>{t('review.detail.material')}</dt>
                  <dd>{t('conversation.budget', { estimated: tokenText(snapshot.budget.estimated), limit: tokenText(snapshot.budget.limit) })}</dd>
                  <dt>{t('review.detail.model')}</dt>
                  <dd>{version.model === null ? t('review.detail.none') : version.model.name}</dd>
                  <dt>{t('review.detail.usage')}</dt>
                  <dd data-testid="usage">{usageText ?? t('review.detail.none')}</dd>
                </dl>
                <Notice role="note">{t('review.checkedNote')}</Notice>
              </Popover>
            </div>
          </div>
          {loadError === null
            ? null
            : (
              <p className="db-form-error" role="alert">
                {t('common.loadFailed', { reason: describeError(locale, loadError) })}
                {' '}
                <button type="button" className="db-btn db-btn-quiet db-btn-sm" onClick={onReload}>{t('common.reload')}</button>
              </p>
            )}
          <div className="db-review-notices">
            {problems.invalid > 0 || problems.missing > 0
              ? (
                <div className="db-notice db-notice-warn db-review-check" role="note" data-testid="review-problems">
                  <Icon name="warning" />
                  {/* 只写有的那一类：「0 条引用了……」读起来像是出了问题。 */}
                  <span>
                    {[
                      problems.invalid > 0 ? t('review.problems.invalid', { count: problems.invalid }) : '',
                      problems.missing > 0 ? t('review.problems.missing', { count: problems.missing }) : '',
                      t('review.problems.hint'),
                    ].filter(text => text !== '').join(locale === 'zh' ? '' : ' ')}
                  </span>
                  {generating
                    ? null
                    : (
                      <button type="button" className="db-btn db-btn-sm" onClick={regenerate}>
                        <Sparkle />
                        {t('review.regenerate')}
                      </button>
                    )}
                </div>
              )
              : null}
            {version.check.statsMismatches.length === 0
              ? null
              : (
                <div className="db-notice db-notice-warn db-review-check" role="note" data-testid="review-stats">
                  <Icon name="warning" />
                  <div>
                    <p>{t('review.statsMismatch')}</p>
                    <ul className="db-review-stats">
                      {version.check.statsMismatches.map(item => (
                        <li key={item.metric}>
                          {item.actual === null
                            ? t('review.statsUnknown', { metric: metricName(t, item.metric), quoted: item.quoted })
                            : t('review.statsDiffer', { metric: metricName(t, item.metric), quoted: item.quoted, actual: item.actual })}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
          </div>
          {pageJobs.length === 0
            ? null
            : (
              <Notices label={t('reviews.jobs')}>
                <div className="db-review-jobs db-rv-pagejobs">
                  {pageJobs.map(job => (
                    <JobStatus
                      key={job.jobId}
                      job={job}
                      // 这里没有预览：「重试」打开面板，按那次的输入预填，用户看过将发送的材料再发（红线 4）。
                      retry={{
                        run: () => {
                          controller.reopenReviewJob(job)
                        },
                      }}
                    />
                  ))}
                </div>
              </Notices>
            )}
          {version.versionNo === latest && !(hold.held && hold.dirty)
            ? null
            : (
              <div className="db-review-notices">
                {version.versionNo === latest
                  ? null
                  : (
                    <Notice
                      role="note"
                      action={(
                        <Button
                          label={t('review.viewLatest')}
                          size="sm"
                          // 有未保存的编辑时走 aria-disabled：点了只出提示（requestVersion），不换版本。
                          aria-disabled={hold.dirty ? true : undefined}
                          aria-label={hold.dirty ? `${t('review.viewLatest')}（${t('review.versionLockedLabel')}）` : undefined}
                          onClick={() => {
                            onVersion(null)
                          }}
                        />
                      )}
                    >
                      {t('review.oldVersion', { no: version.versionNo, latest })}
                    </Notice>
                  )}
                {hold.held && hold.dirty
                  ? (
                    <div data-testid="version-held">
                      <Notice tone="warn" role="status">
                        {t('review.heldNotice', { no: latest, time: latestVersion === undefined ? '' : dateTimeLabel(latestVersion.generatedAt, tz, today) })}
                      </Notice>
                    </div>
                  )
                  : null}
              </div>
            )}
          {/*
            按版本重新挂载：各条的键是「部分.序号」，不同版本里同一个键是不同的内容。重新生成完成时页面不卸载、直接换成新版本，
            不按版本挂载的话，旧版本里点过的「转成任务建议：已加入待确认」、编辑框和展开的原文会挂到新版本的同一位置上。
            有未保存的编辑时版本固定着（useVersionHold），key 不变，编辑框和文字都在。
          */}
          {showSkeleton && streamingJob !== undefined
            ? <div aria-hidden="true"><ReviewSkeleton /></div>
            : (
              <ReviewSections
                key={version.id}
                detail={detail}
                version={version}
                oneDay={singleDay(detail.scope)}
                onDirtyChange={hold.report}
                showOriginals={showOriginals}
              />
            )}
        </article>
      </div>
      {deleting === null
        ? null
        : (
          <DeleteReviewDialog
            name={summary.scopeLabel}
            versions={detail.versions.length}
            pending={deleting}
            onClose={() => {
              setDeleting(null)
            }}
            onDelete={async (reject) => {
              if (await removeReview(controller, summary, reject, deleting)) {
                setDeleting(null)
                // 回到来的那个列表：返回栈顶是复盘列表就原样返回（保留筛选）；否则按这份复盘的项目筛选
                if (backPage?.name === 'reviews') controller.goBack()
                else controller.navigate(summary.projectId === null ? { name: 'reviews' } : { name: 'reviews', projectId: summary.projectId })
              }
            }}
          />
        )}
    </>
  )
}

interface DeleteReviewDialogProps {
  name: string
  versions: number
  /** 它产生的、还在待确认里的建议数。 */
  pending: number
  onClose: () => void
  onDelete: (rejectPending: boolean) => Promise<void>
}

/** 删除复盘的确认框（spec 4.13）：名字行、影响表；还有待确认的建议时两张单选卡片，没选时危险按钮不可用，按钮文字跟着选项变。 */
/** 遮罩盖住整个窗口（含侧栏），所以挂到 .db-app 上。 */
function DeleteReviewDialog(props: DeleteReviewDialogProps): ReactElement | null {
  return <AppPortal><DeleteReviewBody {...props} /></AppPortal>
}

function DeleteReviewBody({ name, versions, pending, onClose, onDelete }: DeleteReviewDialogProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [choice, setChoice] = useState<'keep' | 'reject' | null>(null)
  const [busy, setBusy] = useState(false)
  let label = t('review.delete.button')
  if (choice === 'keep') label = t(pluralUiKey(locale, 'review.delete.buttonKeep', pending), { count: pending })
  if (choice === 'reject') label = t(pluralUiKey(locale, 'review.delete.buttonReject', pending), { count: pending })
  return (
    <Modal
      title={t('review.delete.title')}
      wide
      onClose={onClose}
      footer={(
        <>
          <Button label={t('common.cancel')} data-autofocus={pending === 0 ? '' : undefined} onClick={onClose} />
          <Button
            label={label}
            variant="danger-solid"
            disabled={busy || (pending > 0 && choice === null)}
            onClick={() => {
              setBusy(true)
              run(onDelete(choice === 'reject').finally(() => {
                setBusy(false)
              }))
            }}
          />
        </>
      )}
    >
      <p className="db-modal-message"><b>{name}</b></p>
      <div className="db-impact">
        <div className="db-impact-row">
          <span className="db-impact-key" data-kind="delete">{t('review.delete.keyDelete')}</span>
          <span className="db-impact-val">{t(pluralUiKey(locale, 'review.delete.rowVersions', versions), { count: versions })}</span>
        </div>
        <div className="db-impact-row">
          <span className="db-impact-key">{t('review.delete.keyKeep')}</span>
          <span className="db-impact-val">{t('review.delete.rowKeep')}</span>
        </div>
        <div className="db-impact-row">
          <span className="db-impact-key">{t('review.delete.keyMark')}</span>
          <span className="db-impact-val">{t('review.delete.rowMark')}</span>
        </div>
      </div>
      {pending === 0
        ? null
        : (
          <>
            <p style={{ marginTop: 8 }}>{t(pluralUiKey(locale, 'review.delete.pendingLead', pending), { count: pending })}</p>
            <ChoiceList
              label={t('review.delete.choiceLabel')}
              value={choice}
              onChange={setChoice}
              autoFocus
              items={[
                { value: 'keep', title: t('review.delete.keepProposals', { count: pending }), sub: t('review.delete.keepSub') },
                { value: 'reject', title: t('review.delete.rejectProposals', { count: pending }), sub: t('review.delete.rejectSub'), danger: true },
              ]}
            />
          </>
        )}
      <p className="db-modal-note">{t('review.delete.footnote')}</p>
    </Modal>
  )
}
