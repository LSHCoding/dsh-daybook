// 小程序设置（需求 S-01～S-05、T-05，design-spec 9.8；V0.1.2 spec 5.15；V0.1.4 design-spec 8；V0.1.9 多一组「协作规则」）：九组，每一行左边名称加说明、右边控件，全部即时生效（没有「保存」）。
// 通用（自动启动、小窗、记一条）、全局快捷键（录制框）、日历、语言与外观、AI（发送目标、插件配置页）、协作规则（RulesGroup.tsx）、外部 Agent（MCP 开关、端口、写入方式、可见内容、接入片段、口令）、
// 数据（位置、导出、恢复、清除）、关于（版本、退出）。
// dsh 离线时本地设置全部可改，只有发送目标和插件配置页两行跟着 dsh 的状态变。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_SHORTCUTS, formatAccelerator, type ShortcutCommand } from '../../../../shared/accelerator.ts'
import type { DataInfo, McpInfo } from '../../../../shared/app-api.ts'
import { pluralUiKey, type UiKey } from '../../../../shared/i18n/ui.ts'
import { agentDisplayName, MCP_AGENTS, type McpAgent } from '../../../../shared/mcp.ts'
import { mcpSnippets, type McpSnippetKind } from '../../../../shared/mcp-snippets.ts'
import type { LocalePreference, McpPrefs, Prefs, ShortcutStatus, ThemePreference, WeekStart } from '../../../../shared/types.ts'
import { hostOptionLabel } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { copyText } from '../../clipboard.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Icon } from '../../ui/icons.tsx'
import { ImpactList } from '../../ui/ImpactList.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { SelectButton } from '../../ui/SelectButton.tsx'
import { ContextMenu, type MenuAnchor } from '../../ui/ContextMenu.tsx'
import { SettingsDesc, SettingsGroup, SettingsRow } from '../../ui/SettingsRow.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { ShortcutRecorder } from '../../ui/ShortcutRecorder.tsx'
import { Switch } from '../../ui/Switch.tsx'
import { forgetDrafts } from '../../agent/client.ts'
import type { PrefsPatch } from '../controller.ts'
import { useBack, useController, useMain, useQuery } from '../hooks.ts'
import { RulesGroup } from './RulesGroup.tsx'
import { onSettingsFocusRequest, takeSettingsFocus } from './settings-focus.ts'

export { validateShortcut } from '../../ui/ShortcutRecorder.tsx'


const NO_SHORTCUTS: readonly ShortcutStatus[] = []

/** 三个全局快捷键，按默认值表的顺序排。 */
const COMMANDS = Object.keys(DEFAULT_SHORTCUTS) as ShortcutCommand[]

/** 全量清除的确认词（D29）：中文「清除」，英文「DELETE」。主进程同样核对。 */
export function confirmWord(t: Translate): string {
  return t('settings.data.clear.word')
}

export function SettingsPage(): ReactElement {
  const t = useT()
  const prefs = useMain(state => state.prefs)
  const back = useBack()
  const scroll = useRef<HTMLDivElement>(null)

  // 提示条、连接浮层的「去设置」「去恢复」：滚到对应的组，焦点交给「恢复…」或发送目标。
  useEffect(() => {
    const go = (): void => {
      const target = takeSettingsFocus()
      const root = scroll.current
      if (target === null || root === null) return
      const row = root.querySelector<HTMLElement>(`[data-row="${target === 'restore' ? 'restore' : target === 'rules' ? 'rules-folder' : 'target'}"]`)
      row?.scrollIntoView({ block: 'center' })
      row?.querySelector<HTMLElement>('button')?.focus()
    }
    go()
    return onSettingsFocusRequest(go)
  }, [prefs === null])

  return (
    <section style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHead column back={back} title={t('settings.title')} />
      <div ref={scroll} className="db-page-scroll" data-keep-scroll="settings">
        <div className="db-list-page db-col">
          <div className="db-settings">
            {prefs === null
              ? <SettingsLoading />
              : (
                <>
                  <GeneralGroup prefs={prefs} />
                  <ShortcutGroup prefs={prefs} />
                  <CalendarGroup prefs={prefs} />
                  <AppearanceGroup prefs={prefs} />
                  <AiGroup />
                  <RulesGroup prefs={prefs} />
                  <McpGroup prefs={prefs} />
                  <DataGroup />
                  <AboutGroup />
                </>
              )}
          </div>
        </div>
      </div>
    </section>
  )
}

function SettingsLoading(): ReactElement {
  const t = useT()
  const group = (rows: number, key: number): ReactElement => (
    <section key={key} className="db-settings-group" aria-hidden="true">
      <div className="db-settings-head"><Skeleton width={64} height={12} style={{ alignSelf: 'center' }} /></div>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="db-settings-row">
          <span className="db-settings-text">
            <Skeleton width={['42%', '36%', '48%'][index % 3] ?? '40%'} height={14} />
            <Skeleton width={['58%', '50%', '64%'][index % 3] ?? '50%'} height={10} style={{ marginTop: 6 }} />
          </span>
          <span className="db-settings-ctl"><Skeleton width={index % 2 === 1 ? 30 : 136} height={index % 2 === 1 ? 18 : 30} /></span>
        </div>
      ))}
    </section>
  )
  return (
    <div aria-busy="true">
      <span className="db-live-region" role="status">{t('settings.loading')}</span>
      {group(3, 0)}
      {group(2, 1)}
      {group(1, 2)}
    </div>
  )
}

function GeneralGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const update = (patch: PrefsPatch): void => {
    run(controller.updatePrefs(patch))
  }
  return (
    <SettingsGroup id="general" title={t('settings.group.general')}>
      <SettingsRow asLabel title={t('settings.autostart')} desc={<SettingsDesc>{t('settings.autostart.desc')}</SettingsDesc>}>
        <Switch
          checked={prefs.autostart}
          label={t('settings.autostart')}
          onChange={(checked) => {
            update({ autostart: checked, autostartAsked: true })
          }}
        />
      </SettingsRow>
      <SettingsRow asLabel title={t('settings.hideAfterSave')} desc={<SettingsDesc>{t('settings.hideAfterSave.desc')}</SettingsDesc>}>
        <Switch
          checked={prefs.hideCaptureAfterSave}
          label={t('settings.hideAfterSave')}
          onChange={(checked) => {
            update({ hideCaptureAfterSave: checked })
          }}
        />
      </SettingsRow>
      <SettingsRow asLabel title={t('settings.promptAfterSession')} desc={<SettingsDesc>{t('settings.promptAfterSession.desc')}</SettingsDesc>}>
        <Switch
          checked={prefs.promptEntryAfterSession}
          label={t('settings.promptAfterSession')}
          onChange={(checked) => {
            update({ promptEntryAfterSession: checked })
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

function ShortcutGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  // 选择函数不能每次新建数组（useSyncExternalStore 会当成状态变了反复渲染），状态还没到时用同一个空数组。
  const statuses = useMain(state => state.status?.shortcuts ?? NO_SHORTCUTS)

  const commit = async (command: ShortcutCommand, accelerator: string): Promise<void> => {
    const shortcuts = { ...prefs.shortcuts, [command]: accelerator }
    const saved = await controller.updatePrefs({ shortcuts })
    const applied = controller.state.prefs?.shortcuts
    if (saved && applied !== undefined && COMMANDS.every(one => applied[one] === shortcuts[one])) controller.toast(t('settings.shortcut.saved'))
  }

  const statusOf = (command: ShortcutCommand): { text: string; tone: 'ok' | 'warn' } | null => {
    const status = statuses.find(item => item.command === command)
    if (status === undefined || status.accelerator === '' || status.accelerator !== prefs.shortcuts[command]) return null
    const keys = (value: string): string => formatAccelerator(value, platform)
    if (status.error !== undefined) {
      // 主进程退回了旧组合：detail 是没登记上的新组合。
      if (status.error.code === 'daybook/shortcut/taken' && status.error.detail !== undefined) {
        return { text: t('settings.shortcut.taken', { keys: keys(status.error.detail), old: keys(status.accelerator) }), tone: 'warn' }
      }
      // duplicate 的 detail 是没登记上的新组合，说明里不带。
      if (status.error.code === 'daybook/shortcut/duplicate') return { text: describeError(locale, { code: status.error.code }), tone: 'warn' }
      return { text: describeError(locale, status.error), tone: 'warn' }
    }
    if (status.warning !== undefined) return { text: describeError(locale, status.warning), tone: 'warn' }
    if (status.registered) return { text: t('settings.shortcut.registered'), tone: 'ok' }
    return { text: t('settings.shortcut.notRegistered'), tone: 'warn' }
  }

  return (
    <SettingsGroup id="shortcuts" title={t('settings.group.shortcuts')}>
      {COMMANDS.map(command => (
        <ShortcutRecorder
          key={command}
          name={t(`settings.shortcut.${command}`)}
          value={prefs.shortcuts[command]}
          otherValues={COMMANDS.filter(one => one !== command).map(one => prefs.shortcuts[one])}
          platform={platform}
          status={statusOf(command)}
          retry={statuses.some(item => item.command === command && !item.registered && item.accelerator === prefs.shortcuts[command])}
          onCommit={(accelerator) => {
            run(commit(command, accelerator))
          }}
        />
      ))}
    </SettingsGroup>
  )
}

function CalendarGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  return (
    <SettingsGroup id="calendar" title={t('settings.group.calendar')}>
      <SettingsRow title={t('settings.weekStart')} desc={<SettingsDesc>{t('settings.weekStart.desc')}</SettingsDesc>}>
        <Segmented<'1' | '0'>
          mode="radio"
          className="db-settings-radios"
          label={t('settings.weekStart')}
          value={String(prefs.weekStart) as '1' | '0'}
          items={[{ value: '1', label: t('settings.weekStart.1') }, { value: '0', label: t('settings.weekStart.0') }]}
          onChange={(value) => {
            const weekStart: WeekStart = value === '0' ? 0 : 1
            run(controller.updatePrefs({ weekStart }))
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

function AppearanceGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const appearance = useMain(state => state.status?.appearance ?? null)
  const dshUp = useMain(state => state.status?.connection === 'connected')
  // 跟随 dsh / 系统时写出现在实际是哪个；dsh 没连上时用上次同步的值（resolveAppearance）。
  const now = (pref: string, valueName: string, synced: string | null | undefined): string | null => {
    // 从没同步过（或同步下来的就是「跟随系统」）时，主进程退回系统设置，不能写成「沿用上次同步的」。
    if (pref === 'dsh') return t(dshUp ? 'settings.now.followDsh' : synced == null || synced === 'system' ? 'settings.now.followDshNever' : 'settings.now.followDshOffline', { v: valueName })
    if (pref === 'system') return t('settings.now.followSystem', { v: valueName })
    return null
  }
  const langName = t(appearance?.locale === 'en' ? 'settings.v.en' : 'settings.v.zh')
  const themeName = t(appearance?.theme === 'dark' ? 'settings.v.dark' : 'settings.v.light')
  const localeDesc = appearance === null ? null : now(prefs.locale, langName, prefs.lastDshAppearance?.locale)
  const themeDesc = appearance === null ? null : now(prefs.theme, themeName, prefs.lastDshAppearance?.theme)
  return (
    <SettingsGroup id="appearance" title={t('settings.group.appearance')}>
      <SettingsRow title={t('settings.locale')} desc={localeDesc === null ? undefined : <SettingsDesc>{localeDesc}</SettingsDesc>}>
        <Segmented<LocalePreference>
          mode="radio"
          className="db-settings-radios"
          label={t('settings.locale')}
          value={prefs.locale}
          items={(['dsh', 'system', 'zh', 'en'] as const).map(value => ({ value, label: t(`settings.locale.${value}`) }))}
          onChange={(value) => {
            run(controller.updatePrefs({ locale: value }))
          }}
        />
      </SettingsRow>
      <SettingsRow title={t('settings.theme')} desc={themeDesc === null ? undefined : <SettingsDesc>{themeDesc}</SettingsDesc>}>
        <Segmented<ThemePreference>
          mode="radio"
          className="db-settings-radios"
          label={t('settings.theme')}
          value={prefs.theme}
          items={(['dsh', 'system', 'light', 'dark'] as const).map(value => ({ value, label: t(`settings.theme.${value}`) }))}
          onChange={(value) => {
            run(controller.updatePrefs({ theme: value }))
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

/** 选择框里「选定的 profile 不在线」那一项的值：Host 的 ID 不会以 # 开头；这一项也设成不能选中。 */
const OFFLINE_TARGET = '#offline-profile'

/**
 * 发送目标（D30，design-spec 6）：显示 app.status 里用户选定的 Host（activeHostId）；选定的 profile 不在线时
 * （preferredProfile 不为空）照样显示它并提示，不自动换用别的 profile。改选调用 app.selectHost，由主进程记进偏好。
 * 同一组里的「插件配置页」一行：dsh 没连上时提前写明打不开，点了照样调 app.openDsh。
 */
function AiGroup(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const status = useMain(state => state.status)
  const [pluginMessage, setPluginMessage] = useState<string | null>(null)
  const hosts = status?.hosts ?? []
  const activeHostId = status?.activeHostId ?? null
  const active = hosts.find(host => host.id === activeHostId) ?? null
  const preferred = status?.preferredProfile ?? null
  // 主进程只在选定的 profile 不在线时给出 preferredProfile；这里再核对一次在线列表，两边对不上时以在线列表为准。
  const preferredOffline = preferred !== null && !hosts.some(host => host.profile === preferred)
  // 没有选定的在线 Host 时，选择框停在那个不在线的 profile 上，不显示成选了别的。
  const showOffline = active === null && preferredOffline
  const dshUp = hosts.length > 0 || status?.connection === 'connected'
  const connection = status?.connection ?? 'offline'

  // 点击时写下的「dsh 没有运行」「打不开」说明不随状态变：dsh 连上后要清掉，免得和侧栏的「已连接」矛盾。
  useEffect(() => {
    if (dshUp) setPluginMessage(null)
  }, [dshUp])

  const select = async (hostId: string): Promise<void> => {
    if (hostId === '' || hostId === OFFLINE_TARGET) return
    try {
      await controller.api.call('app.selectHost', { hostId })
      controller.setStatus(await controller.api.call('app.status', {}))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const openPlugin = async (): Promise<void> => {
    try {
      const result = await controller.api.call('app.openDsh', { target: 'plugin-page' })
      setPluginMessage(result.opened ? null : t('settings.dshOffline'))
    } catch (error: unknown) {
      setPluginMessage(describeError(controller.state.locale, errorInfoOf(error)))
    }
  }

  const preferredLine = preferredOffline
    ? <SettingsDesc tone="warn" role="status">{t('settings.target.preferredOffline', { profile: preferred })}</SettingsDesc>
    : null
  let control: ReactElement
  let desc: ReactElement
  if (hosts.length === 0) {
    // 没有在线的 Host：按连接状态分三种写法。
    if (connection === 'connecting') {
      control = <span className="db-settings-value"><Icon name="half" className="db-icon-12" />{t('settings.target.connecting')}</span>
      desc = <SettingsDesc>{t('settings.target.hint')}</SettingsDesc>
    } else if (connection === 'error') {
      control = <span className="db-settings-value" data-tone="error"><Icon name="warning" className="db-icon-12" />{t('conn.state.error')}</span>
      desc = <SettingsDesc tone="error">{t('settings.target.error', { reason: describeError(locale, status?.connectionError ?? { code: 'daybook/internal' }) })}</SettingsDesc>
    } else {
      control = <span className="db-settings-value"><Icon name="ring" className="db-icon-12" />{t('settings.target.none')}</span>
      desc = <SettingsDesc>{t('settings.target.noneHint')}</SettingsDesc>
    }
  } else {
    const warnButton = showOffline || (active !== null && (!active.modelAvailable || active.outdated !== null))
    control = (
      <TargetMenu
        label={t('settings.target')}
        separator={locale === 'en' ? ': ' : '：'}
        text={active !== null ? hostOptionLabel(t, active) : showOffline ? t('settings.target.offlineOption', { profile: preferred }) : t('settings.target.choose')}
        placeholder={active === null && !showOffline}
        warn={warnButton}
        entries={[
          ...(showOffline
            ? [{ key: OFFLINE_TARGET, label: t('settings.target.offlineOption', { profile: preferred }), checked: true, disabled: true }]
            : []),
          ...hosts.map(host => ({
            key: host.id,
            label: host.profile,
            checked: host.id === activeHostId,
            disabled: false,
            ariaLabel: hostOptionLabel(t, host),
            hint: `${host.modelAvailable && host.modelName !== null ? host.modelName : t('settings.target.noModel')}${host.outdated === null ? '' : ` · ${t('settings.target.outdatedShort')}`}`,
          })),
        ]}
        onChoose={(key) => {
          run(select(key))
        }}
      />
    )
    desc = active !== null && !active.modelAvailable
      ? <SettingsDesc tone="warn">{t('settings.target.noModelHint')}</SettingsDesc>
      : active?.outdated != null
        ? <SettingsDesc tone="warn">{t('settings.target.outdatedHint')}</SettingsDesc>
        : <SettingsDesc>{t('settings.target.hint')}</SettingsDesc>
    if (showOffline) desc = <></>
  }

  return (
    <SettingsGroup id="ai" title={t('settings.group.ai')} intro={t('settings.ai.intro')}>
      <SettingsRow
        title={t('settings.target')}
        rowId="target"
        desc={<>{desc}{preferredLine}</>}
      >
        {control}
      </SettingsRow>
      <SettingsRow
        title={t('settings.plugin')}
        rowId="plugin"
        desc={(
          <>
            <SettingsDesc>{t('settings.plugin.desc')}</SettingsDesc>
            {pluginMessage !== null
              ? <SettingsDesc tone="warn" role="status">{pluginMessage}</SettingsDesc>
              : dshUp ? null : <SettingsDesc tone="warn">{t('settings.plugin.offline')}</SettingsDesc>}
          </>
        )}
      >
        <Button
          icon="external"
          label={t('settings.openPluginPage')}
          aria-disabled={dshUp ? undefined : true}
          {...(dshUp ? {} : { tip: t('settings.plugin.offline') })}
          onClick={() => {
            run(openPlugin())
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

/** 接入片段里口令被遮住时的样子：固定长度，不泄露口令长度以外的信息。 */
const TOKEN_MASK = '••••••••'

/** 每个 Agent、每种片段下面的一句用法（写到哪个文件、怎么添加）。 */
const SNIPPET_HINT_KEYS = {
  'claude-code': { 'command': 'settings.mcp.hint.claude-code.command', 'add-json': 'settings.mcp.hint.claude-code.add-json' },
  'codex': { toml: 'settings.mcp.hint.codex.toml' },
  'kimi': { json: 'settings.mcp.hint.kimi.json' },
  'workbuddy': { json: 'settings.mcp.hint.workbuddy.json' },
  'other': { json: 'settings.mcp.hint.other.json' },
} as const satisfies Record<McpAgent, Partial<Record<McpSnippetKind, UiKey>>>

const SNIPPET_NAME_KEYS: Record<McpSnippetKind, UiKey> = {
  'command': 'settings.mcp.snip.command',
  'add-json': 'settings.mcp.snip.add-json',
  'json': 'settings.mcp.snip.json',
  'toml': 'settings.mcp.snip.toml',
}

const MCP_PORT_MIN = 1024
const MCP_PORT_MAX = 65535

/** 端口输入框里的文字是不是合法端口（1024 到 65535 的整数）；合法时返回数字。 */
function parsePort(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null
  const port = Number(text)
  return port >= MCP_PORT_MIN && port <= MCP_PORT_MAX ? port : null
}

/**
 * 外部 Agent（MCP，V0.1.4 design-spec 8）：开关、监听状态、端口、写入方式、可见内容、接入片段、重新生成口令。
 * 开关、端口、写入方式、可见内容是偏好（prefs.update，mcp 要整块给齐）；监听状态和口令来自 mcp.info，改完偏好后重读一次
 * （主进程等启停做完才回答）。切到「直接生效」「全部内容」要先确认：这两项放宽了 Agent 能做的事和能看到的内容（红线 3、4）。
 */
function McpGroup({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const mcp = prefs.mcp
  const info = useQuery('mcp.info', {}, [])
  // 重新生成口令后马上用新口令（重读要等一轮），重读到了再换回查询结果
  const [fresh, setFresh] = useState<McpInfo | null>(null)
  useEffect(() => {
    setFresh(null)
  }, [info.data])
  const current = fresh ?? info.data
  const [portText, setPortText] = useState(String(mcp.port))
  const [portInvalid, setPortInvalid] = useState(false)
  const [agent, setAgent] = useState<McpAgent>('claude-code')
  const [showToken, setShowToken] = useState(false)
  useEffect(() => {
    setPortText(String(mcp.port))
    setPortInvalid(false)
  }, [mcp.port])

  const apply = async (next: McpPrefs, message?: string): Promise<void> => {
    const saved = await controller.updatePrefs({ mcp: next })
    info.reload()
    if (saved && message !== undefined) controller.toast(message)
  }

  const changeWrite = async (writeMode: McpPrefs['writeMode']): Promise<void> => {
    if (writeMode === 'direct') {
      const choice = await controller.confirm({
        title: t('settings.mcp.write.directTitle'),
        message: t('settings.mcp.write.directMessage'),
        buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'direct', label: t('settings.mcp.write.directOk'), tone: 'primary' }],
        defaultButton: 'cancel',
        cancelButton: 'cancel',
      })
      if (choice !== 'direct') return
    }
    await apply({ ...mcp, writeMode })
  }

  const changeVisibility = async (visibility: McpPrefs['visibility']): Promise<void> => {
    if (visibility === 'full') {
      const choice = await controller.confirm({
        title: t('settings.mcp.visibility.fullTitle'),
        message: t('settings.mcp.visibility.fullMessage'),
        buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'full', label: t('settings.mcp.visibility.fullOk'), tone: 'primary' }],
        defaultButton: 'cancel',
        cancelButton: 'cancel',
      })
      if (choice !== 'full') return
    }
    await apply({ ...mcp, visibility })
  }

  const commitPort = (): void => {
    const port = parsePort(portText)
    setPortInvalid(port === null)
    if (port === null || port === mcp.port) return
    run(apply({ ...mcp, port }, t('settings.mcp.port.changed', { port })))
  }

  const rotate = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('settings.mcp.rotate.title'),
      message: t('settings.mcp.rotate.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'rotate', label: t('settings.mcp.rotate.ok'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'rotate') return
    try {
      setFresh(await controller.api.call('mcp.rotateToken', {}))
      info.reload()
      controller.toast(t('settings.mcp.rotated'))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const copy = async (code: string): Promise<void> => {
    if (await copyText(code)) controller.toast(t('settings.mcp.copied'))
    else controller.toast(t('settings.mcp.copyFailed'), 'error')
  }

  // 状态：偏好是关的就是关；打开后在读到监听结果之前写「正在检查」，免得短暂显示成旧的「已关闭」
  let statusText: string
  let statusTone: 'ok' | 'warn' | undefined
  if (!mcp.enabled) statusText = t('settings.mcp.status.off')
  else if (current === null || info.loading || current.status === 'off') statusText = t('settings.mcp.status.checking')
  else if (current.status === 'listening') {
    statusText = t('settings.mcp.status.listening', { port: mcp.port })
    statusTone = 'ok'
  } else if (current.status === 'port-in-use') {
    statusText = t('settings.mcp.status.portInUse')
    statusTone = 'warn'
  } else {
    statusText = t('settings.mcp.status.error')
    statusTone = 'warn'
  }

  const token = current?.token ?? ''
  const snippets = token === '' ? [] : mcpSnippets(agent, mcp.port, token)
  const hints: Partial<Record<McpSnippetKind, UiKey>> = SNIPPET_HINT_KEYS[agent]

  return (
    <SettingsGroup id="mcp" title={t('settings.group.mcp')} intro={t('settings.mcp.intro')}>
      <SettingsRow asLabel title={t('settings.mcp.enable')} desc={<SettingsDesc>{t('settings.mcp.enable.desc')}</SettingsDesc>}>
        <Switch
          checked={mcp.enabled}
          label={t('settings.mcp.enable')}
          onChange={(enabled) => {
            run(apply({ ...mcp, enabled }))
          }}
        />
      </SettingsRow>
      <SettingsRow title={t('settings.mcp.status')} rowId="mcp-status" desc={<SettingsDesc {...(statusTone === undefined ? {} : { tone: statusTone })} role="status">{statusText}</SettingsDesc>} />
      <SettingsRow
        title={t('settings.mcp.port')}
        desc={(
          <>
            <SettingsDesc>{t('settings.mcp.port.desc')}</SettingsDesc>
            {portInvalid ? <SettingsDesc tone="error" role="alert">{t('settings.mcp.port.invalid')}</SettingsDesc> : null}
          </>
        )}
      >
        <input
          type="number"
          className="db-input db-settings-port"
          aria-label={t('settings.mcp.port')}
          aria-invalid={portInvalid ? true : undefined}
          min={MCP_PORT_MIN}
          max={MCP_PORT_MAX}
          value={portText}
          onChange={(event) => {
            setPortText(event.target.value)
          }}
          onBlur={commitPort}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitPort()
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t('settings.mcp.write')}
        desc={(
          <>
            <SettingsDesc>{t('settings.mcp.write.confirm.desc')}</SettingsDesc>
            <SettingsDesc>{t('settings.mcp.write.direct.desc')}</SettingsDesc>
          </>
        )}
      >
        <Segmented<McpPrefs['writeMode']>
          mode="radio"
          className="db-settings-radios"
          label={t('settings.mcp.write')}
          value={mcp.writeMode}
          items={[{ value: 'confirm', label: t('settings.mcp.write.confirm') }, { value: 'direct', label: t('settings.mcp.write.direct') }]}
          onChange={(value) => {
            run(changeWrite(value))
          }}
        />
      </SettingsRow>
      <SettingsRow
        title={t('settings.mcp.visibility')}
        desc={(
          <>
            <SettingsDesc>{t('settings.mcp.visibility.basic.desc')}</SettingsDesc>
            <SettingsDesc>{t('settings.mcp.visibility.full.desc')}</SettingsDesc>
          </>
        )}
      >
        <Segmented<McpPrefs['visibility']>
          mode="radio"
          className="db-settings-radios"
          label={t('settings.mcp.visibility')}
          value={mcp.visibility}
          items={[{ value: 'basic', label: t('settings.mcp.visibility.basic') }, { value: 'full', label: t('settings.mcp.visibility.full') }]}
          onChange={(value) => {
            run(changeVisibility(value))
          }}
        />
      </SettingsRow>
      <SettingsRow title={t('settings.mcp.connect')} desc={<SettingsDesc>{t('settings.mcp.connect.desc')}</SettingsDesc>}>
        <SelectButton<McpAgent>
          label={t('settings.mcp.connect')}
          value={agent}
          options={MCP_AGENTS.map(value => ({ value, label: agentDisplayName(value, locale) }))}
          alignEnd
          onChange={setAgent}
        />
        <Button
          variant="quiet"
          size="sm"
          label={t(showToken ? 'settings.mcp.hideToken' : 'settings.mcp.showToken')}
          aria-pressed={showToken}
          disabled={token === ''}
          onClick={() => {
            setShowToken(value => !value)
          }}
        />
      </SettingsRow>
      {token === ''
        ? (
          info.error === null
            ? (
              // 口令只在开关打开后才生成（主进程关着时回空口令）：关着时说明片段为什么没有。
              mcp.enabled
                ? null
                : <div className="db-settings-inline"><SettingsDesc>{t('settings.mcp.connect.off')}</SettingsDesc></div>
            )
            : (
              <div className="db-settings-inline">
                <div className="db-inline-error">
                  <Icon name="warning" />
                  <span>{t('common.loadFailed', { reason: describeError(locale, info.error) })}</span>
                  <Button size="sm" label={t('settings.failed.retry')} onClick={info.reload} />
                </div>
              </div>
            )
        )
        : (
          <div className="db-mcp-snips">
            {snippets.map((snippet) => {
              const name = t(SNIPPET_NAME_KEYS[snippet.kind])
              const hint = hints[snippet.kind]
              return (
                <div key={snippet.kind} className="db-mcp-snip" data-snippet={snippet.kind}>
                  <div className="db-mcp-snip-head">
                    <span className="db-mcp-snip-name">{name}</span>
                    <Button
                      size="sm"
                      label={t('settings.mcp.copy')}
                      aria-label={t('settings.mcp.copyOne', { name })}
                      onClick={() => {
                        // 复制的是完整口令，不管界面上有没有遮住
                        run(copy(snippet.code))
                      }}
                    />
                  </div>
                  <pre className="db-mcp-code" tabIndex={0} aria-label={name}>{showToken ? snippet.code : snippet.code.split(token).join(TOKEN_MASK)}</pre>
                  {hint === undefined ? null : <SettingsDesc>{t(hint)}</SettingsDesc>}
                </div>
              )
            })}
            <SettingsDesc tone="warn">{t('settings.mcp.tokenWarn')}</SettingsDesc>
            <SettingsDesc>{t('settings.mcp.askWarn')}</SettingsDesc>
          </div>
        )}
      <SettingsRow title={t('settings.mcp.rotate')} rowId="mcp-rotate" desc={<SettingsDesc>{t('settings.mcp.rotate.desc')}</SettingsDesc>}>
        <Button
          label={t('settings.mcp.rotate.button')}
          onClick={() => {
            run(rotate())
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

type DataRow = 'data' | 'launcher' | 'backups' | 'export' | 'restore'

interface DataMessage {
  row: DataRow
  tone: 'ok' | 'error'
  text: string
  /** 错误码（只有 tone 为 error 时有）。 */
  code?: string
}

function DataGroup(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const info = useQuery('data.info', {}, [])
  const [message, setMessage] = useState<DataMessage | null>(null)
  const [clearing, setClearing] = useState(false)
  const data = info.data
  const win = platform === 'win32'

  const line = (row: DataRow): ReactElement | null => {
    if (message === null || message.row !== row) return null
    if (message.tone === 'error') {
      // 「当前数据没有改变」只跟在恢复失败后面；restore/failed 的文案自己已经说了，不再套一层。
      const wrap = row === 'restore' && message.code !== 'daybook/restore/failed'
      return <SettingsDesc tone="error" role="alert">{wrap ? t('settings.data.failedUnchanged', { reason: message.text }) : message.text}</SettingsDesc>
    }
    return <SettingsDesc tone="ok" role="status">{message.text}</SettingsDesc>
  }

  const openFolder = async (which: 'data' | 'launcher' | 'backups'): Promise<void> => {
    try {
      await controller.api.call('data.openFolder', { which })
      setMessage(current => (current !== null && current.row === which ? null : current))
    } catch (error: unknown) {
      setMessage({ row: which, tone: 'error', text: describeError(locale, errorInfoOf(error)) })
    }
  }

  const exportAll = async (): Promise<void> => {
    // 导出前提示文件可能含敏感工作内容（S-04）。
    const choice = await controller.confirm({
      title: t('settings.data.export'),
      message: t('settings.data.exportNotice'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'export', label: t('settings.data.export'), tone: 'primary' }],
      defaultButton: 'export',
      cancelButton: 'cancel',
    })
    if (choice !== 'export') return
    try {
      const result = await controller.api.call('data.export', {})
      if (result.path !== null) setMessage({ row: 'export', tone: 'ok', text: t('settings.data.exported', { path: result.path }) })
    } catch (error: unknown) {
      setMessage({ row: 'export', tone: 'error', text: describeError(locale, errorInfoOf(error)) })
    }
  }

  const restore = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('settings.data.restore.title'),
      impact: [
        { kind: 'delete', label: t('settings.impact.replace'), value: t('settings.restore.replace') },
        { kind: 'keep', label: t('settings.impact.backup'), value: t('settings.restore.backup') },
        { kind: 'none', label: t('settings.impact.badFile'), value: t('settings.restore.bad') },
      ],
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'restore', label: t('settings.data.restore.choose'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'restore') return
    try {
      const result = await controller.api.call('data.restore', {})
      if (!result.restored) return
      controller.bump(['all'])
      // 恢复前自动备份了一份：「备份」一行的份数要重读（data.info 不挂在任何失效类别上，bump 不会让它重读）。
      info.reload()
      // 原来没有数据文件时没有备份（backupPath 为 null），不能写一个空路径。
      setMessage({ row: 'restore', tone: 'ok', text: result.backupPath === null ? t('settings.data.restoredNoBackup') : t('settings.data.restored', { path: result.backupPath }) })
    } catch (error: unknown) {
      // 文件无效、版本不符或损坏时拒绝，当前数据不变（AT-26）：原因留在页面上，不只是一闪而过的提示。
      const failure = errorInfoOf(error)
      setMessage({ row: 'restore', tone: 'error', text: describeError(locale, failure), code: failure.code })
    }
  }

  const openButton = (which: 'data' | 'launcher' | 'backups', disabled: boolean): ReactElement => {
    const show = which === 'launcher'
    const tip = t(show ? (win ? 'settings.data.showTipWin' : 'settings.data.showTip') : (win ? 'settings.data.openTipWin' : 'settings.data.openTip'))
    return (
      <Button
        variant="quiet"
        size="sm"
        icon="folder"
        label={t(show ? 'settings.data.show' : 'settings.data.open')}
        tip={tip}
        disabled={disabled}
        onClick={() => {
          run(openFolder(which))
        }}
      />
    )
  }

  const placeholder = (width: string): ReactElement => (
    <span className="db-settings-desc"><Skeleton width={width} height={12} style={{ margin: '2px 0' }} /></span>
  )

  let folders: ReactElement
  if (info.loading && data === null) {
    folders = (
      <>
        <SettingsRow title={t('settings.data.location')} desc={placeholder('62%')}>{openButton('data', true)}</SettingsRow>
        <SettingsRow title={t('settings.data.launcher')} desc={placeholder('54%')}>{openButton('launcher', true)}</SettingsRow>
        <SettingsRow title={t('settings.data.backups')} desc={placeholder('62%')}>{openButton('backups', true)}</SettingsRow>
      </>
    )
  } else if (data === null) {
    folders = (
      <div className="db-settings-inline">
        <div className="db-inline-error" role="alert">
          <Icon name="warning" />
          <span>{t('common.loadFailed', { reason: describeError(locale, info.error ?? { code: 'daybook/db/unavailable' }) })}</span>
          <Button size="sm" label={t('settings.failed.retry')} onClick={info.reload} />
        </div>
      </div>
    )
  } else {
    folders = <DataPaths info={data} line={line} openButton={openButton} />
  }

  return (
    <SettingsGroup id="data" title={t('settings.group.data')} intro={t('settings.data.intro')}>
      {folders}
      <SettingsRow title={t('settings.data.exportRow')} rowId="export" desc={<><SettingsDesc>{t('settings.data.exportDesc')}</SettingsDesc>{line('export')}</>}>
        <Button
          label={t('settings.data.export')}
          onClick={() => {
            run(exportAll())
          }}
        />
      </SettingsRow>
      <SettingsRow title={t('settings.data.restoreRow')} rowId="restore" desc={<><SettingsDesc>{t('settings.data.restoreDesc')}</SettingsDesc>{line('restore')}</>}>
        <Button
          label={t('settings.data.restore')}
          onClick={() => {
            run(restore())
          }}
        />
      </SettingsRow>
      <SettingsRow danger title={t('settings.data.clearRow')} rowId="clear" desc={<SettingsDesc>{t('settings.data.clearDesc')}</SettingsDesc>}>
        <Button
          variant="danger"
          label={t('settings.data.clear')}
          onClick={() => {
            setClearing(true)
          }}
        />
      </SettingsRow>
      {clearing
        ? (
          // 遮罩是 absolute 定位，放在页面里只盖住内容区；挂到 .db-app 上才盖住整个窗口（和别的对话框一致）
          createPortal(
            <ClearDataDialog
              onClose={() => {
                setClearing(false)
              }}
              onCleared={() => {
                setClearing(false)
              }}
            />,
            document.querySelector('.db-app') ?? document.body,
          )
        )
        : null}
    </SettingsGroup>
  )
}

function DataPaths({ info, line, openButton }: {
  info: DataInfo
  line: (row: DataRow) => ReactElement | null
  openButton: (which: 'data' | 'launcher' | 'backups', disabled: boolean) => ReactElement
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  return (
    <>
      <SettingsRow title={t('settings.data.location')} rowId="path-data" desc={<><SettingsDesc path>{info.dataDir}</SettingsDesc>{line('data')}</>}>
        {openButton('data', false)}
      </SettingsRow>
      <SettingsRow
        title={t('settings.data.launcher')}
        rowId="path-launcher"
        desc={(
          <>
            {info.launcherPath === null
              ? <SettingsDesc>{t('settings.data.launcherMissing')}</SettingsDesc>
              : <><SettingsDesc path>{info.launcherPath}</SettingsDesc><SettingsDesc>{t('settings.data.launcherDesc')}</SettingsDesc></>}
            {line('launcher')}
          </>
        )}
      >
        {openButton('launcher', info.launcherPath === null)}
      </SettingsRow>
      <SettingsRow
        title={t('settings.data.backups')}
        rowId="path-backups"
        desc={<><SettingsDesc path>{info.backupsDir}</SettingsDesc><SettingsDesc>{t(pluralUiKey(locale, 'settings.data.backupCount', info.backupCount), { n: info.backupCount })}</SettingsDesc>{line('backups')}</>}
      >
        {openButton('backups', false)}
      </SettingsRow>
    </>
  )
}

/**
 * 全量清除（T-05、S-05，design-spec 11.3）：删除确认框的统一写法（问句标题、影响表、脚注），列出将删除的内容、备份目录和其中恢复前的自动备份份数，
 * 偏好、运行时分别勾选，输入确认词后执行。数据位置还没读到（或读不到）时照样能清除，说明里不写目录和份数。
 */
export interface ClearDataDialogProps {
  onClose: () => void
  onCleared: () => void
}

export function ClearDataDialog({ onClose, onCleared }: ClearDataDialogProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const backupInfo = useQuery('data.info', {}, [])
  // 默认的规则文件夹随数据一起删，自己指定的不动：说明里写清是哪一种。读不到时按两种都说。
  const rules = useQuery('rules.info', {}, []).data
  const [word, setWord] = useState('')
  const [resetPrefs, setResetPrefs] = useState(false)
  const [deleteRuntime, setDeleteRuntime] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const expected = confirmWord(t)
  const matches = word.trim() === expected
  // 清除进行中，菜单栏还能把主窗口跳到别的页面，这个对话框跟着卸载（下面的 catch 要知道）
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const clear = async (): Promise<void> => {
    if (!matches || busy || backupInfo.loading) return
    setBusy(true)
    try {
      await controller.api.call('data.clear', { confirmWord: word.trim(), resetPrefs, deleteRuntime })
      forgetDrafts()
      controller.bump(['all'])
      // 主进程不推偏好变化：勾了「恢复为默认值」时不重读，界面会一直按旧的语言、明暗、周起始显示，设置页也显示旧值。
      // 状态里的待确认数量等也跟着清零了，一起重读。
      await Promise.all([controller.refreshPrefs(), controller.refreshStatus()])
      onCleared()
      // 勾了删除运行时：清除完 daybook 会直接退出，不换页。
      if (deleteRuntime) return
      // 清除后数据为空：回到首页「今天」，结果用提示说明（设置页已经离开，页面上的说明看不到）。
      controller.navigate({ name: 'home' })
      // 恢复默认偏好可能换了界面语言：t 是清除前渲染时的闭包，要按刷新后的语言取。
      controller.toast(controller.t('settings.clear.done'))
    } catch (failure: unknown) {
      const info = errorInfoOf(failure)
      let text = describeError(locale, info)
      // 只有教练工作目录里还剩东西，其余步骤都做了：照成功时那样重读偏好和状态，对话框留着给用户看说明（这时不自动退出）。
      if (info.code === 'daybook/clear/incomplete') {
        forgetDrafts()
        controller.bump(['all'])
        backupInfo.reload()
        await Promise.all([controller.refreshPrefs(), controller.refreshStatus()])
        if (deleteRuntime) text = `${text}${locale === 'en' ? '. ' : '。'}${t('settings.clear.runtimePending')}`
      }
      // 对话框已经不在了：说明改用提示气泡（在 MainApp 层），用户不能以为已经清干净
      if (!mounted.current) {
        controller.toast(text, 'error')
        return
      }
      setError(text)
      setBusy(false)
    }
  }

  // 清除中不能关：主进程照样在清，对话框关掉之后「没清干净」的说明（clear/incomplete）就没有地方显示了
  const close = (): void => {
    if (!busy) onClose()
  }

  const loading = backupInfo.loading
  const known = backupInfo.data !== null && backupInfo.error === null ? backupInfo.data : null
  const backupsLine = loading
    ? <Skeleton width="62%" height={12} style={{ margin: '4px 0' }} />
    : known === null
      ? t('settings.clear.backupsNoInfo')
      : known.backupCount === 0
        ? t('settings.clear.backupsNone')
        : known.backupCount === 1
          ? t('settings.clear.backupsOne')
          : t(pluralUiKey(locale, 'settings.clear.backups', known.backupCount), { n: known.backupCount })

  const check = (checked: boolean, onChange: (value: boolean) => void, title: string, sub: string): ReactElement => (
    <label className="db-settings-check">
      <Checkbox checked={checked} label={title} disabled={busy} onChange={onChange} />
      <span className="db-settings-check-text">
        <span className="db-settings-check-title">{title}</span>
        <span className="db-settings-check-sub">{sub}</span>
      </span>
    </label>
  )

  return (
    <Modal
      title={t('settings.clear.title')}
      wide
      dismissible={!busy}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-btn" disabled={busy} onClick={close}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-btn db-btn-danger-solid"
            disabled={!matches || busy || loading}
            onClick={() => {
              run(clear())
            }}
          >
            {busy ? t('settings.clear.busy') : t('settings.clear.confirm')}
          </button>
        </>
      )}
    >
      <div className="db-settings-dlg">
        <ImpactList
          rows={[
            {
              kind: 'delete',
              value: (
                <span className="db-settings-impact-list">
                  <span>{t('settings.clear.records')}</span>
                  <span>{t('settings.clear.coach')}</span>
                  {rules?.isDefault === false ? null : <span>{t('settings.clear.rules')}</span>}
                  <span>{backupsLine}</span>
                  {known === null ? null : <span className="db-settings-path">{known.backupsDir}</span>}
                </span>
              ),
            },
            {
              kind: 'none',
              value: (
                <span className="db-settings-impact-list">
                  <span>{rules?.isDefault === false ? t('settings.clear.keepWithRules') : t('settings.clear.keep')}</span>
                  <span>{t('settings.clear.keepDsh')}</span>
                </span>
              ),
            },
          ]}
        />
        <p className="db-modal-note">{t('confirm.footnote.delete')}</p>
        <div className="db-settings-checks">
          {check(resetPrefs, setResetPrefs, t('settings.clear.resetPrefs'), t('settings.clear.resetPrefsDesc'))}
          {check(deleteRuntime, setDeleteRuntime, t('settings.clear.deleteRuntime'), t('settings.clear.deleteRuntimeDesc'))}
        </div>
        <div className="db-field db-settings-confirm">
          <label className="db-field-label" htmlFor="db-settings-clear-word">{t('settings.clear.prompt', { word: expected })}</label>
          <input
            id="db-settings-clear-word"
            className="db-input"
            value={word}
            data-autofocus=""
            spellCheck={false}
            autoComplete="off"
            readOnly={busy}
            aria-readonly={busy ? true : undefined}
            onChange={(event) => {
              setWord(event.target.value)
            }}
          />
        </div>
        {error === null ? null : <p className="db-field-error db-settings-clear-error" role="alert">{error}</p>}
      </div>
    </Modal>
  )
}

function AboutGroup(): ReactElement {
  const controller = useController()
  const t = useT()
  const version = useMain(state => state.status?.appVersion ?? null)
  const update = useMain(state => state.status?.updateAvailable ?? false)
  const restart = (): void => {
    run(controller.api.call('app.restart', {}), (error: unknown) => {
      controller.toastError(error)
    })
  }
  const versionText = version === null ? null : t('settings.versionValue', { v: version })
  return (
    <SettingsGroup id="about" title={t('settings.group.about')}>
      {update
        ? (
          <SettingsRow
            title={t('settings.version')}
            desc={<>{versionText === null ? null : <SettingsDesc>{versionText}</SettingsDesc>}<SettingsDesc>{t('settings.update')}</SettingsDesc></>}
          >
            <Button label={t('settings.restart')} onClick={restart} />
          </SettingsRow>
        )
        : (
          <SettingsRow title={t('settings.version')}>
            {versionText === null ? null : <span className="db-settings-value db-settings-version">{versionText}</span>}
          </SettingsRow>
        )}
      <SettingsRow title={t('settings.quit')} desc={<SettingsDesc>{t('settings.quit.hint')}</SettingsDesc>}>
        <Button
          label={t('settings.quit')}
          onClick={() => {
            run(controller.api.call('app.quit', {}), (error: unknown) => {
              controller.toastError(error)
            })
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

interface TargetEntry {
  key: string
  label: string
  checked: boolean
  disabled: boolean
  ariaLabel?: string
  hint?: string
}

/** 发送目标：输入框外形的按钮，点开是 menuitemradio 的菜单（profile 名在左、模型在右），照原型。 */
function TargetMenu({ label, separator, text, placeholder, warn, entries, onChoose }: {
  label: string
  separator: string
  text: string
  placeholder: boolean
  warn: boolean
  entries: TargetEntry[]
  onChoose: (key: string) => void
}): ReactElement {
  const button = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null)
  return (
    <>
      <button
        ref={button}
        type="button"
        className="db-picker-btn"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={`${label}${separator}${text}`}
        data-fk="setTarget"
        {...(warn ? { 'data-warn': '' } : {})}
        {...(placeholder ? { 'data-placeholder': '' } : {})}
        onClick={() => {
          setAnchor(current => (current === null ? { rect: (button.current ?? document.body).getBoundingClientRect() } : null))
        }}
      >
        {warn ? <Icon name="warning" className="db-icon-12" /> : null}
        <span className="db-truncate">{text}</span>
        <Icon name="chevron-down" className="db-icon-12 db-chev" />
      </button>
      {anchor === null
        ? null
        : (
          <ContextMenu
            anchor={anchor}
            label={label}
            triggerRef={button}
            items={entries.map(entry => ({
              key: entry.key,
              label: entry.label,
              checked: entry.checked,
              role: 'menuitemradio' as const,
              disabled: entry.disabled,
              ...(entry.ariaLabel === undefined ? {} : { ariaLabel: entry.ariaLabel }),
              ...(entry.hint === undefined ? {} : { hint: entry.hint }),
              onSelect: () => {
                onChoose(entry.key)
              },
            }))}
            onClose={() => {
              setAnchor(null)
            }}
          />
        )}
    </>
  )
}
