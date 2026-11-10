// 规划页（需求 P-01 至 P-04、5.9、路径 D 4.6，design-spec 10.8）：
// - 没有指定规划时：输入（PlanInputsForm）、生成的进度和失败、已有的规划；新建的生成完成时总控跳到那份规划；
// - 指定了规划时：这一版用的输入（可用时间、任务数、是否纳入记录、修改要求）、覆盖说明、模型与用量、版本切换、
//   草案（PlanDraft）、「修改要求再生成」（写一句修改要求，生成新版本，旧版本保留；生成前同样先看预览）。
// 规划失败、取消或只查看都不改日历；生成任务由主进程持有，完成时有提示（总控）。

import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, PlanDetail } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel, shortDate } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { isTerminal, jobsForPlan } from '../ai/generation-model.ts'
import { JobStatus, UsageLine } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel, RefList, statsText, useRetainedQuery } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { SendTargetLine, useAiAvailability } from '../ai/SendTarget.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { horizonDates, requestOf, windowsByDate } from '../plans/plan-model.ts'
import { dayLabel, PlanDraft } from '../plans/PlanDraft.tsx'
import { PLAN_PREVIEW_KINDS, PlanInputsForm, planSelectionOf } from '../plans/PlanInputsForm.tsx'

export function PlanPage({ id }: { id?: Id | undefined }): ReactElement {
  return id === undefined ? <NewPlan /> : <PlanDetailPage key={id} id={id} />
}

function NewPlan(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
  const jobs = jobsForPlan(allJobs, null)
  const plans = useQuery('plans.list', {}, ['plans'])
  useEffect(() => {
    // 打开规划页时再读一次主进程持有的任务（同复盘列表）。
    run(controller.refreshJobs())
  }, [controller])
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-plan-page" aria-labelledby="db-plan-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-plan-title">{t('plan.title')}</h1>
        </div>
        <p className="db-field-hint">{t('plan.hint')}</p>
        <PlanInputsForm jobs={jobs} />
        {jobs.map(job => (
          <JobStatus
            key={job.jobId}
            job={job}
            // 在这一页上完成的新规划由总控直接跳过去；窗口重新载入后从 gen.jobs 恢复的、完成了还没看的，要能从这里打开。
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
        <section className="db-section" aria-labelledby="db-plans-list">
          <h2 className="db-section-title" id="db-plans-list">{t('plans.previous')}</h2>
          {plans.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, plans.error) })}</p>}
          {plans.data !== null && plans.data.length === 0 ? <p className="db-empty db-empty-small">{t('plans.empty')}</p> : null}
          <ul className="db-card-list">
            {[...(plans.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).map(plan => (
              <li key={plan.id}>
                <button
                  type="button"
                  className="db-card"
                  onClick={() => {
                    controller.navigate({ name: 'plan', id: plan.id })
                  }}
                >
                  <span className="db-card-title">{horizonText(t, plan.horizon, plan.startDate)}</span>
                  <span className="db-card-sub">{`${dateTimeLabel(plan.updatedAt, tz, today)} · ${t('reviews.versions', { count: plan.versionCount })}`}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </section>
    </div>
  )
}

/** 规划覆盖的日子：「一天 · 11-12」「未来七天 · 11-11 至 11-17」。 */
function horizonText(t: ReturnType<typeof useT>, horizon: 'day' | 'next7', startDate: string): string {
  const dates = horizonDates(horizon, startDate)
  const first = dates.at(0) ?? startDate
  const last = dates.at(-1) ?? startDate
  const range = first === last ? shortDate(first) : t('plan.headingRange', { from: shortDate(first), to: shortDate(last) })
  return `${t(horizon === 'day' ? 'plans.horizon.day' : 'plans.horizon.next7')} · ${range}`
}

function PlanDetailPage({ id }: { id: Id }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [versionId, setVersionId] = useState<Id | null>(null)
  // 草案的校验按当前日历重算（AT-23）：时间块、任务变了都要重读。
  const detail = useQuery('plans.get', versionId === null ? { id } : { id, versionId }, ['plans', 'blocks', 'tasks', 'projects'])
  const count = detail.data?.versions.length ?? null
  const lastCount = useRef<number | null>(null)
  useEffect(() => {
    // 修改要求再生成完成（版本数变多）时回到最新的一版。
    if (count === null) return
    if (lastCount.current !== null && count > lastCount.current) setVersionId(null)
    lastCount.current = count
  }, [count])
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
                    controller.navigate({ name: 'plan' })
                  }}
                >
                  {t('plan.backToNew')}
                </button>
              </div>
            </div>
          )}
      </div>
    )
  }
  return <PlanDetailView detail={detail.data} onVersion={setVersionId} />
}

