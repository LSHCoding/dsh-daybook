// 复盘、规划、待确认、对话记录页的完整功能属于后续切片（S10、S12、S13）。这里只如实列出已有的内容：
// 列表方法读得到就列出来，读不到就说明原因；不放还不能用的按钮。

import { useState, type ReactElement, type ReactNode } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'

function LaterNotice({ error }: { error: ErrorInfo | null }): ReactElement {
  const t = useT()
  const locale = useLocale()
  return (
    <>
      <p className="db-notice" role="note">{t('later.notice')}</p>
      {error === null ? null : <p className="db-form-error" role="alert">{t('later.unavailable', { reason: describeError(locale, error) })}</p>}
    </>
  )
}

function PageFrame({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded" aria-label={title}>
        <div className="db-toolbar">
          <h1 className="db-toolbar-title">{title}</h1>
        </div>
        {children}
      </section>
    </div>
  )
}

export function ReviewsPage({ projectId }: { projectId?: string | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const reviews = useQuery('reviews.list', projectId === undefined ? {} : { projectId }, ['reviews'])
  return (
    <PageFrame title={t('reviews.title')}>
      <LaterNotice error={reviews.error} />
      {reviews.data !== null && reviews.data.length === 0 ? <p className="db-empty">{t('reviews.empty')}</p> : null}
      <ul className="db-card-list">
        {(reviews.data ?? []).map(review => (
          <li key={review.id}>
            <button
              type="button"
              className="db-card"
              onClick={() => {
                controller.navigate({ name: 'review', id: review.id })
              }}
            >
              <span className="db-card-title">{review.scopeLabel}</span>
              <span className="db-marker">{t(review.status === 'saved' ? 'reviews.status.saved' : 'reviews.status.draft')}</span>
              <span className="db-card-sub">{`${dateTimeLabel(review.generatedAt, tz, today)} · ${t('reviews.versions', { count: review.versionCount })}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </PageFrame>
  )
}

export function ReviewPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const review = useQuery('reviews.get', { id }, ['reviews'])
  const summary = review.data?.summary ?? null
  return (
    <PageFrame title={summary === null ? t('review.title') : `${t('review.title')} · ${summary.scopeLabel}`}>
      <LaterNotice error={review.error} />
      {summary === null
        ? null
        : (
          <p className="db-muted">
            {`${t(summary.status === 'saved' ? 'reviews.status.saved' : 'reviews.status.draft')} · ${dateTimeLabel(summary.generatedAt, tz, today)} · ${t('reviews.versions', { count: summary.versionCount })}`}
          </p>
        )}
    </PageFrame>
  )
}

export function PlanPage({ id }: { id?: string | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const plans = useQuery('plans.list', {}, ['plans'])
  return (
    <PageFrame title={t('plan.title')}>
      <LaterNotice error={plans.error} />
      {plans.data !== null && plans.data.length === 0 ? <p className="db-empty">{t('plans.empty')}</p> : null}
      <ul className="db-card-list">
        {(plans.data ?? []).map(plan => (
          <li key={plan.id}>
            <button
              type="button"
              className="db-card"
              aria-current={plan.id === id ? 'true' : undefined}
              onClick={() => {
                controller.navigate({ name: 'plan', id: plan.id })
              }}
            >
              <span className="db-card-title">{`${t(plan.horizon === 'day' ? 'plans.horizon.day' : 'plans.horizon.next7')} · ${plan.startDate}`}</span>
              <span className="db-card-sub">{`${dateTimeLabel(plan.updatedAt, tz, today)} · ${t('reviews.versions', { count: plan.versionCount })}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </PageFrame>
  )
}

const PROPOSAL_KIND_KEYS: Record<string, UiKey> = {
  create_task: 'proposals.kind.create_task',
  create_time_block: 'proposals.kind.create_time_block',
  save_entry: 'proposals.kind.save_entry',
}

const PROPOSAL_STATUS_KEYS: Record<string, UiKey> = {
  pending: 'proposals.status.pending',
  created: 'proposals.status.created',
  rejected: 'proposals.status.rejected',
}

export function ProposalsPage({ tab }: { tab?: 'pending' | 'processed' | undefined }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [current, setCurrent] = useState<'pending' | 'processed'>(tab ?? 'pending')
  const proposals = useQuery('proposals.list', { tab: current }, ['proposals'])
  return (
    <PageFrame title={t('proposals.title')}>
      <div className="db-filter" role="group" aria-label={t('proposals.title')}>
        {(['pending', 'processed'] as const).map(value => (
          <button
            key={value}
            type="button"
            className="db-chip"
            aria-pressed={current === value}
            onClick={() => {
              setCurrent(value)
              controller.navigate({ name: 'proposals', tab: value })
            }}
          >
            {t(value === 'pending' ? 'proposals.tab.pending' : 'proposals.tab.processed')}
          </button>
        ))}
      </div>
      <LaterNotice error={proposals.error} />
      {proposals.data !== null && proposals.data.length === 0 ? <p className="db-empty">{t('proposals.empty')}</p> : null}
      <ul className="db-rows">
        {(proposals.data ?? []).map(view => (
          <li key={view.proposal.id} className="db-proposal-row">
            <span className="db-marker">{t(PROPOSAL_KIND_KEYS[view.proposal.kind] ?? 'proposals.kind.create_task')}</span>
            <span>{view.originLabel}</span>
            {view.taskTitle === null ? null : <span className="db-muted">{view.taskTitle}</span>}
            <span className="db-muted">{dateTimeLabel(view.proposal.createdAt, tz, today)}</span>
            <span className="db-marker">{t(PROPOSAL_STATUS_KEYS[view.proposal.status] ?? 'proposals.status.pending')}</span>
          </li>
        ))}
      </ul>
    </PageFrame>
  )
}

export function ConversationPage({ id }: { id: string }): ReactElement {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const conversation = useQuery('conversations.get', { id }, ['conversations'])
  const summary = conversation.data?.summary ?? null
  return (
    <PageFrame title={summary === null ? t('conversation.title') : `${t('conversation.title')} · ${summary.scopeLabel}`}>
      <LaterNotice error={conversation.error} />
      {summary === null ? null : <p className="db-muted">{dateTimeLabel(summary.startedAt, tz, today)}</p>}
    </PageFrame>
  )
}
