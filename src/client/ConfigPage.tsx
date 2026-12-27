// daybook 在 dsh 插件页里的配置页（需求 S-01、5.10 右栏、A-06、A-07、N-08；design-spec 4.4、4.5、5.1、5.5、5.8）。
// 改编自 dsh-promptx 的 src/client/ConfigPage.tsx（同一维护者，MIT）：暂存后一次保存、动作按钮、运行时一节的写法沿用它。
//
// 页面分四节：小程序（连接状态、版本落后提示、连接的 profile、三个动作、全局快捷键的注册状态）、运行时（状态、进度、下载源、
// 下载 / 重试 / 删除）、AI（将发送到的模型、材料预算、工具与技能的说明）、数据（数据目录、启动入口、权限提醒），
// 最后一行写明其余设置在小程序里（S-01「两处都写明另一处有哪些设置」）。
//
// 保存方式照 dsh 自己的设置表单（dsh-promptx D12）：材料预算和下载源的改动先暂存，底部一个「保存」一次提交所有改动过的字段；
// 没有改动、有字段不合法、正在保存时「保存」不可用，保存中显示「保存中…」；Host 返回的字段错误显示在对应字段下面，
// 暂存的值保留，并给出提示；离开页面（组件卸载）丢弃没保存的改动；不设「取消」。
// 不能直接用 dsh 的 SettingsForm 组件：AGENTS.md 不允许把 dsh 的 Client 包当模块 require，所以照它的行为自己实现。
//
// 动作类按钮立即执行，不经过暂存：「启动小程序」「打开主窗口」「重启小窗」「下载 / 重试」「删除运行时」。
// 状态一律是「图标 + 文字」，图标的形状各不相同，不只靠颜色区分（N-08）。

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { formatAccelerator } from '../shared/accelerator.ts'
import { toErrorInfo, type ErrorInfo } from '../shared/errors.ts'
import type { Locale } from '../shared/i18n/index.ts'
import {
  MATERIAL_BUDGET,
  type ActionResult,
  type CompanionView,
  type ConfigUpdateResult,
  type DaybookConfig,
  type PanelStatus,
  type RuntimeSourceSetting,
  type RuntimeStatus,
} from '../shared/panel.ts'
import { COACH_SKILL_NAME } from '../shared/prompts/coach.ts'
import type { AppState } from '../shared/protocol.ts'
import { TOOL_NAMES } from '../shared/tools.ts'
import type { DaybookApi, StatusStore } from './api.ts'
import { Button, clampPercent, ProgressBar, StatusIcon, type StatusTone } from './controls.tsx'
import {
  baseConfig,
  changedPatch,
  draftFromPatch,
  formValues,
  pruneSettled,
  sameConfig,
  validateDraft,
  withField,
  withoutError,
  type AcceptedSave,
  type ConfigField,
  type Draft,
  type FieldErrors,
  type FormValues,
  type Patch,
} from './form.ts'
import { errorText, fieldErrorText, type DaybookLocaleKey, type DaybookTranslate } from './locale.ts'
import { CONFIG_PAGE_CSS } from './styles.ts'

/** 配置页用到的接口：保存配置和几个动作。 */
export type ConfigPageApi = Pick<DaybookApi, 'saveConfig' | 'companion' | 'runtime'>

export interface ConfigPageProps {
  t: DaybookTranslate
  /** 长轮询循环提供的状态，和导航逻辑共用一份。 */
  store: StatusStore
  api: ConfigPageApi
  /** 页面当前的界面语言（错误码文案取 shared/i18n/errors.ts 的哪一份）。 */
  language: Locale
}

const SEPARATOR = ' · '

export function ConfigPage({ t, store, api, language }: ConfigPageProps): ReactNode {
  const { status, error } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  let body: ReactNode
  if (status === null) {
    body = (
      <p className="daybook-notice" role="status">
        {error === null ? t('loading') : t('loadFailed', { reason: errorText(t, language, error) })}
      </p>
    )
  } else {
    body = <ConfigForm t={t} language={language} status={status} api={api} connectionError={error} />
  }
  return (
    <div className="daybook-config" data-daybook-config="">
      <style>{CONFIG_PAGE_CSS}</style>
      {body}
    </div>
  )
}

interface FormProps {
  t: DaybookTranslate
  language: Locale
  status: PanelStatus
  api: ConfigPageApi
  connectionError: ErrorInfo | null
}

