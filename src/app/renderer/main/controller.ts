// 主窗口的总控（design-spec 9.4）：持有界面状态，订阅主进程事件（数据变化、状态、导航、会话核对、自启询问、新建议），
// 提供各页面共用的操作（导航、提示、确认、计时、记一条、新建任务、时间块对话框、小程序内快捷键、AI 入口）。
// 页面自己的数据经 hooks.ts 的 useQuery 读取，数据变化时按版本号重新读取。

import type { AppParams, AppResult } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { createStore, type Store } from '../store.ts'
import { modelName, noHostText } from '../ai.ts'
import { ApiError, errorInfoOf, isErrorCode, run, type Api } from '../api.ts'
import { isComposingKey, resolveAppearance, syncAppearance, systemLocale, systemPrefersDark, type Theme } from '../appearance.ts'
import { dateTimeLabel } from '../format.ts'
import { describeError, type Vars } from '../i18n.ts'
import { isEditableTarget, matchMainCommand } from '../shortcuts.ts'
import { startedBy, type CoachScope, type CoachStart } from './ai/conversation-state.ts'
import type { BlockFormInitial } from './block-form-model.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { tUi, type UiKey } from '../../../shared/i18n/ui.ts'
import { addDays, addMonths, localDateOf, systemTimeZone } from '../../../shared/time.ts'
import type {
  AppStatus, ConversationSummary, CurrentSession, DataKind, EntryTarget, HostView, Id, LocalDate, Prefs, ProposalOrigin, ReconcileInfo,
  UiContext, UiPage,
} from '../../../shared/types.ts'

export const VERSION_KINDS = ['projects', 'tasks', 'blocks', 'sessions', 'entries', 'conversations', 'reviews', 'plans', 'proposals'] as const
export type VersionKind = typeof VERSION_KINDS[number]

export interface ToastAction {
  label: string
  run: () => void
}

/**
 * 提示气泡停留的时间。带动作的（「切到 dsh」「查看」）多留两秒，免得还没读完、没点到就消失；
 * 都是几秒后自己消失的非打断提示（design-spec 10.9），错误另外多留一些。
 */
export const TOAST_MS = { info: 4000, action: 6000, error: 8000 } as const

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'error'
  action?: ToastAction
}

export interface ConfirmButton {
  id: string
  label: string
  tone?: 'primary' | 'danger'
}

export interface ConfirmSpec {
  title: string
  message?: string
  buttons: ConfirmButton[]
  /** 打开时焦点所在的按钮。 */
  defaultButton: string
  /** Esc、点背景等于这个按钮。 */
  cancelButton: string
}

export interface ConfirmState extends ConfirmSpec {
  id: number
}

/** 「记一条」对话框（R-03、⌘⇧N、结束会话后的提示）。 */
export interface ComposerRequest {
  target: EntryTarget
  label: string
  /** 结束会话后的提示用自己的标题。 */
  title?: string
  /** 能否在对话框里改归属。 */
  allowChange: boolean
}

export interface TaskFormRequest {
  projectId: Id | null
  /** 从周视图的待办列表新建：建好后直接选中它，点时段就能安排。 */
  selectAfterCreate: boolean
}

export type BlockDialog =
  | { mode: 'detail'; id: Id }
  | { mode: 'form'; initial: BlockFormInitial; blockId: Id | null; taskTitle: string | null }

/** 设置页能改的偏好：发送目标只经 app.selectHost 改（契约 64a756d），不在这里。 */
export type PrefsPatch = AppParams<'prefs.update'>['patch']

/** 「和教练聊」的范围与材料预览面板（design-spec 9.4「主窗口内的侧滑面板」、10.3）：只从任务页、项目页打开（10.1）。 */
export interface CoachRequest {
  scope: CoachScope
  /** 范围的显示名（任务名或项目名），预览读到之前先用它当标题。 */
  label: string
  /** 预填的开场问题（对话记录页的「重试」）。 */
  question?: string
  /** 预填的排除项（「重试」时带上原来那次排除的条目，发出去的材料和上次一样）。 */
  exclusions?: Id[]
  /**
   * 对话记录页「重试」时那条没开成的记录：新的对话开成后删掉它；重试又没开成、留下了新记录时由新记录取代它（面板里删掉旧的）。
   * 契约里没有按原记录重试的方法（复用 dsh 里那个空白会话、requestId 不变，design-spec 10.3 第 7 步，已提契约请求），
   * 这里按同一范围重新开一段：dsh 里会多留一个空白会话，和「放弃」时一样（已知限制）。
   */
  replaces?: Id
}

