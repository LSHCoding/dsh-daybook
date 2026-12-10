// 侧栏底部的 dsh 连接状态（V0.1.2 spec 4.10、4.21）：8px 状态图形 + 短文字；七种状态（已连接、未运行、正在连接、连接异常、
// 没有可用的模型、选定的 profile 不在线、还没有选定发送目标）。dsh 未运行、正在连接、连接异常时选定的 profile 照样在、也不在线，
// 状态下面第二行一句橙色小字「web 不在线」。紧凑档只留图形（CSS），全句在悬停提示和读屏名里。
// 按钮本身不带 role=status（会盖掉按钮语义），旁边一个视觉隐藏的 live 区播报状态变化。
// 点开是连接浮层（ConnectionDetails）：标题带图形、发送目标、在线的 profile、原因、下一步，和一行「本机功能不受影响」。

import { useRef, useState, type ReactElement } from 'react'
import type { AppStatus } from '../../../shared/types.ts'
import { run } from '../api.ts'
import { describeError, useLocale, useT, type Translate } from '../i18n.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import { Icon, type IconName } from '../ui/icons.tsx'
import { Popover } from '../ui/Popover.tsx'
import { useController, useMain } from './hooks.ts'
import { requestSettingsFocus } from './pages/settings-focus.ts'

export type ConnectionKind = 'connected' | 'offline' | 'connecting' | 'error' | 'nomodel' | 'profile' | 'notarget'

/** 七种状态按 app.status 判断，和 ai.ts 的 aiAvailability 同一个口径。 */
export function connectionKind(status: AppStatus | null): ConnectionKind {
  if (status === null || status.hosts.length === 0) {
    const connection = status?.connection ?? 'offline'
    return connection === 'connecting' ? 'connecting' : connection === 'error' ? 'error' : 'offline'
  }
  const active = status.activeHostId === null ? undefined : status.hosts.find(host => host.id === status.activeHostId)
  if (active === undefined) return status.preferredProfile === null ? 'notarget' : 'profile'
  return active.modelAvailable ? 'connected' : 'nomodel'
}

/** CSS 的 data-state：没有模型、profile 不在线、没有选定发送目标都是橙色半圆（warn）。 */
function dataState(kind: ConnectionKind): string {
  return kind === 'nomodel' || kind === 'profile' || kind === 'notarget' ? 'warn' : kind
}

interface ConnectionTexts {
  kind: ConnectionKind
  /** 侧栏那一行的短写法。 */
  short: string
  /** 悬停提示和读屏名里的全句。 */
  title: string
  /** 第二行小字（选定的 profile 也不在线）；没有时为 null。 */
  pref: string | null
}

export function connectionTexts(t: Translate, locale: Locale, status: AppStatus | null): ConnectionTexts {
  const kind = connectionKind(status)
  const preferred = status?.preferredProfile ?? null
  const active = status?.hosts.find(host => host.id === status.activeHostId) ?? null
  const other = status?.hosts.map(host => host.profile).join(', ') ?? ''
  let short: string
  let title: string
  switch (kind) {
    case 'connected':
      short = t('conn.state.connected')
      title = t('conn.title.connected', { profile: active?.profile ?? '' })
      break
    case 'connecting':
      short = t('conn.state.connecting')
      title = t('conn.title.connecting')
      break
    case 'error':
      short = t('conn.state.error')
      title = t('conn.title.error', { reason: describeError(locale, status?.connectionError ?? { code: 'daybook/internal' }) })
      break
    case 'nomodel':
      short = t('conn.state.nomodel')
      title = t('conn.title.nomodel')
      break
    case 'profile':
      short = t('conn.state.profile', { profile: preferred ?? '' })
      title = t('conn.title.profile', { profile: preferred ?? '', other })
      break
    case 'notarget':
      short = t('conn.state.notarget')
      title = t('conn.title.notarget')
      break
    default:
      short = t('conn.state.offline')
      title = t('conn.title.offline')
  }
  // dsh 未运行、正在连接、连接异常时 hosts 为空，选定的 profile 照样在、也不在线（真实 TopBar 的 preferredOffline）。
  const noHost = kind === 'offline' || kind === 'connecting' || kind === 'error'
  const pref = noHost && preferred !== null ? t('conn.prefOffline', { profile: preferred }) : null
  if (pref !== null) title = t('conn.titlePref', { title, profile: preferred ?? '' })
  return { kind, short, title, pref }
}

