// 规划页（需求 P-01 至 P-04、5.9、路径 D 4.6，design-spec 10.8）：
// - 没有指定规划时：输入（PlanInputsForm，新建规划的进度、失败和重试也在里面）、已有的规划；新建的生成完成时总控跳到那份规划；
// - 指定了规划时：这一版用的输入（可用时间、任务数、是否纳入记录、修改要求）、覆盖说明、模型与用量、版本切换、
//   草案（PlanDraft）、「修改要求再生成」（写一句修改要求，生成新版本，旧版本保留；生成前同样先看预览）。
//   修改再生成失败、取消后修改要求不丢（AT-24）：卡片上写着那句要求，「重试」打开表单、按那次的输入预填，用户看过预览再发（红线 4）。
// 规划失败、取消或只查看都不改日历；生成任务由主进程持有，完成时有提示（总控）。

import { useEffect, useId, useRef, useState, type MutableRefObject, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { Id, PlanDetail } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { canRetry, isTerminal, jobsForPlan, type GenJob } from '../ai/generation-model.ts'
import { JobStatus, UsageLine } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel, RefList, statsText } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { SendTargetLine, useAiAvailability } from '../ai/SendTarget.tsx'
import { useVersionHold, VersionSelect, type VersionHold } from '../ai/VersionSelect.tsx'
import type { VersionKind } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import { horizonDates, requestOf, windowsByDate } from '../plans/plan-model.ts'
import { dayLabel, PlanDraft } from '../plans/PlanDraft.tsx'
import { PLAN_PREVIEW_KINDS, PlanInputsForm, planSelectionOf } from '../plans/PlanInputsForm.tsx'

