// 对话服务对外的口子（V0.1.9 design-spec 2.1）：接 Agent、接 MCP 的人只看这一个文件。
// 这一层不碰 Electron、socket 和 dsh：要模型说话时调注入的 runAgent，模型那边的动静经 agentStarted、agentStep……传回来，
// 都带着第几轮（round），过期的一律忽略。

import type { AppEvents } from '../../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { TalkContext, TalkField, TalkQuestion, TalkStep } from '../../../../shared/talk.ts'
import type { Id, LocalDate, ModelSource, TaskStatus } from '../../../../shared/types.ts'
import type { AiDomain } from '../ai/index.ts'
import type { DomainContext } from '../context.ts'
import type { DomainServices } from '../index.ts'

/** 要模型说话的一轮。 */
export interface TalkAgentRequest {
  talkId: Id
  round: number
  /** 当天的对话（chat.ts）：几段共用一个。 */
  chatId: Id
  /** 这个对话已经有的 dsh 会话；第一句时是 null，建好后经 agentStarted 交回来。 */
  sessionId: string | null
  /** 用户的话，原样。上一句它还没回完又说了一句时，两句一起在里面（换行隔开）。 */
  text: string
  context: TalkContext | null
}

/** 协作规则文件（main/rules.ts 的 RulesStore 直接就能用）。replace 发现文件不是 expected 就抛错，不写。 */
export interface TalkRulesPort {
  read(file: string): { text: string }
  replace(file: string, expected: string, next: string): void
}

export interface TalkDeps {
  ctx: DomainContext
  services: DomainServices
  ai: () => Pick<AiDomain, 'tools' | 'proposals'>
  rules: TalkRulesPort
  /**
   * 把这一轮交给模型，马上返回；之后的动静经 TalkAgentPort 传回来。dsh 没开、没有能用的 Agent 时抛 DaybookError('daybook/host/offline')，
   * 别的发不出去的原因抛别的 DaybookError。这时 promptState(talkId) 已经是这一轮的状态。
   */
  runAgent: (request: TalkAgentRequest) => void
  /** 不等这一轮了（按了停、又说了一句、写入了、算了、它交了太多次）。之后到的动静照样会被忽略，调它是让 dsh 那边停下，别白花钱。 */
  cancelAgent: (talkId: Id) => void
  emit: (event: AppEvents['talk.event']) => void
}

/** 模型那边的动静。 */
export interface TalkAgentPort {
  /** 给模型的这一轮的状态；这一段不存在时抛 daybook/not-found。 */
  promptState(talkId: Id): TalkPromptState
  /** 收 daybook_preview 的参数（没校验过的）：合格就变成新的一版预览。 */
  submitPreview(talkId: Id, round: number, args: unknown): TalkPreviewResult
  /** 外部 Agent 用的：只核对、算重叠，不留状态。 */
  checkPreview(args: unknown): TalkPreviewResult
  /** dsh 会话建好了：记下来，这个对话的下一句接着用它。这一轮已经不算数了也要记。 */
  agentStarted(talkId: Id, round: number, chatId: Id, sessionId: string): void
  agentStep(talkId: Id, round: number, step: TalkStep): void
  /** 到目前为止这一轮的正文全文（不是增量）。 */
  agentText(talkId: Id, round: number, text: string): void
  agentDone(talkId: Id, round: number, text: string): void
  /** source 是这句话发给了哪一家。 */
  agentFailed(talkId: Id, round: number, error: ErrorInfo, source?: ModelSource): void
}

// ───────────────────────────── 给模型的状态 ─────────────────────────────

/** 一条预览写回 daybook_preview 参数的样子：模型照抄没变的条目就能原样交回来。 */
export interface PreviewItemArgs {
  n: number
  kind: string
  title?: string
  taskId?: Id
  blockId?: Id
  projectId?: Id | null
  start?: string
  end?: string
  sameTaskAs?: number
  done?: boolean
  dueDate?: LocalDate | null
  dueTime?: string | null
  estimateMinutes?: number | null
  note?: string
  archived?: boolean
  status?: TaskStatus
  body?: string
  target?: { kind: string; id?: Id }
  file?: string
  edits?: Array<{ find: string; replace: string }>
}

export interface TalkPromptBlock {
  blockId: Id
  taskId: Id | null
  title: string
  startAt: number
  endAt: number
}

export interface TalkPromptState {
  now: number
  tz: string
  /** 今天的本地日期。 */
  today: LocalDate
  /** 用户在看别的日子的页时的那一天；看今天时是 null。 */
  viewing: LocalDate | null
  /** 说话时指着的东西；已经不在了的不列。 */
  pointing: {
    range: { startAt: number; endAt: number } | null
    blocks: TalkPromptBlock[]
    task: { id: Id; title: string; status: TaskStatus } | null
    project: { id: Id; name: string } | null
  } | null
  /** 还没确认的预览；没有是 null。 */
  preview: {
    items: PreviewItemArgs[]
    /** 去掉了、还能恢复的。 */
    removed: PreviewItemArgs[]
    /** 用户在界面上自己改过哪几条的哪几处；items 已经是改后的样子。 */
    byUser: Array<{ n: number; fields: TalkField[] }>
    missing: Array<{ n: number; what: 'duration' | 'title' }>
  } | null
  /** 问了还没答的那一句（模型问的或程序问的）。 */
  question: TalkQuestion | null
  /** 用户这句是在选选项：选的是哪一个。 */
  chosen: { label: string; detail?: string } | null
  /** 上一段刚写进去的：「第 2 条」「刚才那个」没有别的所指时指它们。 */
  previous: Array<{
    n: number
    kind: string
    title: string
    taskId: Id | null
    blockId: Id | null
    startAt: number | null
    endAt: number | null
  }>
  /** 别的几段里还没确认的条目：算占用，不要重复提出。 */
  others: Array<{ kind: string; title: string; taskId: Id | null; startAt: number | null; endAt: number | null }>
}

// ───────────────────────────── 给模型的回话 ─────────────────────────────

export interface TalkPreviewResult {
  /**
   * shown：用户已经看到这一版，等他确认；written：用户说过同意，已经写进去了；checked：只核对了，没留状态（外部 Agent）；
   * invalid：不合格，没有显示，照 errors 改了再交；stale：这一轮已经不算数了（用户按了停、又说了别的）。
   */
  outcome: 'shown' | 'written' | 'checked' | 'invalid' | 'stale'
  /** 给模型看的英文句子，不带用户内容以外的东西。 */
  errors: string[]
  /** 程序替它丢掉、改动的地方：「Item 3: note is not used for focus.」 */
  notes: string[]
  /** 规范化之后的整份预览。how 是写进去会变成什么。 */
  items: Array<PreviewItemArgs & { how: string }>
  /** start、end 是真正重叠的那段；with 是第几条，或者已有安排的标题。 */
  overlaps: Array<{ n: number; with: number | string; start: string; end: string }>
  laterThanDue: number[]
  missing: Array<{ n: number; what: 'duration' | 'title' }>
  /** 它漏改了用户点名的那条：notes 里写了，这一轮还要再交一次。 */
  again?: boolean
}
