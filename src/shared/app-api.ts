// 渲染进程 ↔ 小程序主进程的接口表（design-spec 8.2）。预加载脚本只转发这里列出的方法和事件，
// 主进程核对来源窗口、校验参数后调用领域服务。改这张表要同时改预加载、主进程分发和界面。

import type { ErrorInfo } from './errors.ts'
import type {
  AppStatus, BlockCheck, BlockDetail, BlockDraft, CalendarData, ConfirmItem, ConfirmOutcome, ConversationDetail,
  ConversationMode, CurrentSession, DataKind, Entry, EntryTarget, EntryView, Id, LocalDate, MaterialPreview,
  MaterialRequest, PlanDetail, PlanRequest, PlanSummary, Prefs, Project, ProjectDetail, ProposalFields, ProposalView,
  ReconcileInfo, ReconcileOption, ReviewDetail, ReviewSection, ReviewSummary, Scope, SearchQuery, SearchResult,
  ShortcutStatus, TargetLabel, Task, TaskDetail, TaskListItem, TaskStatus, TimeBlock, UiContext, UiPage, WorkSession,
} from './types.ts'

type Empty = Record<string, never>

/** 快速记录小窗的状态（每次呼出时读取）。 */
export interface CaptureState {
  draft: { text: string; target: EntryTarget | null; clientRequestId: string }
  /** 按 R-02 优先级算出的默认归属；用户在小窗里明确选过时 rule 为 explicit。 */
  target: TargetLabel
  hideAfterSave: boolean
}

/** 归属选择器的候选项。 */
export interface TargetOption {
  target: EntryTarget
  title: string
  projectName: string | null
}

export interface OpenDshResult {
  /** 小程序已经打开了地址或把 dsh 带到前台。 */
  opened: boolean
  /** 有在线页面且已切到目标。 */
  navigated: boolean
  /** dsh 离线时的说明文案键（界面显示怎样启动 dsh）。 */
  message?: string
}

export interface GenerationStarted {
  jobId: string
}

export interface DataInfo {
  dataDir: string
  dbPath: string
  launcherPath: string | null
  backupsDir: string
  logsDir: string
}

