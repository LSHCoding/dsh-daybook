// 新建复盘、重新生成复盘的侧滑面板（需求 V-01、V-02、4.5，design-spec 10.7）：
// 范围（项目 / 日期范围 / 项目 + 日期范围；日期预设今天、昨天、本周、上周、自定义）→ 材料覆盖预览（X-01：数量、排除、缺口、预算；
// 没有任何记录时预先提示「只有计划和统计……」，AT-17）→ 生成（按钮旁写「将发送到：{profile} · {模型名}」，第一次先过使用说明）。
// 生成后面板里显示进度、原始输出和取消；完成时跳到这份复盘。失败、取消留在面板里说明原因，范围和排除项都还在，「重试」由用户点，
// 发出的是面板现在显示、预览过的范围和排除项（红线 4：发送前看到的就是要发出的），不是第一次的请求。
// 复盘列表、复盘页上失败的任务点「重试」也是打开这个面板（按那次发出时的输入预填，失败的那条显示在面板里）。
// 关掉面板不取消生成（任务由主进程持有），进度在复盘列表上看。重新生成时范围固定为那份复盘的范围，结果是它的新版本。

import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { scopeKey } from '../../../../shared/materials.ts'
import type { Id, LocalDate, Project, Scope, WeekStart } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { shortDate } from '../../format.ts'
import { useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { isTerminal } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel, PREVIEW_KINDS } from '../ai/PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, EMPTY_SELECTION, selectionOf, type PreviewSelection } from '../ai/preview-model.ts'
import { SendTargetLine, useAiAvailability } from '../ai/SendTarget.tsx'
import type { ReviewComposerRequest } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import {
  DATE_PRESETS, formRange, initialScopeForm, narrowerScope, projectChecked, scopeFromForm, withProjectChecked, type DatePreset,
  type ScopeForm, type ScopeKind, type ScopeProblem,
} from './review-model.ts'

export function ReviewComposerHost(): ReactElement | null {
  const request = useMain(state => state.reviewComposer)
  // seq 每次打开都不同：换了范围、从别处再打开都是一个新面板。jobId 变化不重新挂载。
  return request === null ? null : <ReviewComposer key={request.seq} request={request} />
}

const PROBLEM_KEYS = {
  'no-project': 'reviewNew.problem.no-project',
  'invalid-range': 'reviewNew.problem.invalid-range',
  'no-source': 'reviewNew.problem.no-source',
} as const satisfies Record<ScopeProblem, string>

