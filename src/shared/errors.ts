// 业务错误码。小程序和 Host 抛出 DaybookError，经协议或 IPC 传给界面，界面按错误码取文案（shared/i18n 的 `error.<code>`）。
// 新增错误码时同时在两份文案字典里加上文案；测试会检查每个错误码都有文案。

/** 错误的可传输形式：只有错误码和系统错误信息，不带用户内容。 */
export interface ErrorInfo {
  code: string
  detail?: string
}

export const ERROR_CODES = [
  // 通用与通道
  'daybook/internal',
  'daybook/invalid-params',
  'daybook/not-found',
  'daybook/channel/closed',
  'daybook/channel/timeout',
  'daybook/channel/unauthenticated',
  'daybook/channel/protocol-mismatch',
  'daybook/channel/proof-mismatch',
  // 数据库
  'daybook/db/unavailable',
  'daybook/db/too-new',
  'daybook/db/write-failed',
  // 项目与任务
  'daybook/project/name-required',
  'daybook/project/archived',
  'daybook/task/title-required',
  'daybook/task/archived',
  'daybook/task/session-open',
  'daybook/task/move-has-history',
  'daybook/task/invalid-due-date',
  'daybook/task/invalid-due-time',
  'daybook/task/invalid-estimate',
  // 项目笔记
  'daybook/note/title-required',
  // 时间块
  'daybook/block/invalid-range',
  'daybook/block/crosses-midnight',
  'daybook/block/task-required',
  'daybook/block/title-required',
  'daybook/block/overlap',
  'daybook/block/changed',
  'daybook/block/has-sessions',
  // 工作会话
  'daybook/session/already-open',
  'daybook/session/not-open',
  'daybook/session/not-ended',
  'daybook/session/invalid-correction',
  'daybook/session/invalid-range',
  'daybook/session/reconcile-pending',
  // 记录
  'daybook/entry/empty',
  'daybook/entry/too-long',
  'daybook/capture/draft-too-long',
  'daybook/entry/target-invalid',
  'daybook/entry/target-changed',
  'daybook/entry/request-reused',
  // 范围、材料与对话
  'daybook/scope/invalid',
  'daybook/scope/over-budget',
  'daybook/scope/base-over-budget',
  'daybook/conversation/start-failed',
  'daybook/conversation/unknown-result',
  'daybook/conversation/not-sharing',
  // 和内置 Agent 的对话（V0.1.9）
  'daybook/talk/busy',
  'daybook/talk/not-live',
  'daybook/talk/missing',
  'daybook/talk/not-yet',
  'daybook/talk/nothing-to-undo',
  'daybook/talk/no-response',
  'daybook/talk/too-many-steps',
  // 行动建议
  'daybook/proposal/not-pending',
  'daybook/proposal/invalid',
  'daybook/proposal/invalid-sources',
  'daybook/proposal/needs-target',
  'daybook/proposal/target-changed',
  'daybook/proposal/in-past',
  'daybook/proposal/needs-decision',
  'daybook/proposal/dependency-failed',
  'daybook/proposal/dependent-block-failed',
  'daybook/proposal/pending-limit',
  'daybook/proposal/too-long',
  // 复盘与规划
  'daybook/review/parse-failed',
  'daybook/review/too-long',
  'daybook/plan/no-windows',
  'daybook/plan/past-date',
  'daybook/plan/no-tasks',
  'daybook/plan/parse-failed',
  // dsh 与模型
  'daybook/host/offline',
  'daybook/host/outdated',
  'daybook/host/unavailable',
  'daybook/host/target-offline',
  'daybook/llm/no-model',
  'daybook/llm/model-gone',
  'daybook/llm/auth',
  'daybook/llm/rate-limit',
  'daybook/llm/network',
  'daybook/llm/timeout',
  'daybook/llm/empty-response',
  'daybook/llm/cancelled',
  'daybook/llm/truncated',
  'daybook/llm/too-long',
  'daybook/llm/failed',
  // 内置 Agent（V0.1.9）：dsh 里的预设或组件用不了；这个会话没接上 daybook 的工具
  'daybook/agent/unavailable',
  'daybook/agent/tools-failed',
  'daybook/coach/unavailable',
  'daybook/coach/create-failed',
  'daybook/coach/prompt-failed',
  // 导出、恢复与清除
  'daybook/export/write-failed',
  'daybook/restore/unreadable',
  'daybook/restore/too-large',
  'daybook/restore/invalid-format',
  'daybook/restore/version-mismatch',
  'daybook/restore/invalid-record',
  'daybook/restore/integrity',
  'daybook/restore/failed',
  'daybook/restore/original-moved',
  'daybook/restore/reopen-failed',
  'daybook/clear/confirm-mismatch',
  'daybook/clear/incomplete',
  // 快捷键、自启、偏好
  'daybook/shortcut/invalid',
  'daybook/shortcut/taken',
  'daybook/shortcut/duplicate',
  'daybook/shortcut/system-conflict',
  // 协作规则文件夹（V0.1.9）
  'daybook/rules/unavailable',
  'daybook/rules/changed',
  'daybook/rules/not-utf8',
  'daybook/autostart/failed',
  'daybook/prefs/write-failed',
  // 运行时与小程序进程
  'daybook/runtime/unsupported',
  'daybook/runtime/download-failed',
  'daybook/runtime/checksum-mismatch',
  'daybook/runtime/disk-space',
  'daybook/runtime/extract-failed',
  'daybook/runtime/unzip-missing',
  'daybook/runtime/locked',
  'daybook/runtime/in-use',
  'daybook/runtime/app-running',
  'daybook/runtime/size-mismatch',
  'daybook/install/failed',
  'daybook/companion/spawn-failed',
  'daybook/companion/handshake-timeout',
  'daybook/companion/protocol-mismatch',
  'daybook/companion/exited',
  'daybook/companion/heartbeat-lost',
  'daybook/companion/stuck',
  'daybook/settings/unavailable',
] as const

export type ErrorCode = typeof ERROR_CODES[number]

/** 小程序和 Host 内部用的业务错误。只带错误码和系统错误信息，不带用户内容。 */
export class DaybookError extends Error {
  readonly code: ErrorCode
  readonly detail: string | undefined

  constructor(code: ErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`)
    this.name = 'DaybookError'
    this.code = code
    this.detail = detail
  }

  toInfo(): ErrorInfo {
    return this.detail === undefined ? { code: this.code } : { code: this.code, detail: this.detail }
  }
}

/** 把任意异常转成 ErrorInfo。非 DaybookError 一律归为 internal，detail 只取 message 的第一行。 */
export function toErrorInfo(error: unknown, fallback: ErrorCode = 'daybook/internal'): ErrorInfo {
  if (error instanceof DaybookError) return error.toInfo()
  const message = error instanceof Error ? error.message : String(error)
  const firstLine = message.split('\n', 1)[0] ?? ''
  return firstLine === '' ? { code: fallback } : { code: fallback, detail: firstLine.slice(0, 300) }
}

/** 判断一个值是否为已知错误码（IPC、协议边界上校验用）。 */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value)
}