/**
 * 开对话失败（design-spec 10.3 第 7 步）：主进程的错误，加上这次请求留下的对话记录。契约里开对话的错误不说记录留没留下
 * （已提契约请求），总控失败后到任务、项目的对话列表里按范围和开始时间找一次（conversation-state.ts 的 startedBy）。
 */
export class ConversationStartError extends ApiError {
  /** 留下的记录：已经绑定 dsh 会话，starting 是第一条消息没发出去，unknown 是结果不明；null 是没有留下，undefined 是没查到。 */
  readonly kept: ConversationSummary | null | undefined

  constructor(info: ErrorInfo, kept: ConversationSummary | null | undefined) {
    super(info)
    this.name = 'ConversationStartError'
    this.kept = kept
  }
}

export interface MainState {
  locale: Locale
  theme: Theme
  tz: string
  /**
   * 按 tz 算的今天，由总控每分钟核对一次（跨过午夜、换时区时更新）。各处显示「今天 / 昨天」都读这一个值，
   * 不在每一行里各开一个计时器（N-01：记录很多时空闲也不占 CPU）。
   */
  today: LocalDate
  platform: string
  status: AppStatus | null
  prefs: Prefs | null
  current: CurrentSession | null
  page: UiPage
  versions: Record<VersionKind, number>
  toasts: Toast[]
  confirm: ConfirmState | null
  reconcile: ReconcileInfo | null
  autostartAsk: boolean
  composer: ComposerRequest | null
  taskForm: TaskFormRequest | null
  blockDialog: BlockDialog | null
  /** 周视图待办列表里选中的任务（点时段时用它预填表单）。 */
  selectedTodo: Id | null
  /**
   * 右侧栏收起（9.4、需求 5.2「其他页面可收起」：周视图的待办、任务详情的记录时间线常驻，项目页的时间线可以收起）。
   * 存在总控里，换页再回来保持；默认展开。
   */
  sideCollapsed: boolean
  /** ⌘F：每按一次加一，顶栏搜索框据此聚焦。 */
  searchFocus: number
  /** 当前页面的对象的显示名（⌘⇧N 的「保存到」）。 */
  contextLabel: { key: string; label: string } | null
  inboxCount: number | null
  /** 打开着的「和教练聊」面板。 */
  coach: CoachRequest | null
  /**
   * 这个窗口发出、还没有返回的 conversations.start（各自的范围和发出时刻）。时间线和对话记录页据此区分「正在开」和「没开成」：
   * 两者在记录上都是 starting，只有发起方知道请求还在不在路上；只认这次请求建的记录（conversation-state.ts），
   * 另开一段对话时，之前没开成的那条不会被当成正在开。
   */
  coachStarts: readonly CoachStart[]
}

export interface MainOptions {
  locale?: Locale
  /** 测试用：固定时区，不随系统变化。 */
  tz?: string
  now?: () => number
  systemDark?: () => boolean
  systemLocale?: () => Locale
  /** 主窗口此刻是否可见（新建议的提示只在可见时出，design-spec 10.9）。测试里替换。 */
  visible?: () => boolean
}

/** 主窗口隐藏（关闭只隐藏，9.1）或最小化时页面的 visibilityState 是 hidden；jsdom 默认是 visible。 */
function documentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

function initialVersions(): Record<VersionKind, number> {
  return { projects: 0, tasks: 0, blocks: 0, sessions: 0, entries: 0, conversations: 0, reviews: 0, plans: 0, proposals: 0 }
}

export function contextOf(page: UiPage): UiContext {
  if (page.name === 'task') return { kind: 'task', id: page.id }
  if (page.name === 'project') return { kind: 'project', id: page.id }
  return null
}

function contextKey(context: UiContext): string | null {
  return context === null ? null : `${context.kind}:${context.id}`
}

export class MainController {
  readonly store: Store<MainState>
  readonly api: Api
  readonly now: () => number
  private readonly disposers: Array<() => void> = []
  private readonly toastTimers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly systemDark: () => boolean
  private readonly systemLocale: () => Locale
  private readonly visible: () => boolean
  private readonly fixedTz: boolean
  private toastSeq = 0
  private coachSeq = 0
  private confirmSeq = 0
  private confirmResolve: ((button: string) => void) | null = null
  private started = false
  private disposed = false

