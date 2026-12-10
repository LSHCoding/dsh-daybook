// 侧栏底部的 dsh 连接状态（V0.1.2 spec 4.10、4.21）：8px 状态图形 + 短文字；七种状态（已连接、未运行、正在连接、连接异常、
// 没有可用的模型、选定的 profile 不在线、还没有选定发送目标）。dsh 未运行、正在连接、连接异常时选定的 profile 照样在、也不在线，
// 状态下面第二行一句橙色小字「web 不在线」。紧凑档只留图形（CSS），全句在悬停提示和读屏名里。
// 按钮本身不带 role=status（会盖掉按钮语义），旁边一个视觉隐藏的 live 区播报状态变化。
// 点开是连接浮层；浮层的完整内容（「改用 …」等）归设置组，这里先放状态、profile、模型和一句说明。

import { useRef, useState, type ReactElement } from 'react'
import type { AppStatus } from '../../../shared/types.ts'
import { describeError, useLocale, useT, type Translate } from '../i18n.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { Popover } from '../ui/Popover.tsx'
import { useMain } from './hooks.ts'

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
  const active = status?.hosts.find(host => host.id === status.activeHostId) ?? null
  const separator = locale === 'en' ? ': ' : '：'
  return (
    <>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false)
        }}
        label={t('conn.pop.label')}
        className="db-popover-pad db-conn-pop"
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
        <div className="db-popover-title">{texts.title}</div>
        <dl className="db-meta-list" style={{ gridTemplateColumns: '72px 1fr' }}>
          <dt>{t('conn.pop.selected')}</dt>
          <dd>{status?.preferredProfile ?? active?.profile ?? t('conn.pop.none')}</dd>
          <dt>{t('conn.pop.online')}</dt>
          <dd>{status === null || status.hosts.length === 0 ? t('conn.pop.none') : status.hosts.map(host => host.profile).join(', ')}</dd>
          <dt>{t('conn.pop.model')}</dt>
          <dd>{active?.modelName ?? t('conn.pop.none')}</dd>
        </dl>
        <p style={{ marginTop: 8, fontSize: 12, lineHeight: '16px', color: 'var(--db-text-3)' }}>{t('conn.pop.note')}</p>
      </Popover>
      <span className="db-live-region" role="status" aria-live="polite">{texts.short}</span>
    </>
  )
}
