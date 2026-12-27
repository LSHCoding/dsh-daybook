// 新建复盘、重新生成复盘的右侧抽屉（V0.1.2 spec 5.11，需求 V-01、V-02、4.5，design-spec 10.7）：
// 范围（项目 / 日期范围 / 项目 + 日期范围；日期按钮打开日期范围浮层）→ 材料覆盖预览（X-01：数量、排除、缺口、预算；
// 没有任何记录时预先提示「只有计划和统计……」，AT-17）→ 生成（底栏写「将发送到：{profile} ·」和选模型的按钮，第一次先过一屏使用说明）。
// 生成后抽屉里显示任务条目、这次发出的内容和复盘草稿的骨架；完成时跳到这份复盘。失败、取消留在抽屉里说明原因，范围和排除项都还在，
// 「重试」由用户点，发出的是抽屉现在显示、预览过的范围和排除项（红线 4：发送前看到的就是要发出的），不是第一次的请求。
// 复盘列表、复盘页上失败的任务点「重试」也是打开这个抽屉（按那次发出时的输入预填，失败的那条显示在抽屉里）。
// 关掉抽屉不取消生成（任务由主进程持有），进度在复盘列表上看。重新生成时范围固定为那份复盘的范围，结果是它的新版本。

import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { materialTypeName } from '../../../../shared/i18n/common.ts'
import { scopeKey } from '../../../../shared/materials.ts'
import type { Id, LocalDate, MaterialPreview, Project, Scope, WeekStart } from '../../../../shared/types.ts'
import { chosenName, tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, shortDate } from '../../format.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { AiFirstUse } from '../../ui/AiFirstUse.tsx'
import { AiMark } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { DateRangePopover, dateRangeText } from '../../ui/DateRangePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { SelectButton, type SelectOption } from '../../ui/SelectButton.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { isTerminal } from '../ai/generation-model.ts'
import { JobStatus } from '../ai/GenerationStatus.tsx'
import { MaterialPreviewPanel, PREVIEW_KINDS } from '../ai/PreviewPanel.tsx'
import {
  budgetAllowsSending, budgetState, EMPTY_SELECTION, itemState, selectionOf, type PreviewSelection,
} from '../ai/preview-model.ts'
import { SendTargetLine, SendTargetNotice, useAiAvailability, useGenModel } from '../ai/SendTarget.tsx'
import type { ReviewComposerRequest } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useQuery, useRetainedQuery, useToday } from '../hooks.ts'
import {
  formRange, initialScopeForm, narrowerScope, presetRange, projectChecked, scopeFromForm, withProjectChecked, type DatePreset,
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

/** 发起时的快照（「这次发出的」）：点「生成复盘」那一刻面板显示的材料，之后预览重读也不变。 */
interface SentSnapshot {
  jobId: string | null
  rows: Array<readonly [string, string]>
}

function ReviewComposer({ request }: { request: ReviewComposerRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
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
  // 第一次使用 AI 的说明（抽屉里的一屏，不另起对话框）。
  const [notice, setNotice] = useState(false)
  const [sent, setSent] = useState<SentSnapshot | null>(null)
  // 同步的「正在发起」标记：busy 要等一轮渲染后才设，连点两下时只靠 state 挡不住（同 CoachPanel）。
  const sending = useRef(false)
  const generateButton = useRef<HTMLButtonElement>(null)
  // 点了「缩小范围」以后要把焦点交给「生成复盘」；原生 disabled 的按钮接不住焦点，要等新预览可用（canSend）再给
  const focusGenerate = useRef(false)
  const whyId = useId()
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
  const model = useGenModel()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  const running = job !== null && !isTerminal(job.state)
  // 完成了：面板马上跳到那份复盘（下面的 effect），这一下不再显示输入和卡片。
  const finished = job?.state === 'done'
  // 只有显示的就是这次勾选的预览时才能发送（同 CoachPanel：发送前看到的就是要发出的，红线 4）。
  const canSend = scope !== null && data !== null && !preview.loading && preview.error === null
    && budget !== null && budgetAllowsSending(budget) && availability.kind === 'ready' && !busy && !running
  const why = canSend || running || finished || scope === null
    ? ''
    : whyText(t, { error: preview.error !== null, over: budget !== null && !budgetAllowsSending(budget), availability })

  useEffect(() => {
    if (!canSend || !focusGenerate.current) return
    focusGenerate.current = false
    generateButton.current?.focus()
  }, [canSend])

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

  /** 发出去：任务由主进程持有；成功后面板显示任务条目（trackComposerJob）。 */
  const start = async (): Promise<void> => {
    if (scope === null || data === null || availability.kind !== 'ready') return
    sending.current = true
    const host = availability.host
    const snapshot = sentRows(t, locale, data, selection, `${host.profile} · ${chosenName(t, model, host)}`)
    try {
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
      setSent({ jobId, rows: snapshot })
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

  const generate = (): void => {
    if (!canSend || sending.current) return
    if (controller.needsAiNotice()) {
      setNotice(true)
      return
    }
    run(start())
  }

  /** 第一次使用的说明里点「知道了，继续」：记进偏好再发出（偏好写不进去时照样继续，错误另有提示）。 */
  const acknowledge = async (): Promise<void> => {
    if (sending.current) return
    sending.current = true
    try {
      await controller.acknowledgeAiNotice()
    } finally {
      sending.current = false
    }
    setNotice(false)
    await start()
  }

  // 超出预算时「缩小范围」（X-01）：重新生成的范围固定，不能缩小，只能排除或截取。
  const narrowed = scope === null || regenerate ? null : narrowerScope(scope, today)
  const narrow = narrowed === null || (narrowed.kind !== 'range' && narrowed.kind !== 'project-range')
    ? undefined
    : (
      <Button
        size="sm"
        label={scope?.kind === 'project'
          ? t('reviewNew.narrowProject', { range: rangeText(t, narrowed.from, narrowed.to) })
          : t('reviewNew.narrowTo', { range: rangeText(t, narrowed.from, narrowed.to) })}
        onClick={() => {
          updateForm(formOfScope(form, narrowed))
          // 「缩小范围」后焦点去「生成复盘」：点的这一刻它还是 disabled，focus() 无效，由上面的 effect 在新预览可用时再给
          focusGenerate.current = true
        }}
      />
    )

  const title = regenerate
    ? t('reviewNew.regenerateTitle', { scope: data?.scopeLabel ?? request.label ?? '' })
    : t('reviewNew.title')
  const showForm = !running && !finished && !notice

  let footer: ReactElement
  if (notice) {
    footer = (
      <>
        <SendTargetLine availability={availability} model={model} />
        <span className="db-spacer" />
        <Button
          label={t('common.cancel')}
          onClick={() => {
            // 回到材料，什么都不发送；焦点回到「生成复盘」。
            setNotice(false)
            setTimeout(() => generateButton.current?.focus(), 0)
          }}
        />
        <Button
          variant="primary"
          label={t('aiNotice.continue')}
          data-autofocus=""
          onClick={() => {
            run(acknowledge())
          }}
        />
      </>
    )
  } else if (running) {
    footer = (
      <>
        <span className="db-rv-foot-hint" role="status">{t('reviewNew.closeHint')}</span>
        <span className="db-spacer" />
        <Button label={t('common.close')} data-autofocus="" onClick={close} />
      </>
    )
  } else {
    footer = (
      <>
        <SendTargetLine availability={availability} model={model} />
        <span className="db-spacer" />
        <span className="db-live-region" id={whyId}>{why}</span>
        <Button label={job !== null ? t('common.close') : t('common.cancel')} onClick={close} />
        {finished
          ? null
          : (
            <Button
              ref={generateButton}
              variant="primary"
              label={busy ? t('reviewNew.generating') : t('reviewNew.generate')}
              disabled={!canSend}
              aria-describedby={canSend || why === '' ? undefined : whyId}
              onClick={generate}
            />
          )}
      </>
    )
  }

  return (
    <Modal drawer closeButton title={title} onClose={notice ? () => { setNotice(false) } : close} footer={footer}>
      {notice && data !== null && availability.kind === 'ready'
        ? (
          <AiFirstUse
            rows={sentRows(t, locale, data, selection, `${availability.host.profile} · ${chosenName(t, model, availability.host)}`)}
            profile={availability.host.profile}
            model={chosenName(t, model, availability.host)}
          />
        )
        : null}
      {/*
        任务的卡片在进行中和结束后都在这同一个位置：卡片一直挂着，它的状态区在失败、取消时才会被读屏读出来。
        重试由抽屉来发：发出的是下面现在显示、预览过的范围和排除项，抽屉不能发送时也不能点。
        完成时不再显示（抽屉马上跳到那份复盘）。
      */}
      {job === null || finished || notice
        ? null
        : (
          <JobStatus
            key={job.jobId}
            job={job}
            retry={{
              run: generate,
              disabled: !canSend,
            }}
          />
        )}
      {running ? <RunningBody sent={sent !== null && sent.jobId === request.jobId ? sent : null} /> : null}
      {showForm
        ? (
          <>
            <SendTargetNotice availability={availability} className="db-rv-callout" />
            {regenerate
              ? <FixedScope scope={request.scope} label={data?.scopeLabel ?? request.label ?? ''} projects={projects.data ?? []} />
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
              : <ProblemPlaceholder text={t(PROBLEM_KEYS[built.problem])} />}
            {startError === null ? null : <div className="db-rv-starterr"><ErrorText error={startError} onBeforeAction={close} /></div>}
          </>
        )
        : null}
    </Modal>
  )
}

function whyText(t: Translate, state: { error: boolean; over: boolean; availability: ReturnType<typeof useAiAvailability> }): string {
  if (state.error) return t('reviews.why.pvError')
  if (state.over) return t('reviews.why.over')
  switch (state.availability.kind) {
    case 'no-model': return t('reviews.why.noModel')
    case 'target-offline': return state.availability.profile === null ? t('ai.noTarget') : t('reviews.why.offline', { profile: state.availability.profile })
    case 'no-host': return t('ai.offline.title')
    case 'ready': return ''
  }
}

/** 发起时的「这次发出的」清单：范围、材料（每类会发送的条数，带排除数）、估算、发送到。 */
function sentRows(
  t: Translate,
  locale: ReturnType<typeof useLocale>,
  data: MaterialPreview,
  selection: PreviewSelection,
  target: string,
): Array<readonly [string, string]> {
  const truncated = new Set(selection.truncate ? data.truncated.map(ref => ref.id) : [])
  const materials = data.groups
    .filter(group => group.items.length > 0)
    .map((group) => {
      const included = group.items.filter(item => itemState(item, group.type, selection) === 'included' && !truncated.has(item.ref.id)).length
      const excluded = group.items.length - included
      return `${materialTypeName(locale, group.type)} ${included}${excluded > 0 ? t('aiNotice.excludedSuffix', { n: excluded }) : ''}`
    })
    .join(' · ')
  return [
    [t('aiNotice.scope'), data.scopeLabel],
    [t('aiNotice.material'), materials],
    [t('aiNotice.estimate'), t('aiNotice.estimateValue', { estimated: tokenText(data.budget.estimated), limit: tokenText(data.budget.limit) })],
    [t('aiNotice.target'), target],
  ]
}

/** 缺范围时材料一节的占位：写缺什么，并说明选好后这里会列出全部材料（红线 4 在用户第一次看到的地方讲清楚）。 */
function ProblemPlaceholder({ text }: { text: string }): ReactElement {
  const t = useT()
  return (
    <section className="db-pv" aria-label={t('preview.title')}>
      <div className="db-pv-head"><h3 className="db-pv-title">{t('preview.title')}</h3></div>
      <div className="db-pv-empty">
        <span className="db-pv-empty-icon"><Icon name="info" /></span>
        <p className="db-pv-empty-title" role="note">{text}</p>
        <p className="db-pv-empty-text">{t('reviews.pv.emptyText')}</p>
      </div>
    </section>
  )
}

/** 生成中：这次发出的（发起时的快照，拿不到时不画）+ 复盘草稿的骨架。 */
function RunningBody({ sent }: { sent: SentSnapshot | null }): ReactElement {
  const t = useT()
  const titleId = useId()
  const sections: Array<[string, number[]]> = [
    [t('review.section.goal'), [86]],
    [t('review.section.facts'), [92, 64]],
    [t('review.section.practices'), [72]],
  ]
  return (
    <>
      {sent === null
        ? null
        : (
          <section className="db-rv-run" aria-labelledby={titleId}>
            <h3 className="db-rv-run-title" id={titleId}>{t('reviews.run.sent')}</h3>
            <dl className="db-rv-sent">
              {sent.rows.map(([key, value]) => (
                <div key={key} style={{ display: 'contents' }}>
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <p className="db-rv-run-foot">{t('reviews.run.fixed')}</p>
          </section>
        )}
      <section className="db-rv-run-next" aria-hidden="true">
        <div className="db-rv-run-next-head">
          <AiMark label={t('reviews.run.draft')} tag={false} />
          <span>{t('reviews.run.next')}</span>
        </div>
        {sections.map(([name, widths]) => (
          <div key={name} className="db-rv-skel-sec">
            <div className="db-rv-skel-sec-title">{name}</div>
            <div className="db-rv-skel-ai">
              {widths.map(width => <Skeleton key={width} ai width={`${width}%`} height={10} />)}
            </div>
          </div>
        ))}
      </section>
    </>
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

function rangeText(t: Translate, from: LocalDate, to: LocalDate): string {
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

/** 重新生成：范围固定，一行写那份复盘的范围，下面一句说明（结果是新版本，旧版本和编辑都保留）。 */
function FixedScope({ scope, label, projects }: { scope: Scope | null; label: string; projects: readonly Project[] }): ReactElement {
  const t = useT()
  const projectId = scope?.kind === 'project' || scope?.kind === 'project-range' ? scope.projectId : null
  const project = projectId === null ? undefined : projects.find(item => item.id === projectId)
  return (
    <div className="db-rv-fixed">
      <div className="db-rv-form">
        <span className="db-rv-label">{t('reviewNew.scope')}</span>
        <span className={`db-rv-fixed-scope${project === undefined ? '' : ` ${colorClass(project.color)}`}`}>
          {project === undefined ? <Icon name="calendar" className="db-icon-12" /> : <span className="db-dot" aria-hidden="true" />}
          <span className="db-truncate" title={label}>{label}</span>
        </span>
      </div>
      <p className="db-rv-note">
        <Icon name="info" className="db-icon-12" />
        <span>{t('reviewNew.regenerateNote')}</span>
      </p>
    </div>
  )
}

interface ScopePickerProps {
  form: ScopeForm
  projects: readonly Project[]
  today: LocalDate
  weekStart: WeekStart
  onChange: (next: ScopeForm) => void
}

/** 范围选择（V-01）：范围种类是单选组；日 / 周回顾只是日期快捷项，走同一流程。 */
function ScopePicker({ form, projects, today, weekStart, onChange }: ScopePickerProps): ReactElement {
  const t = useT()
  const needsProject = form.kind !== 'range'
  const needsRange = form.kind !== 'project'
  const active = projects.filter(project => project.archivedAt === null)
  const [rangeOpen, setRangeOpen] = useState(false)
  const range = formRange(form, today, weekStart)
  const shown = range ?? { from: isLocalish(form.from) ? form.from : null, to: isLocalish(form.to) ? form.to : null }
  const quick = (['today', 'yesterday', 'thisWeek', 'lastWeek'] as const).map((preset) => {
    const { from, to } = presetRange(preset, today, weekStart)
    return { key: preset, label: t(PRESET_KEYS[preset]), from, to, hint: dateRangeText(t, { from, to }) }
  })
  // 起止正好是某个快捷项时，按钮后面写它的名字（本周只到今天，看一眼就知道）。
  const matched = quick.find(item => item.from === shown.from && item.to === shown.to)
  const options: Array<SelectOption<string>> = projects.map(project => ({
    value: project.id,
    label: project.archivedAt === null ? project.name : t('reviewNew.archived', { name: project.name }),
    dotClass: colorClass(project.color),
  }))
  return (
    <div className="db-rv-scope" role="group" aria-label={t('reviewNew.scope')}>
      <div className="db-rv-form">
        <span className="db-rv-label">{t('reviewNew.scope')}</span>
        <div>
          <Segmented
            mode="radio"
            label={t('reviewNew.scope')}
            value={form.kind}
            items={(['project', 'range', 'project-range'] as const).map(kind => ({ value: kind, label: t(KIND_KEYS[kind]) }))}
            onChange={(kind) => {
              onChange({ ...form, kind })
            }}
          />
        </div>
      </div>
      {needsProject
        ? (
          <div className="db-rv-form">
            <span className="db-rv-label">{t('reviewNew.project')}</span>
            <div>
              <SelectButton
                label={t('reviewNew.project')}
                value={form.projectId ?? ''}
                placeholder={t('reviewNew.projectPlaceholder')}
                options={options}
                emptyText={t('reviewNew.noProjects')}
                autoFocus={form.projectId === null}
                className="db-rv-projectbtn"
                onChange={(projectId) => {
                  onChange({ ...form, projectId: projectId === '' ? null : projectId })
                }}
              />
            </div>
          </div>
        )
        : null}
      {needsRange
        ? (
          <div className="db-rv-form">
            <span className="db-rv-label">{t('reviewNew.dates')}</span>
            <div className="db-rv-dates">
              <DateRangePopover
                open={rangeOpen}
                onClose={() => {
                  setRangeOpen(false)
                }}
                from={shown.from}
                to={shown.to}
                today={today}
                weekStart={weekStart}
                label={t('reviewNew.dates')}
                quick={quick}
                onChange={(next) => {
                  onChange({ ...form, preset: 'custom', from: next.from ?? '', to: next.to ?? '' })
                }}
                trigger={(
                  <button
                    type="button"
                    className="db-picker-btn db-rv-datebtn"
                    role="combobox"
                    aria-haspopup="dialog"
                    aria-expanded={rangeOpen}
                    aria-label={t('common.labelValue', { label: t('reviewNew.dates'), value: dateRangeText(t, shown) })}
                    onClick={() => {
                      setRangeOpen(open => !open)
                    }}
                  >
                    <Icon name="calendar" className="db-icon-12" />
                    <span className="db-truncate">{dateRangeText(t, shown)}</span>
                    <Icon name="chevron-down" className="db-icon-12 db-chev" />
                  </button>
                )}
              />
              {matched === undefined ? null : <span className="db-field-hint">{matched.label}</span>}
            </div>
          </div>
        )
        : null}
      {form.kind === 'range' ? <RangeSources form={form} projects={active} onChange={onChange} /> : null}
    </div>
  )
}

function isLocalish(value: string): value is LocalDate {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

/** 日期范围包含的项目（默认全部未归档项目，10.1）、是否含收件箱和无项目任务（都要显式勾选）。 */
interface RangeSourcesProps {
  form: ScopeForm
  projects: readonly Project[]
  onChange: (next: ScopeForm) => void
}

function RangeSources({ form, projects, onChange }: RangeSourcesProps): ReactElement {
  const t = useT()
  const groupId = useId()
  const checked = projects.filter(project => projectChecked(form, project.id)).length
  const toggle = (id: Id, value: boolean): void => {
    onChange(withProjectChecked(form, projects.map(project => project.id), id, value))
  }
  return (
    <div className="db-rv-form db-rv-form-top">
      <span className="db-rv-label" id={groupId}>
        {t('reviewNew.projects')}
        <span className="db-rv-label-count">{`${checked} / ${projects.length}`}</span>
      </span>
      <div>
        {projects.length === 0 ? <p className="db-field-hint">{t('nav.noProjects')}</p> : null}
        <div className="db-rv-checks" role="group" aria-labelledby={groupId}>
          {projects.map(project => (
            <label key={project.id} className={`db-rv-check ${colorClass(project.color)}`} title={project.name}>
              <Checkbox
                checked={projectChecked(form, project.id)}
                onChange={(value) => {
                  toggle(project.id, value)
                }}
              />
              <span className="db-dot" aria-hidden="true" />
              <span className="db-truncate">{project.name}</span>
            </label>
          ))}
        </div>
        <div className="db-rv-includes">
          <label className="db-rv-check">
            <Checkbox
              checked={form.includeInbox}
              onChange={(value) => {
                onChange({ ...form, includeInbox: value })
              }}
            />
            <span>{t('reviewNew.includeInbox')}</span>
          </label>
          <label className="db-rv-check">
            <Checkbox
              checked={form.includeNoProject}
              onChange={(value) => {
                onChange({ ...form, includeNoProject: value })
              }}
            />
            <span>{t('reviewNew.includeNoProject')}</span>
          </label>
        </div>
      </div>
    </div>
  )
}
