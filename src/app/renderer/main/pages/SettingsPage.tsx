// 小程序设置（需求 S-01、S-02、S-03、S-04、S-05、T-05，design-spec 9.8）：两个全局快捷键（录制按钮 + 文本框，
// 不合法不能保存，合法但注册失败可以保存并提示）、登录时自动启动、保存后自动隐藏小窗、结束会话后提示「记一条」、
// 周起始、语言与外观、发送目标（选定的 dsh profile）、数据（位置只读显示 + 打开；启动入口；导出；恢复；清除全部数据）、
// 退出 daybook。顶部写明材料预算、运行时等在 dsh 的插件配置页。dsh 离线时这里的设置全部可改。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { DataInfo } from '../../../../shared/app-api.ts'
import { acceleratorFromKeyEvent, formatAccelerator, parseAccelerator, type AcceleratorError } from '../../../../shared/accelerator.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import type { LocalePreference, Prefs, ShortcutStatus, ThemePreference, WeekStart } from '../../../../shared/types.ts'
import { hostOptionLabel } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import type { PrefsPatch } from '../controller.ts'
import { useController, useMain, useQuery } from '../hooks.ts'

type ShortcutCommand = 'capture' | 'main'

const NO_SHORTCUTS: readonly ShortcutStatus[] = []

const SHORTCUT_ERROR_KEYS: Record<Exclude<AcceleratorError, 'empty'>, UiKey> = {
  'syntax': 'settings.shortcut.error.syntax',
  'no-modifier': 'settings.shortcut.error.no-modifier',
  'shift-only': 'settings.shortcut.error.shift-only',
  'bad-key': 'settings.shortcut.error.bad-key',
}

/** 快捷键文本框的校验：空串表示不注册（允许），其余按 shared/accelerator.ts 的规则（S-01 边界）。 */
export function validateShortcut(value: string): { ok: true; canonical: string } | { ok: false; error: Exclude<AcceleratorError, 'empty'> } {
  if (value.trim() === '') return { ok: true, canonical: '' }
  const parsed = parseAccelerator(value)
  if (parsed.ok) return { ok: true, canonical: parsed.canonical }
  return { ok: false, error: parsed.reason === 'empty' ? 'syntax' : parsed.reason }
}

/** 全量清除的确认词（D29）：中文「清除」，英文「DELETE」。主进程同样核对。 */
export function confirmWord(t: Translate): string {
  return t('settings.data.clear.word')
}

export function SettingsPage(): ReactElement {
  const t = useT()
  const prefs = useMain(state => state.prefs)
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded db-settings" aria-labelledby="db-settings-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-settings-title">{t('settings.title')}</h1>
        </div>
        <ElsewhereNote />
        {prefs === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : (
            <>
              {/* 存着的快捷键变了（保存、全量清除时恢复默认）就重建这一节：文本框里的本地值跟着换成新的。 */}
              <ShortcutSection key={`${prefs.shortcuts.capture}|${prefs.shortcuts.main}`} prefs={prefs} />
              <GeneralSection prefs={prefs} />
              <TargetSection />
              <DataSection />
              <QuitSection />
            </>
          )}
      </section>
    </div>
  )
}

function ElsewhereNote(): ReactElement {
  const controller = useController()
  const t = useT()
  const [message, setMessage] = useState<string | null>(null)
  const open = async (): Promise<void> => {
    try {
      const result = await controller.api.call('app.openDsh', { target: 'plugin-page' })
      setMessage(result.opened ? null : t('settings.dshOffline'))
    } catch (error: unknown) {
      setMessage(describeError(controller.state.locale, errorInfoOf(error)))
    }
  }
  return (
    <div className="db-notice" role="note">
      <p>{t('settings.elsewhere')}</p>
      <button
        type="button"
        className="db-link"
        onClick={() => {
          run(open())
        }}
      >
        {t('settings.openPluginPage')}
      </button>
      {message === null ? null : <p className="db-warn-text">{message}</p>}
    </div>
  )
}

