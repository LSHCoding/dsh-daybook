// 复盘、规划生成任务的进度与结果（需求 V-02、P-02、AT-24，design-spec 10.7、10.8）：
// - 进行中：已收到的字数，可以展开看模型的原始输出，可以取消（取消后不保存）；
// - 完成：「已生成」，可以打开；
// - 解析失败：标「未能解析为结构化复盘（规划）」并显示原文，不保存为复盘、规划，可以重新生成；原文留到用户关掉这条为止；
// - 失败（dsh 离线、没有模型、超时、鉴权失败、限流、截断……）：可读的原因，说明没有创建任何东西、输入都还在，「重试」由用户点，
//   从不自动重试；
// - 已取消：说明没有保存。
// 也放模型和用量的那一行（输入含缓存，缓存命中另列，合计只在服务方报告时显示，design-spec 10.7）。

import { useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { ModelInfo, TokenUsage } from '../../../../shared/types.ts'
import { tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController } from '../hooks.ts'
import { canRetry, usageParts, type GenJob } from './generation-model.ts'
import { SendTargetLine, useAiAvailability } from './SendTarget.tsx'

export interface JobStatusProps {
  job: GenJob
  /** 任务属于什么（复盘列表上一次列出几项时用来分辨，例如「范围：…」）。 */
  label?: string | undefined
  /** 重试发起了新任务（面板据此改为显示新任务）。 */
  onRetried?: ((jobId: string) => void) | undefined
  /** 完成后「查看」；不传时不显示（页面已经在显示结果）。 */
  onOpen?: (() => void) | undefined
}

export function JobStatus({ job, label, onRetried, onOpen }: JobStatusProps): ReactElement {
  const t = useT()
  const review = job.kind === 'review'
  const headingId = useId()
  let tone = ''
  if (job.state === 'error' || job.state === 'parse-failed') tone = ' db-notice-warn'
  return (
    <section
      className={`db-job db-notice${tone}`}
      data-state={job.state}
      data-kind={job.kind}
      aria-labelledby={headingId}
      aria-busy={job.state === 'streaming'}
    >
      <h3 className="db-job-title" id={headingId}>{titleOf(t, job)}</h3>
      {label === undefined ? null : <p className="db-job-label">{label}</p>}
      <JobBody job={job} review={review} onRetried={onRetried} onOpen={onOpen} />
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
  onRetried?: ((jobId: string) => void) | undefined
  onOpen?: (() => void) | undefined
}

function JobBody({ job, review, onRetried, onOpen }: JobBodyProps): ReactElement {
  const t = useT()
  const locale = useLocale()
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
          <RetryRow job={job} retryLabel={t('job.regenerate')} onRetried={onRetried} />
        </>
      )
    case 'error':
      return (
        <>
          <p className="db-job-reason">{describeError(locale, job.error ?? { code: 'daybook/llm/failed' })}</p>
          <p>{review ? t('job.nothingCreated.review') : t('job.nothingCreated.plan')}</p>
          {/* 截断等失败时已收到的原文（流式时收到的部分）仍可以展开看，原因不明时用户能自己判断。 */}
          {job.text === '' ? null : <RawOutput text={job.text} open={false} />}
          <RetryRow job={job} retryLabel={t('job.retry')} onRetried={onRetried} />
        </>
      )
    case 'cancelled':
      return (
        <>
          <p>{review ? t('job.cancelledHint.review') : t('job.cancelledHint.plan')}</p>
          <RetryRow job={job} retryLabel={t('job.regenerate')} onRetried={onRetried} />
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
        <span className="db-job-chars" role="status">{t('job.chars', { count: tokenText(job.chars) })}</span>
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

/**
 * 重试（不自动重试，V-02）：发送目标就绪时可以点，原样再发一次这个窗口发起时的请求；发送目标不在线、没有模型时写明原因。
 * 页面重新打开后才知道的任务没有原来的请求，说明要重新发起。
 */
interface RetryRowProps {
  job: GenJob
  retryLabel: string
  onRetried?: ((jobId: string) => void) | undefined
}

function RetryRow({ job, retryLabel, onRetried }: RetryRowProps): ReactElement {
  const controller = useController()
  const t = useT()
  const availability = useAiAvailability()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorInfo | null>(null)
  // 同步的「正在重试」标记：busy 要等重新渲染才挡得住，连点两下会发出两次生成、调两次模型（V-02「不产生不可控费用」）。
  const sending = useRef(false)
  const retryable = canRetry(job)

  const retry = async (): Promise<void> => {
    if (availability.kind !== 'ready' || sending.current) return
    sending.current = true
    const host = availability.host
    try {
      if (!(await controller.ensureAiNotice(host))) return
      setBusy(true)
      setError(null)
      const jobId = await controller.retryJob(job, host.id)
      if (jobId !== null) onRetried?.(jobId)
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
      setBusy(false)
    } finally {
      sending.current = false
    }
  }

  return (
    <>
      {retryable && availability.kind !== 'ready' ? <SendTargetLine availability={availability} /> : null}
      {retryable ? null : <p className="db-field-hint">{t('job.retryUnavailable')}</p>}
      <div className="db-row">
        {retryable
          ? (
            <button
              type="button"
              className="db-button db-button-primary"
              disabled={busy || availability.kind !== 'ready'}
              onClick={() => {
                run(retry())
              }}
            >
              {retryLabel}
            </button>
          )
          : null}
        <DismissButton job={job} />
      </div>
      {error === null ? null : <ErrorText error={error} />}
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
