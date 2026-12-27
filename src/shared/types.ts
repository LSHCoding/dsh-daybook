// 领域对象与视图模型：小程序主进程、渲染进程、Host 三方共用的数据形状（design-spec 7.2、8、10）。
// 时间点一律是 UTC 毫秒；截止日期、日期范围是本机日历日 YYYY-MM-DD；tz 是 IANA 时区名。
// 只放类型和少量常量，不放逻辑。

import type { ShortcutCommand } from './accelerator.ts'
import type { ErrorInfo } from './errors.ts'

export type Id = string
/** 本机日历日，YYYY-MM-DD。 */
export type LocalDate = string
/** 本机时间，YYYY-MM-DDTHH:mm（规划与建议里用）。 */
export type LocalDateTime = string

// ───────────────────────────── 项目与任务 ─────────────────────────────

export const PROJECT_COLOR_COUNT = 12

export interface Project {
  id: Id
  name: string
  /** 目的 / 预期结果 / 完成标准，可空（D-02）。 */
  intent: string
  /** 项目色在调色板里的序号。新项目默认按创建顺序取色。 */
  color: number
  folderId?: Id | null
  archivedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ProjectFolder {
  id: Id
  name: string
}

/** 项目笔记（V0.1.5）：标题加 Markdown 正文，属于一个项目；这一版不进时间线、搜索、AI 材料和外部 Agent。 */
export interface Note {
  id: Id
  projectId: Id
  title: string
  body: string
  createdAt: number
  updatedAt: number
}

export type TaskStatus = 'todo' | 'doing' | 'done'

export interface Task {
  id: Id
  projectId: Id | null
  title: string
  status: TaskStatus
  description: string
  dueDate: LocalDate | null
  /** 截止时间 HH:MM（24 小时制，本机时间）。只在有截止日期时才有；「今天」「已过期」仍按日期算。 */
  dueTime: string | null
  estimateMinutes: number | null
  archivedAt: number | null
  completedAt: number | null
  /** 用户新建，或由用户确认的 AI 建议创建（审查 SEC-14）。 */
  source: ChangeSource
  proposalId: Id | null
  createdAt: number
  updatedAt: number
}

/** 任务列表里的一行：任务 + 项目信息 + 程序计算的标记。 */
export interface TaskListItem {
  task: Task
  projectName: string | null
  projectColor: number | null
  /** 所属项目已归档（任务一起从日常列表隐藏，T-01）。 */
  projectArchived: boolean
  /** 截止日期已过且未完成（C-04）。 */
  overdue: boolean
  /** 距截止日期的天数（今天为 0，过期为负），没有截止日期为 null。 */
  daysUntilDue: number | null
  plannedCount: number
  actualCount: number
  hasOpenSession: boolean
}

export type ProjectTaskView = 'today' | 'next7' | 'inbox'

export interface ProjectTaskListItem {
  item: TaskListItem
  /** 这组任务里最早相关的日期。Inbox 不限定日期。 */
  date: LocalDate | null
}

// ───────────────────────────── 时间块 ─────────────────────────────

/** 时间块类型：task 挂任务；routine 是日常（吃饭、锻炼这类不挂任务的时间，V0.1.5 前叫 busy）。 */
export type BlockKind = 'task' | 'routine'
export type ChangeSource = 'user' | 'ai'

export interface TimeBlock {
  id: Id
  kind: BlockKind
  taskId: Id | null
  /** 日常块自己挂的项目；任务块恒为 null（项目跟着任务走）。 */
  projectId: Id | null
  title: string
  startAt: number
  endAt: number
  tz: string
  note: string
  source: ChangeSource
  proposalId: Id | null
  createdAt: number
  updatedAt: number
}

export interface TimeBlockChange {
  id: number
  blockId: Id
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
  changedAt: number
  source: ChangeSource
  proposalId: Id | null
}

/** 日历上显示的块：块 + 任务与项目信息 + 标记。 */
export interface CalendarBlock {
  block: TimeBlock
  taskTitle: string | null
  taskStatus: TaskStatus | null
  projectId: Id | null
  projectName: string | null
  projectColor: number | null
  /** 所属任务已过截止日期且未完成。 */
  overdue: boolean
  /** 所属任务（或其项目）已归档。 */
  archived: boolean
}

export interface DueMarker {
  taskId: Id
  title: string
  dueDate: LocalDate
  /** 截止时刻 `HH:MM`；没有时刻时没有这个字段。 */
  dueTime?: string
  status: TaskStatus
  projectColor: number | null
  overdue: boolean
}

export interface CalendarData {
  blocks: CalendarBlock[]
  dueTasks: DueMarker[]
}

/** 日历专注块对应一个实际运行区间。暂停期间没有区间；正在计时的区间用当前时间作为显示终点。 */
export interface CalendarFocusInterval {
  intervalId: number
  sessionId: Id
  taskId: Id | null
  taskTitle: string | null
  focusTitle?: string | null
  /** 任务的项目，或独立专注直接归到的项目；没有项目时没有这个字段。 */
  projectName?: string
  projectColor: number | null
  startAt: number
  endAt: number | null
  /** 由外部 Agent 的补记专注建议确认后写入时为那条建议的 ID（V0.1.4）；用户自己记的没有这个字段。 */
  proposalId?: Id
}

/** 拖选时段后，随新任务一同保存的计划时间。 */
export interface TaskSchedule {
  startAt: number
  endAt: number
  acceptOverlap: boolean
}

/** 时间块表单的草稿：本地日期与时间按当前时区解释。 */
export interface BlockDraft {
  kind: BlockKind
  taskId: Id | null
  /** 日常块挂的项目；不传按不挂处理。任务块忽略它（项目跟着任务走）。 */
  projectId?: Id | null
  title: string
  startAt: number
  endAt: number
  note: string
}

export type BlockIssueCode =
  | 'invalid-range' | 'crosses-midnight' | 'task-required' | 'title-required' | 'task-archived' | 'task-missing' | 'task-done'
  | 'overlap' | 'after-due-date' | 'in-past' | 'outside-window'

export interface BlockIssue {
  code: BlockIssueCode
  /** 重叠时为重叠的块 ID；超截止日期时为截止日期。 */
  detail?: string
}

export interface BlockCheck {
  /** 阻止保存的问题。 */
  errors: BlockIssue[]
  /** 提示但可以保存的问题（重叠需要用户决定，超截止日期只提醒）。 */
  warnings: BlockIssue[]
  overlaps: CalendarBlock[]
}

export interface BlockDetail {
  block: CalendarBlock
  changes: TimeBlockChange[]
  /** 从这个块开始的专注（会话的 block_id 指向它），新的在前。移除确认据此如实列出「保留的专注」。 */
  sessions: WorkSession[]
}

// ───────────────────────────── 工作会话 ─────────────────────────────

export type SessionStatus = 'running' | 'paused' | 'ended'

export interface SessionInterval {
  startAt: number
  endAt: number | null
}

export interface SessionCorrection {
  kind: 'start' | 'end' | 'reconcile'
  oldValue: string | null
  newValue: string | null
  correctedAt: number
  note: string
}

export interface WorkSession {
  id: Id
  taskId: Id | null
  blockId: Id | null
  /** 独立专注的标题，开始时可由常用事项填入。 */
  focusTitle?: string | null
  status: SessionStatus
  startedAt: number
  endedAt: number | null
  lastActivityAt: number
  tz: string
  pauseCount: number
  /**
   * 待核对：检测到长空白（休眠、进程挂起）或启动时发现未结束的会话后置为 true，直到用户在核对对话框里选择。
   * 待核对期间不刷新最后活动时间，也不作为快速记录的自动归属（design-spec 9.7）。
   */
  reconcilePending: boolean
  intervals: SessionInterval[]
  corrections: SessionCorrection[]
  createdAt: number
  updatedAt: number
  /** 由外部 Agent 的补记专注建议确认后写入时为那条建议的 ID（work_sessions.proposal_id，V0.1.4）；用户自己记的没有这个字段。 */
  proposalId?: Id
  /** 独立专注直接归到的项目；没归项目的、挂了任务的（项目跟着任务走）没有这个字段。 */
  projectId?: Id
}

/** 当前未结束的会话（顶栏、菜单栏用）。累计时长由调用方按 intervals 和当前时间计算。 */
export interface CurrentSession {
  session: WorkSession
  taskTitle: string | null
  projectName: string | null
}

export interface FocusItem {
  id: Id
  title: string
}

export interface FocusTotals {
  count: number
  durationMs: number
}

export interface FocusOverview {
  today: FocusTotals
  total: FocusTotals
}

export interface FocusHistoryCursor {
  startedAt: number
  id: Id
}

export interface FocusHistoryItem extends FocusHistoryCursor {
  endedAt: number | null
  durationMs: number
  status: SessionStatus
  taskId: Id | null
  taskTitle: string | null
  projectName?: string | null
  projectColor?: number | null
  blockId: Id | null
  focusTitle: string | null
  reconcilePending: boolean
  /** 由外部 Agent 的补记专注建议确认后写入时为那条建议的 ID（V0.1.4）：历史列表据此标出「AI 补记」。 */
  proposalId?: Id
  /** 会话跨自然日时，按日截取的时长（只含有交集的日子，按日期升序）；时长全在开始那天时没有这个字段，就是 durationMs。 */
  days?: Array<{ date: LocalDate; durationMs: number }>
}

export interface FocusHistoryPage {
  items: FocusHistoryItem[]
  next: FocusHistoryCursor | null
}

/** 专注页月视图里的一天（focus.month）。只返回有内容的日子，三个列表都按时刻从早到晚。 */
export interface FocusMonthDay {
  date: LocalDate
  /** 那天的专注总时长，等于 sessions 里各段 durationMs 之和。 */
  focusMs: number
  /** startAt、durationMs 只算落在那天里的部分：跨午夜的一次专注在两天里各有一条。 */
  sessions: Array<{
    id: Id
    taskId: Id | null
    taskTitle: string | null
    focusTitle: string | null
    startAt: number
    durationMs: number
    /** 同 FocusHistoryItem 的 proposalId：据此标出「AI 补记」。 */
    proposalId?: Id
  }>
  /** 那天完成的任务。 */
  tasks: Array<{ id: Id; title: string; completedAt: number; source: ChangeSource }>
  /** 那天写下的想法；text 是正文开头的一段，换行合成空格，够显示一行。 */
  entries: Array<{ id: Id; text: string; recordedAt: number; sourceKind: EntrySourceKind }>
}

export type ReconcileOption = 'end-at-last-activity' | 'continue' | 'end-at' | 'discard-gap'

/** 会话核对（R-01 恢复流程）需要的信息。 */
export interface ReconcileInfo {
  session: WorkSession
  taskTitle: string | null
  lastActivityAt: number
  gapMs: number
  /** 只决定对话框的说明文字：clock-back 是系统时钟比最后活动时间早（C35）。 */
  reason: 'startup' | 'long-gap' | 'clock-back'
}

// ───────────────────────────── 记录 ─────────────────────────────

export type EntrySourceKind = 'user' | 'ai_conversation' | 'review_insight'

export interface Entry {
  id: Id
  body: string
  recordedAt: number
  tz: string
  projectId: Id | null
  taskId: Id | null
  sessionId: Id | null
  sourceKind: EntrySourceKind
  sourceRef: Id | null
  createdAt: number
  updatedAt: number
}

/** 记录的归属目标。收件箱 = 既没有任务也没有项目。 */
export type EntryTarget =
  | { kind: 'inbox' }
  | { kind: 'project'; id: Id }
  | { kind: 'task'; id: Id }
  | { kind: 'session'; id: Id }

/** 归属目标的显示信息（「将保存到：…」）。 */
export interface TargetLabel {
  target: EntryTarget
  /** 任务名或项目名；收件箱为空串，由界面取文案。 */
  title: string
  projectName: string | null
  /** 项目色（只有小窗里明确选过才有）。 */
  projectColor?: number | null | undefined
  /** 归属来自哪一级规则（R-02 的优先级）。 */
  rule: 'explicit' | 'running-session' | 'page-context' | 'inbox'
}

/** 带归属显示信息的记录（时间线、搜索、收件箱）。 */
export interface EntryView {
  entry: Entry
  taskTitle: string | null
  projectName: string | null
  /** AI 来源的记录，其来源（对话记录、复盘）是否已被删除。 */
  sourceDeleted: boolean
}

// ───────────────────────────── 时间线与详情 ─────────────────────────────

export type TimelineItem =
  /** taskTitle 为 null 是直接归到项目的独立专注。 */
  | { kind: 'session'; at: number; session: WorkSession; taskTitle: string | null }
  | { kind: 'entry'; at: number; entry: EntryView }
  | { kind: 'conversation'; at: number; conversation: ConversationSummary }
  | { kind: 'review'; at: number; review: ReviewSummary }
  /** 挂在这个项目上的日常块（只出现在项目时间线上，任务时间线没有）。 */
  | { kind: 'routine'; at: number; block: TimeBlock }
  /** 这个项目没完成的任务，一个计划块一条，at 是块的开始（同样只在项目时间线上，下一种也是）。 */
  | { kind: 'task'; at: number; task: TimelineTask; block: TimeBlock }
  /** 已完成的任务，at 是完成时刻；没完成的是截止，at 是截止时刻（没写时刻的是那一天的最后一刻）。 */
  | { kind: 'task'; at: number; task: TimelineTask; block: null }

/** 时间线只用到任务的这几项，不带说明正文。 */
export type TimelineTask = Pick<Task, 'id' | 'title' | 'status' | 'dueDate' | 'dueTime'>

export interface TaskDetail {
  item: TaskListItem
  project: Project | null
  blocks: CalendarBlock[]
  /** 这些计划块的变更记录（C-03），按修改时间排列：任务页在时段上标「改过 N 次」，修改时列出原来的时间。 */
  blockChanges: TimeBlockChange[]
  sessions: WorkSession[]
  /** 累计实际时长（毫秒，未结束的会话算到当前）。 */
  actualMs: number
  entries: EntryView[]
  conversations: ConversationSummary[]
  reviews: ReviewSummary[]
  /** 能否改项目（T-06：没有会话和记录才能改）。 */
  canMove: boolean
}

/** 记录在任务删除后的去处：任务所在的项目，没有项目时是收件箱。 */
export type RemovedEntriesTarget = { kind: 'project'; id: Id; name: string } | { kind: 'inbox' }

/** 删除任务前的影响（V0.1.1）：确认框按它写明一起删除的、保留的、会标「来源已删除」的内容。 */
export interface TaskRemoveInfo {
  blocks: number
  sessions: number
  /** 这些会话的累计专注（毫秒；待核对的会话截止到最后活动时间，和任务页同一口径）。 */
  focusMs: number
  entries: number
  entriesTo: RemovedEntriesTarget
  /** 用到这个任务（或它的会话、计划块）的对话记录、复盘、规划的份数：它们保留，里面的引用显示「来源已删除」。 */
  conversations: number
  /** 其中从这个任务发起（task_id 是它）的对话数：只有这些会随任务的项目留在项目时间线上，或进收件箱（审查 #39）。 */
  ownConversations: number
  reviews: number
  plans: number
  /** 有未结束的会话时不能删除，要先结束：running、paused，或待核对。 */
  openSession: 'running' | 'paused' | 'reconcile' | null
}

export interface TaskRemoveResult {
  movedEntries: number
  entriesTo: RemovedEntriesTarget
}

export interface ProjectDetail {
  project: Project
  tasks: TaskListItem[]
  timeline: TimelineItem[]
  duplicateName: boolean
  /** 这个项目任务的计划块：个数和总时长（毫秒），项目概况直接用，不必在界面里读全库的时间块再过滤。 */
  planned: { count: number; durationMs: number }
}

// ───────────────────────────── 搜索 ─────────────────────────────

export interface SearchQuery {
  text: string
  projectId?: Id
  taskId?: Id
  from?: LocalDate
  to?: LocalDate
  sourceKinds?: EntrySourceKind[]
  includeInbox: boolean
  includeArchived: boolean
  limit: number
  offset: number
}

export interface SearchHit {
  kind: 'entry' | 'task' | 'project'
  id: Id
  snippet: string
  at: number
  taskId: Id | null
  taskTitle: string | null
  projectId: Id | null
  projectName: string | null
  sourceKind: EntrySourceKind | null
}

export interface SearchResult {
  hits: SearchHit[]
  hasMore: boolean
}

// ───────────────────────────── 范围与材料包（design-spec 10.1、10.2） ─────────────────────────────

export type Scope =
  | { kind: 'task'; taskId: Id }
  | { kind: 'project'; projectId: Id }
  | {
    kind: 'range'
    from: LocalDate
    to: LocalDate
    projectIds: Id[]
    includeInbox: boolean
    /** 含不属于任何项目的任务（它们的时间块、会话、记录）。要显式勾选（红线 4）；旧数据没有这个字段，按不含。 */
    includeNoProject?: boolean
  }
  | { kind: 'project-range'; projectId: Id; from: LocalDate; to: LocalDate }

export type MaterialType = 'project' | 'task' | 'block' | 'session' | 'entry'

export interface MaterialItem {
  type: MaterialType
  id: Id
  updatedAt: number
  projectId?: Id
  projectTitle?: string
  taskId?: Id
  taskTitle?: string
  /** 本地时间的可读形式，如 2026-11-11 10:42。 */
  time?: string
  /** 按类型：正文、说明、状态、截止、预计、起止、时长、来源类型等。 */
  fields: Record<string, string | number | boolean>
}

/**
 * 真正发给模型的材料（序列化后放进 <daybook_materials> 块）：只有实际发送的条目和程序统计，
 * 被排除、被截取的只给数量，不带 ID 和标题（审查 SEC-03）。
 */
export interface ModelMaterialPayload {
  scopeLabel: string
  range: { from: LocalDate; to: LocalDate } | null
  items: MaterialItem[]
  stats: ProgramStats
  excludedCount: number
  truncatedCount: number
}

/** 快照里只存引用，不存记录正文（D19）。 */
export interface MaterialRef {
  type: MaterialType
  id: Id
  updatedAt: number
  time?: string
  /** 任务、项目带标题；记录、会话、时间块不带。 */
  title?: string
}

export interface ProgramStats {
  tasks: { total: number; todo: number; doing: number; done: number }
  blocks: { count: number; plannedMinutes: number }
  sessions: { count: number; actualMinutes: number }
  entries: { total: number; user: number; aiConversation: number; reviewInsight: number }
  range: { from: LocalDate; to: LocalDate } | null
}

export interface MaterialPackage {
  version: 1
  generatedAt: number
  tz: string
  scope: Scope
  scopeLabel: string
  items: MaterialItem[]
  stats: ProgramStats
  excluded: MaterialRef[]
  truncated: MaterialRef[]
  budget: { limit: number; estimated: number }
}

export interface MaterialSnapshot {
  version: 1
  generatedAt: number
  tz: string
  scope: Scope
  scopeLabel: string
  items: MaterialRef[]
  stats: ProgramStats
  excluded: MaterialRef[]
  truncated: MaterialRef[]
  budget: { limit: number; estimated: number }
  /**
   * 发送时用户在面板里自己逐条排除的 ID（复盘用）。`excluded` 里混着逐条、整类、连带三种排除，
   * 重新生成预填排除时只能用这份，否则连带的条目会被当成用户逐条排除、记进范围记忆。旧快照没有这个字段。
   */
  requestedExclusions?: Id[]
}

export interface PreviewItem {
  ref: MaterialRef
  label: string
  excerpt: string
  excluded: boolean
  archived?: boolean
  sourceKind?: EntrySourceKind
}

/** 预览里排除一条的含义（MaterialPreview.groups 的 exclusion）。 */
export type PreviewExclusion = 'description' | 'none'

/** 一段日期里无项目任务上的活动数量（MaterialPreview.noProjectActivity）。 */
export interface NoProjectActivity {
  blocks: number
  sessions: number
  entries: number
}

/** 预览面板的数据（X-01）。 */
export interface MaterialPreview {
  scopeKey: string
  scopeLabel: string
  /**
   * 按类型分组的材料（含被排除的，带 excluded 标记），供逐条展开与排除。exclusion 写明在这一组里排除一条意味着什么
   * （红线 4：预览上显示「不发送」的就真的不发送）：不写时整条不发送；description 只是不发送它的说明（规划预览里所选的任务，
   * 任务本身随勾选发送）；none 不能排除（规划预览里的已有安排：规划要避开它们，总会发送，未选任务的块只有起止）。
   */
  groups: Array<{ type: MaterialType; items: PreviewItem[]; exclusion?: PreviewExclusion }>
  excludedTypes: MaterialType[]
  stats: ProgramStats
  budget: { limit: number; estimated: number }
  overBudget: boolean
  /** 选择了截取时，将被截掉的条目。 */
  truncated: MaterialRef[]
  /** 范围里没有任何过程记录（V-01、AT-17 的提前提示）。 */
  noEntries: boolean
  /** 记住的排除项数量（可一键恢复）。 */
  rememberedExclusions: number
  /**
   * 日期范围没勾「含无项目任务」时，这段时间里无项目任务上的时间块、会话、记录各有多少，面板据此提示可以勾选。
   * 只有数量，只给本地界面，不进载荷、快照和提示词（红线 4）。其他范围、已经勾了时没有这个字段。
   */
  noProjectActivity?: NoProjectActivity
}

export interface MaterialRequest {
  scope: Scope
  /** 这次排除的材料 ID（会记进同一范围的记忆）。 */
  exclusions: Id[]
  excludeTypes: MaterialType[]
  /** 超限时选择「最新优先截取」。 */
  truncate: boolean
}

export type SourceStatus = 'ok' | 'modified' | 'deleted'

// ───────────────────────────── 对话记录 ─────────────────────────────

/** unscoped：未附加范围的 dsh 会话第一次提交建议时自动建的记录，只为建议和保存的记录提供来源（design-spec 10.3）。 */
export type ConversationMode = 'materials' | 'scope-only' | 'unscoped'

export interface ModelInfo {
  provider: string
  model: string
  name: string
}

// ───── 选模型（V0.1.9，design/model-pick.md）：模型和 Key 都在 dsh 里配，小程序只在已经配好的里面选 ─────

export interface ModelRef {
  provider: string
  model: string
}

/** 推理强度的一档。id 原样交回给 dsh；name 是 dsh 给的名字，界面认识的 id 用自己的说法。 */
export interface ModelEffort {
  id: string
  name: string
}

/** dsh 里能选的一个模型。efforts 从低到高；空的是模型没有声明可选的档位。 */
export interface ModelOption extends ModelRef {
  providerName: string
  name: string
  efforts: ModelEffort[]
}

/** options 为 null 是还没读到（dsh 刚启动），和读到了、里面没有是两回事。fallback 是 dsh 的默认模型。 */
export interface ModelCatalog {
  options: ModelOption[] | null
  fallback: ModelRef | null
  /** 登记了、但还没读到清单的厂商：options 里没有它们的模型，不等于用不了了。都读到了就没有这一项。 */
  unread?: string[]
}

/** 用在哪：talk 是和内置 Agent 说话，gen 是生成复盘和规划。两处各记各的：说话要快，复盘可以想久一点。 */
export type ModelUse = 'talk' | 'gen'

/** 用户选的。model 为 null 是跟着 dsh 的默认，effort 为 null 是自动。name 存下来：模型没了时还说得出叫什么。 */
export interface ModelPick {
  model: (ModelRef & { name: string }) | null
  effort: string | null
}

/** 模型是哪一家给的：dsh 里的厂商 ID 和它报的名字。 */
export interface ModelSource {
  provider: string
  providerName: string
}

/** 此刻会用哪个模型，主进程按当前发送目标算好（shared/model-pick.ts 的 modelNow）。 */
export interface ModelNow {
  /** 显示名；null 是跟着 dsh 的默认、而 dsh 没报出名字。 */
  name: string | null
  /** 自己选的，不是跟着默认。 */
  picked: boolean
  /** 选的那个在 dsh 里已经用不了了。 */
  gone: boolean
  /** 自己选的强度；null 是自动。 */
  effort: ModelEffort | null
  /** 别家也有同名的模型时才有：名字后面要写上是哪一家，不然分不出来（DeepSeek 账号和 DeepSeek API 的模型同名）。 */
  source?: ModelSource
  /** 自己选了一家、dsh 的默认是另一家时才有：选的那家不认密钥时，可以换过去的那个。 */
  instead?: { name: string; source: ModelSource }
}

export interface ConversationSummary {
  id: Id
  /** unknown：开对话超时但 Host 可能已经发出了材料（审查 SEC-12）。 */
  status: 'starting' | 'active' | 'unknown'
  mode: ConversationMode
  /** 用户「停止共享范围」后为 false：该 dsh 会话里的工具按未附加范围处理（审查 SEC-08）。 */
  sharing: boolean
  /** 是否允许工具读取对话开始后新增的材料（默认关闭，审查 SEC-08）。 */
  includeNewMaterial: boolean
  scopeLabel: string
  projectId: Id | null
  taskId: Id | null
  dshSessionId: string | null
  hostProfile: string | null
  model: ModelInfo | null
  startedAt: number
}

export interface ConversationDetail {
  summary: ConversationSummary
  openingQuestion: string
  /** unscoped 的对话没有快照。 */
  snapshot: MaterialSnapshot | null
  /** 快照里发送的条目的现状，加上工具返回过、现在已删除的对象（只有类型和 ID）。 */
  sources: Array<{ ref: MaterialRef; status: SourceStatus }>
  proposals: ProposalView[]
  savedEntries: EntryView[]
}

// ───────────────────────────── 复盘（design-spec 10.7） ─────────────────────────────

export interface ReviewItem {
  text: string
  sources: Id[]
}

export interface ReviewOutput {
  goal: { text: string; missing: boolean }
  facts: ReviewItem[]
  practices: Array<ReviewItem & { kind: 'observed' | 'interpretation' }>
  explanations: Array<ReviewItem & { kind: 'hypothesis' | 'unknown' }>
  questions: Array<{ text: string }>
  nextSteps: Array<{ text: string }>
  statsQuoted: Array<{ metric: string; value: number }>
}

export type ReviewSection = 'goal' | 'facts' | 'practices' | 'explanations' | 'questions' | 'nextSteps'

export interface ReviewItemCheck {
  invalidSources: Id[]
  /** 事实回顾里没有任何有效来源。 */
  missingSources: boolean
}

export interface ReviewCheck {
  items: Record<string, ReviewItemCheck>
  statsMismatches: Array<{ metric: string; quoted: number; actual: number | null }>
  hasProblems: boolean
}

export interface ReviewEdit {
  text: string
  original: string
  editedAt: number
}

export interface ReviewVersion {
  id: Id
  versionNo: number
  output: ReviewOutput
  check: ReviewCheck
  /** 键为 `<section>.<index>`。 */
  edits: Record<string, ReviewEdit>
  snapshot: MaterialSnapshot
  model: ModelInfo | null
  usage: TokenUsage | null
  generatedAt: number
}

export interface ReviewSummary {
  id: Id
  scopeLabel: string
  /** 单个项目的复盘（项目、项目 + 日期范围）才有；日期范围复盘是 null。列表按它分组。 */
  projectId: Id | null
  /** 复盘覆盖的全部项目（日期范围复盘有几个项目就有几个）：项目筛选的份数、项目时间线都按它算。 */
  projectIds: Id[]
  status: 'draft' | 'saved'
  versionCount: number
  generatedAt: number
  updatedAt: number
}

export interface ReviewDetail {
  summary: ReviewSummary
  scope: Scope
  version: ReviewVersion
  versions: Array<{ id: Id; versionNo: number; generatedAt: number }>
  sources: Record<Id, { ref: MaterialRef; status: SourceStatus }>
  /**
   * 这一版的下一步已经转成的建议的状态，键是 `<序号>:task`（转成任务建议）或 `<序号>:entry`（保留为认识）。
   * 没转过的没有这个键。界面按它显示「已加入待确认 / 已创建 / 已拒绝」，离开页面再回来、在待确认页处理之后都还在。
   */
  nextSteps: Record<string, ProposalStatus>
}

/**
 * 模型用量，按 dsh-llm 的 usage 原样保留（design-spec 4.1 第 9 点、10.7，审查 API G-2）。
 * 界面显示：输入 = inputTokens + cacheReadTokens + cacheWriteTokens，缓存命中（cacheReadTokens）另列，输出 outputTokens；
 * totalTokens 为 null（服务方没报告合计）时不显示合计，也不自己估算。
 */
export interface TokenUsage {
  /** 未命中缓存的输入。 */
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number | null
}

// ───────────────────────────── 规划（design-spec 10.8） ─────────────────────────────

export interface PlanWindow {
  date: LocalDate
  start: string
  end: string
}

export interface PlanRequest {
  horizon: 'day' | 'next7'
  startDate: LocalDate
  windows: PlanWindow[]
  taskIds: Id[]
  includeEntries: boolean
  /** 预览里排除的条目：所选任务的 ID 只排除它的说明（任务本身照常发送，10.8），记录的 ID 排除那条记录。 */
  exclusions: Id[]
  truncate: boolean
}

export interface PlanBlockSuggestion {
  taskId: Id | null
  newTaskIndex: number
  start: LocalDateTime
  end: LocalDateTime
  reason: string
  assumptions: string[]
  sources: Id[]
}

export interface PlanOutput {
  blocks: PlanBlockSuggestion[]
  newTasks: Array<{ title: string; estimateMinutes: number | null; reason: string }>
  unscheduled: Array<{ taskId: Id | null; title: string; reason: string }>
  assumptions: string[]
}

export interface PlanBlockCheck {
  index: number
  startAt: number | null
  endAt: number | null
  errors: BlockIssue[]
  warnings: BlockIssue[]
  /** 这条引用的来源里不属于这一版实际发送的条目（10.6、红线 4）。只作提示：规划建议本身不带来源，确认时不用它。 */
  invalidSources: Id[]
}

/** 用户对规划草案某一条的修改（起止、任务、新任务的标题与项目）。 */
export interface PlanItemEdit {
  startAt?: number
  endAt?: number
  taskId?: Id | null
  newTaskTitle?: string
  newTaskProjectId?: Id | null
}

export interface PlanVersion {
  id: Id
  versionNo: number
  request: PlanRequest & { note: string }
  output: PlanOutput
  /** 键为 `block.<序号>` 或 `newTask.<序号>`。 */
  edits: Record<string, PlanItemEdit>
  checks: PlanBlockCheck[]
  snapshot: MaterialSnapshot
  model: ModelInfo | null
  usage: TokenUsage | null
  generatedAt: number
}

export interface PlanSummary {
  id: Id
  horizon: 'day' | 'next7'
  startDate: LocalDate
  versionCount: number
  updatedAt: number
}

/** 改任务、改时间块的建议确认时存下的被改字段原值（字段名 → 原值），已处理的卡片据此显示「原 → 新」。 */
export type ProposalResultBefore = Record<string, string | number | boolean | null>

/** 建议确认后创建或改动的对象；改任务、改状态、改时间块备注时带 before。undone 是后来在「今天」里撤回了。 */
export interface ProposalResultItem {
  type: 'task' | 'block' | 'entry' | 'session'
  id: Id
  before?: ProposalResultBefore
  undone?: true
}

/** 草案里一条确认过的条目：确认时为它生成的建议（幂等键 plan:<版本>:<block|newTask>:<序号>）和建议现在的状态、结果。 */
export interface PlanItemState {
  proposalId: Id
  status: ProposalStatus
  result: ProposalResultItem[] | null
}

export interface PlanDetail {
  summary: PlanSummary
  version: PlanVersion
  versions: Array<{ id: Id; versionNo: number; generatedAt: number }>
  taskTitles: Record<Id, string>
  /**
   * 这一版里确认过的条目，键为 `block.<序号>` 或 `newTask.<序号>`；没确认过的不出现。重新打开规划页时据此标出已经创建的条目
   * （同一条有过几条建议时取已创建的那条，否则取最新的）。
   */
  items: Record<string, PlanItemState>
}

// ───────────────────────────── 行动建议（design-spec 10.9） ─────────────────────────────

export type ProposalKind =
  | 'create_task' | 'create_time_block' | 'save_entry'
  // V0.1.4：只由外部 Agent（MCP）产生，待确认页只能确认或拒绝（design-spec 4.2）
  | 'add_focus_session' | 'update_task' | 'set_task_status' | 'update_time_block'
export type ProposalOrigin = 'conversation' | 'review' | 'plan'
export type ProposalStatus = 'pending' | 'created' | 'rejected'

export interface TaskProposalFields {
  title: string
  description: string
  projectId: Id | null
  dueDate: LocalDate | null
  /** 截止时刻 `HH:MM`，必须有 dueDate；只有 MCP 的建议会带（dsh 侧工具不传，行为不变）。 */
  dueTime?: string | null
  estimateMinutes: number | null
}

export interface BlockProposalFields {
  /** 已有任务；为空时 dependsOn 指向同一批里的新任务建议，或者是日常块（有 routine）。 */
  taskId: Id | null
  startAt: number
  endAt: number
  tz: string
  note: string
  /** 有它就是建「日常」块（V0.1.7，只有 MCP 的建议会带），taskId 为空；任务块和旧建议没有这个键。 */
  routine?: { title: string; projectId: Id | null }
}

export interface EntryProposalFields {
  body: string
  /** null 表示还没有归属（来自未登记范围的会话时要用户补选）。 */
  target: EntryTarget | null
}

/** 补记一段已经发生的专注（design-spec 4.2）。taskId 为空时是没有关联任务的独立专注，title 是它的名字。 */
export interface FocusSessionProposalFields {
  taskId: Id | null
  title: string
  startAt: number
  endAt: number
  tz: string
  /** 独立专注归到的项目（V0.1.7）；没归项目的、关联了任务的和旧建议没有这个键。 */
  projectId?: Id
}

/** 改任务：只列出要改的字段；null 表示清空（dueDate、dueTime、estimateMinutes）或移出项目（projectId）。 */
export interface TaskUpdateChanges {
  title?: string
  dueDate?: LocalDate | null
  dueTime?: string | null
  estimateMinutes?: number | null
  projectId?: Id | null
  archived?: boolean
}

export interface TaskUpdateProposalFields {
  taskId: Id
  changes: TaskUpdateChanges
}

export interface TaskStatusProposalFields {
  taskId: Id
  status: TaskStatus
}

/** 改时间块：只列出要改的字段，缺的沿用现有块。 */
export interface BlockUpdateProposalFields {
  blockId: Id
  startAt?: number
  endAt?: number
  note?: string
  /** 改日常块的标题、项目（V0.1.9）：至少带一项，projectId 为 null 是不挂项目。只对日常块有效。 */
  routine?: { title?: string; projectId?: Id | null }
}

export type ProposalFields =
  | { kind: 'create_task'; fields: TaskProposalFields }
  | { kind: 'create_time_block'; fields: BlockProposalFields }
  | { kind: 'save_entry'; fields: EntryProposalFields }
  | { kind: 'add_focus_session'; fields: FocusSessionProposalFields }
  | { kind: 'update_task'; fields: TaskUpdateProposalFields }
  | { kind: 'set_task_status'; fields: TaskStatusProposalFields }
  | { kind: 'update_time_block'; fields: BlockUpdateProposalFields }

export type ProposalFlag = 'invalid-sources' | 'no-scope' | 'target-changed' | 'needs-decision' | 'in-past' | 'crosses-midnight' | 'session-open' | 'invalid'

export interface Proposal {
  id: Id
  kind: ProposalKind
  origin: ProposalOrigin
  originId: Id
  data: ProposalFields
  sourceIds: Id[]
  reason: string
  dependsOn: Id | null
  status: ProposalStatus
  result: ProposalResultItem[] | null
  createdAt: number
  decidedAt: number | null
}

/** 待确认页的一行：建议 + 现算的标记 + 显示信息。 */
export interface ProposalView {
  proposal: Proposal
  flags: ProposalFlag[]
  invalidSourceIds: Id[]
  overlaps: CalendarBlock[]
  originLabel: string
  originDeleted: boolean
  taskTitle: string | null
  /** 本地时间块建议晚于任务截止日时显示的日期。 */
  afterDueDate?: LocalDate
  /** update_time_block 卡片显示「原起止 → 新起止」用的现有块起止；块已不存在时为 null。 */
  blockBefore?: { startAt: number; endAt: number } | null
  /** update_time_block 指向日常块时，块的标题；任务块没有这个字段，名字在 taskTitle。 */
  routineTitle?: string
}

export interface ConfirmItem {
  id: Id
  /** 新任务只作为另一条已选时间块的依赖创建，和它共用一个事务。 */
  onlyWithBlock?: boolean
  acceptOverlap?: boolean
  removeInvalidSources?: boolean
  /** 无范围来源的建议补选的归属：记录用 target，任务用 projectId。 */
  target?: EntryTarget
  projectId?: Id | null
}

export type ConfirmOutcome =
  | { id: Id; ok: true; result: ProposalResultItem[]; alreadyDone: boolean }
  | { id: Id; ok: false; error: ErrorInfo; overlaps?: CalendarBlock[] }

// ───────────────────────────── 偏好、连接与状态 ─────────────────────────────

export type LocalePreference = 'dsh' | 'system' | 'zh' | 'en'
export type ThemePreference = 'dsh' | 'system' | 'light' | 'dark'
export type WeekStart = 1 | 0

export interface Prefs {
  version: 1
  /** 三个互不相同；空字符串是没有设。 */
  shortcuts: Record<ShortcutCommand, string>
  autostart: boolean
  autostartAsked: boolean
  hideCaptureAfterSave: boolean
  promptEntryAfterSession: boolean
  weekStart: WeekStart
  locale: LocalePreference
  theme: ThemePreference
  lastDshAppearance: { locale: 'zh' | 'en' | null; theme: 'light' | 'dark' | 'system' } | null
  /** 看过「第一次使用 AI 功能」的说明：复盘、规划发送的是选好、看得到的材料。 */
  aiNoticeAcknowledged: boolean
  /** 看过内置 Agent 自己的说明（V0.1.9）：它会按需读任务、说明和想法的正文，和上面那份不是一回事，旧版答应过的也要再看一次。 */
  agentNoticeAcknowledged: boolean
  mainWindow: { x: number; y: number; width: number; height: number } | null
  /** 快速记录小窗的位置，和用户拖出来的宽、高（V0.1.3 起跨重启保存；旧偏好只有位置）。 */
  captureWindow: { x: number; y: number; width?: number; height?: number } | null
  lastPage: UiPage | null
  /** 用户选定的发送目标 profile（开对话、生成复盘与规划）；第一次有 Host 连上时默认选它，不随握手自动切换（design-spec 6）。 */
  preferredProfile: string | null
  /** 外部 Agent 的 MCP 接入（V0.1.4，design-spec 7、8）。 */
  mcp: McpPrefs
  /** 内置 Agent（V0.1.9 design-spec 2.3、2.6）。 */
  agent: AgentPrefs
  /** 选了哪个模型，按 dsh profile 分：两个 profile 里配的厂商可能不一样。没有的就是跟着 dsh 的默认。只经 models.pick 改。 */
  models: ModelPrefs
}

export type ModelPrefs = Record<string, Partial<Record<ModelUse, ModelPick>>>

export interface AgentPrefs {
  /** 协作规则文件夹；null 是默认的 `<daybook>/rules/`。 */
  rulesDir: string | null
  /** 内置 Agent 经 MCP 能看到的范围，取值和 McpPrefs.visibility 一样；默认 full（维护者 2026-12-26 同意）。 */
  visibility: 'basic' | 'full'
}

export interface McpPrefs {
  enabled: boolean
  /** 本机 127.0.0.1 的监听端口，1024–65535。 */
  port: number
  /** 基础 = 标题与日程；full = 全部内容（含说明和记录正文，可用记录列表、搜索、复盘和规划）。 */
  visibility: 'basic' | 'full'
  /** confirm：Agent 的写入留在待确认页；direct：在同一次调用里由小程序确认，要用户决定的条目仍留在待确认页。 */
  writeMode: 'confirm' | 'direct'
}

export type UiPage =
  /** days 为 3 时是 3 天视图（date 起连续三天，不带 date 从今天起）：仍算周视图，页面名不另起。 */
  | { name: 'week'; date?: LocalDate; days?: 3 }
  /** 「今天」：和内置 Agent 商量、看那天的记录（V0.1.9）；date 是别的日子的页，不带就是今天。 */
  | { name: 'home'; date?: LocalDate }
  | { name: 'month'; date?: LocalDate }
  | { name: 'focus' }
  | { name: 'projects' }
  | { name: 'project'; id: Id }
  | { name: 'project-tasks'; view: ProjectTaskView }
  | { name: 'task'; id: Id }
  | { name: 'inbox' }
  | { name: 'search'; query?: string }
  | { name: 'reviews'; projectId?: Id }
  | { name: 'review'; id: Id }
  | { name: 'plan'; id?: Id }
  | { name: 'proposals'; tab?: 'pending' | 'processed' }
  | { name: 'conversation'; id: Id }
  | { name: 'settings' }

/** 主窗口上报的当前页面上下文（R-02 第三级归属）。 */
export type UiContext = { kind: 'task'; id: Id } | { kind: 'project'; id: Id } | null

export type ConnectionState = 'offline' | 'connecting' | 'connected' | 'error'

export interface HostView {
  id: string
  profile: string
  hostVersion: string
  connectedAt: number
  outdated: 'host-newer' | 'host-older' | null
  modelAvailable: boolean
  modelName: string | null
  /** 默认模型是哪一家的；别家也有同名的时才有（见 ModelNow.source）。 */
  modelSource?: ModelSource
  /** 能不能在小程序里和它的 Agent 对话。 */
  agentAvailable: boolean
  pagesOnline: number
}

export interface ShortcutStatus {
  command: ShortcutCommand
  accelerator: string
  registered: boolean
  error?: ErrorInfo
  warning?: ErrorInfo
}

export interface AppStatus {
  appVersion: string
  connection: ConnectionState
  connectionError: ErrorInfo | null
  hosts: HostView[]
  /** 用户选定的发送目标（开对话、生成复盘与规划）；不随握手自动切换（审查 SEC-09）。 */
  activeHostId: string | null
  /** 用户选定过、但当前不在线的 profile（界面提示「{profile} 不在线」，不自动换用别的）。 */
  preferredProfile: string | null
  shortcuts: ShortcutStatus[]
  pendingProposals: number
  /** 数据库打不开时的原因（7.1）。 */
  dataError: ErrorInfo | null
  /** 有 Host 报告插件比小程序新（需要重启小窗以更新）。 */
  updateAvailable: boolean
  materialBudget: number
  /** 当前发送目标此刻用哪个模型；没有在线的发送目标时为 null。 */
  models: Record<ModelUse, ModelNow> | null
  appearance: { locale: 'zh' | 'en'; theme: 'light' | 'dark' }
}

export type DataKind = 'projects' | 'notes' | 'tasks' | 'blocks' | 'sessions' | 'focusItems' | 'entries' | 'conversations' | 'reviews' | 'plans' | 'proposals' | 'talks' | 'rules' | 'all'