function ConfigForm(props: FormProps): ReactNode {
  const { t, language, status } = props
  const form = useStagedConfig(status.config, props.api)
  const actions = useActions(props.api)
  const ids = useId()
  const { values, errors, saving } = form
  const range = budgetRange(language)
  return (
    <>
      {props.connectionError === null ? null : <p className="daybook-notice" data-tone="warning" role="status">{t('reconnecting')}</p>}

      <section className="daybook-section" aria-labelledby={`${ids}-companion`}>
        <h4 className="daybook-section-title" id={`${ids}-companion`}>{t('sectionCompanion')}</h4>
        <CompanionField t={t} language={language} status={status} actions={actions} />
        <ShortcutsField
          t={t}
          language={language}
          platform={status.platform}
          connected={status.companion.state === 'connected'}
          appState={liveAppState(status.companion)}
        />
      </section>

      <section className="daybook-section" aria-labelledby={`${ids}-runtime`}>
        <h4 className="daybook-section-title" id={`${ids}-runtime`}>{t('sectionRuntime')}</h4>
        <RuntimeField t={t} language={language} runtime={status.runtime} actions={actions} />
        <RuntimeSourceField
          t={t}
          value={values.runtimeSource}
          error={errors.runtimeSource === undefined ? undefined : fieldErrorText(t, 'runtimeSource', errors.runtimeSource, range)}
          disabled={saving}
          onChange={(value) => {
            form.stage('runtimeSource', value)
          }}
        />
      </section>

      <section className="daybook-section" aria-labelledby={`${ids}-ai`}>
        <h4 className="daybook-section-title" id={`${ids}-ai`}>{t('sectionAi')}</h4>
        <ModelField t={t} status={status} />
        <BudgetField
          t={t}
          value={values.materialBudget}
          range={range}
          error={errors.materialBudget === undefined ? undefined : fieldErrorText(t, 'materialBudget', errors.materialBudget, range)}
          disabled={saving}
          onChange={(value) => {
            form.stage('materialBudget', value)
          }}
        />
        <ToolsField t={t} />
      </section>

      <section className="daybook-section" aria-labelledby={`${ids}-data`}>
        <h4 className="daybook-section-title" id={`${ids}-data`}>{t('sectionData')}</h4>
        <DataField t={t} status={status} />
      </section>

      <p className="daybook-footnote">{t('otherSettings')}</p>

      <div className="daybook-footer">
        {form.notice === null ? null : <p className="daybook-footer-notice" role="status">{saveNoticeText(t, language, form.notice)}</p>}
        <button type="button" className="daybook-save" disabled={!form.canSave} onClick={form.save}>
          {saving ? t('saving') : t('save')}
        </button>
      </div>
    </>
  )
}

/** 材料预算的范围，按界面语言加千分位（2,000）。 */
function budgetRange(language: Locale): { min: string; max: string; default: string } {
  const number = new Intl.NumberFormat(language === 'zh' ? 'zh-CN' : 'en-US')
  return {
    min: number.format(MATERIAL_BUDGET.min),
    max: number.format(MATERIAL_BUDGET.max),
    default: number.format(MATERIAL_BUDGET.default),
  }
}

// ───────────────────────────── 暂存与保存 ─────────────────────────────

type SaveNotice = { kind: 'fields' } | { kind: 'error'; error: ErrorInfo }

function saveNoticeText(t: DaybookTranslate, language: Locale, notice: SaveNotice): string {
  return notice.kind === 'fields' ? t('saveFailedFields') : t('saveFailed', { reason: errorText(t, language, notice.error) })
}

interface StagedConfig {
  /** 页面上显示的值：暂存的改动盖在 Host 的当前值上。 */
  readonly values: FormValues
  /** 页面自己查出的错误和 Host 返回的字段错误。 */
  readonly errors: FieldErrors
  readonly saving: boolean
  readonly canSave: boolean
  readonly notice: SaveNotice | null
  readonly stage: <K extends ConfigField>(field: K, value: NonNullable<Draft[K]>) => void
  readonly save: () => void
}

