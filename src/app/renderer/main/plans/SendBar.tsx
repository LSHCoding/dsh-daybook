// 规划页发送条的左半边（V0.1.2 spec 5.12）：发送目标（可用 / 没有模型 / profile 不在线 / dsh 未运行）或者「还不能发」的原因。
// 新的规划的底部发送条和「修改要求再生成」的表单底栏共用。可用时只写「将发送到：profile · 模型」，
// 「生成的是草案」的说明在悬停提示里；还有原因（输入不完整、材料没读到、超出预算）时写原因，不写目标。

import type { ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { MaterialPreview } from '../../../../shared/types.ts'
import { hostOptionLabel, modelName, noHostText, type AiAvailability } from '../../ai.ts'
import { run } from '../../api.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { budgetState, type BudgetState, type PreviewSelection } from '../ai/preview-model.ts'
import { useController } from '../hooks.ts'

export interface BarReason {
  kind: 'info' | 'warn'
  text: string
}

/** 材料还不能发送的原因：在读、读失败、超出预算（截取后够了就行）。 */
export function previewReason(
  t: Translate,
  preview: { data: MaterialPreview | null; basis: PreviewSelection | null; loading: boolean; error: ErrorInfo | null },
): BarReason | null {
  const { data, basis, loading, error } = preview
  if (error !== null) return { kind: 'warn', text: t('plan.bar.pvError') }
  if (data === null || loading) return { kind: 'info', text: t('plan.bar.pvLoading') }
  const budget: BudgetState = basis === null ? 'ok' : budgetState(data, basis)
  if (budget === 'over') return { kind: 'warn', text: t('plan.bar.over') }
  if (budget === 'base-over') return { kind: 'warn', text: t('plan.bar.baseOver') }
  return null
}

export function SendStatus({ availability, reason }: { availability: AiAvailability; reason: BarReason | null }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  if (availability.kind === 'ready') {
    if (reason !== null) {
      return (
        <span className="db-plan-status" data-kind={reason.kind}>
          {reason.kind === 'warn' ? <Icon name="warning" className="db-plan-status-icon" /> : <Icon name="info" className="db-plan-status-icon" />}
          <span className="db-plan-status-text">{reason.text}</span>
        </span>
      )
    }
    return (
      <span className="db-plan-status" data-kind="ok" title={t('plan.genNote')} tabIndex={0}>
        <span className="db-plan-status-dot" aria-hidden="true" />
        <span className="db-plan-status-text">{t('ai.sendTo', { profile: availability.host.profile, model: modelName(t, availability.host) })}</span>
      </span>
    )
  }
  if (availability.kind === 'no-model') {
    return (
      <span className="db-plan-status" data-kind="warn" title={t('ai.noModel')} tabIndex={0}>
        <Icon name="warning" className="db-plan-status-icon" />
        <span className="db-plan-status-text">{t('ai.sendToNoModel', { profile: availability.host.profile })}</span>
      </span>
    )
  }
  if (availability.kind === 'target-offline') {
    return (
      <>
        <span className="db-plan-status" data-kind="warn" title={t('ai.switchHint')} tabIndex={0}>
          <Icon name="warning" className="db-plan-status-icon" />
          <span className="db-plan-status-text">{availability.profile === null ? t('ai.noTarget') : t('ai.sendToOffline', { profile: availability.profile })}</span>
        </span>
        {/* 用按钮而不是下拉框：切换发送目标要明确地点一下。 */}
        {availability.hosts.map(host => (
          <Button
            key={host.id}
            size="sm"
            label={t('ai.switchTo', { target: hostOptionLabel(t, host) })}
            onClick={() => {
              run(controller.selectHost(host))
            }}
          />
        ))}
      </>
    )
  }
  return (
    <>
      <span className="db-plan-status" data-kind="offline" title={t('ai.offline.message')} tabIndex={0}>
        <Icon name="ring" className="db-plan-status-icon" />
        <span className="db-plan-status-text">{noHostText(t, locale, availability.connection, availability.error)}</span>
      </span>
      <Button
        size="sm"
        label={t('ai.openDsh')}
        onClick={() => {
          run(controller.openDsh())
        }}
      />
    </>
  )
}
