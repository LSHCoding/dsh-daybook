// 对话记录在任务页、项目页时间线上的一行（需求 X-06「对话 · 日期 · 范围摘要」、5.5「在 dsh 里打开」；V0.1.2 spec 5.13）和它的状态标记：
// 正在开、没开成、结果不明（design-spec 10.3 第 7 步，状态的判断见 conversation-state.ts）、只附加范围、未附加范围、已停止共享。
// 标记都带文字，不只靠颜色（N-08）。
// 时间线里：第一行类别小标签、时刻和状态标记，第二行范围的普通链接（notes 12 节第 23 条），
// 「在 dsh 里打开」是右上角浮出的图标按钮（悬停或聚焦时出现）。
// 「在 dsh 里打开」按钮（OpenInDshButton）对话记录页的页头也用：dsh 未运行时是空心环 + 说明浮层，不是干脆没有按钮。

import { useEffect, useState, type ReactElement } from 'react'
import { noHostText } from '../../ai.ts'
import type { ConversationSummary } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { dateTimeLabel, timelineTime } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import { conversationState, agentNameOf, conversationScopeName } from './conversation-state.ts'
import { useAiAvailability } from './SendTarget.tsx'

/** 对话记录页的状态标记（标签）：正在开、没开成、结果不明、只附加范围、未附加范围、已停止共享。 */
export function ConversationMarkers({ summary }: { summary: ConversationSummary }): ReactElement {
  const t = useT()
  const locale = useLocale()
  // 外部 Agent 的记录 mode 是 unscoped，但它不走 daybook_scope：不显示「未附加范围」
  const unscoped = summary.mode === 'unscoped' && agentNameOf(summary, locale) === null
  const starts = useMain(state => state.coachStarts)
  const state = conversationState(summary, starts)
  return (
    <>
      {state === 'starting' ? <span className="db-tag db-tag-accent" data-state="starting">{t('conversation.state.starting')}</span> : null}
      {state === 'failed' ? <span className="db-tag db-tag-orange" data-state="failed">{t('conversation.state.failed')}</span> : null}
      {state === 'unknown' ? <span className="db-tag db-tag-orange" data-state="unknown">{t('conversation.state.unknown')}</span> : null}
      {summary.mode === 'scope-only' ? <span className="db-tag">{t('conversation.mode.scopeOnlyShort')}</span> : null}
      {unscoped ? <span className="db-tag">{t('conversation.mode.unscopedShort')}</span> : null}
      {summary.mode !== 'unscoped' && state === 'active' && !summary.sharing
        ? <span className="db-tag db-tag-outline" data-state="not-sharing">{t('conversation.sharingStopped')}</span>
        : null}
    </>
  )
}

/** 时间线上元信息行里的状态标记（写字，橙色、强调色只加粗，不画标签）。 */
function MetaMarkers({ summary }: { summary: ConversationSummary }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const starts = useMain(state => state.coachStarts)
  const state = conversationState(summary, starts)
  const marks: ReactElement[] = []
  if (state === 'starting') marks.push(<span key="starting" data-tone="accent" data-state="starting">{t('conversation.state.starting')}</span>)
  if (state === 'failed') marks.push(<span key="failed" data-tone="orange" data-state="failed">{t('conversation.state.failed')}</span>)
  if (state === 'unknown') marks.push(<span key="unknown" data-tone="orange" data-state="unknown">{t('conversation.state.unknown')}</span>)
  if (summary.mode === 'scope-only') marks.push(<span key="scope-only">{t('conversation.mode.scopeOnlyShort')}</span>)
  if (summary.mode === 'unscoped' && agentNameOf(summary, locale) === null) marks.push(<span key="unscoped">{t('conversation.mode.unscopedShort')}</span>)
  if (summary.mode !== 'unscoped' && state === 'active' && !summary.sharing) marks.push(<span key="not-sharing" data-state="not-sharing">{t('conversation.sharingStopped')}</span>)
  return (
    <>
      {marks.map(mark => (
        <span key={mark.key}>
          {' · '}
          {mark}
        </span>
      ))}
    </>
  )
}

/**
 * 「在 dsh 里打开」：发给对话所属的 profile（需求覆盖审查 18）。dsh 没有运行（含正在连接、连接异常）时按钮标为不可用（空心环），
 * 点了弹说明浮层：怎样启动、这段对话属于哪个 profile / 会话 / 开始时间；所属的 profile 不在线、别的在线时照常点，
 * 提示里写属于哪个 profile（controller.openConversationInDsh）。icon：只有图标（时间线）；否则是带文字的页头按钮。
 */