function ReviewComposer({ request }: { request: ReviewComposerRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const today = useToday()
  const weekStart = useMain(state => state.prefs?.weekStart ?? 1)
  const regenerate = request.reviewId !== null && request.scope !== null
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const activeIds = (projects.data ?? []).filter(project => project.archivedAt === null).map(project => project.id)
  const [form, setForm] = useState<ScopeForm>(() => initialScopeForm(request.scope, today))
  const [selection, setSelection] = useState<PreviewSelection>(() => ({
    exclusions: request.exclusions, excludeTypes: request.excludeTypes, truncate: request.truncate,
  }))
  const [startError, setStartError] = useState<ErrorInfo | null>(null)
  const [busy, setBusy] = useState(false)
  // 同步的「正在发起」标记：busy 要等第一次使用说明关掉后才设，连点两下时只靠 state 挡不住（同 CoachPanel）。
  const sending = useRef(false)
  const job = useMain(state => (request.jobId === null ? null : (state.jobs.find(item => item.jobId === request.jobId) ?? null)))

  // 日期范围按未归档项目算勾选了哪些：项目列表读到之前不组范围，不然按「一个项目都没有」先读一次预览（预填的范围更是这样）。
  const projectsPending = projects.data === null && projects.error === null
  const built = regenerate && request.scope !== null
    ? { scope: request.scope, problem: null }
    : form.kind === 'range' && projectsPending
      ? { scope: null, problem: null }
      : scopeFromForm(form, activeIds, today, weekStart)
  const scope = built.scope
  const key = scope === null ? '' : scopeKey(scope)
  const previewParams = scope === null
    ? null
    : { scope, exclusions: [...selection.exclusions], excludeTypes: [...selection.excludeTypes], truncate: selection.truncate }
  const preview = useRetainedQuery('materials.preview', previewParams, PREVIEW_KINDS, key)
  const data = preview.data
  const basis = preview.dataParams === null ? null : selectionOf(preview.dataParams)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const running = job !== null && !isTerminal(job.state)
  // 完成了：面板马上跳到那份复盘（下面的 effect），这一下不再显示输入和卡片。
  const finished = job?.state === 'done'
  // 只有显示的就是这次勾选的预览时才能发送（同 CoachPanel：发送前看到的就是要发出的，红线 4）。
  const canSend = scope !== null && data !== null && !preview.loading && preview.error === null
    && budget !== null && budgetAllowsSending(budget) && availability.kind === 'ready' && !busy && !running

  useEffect(() => {
    // 面板发起的生成完成了：跳到这份复盘（V-02），面板关掉，提示算看过。
    // 这份复盘的页面上有未保存的编辑时例外：新版本没换上去，用户还没看到，由复盘页等用户切过去时再记。
    if (job?.state !== 'done' || job.target === null) return
    const held = controller.jobHeldByEdits(job)
    controller.closeReviewComposer(request.seq)
    controller.navigate({ name: 'review', id: job.target.id })
    if (!held) controller.markJobSeen(job.jobId)
  }, [controller, job, request.seq])

  const close = (): void => {
    controller.closeReviewComposer(request.seq)
  }

  /**
   * 改范围：范围变了时这次的排除项、截取不再适用（它们是对着另一组材料做的）。
   * 例外：只切换「含收件箱」「含无项目任务」时别的材料还是同一组。这时清掉的话，刚排除的内容会回到发送列表，
   * 而预览里的提示正是叫用户去勾「含无项目任务」（红线 4）。
   */
  const updateForm = (next: ScopeForm): void => {
    const nextScope = scopeFromForm(next, activeIds, today, weekStart).scope
    setForm(next)
    const sameScope = scope !== null && nextScope !== null && scopeKey(nextScope) === key
    if (!sameScope && !differOnlyInIncludes(form, next)) setSelection(EMPTY_SELECTION)
  }

  const restore = async (): Promise<void> => {
    if (scope === null) return
    try {
      await controller.api.call('materials.restoreExclusions', { scope })
      preview.reload()
      controller.toast(t('preview.restored'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const generate = async (): Promise<void> => {
    // canSend 已经要求发送目标就绪，TypeScript 经这个常量收窄了 availability。
    if (!canSend || sending.current) return
    sending.current = true
    const host = availability.host
    try {
      if (!(await controller.ensureAiNotice(host))) return
      setBusy(true)
      setStartError(null)
      const previous = job
      const jobId = await controller.generateReview({
        request: { scope, exclusions: [...selection.exclusions], excludeTypes: [...selection.excludeTypes], truncate: selection.truncate },
        reviewId: request.reviewId,
        label: data.scopeLabel,
        hostId: host.id,
      })
      // 上一次失败、取消的任务（面板里发起的，或从复盘列表、复盘页「重试」带进来的）被这一次取代：它的提示一起关掉。
      if (previous !== null && isTerminal(previous.state)) controller.dismissJob(previous.jobId)
      controller.trackComposerJob(request.seq, jobId)
    } catch (failure: unknown) {
      run(controller.refreshStatus())
      setStartError(errorInfoOf(failure))
      // 发送时按当前数据重新收集（X-01 边界）：数据变了导致超出预算时，预览也要按新数据显示。
      preview.reload()
    } finally {
      setBusy(false)
      sending.current = false
    }
  }

  // 超出预算时「缩小范围」（X-01）：重新生成的范围固定，不能缩小，只能排除或截取。
  const narrowed = scope === null || regenerate ? null : narrowerScope(scope, today)
  const narrow = narrowed === null || (narrowed.kind !== 'range' && narrowed.kind !== 'project-range')
    ? undefined
    : (
      <button
        type="button"
        className="db-button db-button-small"
        onClick={() => {
          updateForm(formOfScope(form, narrowed))
        }}
      >
        {scope?.kind === 'project'
          ? t('reviewNew.narrowProject', { range: rangeText(t, narrowed.from, narrowed.to) })
          : t('reviewNew.narrowTo', { range: rangeText(t, narrowed.from, narrowed.to) })}
      </button>
    )

  const title = regenerate
    ? t('reviewNew.regenerateTitle', { scope: data?.scopeLabel ?? request.label ?? '' })
    : t('reviewNew.title')

  return (
    <Modal
      drawer
      title={title}
      onClose={close}
      footer={(
        <>
          {running ? <span className="db-modal-hint" role="status">{t('reviewNew.closeHint')}</span> : null}
          <button type="button" className="db-button" onClick={close}>{running || job !== null ? t('common.close') : t('common.cancel')}</button>
          {running || finished
            ? null
            : (
              <button
                type="button"
                className="db-button db-button-primary"
                disabled={!canSend}
                onClick={() => {
                  run(generate())
                }}
              >
                {busy ? t('reviewNew.generating') : t('reviewNew.generate')}
              </button>
            )}
        </>
      )}
    >
      {running || finished
        ? null
        : (
          <>
            {regenerate
              ? <p className="db-field-hint">{t('reviewNew.regenerateNote')}</p>
              : <ScopePicker form={form} projects={projects.data ?? []} today={today} weekStart={weekStart} onChange={updateForm} />}
            {built.problem === null
              ? (
                <MaterialPreviewPanel
                  preview={data}
                  basis={basis}
                  loading={preview.loading}
                  error={preview.error}
                  onReload={preview.reload}
                  selection={selection}
                  onSelectionChange={setSelection}
                  onRestoreRemembered={() => {
                    run(restore())
                  }}
                  narrow={narrow}
                  noEntriesNote={t('preview.noEntries.review')}
                  noProjectOption={!regenerate}
                />
              )
              : <p className="db-notice" role="note">{t(PROBLEM_KEYS[built.problem])}</p>}
          </>
        )}
      {/*
        任务的卡片在进行中和结束后都在这同一个位置（上下两块输入只在没在生成时出现）：卡片一直挂着，它的状态区在失败、取消时
        才会被读屏读出来。重试由面板来发：发出的是上面现在显示、预览过的范围和排除项，面板不能发送时也不能点。
        完成时不再显示（面板马上跳到那份复盘，读屏另有一句提示）。
      */}
      {job === null || finished
        ? null
        : (
          <JobStatus
            key={job.jobId}
            job={job}
            retry={{
              run: () => {
                run(generate())
              },
              disabled: !canSend,
            }}
          />
        )}
      {running || finished
        ? null
        : (
          <>
            {/* 发送目标行紧挨着卡片的「重试」和底部的「生成复盘」：两个都按它发送。 */}
            <SendTargetLine availability={availability} />
            {startError === null ? null : <ErrorText error={startError} onBeforeAction={close} />}
          </>
        )}
    </Modal>
  )
}

/**
 * 两张表单是否只差「含收件箱」「含无项目任务」这两个勾选。比表单不比范围：只勾一个来源时取消它，范围暂时是 null，
 * 再勾回来时这一轮的排除项也要还在。
 */
function differOnlyInIncludes(a: ScopeForm, b: ScopeForm): boolean {
  const neither = { includeInbox: false, includeNoProject: false }
  return JSON.stringify({ ...a, ...neither }) === JSON.stringify({ ...b, ...neither })
}

function rangeText(t: ReturnType<typeof useT>, from: LocalDate, to: LocalDate): string {
  return from === to ? shortDate(from) : t('reviewNew.rangeText', { from: shortDate(from), to: shortDate(to) })
}

/** 「缩小范围」后的表单：日期改为自定义的新起止，只看项目时改为项目 + 日期范围。 */
function formOfScope(form: ScopeForm, scope: Scope): ScopeForm {
  switch (scope.kind) {
    case 'project-range': return { ...form, kind: 'project-range', projectId: scope.projectId, preset: 'custom', from: scope.from, to: scope.to }
    case 'range': return { ...form, kind: 'range', preset: 'custom', from: scope.from, to: scope.to }
    case 'project': return { ...form, kind: 'project', projectId: scope.projectId }
    case 'task': return form
  }
}

const KIND_KEYS = {
  'project': 'reviewNew.kind.project',
  'range': 'reviewNew.kind.range',
  'project-range': 'reviewNew.kind.projectRange',
} as const satisfies Record<ScopeKind, string>

const PRESET_KEYS = {
  today: 'reviewNew.preset.today',
  yesterday: 'reviewNew.preset.yesterday',
  thisWeek: 'reviewNew.preset.thisWeek',
  lastWeek: 'reviewNew.preset.lastWeek',
  custom: 'reviewNew.preset.custom',
} as const satisfies Record<DatePreset, string>

interface ScopePickerProps {
  form: ScopeForm
  projects: readonly Project[]
  today: LocalDate
  weekStart: WeekStart
  onChange: (next: ScopeForm) => void
}

/** 范围选择（V-01）：三选一；日 / 周回顾只是日期预设，走同一流程。 */
function ScopePicker({ form, projects, today, weekStart, onChange }: ScopePickerProps): ReactElement {
  const t = useT()
  const name = useId()
  const projectSelectId = useId()
  const needsProject = form.kind !== 'range'
  const needsRange = form.kind !== 'project'
  const active = projects.filter(project => project.archivedAt === null)
  const range = formRange(form, today, weekStart)
  return (
    <fieldset className="db-scope-picker">
      <legend className="db-field-label">{t('reviewNew.scope')}</legend>
      <div className="db-segmented" role="radiogroup" aria-label={t('reviewNew.scope')}>
        {(['project', 'range', 'project-range'] as const).map(kind => (
          <label key={kind} className="db-segmented-option">
            <input
              type="radio"
              name={name}
              checked={form.kind === kind}
              onChange={() => {
                onChange({ ...form, kind })
              }}
            />
            {t(KIND_KEYS[kind])}
          </label>
        ))}
      </div>
      {needsProject
        ? (
          <div className="db-field">
            <label className="db-field-label" htmlFor={projectSelectId}>{t('reviewNew.project')}</label>
            <select
              id={projectSelectId}
              className="db-select"
              value={form.projectId ?? ''}
              onChange={(event) => {
                onChange({ ...form, projectId: event.target.value === '' ? null : event.target.value })
              }}
            >
              <option value="" disabled>{t('reviewNew.projectPlaceholder')}</option>
              {projects.map(project => (
                <option key={project.id} value={project.id}>
                  {project.archivedAt === null ? project.name : t('reviewNew.archived', { name: project.name })}
                </option>
              ))}
            </select>
          </div>
        )
        : null}
      {needsRange
        ? (
          <div className="db-field">
            <span className="db-field-label">{t('reviewNew.dates')}</span>
            <div className="db-filter" role="group" aria-label={t('reviewNew.dates')}>
              {DATE_PRESETS.map(preset => (
                <button
                  key={preset}
                  type="button"
                  className="db-chip"
                  aria-pressed={form.preset === preset}
                  onClick={() => {
                    // 切到自定义时从当前预设的起止开始改。
                    const base = preset === 'custom' && range !== null ? { from: range.from, to: range.to } : {}
                    onChange({ ...form, ...base, preset })
                  }}
                >
                  {t(PRESET_KEYS[preset])}
                </button>
              ))}
            </div>
            {form.preset === 'custom'
              ? (
                <div className="db-field-row">
                  <label className="db-field">
                    <span className="db-field-label">{t('reviewNew.from')}</span>
                    <input
                      type="date"
                      className="db-input"
                      value={form.from}
                      onChange={(event) => {
                        onChange({ ...form, from: event.target.value })
                      }}
                    />
                  </label>
                  <label className="db-field">
                    <span className="db-field-label">{t('reviewNew.to')}</span>
                    <input
                      type="date"
                      className="db-input"
                      value={form.to}
                      onChange={(event) => {
                        onChange({ ...form, to: event.target.value })
                      }}
                    />
                  </label>
                </div>
              )
              : null}
            {range === null ? null : <p className="db-field-hint">{t('reviewNew.rangeSummary', { range: rangeText(t, range.from, range.to) })}</p>}
          </div>
        )
        : null}
      {form.kind === 'range'
        ? <RangeSources form={form} projects={active} onChange={onChange} />
        : null}
    </fieldset>
  )
}

/** 日期范围包含的项目（默认全部未归档项目，10.1）、是否含收件箱和无项目任务（都要显式勾选）。 */
interface RangeSourcesProps {
  form: ScopeForm
  projects: readonly Project[]
  onChange: (next: ScopeForm) => void
}

function RangeSources({ form, projects, onChange }: RangeSourcesProps): ReactElement {
  const t = useT()
  const toggle = (id: Id, checked: boolean): void => {
    onChange(withProjectChecked(form, projects.map(project => project.id), id, checked))
  }
  return (
    <div className="db-field">
      <span className="db-field-label">{t('reviewNew.projects')}</span>
      {projects.length === 0 ? <p className="db-field-hint">{t('nav.noProjects')}</p> : null}
      <ul className="db-check-list" aria-label={t('reviewNew.projects')}>
        {projects.map(project => (
          <li key={project.id}>
            <label className="db-check-label">
              <input
                type="checkbox"
                checked={projectChecked(form, project.id)}
                onChange={(event) => {
                  toggle(project.id, event.target.checked)
                }}
              />
              {project.name}
            </label>
          </li>
        ))}
      </ul>
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={form.includeInbox}
          onChange={(event) => {
            onChange({ ...form, includeInbox: event.target.checked })
          }}
        />
        {t('reviewNew.includeInbox')}
      </label>
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={form.includeNoProject}
          onChange={(event) => {
            onChange({ ...form, includeNoProject: event.target.checked })
          }}
        />
        {t('reviewNew.includeNoProject')}
      </label>
    </div>
  )
}