function PlanDetailView({ detail, onVersion }: { detail: PlanDetail; onVersion: (id: Id | null) => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
  const { summary, version } = detail
  // 完成了的就是正在看的这份规划，记为看过，不再挂「规划已生成」；进行中、失败的照常显示（同复盘页）。
  const related = jobsForPlan(allJobs, summary.id)
  const jobs = related.filter(job => job.state !== 'done')
  const doneHere = related.filter(job => job.state === 'done').map(job => job.jobId).join(',')
  useEffect(() => {
    for (const jobId of doneHere.split(',')) if (jobId !== '') controller.markJobSeen(jobId)
  }, [controller, doneHere])
  const generating = jobs.some(job => !isTerminal(job.state))
  const latest = detail.versions.reduce((max, item) => Math.max(max, item.versionNo), 0)
  const { snapshot, request } = version
  const [revising, setRevising] = useState(false)
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-plan-page" aria-labelledby="db-plan-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-plan-title">{t('plan.heading', { range: horizonText(t, summary.horizon, summary.startDate) })}</h1>
          <label className="db-field-inline db-review-version">
            <span className="db-field-label">{t('review.version')}</span>
            <select
              className="db-select db-select-inline"
              value={version.id}
              onChange={(event) => {
                const next = detail.versions.find(item => item.id === event.target.value)
                onVersion(next === undefined || next.versionNo === latest ? null : next.id)
              }}
            >
              {[...detail.versions].sort((a, b) => b.versionNo - a.versionNo).map(item => (
                <option key={item.id} value={item.id}>
                  {t('review.versionOption', { no: item.versionNo, total: latest, time: dateTimeLabel(item.generatedAt, tz, today) })}
                </option>
              ))}
            </select>
          </label>
          <span className="db-spacer" />
          <button
            type="button"
            className="db-button"
            disabled={generating}
            aria-expanded={revising}
            onClick={() => {
              setRevising(value => !value)
            }}
          >
            {t('plan.revise')}
          </button>
          <button
            type="button"
            className="db-button"
            onClick={() => {
              controller.navigate({ name: 'plan' })
            }}
          >
            {t('plan.newPlan')}
          </button>
        </div>
        {version.versionNo === latest ? null : <p className="db-notice" role="note">{t('plan.oldVersion', { no: version.versionNo, latest })}</p>}
        <dl className="db-facts db-plan-facts">
          <div className="db-facts-wide">
            <dt>{t('plan.windows')}</dt>
            <dd>
              {request.windows.length === 0
                ? t('plan.noWindow')
                : (
                  <ul className="db-plan-window-summary">
                    {windowsByDate(request.windows).map(group => (
                      <li key={group.date}>{`${dayLabel(locale, group.date)} ${group.windows.map(w => `${w.start}–${w.end}`).join(t('common.listSeparator'))}`}</li>
                    ))}
                  </ul>
                )}
            </dd>
          </div>
          <div>
            <dt>{t('plan.tasksShort')}</dt>
            <dd>{t('plan.tasksCount', { count: request.taskIds.length })}</dd>
          </div>
          <div>
            <dt>{t('plan.entriesShort')}</dt>
            <dd>{request.includeEntries ? t('plan.entriesIncluded') : t('plan.entriesNotIncluded')}</dd>
          </div>
          {request.note === ''
            ? null
            : (
              <div className="db-facts-wide">
                <dt>{t('plan.note')}</dt>
                <dd className="db-prewrap">{request.note}</dd>
              </div>
            )}
        </dl>
        <div className="db-review-meta">
          <p className="db-muted">{t('review.generatedAt', { time: dateTimeLabel(version.generatedAt, tz, today) })}</p>
          <p>{t('review.coverage', { stats: statsText(t, locale, snapshot.stats) })}</p>
          {snapshot.excluded.length === 0
            ? null
            : <RefList refs={snapshot.excluded} label={t('conversation.excludedList')} summary={t('conversation.excluded', { count: snapshot.excluded.length })} />}
          {snapshot.truncated.length === 0
            ? null
            : <RefList refs={snapshot.truncated} label={t('conversation.truncatedList')} summary={t('conversation.truncated', { count: snapshot.truncated.length })} />}
          <p className="db-muted">{t('conversation.budget', { estimated: tokenText(snapshot.budget.estimated), limit: tokenText(snapshot.budget.limit) })}</p>
          <UsageLine model={version.model} usage={version.usage} />
        </div>
        <p className="db-notice" role="note">{t('plan.checkedNote')}</p>
        {jobs.map(job => <JobStatus key={job.jobId} job={job} />)}
        {revising && !generating
          ? (
            <ReviseForm
              detail={detail}
              onStarted={() => {
                setRevising(false)
              }}
            />
          )
          : null}
        <PlanDraft key={version.id} detail={detail} />
      </section>
    </div>
  )
}