export interface AppApi {
  // 项目
  'projects.list': { params: { includeArchived?: boolean }; result: Project[] }
  'projects.get': { params: { id: Id }; result: ProjectDetail }
  'projects.create': { params: { name: string; intent?: string }; result: { project: Project; duplicateName: boolean } }
  'projects.update': { params: { id: Id; name?: string; intent?: string }; result: Project }
  'projects.archive': { params: { id: Id }; result: { project: Project; hiddenTaskCount: number } }
  'projects.unarchive': { params: { id: Id }; result: Project }
  // 任务
  'tasks.list': { params: { projectId?: Id | null; includeDone?: boolean; includeArchived?: boolean }; result: TaskListItem[] }
  'tasks.detail': { params: { id: Id }; result: TaskDetail }
  'tasks.create': { params: { title: string; projectId?: Id | null; description?: string; dueDate?: LocalDate | null; estimateMinutes?: number | null }; result: Task }
  'tasks.update': { params: { id: Id; title?: string; description?: string; dueDate?: LocalDate | null; estimateMinutes?: number | null }; result: Task }
  'tasks.setStatus': { params: { id: Id; status: TaskStatus }; result: Task }
  'tasks.archive': { params: { id: Id }; result: Task }
  'tasks.unarchive': { params: { id: Id }; result: Task }
  'tasks.move': { params: { id: Id; projectId: Id | null }; result: Task }
  // 时间块与日历
  'blocks.range': { params: { from: number; to: number }; result: CalendarData }
  'blocks.get': { params: { id: Id }; result: BlockDetail }
  'blocks.check': { params: { draft: BlockDraft; ignoreBlockId?: Id }; result: BlockCheck }
  'blocks.create': { params: { draft: BlockDraft; acceptOverlap: boolean }; result: TimeBlock }
  'blocks.update': { params: { id: Id; draft: BlockDraft; acceptOverlap: boolean }; result: TimeBlock }
  'blocks.remove': { params: { id: Id }; result: Empty }
  // 工作会话
  'sessions.current': { params: Empty; result: CurrentSession | null }
  'sessions.start': { params: { taskId: Id; blockId?: Id }; result: WorkSession }
  'sessions.pause': { params: { id: Id }; result: WorkSession }
  'sessions.resume': { params: { id: Id }; result: WorkSession }
  'sessions.end': { params: { id: Id }; result: WorkSession }
  'sessions.correct': { params: { id: Id; startAt?: number; endAt?: number; note?: string }; result: WorkSession }
  'sessions.remove': { params: { id: Id }; result: Empty }
  'sessions.pendingReconcile': { params: Empty; result: ReconcileInfo | null }
  'sessions.reconcile': { params: { id: Id; option: ReconcileOption; endAt?: number }; result: WorkSession }
  // 记录与收件箱
  'entries.create': { params: { body: string; target: EntryTarget; clientRequestId?: string }; result: Entry }
  'entries.update': { params: { id: Id; body: string }; result: Entry }
  'entries.reassign': { params: { id: Id; target: EntryTarget }; result: Entry }
  'entries.remove': { params: { id: Id }; result: { referencedBy: { conversations: number; reviews: number } } }
  'entries.get': { params: { id: Id }; result: EntryView }
  'entries.inbox': { params: Empty; result: EntryView[] }
  // 快速记录小窗
  'capture.state': { params: Empty; result: CaptureState }
  'capture.saveDraft': { params: { text: string; target: EntryTarget | null }; result: Empty }
  'capture.save': { params: { text: string; target: EntryTarget | null; clientRequestId: string }; result: { entry: Entry; label: TargetLabel } }
  'capture.targets': { params: { query: string }; result: TargetOption[] }
  // 搜索
  'search.query': { params: SearchQuery; result: SearchResult }
  // 范围、材料与对话
  'materials.preview': { params: MaterialRequest; result: MaterialPreview }
  'materials.restoreExclusions': { params: { scope: Scope }; result: Empty }
  'conversations.start': { params: MaterialRequest & { mode: ConversationMode; question: string; hostId?: string }; result: { conversationId: Id; sessionId: string } }
  'conversations.get': { params: { id: Id }; result: ConversationDetail }
  'conversations.remove': { params: { id: Id }; result: Empty }
  'conversations.openInDsh': { params: { id: Id }; result: OpenDshResult }
  // 复盘
  'reviews.list': { params: { projectId?: Id }; result: ReviewSummary[] }
  'reviews.get': { params: { id: Id; versionId?: Id }; result: ReviewDetail }
  'reviews.generate': { params: MaterialRequest & { reviewId?: Id; hostId?: string }; result: GenerationStarted }
  'reviews.cancel': { params: { jobId: string }; result: Empty }
  'reviews.editItem': { params: { versionId: Id; section: ReviewSection; index: number; text: string }; result: ReviewDetail }
  'reviews.save': { params: { id: Id }; result: ReviewDetail }
  'reviews.remove': { params: { id: Id }; result: Empty }
  'reviews.exportMarkdown': { params: { reviewIds?: Id[]; projectId?: Id }; result: { path: string | null } }
  'reviews.proposeNextStep': { params: { versionId: Id; index: number; as: 'task' | 'insight' }; result: ProposalView }
  // 规划
  'plans.preview': { params: { request: PlanRequest }; result: MaterialPreview }
  'plans.generate': { params: { request: PlanRequest; planId?: Id; note?: string; hostId?: string }; result: GenerationStarted }
  'plans.cancel': { params: { jobId: string }; result: Empty }
  'plans.get': { params: { id: Id; versionId?: Id }; result: PlanDetail }
  'plans.list': { params: Empty; result: PlanSummary[] }
  'plans.confirmSelected': { params: { versionId: Id; items: Array<{ kind: 'block' | 'newTask'; index: number; acceptOverlap?: boolean; startAt?: number; endAt?: number }> }; result: ConfirmOutcome[] }
  // 行动建议
  'proposals.list': { params: { tab: 'pending' | 'processed' }; result: ProposalView[] }
  'proposals.count': { params: Empty; result: { pending: number } }
  'proposals.edit': { params: { id: Id; data: ProposalFields; sourceIds?: Id[] }; result: ProposalView }
  'proposals.confirm': { params: { items: ConfirmItem[] }; result: ConfirmOutcome[] }
  'proposals.reject': { params: { ids: Id[] }; result: Empty }
  // 数据
  'data.info': { params: Empty; result: DataInfo }
  'data.export': { params: Empty; result: { path: string | null } }
  'data.restore': { params: Empty; result: { restored: boolean; backupPath: string | null } }
  'data.clear': { params: { confirmWord: string; resetPrefs: boolean; deleteRuntime: boolean }; result: Empty }
  'data.openFolder': { params: { which: 'data' | 'launcher' | 'backups' }; result: Empty }
  // 偏好
  'prefs.get': { params: Empty; result: Prefs }
  'prefs.update': { params: { patch: Partial<Omit<Prefs, 'version'>> }; result: { prefs: Prefs; shortcuts: ShortcutStatus[] } }
  // 应用与 dsh
  'app.status': { params: Empty; result: AppStatus }
  'app.selectHost': { params: { hostId: string }; result: Empty }
  'app.openDsh': { params: { target: 'app' | 'plugin-page' }; result: OpenDshResult }
  'app.restart': { params: Empty; result: Empty }
  'app.quit': { params: Empty; result: Empty }
  'ui.context': { params: { context: UiContext; page: UiPage }; result: Empty }
}

