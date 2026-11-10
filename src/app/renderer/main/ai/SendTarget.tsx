// AI 入口的可用性与发送目标行（design-spec 6、10.11，需求 A-05、A-07、4.8）：
// 每个 AI 按钮旁写明「将发送到：{profile} · {模型名}」；选定的 profile 不在线、别的在线时写「（不在线）」并提供切换，
// 不自动换用别的 Host；没有模型时说明；没有已认证的 Host 时说明 dsh 没有运行、怎样启动，并提供「打开 dsh」。
// 复盘、规划页的「生成」也用这里的 useAiAvailability、SendTargetLine 和总控的 ensureAiNotice。

import { useId, useMemo, type ReactElement } from 'react'
import { aiAvailability, hostOptionLabel, modelName, noHostText, type AiAvailability } from '../../ai.ts'
import { run } from '../../api.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import type { CoachRequest } from '../controller.ts'
import { useController, useMain } from '../hooks.ts'

export function useAiAvailability(): AiAvailability {
  const status = useMain(state => state.status)
  return useMemo(() => aiAvailability(status), [status])
}

export function SendTargetLine({ availability }: { availability: AiAvailability }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  switch (availability.kind) {
    case 'ready':
      return (
        <p className="db-send-target" data-state="ready">
          <Icon name="dot" />
          <span>{t('ai.sendTo', { profile: availability.host.profile, model: modelName(t, availability.host) })}</span>
        </p>
      )
    case 'no-model':
      return (
        <div className="db-send-target" data-state="no-model" role="status">
          <p className="db-row">
            <Icon name="warning" />
            <span>{t('ai.sendToNoModel', { profile: availability.host.profile })}</span>
          </p>
          <p>{t('ai.noModel')}</p>
        </div>
      )
    case 'target-offline':
      return (
        <div className="db-send-target" data-state="target-offline" role="status">
          <p className="db-row">
            <Icon name="warning" />
            <span>{availability.profile === null ? t('ai.noTarget') : t('ai.sendToOffline', { profile: availability.profile })}</span>
          </p>
          <div className="db-row">
            {/* 用按钮而不是下拉框：Windows、Linux 上收起的下拉框按方向键就会改值，切换发送目标要明确地点一下。 */}
            {availability.hosts.map(host => (
              <button
                key={host.id}
                type="button"
                className="db-button db-button-small"
                onClick={() => {
                  run(controller.selectHost(host))
                }}
              >
                {t('ai.switchTo', { target: hostOptionLabel(t, host) })}
              </button>
            ))}
          </div>
          <p className="db-field-hint">{t('ai.switchHint')}</p>
        </div>
      )
    case 'no-host': {
      const text = noHostText(t, locale, availability.connection, availability.error)
      return (
        <div className="db-send-target" data-state="no-host" role="status">
          <p className="db-row">
            <Icon name="ring" />
            <span>{text}</span>
          </p>
          <p className="db-field-hint">{t('ai.offline.message')}</p>
          <div className="db-row">
            <button
              type="button"
              className="db-button db-button-small"
              onClick={() => {
                run(controller.openDsh())
              }}
            >
              {t('ai.openDsh')}
            </button>
          </div>
        </div>
      )
    }
  }
}

/**
 * AI 入口的按钮（「和教练聊」「生成复盘」「新建复盘」，design-spec 10.11）。没有已认证的 Host 时按钮照样显示，但标为不可用
 * （aria-disabled），旁边写「dsh 没有运行」；点它说明怎样启动（4.8，由 onOpen 里的总控方法处理）。用 aria-disabled 而不是
 * disabled：disabled 的按钮点不到也聚焦不到，用户就看不到为什么不能用。选定的 profile 不在线、没有模型时可以打开预览，
 * 面板里的发送目标行说明原因。
 * hintVisible 为 false：紧挨着另一个 AI 入口时（项目页的「和教练聊」「生成复盘」），同一句说明只显示一次；
 * 这个按钮的说明仍在（只对读屏可见），aria-describedby 照样指向它。
 */
export function AiEntryButton({ text, onOpen, primary = false, hintVisible = true }: {
  text: string
  onOpen: () => void
  primary?: boolean
  hintVisible?: boolean
}): ReactElement {
  const t = useT()
  const hintId = useId()
  const locale = useLocale()
  const availability = useAiAvailability()
  let hint: string | null = null
  if (availability.kind === 'no-host') hint = noHostText(t, locale, availability.connection, availability.error)
  else if (availability.kind === 'target-offline') hint = availability.profile === null ? t('ai.noTarget') : t('topbar.profileOffline', { profile: availability.profile })
  else if (availability.kind === 'no-model') hint = t('settings.target.noModel')
  const unavailable = availability.kind === 'no-host'
  return (
    <span className="db-coach-entry">
      <button
        type="button"
        className={`db-button${primary ? ' db-button-primary' : ''}${unavailable ? ' db-button-unavailable' : ''}`}
        aria-disabled={unavailable ? 'true' : undefined}
        aria-describedby={hint === null ? undefined : hintId}
        onClick={onOpen}
      >
        {text}
      </button>
      {hint === null ? null : <span className={hintVisible ? 'db-muted db-coach-hint' : 'db-sr-only'} id={hintId}>{hint}</span>}
    </span>
  )
}

/** 任务页、项目页的「和教练聊」（X-01、10.1）。 */
export function CoachButton({ scope, label, hintVisible = true }: Pick<CoachRequest, 'scope' | 'label'> & { hintVisible?: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <AiEntryButton
      text={t('coach.open')}
      hintVisible={hintVisible}
      onOpen={() => {
        controller.openCoach({ scope, label })
      }}
    />
  )
}