/**
 * 修改要求再生成（P-02、4.6）：写一句修改要求，按这一版的输入重新生成新版本，提示词里带上上一版和要求；旧版本保留。
 * 生成前同样先看将发送的内容（发送前总有预览，需求覆盖审查 1），排除项沿用这一版的、可以再改。
 */
function ReviseForm({ detail, onStarted }: { detail: PlanDetail; onStarted: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const noteId = useId()
  const base = requestOf(detail.version)
  const [note, setNote] = useState('')
  const [selection, setSelection] = useState<PreviewSelection>(() => planSelectionOf(base))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)
  const sending = useRef(false)
  const request = { ...base, exclusions: [...selection.exclusions], truncate: selection.truncate }
  const preview = useRetainedQuery('plans.preview', { request }, PLAN_PREVIEW_KINDS, `revise:${detail.version.id}`)
  const data = preview.data
  const basis = preview.dataParams === null ? null : planSelectionOf(preview.dataParams.request)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const canSend = note.trim() !== '' && data !== null && !preview.loading && preview.error === null && budget !== null && budgetAllowsSending(budget)
    && availability.kind === 'ready' && !busy

  const generate = async (): Promise<void> => {
    if (!canSend || sending.current) return
    sending.current = true
    const host = availability.host
    try {
      if (!(await controller.ensureAiNotice(host))) return
      setBusy(true)
      setError(null)
      await controller.generatePlan({ request, planId: detail.summary.id, note: note.trim(), hostId: host.id })
      onStarted()
    } catch (failure: unknown) {
      run(controller.refreshStatus())
      setError(errorInfoOf(failure))
      preview.reload()
    } finally {
      setBusy(false)
      sending.current = false
    }
  }

  return (
    <section className="db-section db-plan-revise" aria-labelledby="db-plan-revise">
      <h2 className="db-section-title" id="db-plan-revise">{t('plan.revise')}</h2>
      <label className="db-field" htmlFor={noteId}>
        <span className="db-field-label">{t('plan.noteLabel')}</span>
        <textarea
          id={noteId}
          className="db-textarea"
          rows={2}
          value={note}
          placeholder={t('plan.notePlaceholder')}
          onChange={(event) => {
            setNote(event.target.value)
          }}
        />
      </label>
      <p className="db-field-hint">{t('plan.reviseHint')}</p>
      <MaterialPreviewPanel
        preview={data}
        basis={basis}
        loading={preview.loading}
        error={preview.error}
        onReload={preview.reload}
        selection={selection}
        onSelectionChange={setSelection}
        typeExclusion={false}
        noEntriesNote={t('preview.noEntries.plan')}
      />
      <SendTargetLine availability={availability} />
      {error === null ? null : <ErrorText error={error} />}
      <div className="db-row">
        <span className="db-spacer" />
        <button
          type="button"
          className="db-button db-button-primary"
          disabled={!canSend}
          onClick={() => {
            run(generate())
          }}
        >
          {t('plan.reviseGenerate')}
        </button>
      </div>
    </section>
  )
}
