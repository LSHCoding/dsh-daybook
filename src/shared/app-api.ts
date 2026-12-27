// 渲染进程 ↔ 小程序主进程的接口表（design-spec 8.2）。预加载脚本只转发这里列出的方法和事件，
// 主进程核对来源窗口、校验参数后调用领域服务。改这张表要同时改预加载、主进程分发和界面。

import type { ErrorInfo } from './errors.ts'
import type {
  RulesFileDetail, RulesInfo, Talk, TalkChat, TalkContext, TalkDay, TalkItemPatch, TalkOrigin, TalkUndone, TalkWrapAction,
} from './talk.ts'
import type {
  AppStatus, BlockCheck, BlockDetail, BlockDraft, CalendarData, CalendarFocusInterval, ConfirmItem, ConfirmOutcome, ConversationDetail,
  ConversationMode, CurrentSession, DataKind, Entry, EntryTarget, EntryView, Id, LocalDate, MaterialPreview,
  FocusHistoryCursor, FocusHistoryPage, FocusItem, FocusMonthDay, FocusOverview,
  MaterialRequest, McpPrefs, ModelCatalog, ModelPick, ModelUse,
  Note, PlanDetail, PlanItemEdit, PlanRequest, PlanSummary, Prefs, Project, ProjectDetail, ProjectFolder,
  ProjectTaskListItem,
  ProjectTaskView, ProposalFields, ProposalView,
  ReconcileInfo, ReconcileOption, ReviewDetail, ReviewSection, ReviewSummary, Scope, SearchQuery, SearchResult,
  ShortcutStatus, TargetLabel, Task, TaskDetail, TaskListItem, TaskRemoveInfo, TaskRemoveResult, TaskSchedule, TaskStatus, TimeBlock,
  UiContext, UiPage, WorkSession,
  ConversationSummary,
} from './types.ts'

type Empty = Record<string, never>

export type McpListenStatus = 'off' | 'listening' | 'port-in-use' | 'error'

export interface McpInfo extends McpPrefs {
  status: McpListenStatus
  /** 完整口令（设置页的接入片段用；界面默认遮住）。 */
  token: string
}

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
  /** 所属项目的 id 与颜色（选择器里画色点）；收件箱、没有项目的任务为 null。项目行指向它自己。 */
  projectId: Id | null
  projectColor: number | null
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

/** 会话详情（R-03：在会话详情里新增记录；改归属后原会话里不再显示）。 */
export interface SessionDetail {
  session: WorkSession
  taskTitle: string | null
  projectName: string | null
  entries: EntryView[]
}

/** 进行中或刚结束的生成任务（由主进程持有，和页面无关，design-spec 10.7）。 */
export interface GenerationJobView {
  jobId: string
  kind: 'review' | 'plan'
  state: 'streaming' | 'done' | 'parse-failed' | 'error' | 'cancelled'
  chars: number
  startedAt: number
  /** 外部 Agent（MCP）发起的任务带上它；界面据此说明这类任务只能由 Agent 重新发起，不是窗口重载造成的。 */
  agent?: import('./mcp.ts').McpAgent
  /** 完成后的目标：复盘或规划的 ID 与版本 ID。 */
  target?: { id: Id; versionId: Id }
  /** 解析失败时的原文，保留到用户看过为止。 */
  raw?: string
  error?: import('./errors.ts').ErrorInfo
  /** gen.markSeen 会把结束了的任务连同原文一起移除，所以列出来的都是还没看过的（恒为 false）。 */
  seen: boolean
}

export interface DataInfo {
  dataDir: string
  dbPath: string
  launcherPath: string | null
  backupsDir: string
  /** backups/ 下的文件数：全量清除的确认框要列出会一并删除多少份恢复前的自动备份（design-spec 11.3）。 */
  backupCount: number
  logsDir: string
}