function useStagedConfig(config: DaybookConfig, api: ConfigPageApi): StagedConfig {
  const [draft, setDraft] = useState<Draft>({})
  const [accepted, setAccepted] = useState<AcceptedSave | null>(null)
  const [hostErrors, setHostErrors] = useState<FieldErrors>({})
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<SaveNotice | null>(null)
  const mounted = useMountedRef()

  // 比较改动、显示字段用的基准：Host 的配置，刚保存成功而 Host 的新配置还没经长轮询到达时盖上刚保存的值（form.ts 的 baseConfig）。
  const base = useMemo(() => baseConfig(config, accepted), [config, accepted])

  // Host 报来的配置和保存时不同了：刚保存的值已经反映进来（或者又被别处改了），从此以 Host 为准。
  // 这层覆盖要当场丢掉，不能只是暂时不生效：配置以后改回保存前的样子时，它不能又冒出来。
  useEffect(() => {
    if (accepted !== null && !sameConfig(accepted.base, config)) setAccepted(null)
  }, [accepted, config])

  // 基准变了（Host 的配置更新了，或者刚保存成功），去掉已经和它相同的暂存项（form.ts 的 pruneSettled）。
  useEffect(() => {
    setDraft(current => pruneSettled(current, base))
  }, [base])

  const patch = changedPatch(base, draft)
  const errors: FieldErrors = { ...hostErrors, ...validateDraft(draft) }
  const canSave = !saving && Object.keys(patch).length > 0 && Object.keys(errors).length === 0

  const stage = <K extends ConfigField>(field: K, value: NonNullable<Draft[K]>): void => {
    setDraft(current => withField(current, field, value))
    // Host 报的错针对的是提交时的值，用户改了这个字段，旧错误就不再成立。
    setHostErrors(current => withoutError(current, field))
    setNotice(null)
  }

  const save = (): void => {
    if (!canSave) return
    // 提交时的 Host 配置和已经保存过、还没落定的值：成功后据此显示，直到 Host 的新配置到达。
    const configAtSave = config
    const pending: Patch = accepted !== null && sameConfig(accepted.base, config) ? accepted.values : {}
    // 输入框换成提交的规范写法，失败时保留的就是提交的值。
    setDraft(current => ({ ...current, ...draftFromPatch(patch) }))
    setSaving(true)
    setNotice(null)
    const settle = (result: ConfigUpdateResult): void => {
      if (!mounted.current) return
      setSaving(false)
      if (result.ok) {
        setHostErrors({})
        setAccepted({ base: configAtSave, values: { ...pending, ...patch } })
        return
      }
      // 保存失败：暂存的值原样保留，字段错误显示在对应字段下，底部给出提示。
      setHostErrors(result.errors)
      if (Object.keys(result.errors).length > 0) setNotice({ kind: 'fields' })
      else setNotice({ kind: 'error', error: result.error ?? { code: 'daybook/internal' } })
    }
    requestSave(api, patch).then(settle, (error: unknown) => {
      settle({ ok: false, errors: {}, error: toErrorInfo(error) })
    })
  }

  return { values: formValues(base, draft), errors, saving, canSave, notice, stage, save }
}

/** api.ts 的保存请求不会抛异常（网络错误也转成结果）；这里再兜一层，换成别的实现时同步抛错也走失败分支，「保存中…」不会卡住。 */
function requestSave(api: ConfigPageApi, patch: Patch): Promise<ConfigUpdateResult> {
  try {
    return api.saveConfig(patch)
  } catch (error) {
    return Promise.resolve({ ok: false, errors: {}, error: toErrorInfo(error) })
  }
}

function useMountedRef(): { readonly current: boolean } {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}

// ───────────────────────────── 动作 ─────────────────────────────

type CompanionActionName = 'start' | 'restart' | 'open-main'
type RuntimeActionName = 'download' | 'delete'
type ActionName = CompanionActionName | RuntimeActionName

interface Actions {
  /** 正在执行的动作；同一时间只执行一个，期间其他动作按钮不可用。 */
  readonly busy: ActionName | null
  readonly failure: { action: ActionName; error: ErrorInfo } | null
  /** 最近一次「删除运行时」的结果：小程序 5 秒内没退出时 Host 放弃删除并说明（design-spec 5.2）。 */
  readonly lastDelete: ActionResult | null
  readonly run: (action: ActionName) => void
}

function startAction(api: ConfigPageApi, action: ActionName): Promise<ActionResult> {
  switch (action) {
    case 'start': return api.companion({ action: 'start' })
    case 'restart': return api.companion({ action: 'restart' })
    case 'open-main': return api.companion({ action: 'open-main' })
    case 'download': return api.runtime({ action: 'download' })
    case 'delete': return api.runtime({ action: 'delete' })
  }
}

function useActions(api: ConfigPageApi): Actions {
  const [busy, setBusy] = useState<ActionName | null>(null)
  const [failure, setFailure] = useState<Actions['failure']>(null)
  const [lastDelete, setLastDelete] = useState<ActionResult | null>(null)
  const mounted = useMountedRef()

  const run = (action: ActionName): void => {
    if (busy !== null) return
    setBusy(action)
    setFailure(null)
    // 「已放弃删除」只说明上一次删除的结果；用户接着做了别的（退出小程序后重试、下载、重启），这句就过时了。
    setLastDelete(null)
    const settle = (result: ActionResult): void => {
      if (!mounted.current) return
      setBusy(null)
      if (action === 'delete') setLastDelete(result)
      if (!result.ok) setFailure({ action, error: result.error })
    }
    let task: Promise<ActionResult>
    try {
      task = startAction(api, action)
    } catch (error) {
      task = Promise.resolve({ ok: false, error: toErrorInfo(error) })
    }
    task.then(settle, (error: unknown) => {
      settle({ ok: false, error: toErrorInfo(error) })
    })
  }

  return { busy, failure, lastDelete, run }
}