function ShortcutSection({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  // 选择函数不能每次新建数组（useSyncExternalStore 会当成状态变了反复渲染），状态还没到时用同一个空数组。
  const statuses = useMain(state => state.status?.shortcuts ?? NO_SHORTCUTS)
  const [values, setValues] = useState<Record<ShortcutCommand, string>>({ capture: prefs.shortcuts.capture, main: prefs.shortcuts.main })
  const [saving, setSaving] = useState(false)
  const checks = { capture: validateShortcut(values.capture), main: validateShortcut(values.main) }
  const duplicate = checks.capture.ok && checks.main.ok && checks.capture.canonical !== '' && checks.capture.canonical === checks.main.canonical
  const changed = values.capture !== prefs.shortcuts.capture || values.main !== prefs.shortcuts.main
  const valid = checks.capture.ok && checks.main.ok && !duplicate

  const save = async (): Promise<void> => {
    if (!checks.capture.ok || !checks.main.ok || duplicate) return
    setSaving(true)
    const shortcuts = { capture: checks.capture.canonical, main: checks.main.canonical }
    const ok = await controller.updatePrefs({ shortcuts })
    setSaving(false)
    if (!ok) return
    const applied = controller.state.prefs?.shortcuts ?? prefs.shortcuts
    setValues(applied)
    if (applied.capture === shortcuts.capture && applied.main === shortcuts.main) controller.toast(t('settings.shortcut.saved'))
  }

  return (
    <section className="db-section" aria-labelledby="db-settings-shortcuts">
      <h2 className="db-section-title" id="db-settings-shortcuts">{t('settings.shortcuts')}</h2>
      {(['capture', 'main'] as const).map(command => (
        <ShortcutField
          key={command}
          command={command}
          value={values[command]}
          status={statuses.find(item => item.command === command) ?? null}
          onChange={(value) => {
            setValues(prev => ({ ...prev, [command]: value }))
          }}
        />
      ))}
      {duplicate ? <p className="db-form-error" role="alert">{t('settings.shortcut.duplicate')}</p> : null}
      <p className="db-field-hint">{t('settings.shortcut.clearHint')}</p>
      <div className="db-row">
        <button
          type="button"
          className="db-button db-button-primary"
          disabled={!valid || !changed || saving}
          onClick={() => {
            run(save())
          }}
        >
          {t('common.save')}
        </button>
      </div>
    </section>
  )
}

function ShortcutField({ command, value, status, onChange }: {
  command: ShortcutCommand
  value: string
  status: ShortcutStatus | null
  onChange: (value: string) => void
}): ReactElement {
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const [recording, setRecording] = useState(false)
  const check = validateShortcut(value)
  const inputId = `db-shortcut-${command}`
  const errorId = `${inputId}-error`

  const onRecordKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!recording || isComposingKey(event.nativeEvent)) return
    // 录制时按键不往外冒泡：不然录 Ctrl+N 会顺手触发主窗口的「新建任务」。
    event.stopPropagation()
    if (event.key === 'Tab') {
      setRecording(false)
      return
    }
    event.preventDefault()
    if (event.key === 'Escape') {
      setRecording(false)
      return
    }
    const accelerator = acceleratorFromKeyEvent(event, platform)
    if (accelerator === null) return
    onChange(accelerator)
    setRecording(false)
  }

  let statusText: string | null = null
  if (status !== null && value === status.accelerator) {
    if (status.error !== undefined) statusText = describeError(locale, status.error)
    else if (status.warning !== undefined) statusText = describeError(locale, status.warning)
    else if (status.registered) statusText = t('settings.shortcut.registered')
    else if (status.accelerator !== '') statusText = t('settings.shortcut.notRegistered')
  }

  return (
    <div className="db-shortcut">
      <label className="db-field-label" htmlFor={inputId}>
        {t(command === 'capture' ? 'settings.shortcut.capture' : 'settings.shortcut.main')}
      </label>
      <div className="db-row">
        <input
          id={inputId}
          className="db-input db-shortcut-input"
          value={value}
          spellCheck={false}
          aria-invalid={!check.ok}
          aria-describedby={check.ok ? undefined : errorId}
          onChange={(event) => {
            onChange(event.target.value)
          }}
        />
        <button
          type="button"
          className="db-button"
          aria-pressed={recording}
          onClick={() => {
            setRecording(on => !on)
          }}
          onBlur={() => {
            setRecording(false)
          }}
          onKeyDown={onRecordKey}
        >
          {recording ? t('settings.shortcut.recording') : t('settings.shortcut.record')}
        </button>
        {check.ok && check.canonical !== '' ? <kbd className="db-kbd">{formatAccelerator(check.canonical, platform)}</kbd> : null}
      </div>
      {check.ok ? null : <p className="db-form-error" id={errorId} role="alert">{t(SHORTCUT_ERROR_KEYS[check.error])}</p>}
      {statusText === null
        ? null
        : <p className={status?.registered === true && status.error === undefined && status.warning === undefined ? 'db-muted' : 'db-warn-text'}>{statusText}</p>}
    </div>
  )
}

