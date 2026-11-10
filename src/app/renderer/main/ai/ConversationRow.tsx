// 对话记录在任务页、项目页时间线上的一行（需求 X-06「对话 · 日期 · 范围摘要」、5.5「在 dsh 里打开」）和它的状态标记：
// 正在开、没开成、结果不明（design-spec 10.3 第 7 步）、只附加范围、未附加范围、已停止共享。标记都带文字，不只靠颜色（N-08）。

import type { ReactElement } from 'react'
import type { ConversationSummary } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { useT } from '../../i18n.ts'
import { useController, useMain, useToday } from '../hooks.ts'

/**
 * 对话记录在界面上的状态。记录上的 starting 有两种情况：请求还在路上（Host 正在建会话、发第一条消息），
 * 或者已经绑定会话、第一条消息明确没发出去（10.3 第 7 步，记录保留等用户重试或放弃）。只有发起方知道请求还在不在路上，
 * 所以用总控里在途的开对话请求数区分。小程序重启后，带会话 ID 的 starting 记录由主进程改成 unknown。
 */
export type ConversationState = 'starting' | 'failed' | 'unknown' | 'active'

export function conversationState(summary: ConversationSummary, inFlight: number): ConversationState {
  if (summary.status === 'unknown') return 'unknown'
  if (summary.status === 'starting') return inFlight > 0 ? 'starting' : 'failed'
  return 'active'
}

export function ConversationMarkers({ summary }: { summary: ConversationSummary }): ReactElement {
  const t = useT()
  const inFlight = useMain(state => state.coachStarts)
  const state = conversationState(summary, inFlight)
  return (
    <>
      {state === 'starting' ? <span className="db-marker" data-state="starting">{t('conversation.state.starting')}</span> : null}
      {state === 'failed' ? <span className="db-marker db-marker-warn" data-state="failed">{t('conversation.state.failed')}</span> : null}
      {state === 'unknown' ? <span className="db-marker db-marker-warn" data-state="unknown">{t('conversation.state.unknown')}</span> : null}
      {summary.mode === 'scope-only' ? <span className="db-marker">{t('conversation.mode.scopeOnlyShort')}</span> : null}
      {summary.mode === 'unscoped' ? <span className="db-marker">{t('conversation.mode.unscopedShort')}</span> : null}
      {summary.mode !== 'unscoped' && state === 'active' && !summary.sharing
        ? <span className="db-marker" data-state="not-sharing">{t('conversation.sharingStopped')}</span>
        : null}
    </>
  )
}

/** 时间线上的一行：开始时间、「对话 · 范围」（点开对话记录页）、状态标记、「在 dsh 里打开」。 */
export function ConversationRow({ conversation }: { conversation: ConversationSummary }): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  return (
    <>
      <time>{dateTimeLabel(conversation.startedAt, tz, today)}</time>
      <button
        type="button"
        className="db-link"
        onClick={() => {
          controller.navigate({ name: 'conversation', id: conversation.id })
        }}
      >
        {t('timeline.conversation', { scope: conversation.scopeLabel })}
      </button>
      <ConversationMarkers summary={conversation} />
      {conversation.dshSessionId === null
        ? null
        : (
          <button
            type="button"
            className="db-link"
            aria-label={t('conversation.openInDshFor', { scope: conversation.scopeLabel })}
            onClick={() => {
              run(controller.openConversationInDsh(conversation.id, conversation))
            }}
          >
            {t('conversation.openInDsh')}
          </button>
        )}
    </>
  )
}
