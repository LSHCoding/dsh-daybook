// 复盘页（需求 V-02 至 V-06、5.8、路径 C 4.5，design-spec 10.6、10.7）：
// 顶部：范围、状态（草稿 / 已保存）、版本切换、保存、重新生成、导出 .md、删除；
// 覆盖说明（任务、计划、会话、记录的数量，排除的和因预算未覆盖的条目可以展开，AT-15）、模型与用量（输入含缓存，缓存命中另列，
// 合计只在服务方报告时显示）；引用的校验结果（无效来源、缺少来源、与程序统计不符）；重新生成的进度；六个部分（ReviewSections）。
// 已有的复盘不需要 dsh 也能查看、编辑、保存、导出、删除（A-05、N-05）；只有重新生成要用模型。

import { useEffect, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, ReviewDetail } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { canRetry, isTerminal, jobsForReview } from '../ai/generation-model.ts'
import { JobStatus, UsageLine } from '../ai/GenerationStatus.tsx'
import { RefList, statsText } from '../ai/PreviewPanel.tsx'
import { useVersionHold, VersionSelect, type VersionHold } from '../ai/VersionSelect.tsx'
import type { VersionKind } from '../controller.ts'
import { useController, useMain, useRetainedQuery, useToday } from '../hooks.ts'
import { exportReviews, removeReview } from '../reviews/review-actions.ts'
import { metricName, reviewProblems, singleDay } from '../reviews/review-model.ts'
import { ReviewSections } from '../reviews/ReviewSections.tsx'

/** 来源的状态按现在的数据比对：记录、任务、时间块、会话、项目变了都要重读（AT-19）。 */
const DETAIL_KINDS: readonly VersionKind[] = ['reviews', 'entries', 'tasks', 'projects', 'blocks', 'sessions']

export function ReviewPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const controller = useController()
  // null：最新的版本。重新生成完成（版本数变多）时回到最新的，免得用户还停在旧版本上、以为新版本没出来；
  // 有未保存的编辑时例外，固定在正在改的这一版（useVersionHold）。
  const [versionId, setVersionId] = useState<Id | null>(null)
  // 换版本时留着正在显示的这一版，读到了再换（VersionSelect 的说明）。
  const detail = useRetainedQuery('reviews.get', versionId === null ? { id } : { id, versionId }, DETAIL_KINDS, id)
  const hold = useVersionHold('review', id, detail.data, versionId, setVersionId)

  if (detail.data === null) {
    return (
      <div className="db-page db-page-padded">
        {detail.error === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : (
            <div className="db-section">
              <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>
              <div className="db-row">
                <button
                  type="button"
                  className="db-button"
                  onClick={() => {
                    controller.navigate({ name: 'reviews' })
                  }}
                >
                  {t('review.backToList')}
                </button>
              </div>
            </div>
          )}
      </div>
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
        // 再选一次上次没读到的那一版：参数没变，重新读。
        if (next === versionId) detail.reload()
        else setVersionId(next)
      }}
      onReload={detail.reload}
    />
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