/**
 * 删除运行时被放弃（小程序 5 秒内没退出，design-spec 5.2）：单独说明，不当作一般的失败。
 * Host 用专门的 daybook/runtime/app-running 回复这种情况。不能拿 daybook/runtime/in-use 判断：RuntimeManager.remove()
 * 删不掉某个目录时（Windows 上小程序刚退出、文件还被占着）也抛它，那时小程序已经退出、运行时删了大半，
 * 再说「小程序还在运行」就错了，还会盖掉 detail 里真正的原因。
 */
function isDeleteAbandoned(result: ActionResult | null): boolean {
  return result !== null && !result.ok && result.error.code === 'daybook/runtime/app-running'
}

function ActionFailure({ t, language, actions, of, abandoned = false }: {
  t: DaybookTranslate
  language: Locale
  actions: Actions
  of: readonly ActionName[]
  /** 删除被放弃时已经单独说明了，这里不再重复。 */
  abandoned?: boolean
}): ReactNode {
  const failure = actions.failure
  if (failure === null || !of.includes(failure.action)) return null
  if (failure.action === 'delete' && abandoned) return null
  return <p className="daybook-error" role="status">{t('actionFailed', { reason: errorText(t, language, failure.error) })}</p>
}

// ───────────────────────────── 小程序 ─────────────────────────────

const COMPANION_TEXT: Readonly<Record<CompanionView['state'], DaybookLocaleKey>> = {
  'waiting-runtime': 'companionWaitingRuntime',
  'connecting': 'companionConnecting',
  'starting': 'companionStarting',
  'connected': 'companionConnected',
  'reconnecting': 'companionReconnecting',
  'failed': 'companionFailed',
  'stopped-by-user': 'companionStopped',
  'paused': 'companionPaused',
}

/**
 * 还作数的 app.state：只在已连接时用。CompanionView.appState 是小程序「最近一次」推来的，小程序退出或断线后 Host 可能还留着它；
 * 那时再按它显示「⌃⌥N 已生效」、连接着哪些 profile、发送目标是谁，说的就是一个已经不在的进程。
 */
function liveAppState(companion: CompanionView): AppState | null {
  return companion.state === 'connected' ? companion.appState : null
}

/** 运行时出了不会自己好起来的问题（下载失败、平台不支持）时，「正在准备 / 正在启动」不显示成进行中。 */
function runtimeBlocked(runtime: RuntimeStatus): boolean {
  return runtime.state === 'failed' || runtime.state === 'unsupported'
}

function companionTone(status: PanelStatus): StatusTone {
  const { companion, runtime } = status
  switch (companion.state) {
    case 'connected':
      return companion.outdated !== null || companion.appState?.updateAvailable === true ? 'warning' : 'ok'
    case 'waiting-runtime':
      if (runtime.state === 'missing' && runtime.paused === true) return 'idle'
      return runtimeBlocked(runtime) ? 'warning' : 'ongoing'
    case 'connecting':
    case 'starting':
      return runtimeBlocked(runtime) ? 'warning' : 'ongoing'
    case 'reconnecting':
      return 'warning'
    case 'failed':
      return 'error'
    case 'stopped-by-user':
    case 'paused':
      return 'idle'
  }
}

/** 状态行：「已连接小程序 · 版本 0.1.0」（需求 5.10）。 */
function companionLine(t: DaybookTranslate, companion: CompanionView): string {
  const parts = [t(COMPANION_TEXT[companion.state])]
  if (companion.state === 'connected' && companion.appVersion !== undefined && companion.appVersion !== '') {
    parts.push(t('appVersionPart', { version: companion.appVersion }))
  }
  return parts.join(SEPARATOR)
}

function hostsText(t: DaybookTranslate, hosts: AppState['hosts']): string {
  const items = hosts.map(host => t(host.active ? 'hostItemActive' : 'hostItem', { profile: host.profile, version: host.hostVersion }))
  return t('hostsLine', { list: items.join(t('listSeparator')) })
}