  constructor(api: Api, options: MainOptions = {}) {
    this.api = api
    this.now = options.now ?? Date.now
    this.systemDark = options.systemDark ?? systemPrefersDark
    this.systemLocale = options.systemLocale ?? systemLocale
    this.visible = options.visible ?? documentVisible
    this.fixedTz = options.tz !== undefined
    const appearance = resolveAppearance(null, null, { dark: this.systemDark(), locale: options.locale ?? this.systemLocale() })
    const tz = options.tz ?? systemTimeZone()
    this.store = createStore<MainState>({
      locale: options.locale ?? appearance.locale,
      theme: appearance.theme,
      tz,
      today: localDateOf(this.now(), tz),
      platform: api.platform,
      status: null,
      prefs: null,
      current: null,
      page: { name: 'week' },
      versions: initialVersions(),
      toasts: [],
      confirm: null,
      reconcile: null,
      autostartAsk: false,
      composer: null,
      taskForm: null,
      blockDialog: null,
      selectedTodo: null,
      sideCollapsed: false,
      searchFocus: 0,
      contextLabel: null,
      inboxCount: null,
      coach: null,
      coachStarts: [],
    })
  }

  get state(): MainState {
    return this.store.getState()
  }

  t(key: UiKey, vars?: Vars): string {
    return tUi(this.state.locale, key, vars)
  }

