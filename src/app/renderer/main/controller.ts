// 主窗口的总控（design-spec 9.4）：持有界面状态，订阅主进程事件（数据变化、状态、导航、会话核对、自启询问、新建议、生成进度），
// 提供各页面共用的操作（导航、提示、确认、计时、记一条、新建任务、时间块对话框、小程序内快捷键、AI 入口、复盘与规划的生成任务）。
// 页面自己的数据经 hooks.ts 的 useQuery 读取，数据变化时按版本号重新读取。

import type { AppEvents, AppParams, AppResult, GenerationProgress } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { createStore, type Store } from '../store.ts'
import { modelName, noHostText } from '../ai.ts'
import { ApiError, errorInfoOf, isErrorCode, run, type Api } from '../api.ts'
import { isComposingKey, resolveAppearance, syncAppearance, systemLocale, systemPrefersDark, type Theme } from '../appearance.ts'
import { enterThreeDays, threeDayPage } from '../calendar.ts'
import { dateTimeLabel } from '../format.ts'
import { describeError, type Vars } from '../i18n.ts'
import { formatShortcut, isEditableTarget, MAIN_SHORTCUTS, matchesShortcut, matchMainCommand, TALK_SHORTCUTS } from '../shortcuts.ts'
import { agentStore, closeSpotlight, commitVisible, isHolding, lastDid, park } from '../agent/client.ts'
import { summon, toInput, watchForms } from '../agent/summon.ts'
import { homeOf } from './home-state.ts'
import { startedBy, type CoachScope, type CoachStart } from './ai/conversation-state.ts'
import { applyProgress, isTerminal, mergeJobViews, type GenJob, type JobKind, type JobOrigin } from './ai/generation-model.ts'
import type { BlockFormInitial } from './block-form-model.ts'
import { initialSearch, type SearchPageState } from './search-model.ts'
import type { PlanInputs } from './plans/plan-model.ts'
import { sessionName } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { pluralUiKey, tUi, type UiKey } from '../../../shared/i18n/ui.ts'
import { addDays, addMonths, localDateOf, systemTimeZone } from '../../../shared/time.ts'
import type {
  AppStatus, ConversationSummary, CurrentSession, DataKind, EntryTarget, HostView, Id, LocalDate, MaterialRequest, MaterialType,
  PlanRequest, Prefs, ProposalOrigin, ReconcileInfo, Scope, UiContext, UiPage,
} from '../../../shared/types.ts'

export const VERSION_KINDS = ['projects', 'notes', 'tasks', 'blocks', 'sessions', 'focusItems', 'entries', 'conversations', 'reviews', 'plans', 'proposals'] as const
export type VersionKind = typeof VERSION_KINDS[number]

export interface ToastAction {
  label: string
  run: () => void
  /** 「撤销」：⌘Z 点最新一个带它的气泡（V0.1.2 spec 4.22），按钮的悬停提示写出这个键。 */
  undo?: boolean
}

/**
 * 返回栈的一处（V0.1.2 spec 4.11）：跳出去之前的页面、开着的任务详情、悬停里写的名字、焦点钥匙和各滚动容器的位置。
 * 焦点钥匙取跳出去的那个控件的 data-fk（没有时用 id）；滚动容器是带 data-keep-scroll 的元素和页面正文 .db-page-scroll。
 */
export interface BackEntry {
  page: UiPage
  taskDialog: { id: Id; label: string } | null
  label: string
  focusKey: string | null
  scroll: ReadonlyArray<readonly [string, number]>
  /** 跳出去时项目页时间线栏的开合：返回要原样摆回去（紧凑档开着的抽屉不能因为一次跳转被关掉）。 */
  sideCollapsed: boolean
  /** 跳出去时项目页开着的详情栏（任务或笔记）：返回时一起摆回去。 */
  projectPane: ProjectPane | null
  /** 跳出去时专注页月视图在看什么：从一条想法返回时，还是刚才那个月、那一天。 */
  focusMonth: FocusMonthView
}

/** 专注页的月视图在看什么。存在这里是因为跳到想法所在的页面时专注页会卸载；平常进专注页从默认开始。 */
export interface FocusMonthView {
  metric: 'focus' | 'tasks' | 'entries'
  /** 在看哪个月（YYYY-MM）；null 是本月，跨到下个月时跟着换。 */
  month: string | null
  /** 点选的日子；null 是默认的那天：本月是今天（跨过午夜跟着换），别的月是最近一个有内容的日子。 */
  picked: LocalDate | null
  /** 方向键停在哪天；null 时 Tab 停点在选中的日子。 */
  active: LocalDate | null
}

const FOCUS_MONTH_DEFAULT: FocusMonthView = { metric: 'focus', month: null, picked: null, active: null }

/**
 * 项目页的详情栏（V0.1.5，滴答清单式）：宽窗口下点任务、笔记，在项目内容和时间线之间多出一栏显示详情。
 * label 是任务名（⌘⇧N 的「保存到」用）或笔记标题；created 表示笔记刚建好，正文编辑框打开时直接聚焦。
 */
export interface ProjectPane {
  kind: 'task' | 'note'
  id: Id
  label: string
  created?: boolean
}

/** 「看过了」的小标记存在渲染进程自己的本地存储里（不进数据库、不进偏好表）；读不到、写不了时当没看过。 */
const TODO_COACH_KEY = 'daybook.todoCoachSeen'

function readLocalFlag(key: string): boolean {
  try {
    return globalThis.localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeLocalFlag(key: string): void {
  try {
    globalThis.localStorage.setItem(key, '1')
  } catch {
    // 存不下也只是下次还会出现一次。
  }
}

/**
 * 周视图待办栏的开合（V0.1.3 维护者要求默认显示、跨重启记住）：和上面的标记一样存在渲染进程的本地存储里，
 * '1' 开、'0' 收，没存过当开。紧凑档（宽 < 1080）的待办栏是盖住网格的抽屉，启动时一律收着，在那里的开合也不记：
 * 抽屉点外面、按 ⌘1 等都会自动关，记下来会把宽窗口下的选择也改成收起。断点和 CalendarHeadActions 的 useNarrowWindow 一致。
 */
const TODO_OPEN_KEY = 'daybook.todoOpen'

function isNarrowWindow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1079px)').matches
}

function readStoredTodoOpen(): boolean {
  try {
    return globalThis.localStorage.getItem(TODO_OPEN_KEY) !== '0'
  } catch {
    return true
  }
}

function readTodoOpen(): boolean {
  return !isNarrowWindow() && readStoredTodoOpen()
}

function writeTodoOpen(open: boolean): void {
  if (isNarrowWindow()) return
  try {
    globalThis.localStorage.setItem(TODO_OPEN_KEY, open ? '1' : '0')
  } catch {
    // 存不下只是下次启动回到默认（显示）。
  }
}

/**
 * 项目页时间线栏的开合（V0.1.5 维护者要求默认常驻右侧）：和待办栏一样记在本地存储里，'0' 收，没存过当开。
 * 紧凑档（宽 < 1080，和 ProjectPage 的 useCompact 同一个断点）时间线是盖在正文上的抽屉：进项目页一律收着，
 * 在那里的开合也不记，免得把宽窗口下的选择改掉。用 innerWidth 判断，和 useCompact 保持一致。
 */
const TIMELINE_OPEN_KEY = 'daybook.timelineOpen'
export const COMPACT_WIDTH = 1080

function isCompactWindow(): boolean {
  return window.innerWidth < COMPACT_WIDTH
}

/** 宽窗口下记住的开合：true 是收起；没存过、读不到都当开。 */
function storedTimelineCollapsed(): boolean {
  try {
    return globalThis.localStorage.getItem(TIMELINE_OPEN_KEY) === '0'
  } catch {
    return false
  }
}

/** 换页时时间线栏的初始状态：true 是收起。 */
function defaultSideCollapsed(): boolean {
  return isCompactWindow() || storedTimelineCollapsed()
}

function writeTimelineOpen(open: boolean): void {
  if (isCompactWindow()) return
  try {
    globalThis.localStorage.setItem(TIMELINE_OPEN_KEY, open ? '1' : '0')
  } catch {
    // 存不下只是下次回到默认（展开）。
  }
}

/** 返回栈最多记 20 处（spec 4.11）。 */
export const BACK_LIMIT = 20

/**
 * 提示气泡停留的时间。带动作的（「切到 dsh」「查看」）多留两秒，免得还没读完、没点到就消失；
 * 都是几秒后自己消失的非打断提示（design-spec 10.9），错误另外多留一些。
 */
export const TOAST_MS = { info: 4000, action: 6000, error: 8000 } as const

export interface Toast {
  id: number
  /** 出现的时刻：⌘Z 要和对话里做成的事比先后，先撤最近的一件。 */
  at: number
  text: string
  tone: 'info' | 'error'
  action?: ToastAction
  /** 换库时一并清掉指向旧生成任务的提示。 */
  generation?: true
  /**
   * 只给读屏的一句话，不显示：生成任务在用户眼前完成、结果已经显示出来时（面板跳到那份复盘、复盘页和规划页换成新版本），
   * 不另弹可见的提示（design-spec 10.7），但读屏用户也要知道它完成了（N-08）。放进提示气泡那个一直在的实时区域里，
   * 新插进的一句才会被读出来（随结果一起新挂上的实时区域，读屏多半不读）。
   */
  quiet?: boolean
}