export interface AppApi {
  // 项目
  'projects.list': { params: { includeArchived?: boolean }; result: Project[] }
  'projects.get': { params: { id: Id }; result: ProjectDetail }
  'projects.create': {
    params: { name: string; intent?: string; color?: number; folderId?: Id | null }
    result: { project: Project; duplicateName: boolean }
  }
  'projects.update': { params: { id: Id; name?: string; intent?: string; color?: number; folderId?: Id | null }; result: Project }
  'projects.archive': { params: { id: Id }; result: { project: Project; hiddenTaskCount: number } }
  'projects.unarchive': { params: { id: Id }; result: Project }
  'projects.listFolders': { params: Empty; result: ProjectFolder[] }
  'projects.createFolder': { params: { name: string }; result: ProjectFolder }
  'projects.renameFolder': { params: { id: Id; name: string }; result: ProjectFolder }
  'projects.deleteFolder': { params: { id: Id }; result: Empty }
  /** 新建日常块时预选的项目（默认「生活」；已归档或不在时为 null）。 */
  'projects.routineDefault': { params: Empty; result: { projectId: Id | null } }
  // 项目笔记（V0.1.5）：按更新时间倒序；归档项目的笔记只读（新建、修改、删除都报 daybook/project/archived），删除要界面先确认
  'notes.list': { params: { projectId: Id }; result: Note[] }
  'notes.get': { params: { id: Id }; result: Note }
  'notes.create': { params: { projectId: Id; title: string; body?: string }; result: Note }
  'notes.update': { params: { id: Id; title?: string; body?: string }; result: Note }
  'notes.remove': { params: { id: Id }; result: Empty }
  // 任务
  'tasks.list': { params: { projectId?: Id | null; includeDone?: boolean; includeArchived?: boolean }; result: TaskListItem[] }
  'tasks.forProjectView': { params: { view: ProjectTaskView }; result: ProjectTaskListItem[] }
  'tasks.detail': { params: { id: Id }; result: TaskDetail }
  'tasks.create': { params: { title: string; projectId?: Id | null; description?: string; dueDate?: LocalDate | null; dueTime?: string | null; estimateMinutes?: number | null; schedule?: TaskSchedule }; result: Task }
  'tasks.update': { params: { id: Id; title?: string; description?: string; dueDate?: LocalDate | null; dueTime?: string | null; estimateMinutes?: number | null }; result: Task }
  /** 有未结束的会话时完成任务：openSession 为 end 先结束会话再完成，keep 保留会话照常计时；不传时返回 daybook/task/session-open（T-02）。 */
  'tasks.setStatus': { params: { id: Id; status: TaskStatus; openSession?: 'end' | 'keep' }; result: Task }
  'tasks.archive': { params: { id: Id }; result: Task }
  'tasks.unarchive': { params: { id: Id }; result: Task }
  'tasks.move': { params: { id: Id; projectId: Id | null }; result: Task }
  /** 删除任务前的影响（只读）：确认框用。 */
  'tasks.removeInfo': { params: { id: Id }; result: TaskRemoveInfo }
  /** 删除任务（V0.1.1）：计划块、会话一起删，记录移到项目或收件箱；有未结束的会话时报 daybook/task/session-open。只有界面能调用。 */
  'tasks.remove': { params: { id: Id }; result: TaskRemoveResult }
  // 时间块与日历
  'blocks.range': { params: { from: number; to: number }; result: CalendarData }
  'blocks.get': { params: { id: Id }; result: BlockDetail }
  'blocks.check': { params: { draft: BlockDraft; ignoreBlockId?: Id }; result: BlockCheck }
  'blocks.create': { params: { draft: BlockDraft; acceptOverlap: boolean }; result: TimeBlock }
  /**
   * draft 只带要改的字段，没带的沿用块现在的值。expectedTimes：块现在的起止不是这两个值时报 daybook/block/changed（撤销移动用）。
   */
  'blocks.update': {
    params: { id: Id; draft: Partial<BlockDraft>; acceptOverlap: boolean; expectedTimes?: { startAt: number; endAt: number } }
    result: TimeBlock
  }
  'blocks.remove': { params: { id: Id }; result: Empty }
  // 工作会话
  'sessions.current': { params: Empty; result: CurrentSession | null }
  'sessions.range': { params: { from: number; to: number }; result: CalendarFocusInterval[] }
  'sessions.detail': { params: { id: Id }; result: SessionDetail }
  'sessions.start': { params: { taskId?: Id; blockId?: Id; focusItemId?: Id }; result: WorkSession }
  'sessions.pause': { params: { id: Id }; result: WorkSession }
  'sessions.resume': { params: { id: Id }; result: WorkSession }
  'sessions.end': { params: { id: Id }; result: WorkSession }
  'sessions.rename': { params: { id: Id; title: string }; result: WorkSession }
  /** 独立专注归到一个项目（null 为清空），会话里的记录跟着走；挂了任务的会话报 daybook/invalid-params。 */
  'sessions.setProject': { params: { id: Id; projectId: Id | null }; result: WorkSession }
  'sessions.correct': { params: { id: Id; startAt?: number; endAt?: number; note?: string }; result: WorkSession }
  /** 事后补记一段已结束的专注（任务、常用事项二选一或都不给 = 独立专注）；不改任务状态，不关联计划块。 */
  'sessions.add': { params: { taskId?: Id; focusItemId?: Id; startAt: number; endAt: number }; result: WorkSession }
  'sessions.remove': { params: { id: Id }; result: Empty }
  'sessions.pendingReconcile': { params: Empty; result: ReconcileInfo | null }
  'sessions.reconcile': { params: { id: Id; option: ReconcileOption; endAt?: number }; result: WorkSession }
  // 专注页
  'focus.listItems': { params: Empty; result: FocusItem[] }
  'focus.createItem': { params: { title: string }; result: FocusItem }
  'focus.removeItem': { params: { id: Id }; result: Empty }
  'focus.overview': { params: Empty; result: FocusOverview }
  'focus.history': { params: { before?: FocusHistoryCursor }; result: FocusHistoryPage }
  /** 月视图：month 是 YYYY-MM，返回这个月里有专注、完成的任务或想法的每一天（按日期升序）。 */
  'focus.month': { params: { month: string }; result: FocusMonthDay[] }
  // 记录与收件箱
  'entries.create': { params: { body: string; target: EntryTarget; clientRequestId?: string }; result: Entry }
  'entries.update': { params: { id: Id; body: string }; result: Entry }
  'entries.reassign': { params: { id: Id; target: EntryTarget }; result: Entry }
  'entries.remove': { params: { id: Id }; result: { referencedBy: { conversations: number; reviews: number } } }
  /** 删除确认框用：有多少对话记录、复盘用到了这条记录（口径见 entries.ts 的 countReferences；删除后它们显示「来源已删除」，不被改写）。 */
  'entries.references': { params: { id: Id }; result: { conversations: number; reviews: number } }
  'entries.get': { params: { id: Id }; result: EntryView }
  'entries.inbox': { params: Empty; result: EntryView[] }
  /** 侧栏收件箱数量：只给数量，不带记录正文。 */
  'entries.inboxCount': { params: Empty; result: number }
  // 快速记录小窗
  'capture.state': { params: Empty; result: CaptureState }
  'capture.draftFlushed': { params: Empty; result: Empty }
  /**
   * clientRequestId 是这份草稿所属的保存键（capture.state 给出的那个）。主进程拒绝（daybook/entry/request-reused）键与当前草稿不同、
   * 或键已经出现在 entries 里的草稿：保存之后晚到的草稿写入不能把已经保存的正文带回来（design-spec 7.6、审查 SEC-06）。
   */
  'capture.saveDraft': { params: { text: string; target: EntryTarget | null; clientRequestId: string }; result: Empty }
  /**
   * target 为 null 时按默认归属保存。shownDefault 是小窗上显示的默认归属（capture.state 的 target.target）：保存时算出的默认归属
   * 和它不同（会话结束或被删、任务被归档、刚开始了会话……）就报 daybook/entry/target-changed、不保存，界面重新读状态，
   * 用户看清「将保存到」再保存（R-02 边界：失效时提示重新选择，不默认落到收件箱）。
   */
  'capture.save': {
    params: { text: string; target: EntryTarget | null; clientRequestId: string; shownDefault?: EntryTarget }
    result: { entry: Entry; label: TargetLabel }
  }
  'capture.targets': { params: { query: string }; result: TargetOption[] }
  // 搜索
  'search.query': { params: SearchQuery; result: SearchResult }
  // 范围、材料与对话
  'materials.preview': { params: MaterialRequest; result: MaterialPreview }
  'materials.restoreExclusions': { params: { scope: Scope }; result: Empty }
  /**
   * retryOf：重试一条没开成、已经绑定了 dsh 会话的 starting 记录（10.3 第 7 步）。沿用那条记录和它的 dsh 会话（reuseSessionId），
   * 材料按这次的勾选重新收集；范围必须和那条记录相同，否则 daybook/invalid-params。
   */
  'conversations.start': {
    params: MaterialRequest & { mode: ConversationMode; question: string; hostId?: string; retryOf?: Id }
    result: { conversationId: Id; sessionId: string }
  }
  'conversations.get': { params: { id: Id }; result: ConversationDetail }
  /** 来源任务已删除、不属于任何项目的对话（收件箱页列出，审查 #39）。 */
  'conversations.orphaned': { params: Empty; result: ConversationSummary[] }
  /** rejectPending：同时拒绝它产生的待确认建议（需求覆盖审查 14）。 */
  'conversations.remove': { params: { id: Id; rejectPending: boolean }; result: Empty }
  /** 停止 / 恢复共享范围，以及是否允许工具读取对话开始后新增的材料（审查 SEC-08）。 */
  'conversations.setSharing': { params: { id: Id; sharing: boolean; includeNewMaterial?: boolean }; result: ConversationSummary }
  'conversations.openInDsh': { params: { id: Id }; result: OpenDshResult }
  // 复盘
  'reviews.list': { params: { projectId?: Id }; result: ReviewSummary[] }
  'reviews.get': { params: { id: Id; versionId?: Id }; result: ReviewDetail }
  'reviews.generate': { params: MaterialRequest & { reviewId?: Id; hostId?: string }; result: GenerationStarted }
  'reviews.cancel': { params: { jobId: string }; result: Empty }
  'reviews.editItem': { params: { versionId: Id; section: ReviewSection; index: number; text: string }; result: ReviewDetail }
  'reviews.save': { params: { id: Id }; result: ReviewDetail }
  'reviews.remove': { params: { id: Id; rejectPending: boolean }; result: Empty }
  'reviews.exportMarkdown': { params: { reviewIds?: Id[]; projectId?: Id; versionId?: Id }; result: { path: string | null } }
  'reviews.proposeNextStep': { params: { versionId: Id; index: number; as: 'task' | 'insight' }; result: { view: ProposalView; created: boolean } }
  // 规划
  'plans.preview': { params: { request: PlanRequest }; result: MaterialPreview }
  /**
   * 带 planId 和 note 时是「修改要求再生成」：提示词里带上 baseVersionId 那一版（应用了用户修改的）草案，不给时用规划的当前版本；
   * baseVersionId 必须属于这个规划。
   */
  'plans.generate': { params: { request: PlanRequest; planId?: Id; note?: string; baseVersionId?: Id; hostId?: string }; result: GenerationStarted }
  'plans.cancel': { params: { jobId: string }; result: Empty }
  'plans.get': { params: { id: Id; versionId?: Id }; result: PlanDetail }
  'plans.list': { params: Empty; result: PlanSummary[] }
  /** 修改草案里的一条（起止、任务、新任务的标题与项目），存进这一版，改后重新校验（需求覆盖审查 4）。 */
  'plans.editItem': { params: { versionId: Id; key: string; edit: PlanItemEdit }; result: PlanDetail }
  /** 结果和 proposals.confirm 一样：每条一个，按请求里的顺序。重叠没有选「仍然创建」的那条返回 daybook/proposal/needs-decision 和 overlaps。 */
  'plans.confirmSelected': { params: { versionId: Id; items: Array<{ kind: 'block' | 'newTask'; index: number; acceptOverlap?: boolean; onlyWithBlock?: boolean }> }; result: ConfirmOutcome[] }
  // 行动建议
  'proposals.list': { params: { tab: 'pending' | 'processed' }; result: ProposalView[] }
  'proposals.count': { params: Empty; result: { pending: number } }
  'proposals.edit': { params: { id: Id; data: ProposalFields; sourceIds?: Id[] }; result: ProposalView }
  'proposals.confirm': { params: { items: ConfirmItem[] }; result: ConfirmOutcome[] }
  'proposals.reject': { params: { ids: Id[] }; result: Empty }
  /** 拒绝某个对话（含未附加范围的 dsh 会话）产生的全部待确认建议（审查 SEC-13）。 */
  'proposals.rejectByConversation': { params: { conversationId: Id }; result: { rejected: number } }
  // 生成任务
  'gen.jobs': { params: Empty; result: GenerationJobView[] }
  'gen.markSeen': { params: { jobId: string }; result: Empty }
  // 数据
  'data.info': { params: Empty; result: DataInfo }
  'data.export': { params: Empty; result: { path: string | null } }
  'data.restore': { params: Empty; result: { restored: boolean; backupPath: string | null } }
  'data.clear': { params: { confirmWord: string; resetPrefs: boolean; deleteRuntime: boolean }; result: Empty }
  'data.openFolder': { params: { which: 'data' | 'launcher' | 'backups' }; result: Empty }
  // 偏好
  'prefs.get': { params: Empty; result: Prefs }
  /** 发送目标只能经 app.selectHost 改（要核对 Host 在线并同步选定的连接），patch 里不收 preferredProfile；选模型同理，经 models.pick。 */
  'prefs.update': { params: { patch: Partial<Omit<Prefs, 'version' | 'preferredProfile' | 'models'>> }; result: { prefs: Prefs; shortcuts: ShortcutStatus[]; saved: boolean } }
  /** 看过第一次使用 AI 的说明、答应了（N-03）。小窗不能改别的偏好，所以不走 prefs.update，单独一个。 */
  'prefs.ackAiNotice': { params: Empty; result: Empty }
  /** 当前发送目标能选的模型和已经选的（V0.1.9）：打开选模型的菜单时读。没有在线的发送目标时拒绝。 */
  'models.list': { params: Empty; result: ModelCatalog & { picks: Record<ModelUse, ModelPick> } }
  /** 选模型和推理强度，记在当前发送目标的 profile 下，下一次发送起用。它决定内容发给哪一家，只能由用户点，不开放给 MCP。 */
  'models.pick': { params: { use: ModelUse; pick: ModelPick }; result: Empty }
  // 外部 Agent（MCP，V0.1.4 第 8 节）：开关、端口、可见范围、写入方式经 prefs.update 改，这里只给监听状态和口令
  'mcp.info': { params: Empty; result: McpInfo }
  /** 重新生成口令：立即生效，旧口令马上失效。 */
  'mcp.rotateToken': { params: Empty; result: McpInfo }
  // 和内置 Agent 的对话（V0.1.9，shared/talk.ts）。除了 send、retry 交给模型的那部分，都由程序立刻办完；变化经 talk.event 推给所有窗口
  /** talkId 为 null 是在新框里说。返回的 talkId 是真正落到的那一段（新框里说「撤回」「第 2 条改成休息」会落到上一段）。 */
  'talk.send': { params: { talkId: Id | null; text: string; context?: TalkContext }; result: { talkId: Id } }
  /** 只记下：原话存成想法，不给 Agent，dsh 没开也行。 */
  'talk.note': { params: { text: string; context?: TalkContext }; result: { talkId: Id } }
  /**
   * 照当前预览写库。only 是只写这几条。wrote 为空、differs 为 true：写之前重查和你看到的不一样，没写，已经标出来等你再确认。
   * version 是界面上画着的那一版：点下去之前模型又交了一版、内容不一样，也按「和刚才不一样」处理，不写。
   * unseen 是它还没看的那几句（没回应、dsh 没开时点了写入）：已经从这一段里拿掉，界面放回输入框，别丢了。
   */
  'talk.write': { params: { talkId: Id; only?: number[]; version?: number }; result: { wrote: number[]; left: number[]; differs: boolean; unseen?: string } }
  'talk.edit': { params: { talkId: Id; n: number; patch: TalkItemPatch }; result: Talk }
  'talk.remove': { params: { talkId: Id; n: number }; result: Talk }
  'talk.restore': { params: { talkId: Id; n: number }; result: Talk }
  /** 点选项；结果可能落到另一段（「是哪一段」时）。 */
  'talk.choose': { params: { talkId: Id; optionId: string }; result: { talkId: Id } }
  /** 点「删掉」「开始专注」。 */
  'talk.offer': { params: { talkId: Id; offerId: string }; result: Talk }
  'talk.drop': { params: { talkId: Id }; result: Talk }
  /** 接着商量放着的一段，先重新核对；算了的、撤回的、过夜的变回能写。带 n 是把没写的那条重新提出来。 */
  'talk.reopen': { params: { talkId: Id; n?: number }; result: Talk }
  /** 停下；text 是还没回话的那几句，放回输入框。 */
  'talk.stop': { params: { talkId: Id }; result: { text: string } }
  'talk.retry': { params: { talkId: Id }; result: { talkId: Id } }
  /** 撤回写入的整段、其中一条，或者一个按钮（offerId）做的事。手改过的先列出来，带 force 再撤；看过之后又改了，带着 force 也会先把现在的列出来。 */
  'talk.undo': { params: { talkId: Id; n?: number; offerId?: string; force?: boolean }; result: TalkUndone }
  /** 按开始的先后；不含并进别的段的。不给日期时是所有没定的和最近两天的。 */
  'talk.list': { params: { date?: LocalDate }; result: Talk[] }
  'talk.get': { params: { id: Id }; result: Talk }
  'talk.origin': { params: { objectId: Id }; result: TalkOrigin | null }
  /** 商量出来的全部对象的 ID，和每天说过几段（不含并掉的）：日历上不挂 AI 标记、日期旁的小点用，窗口启动时读一次，之后跟着 talk.event 补。 */
  /** 当天的对话。new 开一个新的，不带前面聊过的；back 是说下一句之前接回刚才的；都不给只是读。 */
  'talk.chat': { params: { action?: 'new' | 'back' }; result: TalkChat }
  'talk.index': { params: Empty; result: { objectIds: Id[]; days: Array<{ date: LocalDate; count: number }> } }
  'talk.day': { params: { date: LocalDate }; result: TalkDay }
  /** 撤回收尾做的一件：后来手改过的不撤，refused 里写着改了什么，带 force 再撤（同 talk.undo）。 */
  'talk.wrap': {
    params: { date: LocalDate; itemId: string; action: TalkWrapAction | 'undo'; force?: boolean }
    result: TalkDay & { refused?: TalkUndone['refused'] }
  }
  // 协作规则（V0.1.9）
  'rules.info': { params: Empty; result: RulesInfo }
  'rules.read': { params: { file: string }; result: RulesFileDetail }
  /** 打开系统的选文件夹窗口；取消时返回原来的。 */
  'rules.pick': { params: Empty; result: RulesInfo }
  'rules.useDefault': { params: Empty; result: RulesInfo }
  /** 把初始版本写进当前文件夹：files 是要覆盖的那几个，缺的文件也用它补。 */
  'rules.reset': { params: { files: string[] }; result: RulesInfo }
  'rules.open': { params: Empty; result: Empty }
  // 应用与 dsh
  'app.status': { params: Empty; result: AppStatus }
  'app.selectHost': { params: { hostId: string }; result: Empty }
  'app.openDsh': { params: { target: 'app' | 'plugin-page' }; result: OpenDshResult }
  'app.restart': { params: Empty; result: Empty }
  'app.quit': { params: Empty; result: Empty }
  'ui.context': { params: { context: UiContext; page: UiPage }; result: Empty }
  /** 主窗口收到 ui.flushEdits 后，把没存上的编辑都写完了（或各自失败了）：主进程据此继续退出。 */
  'ui.editsFlushed': { params: Empty; result: Empty }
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
  'projects.listFolders': true, 'projects.createFolder': true, 'projects.renameFolder': true, 'projects.deleteFolder': true,
  'projects.routineDefault': true,
  'notes.list': true, 'notes.get': true, 'notes.create': true, 'notes.update': true, 'notes.remove': true,
  'tasks.list': true, 'tasks.detail': true, 'tasks.create': true, 'tasks.update': true, 'tasks.setStatus': true, 'tasks.archive': true,
  'tasks.unarchive': true, 'tasks.move': true, 'tasks.removeInfo': true, 'tasks.remove': true,
  'tasks.forProjectView': true,
  'blocks.range': true, 'blocks.get': true, 'blocks.check': true, 'blocks.create': true, 'blocks.update': true, 'blocks.remove': true,
  'sessions.current': true, 'sessions.range': true, 'sessions.detail': true, 'sessions.start': true, 'sessions.pause': true, 'sessions.resume': true, 'sessions.end': true,
  'sessions.rename': true, 'sessions.setProject': true, 'sessions.correct': true, 'sessions.add': true, 'sessions.remove': true, 'sessions.pendingReconcile': true, 'sessions.reconcile': true,
  'focus.listItems': true, 'focus.createItem': true, 'focus.removeItem': true, 'focus.overview': true, 'focus.history': true,
  'focus.month': true,
  'entries.create': true, 'entries.update': true, 'entries.reassign': true, 'entries.remove': true, 'entries.references': true, 'entries.get': true,
  'entries.inbox': true, 'entries.inboxCount': true,
  'capture.state': true, 'capture.saveDraft': true, 'capture.draftFlushed': true, 'capture.save': true, 'capture.targets': true,
  'search.query': true,
  'materials.preview': true, 'materials.restoreExclusions': true,
  'conversations.start': true, 'conversations.get': true, 'conversations.orphaned': true, 'conversations.remove': true, 'conversations.setSharing': true,
  'conversations.openInDsh': true,
  'reviews.list': true, 'reviews.get': true, 'reviews.generate': true, 'reviews.cancel': true, 'reviews.editItem': true, 'reviews.save': true,
  'reviews.remove': true, 'reviews.exportMarkdown': true, 'reviews.proposeNextStep': true,
  'plans.preview': true, 'plans.generate': true, 'plans.cancel': true, 'plans.get': true, 'plans.list': true, 'plans.editItem': true,
  'plans.confirmSelected': true,
  'proposals.list': true, 'proposals.count': true, 'proposals.edit': true, 'proposals.confirm': true, 'proposals.reject': true,
  'proposals.rejectByConversation': true,
  'gen.jobs': true, 'gen.markSeen': true,
  'data.info': true, 'data.export': true, 'data.restore': true, 'data.clear': true, 'data.openFolder': true,
  'prefs.get': true, 'prefs.update': true, 'prefs.ackAiNotice': true, 'models.list': true, 'models.pick': true,
  'mcp.info': true, 'mcp.rotateToken': true,
  'talk.send': true, 'talk.note': true, 'talk.write': true, 'talk.edit': true, 'talk.remove': true, 'talk.restore': true, 'talk.choose': true,
  'talk.offer': true, 'talk.drop': true, 'talk.reopen': true, 'talk.stop': true, 'talk.retry': true, 'talk.undo': true, 'talk.list': true,
  'talk.get': true, 'talk.chat': true, 'talk.origin': true, 'talk.index': true, 'talk.day': true, 'talk.wrap': true,
  'rules.info': true, 'rules.read': true, 'rules.pick': true, 'rules.useDefault': true, 'rules.reset': true, 'rules.open': true,
  'app.status': true, 'app.selectHost': true, 'app.openDsh': true, 'app.restart': true, 'app.quit': true,
  'ui.context': true, 'ui.editsFlushed': true,
}