function ReviewView({ detail, requested, loading, loadError, hold, onVersion, onReload }: ReviewViewProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
  const { summary, version } = detail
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
  const latest = detail.versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const problems = reviewProblems(version)
  const [saving, setSaving] = useState(false)
  const { snapshot } = version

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
      // 带上这一版排除的条目，重新生成发出的材料和这一版一致（按现在的数据重新收集，X-01 边界）。
      exclusions: snapshot.excluded.map(ref => ref.id),
      truncate: snapshot.truncated.length > 0,
    })
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await controller.api.call('reviews.save', { id: summary.id })
      controller.bump(['reviews'])
      controller.toast(t('review.saved'))
    } catch (error: unknown) {
      controller.toastError(error)
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (await removeReview(controller, summary)) controller.navigate({ name: 'reviews' })
  }

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-review" aria-labelledby="db-review-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-review-title">{t('review.heading', { scope: summary.scopeLabel })}</h1>
          <span className="db-marker" data-status={summary.status}>{t(summary.status === 'saved' ? 'reviews.status.saved' : 'reviews.status.draft')}</span>
          <VersionSelect
            versions={detail.versions}
            shown={version.id}
            requested={requested}
            loading={loading}
            locked={hold.dirty}
            onSelect={onVersion}
          />
          <span className="db-spacer" />
          {summary.status === 'saved'
            ? null
            : (
              <button
                type="button"
                className="db-button db-button-primary"
                disabled={saving}
                onClick={() => {
                  run(save())
                }}
              >
                {t('review.save')}
              </button>
            )}
          <button type="button" className="db-button" disabled={generating} onClick={regenerate}>{t('review.regenerate')}</button>
          <button
            type="button"
            className="db-button"
            onClick={() => {
              run(exportReviews(controller, { reviewIds: [summary.id] }, 1))
            }}
          >
            {t('review.export')}
          </button>
          <button
            type="button"
            className="db-button db-button-danger"
            onClick={() => {
              run(remove())
            }}
          >
            {t('review.delete')}
          </button>
        </div>
        {loadError === null
          ? null
          : (
            <p className="db-form-error" role="alert">
              {t('common.loadFailed', { reason: describeError(locale, loadError) })}
              {' '}
              <button type="button" className="db-link" onClick={onReload}>{t('common.reload')}</button>
            </p>
          )}
        {version.versionNo === latest ? null : <p className="db-notice" role="note">{t('review.oldVersion', { no: version.versionNo, latest })}</p>}
        {hold.held && hold.dirty ? <p className="db-notice" role="note" data-testid="version-held">{t('review.versionHeld')}</p> : null}
        <div className="db-review-meta">
          <p className="db-muted">{t('review.generatedAt', { time: dateTimeLabel(version.generatedAt, tz, today) })}</p>
          <p data-testid="review-coverage">{t('review.coverage', { stats: statsText(t, locale, snapshot.stats) })}</p>
          {snapshot.excluded.length === 0
            ? null
            : <RefList refs={snapshot.excluded} label={t('conversation.excludedList')} summary={t('conversation.excluded', { count: snapshot.excluded.length })} />}
          {snapshot.truncated.length === 0
            ? null
            : <RefList refs={snapshot.truncated} label={t('conversation.truncatedList')} summary={t('conversation.truncated', { count: snapshot.truncated.length })} />}
          <p className="db-muted">{t('conversation.budget', { estimated: tokenText(snapshot.budget.estimated), limit: tokenText(snapshot.budget.limit) })}</p>
          <UsageLine model={version.model} usage={version.usage} />
        </div>
        <p className="db-notice" role="note">{t('review.checkedNote')}</p>
        {problems.invalid > 0 || problems.missing > 0
          ? (
            <div className="db-notice db-notice-warn" role="note" data-testid="review-problems">
              {/* 只写有的那一类：「0 条引用了……」读起来像是出了问题。 */}
              <p>
                {[
                  problems.invalid > 0 ? t('review.problems.invalid', { count: problems.invalid }) : '',
                  problems.missing > 0 ? t('review.problems.missing', { count: problems.missing }) : '',
                  t('review.problems.hint'),
                ].filter(text => text !== '').join(locale === 'zh' ? '' : ' ')}
              </p>
              {generating ? null : <button type="button" className="db-link" onClick={regenerate}>{t('review.regenerate')}</button>}
            </div>
          )
          : null}
        {version.check.statsMismatches.length === 0
          ? null
          : (
            <div className="db-notice db-notice-warn" role="note" data-testid="review-stats">
              <p>{t('review.statsMismatch')}</p>
              <ul className="db-summary-list">
                {version.check.statsMismatches.map(item => (
                  <li key={item.metric}>
                    {item.actual === null
                      ? t('review.statsUnknown', { metric: metricName(t, item.metric), quoted: item.quoted })
                      : t('review.statsDiffer', { metric: metricName(t, item.metric), quoted: item.quoted, actual: item.actual })}
                  </li>
                ))}
              </ul>
            </div>
          )}
        {jobs.map(job => (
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
        {/*
          按版本重新挂载：各条的键是「部分.序号」，不同版本里同一个键是不同的内容。重新生成完成时页面不卸载、直接换成新版本，
          不按版本挂载的话，旧版本里点过的「作为任务：已加入待确认」、编辑框和展开的原文会挂到新版本的同一位置上。
          有未保存的编辑时版本固定着（useVersionHold），key 不变，编辑框和文字都在。
        */}
        <ReviewSections
          key={version.id}
          detail={detail}
          version={version}
          oneDay={singleDay(detail.scope)}
          onRegenerate={generating ? null : regenerate}
          onDirtyChange={hold.report}
        />
      </section>
    </div>
  )
}