export function ConnectionStatus(): ReactElement {
  const t = useT()
  const locale = useLocale()
  const status = useMain(state => state.status)
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const texts = connectionTexts(t, locale, status)
  const separator = locale === 'en' ? ': ' : '：'
  return (
    <>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        label={t('settings.conn.label')}
        floating="above-end"
        className="db-popover-pad db-settings-conn"
        trigger={(
          <button
            ref={button}
            type="button"
            className="db-connection"
            data-state={dataState(texts.kind)}
            data-pref={texts.pref === null ? undefined : ''}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`${texts.short}${separator}${texts.title}`}
            title={texts.title}
            onClick={() => {
              setOpen(value => !value)
            }}
          >
            <span className="db-connection-icon" aria-hidden="true" />
            <span className="db-connection-text">{texts.short}</span>
            {texts.pref === null ? null : <span className="db-connection-pref">{texts.pref}</span>}
          </button>
        )}
      >
        <ConnectionDetails
          kind={texts.kind}
          onClose={() => {
            setOpen(false)
            button.current?.focus()
          }}
        />
      </Popover>
      <span className="db-live-region" role="status" aria-live="polite">{texts.short}</span>
    </>
  )
}

const KIND_ICON: Record<ConnectionKind, IconName> = {
  connected: 'dot', offline: 'ring', connecting: 'half', error: 'warning', nomodel: 'warning', profile: 'warning', notarget: 'warning',
}

/** 连接浮层的内容（spec 5.15 G7～G9）：状态名、事实表、说明、本机说明，下面是这个状态下能做的事（改用在线的 profile、打开 dsh、去设置）。 */
function ConnectionDetails({ kind, onClose }: { kind: ConnectionKind; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const status = useMain(state => state.status)
  const hosts = status?.hosts ?? []
  const active = hosts.find(host => host.id === status?.activeHostId) ?? null
  const preferred = status?.preferredProfile ?? null
  const other = hosts[0] ?? null
  const joiner = locale === 'en' ? ', ' : '、'

  const titles: Record<ConnectionKind, string> = {
    connected: t('settings.conn.t.connected'),
    offline: t('settings.conn.t.offline'),
    connecting: t('settings.conn.t.connecting'),
    error: t('settings.conn.t.error'),
    nomodel: t('settings.conn.t.nomodel'),
    profile: t('settings.conn.t.profile', { profile: preferred ?? '' }),
    notarget: t('settings.conn.t.notarget'),
  }
  const texts: Partial<Record<ConnectionKind, string>> = {
    offline: t('settings.conn.text.offline'),
    connecting: t('settings.conn.text.connecting'),
    error: t('settings.conn.text.error'),
    nomodel: t('settings.target.noModelHint'),
    profile: t('settings.conn.text.profile', { profile: preferred ?? '', other: other?.profile ?? '' }),
    notarget: t('settings.conn.text.notarget'),
  }
  const facts: Array<[string, string]> = []
  if (active !== null) facts.push([t('settings.conn.target'), t('settings.target.option', { profile: active.profile, model: active.modelAvailable && active.modelName !== null ? active.modelName : t('settings.target.noModel') })])
  // dsh 没运行、正在连接、连接异常、profile 不在线时选定的 profile 也照样写，和侧栏、发送目标行一致。
  else if (preferred !== null) facts.push([t('settings.conn.target'), t('settings.target.offlineOption', { profile: preferred })])
  if (hosts.length > 0) facts.push([t('settings.conn.online'), hosts.map(host => host.profile).join(joiner)])
  if (kind === 'error') facts.push([t('settings.conn.reason'), describeError(locale, status?.connectionError ?? { code: 'daybook/internal' })])

  const toSettings = (): void => {
    onClose()
    requestSettingsFocus(controller, 'target')
  }
  const openDsh = (): void => {
    onClose()
    run(controller.openDsh())
  }
  const switchTo = (): void => {
    if (other === null) return
    onClose()
    run(controller.selectHost(other))
  }
  let foot: ReactElement | null = null
  if (kind === 'connected') {
    foot = (
      <>
        <Button size="sm" variant="quiet" label={t('settings.conn.settings')} onClick={toSettings} />
        <Button size="sm" label={t('settings.conn.openDsh')} onClick={openDsh} />
      </>
    )
  } else if (kind === 'nomodel') {
    foot = <Button size="sm" label={t('settings.conn.openDsh')} onClick={openDsh} />
  } else if (kind === 'profile') {
    foot = (
      <>
        <Button size="sm" variant="quiet" label={t('settings.conn.settings')} onClick={toSettings} />
        {other === null ? null : <Button size="sm" variant="primary" label={t('settings.conn.switchTo', { profile: other.profile })} onClick={switchTo} />}
      </>
    )
  } else if (kind === 'notarget') {
    foot = <Button size="sm" variant="primary" label={t('settings.conn.choose')} onClick={toSettings} />
  }

  return (
    <>
      <div className="db-settings-conn-title" data-state={kind} tabIndex={-1} data-autofocus="">
        <Icon name={KIND_ICON[kind]} />
        <span>{titles[kind]}</span>
      </div>
      {facts.length === 0
        ? null
        : (
          <dl className="db-settings-conn-facts">
            {facts.map(([key, value]) => (
              <div key={key + value} style={{ display: 'contents' }}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
      {texts[kind] === undefined ? null : <p className="db-settings-conn-text">{texts[kind]}</p>}
      <p className="db-settings-conn-note">{t('settings.conn.local')}</p>
      {foot === null ? null : <div className="db-settings-conn-foot">{foot}</div>}
    </>
  )
}