export const APP_METHODS: readonly AppMethod[] = Object.keys(METHOD_TABLE) as AppMethod[]

/**
 * proposals.confirm 一次最多的条数、proposals.reject 一次最多的 ID 数。主进程按它校验参数，界面勾选得更多时按它分批发
 * （审查 #29：一次发出去超过上限时整批被拒，一条都没建）。
 */
export const MAX_CONFIRM_ITEMS = 500
export const MAX_REJECT_IDS = 1_000

export function isAppMethod(value: unknown): value is AppMethod {
  return typeof value === 'string' && Object.hasOwn(METHOD_TABLE, value)
}

/**
 * 快速记录小窗只能调用的方法（审查 SEC 加固 5：小窗的预加载脚本只暴露它用到的）。
 * 主窗口可以调用全部方法。
 */
export const CAPTURE_METHODS: readonly AppMethod[] = [
  'capture.state', 'capture.saveDraft', 'capture.draftFlushed', 'capture.save', 'capture.targets', 'app.status', 'prefs.get',
  // 小窗里也能和内置 Agent 商量（V0.1.9）：对话、预览里换项目和归属的候选、正在专注的任务、「打开 dsh」、第一次使用的说明
  'talk.send', 'talk.note', 'talk.write', 'talk.edit', 'talk.remove', 'talk.restore', 'talk.choose', 'talk.offer', 'talk.drop',
  'talk.reopen', 'talk.stop', 'talk.retry', 'talk.undo', 'talk.list', 'talk.get', 'talk.chat', 'talk.index', 'rules.info',
  'projects.list', 'tasks.list', 'sessions.current', 'app.openDsh', 'prefs.ackAiNotice', 'models.list', 'models.pick',
]