export interface ConfirmButton {
  id: string
  label: string
  tone?: 'primary' | 'danger'
}

/** 影响表的一行：kind 决定左列的文字和颜色；键不在五个词里的（归档的「隐藏」）传自己的 label。 */
export interface ConfirmImpactRow {
  kind: 'delete' | 'remove' | 'keep' | 'mark' | 'none'
  value: string
  label?: string
}

export interface ConfirmSpec {
  /** 问句，对象用指代词（「删除这个任务？」），名字放 quote。 */
  title: string
  message?: string
  /** 标题下的一行引文：有名字的对象写成粗体名字行；被删的是正文内容时传 quoteBlock。 */
  quote?: string
  /** 引文画成引文块（最多 3 行），用于记录这类正文内容。 */
  quoteBlock?: boolean
  /** 影响表：一起删除 / 保留 / 标记 / 不受影响；没有可写的影响时不传。 */
  impact?: ConfirmImpactRow[]
  /** 脚注，通常是 t('confirm.footnote.delete')，可以接一句替代做法。 */
  footnote?: string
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
  /** 周视图拖选的本地时段；任务与计划块一起保存。 */
  schedule?: { date: LocalDate; startMin: number; endMin: number }
  /** 预填的标题（周视图、月视图快速新建里键入了新标题，点「更多选项…」带过来）。 */
  title?: string
  /** 预填的截止日期：从「今天」新建的任务默认今天截止，不然建好后在「今天」里看不到它。 */
  dueDate?: LocalDate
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
   * 对话记录页「重试」时那条没开成的记录。bound：它已经绑定了 dsh 会话，范围没改时按它重试（conversations.start 的 retryOf，
   * design-spec 10.3 第 7 步：同一条记录、同一个 dsh 会话，dsh 里不多留空白会话）；没绑定的（或面板里改了范围）照旧新开一段，
   * 开成后删掉它，又没开成、留下了新记录时由新记录取代它。
   */
  replaces?: { id: Id; bound: boolean }
}

/**
 * 新建复盘、重新生成复盘的面板（design-spec 10.7、9.4「范围与材料预览是主窗口内的面板」）：范围选择 → 材料覆盖预览 → 生成，
 * 进度、失败和重试也在面板里。关掉面板不取消生成（任务由主进程持有），进度到复盘列表上看。
 */
export interface ReviewComposerRequest {
  /** 每次打开都是一个新面板（重新挂载，范围、排除项从头开始）。 */
  seq: number
  /** 初始范围：项目页「生成复盘」带上这个项目；重新生成时是那份复盘的范围，不能改。 */
  scope: Scope | null
  /** 重新生成的那份复盘；新建为 null。 */
  reviewId: Id | null
  /** 重新生成时那份复盘的范围摘要（预览读到之前的标题）。 */
  label: string | null
  /** 预填的排除项（重新生成时带上那一版排除的条目；重试时是那次发出的）。 */
  exclusions: Id[]
  /** 预填的整类排除（重试时是那次发出的）。 */
  excludeTypes: MaterialType[]
  truncate: boolean
  /**
   * 面板里显示的生成任务：面板发起、正在显示进度的，或者在复盘列表、复盘页上点「重试」时那条失败、取消了的
   * （面板里再发出一次后，它被新的取代）。
   */
  jobId: string | null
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
  taskDialog: { id: Id; label: string } | null
  /**
   * 项目页的详情栏（任务或笔记）。只属于当前项目页：换页（navigate、jump）时清掉，jump 记进返回栈，返回时摆回去。
   * 紧凑档没有这一栏：任务改用 Sheet（taskDialog），笔记由 TaskDetailsHost 用同样外框的 Sheet 显示。
   */
  projectPane: ProjectPane | null
  blockDialog: BlockDialog | null
  /**
   * 专注记录详情（专注页、侧栏会话卡点开）。放进状态由 MainApp 里的 SessionRecordHost 画，排在 ComposerHost、ConfirmHost 之前：
   * 详情里「删除会话…」「记一条」弹出的对话框要叠在它上面（同层级时后挂的在上面，Esc 也先交给后挂的）。
   */
  sessionRecord: { id: Id; title: string } | null
  /** 周视图待办列表里选中的任务（点时段时用它预填表单）。 */
  selectedTodo: Id | null
  /**
   * 右侧栏收起（9.4、需求 5.2「其他页面可收起」：周视图的待办、任务详情的记录时间线常驻，项目页的时间线作为可收起抽屉）。
   * V0.1.1 方案 A 默认收起，避免 1200px 窗口四栏并排挤压项目任务区；存在总控里，用户展开或收起后换页再回来保持。
   */
  sideCollapsed: boolean
  /** 周视图的待办栏开着（V0.1.2：默认收起，页头「待办」或 ⇧⌘T 开关；紧凑档是盖在网格上的抽屉）。 */
  todoOpen: boolean
  /** 待办栏第一次打开时的说明气泡已经关掉过（记在本机，不进数据库）。 */
  todoCoachSeen: boolean
  /** ⌘F：每按一次加一，侧栏搜索框据此聚焦并打开快速查找（在搜索页上交给页面的输入框）。 */
  searchFocus: number
  /** 搜索页的关键词、过滤和已加载的结果（spec/search.md 4.4）：跳出去再返回时页面重新挂载，状态要还在。 */
  search: SearchPageState
  /** 专注页月视图在看什么；换页时回到默认，「‹ 返回」时从返回栈摆回去。 */
  focusMonth: FocusMonthView
  /** 从搜索打开的记录：它所在的列表里这一条带 data-highlight，离开这一页、关掉任务详情时清掉。 */
  highlightEntry: Id | null
  /** 「‹ 返回」的栈（spec 4.11），最后一项是最近跳出来的那一处。侧栏导航（navigate）清空。 */
  back: readonly BackEntry[]
  /** 当前页面的对象的显示名（⌘⇧N 的「保存到」）。 */
  /** archived：项目页的项目已归档（⌘N、⌘⇧N 不再以它为目标，V0.1.2 projects.md）。 */
  contextLabel: { key: string; label: string; archived?: boolean } | null
  inboxCount: number | null
  /** 打开着的「和教练聊」面板。 */
  coach: CoachRequest | null
  /**
   * 这个窗口发出、还没有返回的 conversations.start（各自的范围和发出时刻）。时间线和对话记录页据此区分「正在开」和「没开成」：
   * 两者在记录上都是 starting，只有发起方知道请求还在不在路上；只认这次请求建的记录（conversation-state.ts），
   * 另开一段对话时，之前没开成的那条不会被当成正在开。
   */
  coachStarts: readonly CoachStart[]
  /**
   * 复盘、规划的生成任务（design-spec 10.7、10.8）：启动时从 gen.jobs 恢复，之后跟着 gen.progress 更新。
   * 用户看过、关掉结束了的任务（gen.markSeen）后从表里去掉。
   */
  jobs: readonly GenJob[]
  /** 打开着的新建复盘、重新生成面板。 */
  reviewComposer: ReviewComposerRequest | null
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
  return {
    projects: 0, notes: 0, tasks: 0, blocks: 0, sessions: 0, focusItems: 0, entries: 0, conversations: 0, reviews: 0, plans: 0,
    proposals: 0,
  }
}