export function OpenInDshButton({ conversation, icon = false, named = false }: {
  conversation: ConversationSummary
  icon?: boolean
  /** 读屏名带上范围（同一页上有好几个入口时）。 */
  named?: boolean
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const availability = useAiAvailability()
  const [open, setOpen] = useState(false)
  const offline = availability.kind === 'no-host'
  // dsh 连上后复位 open：否则它在后台一直是 true，dsh 再断开时浮层会自己弹出来抢焦点。
  useEffect(() => {
    if (!offline) setOpen(false)
  }, [offline])
  const label = t(icon || named ? 'conversation.openInDshFor' : 'conversation.openInDsh', { scope: conversation.scopeLabel })
  const title = offline ? noHostText(t, locale, availability.connection, availability.error) : ''
  const fullName = offline ? `${label}（${title}）` : label
  const common = {
    'aria-label': fullName,
    'aria-disabled': offline ? true : undefined,
    'aria-haspopup': offline ? 'dialog' : undefined,
    'aria-expanded': offline ? open : undefined,
    'data-state': offline ? 'offline' : 'ready',
    'data-fk': `coachInDsh:${conversation.id}`,
    'tip': offline ? `${t('conversation.openInDsh')} · ${title}` : t('conversation.openInDsh'),
    'onClick': () => {
      if (offline) setOpen(value => !value)
      else run(controller.openConversationInDsh(conversation.id, conversation))
    },
  } as const
  return (
    <Popover
      open={open && offline}
      onClose={() => {
        setOpen(false)
      }}
      label={title === '' ? t('ai.offline.title') : title}
      alignEnd
      className="db-ai-why db-popover-pad"
      trigger={icon
        ? <Button {...common} iconOnly icon={offline ? 'ring' : 'external'} label={fullName} />
        : <Button {...common} variant="quiet" className="db-coach-indsh" icon={offline ? 'ring' : 'external'} label={t('conversation.openInDsh')} />}
    >
      <div className="db-popover-title db-ai-why-title">
        <Icon name="ring" />
        {title}
      </div>
      <p className="db-ai-why-text">{t('coach.c.why.text')}</p>
      {conversation.hostProfile !== null && conversation.dshSessionId !== null
        ? (
          <p className="db-ai-why-note db-coach-why-belongs">
            {t('coach.c.why.belongs', {
              profile: conversation.hostProfile,
              session: conversation.dshSessionId,
              time: dateTimeLabel(conversation.startedAt, tz, today),
            })}
          </p>
        )
        : null}
      <p className="db-ai-why-note">{t('coach.c.why.note')}</p>
      <div className="db-ai-why-foot">
        <Button
          size="sm"
          label={t('coach.c.why.later')}
          data-autofocus=""
          onClick={() => {
            setOpen(false)
          }}
        />
        <Button
          size="sm"
          variant="primary"
          label={t('ai.openDsh')}
          onClick={() => {
            setOpen(false)
            run(controller.openDsh())
          }}
        />
      </div>
    </Popover>
  )
}

/**
 * 一行：开始时间、「对话 · 范围」（点开对话记录页）、状态标记、「在 dsh 里打开」。
 * variant timeline（项目时间线）：元信息行 + 链接行，右上角浮出图标按钮；inline（任务详情的「相关」）：一行排开。
 * backLabel：从任务详情等处点进来时压进返回历史（页头「‹ 返回」）；没给时是普通换页。
 */
export function ConversationRow({ conversation, backLabel, variant = 'inline' }: {
  conversation: ConversationSummary
  backLabel?: string
  variant?: 'inline' | 'timeline'
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  // 外部 Agent 的记录没有 dsh 会话可以打开
  const agentName = agentNameOf(conversation, locale)
  const scope = conversationScopeName(conversation, locale)
  // 时间线里前面已经有「对话」小标签
  const heading = variant === 'timeline' ? scope : t('timeline.conversation', { scope })
  const link = (
    <button
      type="button"
      className="db-tl-link"
      title={heading}
      data-fk={`conv:${conversation.id}`}
      onClick={() => {
        if (backLabel === undefined) controller.navigate({ name: 'conversation', id: conversation.id })
        else controller.jump({ name: 'conversation', id: conversation.id }, backLabel)
      }}
    >
      {heading}
    </button>
  )
  if (variant === 'timeline') {
    return (
      <>
        <div>
          <div className="db-tl-meta">
            <span className="db-tl-tag">{t('project.tl.conversation')}</span>
            <span className="db-tl-when">
              <time>{timelineTime(locale, conversation.startedAt, null, tz, today)}</time>
              <MetaMarkers summary={conversation} />
            </span>
          </div>
          <div className="db-tl-body">{link}</div>
        </div>
        {conversation.dshSessionId === null || agentName !== null
          ? null
          : <span className="db-tl-tools"><OpenInDshButton conversation={conversation} icon /></span>}
      </>
    )
  }
  return (
    <>
      <time>{dateTimeLabel(conversation.startedAt, tz, today)}</time>
      {link}
      <ConversationMarkers summary={conversation} />
      {conversation.dshSessionId === null || agentName !== null ? null : <OpenInDshButton conversation={conversation} named />}
    </>
  )
}