function CompanionField({ t, language, status, actions }: {
  t: DaybookTranslate
  language: Locale
  status: PanelStatus
  actions: Actions
}): ReactNode {
  const { companion, runtime } = status
  const state = companion.state
  const busy = actions.busy !== null
  const appState = liveAppState(companion)
  // 运行时已删除或平台不支持时启动不起来：前者由「运行时」那一节的「下载」恢复（design-spec 5.2「删除」）。
  const canStart = (state === 'stopped-by-user' || state === 'failed') && runtime.state === 'ready'
  const connected = state === 'connected'
  // 协议不兼容时 Host 无法请小程序重启，用户可以从小程序自己的菜单重启；握手兼容时配置页可以直接发重启请求。
  const incompatible = companion.error?.code === 'daybook/companion/protocol-mismatch'
  let updateHint: string | null = null
  if (companion.outdated === 'host-older') updateHint = t('outdatedHostOlder')
  else if (incompatible && companion.outdated === 'host-newer') updateHint = t('outdatedHostNewerFromMenu')
  else if (connected && (companion.outdated === 'host-newer' || appState?.updateAvailable === true)) updateHint = t('outdatedHostNewer')
  return (
    <div className="daybook-field" data-daybook-field="companion">
      <div className="daybook-field-head">
        <span className="daybook-label">{t('connectionLabel')}</span>
        <span className="daybook-actions">
          <Button
            disabled={busy || !canStart}
            onClick={() => {
              actions.run('start')
            }}
          >
            {t('startCompanion')}
          </Button>
          <Button
            disabled={busy || !connected}
            onClick={() => {
              actions.run('open-main')
            }}
          >
            {t('openMain')}
          </Button>
          <Button
            disabled={busy || !connected}
            onClick={() => {
              actions.run('restart')
            }}
          >
            {t('restartCompanion')}
          </Button>
        </span>
      </div>
      <p className="daybook-status-line" data-daybook-status="">
        <StatusIcon tone={companionTone(status)} />
        <span>{companionLine(t, companion)}</span>
      </p>
      {companion.error === undefined
        ? null
        : (
          <p className={state === 'failed' ? 'daybook-error' : 'daybook-hint'} role={state === 'failed' ? 'alert' : undefined}>
            {t('companionReason', { reason: errorText(t, language, companion.error) })}
          </p>
        )}
      {/* 60 秒内第 3 次意外退出后 Host 不再自动重启（design-spec 5.5），原因和「启动小程序」只能在这里看到。 */}
      {companion.restartsExhausted === true ? <p className="daybook-error">{t('restartsExhausted')}</p> : null}
      {updateHint === null ? null : <p className="daybook-warning" data-daybook-outdated="">{updateHint}</p>}
      {appState?.busy === true ? <p className="daybook-hint">{t('appBusy')}</p> : null}
      {appState === null || appState.hosts.length === 0 ? null : <p className="daybook-hint">{hostsText(t, appState.hosts)}</p>}
      {companion.pid === undefined ? null : <p className="daybook-hint">{t('pidHint', { pid: companion.pid })}</p>}
      <ActionFailure t={t} language={language} actions={actions} of={['start', 'open-main', 'restart']} />
    </div>
  )
}

// ───────────────────────────── 全局快捷键 ─────────────────────────────

type ShortcutState = AppState['shortcuts'][number]

const SHORTCUT_ORDER: readonly ShortcutState['command'][] = ['capture', 'main', 'compose']
const SHORTCUT_LABELS = { capture: 'shortcutCapture', main: 'shortcutMain', compose: 'shortcutCompose' } as const

/**
 * 一个全局快捷键的注册状态（design-spec 9.2，来自小程序推来的 app.state）：「⌃⌥N 已生效」；登记了但可能和系统快捷键冲突时
 * 写提醒；没生效时写原因。快捷键按运行 dsh 的电脑的平台显示（⌘ 还是 Ctrl），小程序和 Host 在同一台电脑上。
 */
export function describeShortcut(
  t: DaybookTranslate,
  language: Locale,
  platform: string,
  shortcut: ShortcutState,
): { tone: StatusTone; text: string } {
  if (shortcut.accelerator.trim() === '') return { tone: 'idle', text: t('shortcutOff') }
  const shown = formatAccelerator(shortcut.accelerator, platform)
  if (!shortcut.registered) {
    const reason = errorText(t, language, shortcut.error ?? { code: 'daybook/internal' })
    return { tone: 'error', text: t('shortcutFailed', { shortcut: shown, reason }) }
  }
  const caution = shortcut.warning ?? shortcut.error
  if (caution !== undefined) return { tone: 'warning', text: t('shortcutWarning', { shortcut: shown, reason: errorText(t, language, caution) }) }
  return { tone: 'ok', text: t('shortcutActive', { shortcut: shown }) }
}

function ShortcutsField({ t, language, platform, connected, appState }: {
  t: DaybookTranslate
  language: Locale
  platform: string
  connected: boolean
  appState: AppState | null
}): ReactNode {
  const shortcuts = appState === null
    ? []
    : SHORTCUT_ORDER.flatMap(command => appState.shortcuts.filter(shortcut => shortcut.command === command))
  return (
    <div className="daybook-field" data-daybook-field="shortcuts">
      <div className="daybook-field-head">
        <span className="daybook-label">{t('shortcutsLabel')}</span>
      </div>
      {shortcuts.length === 0
        // 刚连上时小程序还没推来 app.state：说「正在读取」，不说「连接后才有」。
        ? <p className="daybook-hint">{t(connected ? 'shortcutsPending' : 'shortcutsUnknown')}</p>
        : (
          <ul className="daybook-list">
            {shortcuts.map((shortcut) => {
              const described = describeShortcut(t, language, platform, shortcut)
              return (
                <li key={shortcut.command} className="daybook-status-line" data-daybook-shortcut={shortcut.command}>
                  <StatusIcon tone={described.tone} />
                  <span className="daybook-status-name">{t(SHORTCUT_LABELS[shortcut.command])}</span>
                  <span>{described.text}</span>
                </li>
              )
            })}
          </ul>
        )}
      <p className="daybook-hint">{t('shortcutsHint')}</p>
    </div>
  )
}

