// 恢复文件的读取、解析与校验（design-spec 11.2 第 1 步）。这些纯函数在工作线程里跑（worker.ts），主进程只拿结果；
// 单测也直接调用它们。
// 结果只带错误码和不含内容的说明：系统错误只取错误码，JSON 的语法错误只取「json」和偏移量
// （V8 的 JSON.parse 报错会引用输入的一段，message 本身就可能带着用户的记录，design-spec 7.1、14，审查 SEC-11）；
// 校验器给出的位置只留代码里的名字和行号（contentFreeDetail：文件里多出来的键名也是文件内容）。
// 这个文件和 worker.ts 由 Node 直接按 TypeScript 去掉类型后运行（单测里的工作线程），只能用可擦除的语法，类型导入都写 type。

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { ErrorCode } from '../../../../shared/errors.ts'
import {
  checkExportFile, EXPORT_TABLES, type ExportData, type ExportFile, type ExportTable,
} from '../../../../shared/export-format.ts'

export const PARSE_REQUEST_KIND = 'daybook/restore-parse'

/** 工作线程收到的请求（workerData）。 */
export interface ParseRequest {
  kind: typeof PARSE_REQUEST_KIND
  file: string
  maxBytes: number
}

export type ParseOutcome = { ok: true; file: ExportFile } | { ok: false; code: ErrorCode; detail: string }

function failure(code: ErrorCode, detail: string): ParseOutcome {
  return { ok: false, code, detail }
}

function errno(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'io'
}

/** 读整个文件：先看大小（上限 MAX_RESTORE_BYTES），再一次读完。打开之后按 fstat 判断，文件中途被换掉也不会多读。 */
export function readRestoreBytes(file: string, maxBytes: number): { ok: true; bytes: Uint8Array } | { ok: false; outcome: ParseOutcome } {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    return { ok: false, outcome: failure('daybook/restore/unreadable', errno(error)) }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { ok: false, outcome: failure('daybook/restore/unreadable', 'not-a-file') }
    if (stat.size > maxBytes) return { ok: false, outcome: failure('daybook/restore/too-large', 'size') }
    const bytes = new Uint8Array(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (read === 0) break
      offset += read
    }
    // 读的过程中文件变短了：按读到的部分处理（JSON 不完整时下一步会报 json）
    return { ok: true, bytes: offset === bytes.length ? bytes : bytes.subarray(0, offset) }
  } catch (error) {
    return { ok: false, outcome: failure('daybook/restore/unreadable', errno(error)) }
  } finally {
    try {
      closeSync(fd)
    } catch {
      // 关不掉不影响已经读到的内容
    }
  }
}

/** V8 的 JSON 语法错误只取偏移量：`... at position 42` 里的数字（和 logger.ts 的 parseFailureFields 同一个取法）。 */
export function jsonFailureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  const match = /\bposition (\d{1,12})\b/.exec(message)
  return match === null ? 'json' : `json at ${match[1]}`
}

type FieldNames = { readonly [K in ExportTable]: ReadonlyArray<keyof ExportData[K][number] & string> }

/** 各表在文件里的字段名（shared/export-format.ts 的行类型；和 tables.ts 的对应表一致，测试核对）。 */
export const EXPORT_FIELD_NAMES: FieldNames = {
  projectFolders: ['id', 'name'],
  projects: ['id', 'folderId', 'name', 'intent', 'color', 'archivedAt', 'createdAt', 'updatedAt'],
  notes: ['id', 'projectId', 'title', 'body', 'createdAt', 'updatedAt'],
  tasks: [
    'id', 'projectId', 'title', 'status', 'description', 'dueDate', 'dueTime', 'estimateMinutes', 'archivedAt', 'completedAt', 'source', 'proposalId',
    'createdAt', 'updatedAt',
  ],
  timeBlocks: ['id', 'kind', 'taskId', 'projectId', 'title', 'startAt', 'endAt', 'tz', 'note', 'source', 'proposalId', 'createdAt', 'updatedAt'],
  timeBlockChanges: ['id', 'blockId', 'oldStart', 'oldEnd', 'newStart', 'newEnd', 'changedAt', 'source', 'proposalId'],
  focusItems: ['id', 'title'],
  workSessions: [
    'id', 'taskId', 'blockId', 'focusTitle', 'status', 'reconcilePending', 'startedAt', 'endedAt', 'lastActivityAt', 'tz', 'pauseCount',
    'createdAt', 'updatedAt', 'proposalId', 'projectId',
  ],
  sessionIntervals: ['id', 'sessionId', 'startAt', 'endAt'],
  sessionCorrections: ['id', 'sessionId', 'kind', 'oldValue', 'newValue', 'correctedAt', 'note'],
  sessionOriginals: ['sessionId', 'startedAt', 'endedAt', 'intervals'],
  entries: [
    'id', 'body', 'recordedAt', 'tz', 'projectId', 'taskId', 'sessionId', 'sourceKind', 'sourceRef', 'clientRequestId', 'requestHash',
    'createdAt', 'updatedAt',
  ],
  conversations: [
    'id', 'status', 'mode', 'scope', 'scopeKey', 'snapshot', 'sharing', 'includeNew', 'projectId', 'taskId', 'openingQuestion',
    'dshSessionId', 'hostProfile', 'model', 'startedAt', 'createdAt', 'updatedAt',
  ],
  conversationReturnedIds: ['conversationId', 'materialId', 'firstReturnedAt'],
  reviews: ['id', 'scope', 'scopeKey', 'projectIds', 'status', 'currentVersionId', 'createdAt', 'updatedAt'],
  reviewVersions: ['id', 'reviewId', 'versionNo', 'snapshot', 'rawText', 'parsed', 'check', 'edits', 'model', 'usage', 'generatedAt'],
  plans: ['id', 'request', 'currentVersionId', 'createdAt', 'updatedAt'],
  planVersions: ['id', 'planId', 'versionNo', 'request', 'snapshot', 'rawText', 'parsed', 'edits', 'model', 'usage', 'generatedAt'],
  proposals: [
    'id', 'kind', 'originKind', 'originId', 'fields', 'sourceIds', 'reason', 'sourceCheck', 'dependsOn', 'status', 'result',
    'idempotencyKey', 'argsHash', 'createdAt', 'decidedAt',
  ],
  scopeMemory: ['scopeKey', 'excluded', 'updatedAt'],
  talks: ['id', 'date', 'startedAt', 'kind', 'state', 'live', 'sessionId', 'mergedInto', 'data', 'updatedAt'],
  talkObjects: ['objectId', 'talkId', 'n', 'created', 'date'],
}