export type AppMethod = keyof AppApi
export type AppParams<M extends AppMethod> = AppApi[M]['params']
export type AppResult<M extends AppMethod> = AppApi[M]['result']

/** 主进程里一个方法的处理函数。 */
export type AppHandler<M extends AppMethod> = (params: AppParams<M>) => AppResult<M> | Promise<AppResult<M>>
/** 全部方法的处理函数；领域服务和主进程外壳各自提供其中一部分，组装时合并（design-spec 8.1）。 */
export type AppHandlers = { [M in AppMethod]: AppHandler<M> }
export type PartialAppHandlers = { [M in AppMethod]?: AppHandler<M> }

/** 预加载脚本的方法白名单。写成「方法名 → true」的对象，漏写或多写都过不了类型检查。 */
const METHOD_TABLE: Record<AppMethod, true> = {
  'projects.list': true, 'projects.get': true, 'projects.create': true, 'projects.update': true, 'projects.archive': true, 'projects.unarchive': true,
  'tasks.list': true, 'tasks.detail': true, 'tasks.create': true, 'tasks.update': true, 'tasks.setStatus': true, 'tasks.archive': true,
  'tasks.unarchive': true, 'tasks.move': true,
  'blocks.range': true, 'blocks.get': true, 'blocks.check': true, 'blocks.create': true, 'blocks.update': true, 'blocks.remove': true,
  'sessions.current': true, 'sessions.start': true, 'sessions.pause': true, 'sessions.resume': true, 'sessions.end': true,
  'sessions.correct': true, 'sessions.remove': true, 'sessions.pendingReconcile': true, 'sessions.reconcile': true,
  'entries.create': true, 'entries.update': true, 'entries.reassign': true, 'entries.remove': true, 'entries.get': true, 'entries.inbox': true,
  'capture.state': true, 'capture.saveDraft': true, 'capture.save': true, 'capture.targets': true,
  'search.query': true,
  'materials.preview': true, 'materials.restoreExclusions': true,
  'conversations.start': true, 'conversations.get': true, 'conversations.remove': true, 'conversations.openInDsh': true,
  'reviews.list': true, 'reviews.get': true, 'reviews.generate': true, 'reviews.cancel': true, 'reviews.editItem': true, 'reviews.save': true,
  'reviews.remove': true, 'reviews.exportMarkdown': true, 'reviews.proposeNextStep': true,
  'plans.preview': true, 'plans.generate': true, 'plans.cancel': true, 'plans.get': true, 'plans.list': true, 'plans.confirmSelected': true,
  'proposals.list': true, 'proposals.count': true, 'proposals.edit': true, 'proposals.confirm': true, 'proposals.reject': true,
  'data.info': true, 'data.export': true, 'data.restore': true, 'data.clear': true, 'data.openFolder': true,
  'prefs.get': true, 'prefs.update': true,
  'app.status': true, 'app.selectHost': true, 'app.openDsh': true, 'app.restart': true, 'app.quit': true,
  'ui.context': true,
}

