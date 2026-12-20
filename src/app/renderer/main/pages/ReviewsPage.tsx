// 复盘列表（V0.1.2 spec 5.11，需求 V-04、V-06）：列页面。页头「复盘」+ 项目筛选（文字按钮 + 菜单，写每个项目的份数）+「新建复盘」；
// 顶部是还没看过的生成任务（进行中的可以看进度、取消；完成的可以打开；失败的说明原因，「重试」打开面板、按那次的输入预填），
// 下面按项目分组列出文档行（范围标签、生成于 · 版本数、草稿 / 已确定），组头右端可以按项目批量导出 Markdown。
// 生成任务由主进程持有，关掉面板、离开页面后再回来据 gen.jobs 恢复显示（design-spec 10.7）。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { Id, Project, ReviewSummary } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { colorClass, dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuEntry, type MenuRect } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { reviewListJobs } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { AiEntryButton } from '../ai/SendTarget.tsx'
import { useBack, useController, useMain, useQuery, useToday } from '../hooks.ts'
import { ProjectIcon } from '../project/ProjectIcon.tsx'
import { exportReviews } from '../reviews/review-actions.ts'
import { groupReviews } from '../reviews/review-model.ts'

export function ReviewsPage({ projectId }: { projectId?: Id | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  // 全部复盘：筛选菜单里写每个项目的份数要用；没有筛选时它就是列表本身。
  const all = useQuery('reviews.list', {}, ['reviews'])
  const filtered = useQuery('reviews.list', projectId === undefined ? null : { projectId }, ['reviews'])
  const reviews = projectId === undefined ? all : filtered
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

  const openComposer = (): void => {
    controller.openReviewComposer(projectId === undefined ? {} : { scope: { kind: 'project', projectId }, label: nameOf(projectId) })
  }

  const loading = reviews.data === null && reviews.error === null
  const reviewsGroupLabel = t('reviews.jobs')
  return (
    <>
      <PageHead
        column
        title={t('reviews.title')}
        back={useBack()}
        after={<ProjectFilter projectId={projectId} projects={projects.data ?? []} reviews={all.data ?? []} nameOf={nameOf} />}
        actions={<AiEntryButton text={t('reviews.new')} icon="plus" onOpen={openComposer} />}
      />
      <div className="db-page-scroll" data-keep-scroll="rv-list">
        <div className="db-col db-rv-list">
          {jobs.length === 0
            ? null
            : (
              <section className="db-task-group db-rv-jobs" aria-label={reviewsGroupLabel}>
                <div className="db-task-group-head">
                  <h2 className="db-task-group-title">{reviewsGroupLabel}</h2>
                  <span className="db-count">{jobs.length}</span>
                </div>
                <div className="db-rv-job-list">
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
                </div>
              </section>
            )}
          {reviews.error === null
            ? null
            : (
              <div className="db-rv-loaderr">
                <div className="db-inline-error" role="alert">
                  <Icon name="warning" />
                  <span>{t('common.loadFailed', { reason: describeError(locale, reviews.error) })}</span>
                  <Button size="sm" label={t('reviews.retry')} onClick={reviews.reload} />
                </div>
              </div>
            )}
          {loading ? <ListSkeleton label={t('reviews.loading')} /> : null}
          {reviews.data !== null && reviews.data.length === 0
            ? (
              projectId === undefined
                ? (
                  <EmptyState
                    className="db-rv-empty"
                    icon={<ProjectIcon name="review" className="db-icon-20" />}
                    title={t('reviews.empty')}
                    text={t('reviews.empty.text')}
                    action={<div className="db-rv-empty-actions"><Button variant="primary" icon="plus" label={t('reviews.new')} onClick={openComposer} /></div>}
                  />
                )
                : (
                  <EmptyState
                    className="db-rv-empty"
                    icon={<ProjectIcon name="review" className="db-icon-20" />}
                    title={t('reviews.emptyFiltered.title', { name: nameOf(projectId) })}
                    action={(
                      <div className="db-rv-empty-actions">
                        <Button
                          label={t('reviews.emptyFiltered.all')}
                          onClick={() => {
                            controller.navigate({ name: 'reviews' })
                            // 按钮随空状态一起卸载，焦点交给页头的筛选按钮，键盘用户不用从头 Tab
                            requestAnimationFrame(() => {
                              document.querySelector<HTMLElement>('.db-rv-filter')?.focus()
                            })
                          }}
                        />
                      </div>
                    )}
                  />
                )
            )
            : null}
          <RowGroups groups={groups} projects={names} nameOf={nameOf} tz={tz} today={today} />
        </div>
      </div>
    </>
  )
}

interface ProjectFilterProps {
  projectId: Id | undefined
  projects: readonly Project[]
  reviews: readonly ReviewSummary[]
  nameOf: (id: Id | null) => string
}

/** 页名后面的「全部项目 ⌄」：文字按钮 + 菜单。有复盘的项目在前，分隔线下面是还没有复盘的，每项右侧写份数（0 也写）。选了就切换，不发送任何东西。 */
function ProjectFilter({ projectId, projects, reviews, nameOf }: ProjectFilterProps): ReactElement {
  const controller = useController()
  const t = useT()
  const button = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<MenuRect | null>(null)
  // 份数和选中后列表里的行数同一个口径：日期范围复盘覆盖了这个项目也算一份
  const count = (id: Id): number => reviews.filter(review => review.projectIds.includes(id)).length
  const name = projectId === undefined ? t('reviews.filterAll') : nameOf(projectId)
  const pick = (id: Id | undefined) => (): void => {
    controller.navigate(id === undefined ? { name: 'reviews' } : { name: 'reviews', projectId: id })
  }
  const item = (project: Project): MenuEntry => ({
    key: project.id,
    label: nameOf(project.id),
    role: 'menuitemradio',
    checked: projectId === project.id,
    // 0 份的写成带 data-rv-zero 的 span，CSS 把它淡一档（reviews.md 22、120）
    hint: count(project.id) === 0 ? <span data-rv-zero="">0</span> : String(count(project.id)),
    onSelect: pick(project.id),
  })
  const withReviews = projects.filter(project => count(project.id) > 0)
  const without = projects.filter(project => count(project.id) === 0)
  const items: MenuEntry[] = [
    { key: 'all', label: t('reviews.filterAll'), role: 'menuitemradio', checked: projectId === undefined, onSelect: pick(undefined) },
    ...(withReviews.length === 0 ? [] : [{ separator: true } as const, ...withReviews.map(item)]),
    ...(without.length === 0 ? [] : [{ separator: true } as const, ...without.map(item)]),
  ]
  const selected = projectId === undefined ? undefined : projects.find(project => project.id === projectId)
  return (
    <>
      <Tooltip text={t('reviews.filterTip')}>
        <button
          ref={button}
          type="button"
          className={`db-btn db-btn-quiet db-rv-filter${selected === undefined ? '' : ` ${colorClass(selected.color)}`}`}
          role="combobox"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          aria-label={t('reviews.filter')}
          aria-description={t('reviews.filterAria', { name })}
          onClick={() => {
            setMenu(menu === null ? button.current?.getBoundingClientRect() ?? null : null)
          }}
        >
          {selected === undefined ? null : <span className="db-dot" aria-hidden="true" />}
          <span className="db-truncate">{name}</span>
          <Icon name="chevron-down" className="db-icon-12" />
        </button>
      </Tooltip>
      {menu === null
        ? null
        : (
          <ContextMenu
            anchor={{ rect: menu }}
            label={t('reviews.filter')}
            alignStart
            minWidth={260}
            triggerRef={button}
            onClose={() => {
              setMenu(null)
            }}
            items={items}
          />
        )}
    </>
  )
}

function ListSkeleton({ label }: { label: string }): ReactElement {
  const row = (width: number): ReactElement => (
    <div className="db-rv-skel-row">
      <Skeleton width={16} height={16} />
      <div className="db-rv-skel-text">
        <Skeleton width={`${width}%`} height={12} />
        <Skeleton width={`${Math.round(width * 0.6)}%`} height={10} />
      </div>
    </div>
  )
  return (
    <div className="db-rv-loading" role="status" aria-label={label}>
      <div className="db-task-group">
        <Skeleton width={120} height={12} style={{ margin: '12px 8px 10px' }} />
        {row(46)}
        {row(40)}
      </div>
      <div className="db-task-group">
        <Skeleton width={96} height={12} style={{ margin: '12px 8px 10px' }} />
        {row(42)}
      </div>
    </div>
  )
}

interface RowGroupsProps {
  groups: ReturnType<typeof groupReviews>
  projects: ReadonlyMap<Id, Project>
  nameOf: (id: Id | null) => string
  tz: string
  today: ReturnType<typeof useToday>
}

/** 文档行：跨组一个 roving 停点（↑↓ Home End 移动，回车打开）。 */
function RowGroups({ groups, projects, nameOf, tz, today }: RowGroupsProps): ReactElement | null {
  const controller = useController()
  const t = useT()
  const root = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<Id | null>(null)
  if (groups.length === 0) return null
  const ids = groups.flatMap(group => group.reviews.map(review => review.id))
  const stop = active !== null && ids.includes(active) ? active : ids[0]

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const rows = [...(root.current?.querySelectorAll<HTMLElement>('[data-roving="rv-rows"]') ?? [])]
    const at = rows.findIndex(row => row === document.activeElement)
    if (at === -1) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))
    rows[next]?.focus()
  }

  return (
    <div ref={root} onKeyDown={onKeyDown}>
      {groups.map((group) => {
        const headingId = `db-reviews-group-${group.projectId ?? 'range'}`
        const groupProject = group.projectId
        const project = groupProject === null ? undefined : projects.get(groupProject)
        return (
          <section key={group.projectId ?? 'range'} className="db-task-group db-rv-group" aria-labelledby={headingId}>
            <div className="db-task-group-head">
              <h2 className={`db-task-group-title db-rv-group-title${project === undefined ? '' : ` ${colorClass(project.color)}`}`} id={headingId}>
                {groupProject === null ? <Icon name="calendar" className="db-icon-12" /> : <span className="db-dot" aria-hidden="true" />}
                <span className="db-truncate">{nameOf(group.projectId)}</span>
              </h2>
              <span className="db-count">{group.reviews.length}</span>
              {groupProject === null
                ? null
                : (
                  <Button
                    variant="quiet"
                    size="sm"
                    icon="external"
                    label={t('reviews.export')}
                    className="db-rv-export"
                    aria-label={t('reviews.exportProject')}
                    tip={t('reviews.exportProject')}
                    onClick={() => {
                      run(exportReviews(controller, { projectId: groupProject }, group.reviews.length))
                    }}
                  />
                )}
            </div>
            {group.reviews.map((review) => {
              const status = t(review.status === 'saved' ? 'review.status.final' : 'review.status.draft')
              const meta = t('reviews.cardSub', {
                time: dateTimeLabel(review.generatedAt, tz, today),
                versions: t(review.versionCount === 1 ? 'reviews.versionsOne' : 'reviews.versions', { count: review.versionCount }),
              })
              return (
                <button
                  key={review.id}
                  type="button"
                  className="db-rv-row db-focus-inset"
                  data-roving="rv-rows"
                  data-fk={`rvRow:${review.id}`}
                  tabIndex={review.id === stop ? 0 : -1}
                  aria-label={[review.scopeLabel, status, meta].join(t('common.listSeparator'))}
                  onFocus={() => {
                    setActive(review.id)
                  }}
                  onClick={() => {
                    // 压返回栈：页头的「‹ 复盘」回到刚才的筛选，滚动位置和焦点也还原（换页会清返回栈，回来就是无筛选的列表顶部）
                    controller.jump({ name: 'review', id: review.id }, t('nav.reviews'))
                  }}
                >
                  <span className="db-rv-row-icon"><ProjectIcon name="review" /></span>
                  <span className="db-rv-row-text">
                    <span className="db-rv-row-title" title={review.scopeLabel}>{review.scopeLabel}</span>
                    <span className="db-rv-row-meta">{meta}</span>
                  </span>
                  <span className="db-tag" data-final={review.status === 'saved' ? '' : undefined}>{status}</span>
                </button>
              )
            })}
          </section>
        )
      })}
    </div>
  )
}