function GeneralSection({ prefs }: { prefs: Prefs }): ReactElement {
  const controller = useController()
  const t = useT()
  const update = (patch: PrefsPatch): void => {
    run(controller.updatePrefs(patch))
  }
  return (
    <>
      <section className="db-section" aria-labelledby="db-settings-startup">
        <h2 className="db-section-title" id="db-settings-startup">{t('settings.startup')}</h2>
        <label className="db-check-label">
          <input
            type="checkbox"
            checked={prefs.autostart}
            onChange={(event) => {
              update({ autostart: event.target.checked, autostartAsked: true })
            }}
          />
          {t('settings.autostart')}
        </label>
      </section>
      <section className="db-section" aria-labelledby="db-settings-notes">
        <h2 className="db-section-title" id="db-settings-notes">{t('settings.capture')}</h2>
        <label className="db-check-label">
          <input
            type="checkbox"
            checked={prefs.hideCaptureAfterSave}
            onChange={(event) => {
              update({ hideCaptureAfterSave: event.target.checked })
            }}
          />
          {t('settings.hideAfterSave')}
        </label>
        <label className="db-check-label">
          <input
            type="checkbox"
            checked={prefs.promptEntryAfterSession}
            onChange={(event) => {
              update({ promptEntryAfterSession: event.target.checked })
            }}
          />
          {t('settings.promptAfterSession')}
        </label>
      </section>
      <section className="db-section" aria-labelledby="db-settings-calendar">
        <h2 className="db-section-title" id="db-settings-calendar">{t('settings.calendar')}</h2>
        <label className="db-field db-field-inline">
          <span className="db-field-label">{t('settings.weekStart')}</span>
          <select
            className="db-select"
            value={String(prefs.weekStart)}
            onChange={(event) => {
              const weekStart: WeekStart = event.target.value === '0' ? 0 : 1
              update({ weekStart })
            }}
          >
            <option value="1">{t('settings.weekStart.1')}</option>
            <option value="0">{t('settings.weekStart.0')}</option>
          </select>
        </label>
      </section>
      <section className="db-section" aria-labelledby="db-settings-appearance">
        <h2 className="db-section-title" id="db-settings-appearance">{t('settings.appearance')}</h2>
        <label className="db-field db-field-inline">
          <span className="db-field-label">{t('settings.locale')}</span>
          <select
            className="db-select"
            value={prefs.locale}
            onChange={(event) => {
              update({ locale: event.target.value as LocalePreference })
            }}
          >
            <option value="dsh">{t('settings.locale.dsh')}</option>
            <option value="system">{t('settings.locale.system')}</option>
            <option value="zh">{t('settings.locale.zh')}</option>
            <option value="en">{t('settings.locale.en')}</option>
          </select>
        </label>
        <label className="db-field db-field-inline">
          <span className="db-field-label">{t('settings.theme')}</span>
          <select
            className="db-select"
            value={prefs.theme}
            onChange={(event) => {
              update({ theme: event.target.value as ThemePreference })
            }}
          >
            <option value="dsh">{t('settings.theme.dsh')}</option>
            <option value="system">{t('settings.theme.system')}</option>
            <option value="light">{t('settings.theme.light')}</option>
            <option value="dark">{t('settings.theme.dark')}</option>
          </select>
        </label>
      </section>
    </>
  )
}

/** 选择框里「选定的 profile 不在线」那一项的值：Host 的 ID 不会以 # 开头；这一项也设成不能选中。 */
const OFFLINE_TARGET = '#offline-profile'

/**
 * 发送目标（D30，design-spec 6）：显示 app.status 里用户选定的 Host（activeHostId）；选定的 profile 不在线时
 * （preferredProfile 不为空）照样显示它并提示，不自动换用别的 profile。改选调用 app.selectHost，由主进程记进偏好。
 */