// ───────────────────────────── 运行时 ─────────────────────────────

function runtimeText(t: DaybookTranslate, language: Locale, runtime: RuntimeStatus): string {
  switch (runtime.state) {
    case 'unsupported': return t('runtimeUnsupported')
    case 'missing': return runtime.paused === true ? t('runtimePaused') : t('runtimeMissing', { version: runtime.version })
    case 'downloading': return t('runtimeDownloading', { version: runtime.version })
    case 'extracting': return t('runtimeExtracting', { version: runtime.version })
    case 'ready': return t('runtimeReady', { version: runtime.version })
    case 'failed': return t('runtimeFailed', { reason: errorText(t, language, runtime.error ?? { code: 'daybook/internal' }) })
  }
}

function runtimeTone(runtime: RuntimeStatus): StatusTone {
  switch (runtime.state) {
    case 'ready': return 'ok'
    case 'downloading':
    case 'extracting': return 'ongoing'
    case 'failed': return 'error'
    case 'missing': return runtime.paused === true ? 'idle' : 'warning'
    case 'unsupported': return 'idle'
  }
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function sourceText(t: DaybookTranslate, source: 'mirror' | 'official'): string {
  return t('runtimeSourcePart', { source: t(source === 'mirror' ? 'sourceMirror' : 'sourceOfficial') })
}

/**
 * 下载进度：「45.2 MB / 112.3 MB（40%）· 下载源：国内镜像」；总大小不知道时只写已下载的量。
 * 状态是下载中却没有已下载的字节数，表示本进程在等另一个 dsh 进程（别的 profile）下完：下载锁在它手里，
 * 这边没有进度可报（panel.ts 的 RuntimeStatus 注释）。
 */
function progressText(t: DaybookTranslate, runtime: RuntimeStatus): string {
  const received = runtime.received
  if (received === undefined) return t('runtimeWaitingOther')
  const total = runtime.total
  const bytes = total !== undefined && total > 0
    ? t('runtimeBytes', { received: formatMegabytes(received), total: formatMegabytes(total), percent: clampPercent(received, total) })
    : t('runtimeBytesUnknown', { received: formatMegabytes(received) })
  return runtime.source === undefined ? bytes : `${bytes}${SEPARATOR}${sourceText(t, runtime.source)}`
}

function RuntimeField({ t, language, runtime, actions }: {
  t: DaybookTranslate
  language: Locale
  runtime: RuntimeStatus
  actions: Actions
}): ReactNode {
  const id = useId()
  const [confirming, setConfirming] = useState(false)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const busy = actions.busy !== null
  const canDelete = runtime.state === 'ready' || runtime.state === 'failed'
  const inUse = runtime.inUse ?? []
  const abandoned = isDeleteAbandoned(actions.lastDelete)

  // 运行时进入不能删除的状态（开始下载、已删除）时收起确认，免得之后回到可删除状态时确认框又自己冒出来。
  useEffect(() => {
    if (!canDelete) setConfirming(false)
  }, [canDelete])

  const cancel = (): void => {
    setConfirming(false)
    deleteButton.current?.focus()
  }

  return (
    <div className="daybook-field" data-daybook-field="runtime">
      <div className="daybook-field-head">
        <span className="daybook-label">{t('runtimeLabel')}</span>
        <span className="daybook-actions">
          {runtime.state === 'missing' || runtime.state === 'failed'
            ? (
              <Button
                disabled={busy}
                onClick={() => {
                  actions.run('download')
                }}
              >
                {runtime.state === 'failed' ? t('retry') : t('download')}
              </Button>
            )
            : null}
          {canDelete
            ? (
              <Button
                ref={deleteButton}
                tone="danger"
                disabled={busy}
                aria-expanded={confirming}
                onClick={() => {
                  setConfirming(true)
                }}
              >
                {t('deleteRuntime')}
              </Button>
            )
            : null}
        </span>
      </div>
      {/* tabIndex -1：确认删除后焦点放在这里（见下面「删除」按钮的说明），不进入 Tab 顺序。 */}
      <p className="daybook-status-line" data-daybook-runtime="" ref={statusLine} tabIndex={-1}>
        <StatusIcon tone={runtimeTone(runtime)} />
        <span>{runtimeText(t, language, runtime)}</span>
      </p>
      {runtime.state === 'downloading'
        ? (
          <>
            {/* 没有已下载的字节数（在等另一个进程）时画不确定进度的条。 */}
            <ProgressBar
              value={runtime.received ?? 0}
              total={runtime.received === undefined ? undefined : runtime.total}
              label={t('runtimeProgressLabel')}
            />
            <p className="daybook-hint" data-daybook-progress="">{progressText(t, runtime)}</p>
          </>
        )
        : null}
      {runtime.state !== 'downloading' && runtime.source !== undefined
        ? <p className="daybook-hint">{sourceText(t, runtime.source)}</p>
        : null}
      {/* 失败时原因已经写在上面那行；暂停时那行说的是「已删除」，旧的错误不再相关。 */}
      {runtime.error !== undefined && runtime.state !== 'failed' && runtime.paused !== true
        ? <p className="daybook-hint">{errorText(t, language, runtime.error)}</p>
        : null}
      {confirming && canDelete
        ? (
          <div
            className="daybook-panel"
            role="group"
            aria-labelledby={`${id}-confirm`}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              // Esc 只关掉这个确认，不让它冒泡到 dsh 去关页面或对话框。
              event.stopPropagation()
              cancel()
            }}
          >
            <p id={`${id}-confirm`}>{t('deleteRuntimeConfirm')}</p>
            <span className="daybook-control-row">
              <Button
                tone="danger"
                disabled={busy}
                onClick={() => {
                  setConfirming(false)
                  actions.run('delete')
                  // 确认面板连同这个按钮一起收起，「删除运行时」在删除期间又不可用（不可用的按钮拿不到焦点）：
                  // 不处理的话键盘用户的焦点掉回页面开头。交给运行时的状态行，它一直在，删除的结果也写在它和它下面。
                  statusLine.current?.focus()
                }}
              >
                {t('deleteRuntimeConfirmButton')}
              </Button>
              {/* 焦点先给「取消」：删除虽然可以重新下载，也要约 100 MB，连按两下回车不该就删掉。 */}
              <Button autoFocus onClick={cancel}>{t('cancel')}</Button>
            </span>
          </div>
        )
        : null}
      {abandoned
        ? <p className="daybook-warning" role="status" data-daybook-delete-abandoned="">{t('deleteAbandoned')}</p>
        : null}
      {inUse.length > 0 ? <p className="daybook-hint">{t('runtimeInUse', { list: inUse.join(t('listSeparator')) })}</p> : null}
      {/* 卸载插件后运行时目录不会自动删除，按这里写的位置手动删。 */}
      {runtime.dir === '' ? null : <p className="daybook-hint">{t('runtimeDir', { dir: runtime.dir })}</p>}
      <ActionFailure t={t} language={language} actions={actions} of={['download', 'delete']} abandoned={abandoned} />
    </div>
  )
}