  /** 读取状态、偏好、当前会话、收件箱数量，订阅主进程事件。各项各自容错：一项失败不影响其余。 */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.subscribe()
    this.applyAppearanceToDocument()
    await Promise.all([this.refreshStatus(), this.loadPrefs(), this.refreshCurrent(), this.refreshInbox(), this.checkReconcile()])
    this.reportContext(this.state.page)
  }

  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.toastTimers.values()) clearTimeout(timer)
    this.toastTimers.clear()
    if (this.confirmResolve !== null) {
      const resolve = this.confirmResolve
      this.confirmResolve = null
      resolve(this.state.confirm?.cancelButton ?? 'cancel')
    }
  }

  private subscribe(): void {
    this.disposers.push(
      this.api.on('data.changed', ({ kinds }) => {
        this.bump(kinds)
      }),
      this.api.on('app.status', (status) => {
        this.setStatus(status)
      }),
      this.api.on('ui.navigate', ({ page }) => {
        this.navigate(page)
      }),
      this.api.on('reconcile.needed', (info) => {
        this.store.update(s => ({ ...s, reconcile: info }))
      }),
      this.api.on('autostart.ask', () => {
        this.store.update(s => ({ ...s, autostartAsk: true }))
      }),
      this.api.on('proposals.arrived', ({ count, origin }) => {
        this.bump(['proposals'])
        this.notifyProposals(count, origin)
      }),
      this.store.subscribe(() => {
        this.applyAppearanceToDocument()
      }),
    )
    // 每分钟核对一次今天（跨过午夜）和系统时区（换时区后按新时区显示，design-spec 7.4）；窗口获得焦点时也核对。
    // 整个主窗口只有这一个计时器，各行的「今天」都读 state.today。
    const check = (): void => {
      this.setTimeZone(this.fixedTz ? this.state.tz : systemTimeZone())
    }
    const timer = setInterval(check, 60_000)
    window.addEventListener('focus', check)
    this.disposers.push(() => {
      clearInterval(timer)
      window.removeEventListener('focus', check)
    })
  }

  /** 换时区（或只是重新核对今天）：时区和今天一起更新，都没变时不通知。 */
  setTimeZone(tz: string): void {
    const today = localDateOf(this.now(), tz)
    this.store.update(s => (s.tz === tz && s.today === today ? s : { ...s, tz, today }))
  }

  private applyAppearanceToDocument(): void {
    if (typeof document === 'undefined' || this.disposed) return
    const { locale, theme, platform } = this.state
    syncAppearance(document, { locale, theme, platform })
  }

  private recompute(state: MainState): MainState {
    const { locale, theme } = resolveAppearance(state.prefs, state.status, { dark: this.systemDark(), locale: this.systemLocale() })
    return locale === state.locale && theme === state.theme ? state : { ...state, locale, theme }
  }

  setStatus(status: AppStatus): void {
    this.store.update(s => this.recompute({ ...s, status }))
  }

  setPrefs(prefs: Prefs): void {
    this.store.update(s => this.recompute({ ...s, prefs }))
  }

  /** 重读状态（启动时；全量清除之后待确认数量等都变了）。 */
  async refreshStatus(): Promise<void> {
    try {
      this.setStatus(await this.api.call('app.status', {}))
    } catch {
      // 状态读不到时界面按「未连接」显示，本地功能照常（N-05）。
    }
  }

  /**
   * 重读偏好（全量清除时勾了「恢复为默认值」）：主进程不推偏好变化的事件，不重读的话界面会一直按旧的语言、明暗、
   * 周起始显示，设置页也显示旧值。只换偏好本身，不像启动时那样跳到上次的页面、弹自启询问。
   */
  async refreshPrefs(): Promise<void> {
    try {
      this.setPrefs(await this.api.call('prefs.get', {}))
    } catch (error: unknown) {
      this.toastError(error)
    }
  }

  private async loadPrefs(): Promise<void> {
    try {
      const prefs = await this.api.call('prefs.get', {})
      this.setPrefs(prefs)
      if (prefs.lastPage !== null && this.state.page.name === 'week' && this.state.page.date === undefined) {
        this.store.update(s => ({ ...s, page: prefs.lastPage ?? s.page }))
      }
      // 自启询问的事件可能在界面订阅之前就发出了：偏好里还没问过时同样显示询问卡片（D31）。
      if (!prefs.autostartAsked) this.store.update(s => ({ ...s, autostartAsk: true }))
    } catch (error: unknown) {
      this.toastError(error)
    }
  }

  async refreshCurrent(): Promise<void> {
    try {
      const current = await this.api.call('sessions.current', {})
      this.store.update(s => ({ ...s, current }))
    } catch {
      // 读不到当前会话时顶栏保持原样；数据库打不开的原因由状态里的 dataError 说明。
    }
  }

  async refreshInbox(): Promise<void> {
    try {
      const inbox = await this.api.call('entries.inbox', {})
      this.store.update(s => ({ ...s, inboxCount: inbox.length }))
    } catch {
      this.store.update(s => ({ ...s, inboxCount: null }))
    }
  }

  /** 启动时就有待核对的会话：核对事件可能早于界面订阅发出，主动查一次。 */
  private async checkReconcile(): Promise<void> {
    try {
      const info = await this.api.call('sessions.pendingReconcile', {})
      if (info !== null) this.store.update(s => (s.reconcile === null ? { ...s, reconcile: info } : s))
    } catch {
      // 查不到就等主进程的 reconcile.needed 事件。
    }
  }

  /** 数据变化：对应种类的版本号加一，正在显示的页面据此重新读取。 */
  bump(kinds: readonly DataKind[]): void {
    const all = kinds.includes('all')
    this.store.update((s) => {
      const versions = { ...s.versions }
      for (const kind of VERSION_KINDS) if (all || kinds.includes(kind)) versions[kind] += 1
      return { ...s, versions }
    })
    if (all || kinds.includes('sessions') || kinds.includes('tasks')) run(this.refreshCurrent())
    if (all || kinds.includes('entries') || kinds.includes('tasks') || kinds.includes('projects')) run(this.refreshInbox())
    // 导航上的待确认数量来自 app.status（主进程计数，界面不自己数）：建议有变化时重读一次，不依赖主进程另推状态。
    if (all || kinds.includes('proposals')) run(this.refreshStatus())
  }

  // ───────────────────────────── 导航 ─────────────────────────────

  navigate(page: UiPage): void {
    this.store.update(s => ({ ...s, page }))
    this.reportContext(page)
  }

  /** 页面切换时上报当前上下文（R-02 第三级归属）。上报失败不影响界面。 */
  private reportContext(page: UiPage): void {
    run(this.api.call('ui.context', { context: contextOf(page), page }), () => {})
  }

  today(): LocalDate {
    return localDateOf(this.now(), this.state.tz)
  }

  /** 当前页面的日历日期（周视图、月视图；其他页面取今天）。 */
  calendarDate(): LocalDate {
    const { page } = this.state
    if ((page.name === 'week' || page.name === 'month') && page.date !== undefined) return page.date
    return this.today()
  }

  setContextLabel(context: UiContext, label: string): void {
    const key = contextKey(context)
    if (key === null) return
    this.store.update(s => (s.contextLabel?.key === key && s.contextLabel.label === label ? s : { ...s, contextLabel: { key, label } }))
  }

  selectTodo(id: Id | null): void {
    this.store.update(s => ({ ...s, selectedTodo: id }))
  }

  toggleSide(): void {
    this.store.update(s => ({ ...s, sideCollapsed: !s.sideCollapsed }))
  }

  // ───────────────────────────── 提示与确认 ─────────────────────────────

  toast(text: string, tone: 'info' | 'error' = 'info', action?: ToastAction): void {
    const id = ++this.toastSeq
    const toast: Toast = action === undefined ? { id, text, tone } : { id, text, tone, action }
    this.store.update(s => ({ ...s, toasts: [...s.toasts.slice(-3), toast] }))
    const timer = setTimeout(() => {
      this.dismissToast(id)
    }, tone === 'error' ? TOAST_MS.error : action === undefined ? TOAST_MS.info : TOAST_MS.action)
    this.toastTimers.set(id, timer)
  }

  toastError(error: unknown): void {
    const info = errorInfoOf(error)
    this.toast(describeError(this.state.locale, info), 'error', this.errorAction(info))
  }

  /**
   * 有现成下一步的错误：会话待核对（daybook/session/reconcile-pending）时提供「去核对」，打开核对对话框（9.7）。
   * 其余错误只说明原因。
   */
  errorAction(info: ErrorInfo): ToastAction | undefined {
    if (info.code !== 'daybook/session/reconcile-pending') return undefined
    return {
      label: this.t('reconcile.open'),
      run: () => {
        run(this.openReconcile())
      },
    }
  }

  dismissToast(id: number): void {
    const timer = this.toastTimers.get(id)
    if (timer !== undefined) clearTimeout(timer)
    this.toastTimers.delete(id)
    this.store.update(s => (s.toasts.some(toast => toast.id === id) ? { ...s, toasts: s.toasts.filter(toast => toast.id !== id) } : s))
  }

  /** 打开确认对话框，返回用户选的按钮。同一时间只有一个；再开一个时前一个按取消处理。 */
  confirm(spec: ConfirmSpec): Promise<string> {
    if (this.confirmResolve !== null) {
      const resolve = this.confirmResolve
      this.confirmResolve = null
      resolve(this.state.confirm?.cancelButton ?? 'cancel')
    }
    const id = ++this.confirmSeq
    this.store.update(s => ({ ...s, confirm: { ...spec, id } }))
    return new Promise((resolve) => {
      this.confirmResolve = resolve
    })
  }

  resolveConfirm(id: number, button: string): void {
    if (this.state.confirm?.id !== id) return
    const resolve = this.confirmResolve
    this.confirmResolve = null
    this.store.update(s => ({ ...s, confirm: null }))
    resolve?.(button)
  }

  // ───────────────────────────── 对话框 ─────────────────────────────

  openComposer(request: ComposerRequest): void {
    this.store.update(s => ({ ...s, composer: request }))
  }

  closeComposer(): void {
    this.store.update(s => ({ ...s, composer: null }))
  }

  /** ⌘⇧N：在当前页面新增记录；任务页、项目页的归属就是该页，其他页面先放进收件箱，可在对话框里改（R-03）。 */
  openComposerForPage(): void {
    const context = contextOf(this.state.page)
    const key = contextKey(context)
    if (context === null || key === null) {
      this.openComposer({ target: { kind: 'inbox' }, label: this.t('common.inbox'), allowChange: true })
      return
    }
    const label = this.state.contextLabel?.key === key ? this.state.contextLabel.label : this.t('composer.currentPage')
    this.openComposer({ target: { kind: context.kind, id: context.id }, label, allowChange: true })
  }

  openTaskForm(request: TaskFormRequest): void {
    this.store.update(s => ({ ...s, taskForm: request }))
  }

  closeTaskForm(): void {
    this.store.update(s => ({ ...s, taskForm: null }))
  }

  openBlockDetail(id: Id): void {
    this.store.update(s => ({ ...s, blockDialog: { mode: 'detail', id } }))
  }

  openBlockForm(initial: BlockFormInitial, blockId: Id | null = null, taskTitle: string | null = null): void {
    this.store.update(s => ({ ...s, blockDialog: { mode: 'form', initial, blockId, taskTitle } }))
  }

  closeBlockDialog(): void {
    this.store.update(s => ({ ...s, blockDialog: null }))
  }

  /** 从顶栏的「需要核对」打开核对对话框（9.7：可以先去做别的事，之后再打开）。 */
  async openReconcile(): Promise<void> {
    try {
      const info = await this.api.call('sessions.pendingReconcile', {})
      if (info === null) {
        await this.refreshCurrent()
        return
      }
      this.store.update(s => ({ ...s, reconcile: info }))
    } catch (error: unknown) {
      this.toastError(error)
    }
  }

  closeReconcile(): void {
    this.store.update(s => ({ ...s, reconcile: null }))
  }

  dismissAutostart(): void {
    this.store.update(s => ({ ...s, autostartAsk: false }))
  }

  // ───────────────────────────── 偏好 ─────────────────────────────

  async updatePrefs(patch: PrefsPatch): Promise<boolean> {
    try {
      const result = await this.api.call('prefs.update', { patch })
      this.setPrefs(result.prefs)
      const status = this.state.status
      if (status !== null) this.setStatus({ ...status, shortcuts: result.shortcuts })
      return true
    } catch (error: unknown) {
      this.toastError(error)
      return false
    }
  }

  // ───────────────────────────── AI 入口（design-spec 6、10.3、10.11） ─────────────────────────────

  /**
   * 「和教练聊」：打开范围与材料预览面板。没有已认证的 Host 时入口可见但不可用，改为说明 dsh 没有运行、怎样启动（4.8、A-07）；
   * 选定的 profile 不在线、没有模型时照常打开面板（预览只读本地数据），面板里的发送目标行说明原因、提供切换，发送按钮不可用。
   */
  openCoach(request: CoachRequest): void {
    if ((this.state.status?.hosts.length ?? 0) === 0) {
      run(this.showDshUnavailable())
      return
    }
    this.store.update(s => ({ ...s, coach: request }))
  }

  /**
   * 关闭面板。传了 request 时只关这一个：开对话要等 Host 建会话，用户可能先关掉面板、又从别处打开了新的，
   * 前一个请求返回时不能把新面板关掉。
   */
  closeCoach(request: CoachRequest | null = null): void {
    this.store.update(s => (s.coach === null || (request !== null && s.coach !== request) ? s : { ...s, coach: null }))
  }

  /**
   * 开对话（design-spec 10.3）：记下在途的请求（范围和发出时刻，时间线和对话记录页据此区分「正在开」和「没开成」），
   * 结束后不论成败都让对话记录重读一次：失败时主进程可能留下了 starting 或 unknown 的记录（第 7 步），任务页的相关对话
   * 要显示出来。失败时抛 ConversationStartError，带上这次请求留下的记录。
   */
  async startConversation(params: AppParams<'conversations.start'> & { scope: CoachScope }): Promise<AppResult<'conversations.start'>> {
    this.coachSeq += 1
    const start: CoachStart = { seq: this.coachSeq, scope: params.scope, sentAt: this.now() }
    this.store.update(s => ({ ...s, coachStarts: [...s.coachStarts, start] }))
    try {
      return await this.api.call('conversations.start', params)
    } catch (error: unknown) {
      throw new ConversationStartError(errorInfoOf(error), await this.keptConversation(start))
    } finally {
      this.store.update(s => ({ ...s, coachStarts: s.coachStarts.filter(item => item.seq !== start.seq) }))
      this.bump(['conversations', 'proposals'])
    }
  }

  /** 开对话失败后，这次请求留下的、还没开成或结果不明的记录（取最新的一条）；没有时为 null，读不到时为 undefined。 */
  private async keptConversation(start: CoachStart): Promise<ConversationSummary | null | undefined> {
    try {
      const list = start.scope.kind === 'task'
        ? (await this.api.call('tasks.detail', { id: start.scope.taskId })).conversations
        : (await this.api.call('projects.get', { id: start.scope.projectId })).timeline
          .flatMap(item => (item.kind === 'conversation' ? [item.conversation] : []))
      const kept = list.filter(summary => summary.status !== 'active' && startedBy(start, summary))
      return kept.reduce<ConversationSummary | null>(
        (latest, summary) => (latest === null || summary.startedAt > latest.startedAt ? summary : latest),
        null,
      )
    } catch {
      // 读不到（任务刚被删除、数据库忙）：不知道留没留下，界面按错误码说明可能的情况。
      return undefined
    }
  }

  /** 没有已认证的 Host 时点了 AI 入口（4.8）：说明原因和怎样启动，提供「打开 dsh」和「稍后再说」。小程序不负责启动 dsh（A-07）。 */
  async showDshUnavailable(): Promise<void> {
    const status = this.state.status
    const translate = (key: UiKey, vars?: Vars): string => this.t(key, vars)
    const title = noHostText(translate, this.state.locale, status?.connection ?? 'offline', status?.connectionError ?? null)
    const choice = await this.confirm({
      title,
      message: this.t('ai.offline.message'),
      buttons: [{ id: 'later', label: this.t('ai.later') }, { id: 'open', label: this.t('ai.openDsh'), tone: 'primary' }],
      defaultButton: 'open',
      cancelButton: 'later',
    })
    if (choice === 'open') await this.openDsh()
  }

  /**
   * 「打开 dsh」（A-07）：桌面版在线时带到前台，dsh web 时用浏览器打开；dsh 离线时主进程打不开，只说明怎样启动。
   * 结果里的 message 是主进程那边的文案键，不一定在界面字典里，这里用界面自己的说明。
   */
  async openDsh(): Promise<void> {
    try {
      const result = await this.api.call('app.openDsh', { target: 'app' })
      if (!result.opened) this.toast(this.t('ai.dshNotRunning'))
    } catch (error: unknown) {
      this.toastError(error)
    }
  }

  /** 切换发送目标（design-spec 6）：只由用户的明确选择触发，从不自动换用别的 profile。 */
  async selectHost(host: HostView): Promise<boolean> {
    try {
      await this.api.call('app.selectHost', { hostId: host.id })
      await this.refreshStatus()
      this.toast(this.t('ai.switched', { profile: host.profile }))
      return true
    } catch (error: unknown) {
      this.toastError(error)
      await this.refreshStatus()
      return false
    }
  }

  /**
   * 第一次使用任何 AI 功能之前的说明（design-spec 10.11、X-01、N-03、AT-41）：写明发到哪个 profile 的哪个模型。
   * 用户确认后记进偏好，返回 true；取消返回 false，调用方不发送。偏好写不进去时照样继续（用户这一次已经看过并确认），
   * 错误另有提示，下次还会再问一次。复盘、规划的「生成」同样先调它。
   */
  async ensureAiNotice(host: HostView): Promise<boolean> {
    if (this.state.prefs?.aiNoticeAcknowledged === true) return true
    const choice = await this.confirm({
      title: this.t('aiNotice.title'),
      message: this.t('aiNotice.message', { profile: host.profile, model: modelName((key, vars) => this.t(key, vars), host) }),
      buttons: [{ id: 'cancel', label: this.t('common.cancel') }, { id: 'continue', label: this.t('aiNotice.continue'), tone: 'primary' }],
      defaultButton: 'continue',
      cancelButton: 'cancel',
    })
    if (choice !== 'continue') return false
    await this.updatePrefs({ aiNoticeAcknowledged: true })
    return true
  }

  /**
   * 「在 dsh 里打开这段对话」（A-07、X-06）：主进程发给对话记录里的 profile 对应的 Host。那个 profile 不在线时说明这段对话
   * 属于哪个 profile，并给出会话 ID 和开始时间供用户自己找（需求覆盖审查 18），不发给别的 profile。
   */
  async openConversationInDsh(id: Id, conversation: ConversationSummary | null = null): Promise<void> {
    try {
      const result = await this.api.call('conversations.openInDsh', { id })
      if (!result.opened) this.toast(this.conversationElsewhere(conversation) ?? this.t('ai.dshNotRunning'))
    } catch (error: unknown) {
      const elsewhere = isErrorCode(error, 'daybook/host/target-offline') || isErrorCode(error, 'daybook/host/offline')
        ? this.conversationElsewhere(conversation)
        : null
      if (elsewhere === null) this.toastError(error)
      else this.toast(elsewhere)
    }
  }

  /** 对话所属的 profile 不在线时的说明；不知道 profile 或会话时返回 null。 */
  conversationElsewhere(conversation: ConversationSummary | null): string | null {
    if (conversation === null || conversation.hostProfile === null || conversation.dshSessionId === null) return null
    return this.t('conversation.belongsTo', {
      profile: conversation.hostProfile,
      session: conversation.dshSessionId,
      time: dateTimeLabel(conversation.startedAt, this.state.tz, this.state.today),
    })
  }

  /**
   * 来自 dsh 会话的新建议（design-spec 10.9）：主窗口可见时右下角一条非打断的提示，几秒后消失，可点开待确认页；
   * 不发系统通知（需求第 8 节）。已经在待确认页上时列表自己会刷新，不再提示；复盘、规划的建议是用户自己点出来的，也不提示。
   */
  notifyProposals(count: number, origin: ProposalOrigin): void {
    if (origin !== 'conversation' || count <= 0 || !this.visible() || this.state.page.name === 'proposals') return
    this.toast(this.t('proposals.arrivedToast', { count }), 'info', {
      label: this.t('proposals.view'),
      run: () => {
        this.navigate({ name: 'proposals', tab: 'pending' })
      },
    })
  }

  // ───────────────────────────── 工作会话（R-01） ─────────────────────────────

  async startSession(taskId: Id, blockId?: Id): Promise<void> {
    const params = blockId === undefined ? { taskId } : { taskId, blockId }
    try {
      await this.api.call('sessions.start', params)
    } catch (error: unknown) {
      if (!isErrorCode(error, 'daybook/session/already-open')) {
        this.toastError(error)
        return
      }
      // 同一时间最多一个未结束会话：先让用户处理当前会话（结束它，或取消这次开始）。
      await this.refreshCurrent()
      const current = this.state.current
      if (current?.session.reconcilePending === true) {
        // 待核对的会话不能直接结束（各选项都以最后活动时间为准，9.7）：先核对，再开始新的。
        const next = await this.confirm({
          title: this.t('session.pendingOpen.title'),
          message: this.t('session.pendingOpen.message', { task: current.taskTitle }),
          buttons: [
            { id: 'cancel', label: this.t('common.cancel') },
            { id: 'reconcile', label: this.t('reconcile.open'), tone: 'primary' },
          ],
          defaultButton: 'reconcile',
          cancelButton: 'cancel',
        })
        if (next === 'reconcile') await this.openReconcile()
        return
      }
      const choice = await this.confirm({
        title: this.t('session.alreadyOpen.title'),
        message: this.t('session.alreadyOpen.message', { task: current?.taskTitle ?? '' }),
        buttons: [
          { id: 'cancel', label: this.t('common.cancel') },
          { id: 'end', label: this.t('session.alreadyOpen.endAndStart'), tone: 'primary' },
        ],
        defaultButton: 'end',
        cancelButton: 'cancel',
      })
      if (choice !== 'end' || current === null) return
      try {
        await this.api.call('sessions.end', { id: current.session.id })
        await this.api.call('sessions.start', params)
      } catch (retryError: unknown) {
        this.toastError(retryError)
        this.bump(['sessions'])
        return
      }
    }
    this.bump(['sessions'])
    await this.refreshCurrent()
    this.toast(this.t('session.started', { task: this.state.current?.taskTitle ?? '' }))
  }

  async pauseSession(id: Id): Promise<void> {
    await this.sessionStep(() => this.api.call('sessions.pause', { id }))
  }

  async resumeSession(id: Id): Promise<void> {
    await this.sessionStep(() => this.api.call('sessions.resume', { id }))
  }

  /** 结束只保存实际记录：不完成任务、不要求总结（R-01）；设置打开时提示顺手「记一条」。 */
  async endSession(id: Id): Promise<void> {
    const ok = await this.sessionStep(() => this.api.call('sessions.end', { id }))
    if (!ok) return
    if (this.state.prefs?.promptEntryAfterSession ?? true) {
      this.openComposer({
        target: { kind: 'session', id },
        label: this.t('composer.sessionLabel'),
        title: this.t('session.afterEnd.title'),
        allowChange: false,
      })
    } else {
      this.toast(this.t('session.ended'))
    }
  }

  private async sessionStep(step: () => Promise<unknown>): Promise<boolean> {
    try {
      await step()
      this.bump(['sessions'])
      await this.refreshCurrent()
      return true
    } catch (error: unknown) {
      this.toastError(error)
      this.bump(['sessions'])
      return false
    }
  }

  /** ⌘⇧S：任务详情页里开始 / 暂停这个任务的计时（S-02）。 */
  async toggleTimer(taskId: Id): Promise<void> {
    const current = this.state.current
    if (current !== null && current.session.taskId === taskId) {
      if (current.session.reconcilePending) {
        await this.openReconcile()
        return
      }
      if (current.session.status === 'running') await this.pauseSession(current.session.id)
      else await this.resumeSession(current.session.id)
      return
    }
    await this.startSession(taskId)
  }

  // ───────────────────────────── 快捷键（design-spec 9.9） ─────────────────────────────

  /** 主窗口的按键处理。先判断输入法组字；有打开的对话框时交给对话框自己处理。 */
  handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || isComposingKey(event)) return
    if (document.querySelector('.db-modal-backdrop') !== null) return
    const command = matchMainCommand(event, this.state.platform)
    if (command === null) return
    const { page } = this.state
    const calendar = page.name === 'week' || page.name === 'month'
    switch (command) {
      case 'search':
        event.preventDefault()
        this.store.update(s => ({ ...s, searchFocus: s.searchFocus + 1 }))
        return
      case 'newTask':
        event.preventDefault()
        this.openTaskForm({ projectId: page.name === 'project' ? page.id : null, selectAfterCreate: page.name === 'week' })
        return
      case 'weekView':
        event.preventDefault()
        this.navigate({ name: 'week', date: this.calendarDate() })
        return
      case 'monthView':
        event.preventDefault()
        this.navigate({ name: 'month', date: this.calendarDate() })
        return
      case 'prev':
      case 'next': {
        if (!calendar || isEditableTarget(event.target)) return
        event.preventDefault()
        const step = command === 'prev' ? -1 : 1
        const date = this.calendarDate()
        if (page.name === 'week') this.navigate({ name: 'week', date: addDays(date, step * 7) })
        else this.navigate({ name: 'month', date: addMonths(date, step) })
        return
      }
      case 'today':
        if (!calendar || isEditableTarget(event.target)) return
        event.preventDefault()
        this.navigate({ name: page.name === 'week' ? 'week' : 'month' })
        return
      case 'toggleTimer':
        if (page.name !== 'task') return
        event.preventDefault()
        run(this.toggleTimer(page.id))
        return
      case 'newEntry':
        event.preventDefault()
        this.openComposerForPage()
        return
      default:
        return
    }
  }
}
