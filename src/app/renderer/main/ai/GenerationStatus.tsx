// 复盘、规划生成任务的进度与结果（需求 V-02、P-02、AT-24，design-spec 10.7、10.8）：
// - 进行中：已收到的字数，可以展开看模型的原始输出，可以取消（取消后不保存）；
// - 完成：「已生成」，可以打开；
// - 解析失败：标「未能解析为结构化复盘（规划）」并显示原文，不保存为复盘、规划，可以重新生成；原文留到用户关掉这条为止；
// - 失败（dsh 离线、没有模型、超时、鉴权失败、限流、截断……）：可读的原因，说明没有创建任何东西、输入都还在，「重试」由用户点，
//   从不自动重试；
// - 已取消：说明没有保存。
// 重试发出去的总是用户看过预览的输入（红线 4、X-01「发送前可见、可排除」），卡片自己从不原样再发一次：在有预览的面板里由面板来发
// （发出面板现在显示的），别处重新打开那个面板、按这次发出时的输入预填（JobStatusProps.retry）。
// 状态（标题、失败原因）放在一个一直挂着的实时区域里，只在状态变化时改变，读屏会读出结果（N-08）；已收到的字数变得太勤，不放进去。
// 也放模型和用量的那一行（输入含缓存，缓存命中另列，合计只在服务方报告时显示，design-spec 10.7）。

import { useId, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { ModelInfo, TokenUsage } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController } from '../hooks.ts'
import { canRetry, usageParts, type GenJob } from './generation-model.ts'

export interface JobRetry {
  /** 点「重试」「重新生成」时做什么（JobStatusProps.retry 的说明）。 */
  run: () => void
  /** 现在不能重试：面板的预览在读、读失败或超出预算，发送目标不可用，正在发起。 */
  disabled?: boolean | undefined
}

export interface JobStatusProps {
  job: GenJob
  /** 任务属于什么（复盘列表上一次列出几项时用来分辨，例如「范围：…」；规划的修改要求）。 */
  label?: string | undefined
  /** 完成后「查看」；不传时不显示（页面已经在显示结果）。 */
  onOpen?: (() => void) | undefined
  /**
   * 失败、取消后的「重试」「重新生成」（V-02：从不自动重试，由用户点）：
   * - 在有预览的面板里（新建复盘的面板、规划的输入、修改要求的表单）：由面板的「生成」发出面板现在显示、预览过的输入；
   * - 在别处（复盘列表、复盘页、规划页）：重新打开那个面板，按这次发出时的输入预填，用户看过预览再发。
   * 不传时不提供。窗口重新载入前发起的任务没有原来的输入（JobOrigin），写明要重新发起。
   */
  retry?: JobRetry | undefined
}

export function JobStatus({ job, label, onOpen, retry }: JobStatusProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const review = job.kind === 'review'
  const headingId = useId()
  let tone = ''
  if (job.state === 'error' || job.state === 'parse-failed') tone = ' db-notice-warn'
  return (
    <section className={`db-job db-notice${tone}`} data-state={job.state} data-kind={job.kind} aria-labelledby={headingId}>
      {/*
        状态区：标题和失败原因，只在状态变化时改变。卡片在进行中和结束后要是同一个元素（调用方不能在状态变化时换掉它），
        读屏才会读出「复盘没有生成，模型响应超时」「复盘已生成」：随结果一起新挂上的实时区域，读屏多半不读。
      */}
      <div className="db-job-state" role="status">
        <h3 className="db-job-title" id={headingId}>{titleOf(t, job)}</h3>
        {job.state === 'error' ? <p className="db-job-reason">{describeError(locale, job.error ?? { code: 'daybook/llm/failed' })}</p> : null}
      </div>
      {label === undefined ? null : <p className="db-job-label">{label}</p>}
      <JobBody job={job} review={review} onOpen={onOpen} retry={retry} />
    </section>
  )
}

function titleOf(t: Translate, job: GenJob): string {
  const review = job.kind === 'review'
  switch (job.state) {
    case 'streaming': return review ? t('job.streaming.review') : t('job.streaming.plan')
    case 'done': return review ? t('job.done.review') : t('job.done.plan')
    case 'parse-failed': return review ? t('job.parseFailed.review') : t('job.parseFailed.plan')
    case 'error': return review ? t('job.failedTitle.review') : t('job.failedTitle.plan')
    case 'cancelled': return review ? t('job.cancelled.review') : t('job.cancelled.plan')
  }
}

interface JobBodyProps {
  job: GenJob
  review: boolean
  onOpen?: (() => void) | undefined
  retry?: JobRetry | undefined
}