const RUNTIME_SOURCE_OPTIONS: ReadonlyArray<{
  value: RuntimeSourceSetting
  key: 'runtimeSourceAuto' | 'runtimeSourceMirror' | 'runtimeSourceOfficial'
}> = [
  { value: 'auto', key: 'runtimeSourceAuto' },
  { value: 'mirror', key: 'runtimeSourceMirror' },
  { value: 'official', key: 'runtimeSourceOfficial' },
]

function FieldMessage({ id, error, hint }: { id: string; error: string | undefined; hint: string }): ReactNode {
  if (error !== undefined) return <p className="daybook-error" id={id}>{error}</p>
  return <p className="daybook-hint" id={id}>{hint}</p>
}

function RuntimeSourceField({ t, value, error, disabled, onChange }: {
  t: DaybookTranslate
  value: RuntimeSourceSetting
  error: string | undefined
  disabled: boolean
  onChange: (value: RuntimeSourceSetting) => void
}): ReactNode {
  const id = useId()
  return (
    <div className="daybook-field" data-daybook-field="runtimeSource">
      <div className="daybook-field-head">
        <label className="daybook-label" htmlFor={id}>{t('runtimeSourceLabel')}</label>
      </div>
      <div className="daybook-select-wrap">
        <select
          id={id}
          className="daybook-input daybook-select"
          value={value}
          disabled={disabled}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={`${id}-message`}
          onChange={(event) => {
            const next = RUNTIME_SOURCE_OPTIONS.find(option => option.value === event.target.value)
            if (next !== undefined) onChange(next.value)
          }}
        >
          {RUNTIME_SOURCE_OPTIONS.map(option => <option key={option.value} value={option.value}>{t(option.key)}</option>)}
        </select>
      </div>
      <FieldMessage id={`${id}-message`} error={error} hint={t('runtimeSourceHint')} />
    </div>
  )
}

// ───────────────────────────── AI ─────────────────────────────

/**
 * 小程序的发送目标（design-spec 6「发送目标」）：用户选定的 profile（Prefs.preferredProfile），不随握手切换。
 * app.state 的 hosts 里标了 active 的那一个就是它（同 AppStatus.activeHostId）；连着、列表不空却没有一个 active，
 * 说明选定的 profile 现在不在线（小程序不自动换用别的 Host）。没连着、还没收到 app.state、或者不知道本 profile 的名字时
 * 无从判断，按 unknown 处理。
 */
