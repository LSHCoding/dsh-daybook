// AI 入口的可用性与发送目标（design-spec 6、10.11，需求 A-05、A-07、4.8；V0.1.2 spec 5.13）：
// 底栏一行「将发送到：{profile} · {模型名}」（SendTargetLine）；不能发送时抽屉最上面一块说明和办法（SendTargetNotice）：
// 选定的 profile 不在线、别的在线时提供切换，不自动换用别的 Host；没有模型时说明；没有已认证的 Host 时按连接状态分三种
// （dsh 未运行、正在连接、连接异常）。
// AI 入口按钮（AiEntryButton）在没有模型、选定的 profile 不在线、dsh 未运行（含正在连接、连接异常）时点了先弹说明浮层，不打开面板（notes 12 节第 9 条）。
// 复盘、规划页的「生成」也用这里的 useAiAvailability、SendTargetLine 和总控的 ensureAiNotice。

import { useEffect, useId, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import type { ModelNow } from '../../../../shared/types.ts'
import { aiAvailability, hostOptionLabel, modelName, noHostText, type AiAvailability } from '../../ai.ts'
import { run } from '../../api.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Icon, type IconName } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { discuss } from '../../agent/summon.ts'
import type { CoachRequest } from '../controller.ts'
import { useController, useMain } from '../hooks.ts'
import { ProjectIcon } from '../project/ProjectIcon.tsx'
import { ModelButton } from './ModelButton.tsx'

export function useAiAvailability(): AiAvailability {
  const status = useMain(state => state.status)
  return useMemo(() => aiAvailability(status), [status])
}

/** 生成复盘和规划此刻用哪个模型。 */
export const useGenModel = (): ModelNow | null => useMain(state => state.status?.models?.gen ?? null)

/**
 * 底栏的一行：就绪是实心点，没有模型、不在线是橙色三角，未运行是空心环，正在连接是半实心，连接异常是红色三角。
 * 复盘给 model，就绪时模型名画成能换的按钮；教练对话在 dsh 里进行，用的是 dsh 的默认，不给。
 */
export function SendTargetLine({ availability, model = null }: { availability: AiAvailability; model?: ModelNow | null }): ReactElement {
  const t = useT()
  const locale = useLocale()
  let state: string
  let icon: IconName
  let text: string
  switch (availability.kind) {
    case 'ready':
      state = 'ready'
      icon = 'dot'
      text = model === null
        ? t('ai.sendTo', { profile: availability.host.profile, model: modelName(t, availability.host) })
        : t('ai.sendToWith', { profile: availability.host.profile })
      break
    case 'no-model':
      state = 'no-model'
      icon = 'warning'
      text = t('ai.sendToNoModel', { profile: availability.host.profile })
      break
    case 'target-offline':
      state = 'target-offline'
      icon = 'warning'
      text = availability.profile === null ? t('ai.noTarget') : t('ai.sendToOffline', { profile: availability.profile })
      break
    case 'no-host':
      state = availability.connection === 'connecting' ? 'connecting' : availability.connection === 'error' ? 'error' : 'no-host'
      icon = availability.connection === 'connecting' ? 'half' : availability.connection === 'error' ? 'warning' : 'ring'
      text = noHostText(t, locale, availability.connection, availability.error)
      break
  }
  return (
    <span className="db-coach-target" data-state={state}>
      <Icon name={icon} className="db-icon-12" />
      <span className="db-truncate">{text}</span>
      {availability.kind !== 'ready' || model === null ? null : <ModelButton use="gen" now={model} />}
    </span>
  )
}

/**
 * 不能发送时的说明块（抽屉最上面，核心提示条）：没有模型、不在线是橙色，连接异常红色，未运行、正在连接中性。
 * 外面包一层 data-notice（状态名），测试和样式按它找。就绪时不画。
 */
export function SendTargetNotice({ availability, className = 'db-coach-callout' }: { availability: AiAvailability; className?: string }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  if (availability.kind === 'ready') return null
  if (availability.kind === 'no-model') {
    return (
      <div className={className} data-notice="no-model">
        <Notice tone="warn" role="status" title={t('ai.sendToNoModel', { profile: availability.host.profile })} sub={t('ai.noModel')} />
      </div>
    )
  }
  if (availability.kind === 'target-offline') {
    // 用按钮而不是下拉框：Windows、Linux 上收起的下拉框按方向键就会改值，切换发送目标要明确地点一下。
    const buttons = availability.hosts.map(host => (
      <Button
        key={host.id}
        size="sm"
        label={t('ai.switchTo', { target: hostOptionLabel(t, host) })}
        onClick={() => {
          run(controller.selectHost(host))
        }}
      />
    ))
    const named = availability.profile !== null
    return (
      <div className={className} data-notice="target-offline">
        <Notice
          tone="warn"
          role="status"
          title={named ? t('ai.sendToOffline', { profile: availability.profile ?? '' }) : t('ai.noTarget')}
          sub={t('ai.switchHint')}
          actions={named ? buttons : undefined}
        >
          {named ? undefined : <span className="db-coach-callout-actions">{buttons}</span>}
        </Notice>
      </div>
    )
  }
  const title = noHostText(t, locale, availability.connection, availability.error)
  if (availability.connection === 'connecting') {
    return (
      <div className={className} data-notice="connecting">
        <Notice role="status" icon={<Icon name="half" />} title={title} sub={t('coach.connectingMsg')} />
      </div>
    )
  }
  if (availability.connection === 'error') {
    return (
      <div className={className} data-notice="error">
        <Notice tone="error" role="alert" title={title} sub={t('coach.connErrorMsg')} />
      </div>
    )
  }
  return (
    <div className={className} data-notice="no-host">
      <Notice
        role="status"
        icon={<Icon name="ring" />}
        title={title}
        sub={t('coach.noHostMsg')}
        actions={(
          <Button
            size="sm"
            label={t('ai.openDsh')}
            onClick={() => {
              run(controller.openDsh())
            }}
          />
        )}
      />
    </div>
  )
}

type WhyKind = 'offline' | 'nomodel' | 'profile' | 'connecting' | 'error' | 'notarget'

function whyKindOf(availability: AiAvailability): WhyKind | null {
  switch (availability.kind) {
    case 'ready': return null
    case 'no-model': return 'nomodel'
    case 'target-offline': return availability.profile === null ? 'notarget' : 'profile'
    case 'no-host': return availability.connection === 'connecting' ? 'connecting' : availability.connection === 'error' ? 'error' : 'offline'
  }
}

/** 不可用入口的说明浮层（三种以上情况共用一块）：标题、原因、「记录、计时、日历不受影响」、稍后再说 + 能一键解决的那个按钮。 */
function AiWhy({ availability, kind, onClose }: { availability: AiAvailability; kind: WhyKind; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const hosts = availability.kind === 'target-offline' ? availability.hosts : []
  const profile = availability.kind === 'target-offline' ? (availability.profile ?? '') : ''
  const other = hosts[0]?.profile ?? ''
  const reason = availability.kind === 'no-host' && availability.connection === 'error'
    ? describeError(locale, availability.error ?? { code: 'daybook/internal' })
    : ''
  const iconName: IconName = kind === 'offline' ? 'ring' : kind === 'connecting' ? 'half' : 'warning'
  let main: ReactNode = null
  if (kind === 'offline') {
    main = (
      <Button
        size="sm"
        variant="primary"
        label={t('ai.pop.openDsh')}
        onClick={() => {
          onClose()
          run(controller.openDsh())
        }}
      />
    )
  } else if (kind === 'profile' && hosts[0] !== undefined) {
    const host = hosts[0]
    main = (
      <Button
        size="sm"
        variant="primary"
        label={t('ai.pop.useOther', { other })}
        onClick={() => {
          onClose()
          run(controller.selectHost(host))
        }}
      />
    )
  } else if (kind === 'notarget') {
    main = hosts.map(host => (
      <Button
        key={host.id}
        size="sm"
        label={t('ai.pop.switchTo', { target: host.profile })}
        onClick={() => {
          onClose()
          run(controller.selectHost(host))
        }}
      />
    ))
  }
  return (
    <>
      <div className="db-popover-title db-ai-why-title">
        <Icon name={iconName} />
        {t(`ai.pop.${kind}.title`)}
      </div>
      <p className="db-ai-why-text">{t(`ai.pop.${kind}.text`, { profile, other, reason })}</p>
      <p className="db-ai-why-note">{t('ai.pop.note')}</p>
      <div className="db-ai-why-foot">
        <Button size="sm" label={t('ai.pop.later')} data-autofocus="" onClick={onClose} />
        {main}
      </div>
    </>
  )
}

/**
 * AI 入口的按钮（「生成复盘」「新建复盘」，design-spec 10.11）。一个按钮四种状态：可用、dsh 未运行、没有可用的模型（含选定的
 * profile 不在线、还没选发送目标）、正在连接（含连接异常）。不可用时按钮仍可聚焦（aria-disabled），图标换成状态形状、文字变三级色，
 * 点了弹说明浮层，不在按钮旁边插说明文字；原因同时放在悬停提示和读屏说明里。
 */
export function AiEntryButton({ text, onOpen, primary = false, icon = 'sparkle' }: {
  text: string
  onOpen: () => void
  primary?: boolean
  icon?: 'sparkle' | IconName
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const hintId = useId()
  const availability = useAiAvailability()
  const [open, setOpen] = useState(false)
  const kind = whyKindOf(availability)
  // 浮层只在用户点按钮时出现：可用后 open 要复位，否则它在后台一直是 true，
  // 之后 dsh 再断开时浮层会自己弹出来、抢走焦点（点外面关闭的监听在藏起来时也已经卸掉）。
  useEffect(() => {
    if (kind === null) setOpen(false)
  }, [kind])
  let why: string | null = null
  if (availability.kind === 'no-host') why = noHostText(t, locale, availability.connection, availability.error)
  else if (availability.kind === 'target-offline') why = availability.profile === null ? t('ai.noTarget') : t('topbar.profileOffline', { profile: availability.profile })
  else if (availability.kind === 'no-model') why = t('settings.target.noModel')
  let state = 'ready'
  if (kind === 'connecting' || kind === 'error') state = 'connecting'
  else if (kind === 'offline') state = 'offline'
  else if (kind !== null) state = 'no-model'
  const stateIcon: IconName = state === 'no-model' ? 'warning' : state === 'connecting' ? 'half' : 'ring'
  return (
    <Popover
      open={open && kind !== null}
      onClose={() => {
        setOpen(false)
      }}
      label={kind === null ? text : t(`ai.pop.${kind}.title`)}
      alignEnd
      className="db-ai-why db-popover-pad"
      trigger={(
        <>
          <Tooltip text={why === null ? text : `${text} · ${why}`} disabled={why === null}>
            <button
              type="button"
              className={`db-btn ${primary ? 'db-btn-primary' : 'db-btn-quiet'} db-ai-entry`}
              data-state={state}
              aria-disabled={kind === null ? undefined : 'true'}
              aria-haspopup={kind === null ? undefined : 'dialog'}
              aria-expanded={kind === null ? undefined : open}
              aria-describedby={why === null ? undefined : hintId}
              onClick={() => {
                if (kind === null) onOpen()
                else setOpen(value => !value)
              }}
            >
              {icon === 'sparkle' ? <Sparkle className="db-ai-entry-icon" /> : <Icon name={icon} className="db-ai-entry-icon" />}
              <Icon name={stateIcon} className="db-ai-entry-state" />
              <span>{text}</span>
            </button>
          </Tooltip>
          {why === null ? null : <span className="db-sr-only" id={hintId}>{why}</span>}
        </>
      )}
    >
      {kind === null
        ? null
        : (
          <AiWhy
            availability={availability}
            kind={kind}
            onClose={() => {
              setOpen(false)
            }}
          />
        )}
    </Popover>
  )
}

/**
 * 任务页、项目页的「商量一下」（V0.1.9，原来的「和教练聊」）：到「今天」开一段对话，指着这件事。
 * 不按 dsh 的状态分样子：dsh 没开也能点，话会先存成想法。以前的对话记录照样能看、能在那里重试。
 */
export function CoachButton({ scope, label, small = false, collapse = false }: Pick<CoachRequest, 'scope' | 'label'> & { small?: boolean; collapse?: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <Tooltip text={t(collapse ? 'coach.discussTipCollapsed' : 'coach.discussTip')}>
      <button
        type="button"
        className={`db-btn db-btn-quiet${small ? ' db-btn-sm' : ''} db-ai-entry${collapse ? ' db-btn-collapse' : ''}`}
        data-state="ready"
        onClick={() => {
          discuss(controller, scope.kind === 'task' ? { kind: 'task', id: scope.taskId, label } : { kind: 'project', id: scope.projectId, label })
        }}
      >
        <ProjectIcon name="chat" className="db-ai-entry-icon" />
        <span>{t('coach.discuss')}</span>
      </button>
    </Tooltip>
  )
}