export const APP_METHODS: readonly AppMethod[] = Object.keys(METHOD_TABLE) as AppMethod[]

export function isAppMethod(value: unknown): value is AppMethod {
  return typeof value === 'string' && Object.hasOwn(METHOD_TABLE, value)
}

/** 生成进度（复盘、规划）。 */
export type GenerationProgress =
  | { jobId: string; kind: 'review' | 'plan'; state: 'streaming'; chars: number; text: string }
  | { jobId: string; kind: 'review'; state: 'done'; reviewId: Id; versionId: Id }
  | { jobId: string; kind: 'plan'; state: 'done'; planId: Id; versionId: Id }
  | { jobId: string; kind: 'review' | 'plan'; state: 'parse-failed'; raw: string }
  | { jobId: string; kind: 'review' | 'plan'; state: 'error'; error: ErrorInfo }
  | { jobId: string; kind: 'review' | 'plan'; state: 'cancelled' }

/** 主进程推给渲染进程的事件。 */
export interface AppEvents {
  'data.changed': { kinds: DataKind[] }
  'app.status': AppStatus
  'gen.progress': GenerationProgress
  'ui.navigate': { page: UiPage }
  'capture.shown': Empty
  'reconcile.needed': ReconcileInfo
  'proposals.arrived': { count: number; origin: 'conversation' | 'review' | 'plan' }
  'autostart.ask': Empty
}

export type AppEvent = keyof AppEvents

const EVENT_TABLE: Record<AppEvent, true> = {
  'data.changed': true, 'app.status': true, 'gen.progress': true, 'ui.navigate': true, 'capture.shown': true,
  'reconcile.needed': true, 'proposals.arrived': true, 'autostart.ask': true,
}

export const APP_EVENTS: readonly AppEvent[] = Object.keys(EVENT_TABLE) as AppEvent[]

export function isAppEvent(value: unknown): value is AppEvent {
  return typeof value === 'string' && Object.hasOwn(EVENT_TABLE, value)
}

/** IPC 调用的结果：成功带值，失败带错误码。 */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: ErrorInfo }

/** 小窗自己的窗口操作（不经领域服务）。 */
export interface WindowOps {
  /** 隐藏快速记录小窗并交还焦点（design-spec 9.1）。 */
  hideCapture(): void
  /** 按内容高度调整小窗（3 到 10 行）。 */
  resizeCapture(height: number): void
  /** 打开主窗口并跳到某个页面。 */
  openMain(page?: UiPage): void
}

/** 预加载脚本暴露在 `window.daybook` 上的对象。 */
export interface DaybookBridge {
  call<M extends AppMethod>(method: M, params: AppParams<M>): Promise<IpcResult<AppResult<M>>>
  on<E extends AppEvent>(event: E, listener: (payload: AppEvents[E]) => void): () => void
  window: WindowOps
  /** 'main' 或 'capture'：渲染进程据此选根组件。 */
  view: 'main' | 'capture'
  platform: string
}