function TargetSection(): ReactElement {
  const controller = useController()
  const t = useT()
  const status = useMain(state => state.status)
  const hosts = status?.hosts ?? []
  const activeHostId = status?.activeHostId ?? null
  const active = hosts.find(host => host.id === activeHostId) ?? null
  const preferred = status?.preferredProfile ?? null
  // 主进程只在选定的 profile 不在线时给出 preferredProfile；这里再核对一次在线列表，两边对不上时以在线列表为准。
  const preferredOffline = preferred !== null && !hosts.some(host => host.profile === preferred)
  // 没有选定的在线 Host 时，选择框停在那个不在线的 profile 上，不显示成选了别的。
  const showOffline = active === null && preferredOffline
  const value = active !== null ? active.id : showOffline ? OFFLINE_TARGET : ''
  const select = async (hostId: string): Promise<void> => {
    if (hostId === '' || hostId === OFFLINE_TARGET) return
    try {
      await controller.api.call('app.selectHost', { hostId })
      controller.setStatus(await controller.api.call('app.status', {}))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }
  return (
    <section className="db-section" aria-labelledby="db-settings-target">
      <h2 className="db-section-title" id="db-settings-target">{t('settings.target')}</h2>
      <p className="db-field-hint">{t('settings.target.hint')}</p>
      {hosts.length === 0
        ? <p className="db-muted">{t('settings.target.none')}</p>
        : (
          <label className="db-field db-field-inline">
            <span className="db-field-label">{t('settings.target')}</span>
            <select
              className="db-select"
              value={value}
              onChange={(event) => {
                run(select(event.target.value))
              }}
            >
              {value === '' ? <option value="" disabled>{t('settings.target.choose')}</option> : null}
              {showOffline
                ? <option value={OFFLINE_TARGET} disabled>{t('settings.target.offlineOption', { profile: preferred })}</option>
                : null}
              {hosts.map(host => <option key={host.id} value={host.id}>{hostOptionLabel(t, host)}</option>)}
            </select>
          </label>
        )}
      {preferredOffline
        ? <p className="db-warn-text" role="status">{t('settings.target.preferredOffline', { profile: preferred })}</p>
        : null}
    </section>
  )
}

function DataSection(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const info = useQuery('data.info', {}, [])
  const [message, setMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)
  const [clearing, setClearing] = useState(false)
  const data = info.data

  const openFolder = async (which: 'data' | 'launcher' | 'backups'): Promise<void> => {
    try {
      await controller.api.call('data.openFolder', { which })
    } catch (error: unknown) {
      setMessage({ tone: 'error', text: describeError(locale, errorInfoOf(error)) })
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
      if (result.path !== null) setMessage({ tone: 'info', text: t('settings.data.exported', { path: result.path }) })
    } catch (error: unknown) {
      setMessage({ tone: 'error', text: describeError(locale, errorInfoOf(error)) })
    }
  }

  const restore = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('settings.data.restore.title'),
      message: t('settings.data.restore.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'restore', label: t('settings.data.restore.choose'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'restore') return
    try {
      const result = await controller.api.call('data.restore', {})
      if (!result.restored) return
      controller.bump(['all'])
      setMessage({ tone: 'info', text: t('settings.data.restored', { path: result.backupPath ?? '' }) })
    } catch (error: unknown) {
      // 文件无效、版本不符或损坏时拒绝，当前数据不变（AT-26）：原因留在页面上，不只是一闪而过的提示。
      setMessage({ tone: 'error', text: describeError(locale, errorInfoOf(error)) })
    }
  }

  return (
    <section className="db-section" aria-labelledby="db-settings-data">
      <h2 className="db-section-title" id="db-settings-data">{t('settings.data')}</h2>
      {info.error === null ? null : <p className="db-form-error" role="alert">{describeError(locale, info.error)}</p>}
      {data === null ? null : <DataPaths info={data} onOpen={openFolder} />}
      <div className="db-row">
        <button
          type="button"
          className="db-button"
          onClick={() => {
            run(exportAll())
          }}
        >
          {t('settings.data.export')}
        </button>
        <button
          type="button"
          className="db-button"
          onClick={() => {
            run(restore())
          }}
        >
          {t('settings.data.restore')}
        </button>
        <button
          type="button"
          className="db-button db-button-danger"
          onClick={() => {
            setClearing(true)
          }}
        >
          {t('settings.data.clear')}
        </button>
      </div>
      {message === null
        ? null
        : <p className={message.tone === 'error' ? 'db-form-error' : 'db-muted'} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
      {clearing
        ? (
          <ClearDataDialog
            onClose={() => {
              setClearing(false)
            }}
            onCleared={() => {
              setClearing(false)
            }}
          />
        )
        : null}
    </section>
  )
}

function DataPaths({ info, onOpen }: { info: DataInfo; onOpen: (which: 'data' | 'launcher' | 'backups') => Promise<void> }): ReactElement {
  const t = useT()
  const rows: Array<{ which: 'data' | 'launcher' | 'backups'; label: string; path: string | null }> = [
    { which: 'data', label: t('settings.data.location'), path: info.dataDir },
    { which: 'launcher', label: t('settings.data.launcher'), path: info.launcherPath },
    { which: 'backups', label: t('settings.data.backups'), path: info.backupsDir },
  ]
  return (
    <dl className="db-facts db-paths">
      {rows.map(row => (
        <div key={row.which}>
          <dt>{row.label}</dt>
          <dd>
            <code className="db-path">{row.path ?? t('settings.data.launcherMissing')}</code>
            <button
              type="button"
              className="db-link"
              disabled={row.path === null}
              onClick={() => {
                run(onOpen(row.which))
              }}
            >
              {t('common.open')}
            </button>
          </dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * 全量清除（T-05、S-05，design-spec 11.3）：列出将删除的内容、备份目录和其中恢复前的自动备份份数，偏好、运行时分别勾选，
 * 输入确认词后执行。数据位置还没读到（或读不到）时照样能清除，说明里不写目录和份数。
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
      controller.bump(['all'])
      // 主进程不推偏好变化：勾了「恢复为默认值」时不重读，界面会一直按旧的语言、明暗、周起始显示，设置页也显示旧值。
      // 状态里的待确认数量等也跟着清零了，一起重读。
      await Promise.all([controller.refreshPrefs(), controller.refreshStatus()])
      onCleared()
      // 清除后数据为空：回到周视图，结果用提示说明（设置页已经离开，页面上的说明看不到）。
      controller.navigate({ name: 'week' })
      controller.toast(t('settings.data.cleared'))
    } catch (failure: unknown) {
      const info = errorInfoOf(failure)
      let text = describeError(locale, info)
      // 只有教练工作目录里还剩东西，其余步骤都做了：照成功时那样重读偏好和状态，对话框留着给用户看说明（这时不自动退出）。
      if (info.code === 'daybook/clear/incomplete') {
        controller.bump(['all'])
        backupInfo.reload()
        await Promise.all([controller.refreshPrefs(), controller.refreshStatus()])
        if (deleteRuntime) text = t('settings.data.clear.runtimePending', { message: text })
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

  return (
    <Modal
      title={t('settings.data.clear.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" disabled={busy} onClick={close}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-button db-button-danger"
            disabled={!matches || busy || backupInfo.loading}
            onClick={() => {
              run(clear())
            }}
          >
            {t('settings.data.clear.confirm')}
          </button>
        </>
      )}
    >
      <p className="db-modal-message">
        {backupInfo.loading
          ? t('common.loading')
          : backupInfo.data === null || backupInfo.error !== null
            ? t('settings.data.clear.messageNoInfo')
            : t('settings.data.clear.message', { backups: backupInfo.data.backupsDir, count: backupInfo.data.backupCount })}
      </p>
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={resetPrefs}
          onChange={(event) => {
            setResetPrefs(event.target.checked)
          }}
        />
        {t('settings.data.clear.resetPrefs')}
      </label>
      <label className="db-check-label">
        <input
          type="checkbox"
          checked={deleteRuntime}
          onChange={(event) => {
            setDeleteRuntime(event.target.checked)
          }}
        />
        {t('settings.data.clear.deleteRuntime')}
      </label>
      <label className="db-field">
        <span className="db-field-label">{t('settings.data.clear.prompt', { word: expected })}</span>
        <input
          className="db-input"
          value={word}
          data-autofocus=""
          spellCheck={false}
          onChange={(event) => {
            setWord(event.target.value)
          }}
        />
      </label>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </Modal>
  )
}

function QuitSection(): ReactElement {
  const controller = useController()
  const t = useT()
  const version = useMain(state => state.status?.appVersion ?? null)
  return (
    <section className="db-section" aria-labelledby="db-settings-quit">
      <h2 className="db-section-title" id="db-settings-quit">{t('settings.quit')}</h2>
      <p className="db-field-hint">{t('settings.quit.hint')}</p>
      <div className="db-row">
        <button
          type="button"
          className="db-button"
          onClick={() => {
            run(controller.api.call('app.quit', {}), (error: unknown) => {
              controller.toastError(error)
            })
          }}
        >
          {t('settings.quit')}
        </button>
        {version === null ? null : <span className="db-muted">{t('settings.version', { version })}</span>}
      </div>
    </section>
  )
}