export function isCaptureMethod(value: unknown): value is AppMethod {
  return typeof value === 'string' && (CAPTURE_METHODS as readonly string[]).includes(value)
}

/**
 * 生成进度（复盘、规划）。streaming 的 text 是到目前为止收到的全文（不是增量），chars 是它的 JS 字符串长度（UTF-16 码元）。
 * 每个任务最后都以 done、parse-failed、error、cancelled 之一结束；reviews.cancel、plans.cancel 之后发 cancelled。
 */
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
  /** 一段对话变了：带整段最新的内容；gone 是这段收走了（第一句就按了停）；chat 是当天的对话变了。 */
  'talk.event': { talk: Talk } | { gone: Id } | { chat: TalkChat }
  /** ⌃⌥O：到「今天」，光标落在输入框里。 */
  'ui.compose': Empty
  'ui.navigate': { page: UiPage }
  'capture.shown': Empty
  'capture.flushDraft': Empty
  /**
   * 退出前请主窗口立即补存还没写进去的编辑（自动保存的说明、笔记正文，就地编辑的标题），写完回 ui.editsFlushed。
   * 自动保存靠停止输入 800ms 或失焦触发，退出时两者都等不到（红线 1，审查 #8）。
   */
  'ui.flushEdits': Empty
  'reconcile.needed': ReconcileInfo
  'proposals.arrived': { count: number; origin: 'conversation' | 'review' | 'plan' }
  'autostart.ask': Empty
  /**
   * 菜单栏操作的结果要在主窗口里说明（菜单栏本身显示不了）：主进程先叫出主窗口再送这个事件。
   * dsh-offline：「打开 dsh」时 dsh 没有运行（A-07，界面写明怎样启动）；error：菜单栏的暂停、继续、结束失败（N-02）；
   * session-ended：从菜单栏结束了会话、设置里开着「结束后提示记一条」（R-01、流程 4.3），界面打开和主窗口里结束时一样的输入框。
   */
  'ui.notice': { kind: 'dsh-offline' } | { kind: 'error'; error: ErrorInfo } | { kind: 'session-ended'; sessionId: Id }
}

export type AppEvent = keyof AppEvents

const EVENT_TABLE: Record<AppEvent, true> = {
  'data.changed': true, 'app.status': true, 'gen.progress': true, 'talk.event': true, 'ui.compose': true, 'ui.navigate': true, 'capture.shown': true, 'capture.flushDraft': true,
  'ui.flushEdits': true,
  'reconcile.needed': true, 'proposals.arrived': true, 'autostart.ask': true, 'ui.notice': true,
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
