// 复盘列表（需求 V-04、V-06、5.8，design-spec 10.7）：按项目和时间列出范围摘要、生成时间、状态（草稿 / 已保存）、版本数；
// 可以只看一个项目，按项目批量导出 Markdown；「新建复盘」打开范围选择与材料预览的面板。
// 上面列出还没看过的生成任务（进行中的可以看进度、取消；完成的可以打开；失败的说明原因，「重试」打开面板、按那次的输入预填）：
// 生成任务由主进程持有，关掉面板、离开页面后再回来据 gen.jobs 恢复显示（design-spec 10.7）。

import { useEffect, type ReactElement } from 'react'
import type { Id, Project } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { reviewListJobs } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { AiEntryButton } from '../ai/SendTarget.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { exportReviews } from '../reviews/review-actions.ts'
import { groupReviews } from '../reviews/review-model.ts'

export function ReviewsPage({ projectId }: { projectId?: Id | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const reviews = useQuery('reviews.list', projectId === undefined ? {} : { projectId }, ['reviews'])
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const allJobs = useMain(state => state.jobs)
  const jobs = reviewListJobs(allJobs)
  const names = new Map((projects.data ?? []).map(project => [project.id, project]))
  useEffect(() => {
    // 打开列表时再读一次主进程持有的任务：漏掉的进度事件（窗口刚建好时）以它为准补上。
    run(controller.refreshJobs())
  }, [controller])
  const groups = groupReviews(reviews.data ?? [])

  const nameOf = (id: Id | null): string => {
    if (id === null) return t('reviews.rangeGroup')
    const project = names.get(id)
    if (project === undefined) return t('proposals.unknownProject')
    return project.archivedAt === null ? project.name : t('reviewNew.archived', { name: project.name })
  }

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-reviews" aria-labelledby="db-reviews-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-reviews-title">{t('reviews.title')}</h1>
          <ProjectFilter projectId={projectId} projects={projects.data ?? []} />
          <span className="db-spacer" />
          <AiEntryButton
            primary
            text={t('reviews.new')}
            onOpen={() => {
              controller.openReviewComposer(projectId === undefined ? {} : { scope: { kind: 'project', projectId }, label: nameOf(projectId) })
            }}
          />
        </div>
        <p className="db-field-hint">{t('reviews.hint')}</p>
        {jobs.length === 0
          ? null
          : (
            <section className="db-section" aria-labelledby="db-reviews-jobs">
              <h2 className="db-section-title" id="db-reviews-jobs">{t('reviews.jobs')}</h2>
              {jobs.map(job => (
                <JobStatus
                  key={job.jobId}
                  job={job}
                  label={job.origin?.kind === 'review' ? t('job.scope', { label: job.origin.label }) : undefined}
                  onOpen={job.target === null
                    ? undefined
                    : () => {
                      const target = job.target
                      if (target === null) return
                      controller.navigate({ name: 'review', id: target.id })
                      controller.markJobSeen(job.jobId)
                    }}
                  // 这里没有预览：「重试」打开面板，按那次的输入预填，用户看过将发送的材料再发（红线 4）。
                  retry={{
                    run: () => {
                      controller.reopenReviewJob(job)
                    },
                  }}
                />
              ))}
            </section>
          )}
        {reviews.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, reviews.error) })}</p>}
        {reviews.data === null && reviews.error === null ? <p className="db-muted">{t('common.loading')}</p> : null}
        {reviews.data !== null && reviews.data.length === 0 ? <p className="db-empty">{t('reviews.empty')}</p> : null}
        {groups.map((group) => {
          const headingId = `db-reviews-group-${group.projectId ?? 'range'}`
          const groupProject = group.projectId
          return (
            <section key={group.projectId ?? 'range'} className="db-section" aria-labelledby={headingId}>
              <div className="db-section-head">
                <h2 className="db-section-title" id={headingId}>{nameOf(group.projectId)}</h2>
                {groupProject === null
                  ? null
                  : (
                    <button
                      type="button"
                      className="db-button db-button-small"
                      onClick={() => {
                        run(exportReviews(controller, { projectId: groupProject }, group.reviews.length))
                      }}
                    >
                      {t('reviews.exportProject')}
                    </button>
                  )}
              </div>
              <ul className="db-card-list">
                {group.reviews.map(review => (
                  <li key={review.id}>
                    <button
                      type="button"
                      className="db-card"
                      onClick={() => {
                        controller.navigate({ name: 'review', id: review.id })
                      }}
                    >
                      <span className="db-card-title">{review.scopeLabel}</span>
                      <span className="db-marker" data-status={review.status}>{t(review.status === 'saved' ? 'reviews.status.saved' : 'reviews.status.draft')}</span>
                      <span className="db-card-sub">
                        {t('reviews.cardSub', { time: dateTimeLabel(review.generatedAt, tz, today), versions: t('reviews.versions', { count: review.versionCount }) })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </section>
    </div>
  )
}

/** 只看一个项目（地址里带着，导航、项目页都可能带着项目跳过来）。下拉框改值就切换：只是筛选，不发送任何东西。 */
function ProjectFilter({ projectId, projects }: { projectId: Id | undefined; projects: readonly Project[] }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <label className="db-field-inline db-reviews-filter">
      <span className="db-field-label">{t('reviews.filter')}</span>
      <select
        className="db-select db-select-inline"
        value={projectId ?? ''}
        onChange={(event) => {
          const value = event.target.value
          controller.navigate(value === '' ? { name: 'reviews' } : { name: 'reviews', projectId: value })
        }}
      >
        <option value="">{t('reviews.filterAll')}</option>
        {projects.map(project => (
          <option key={project.id} value={project.id}>
            {project.archivedAt === null ? project.name : t('reviewNew.archived', { name: project.name })}
          </option>
        ))}
      </select>
    </label>
  )
}