type SendTarget = { kind: 'this' } | { kind: 'other'; profile: string } | { kind: 'offline' } | { kind: 'unknown' }

function sendTarget(status: PanelStatus): SendTarget {
  const appState = liveAppState(status.companion)
  if (appState === null || appState.hosts.length === 0 || status.profile === '') return { kind: 'unknown' }
  const active = appState.hosts.find(host => host.active)
  if (active === undefined) return { kind: 'offline' }
  return active.profile === status.profile ? { kind: 'this' } : { kind: 'other', profile: active.profile }
}

/**
 * 「将发送到：{profile} · {模型名}」（design-spec 6、10.11，审查 SEC-09）；dsh 里没有可用的模型时说明原因，不显示成错误。
 * 模型是这个 profile 的 Host 报的。发送目标确定是别的 profile（或者选定的 profile 不在线）时，这一行改说「这个 profile 的模型」，
 * 另起一行写明发到哪里：这一行就是告诉用户材料发到哪里的，不能先说一个错的目标再在下面更正。
 * 不知道发送目标时（小程序没连着、还没收到 app.state）照旧写「将发送到」本 profile，不去猜别的 profile。
 */
function ModelField({ t, status }: { t: DaybookTranslate; status: PanelStatus }): ReactNode {
  const { model } = status
  const target = sendTarget(status)
  const elsewhere = target.kind === 'other' || target.kind === 'offline'
  const params = { profile: status.profile === '' ? '—' : status.profile, model: model.name ?? t('modelDefaultName') }
  const line = model.available ? t(elsewhere ? 'modelThisProfile' : 'modelLine', params) : t('modelUnavailable')
  return (
    <div className="daybook-field" data-daybook-field="model">
      <div className="daybook-field-head">
        <span className="daybook-label">{t('modelLabel')}</span>
      </div>
      <p className="daybook-status-line" data-daybook-model="">
        <StatusIcon tone={model.available ? 'ok' : 'warning'} />
        <span>{line}</span>
      </p>
      {target.kind === 'other'
        ? <p className="daybook-hint" data-daybook-send-target="">{t('modelOtherTarget', { profile: target.profile })}</p>
        : null}
      {target.kind === 'offline'
        ? <p className="daybook-warning" data-daybook-send-target="">{t('modelTargetOffline')}</p>
        : null}
    </div>
  )
}

function BudgetField({ t, value, range, error, disabled, onChange }: {
  t: DaybookTranslate
  value: string
  range: { min: string; max: string; default: string }
  error: string | undefined
  disabled: boolean
  onChange: (value: string) => void
}): ReactNode {
  const id = useId()
  return (
    <div className="daybook-field" data-daybook-field="materialBudget">
      <div className="daybook-field-head">
        <label className="daybook-label" htmlFor={id}>{t('budgetLabel')}</label>
      </div>
      <input
        id={id}
        className="daybook-input"
        type="text"
        inputMode="numeric"
        value={value}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={`${id}-message`}
        onChange={(event) => {
          onChange(event.target.value)
        }}
      />
      <FieldMessage id={`${id}-message`} error={error} hint={t('budgetHint', range)} />
    </div>
  )
}

/** 工具与技能的说明（需求 S-01「工具与技能的说明（名称、范围规则）」，design-spec 10.3、10.4）。 */
function ToolsField({ t }: { t: DaybookTranslate }): ReactNode {
  return (
    <div className="daybook-field" data-daybook-field="tools">
      <div className="daybook-field-head">
        <span className="daybook-label">{t('toolsLabel')}</span>
      </div>
      <p className="daybook-hint" data-daybook-tools="">{t('toolsLine', { tools: TOOL_NAMES.join(t('listSeparator')) })}</p>
      <p className="daybook-hint">{t('skillLine', { skill: COACH_SKILL_NAME })}</p>
      <p className="daybook-hint">{t('scopeRule')}</p>
      <p className="daybook-hint">{t('approvalRule')}</p>
      <p className="daybook-hint">{t('proposalRule')}</p>
    </div>
  )
}

// ───────────────────────────── 数据 ─────────────────────────────

function DataField({ t, status }: { t: DaybookTranslate; status: PanelStatus }): ReactNode {
  return (
    <div className="daybook-field" data-daybook-field="data">
      {status.dataDir === '' ? null : <p className="daybook-hint">{t('dataDir', { dir: status.dataDir })}</p>}
      <p className="daybook-hint">{status.launcherPath === null ? t('launcherPending') : t('launcherPath', { path: status.launcherPath })}</p>
      {/* Windows 上没能用 icacls 收紧数据目录的权限（design-spec 5.1）。 */}
      {status.permissionWarning
        ? (
          <p className="daybook-status-line" role="alert" data-daybook-permission="">
            <StatusIcon tone="warning" />
            <span>{t('permissionWarning')}</span>
          </p>
        )
        : null}
    </div>
  )
}