function JobBody({ job, review, onOpen, retry }: JobBodyProps): ReactElement {
  const t = useT()
  switch (job.state) {
    case 'streaming':
      return <Streaming job={job} />
    case 'done':
      return (
        <div className="db-row">
          {onOpen === undefined ? null : <button type="button" className="db-button db-button-primary" onClick={onOpen}>{t('job.open')}</button>}
          <DismissButton job={job} />
        </div>
      )
    case 'parse-failed':
      return (
        <>
          <p>{review ? t('job.parseFailedHint.review') : t('job.parseFailedHint.plan')}</p>
          <RawOutput text={job.text} open />
          <RetryRow job={job} retryLabel={t('job.regenerate')} retry={retry} />
        </>
      )
    case 'error':
      return (
        <>
          <p>{review ? t('job.nothingCreated.review') : t('job.nothingCreated.plan')}</p>
          {/* 截断等失败时已收到的原文（流式时收到的部分）仍可以展开看，原因不明时用户能自己判断。 */}
          {job.text === '' ? null : <RawOutput text={job.text} open={false} />}
          <RetryRow job={job} retryLabel={t('job.retry')} retry={retry} />
        </>
      )
    case 'cancelled':
      return (
        <>
          <p>{review ? t('job.cancelledHint.review') : t('job.cancelledHint.plan')}</p>
          <RetryRow job={job} retryLabel={t('job.regenerate')} retry={retry} />
        </>
      )
  }
}

function Streaming({ job }: { job: GenJob }): ReactElement {
  const controller = useController()
  const t = useT()
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)
  const missing = job.chars - job.text.length

  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setError(null)
    try {
      await controller.cancelJob(job)
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
      setCancelling(false)
    }
  }

  return (
    <>
      <div className="db-row">
        {/* 字数每 100 ms 左右变一次（10.10）：不是实时区域，读屏不会不停地读数字；结果由卡片的状态区读出。 */}
        <span className="db-job-chars">{t('job.chars', { count: tokenText(job.chars) })}</span>
        <span className="db-spacer" />
        <button
          type="button"
          className="db-button"
          disabled={cancelling}
          onClick={() => {
            run(cancel())
          }}
        >
          {cancelling ? t('job.cancelling') : t('job.cancel')}
        </button>
      </div>
      <p className="db-field-hint">{t('job.streamingHint')}</p>
      <RawOutput text={job.text} open={false} missing={missing > 0 ? missing : 0} />
      {error === null ? null : <ErrorText error={error} />}
    </>
  )
}

/** 模型的原始输出，可以展开、收起。missing：页面中途打开时前面没收到的字数。 */
function RawOutput({ text, open, missing = 0 }: { text: string; open: boolean; missing?: number }): ReactElement {
  const t = useT()
  const id = useId()
  const [expanded, setExpanded] = useState(open)
  return (
    <div className="db-raw">
      <button
        type="button"
        className="db-link"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => {
          setExpanded(value => !value)
        }}
      >
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
        {expanded ? t('job.hideRaw') : t('job.showRaw')}
      </button>
      {expanded
        ? (
          <>
            {missing > 0 ? <p className="db-field-hint">{t('job.rawPartial', { count: tokenText(missing) })}</p> : null}
            <pre className="db-raw-output" id={id} aria-label={t('job.rawLabel')} tabIndex={0}>{text === '' ? t('job.rawEmpty') : text}</pre>
          </>
        )
        : null}
    </div>
  )
}

function DismissButton({ job }: { job: GenJob }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <button
      type="button"
      className="db-button"
      onClick={() => {
        controller.dismissJob(job.jobId)
      }}
    >
      {t('job.dismiss')}
    </button>
  )
}

interface RetryRowProps {
  job: GenJob
  retryLabel: string
  retry?: JobRetry | undefined
}

/**
 * 「重试」「重新生成」和「关闭这条」。重试做什么由调用方给（JobStatusProps.retry）。页面重新打开后才知道的任务没有原来的输入，
 * 不能按原样预填，说明要重新发起。
 */
function RetryRow({ job, retryLabel, retry }: RetryRowProps): ReactElement {
  const t = useT()
  const known = canRetry(job)
  return (
    <>
      {known ? null : <p className="db-field-hint">{t('job.retryUnavailable')}</p>}
      <div className="db-row">
        {known && retry !== undefined
          ? (
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={retry.disabled === true}
              onClick={() => {
                retry.run()
              }}
            >
              {retryLabel}
            </button>
          )
          : null}
        <DismissButton job={job} />
      </div>
    </>
  )
}

/** 模型与用量（design-spec 10.7）：没有用量就只写模型，不估算。 */
export function UsageLine({ model, usage }: { model: ModelInfo | null; usage: TokenUsage | null }): ReactElement | null {
  const t = useT()
  const parts = usageParts(usage)
  if (model === null && parts === null) return null
  const items: string[] = []
  if (parts !== null) {
    items.push(t('usage.input', { count: tokenText(parts.input) }))
    if (parts.cacheHit > 0) items.push(t('usage.cacheHit', { count: tokenText(parts.cacheHit) }))
    items.push(t('usage.output', { count: tokenText(parts.output) }))
    if (parts.total !== null) items.push(t('usage.total', { count: tokenText(parts.total) }))
  }
  return (
    <p className="db-muted db-usage" data-testid="usage">
      {model === null ? null : <span>{t('usage.model', { model: model.name })}</span>}
      {parts === null ? null : <span>{`${t('usage.label')}${items.join(' · ')}`}</span>}
    </p>
  )
}