/** V0.1.9 之前「项目」里的「今天」任务列表：并进了首页的「没定时间」，老的偏好、旧的跳转都落到首页。 */
function isOldToday(page: UiPage): boolean {
  return page.name === 'project-tasks' && page.view === 'today'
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
  /**
   * 规划页的输入（日期范围、可用窗口、考虑的任务、是否纳入记录、预览里的排除项）：离开规划页再回来时还在，
   * 生成失败时也不丢（AT-24「不丢输入」）。不放进 store：每次输入都通知全部订阅者没有必要，规划页挂载时读一次、改动时写回。
   */
  planInputs: PlanInputs | null = null
  private readonly disposers: Array<() => void> = []
  private readonly toastTimers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly systemDark: () => boolean
  private readonly systemLocale: () => Locale
  private readonly visible: () => boolean
  private readonly fixedTz: boolean
  /** 主窗口隐藏时结束的生成任务：窗口再显示时补上提示（不然几秒后自己消失的提示没人看得到）。 */
  private readonly pendingNotices = new Set<string>()
  /**
   * 这个窗口里还没收到回复的 reviews.generate / plans.generate 个数，和回复前就结束的任务。
   * 坑：主进程里 Host 的回复和结束事件落在同一块数据时，结束事件（gen.progress）会先于 generate 的回复到达；
   * 这时任务还没登记来历、面板也还没记下 jobId，按「不在眼前」弹出一条右下角提示，随后面板又显示同一个结果。
   * 所以有 generate 在途时收到的未登记任务的结束，先记下来，等回复到了登记完再按正常规则处理一次。
   */
  private generating = 0
  private readonly endedEarly = new Set<string>()
  /**
   * 用户看过、关掉了的生成任务（已经从 state.jobs 里去掉）：主进程处理 gen.markSeen 之前再读 gen.jobs，列表里它还是没看过；
   * 主进程晚到的重复进度事件也可能再提到它。两种都不能把它放回表里（又显示出来、又弹一次提示）。
   * 只记任务 ID，每次生成一个短字符串，常驻期间的增长可以忽略（收到的原文随任务一起去掉了）。
   */
  private readonly seenJobs = new Set<string>()
  /**
   * 这份复盘或规划的页面上有改动没保存的编辑框（useVersionHold 报告，同一时间只有一个这样的页面）：
   * 它的新版本这时不换上去，用户还没看到，任务结束时不能记为看过。
   */
  private versionHold: { kind: JobKind; id: Id } | null = null
  private jobDataRevision = 0
  /** 周视图、月视图登记的快速新建（⌘N 在这两页是快速新建，别处是新建任务表单，spec 4.18 第 9 条）。 */
  private quickNew: (() => void) | null = null
  /** 专注页（空闲时）登记的开始：按计时台上选的常用事项开始，⇧⌘S 在没有任务上下文时用它。 */
  private focusStart: (() => void) | null = null
  /** 退出前要补存的编辑（自动保存的说明、笔记正文，就地编辑的标题），见 registerFlush。 */
  private readonly editFlushes = new Set<() => Promise<void>>()
  /**
   * 关栏（卸载）后才保存失败的长文本，按对象和字段记着（autosave.tsx 的 lost）：重新打开同一对象时放回编辑框。
   * 只靠一条几秒后消失的气泡，气泡一过用户写的内容就找不回来了（审查 #3）。只在内存里：存上或对象被删时去掉。
   */
  private readonly unsaved = new Map<string, { text: string; error: ErrorInfo }>()
  private toastSeq = 0
  private coachSeq = 0
  private composerSeq = 0
  private confirmSeq = 0
  private confirmResolve: ((button: string) => void) | null = null
  /** 启动后已经换过页（菜单栏、⌃⌥O 可能比偏好先到）：读到偏好时不再跳回上次的页面。 */
  private moved = false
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
      page: { name: 'home' },
      versions: initialVersions(),
      toasts: [],
      confirm: null,
      reconcile: null,
      autostartAsk: false,
      composer: null,
      taskForm: null,
      taskDialog: null,
      projectPane: null,
      blockDialog: null,
      sessionRecord: null,
      selectedTodo: null,
      sideCollapsed: defaultSideCollapsed(),
      todoOpen: readTodoOpen(),
      todoCoachSeen: readLocalFlag(TODO_COACH_KEY),
      searchFocus: 0,
      search: initialSearch(),
      focusMonth: FOCUS_MONTH_DEFAULT,
      highlightEntry: null,
      back: [],
      contextLabel: null,
      inboxCount: null,
      coach: null,
      coachStarts: [],
      jobs: [],
      reviewComposer: null,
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
    await Promise.all([
      this.refreshStatus(), this.loadPrefs(), this.refreshCurrent(), this.refreshInbox(), this.checkReconcile(), this.refreshJobs(),
    ])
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
      this.api.on('ui.compose', () => {
        this.moved = true
        toInput(this)
      }),
      watchForms(),
      this.api.on('reconcile.needed', (info) => {
        this.store.update(s => ({ ...s, reconcile: info }))
      }),
      this.api.on('autostart.ask', () => {
        this.store.update(s => ({ ...s, autostartAsk: true }))
      }),
      this.api.on('ui.notice', (notice) => {
        this.onNotice(notice)
      }),
      this.api.on('proposals.arrived', ({ count, origin }) => {
        this.bump(['proposals'])
        this.notifyProposals(count, origin)
      }),
      this.api.on('gen.progress', (event) => {
        this.onProgress(event)
      }),
      this.api.on('ui.flushEdits', () => {
        run(this.flushEdits())
      }),
      this.store.subscribe(() => {
        this.applyAppearanceToDocument()
      }),
    )
    if (typeof document !== 'undefined') {
      const onVisibility = (): void => {
        if (this.visible()) this.flushNotices()
      }
      document.addEventListener('visibilitychange', onVisibility)
      this.disposers.push(() => {
        document.removeEventListener('visibilitychange', onVisibility)
      })
    }
    // 每分钟核对一次今天（跨过午夜）和系统时区（换时区后按新时区显示，design-spec 7.4）；窗口获得焦点时也核对。
    // 整个主窗口只有这一个计时器，各行的「今天」都读 state.today。
    const check = (): void => { this.checkToday() }
    const timer = setInterval(check, 60_000)
    window.addEventListener('focus', check)
    this.disposers.push(() => {
      clearInterval(timer)
      window.removeEventListener('focus', check)
    })
  }

  /** 核对今天和时区。整分走的时钟（hooks.ts 的 minuteClock）也调：时刻写着 00:00，日期就得是新的一天。 */
  checkToday(): void {
    this.setTimeZone(this.fixedTz ? this.state.tz : systemTimeZone())
  }

  /** 换时区（或只是重新核对今天）：时区和今天一起更新，都没变时不通知。 */
  setTimeZone(tz: string): void {
    const today = localDateOf(this.now(), tz)
    if (this.state.tz === tz && this.state.today === today) return
    this.store.update(s => ({ ...s, tz, today }))
    // 「已过期」「还有几天到期」由主进程按读取那一刻的今天算（loaders.ts、blocks.ts）：跨过午夜、换了时区之后重新读任务和日历，
    // 不然昨天到期的任务要等别的改动才标成已过期（主窗口常驻，第二天打开看到的还是前一天的标记）。
    this.bump(['tasks', 'blocks'])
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
      const last = prefs.lastPage
      // 没有上次的页面时停在「今天」；上次停在「今天」的某一天、或老的「今天」任务列表时也是，不回到过去的那天
      if (last !== null && !this.moved && last.name !== 'home' && !isOldToday(last)) {
        // 任务没有独立页了（spec 4.11）：上次停在任务上时落在它所属的项目页再开详情，和主窗口原来隐藏时一样。
        if (last.name === 'task') run(this.showTask(last.id, true))
        else this.store.update(s => ({ ...s, page: last }))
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
      // 只取数量：侧栏每次数据变化都会读，不能把整个收件箱（含正文）搬过 IPC。
      const inboxCount = await this.api.call('entries.inboxCount', {})
      this.store.update(s => ({ ...s, inboxCount }))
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
    if (all) {
      this.jobDataRevision += 1
      // 恢复有「全部 → 取消 → 全部」两次通知，进行中的任务由主进程取消后再丢弃。
      for (const job of this.state.jobs) {
        if (!isTerminal(job.state)) continue
        this.seenJobs.add(job.jobId)
        this.pendingNotices.delete(job.jobId)
      }
      for (const toast of this.state.toasts) if (toast.generation === true) this.dismissToast(toast.id)
    }
    this.store.update((s) => {
      const versions = { ...s.versions }
      for (const kind of VERSION_KINDS) if (all || kinds.includes(kind)) versions[kind] += 1
      return { ...s, versions, jobs: all ? s.jobs.filter(job => !isTerminal(job.state)) : s.jobs }
    })
    // 当前会话的快照联了任务标题和项目名、色（sessions.current），项目改名换色只发 'projects'，也要重读；和主进程托盘的 #dataChanged 一致。
    if (all || kinds.includes('sessions') || kinds.includes('tasks') || kinds.includes('projects')) run(this.refreshCurrent())
    if (all || kinds.includes('entries') || kinds.includes('tasks') || kinds.includes('projects')) run(this.refreshInbox())
    // 导航上的待确认数量来自 app.status（主进程计数，界面不自己数）：建议有变化时重读一次，不依赖主进程另推状态。
    if (all || kinds.includes('proposals')) run(this.refreshStatus())
  }

  // ───────────────────────────── 导航 ─────────────────────────────

  /**
   * 换页（侧栏导航、Host 的 ui.navigate、页面里的普通跳转）：返回栈清空（spec 4.11「导航到别处时历史清空」）。
   * { name: 'task' } 不再是一页（任务只有 Sheet，notes 第 12 节第 38 条），交给 showTask：主窗口可见时留在当前页开 Sheet，
   * 原来隐藏时先落在任务所属的项目页。协议类型不改。
   * keepBack：日历里翻周、翻月、回今天、周月切换这类「还在日历里」的换页，保留返回栈和侧栏的折叠状态，
   * 从别处 jump 到日历后翻一页不该丢掉页头的「‹ 返回」。只在现在和目标都是「今天」、周、月视图时生效，别的换页照常清空。
   */
  navigate(target: UiPage, options?: { keepBack?: boolean }): void {
    const page = isOldToday(target) ? { name: 'home' } as const : target
    this.moved = true
    if (page.name === 'task') {
      run(this.showTask(page.id, !this.visible()))
      return
    }
    const inCalendar = (name: string): boolean => name === 'week' || name === 'month' || name === 'home'
    const keep = options?.keepBack === true && inCalendar(this.state.page.name) && inCalendar(page.name)
    this.store.update(s => ({
      ...s,
      page,
      taskDialog: null,
      projectPane: null,
      back: keep ? s.back : [],
      focusMonth: FOCUS_MONTH_DEFAULT,
      highlightEntry: null,
      sideCollapsed: keep ? s.sideCollapsed : defaultSideCollapsed(),
    }))
    this.reportContext(page)
  }

  /** 同一页换参数（待确认页的标签）：不算导航到别处，返回栈保留。 */
  replacePage(page: UiPage): void {
    this.store.update(s => ({ ...s, page }))
    this.reportContext(page)
  }

  /**
   * 打开任务详情（spec 4.11 任务独立页取消以后的落点）。查不到时不开 Sheet，气泡写「这个任务不存在」；
   * landing 为真（主窗口原来隐藏：小窗「查看」、托盘、ui.show、上次停在任务上）时先落在项目页，没有项目时落在「无项目」。
   * 两种都不压返回栈：Sheet 不算跳出去。
   */
  async showTask(id: Id, landing: boolean): Promise<void> {
    let title: string
    let projectId: Id | null
    try {
      const detail = await this.api.call('tasks.detail', { id })
      title = detail.item.task.title
      projectId = detail.item.task.projectId
    } catch (error: unknown) {
      if (!isErrorCode(error, 'daybook/not-found')) {
        this.toastError(error)
        return
      }
      if (landing) this.navigate({ name: 'project-tasks', view: 'inbox' })
      this.toast(this.t('task.notFound'))
      return
    }
    if (landing) this.navigate(projectId === null ? { name: 'project-tasks', view: 'inbox' } : { name: 'project', id: projectId })
    this.openTaskDetails(id, title)
  }

  /**
   * 从一处跳到别的页面（块浮层的来源、时间线条目、待确认来源头、AI 来源小标、搜索结果……，spec 4.11）：
   * 先把现在的样子压进返回栈，新页面页头出现「‹ 返回」。label 是悬停里「回到「X」」的 X：任务详情开着时是任务名，否则是这一页的名字。
   */
  jump(page: UiPage, label: string): void {
    const s = this.state
    const active = typeof document === 'undefined' ? null : document.activeElement
    const focusKey = active instanceof HTMLElement ? (active.dataset.fk ?? (active.id === '' ? null : active.id)) : null
    const scroll: Array<[string, number]> = []
    if (typeof document !== 'undefined') {
      document.querySelectorAll<HTMLElement>('[data-keep-scroll], .db-page-scroll').forEach((element, index) => {
        scroll.push([element.dataset.keepScroll ?? `#${index}`, element.scrollTop])
      })
    }
    const entry: BackEntry = {
      page: s.page, taskDialog: s.taskDialog, label: s.taskDialog?.label ?? label, focusKey, scroll, sideCollapsed: s.sideCollapsed,
      projectPane: s.projectPane, focusMonth: s.focusMonth,
    }
    // 从抽屉里打开的任务详情跳回日历（「在日历中查看」）：抽屉还开着会盖住要看的那一块
    if (page.name === 'week') this.closeCompactTodo()
    this.store.update(state => ({
      ...state,
      page,
      taskDialog: null,
      projectPane: null,
      focusMonth: FOCUS_MONTH_DEFAULT,
      highlightEntry: null,
      sideCollapsed: defaultSideCollapsed(),
      back: [...state.back, entry].slice(-BACK_LIMIT),
    }))
    this.reportContext(page)
    // 跳过去以后焦点落在新页头的「‹ 返回」上（spec 4.17），不掉到 body；页头和页面同一拍渲染。
    if (typeof document === 'undefined') return
    setTimeout(() => {
      // 跳过去的同时打开了块详情浮层（时间线的日常行、规划草案的「查看」）时焦点留给浮层：
      // 焦点移到页头会被浮层的失焦逻辑当成「点了别处」而关掉它。
      if (!this.disposed && this.state.blockDialog === null) document.querySelector<HTMLElement>('.db-back')?.focus({ preventScroll: true })
    }, 0)
  }

  /** 「‹ 返回」一步：原样摆回去，滚动位置和焦点随后还原（焦点不滚动）；栈空时不做事。 */
  goBack(): void {
    const entry = this.state.back.at(-1)
    if (entry === undefined) return
    this.store.update(s => ({
      ...s,
      page: entry.page,
      taskDialog: entry.taskDialog,
      projectPane: entry.projectPane,
      focusMonth: entry.focusMonth,
      highlightEntry: null,
      sideCollapsed: entry.sideCollapsed,
      back: s.back.slice(0, -1),
    }))
    const task = entry.taskDialog ?? (entry.projectPane?.kind === 'task' ? entry.projectPane : null)
    this.reportContext(entry.page, task === null ? contextOf(entry.page) : { kind: 'task', id: task.id })
    if (typeof document === 'undefined') return
    // 页面数据是异步读的，控件可能晚一点才出现：隔几次再找，找到就停。
    let tries = 0
    const restore = (): void => {
      if (this.disposed) return
      const keep = new Map(entry.scroll)
      document.querySelectorAll<HTMLElement>('[data-keep-scroll], .db-page-scroll').forEach((element, index) => {
        const top = keep.get(element.dataset.keepScroll ?? `#${index}`)
        if (top !== undefined) element.scrollTop = top
      })
      const key = entry.focusKey
      const target = key === null
        ? null
        : ([...document.querySelectorAll<HTMLElement>('[data-fk]')].find(element => element.dataset.fk === key) ?? document.getElementById(key))
      if (target !== null) {
        target.focus({ preventScroll: true })
        return
      }
      tries += 1
      if (tries < 4) setTimeout(restore, tries * 100)
    }
    setTimeout(restore, 0)
  }

  /**
   * 登记退出前的补存（返回注销函数）。主进程收尾时发 ui.flushEdits：自动保存要等停止输入 800ms 或失焦，退出两样都等不到，
   * 登记过的补存全部执行、写完后回 ui.editsFlushed，主进程才往下关数据库（红线 1，审查 #8）。
   */
  registerFlush(flush: () => Promise<void>): () => void {
    this.editFlushes.add(flush)
    return () => {
      this.editFlushes.delete(flush)
    }
  }

  private async flushEdits(): Promise<void> {
    // 一处失败（各自已经显示原因）不挡别处，也不挡回执：主进程有超时，但没必要让它干等。
    await Promise.allSettled([...this.editFlushes].map(async (flush) => {
      await flush()
    }))
    await this.api.call('ui.editsFlushed', {})
  }

  /** 卸载后没存上的长文本：记下（key 是对象和字段，例如 task:<id>:description）、取出、存上后去掉。 */
  keepUnsaved(key: string, text: string, error: ErrorInfo): void {
    this.unsaved.set(key, { text, error })
  }

  unsavedDraft(key: string): { text: string; error: ErrorInfo } | undefined {
    return this.unsaved.get(key)
  }

  clearUnsaved(key: string): void {
    this.unsaved.delete(key)
  }

  /** 周视图、月视图挂载时登记快速新建，卸载时传 null。 */
  setQuickNew(handler: (() => void) | null): void {
    this.quickNew = handler
  }

  /** 专注页挂载时登记开始计时（空闲、计时台上选的目标），卸载时传 null。 */
  setFocusStart(handler: (() => void) | null): void {
    this.focusStart = handler
  }

  /** 页面切换时上报当前上下文（R-02 第三级归属）。上报失败不影响界面。 */
  private reportContext(page: UiPage, context = contextOf(page)): void {
    run(this.api.call('ui.context', { context, page }), () => {})
  }

  today(): LocalDate {
    return localDateOf(this.now(), this.state.tz)
  }

  /** 当前页面的日历日期（「今天」页、周视图、月视图；其他页面取今天）。 */
  calendarDate(): LocalDate {
    const { page } = this.state
    if ((page.name === 'home' || page.name === 'week' || page.name === 'month') && page.date !== undefined) return page.date
    return this.today()
  }

  setContextLabel(context: UiContext, label: string, archived = false): void {
    const key = contextKey(context)
    if (key === null) return
    this.store.update((s) => {
      if (context?.kind === 'task' && s.taskDialog?.id === context.id) {
        return s.taskDialog.label === label ? s : { ...s, taskDialog: { id: context.id, label } }
      }
      // 详情栏里的任务：名字记在栏的状态上，不顶掉项目页自己的名字（⌘⇧N 在栏关掉以后还要用项目名）。
      if (context?.kind === 'task' && s.projectPane?.kind === 'task' && s.projectPane.id === context.id) {
        return s.projectPane.label === label ? s : { ...s, projectPane: { ...s.projectPane, label } }
      }
      if (s.contextLabel?.key === key && s.contextLabel.label === label && (s.contextLabel.archived ?? false) === archived) return s
      return { ...s, contextLabel: archived ? { key, label, archived } : { key, label } }
    })
  }

  /** 项目页上报的项目是否已归档（页面还没上报时按未归档算）。 */
  private projectPageArchived(id: Id): boolean {
    const label = this.state.contextLabel
    return label?.key === `project:${id}` && label.archived === true
  }

  selectTodo(id: Id | null): void {
    this.store.update(s => ({ ...s, selectedTodo: id }))
  }

  /** 搜索页的状态：合并一部分字段。 */
  patchSearch(patch: Partial<SearchPageState>): void {
    this.store.update(s => ({ ...s, search: { ...s.search, ...patch } }))
  }

  /** 换一次搜索：关键词换成 text，过滤复位（从快速查找、别的页面进搜索页）。 */
  resetSearch(text: string, applied: string | null = text): void {
    this.store.update(s => ({ ...s, search: { ...initialSearch(), text, applied } }))
  }

  /**
   * 搜索页里改了关键词、查询真正发出时：把当前页的 query 换成这个词并上报，主进程记下的「上次页面」才是最后一次的词。
   * applied 同步设成它，SearchPage 进页的 useLayoutEffect 不会把它当成新词去重置过滤。只换当前页，不压返回栈。
   */
  recordSearchQuery(text: string): void {
    const { page } = this.state
    if (page.name !== 'search' || page.query === text) return
    const next: UiPage = { name: 'search', query: text }
    this.store.update(s => ({ ...s, page: next, search: { ...s.search, applied: text } }))
    this.reportContext(next)
  }

  patchFocusMonth(patch: Partial<FocusMonthView>): void {
    this.store.update(s => ({ ...s, focusMonth: { ...s.focusMonth, ...patch } }))
  }

  /**
   * 高亮一条记录（搜索结果打开记录后）。要在目的地页面落定之后调（navigate、jump 会清它）；
   * 记录在项目页时间线上时顺手把时间线栏展开。
   */
  highlightEntryRow(id: Id | null, openTimeline = false): void {
    this.store.update(s => ({ ...s, highlightEntry: id, sideCollapsed: openTimeline ? false : s.sideCollapsed }))
  }

  toggleSide(): void {
    const collapsed = !this.state.sideCollapsed
    writeTimelineOpen(!collapsed)
    // 高亮跟着清掉：不然重开时那一行重新挂载又会滚过去，时间线停不到「现在」
    this.store.update(s => ({ ...s, sideCollapsed: collapsed, highlightEntry: null }))
  }

  /**
   * 项目页运行中跨过 1080 断点：变紧凑时收起（否则默认展开的时间线立刻变成盖住正文的抽屉），不写存储；
   * 变宽时回到记下的选择。ProjectPage 在 compact 变化时调用。
   */
  fitSideToWindow(compact: boolean): void {
    const collapsed = compact || storedTimelineCollapsed()
    if (collapsed === this.state.sideCollapsed) return
    // 收起时清掉高亮，理由同 toggleSide；展开时不动：从搜索跳来的那一下可能正要滚过去
    this.store.update(s => ({ ...s, sideCollapsed: collapsed, highlightEntry: collapsed ? null : s.highlightEntry }))
  }

  /** 关掉待办栏的一次性说明气泡，之后不再出现。 */
  dismissTodoCoach(): void {
    writeLocalFlag(TODO_COACH_KEY)
    this.store.update(s => ({ ...s, todoCoachSeen: true }))
  }

  /**
   * 运行中跨过 1080 断点：变窄时收起（否则默认开着的待办栏立刻变成盖住网格的抽屉），不记；变宽时回到记下的选择。
   * 周视图在 narrow 变化时调用。
   */
  fitTodoToWindow(narrow: boolean): void {
    const open = !narrow && readStoredTodoOpen()
    if (open !== this.state.todoOpen) this.store.update(s => ({ ...s, todoOpen: open }))
  }

  /** 周视图的待办栏：不给 open 时翻转。 */
  toggleTodo(open?: boolean): void {
    const next = open ?? !this.state.todoOpen
    this.store.update(s => ({ ...s, todoOpen: next }))
    writeTodoOpen(next)
  }

  /** 复盘、规划页上有改了一半没保存的编辑框（useVersionHold 报上来的）：⌃⌥O 不把它带走。 */
  get editingVersion(): boolean {
    return this.versionHold !== null
  }

  // ───────────────────────────── 提示与确认 ─────────────────────────────

  toast(text: string, tone: 'info' | 'error' = 'info', action?: ToastAction): void {
    const toast: Omit<Toast, 'id' | 'at'> = action === undefined ? { text, tone } : { text, tone, action }
    this.pushToast(toast, tone === 'error' ? TOAST_MS.error : action === undefined ? TOAST_MS.info : TOAST_MS.action)
  }

  /** 只给读屏的一句话（Toast.quiet 的说明），几秒后去掉。 */
  private announceJob(text: string): void {
    this.pushToast({ text, tone: 'info', quiet: true, generation: true }, TOAST_MS.info)
  }

  private pushToast(content: Omit<Toast, 'id' | 'at'>, ms: number): void {
    const id = ++this.toastSeq
    // 最多 3 条（spec 4.14）：新的一条进来时最早的那条让位。
    this.store.update(s => ({ ...s, toasts: [...s.toasts.slice(-2), { ...content, id, at: this.now() }] }))
    const timer = setTimeout(() => {
      this.dismissToast(id)
    }, ms)
    this.toastTimers.set(id, timer)
  }

  /** prefix：先说做什么没成（「没有移动：{reason}」），文案里用 {reason} 放原因。 */
  toastError(error: unknown, prefix?: UiKey): void {
    const info = errorInfoOf(error)
    const reason = describeError(this.state.locale, info)
    this.toast(prefix === undefined ? reason : this.t(prefix, { reason }), 'error', this.errorAction(info))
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
    const { taskDialog, projectPane } = this.state
    // 项目页详情栏开着任务时和 Sheet 一样记到这个任务上（上报的上下文也是它）。
    const task = taskDialog ?? (projectPane?.kind === 'task' && this.state.page.name === 'project' ? projectPane : null)
    if (task !== null) {
      this.openComposer({ target: { kind: 'task', id: task.id }, label: task.label, allowChange: true })
      return
    }
    // 专注页有会话（计时中、暂停、待核对）时记到这个会话上，对话框里还能改（V0.1.2 notes 第 22 条）。
    const { current, page } = this.state
    if (page.name === 'focus' && current !== null) {
      this.openComposer({
        target: { kind: 'session', id: current.session.id },
        label: current.taskTitle === null
          ? sessionName(this.state.locale, null, current.session.focusTitle)
          : this.t('composer.sessionOf', { task: current.taskTitle }),
        allowChange: true,
      })
      return
    }
    const context = contextOf(this.state.page)
    const key = contextKey(context)
    if (context === null || key === null) {
      this.openComposer({ target: { kind: 'inbox' }, label: this.t('common.inbox'), allowChange: true })
      return
    }
    const known = this.state.contextLabel?.key === key ? this.state.contextLabel : null
    // 已归档的项目不能再挂记录（entries 服务按 R-02 报 target-invalid），退回收件箱，对话框里仍可改。
    if (context.kind === 'project' && known?.archived === true) {
      this.openComposer({ target: { kind: 'inbox' }, label: this.t('common.inbox'), allowChange: true })
      return
    }
    const label = known?.label ?? this.t('composer.currentPage')
    this.openComposer({ target: { kind: context.kind, id: context.id }, label, allowChange: true })
  }

  openTaskForm(request: TaskFormRequest): void {
    this.store.update(s => ({ ...s, taskForm: request }))
  }

  closeTaskForm(): void {
    this.store.update(s => ({ ...s, taskForm: null }))
  }

  openTaskDetails(id: Id, label: string): void {
    this.store.update(s => ({ ...s, taskDialog: { id, label } }))
    this.reportContext(this.state.page, { kind: 'task', id })
  }

  closeTaskDetails(id: Id): void {
    if (this.state.taskDialog?.id !== id) return
    this.store.update(s => ({ ...s, taskDialog: null, highlightEntry: null }))
    // 宽窗口的项目页上，Sheet 下面的详情栏里可能还开着另一个任务（从时间线等处叠开的 Sheet）：关掉 Sheet 后上下文回到栏里的任务，
    // 和 ⌘⇧N、⇧⌘S 作用的对象一致。
    const pane = this.state.projectPane
    this.reportContext(this.state.page, this.state.page.name === 'project' && pane?.kind === 'task' ? { kind: 'task', id: pane.id } : contextOf(this.state.page))
  }

  /** 在项目页的详情栏里打开任务或笔记（再点别的就换过去）。任务和 Sheet 一样上报为当前上下文，笔记不是上下文，退回项目。 */
  openProjectPane(pane: ProjectPane): void {
    this.store.update(s => ({ ...s, projectPane: pane }))
    this.reportContext(this.state.page, pane.kind === 'task' ? { kind: 'task', id: pane.id } : contextOf(this.state.page))
  }

  /** 关掉详情栏；给了 id 时只在栏里还是它时才关（栏里已经换成别的，就不关别人的）。 */
  closeProjectPane(id?: Id): void {
    const pane = this.state.projectPane
    if (pane === null || (id !== undefined && pane.id !== id)) return
    this.store.update(s => ({ ...s, projectPane: null }))
    // 上面还叠着任务 Sheet 时上下文仍是 Sheet 里的任务（窗口变窄、栏收起时会这样）。
    const sheet = this.state.taskDialog
    if (pane.kind === 'task') this.reportContext(this.state.page, sheet === null ? contextOf(this.state.page) : { kind: 'task', id: sheet.id })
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

  openSessionRecord(id: Id, title: string): void {
    this.store.update(s => ({ ...s, sessionRecord: { id, title } }))
  }

  closeSessionRecord(): void {
    this.store.update(s => ({ ...s, sessionRecord: null }))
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
      if (!result.saved) this.toastError(new ApiError({ code: 'daybook/prefs/write-failed' }))
      return result.saved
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
    if (params.retryOf !== undefined) start.retryOf = params.retryOf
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
   * 错误另有提示，下次还会再问一次。message 换掉默认的说明：和 Agent 商量时发的是说的话和它自己读的内容，不是选好的材料。
   */
  async ensureAiNotice(host: HostView, message?: string): Promise<boolean> {
    if (!this.needsAiNotice()) return true
    // 可能刚在小窗里答应过，那边改的偏好不通知主窗口
    await this.refreshPrefs()
    if (!this.needsAiNotice()) return true
    const choice = await this.confirm({
      title: this.t('aiNotice.title'),
      message: message ?? this.t('aiNotice.message', { profile: host.profile, model: modelName((key, vars) => this.t(key, vars), host) }),
      buttons: [{ id: 'cancel', label: this.t('common.cancel') }, { id: 'continue', label: this.t('aiNotice.continue'), tone: 'primary' }],
      defaultButton: 'continue',
      cancelButton: 'cancel',
    })
    if (choice !== 'continue') return false
    await this.updatePrefs({ aiNoticeAcknowledged: true })
    return true
  }

  /** 还没确认过第一次使用的说明：抽屉里先换成说明那一屏（AiNotice），没有抽屉的地方仍走 ensureAiNotice 的确认框。 */
  needsAiNotice(): boolean {
    return this.state.prefs?.aiNoticeAcknowledged !== true
  }

  /** 用户在说明那一屏点了「知道了，继续」：记进偏好。偏好写不进去时照样继续，错误另有提示（同 ensureAiNotice）。 */
  async acknowledgeAiNotice(): Promise<void> {
    await this.updatePrefs({ aiNoticeAcknowledged: true })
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
    this.toast(this.t(pluralUiKey(this.state.locale, 'proposals.arrivedToast', count), { count }), 'info', {
      label: this.t('proposals.view'),
      run: () => {
        this.navigate({ name: 'proposals', tab: 'pending' })
      },
    })
  }

  // ───────────────────────────── 复盘与规划的生成任务（design-spec 10.7、10.8） ─────────────────────────────

  /** 新建复盘、重新生成（复盘页、项目页「生成复盘」）。没有已认证的 Host 时同「和教练聊」：说明 dsh 没有运行、怎样启动（4.8）。 */
  openReviewComposer(request: Partial<Omit<ReviewComposerRequest, 'seq'>> = {}): void {
    if ((this.state.status?.hosts.length ?? 0) === 0) {
      run(this.showDshUnavailable())
      return
    }
    this.composerSeq += 1
    const composer: ReviewComposerRequest = {
      seq: this.composerSeq,
      scope: request.scope ?? null,
      reviewId: request.reviewId ?? null,
      label: request.label ?? null,
      exclusions: request.exclusions ?? [],
      excludeTypes: request.excludeTypes ?? [],
      truncate: request.truncate ?? false,
      jobId: request.jobId ?? null,
    }
    this.store.update(s => ({ ...s, reviewComposer: composer }))
  }

  /**
   * 复盘列表、复盘页上失败、取消了的复盘任务点「重试」（V-02：从不自动重试）：重新打开面板，范围、排除项按那次发出时的预填，
   * 失败的那条显示在面板里；用户在面板里看过将发送的材料再发，发出后失败的那条由新的取代。
   * 不在这里原样再发一次：发出去的得是用户刚看过的预览（红线 4「发送前可见、可排除」），材料也可能已经变了（X-01 边界）。
   */
  reopenReviewJob(job: GenJob): void {
    if (job.origin?.kind !== 'review') return
    const { request, reviewId, label } = job.origin
    this.openReviewComposer({
      scope: request.scope,
      reviewId,
      label,
      exclusions: [...request.exclusions],
      excludeTypes: [...request.excludeTypes],
      truncate: request.truncate,
      jobId: job.jobId,
    })
  }

  /** 关掉面板（不取消面板里正在进行的生成）。传了 seq 时只关那一个。 */
  closeReviewComposer(seq: number | null = null): void {
    this.store.update((s) => {
      if (s.reviewComposer === null || (seq !== null && s.reviewComposer.seq !== seq)) return s
      return { ...s, reviewComposer: null }
    })
  }

  /** 面板发起了生成：记下它在显示哪个任务（完成时由面板跳到那份复盘，不另弹提示）。 */
  trackComposerJob(seq: number, jobId: string | null): void {
    this.store.update(s => (s.reviewComposer?.seq === seq ? { ...s, reviewComposer: { ...s.reviewComposer, jobId } } : s))
  }

  /**
   * 读主进程持有的生成任务（启动时、页面需要时），和这个窗口已有的合并。读不到时保持原样。
   * 看过的不放进表里：这个窗口记下的，和主进程说已经看过、结束了的（哪儿都不显示，只会让表越来越长）。
   */
  async refreshJobs(): Promise<void> {
    const revision = this.jobDataRevision
    try {
      const listed = await this.api.call('gen.jobs', {})
      if (revision !== this.jobDataRevision) return
      const views = listed.filter(view => !this.seenJobs.has(view.jobId) && !(view.seen && view.state !== 'streaming'))
      this.store.update(s => ({ ...s, jobs: mergeJobViews(s.jobs, views) }))
    } catch {
      // 读不到就只显示这个窗口自己知道的任务；生成本身由主进程持有，不受影响。
    }
  }

  /** 记下这个窗口发起的任务和它的来历；进度事件比请求的结果先到时任务已经在表里，只补上来历。 */
  private registerJob(jobId: string, origin: JobOrigin): void {
    // 请求的结果到之前它已经结束、在眼前完成并记为看过了：不再放回表里（不然会留下一条永远「进行中」的任务）。
    if (this.seenJobs.has(jobId)) return
    this.store.update((s) => {
      if (s.jobs.some(job => job.jobId === jobId)) {
        return { ...s, jobs: s.jobs.map(job => (job.jobId === jobId ? { ...job, origin } : job)) }
      }
      const job: GenJob = {
        jobId, kind: origin.kind, state: 'streaming', chars: 0, text: '', startedAt: this.now(), target: null, error: null, seen: false, origin, agent: null,
      }
      return { ...s, jobs: [...s.jobs, job] }
    })
  }

  /**
   * 生成复盘（design-spec 10.7）：主进程按当前数据重新收集材料、组装提示词、请选定的 Host 生成，任务由主进程持有。
   * 请求失败（dsh 不在线、没有模型、超出预算……）时抛出，由发起的地方说明原因。
   */
  async generateReview(params: { request: MaterialRequest; reviewId: Id | null; label: string; hostId: string }): Promise<string> {
    const call: AppParams<'reviews.generate'> = { ...params.request, hostId: params.hostId }
    if (params.reviewId !== null) call.reviewId = params.reviewId
    return await this.startGeneration(
      () => this.api.call('reviews.generate', call),
      { kind: 'review', reviewId: params.reviewId, request: params.request, label: params.label },
    )
  }

  /** 发出生成请求、登记任务的来历；回复前就结束的任务在登记后补处理（见 generating 的说明）。 */
  private async startGeneration(call: () => Promise<{ jobId: string }>, origin: JobOrigin): Promise<string> {
    this.generating += 1
    try {
      const { jobId } = await call()
      this.registerJob(jobId, origin)
      if (this.endedEarly.delete(jobId)) {
        const job = this.state.jobs.find(item => item.jobId === jobId)
        if (job !== undefined) this.onJobFinished(job, true)
      }
      return jobId
    } finally {
      this.generating -= 1
      // 回复前结束、但不是这次请求的任务（比如外部 Agent 的）：没有人会替它们登记，照常提示
      if (this.generating === 0) {
        for (const jobId of this.endedEarly) {
          const job = this.state.jobs.find(item => item.jobId === jobId)
          if (job !== undefined) this.onJobFinished(job, true)
        }
        this.endedEarly.clear()
      }
    }
  }

  /** 生成规划，或写了修改要求后为这份规划生成新版本（design-spec 10.8）。 */
  async generatePlan(params: {
    request: PlanRequest
    planId: Id | null
    note: string
    baseVersionId?: Id
    hostId: string
  }): Promise<string> {
    const call: AppParams<'plans.generate'> = { request: params.request, hostId: params.hostId }
    if (params.planId !== null) call.planId = params.planId
    if (params.note !== '') call.note = params.note
    if (params.baseVersionId !== undefined) call.baseVersionId = params.baseVersionId
    return await this.startGeneration(
      () => this.api.call('plans.generate', call),
      { kind: 'plan', planId: params.planId, request: params.request, note: params.note },
    )
  }

  /** 取消（V-02：取消后不保存）。取消的结果由主进程经 gen.progress 推回来。 */
  async cancelJob(job: GenJob): Promise<void> {
    if (job.kind === 'review') await this.api.call('reviews.cancel', { jobId: job.jobId })
    else await this.api.call('plans.cancel', { jobId: job.jobId })
  }

  /**
   * 用户看过了结束的任务（主进程据此丢掉保留的原文，design-spec 10.7），从表里去掉：看过的任务哪儿都不再显示，
   * 留着的话表和收到的原文会随每次生成一直变多（主窗口关闭只是隐藏、小程序常驻），每条进度事件还要过一遍整张表。
   */
  markJobSeen(jobId: string): void {
    this.pendingNotices.delete(jobId)
    // 已经记过的不再发（总控和页面可能都会在同一次完成时记一次）。
    if (this.seenJobs.has(jobId)) return
    this.seenJobs.add(jobId)
    this.store.update(s => (s.jobs.some(job => job.jobId === jobId) ? { ...s, jobs: s.jobs.filter(job => job.jobId !== jobId) } : s))
    run(this.api.call('gen.markSeen', { jobId }))
  }

  setVersionHold(target: { kind: JobKind; id: Id } | null): void {
    this.versionHold = target
  }

  /** 这个任务的结果落在有未保存编辑的那份复盘、规划上：新版本还没显示，由那个页面等用户切过去时再记为看过。 */
  jobHeldByEdits(job: GenJob): boolean {
    const hold = this.versionHold
    return hold !== null && hold.kind === job.kind && job.target?.id === hold.id
  }

  /** 关掉一个结束了的任务的提示（「关闭这条」、被新发起的一次取代）：同「看过了」。 */
  dismissJob(jobId: string): void {
    this.markJobSeen(jobId)
  }

  private onProgress(event: GenerationProgress): void {
    // 看过、关掉了的任务晚到的事件（重复的结束事件）：不放回表里，也不再提示一次。
    if (this.seenJobs.has(event.jobId)) return
    // 读状态、算新表、写回都在同一个同步调用里，中间不会插进别的更新。
    const result = applyProgress(this.state.jobs, event, this.now())
    if (result.job === null) return
    this.store.update(s => ({ ...s, jobs: result.jobs }))
    if (result.finished) this.onJobFinished(result.job)
  }

  /** 这个任务现在就显示在用户眼前（面板里、复盘列表上、对应的复盘页或规划页上）。 */
  private jobOnScreen(job: GenJob): boolean {
    if (this.state.reviewComposer?.jobId === job.jobId) return true
    const { page } = this.state
    if (job.kind === 'review') {
      if (page.name === 'reviews') return true
      if (page.name !== 'review') return false
      return (job.origin?.kind === 'review' && job.origin.reviewId === page.id) || job.target?.id === page.id
    }
    if (page.name !== 'plan') return false
    const planId = job.origin?.kind === 'plan' ? job.origin.planId : null
    return (page.id ?? null) === planId || (page.id !== undefined && job.target?.id === page.id)
  }

  /**
   * 任务结束（design-spec 10.7「完成时用户不在复盘页，就给一条非打断提示」，A-03）：
   * - 面板里显示的由面板处理（完成后跳到那份复盘，失败留在面板里说明原因、可以重试）；
   * - 用户正在看对应的页面：完成的直接显示（规划页上新建的跳到那份规划），失败的留在页面上；
   * - 用户在别处：右下角一条几秒后消失的提示，点开到对应的页面；主窗口隐藏着时等再显示时补上。
   * 用户自己取消的不另行提示。失败、取消的卡片留在用户眼前，卡片的状态区会让读屏读出结果（GenerationStatus.tsx）；
   * 完成后卡片随即不显示的（换成了结果），只给读屏一句不显示的提示。
   */
  private onJobFinished(job: GenJob, replay = false): void {
    if (!replay) {
      this.bump([job.kind === 'review' ? 'reviews' : 'plans'])
      // 有 generate 在途、这个任务还没登记来历：先放着，等回复到了登记之后再处理（见 generating）
      if (this.generating > 0 && job.origin === null) {
        this.endedEarly.add(job.jobId)
        return
      }
    }
    if (job.state === 'cancelled') return
    // 补处理（replay）时面板还没记下 jobId（回复刚到、trackComposerJob 在后面）：面板开着的复盘生成都是它发起的，由它显示结果
    const inComposer = this.state.reviewComposer?.jobId === job.jobId
      || (replay && job.kind === 'review' && job.origin !== null && this.state.reviewComposer !== null && this.state.reviewComposer.jobId === null)
    if (inComposer || this.jobOnScreen(job)) {
      if (job.state !== 'done' || job.target === null) return
      const { page } = this.state
      // 复盘列表上留着「已生成 · 查看」（卡片的状态区读屏会读出来），用户点了才算看过。
      if (!inComposer && page.name === 'reviews') return
      // 页面上有未保存的编辑时新版本不换上去（useVersionHold）：不记为看过，读屏听到的也是页面上写的那句。
      const held = this.jobHeldByEdits(job)
      // 面板跳到那份复盘、记为看过由面板自己做；规划页上新建的跳到那份规划；复盘页、规划页直接换成新版本。
      if (!inComposer) {
        if (job.kind === 'plan' && page.name === 'plan' && page.id === undefined) this.navigate({ name: 'plan', id: job.target.id })
        if (!held) this.markJobSeen(job.jobId)
      }
      if (held) this.announceJob(this.t('review.versionHeld'))
      else this.announceJob(job.kind === 'review' ? this.t('job.notice.reviewDone') : this.t('job.notice.planDone'))
      return
    }
    if (this.visible()) this.noticeJob(job)
    else this.pendingNotices.add(job.jobId)
  }

  private flushNotices(): void {
    const ids = [...this.pendingNotices]
    this.pendingNotices.clear()
    for (const id of ids) {
      const job = this.state.jobs.find(item => item.jobId === id)
      if (job !== undefined && !job.seen && isTerminal(job.state) && !this.jobOnScreen(job)) this.noticeJob(job)
    }
  }

  /** 生成任务结束后在哪个页面上看：完成的看那份复盘、规划；失败的看发起的地方（那份复盘、规划，或复盘列表、规划页）。 */
  jobPage(job: GenJob): UiPage {
    if (job.state === 'done' && job.target !== null) return job.kind === 'review' ? { name: 'review', id: job.target.id } : { name: 'plan', id: job.target.id }
    if (job.kind === 'review') {
      const reviewId = job.origin?.kind === 'review' ? job.origin.reviewId : null
      return reviewId === null ? { name: 'reviews' } : { name: 'review', id: reviewId }
    }
    const planId = job.origin?.kind === 'plan' ? job.origin.planId : null
    return planId === null ? { name: 'plan' } : { name: 'plan', id: planId }
  }

  private noticeJob(job: GenJob): void {
    const review = job.kind === 'review'
    let text: string
    if (job.state === 'done') text = review ? this.t('job.notice.reviewDone') : this.t('job.notice.planDone')
    else {
      const reason = job.state === 'parse-failed'
        ? describeError(this.state.locale, { code: review ? 'daybook/review/parse-failed' : 'daybook/plan/parse-failed' })
        : describeError(this.state.locale, job.error ?? { code: 'daybook/llm/failed' })
      text = review ? this.t('job.notice.reviewFailed', { reason }) : this.t('job.notice.planFailed', { reason })
    }
    const action = {
      label: this.t('job.notice.view'),
      run: () => {
        this.navigate(this.jobPage(job))
        if (job.state === 'done') this.markJobSeen(job.jobId)
      },
    }
    const done = job.state === 'done'
    this.pushToast({ text, tone: done ? 'info' : 'error', action, generation: true }, done ? TOAST_MS.action : TOAST_MS.error)
  }

  // ───────────────────────────── 工作会话（R-01） ─────────────────────────────

  async startSession(taskId?: Id, blockId?: Id, focusItemId?: Id): Promise<void> {
    const params: AppParams<'sessions.start'> = {}
    if (taskId !== undefined) params.taskId = taskId
    if (blockId !== undefined) params.blockId = blockId
    if (focusItemId !== undefined) params.focusItemId = focusItemId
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
      const task = sessionName(this.state.locale, current?.taskTitle ?? null, current?.session.focusTitle)
      if (current?.session.reconcilePending === true) {
        // 待核对的会话不能直接结束（各选项都以最后活动时间为准，9.7）：先核对，再开始新的。
        const next = await this.confirm({
          title: this.t('session.pendingOpen.title'),
          message: this.t('session.pendingOpen.message', { task }),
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
        message: this.t('session.alreadyOpen.message', { task }),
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
    const current = this.state.current
    this.toast(this.t('session.started', { task: sessionName(this.state.locale, current?.taskTitle ?? null, current?.session.focusTitle) }))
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
    this.afterSessionEnded(id)
  }

  /** 菜单栏操作的结果（主进程先叫出主窗口再送来，app-api 的 ui.notice）。 */
  private onNotice(notice: AppEvents['ui.notice']): void {
    if (notice.kind === 'dsh-offline') {
      this.toast(this.t('ai.dshNotRunning'))
    } else if (notice.kind === 'error') {
      this.toast(describeError(this.state.locale, notice.error), 'error', this.errorAction(notice.error))
    } else {
      // 从菜单栏结束的会话：主进程只在设置开着时才送，和主窗口里结束时同一个输入框
      this.afterSessionEnded(notice.sessionId)
    }
  }

  private afterSessionEnded(id: Id): void {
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
      await this.toggleCurrent()
      return
    }
    // 已完成的任务不开始专注（和 Sheet、任务行上不出现「开始专注」一致），提示先改回待办。
    try {
      const detail = await this.api.call('tasks.detail', { id: taskId })
      if (detail.item.task.status === 'done') {
        this.toast(this.t('session.startDone'))
        return
      }
    } catch {
      // 读不到就交给 startSession 去报具体的错
    }
    await this.startSession(taskId)
  }

  /** 暂停或继续当前会话；待核对的先去核对。专注页、侧栏会话卡上的 ⇧⌘S 也走这里。 */
  private async toggleCurrent(): Promise<void> {
    const current = this.state.current
    if (current === null) return
    if (current.session.reconcilePending) {
      await this.openReconcile()
      return
    }
    if (current.session.status === 'running') await this.pauseSession(current.session.id)
    else await this.resumeSession(current.session.id)
  }

  // ───────────────────────────── 快捷键（design-spec 9.9） ─────────────────────────────

  /**
   * 主窗口的按键处理（spec 4.17、4.22）。任务详情（Sheet）开着时只认计时和记一条，⌘N 给一句说明；别的对话框、页面抽屉自己处理按键。
   * 菜单、浮层开着时全局快捷键都不响应；侧栏的快速查找（.db-finder）不拦人，由搜索框在这些快捷键前把它关掉。
   */
  handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || isComposingKey(event)) return
    const { page, taskDialog, platform } = this.state
    const command = matchMainCommand(event, platform)
    // Esc 一次退一层：对话框、浮层、正在改的格子、正拖着的块自己先接；然后是聚光，最后才是先放着
    if (event.key === 'Escape' && !isHolding() && document.querySelector('.db-popover, [role="menu"], [aria-modal="true"], [data-tk-edit]') === null) {
      const { spotlight, openId, floatOpen } = agentStore.getState()
      if (spotlight !== null || (openId !== null && (page.name === 'home' || floatOpen))) {
        event.preventDefault()
        if (spotlight !== null) closeSpotlight()
        else park()
        return
      }
    }
    // 光标在日历、清单上时 ⌘↩ 也认，和在眼前的输入框里按一样；在别的格子里打字时不认，按住不放的重复按键不理
    if (matchesShortcut(event, TALK_SHORTCUTS.send, platform) && document.querySelector('.db-popover, [aria-modal="true"]') === null) {
      if (isEditableTarget(event.target) || (page.name !== 'home' && !agentStore.getState().floatOpen)) return
      event.preventDefault()
      if (!event.repeat) commitVisible()
      return
    }
    if (command === null) return
    // ⌘J 在哪都能用：浮层、任务详情开着时把那一件带进去，所以排在下面几个早退之前
    if (command === 'say') {
      event.preventDefault()
      summon(this)
      return
    }
    const top = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')).at(-1)
    if (top !== undefined) {
      if (taskDialog === null || !top.classList.contains('db-task-dialog')) return
      if (command === 'newTask') {
        event.preventDefault()
        this.toast(this.t('shell.newInTask', {
          newEntry: formatShortcut(MAIN_SHORTCUTS.newEntry, this.state.platform),
          newTask: formatShortcut(MAIN_SHORTCUTS.newTask, this.state.platform),
        }))
        return
      }
      if (command !== 'toggleTimer' && command !== 'newEntry') return
    }
    if (document.querySelector('.db-popover:not(.db-finder), [role="menu"]') !== null) return
    if (command === 'back') {
      if (this.state.back.length === 0) return
      event.preventDefault()
      this.goBack()
      return
    }
    if (command === 'undo') {
      // 在对话、收尾里做成的事，输入框还没打过字时归它，打过就归文字；和手动操作的撤销按先后，先撤最近的一件
      const did = lastDid()
      const { target } = event
      const empty = did !== null && target instanceof HTMLTextAreaElement && target.closest('.db-tk-composer') !== null && target.value === ''
      if (isEditableTarget(target) && !empty) return
      const toast = this.state.toasts.filter(item => item.action?.undo === true).at(-1)
      if (did !== null && (toast === undefined || toast.at < did.at)) {
        event.preventDefault()
        run(did.undo())
        return
      }
      if (toast === undefined) return
      event.preventDefault()
      this.dismissToast(toast.id)
      toast.action?.run()
      return
    }
    const calendar = page.name === 'week' || page.name === 'month' || page.name === 'home'
    // 「今天」页的焦点平时就停在输入框里，也要能翻日子
    const typing = isEditableTarget(event.target) && !(event.target instanceof HTMLElement && event.target.closest('.db-tk-composer') !== null)
    switch (command) {
      case 'search':
        event.preventDefault()
        this.store.update(s => ({ ...s, searchFocus: s.searchFocus + 1 }))
        return
      case 'newTask':
        event.preventDefault()
        this.closeCompactTodo()
        if (calendar && this.quickNew !== null) {
          this.quickNew()
          return
        }
        this.openTaskForm({
          // 已归档的项目页不预填项目（主进程会拒绝归档项目里的新任务）。
          projectId: page.name === 'project' && !this.projectPageArchived(page.id) ? page.id : null,
          selectAfterCreate: page.name === 'week',
        })
        return
      case 'toggleTodo':
        if (page.name !== 'week') return
        event.preventDefault()
        this.toggleTodo()
        return
      case 'dayView':
        event.preventDefault()
        this.navigate({ name: 'home' }, { keepBack: true })
        return
      case 'threeDayView':
      case 'weekView':
        event.preventDefault()
        this.closeCompactTodo()
        if (command === 'weekView') this.navigate({ name: 'week', date: this.calendarDate() }, { keepBack: true })
        else if (page.name !== 'week' || page.days !== 3) {
          this.navigate(enterThreeDays(this.calendarDate(), this.today(), this.state.prefs?.weekStart ?? 1), { keepBack: true })
        }
        // ⌘1、⌘3 落到时间格（spec 4.22），不掉到 body。
        setTimeout(() => {
          document.querySelector<HTMLElement>('.db-week-scroll')?.focus({ preventScroll: true })
        }, 0)
        return
      case 'monthView':
        event.preventDefault()
        this.closeCompactTodo()
        this.navigate({ name: 'month', date: this.calendarDate() }, { keepBack: true })
        // ⌘2 落到月视图网格里当前那一格（spec 4.22），方向键马上能用。
        setTimeout(() => {
          document.querySelector<HTMLElement>('.db-month-grid [tabindex="0"]')?.focus({ preventScroll: true })
        }, 0)
        return
      case 'prev':
      case 'next': {
        if (!calendar || typing) return
        event.preventDefault()
        const step = command === 'prev' ? -1 : 1
        const date = this.calendarDate()
        if (page.name === 'home') {
          this.navigate(homeOf(addDays(date, step), this.today()), { keepBack: true })
          return
        }
        if (page.name === 'week' && page.days === 3) this.navigate(threeDayPage(addDays(date, step * 3), this.today()), { keepBack: true })
        else if (page.name === 'week') this.navigate({ name: 'week', date: addDays(date, step * 7) }, { keepBack: true })
        else this.navigate({ name: 'month', date: addMonths(date, step) }, { keepBack: true })
        return
      }
      case 'today':
        if (typing) return
        event.preventDefault()
        // 周、月视图回到今天那一段；别的页面到「今天」
        if (page.name !== 'week' && page.name !== 'month') {
          this.navigate({ name: 'home' }, { keepBack: true })
          return
        }
        this.navigate(
          page.name === 'week' && page.days === 3 ? { name: 'week', days: 3 } : { name: page.name === 'week' ? 'week' : 'month' },
          { keepBack: true },
        )
        return
      case 'toggleTimer': {
        const pane = this.state.projectPane
        const id = taskDialog?.id ?? (page.name === 'task' ? page.id : null) ?? (page.name === 'project' && pane?.kind === 'task' ? pane.id : null)
        if (id !== null) {
          event.preventDefault()
          run(this.toggleTimer(id))
          return
        }
        // 没有任务上下文：专注页的按钮和侧栏会话卡都标着这个快捷键，对当前会话生效；
        // 没有会话时只有专注页能开始（按计时台上选的目标），别的页面不凭空开始一段专注。
        if (this.state.current !== null) {
          event.preventDefault()
          run(this.toggleCurrent())
        } else if (page.name === 'focus' && this.focusStart !== null) {
          event.preventDefault()
          this.focusStart()
        }
        return
      }
      case 'newEntry':
        event.preventDefault()
        this.closeCompactTodo()
        this.openComposerForPage()
        return
      default:
        return
    }
  }

  /**
   * 紧凑档（窗口宽 < 1080）的待办栏是盖在网格上的抽屉：⌘1 ⌘2 ⌘N ⇧⌘N 先把它关掉再照常执行（spec 4.22），
   * 不然新开的浮层和抽屉叠在一起、网格仍不可达。断点和 screens.css、useNarrowWindow 的 1079px 一致。
   */
  private closeCompactTodo(): void {
    if (this.state.todoOpen && isNarrowWindow()) this.toggleTodo(false)
  }
}