/** 文件头的键（ExportFile）。 */
const HEAD_KEYS: ReadonlyArray<keyof ExportFile> = [
  'format', 'formatVersion', 'schemaVersion', 'exportedAt', 'timeZone', 'appVersion', 'routineProjectId', 'counts', 'data',
]

/** 校验说明里可以原样带出的名字：文件头的键、表名、字段名。全是代码里定义的名字，不是文件内容。 */
const KNOWN_NAMES: ReadonlySet<string> = new Set<string>([...HEAD_KEYS, ...EXPORT_TABLES, ...Object.values(EXPORT_FIELD_NAMES).flat()])

/** 说明里替代文件里多出来的键的记号。 */
export const UNKNOWN_KEY = '(unknown key)'
/** 说明的长度上限：位置只由已知的名字和行号组成，正常远短于它。 */
export const MAX_DETAIL_CHARS = 200
/** checkIntegrity 附在位置后面的固定说明。 */
const KNOWN_SUFFIXES = [' duplicate', ' more than one open session']
/** 位置的一段：名字加零到多个下标，例如 `tasks[3]`、`projectIds[0]`、`status`。 */
const SEGMENT = /^([A-Za-z]{1,64})((?:\[\d{1,12}\])*)$/

/**
 * 把校验器给出的位置改成不带文件内容的说明（design-spec 11.2「说明原因（不带文件内容）」）。
 * 坑：shared/validate.ts 的 v.object 和 checkExportFile 遇到多出来的键时把键名原样写进位置（`data.<键>`、`tasks[0].<键>`、
 * 文件头的 `<键>`），键名长度不限、可以写任何东西；界面又会把 detail 附在错误文案后面显示（renderer/i18n.ts 的 describeError）。
 * 这里只放行已知的名字和行号：第一个不认识的段换成 UNKNOWN_KEY，它后面的一律不要（多出来的键里可以有「.」「[」和空格，
 * 后面的段也是键名的一部分）。
 */
export function contentFreeDetail(detail: string): string {
  if (detail === '(root)') return detail
  let path = detail
  let suffix = ''
  for (const known of KNOWN_SUFFIXES) {
    if (path.endsWith(known)) {
      path = path.slice(0, -known.length)
      suffix = known
      break
    }
  }
  const kept: string[] = []
  for (const segment of path.split('.')) {
    const name = SEGMENT.exec(segment)?.[1]
    if (name === undefined || !KNOWN_NAMES.has(name)) {
      kept.push(UNKNOWN_KEY)
      suffix = ''
      break
    }
    kept.push(segment)
  }
  const out = `${kept.join('.')}${suffix}`
  return out.length <= MAX_DETAIL_CHARS ? out : out.slice(0, MAX_DETAIL_CHARS)
}

/** 解码（严格的 UTF-8）→ JSON.parse → 逐表逐行校验与引用完整性（shared/export-format.ts 的 checkExportFile）。 */
export function parseExportBytes(bytes: Uint8Array): ParseOutcome {
  let text: string
  try {
    // fatal：坏的字节不悄悄换成 U+FFFD（那样记录内容会被改掉而不报错）；开头的 BOM 照常去掉
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    // 字符串超过 V8 的长度上限（约 512 MiB 个字符）报 RangeError，按「太大」说明
    if (error instanceof RangeError) return failure('daybook/restore/too-large', 'length')
    return failure('daybook/restore/invalid-format', 'utf-8')
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    if (error instanceof RangeError) return failure('daybook/restore/too-large', 'length')
    return failure('daybook/restore/invalid-format', jsonFailureDetail(error))
  }
  const checked = checkExportFile(value)
  return checked.ok ? { ok: true, file: checked.file } : failure(checked.code, contentFreeDetail(checked.detail))
}

/** 读文件并解析校验（工作线程里做的整件事）。 */
export function parseRestoreFile(file: string, maxBytes: number): ParseOutcome {
  const read = readRestoreBytes(file, maxBytes)
  return read.ok ? parseExportBytes(read.bytes) : read.outcome
}

export function isParseRequest(value: unknown): value is ParseRequest {
  if (typeof value !== 'object' || value === null) return false
  const request = value as Partial<Record<keyof ParseRequest, unknown>>
  return request.kind === PARSE_REQUEST_KIND && typeof request.file === 'string' && typeof request.maxBytes === 'number'
}