/** 草案的校验按当前日历重算（AT-23）：时间块、任务变了都要重读。 */
const DETAIL_KINDS: readonly VersionKind[] = ['plans', 'blocks', 'tasks', 'projects']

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
  // 新建的、不知道属于哪份规划的生成任务：卡片在 PlanInputsForm 里，挨着它的「生成」（重试由它来发）。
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
  // null：最新的版本。修改要求再生成完成（版本数变多）时回到最新的一版；有未保存的编辑时例外，固定在正在改的这一版（useVersionHold）。
  const [versionId, setVersionId] = useState<Id | null>(null)
  // 换版本时留着正在显示的这一版，读到了再换（VersionSelect 的说明）。
  const detail = useRetainedQuery('plans.get', versionId === null ? { id } : { id, versionId }, DETAIL_KINDS, id)
  const hold = useVersionHold('plan', id, detail.data, versionId, setVersionId)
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
  return (
    <PlanDetailView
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

interface PlanDetailViewProps {
  detail: PlanDetail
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

/** 开着的「修改要求再生成」表单：seq 每次打开都不同（重新挂载）；from 是它接着改的那次失败、取消了的修改再生成。 */
interface ReviseOpen {
  seq: number
  from: string | null
}

/** 修改再生成的卡片上写那句修改要求：失败后用户知道输入还在、「重试」会预填什么（AT-24）。 */
function noteLabel(t: Translate, job: GenJob): string | undefined {
  return job.origin?.kind === 'plan' && job.origin.note !== '' ? t('job.note', { note: job.origin.note }) : undefined
}

function PlanDetailView({ detail, requested, loading, loadError, hold, onVersion, onReload }: PlanDetailViewProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const allJobs = useMain(state => state.jobs)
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
  const reviseSeq = useRef(0)
  const openRevise = (from: GenJob | null): void => {
    reviseSeq.current += 1
    setRevise({ seq: reviseSeq.current, from: from?.jobId ?? null })
  }
  // 表单接着改的那一次：它的卡片放进表单里，挨着表单的「生成新版本」（重试就是它），外面不再列一次。
  const fromId = revise === null ? null : revise.from
  const from = fromId === null ? null : (jobs.find(job => job.jobId === fromId) ?? null)
  // 最近一次失败、取消了、知道原来输入的修改再生成：工具栏的「修改要求再生成」也从它接着改，修改要求不用重写。
  const lastFailed = jobs.findLast(job => canRetry(job)) ?? null
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-plan-page" aria-labelledby="db-plan-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-plan-title">{t('plan.heading', { range: horizonText(t, summary.horizon, summary.startDate) })}</h1>
          <VersionSelect
            versions={detail.versions}
            shown={version.id}
            requested={requested}
            loading={loading}
            locked={hold.dirty}
            onSelect={onVersion}
          />
          <span className="db-spacer" />
          <button
            type="button"
            className="db-button"
            disabled={generating}
            aria-expanded={revise !== null && !generating}
            onClick={() => {
              if (revise === null) openRevise(lastFailed)
              else setRevise(null)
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
        {loadError === null
          ? null
          : (
            <p className="db-form-error" role="alert">
              {t('common.loadFailed', { reason: describeError(locale, loadError) })}
              {' '}
              <button type="button" className="db-link" onClick={onReload}>{t('common.reload')}</button>
            </p>
          )}
        {version.versionNo === latest ? null : <p className="db-notice" role="note">{t('plan.oldVersion', { no: version.versionNo, latest })}</p>}
        {hold.held && hold.dirty ? <p className="db-notice" role="note" data-testid="version-held">{t('review.versionHeld')}</p> : null}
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
        {revise !== null && !generating
          ? (
            <ReviseForm
              key={revise.seq}
              detail={detail}
              from={from}
              onStarted={() => {
                setRevise(null)
              }}
            />
          )
          : null}
        <PlanDraft key={version.id} detail={detail} onDirtyChange={hold.report} />
      </section>
    </div>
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
 * 发送状态也放在这一层：请求在途时版本变了（用户换下拉框、恢复的任务完成），下面的 ReviseSend 重新挂载，
 * 状态放在它里面的话新实例的按钮又能点，主进程不去重，多点一次就多一次模型调用、多一个版本；这次的失败也写到已卸载的实例上，页面看不到。
 * 预览里的排除项也放在这一层（红线 4）：放在 ReviseSend 里的话版本一变就重置，修改要求和发送按钮却都还在，
 * 用户点一次「生成新版本」，刚排除的记录就发给了模型。
 */
function ReviseForm({ detail, from, onStarted }: ReviseFormProps): ReactElement {
  const t = useT()
  const noteId = useId()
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
      {/* 换版本时这部分重新开始，只重置预览：预览按新的这一版的输入和表单里的排除项重新读。 */}
      <ReviseSend
        key={detail.version.id}
        detail={detail}
        from={from}
        note={note}
        sending={{ busy, setBusy, error, setError, inFlight }}
        selection={selection}
        onSelectionChange={setSelection}
        onStarted={onStarted}
      />
    </section>
  )
}

/**
 * 生成前同样先看将发送的内容（发送前总有预览，需求覆盖审查 1）。排除项在 ReviseForm 里：
 * 打开时沿用这一版的（接着改时是那次的），可以再改，换版本时不丢。
 */
function ReviseSend({ detail, from, note, sending, selection, onSelectionChange, onStarted }: ReviseFormProps & {
  note: string
  sending: ReviseSending
  selection: PreviewSelection
  onSelectionChange: (next: PreviewSelection) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const { busy, setBusy, error, setError, inFlight } = sending
  const base = requestOf(detail.version)
  const request = { ...base, exclusions: [...selection.exclusions], truncate: selection.truncate }
  const preview = useRetainedQuery('plans.preview', { request }, PLAN_PREVIEW_KINDS, `revise:${detail.version.id}`)
  const data = preview.data
  const basis = preview.dataParams === null ? null : planSelectionOf(preview.dataParams.request)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const canSend = note.trim() !== '' && data !== null && !preview.loading && preview.error === null && budget !== null && budgetAllowsSending(budget)
    && availability.kind === 'ready' && !busy

  const generate = async (): Promise<void> => {
    if (!canSend || inFlight.current) return
    inFlight.current = true
    const host = availability.host
    try {
      if (!(await controller.ensureAiNotice(host))) return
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
        noEntriesNote={t('preview.noEntries.plan')}
      />
      {from === null
        ? null
        : (
          <JobStatus
            key={from.jobId}
            job={from}
            retry={{
              run: () => {
                run(generate())
              },
              disabled: !canSend,
            }}
          />
        )}
      {/* 发送目标行紧挨着卡片的「重试」和下面的「生成新版本」：两个都按它发送。 */}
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
    </>
  )
}
