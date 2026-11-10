// 恢复文件的读取、解析与校验（design-spec 11.2 第 1 步）。这些纯函数在工作线程里跑（worker.ts），主进程只拿结果；
// 单测也直接调用它们。
// 结果只带错误码和不含内容的说明：系统错误只取错误码，JSON 的语法错误只取「json」和偏移量
// （V8 的 JSON.parse 报错会引用输入的一段，message 本身就可能带着用户的记录，design-spec 7.1、14，审查 SEC-11）。
// 这个文件和 worker.ts 由 Node 直接按 TypeScript 去掉类型后运行（单测里的工作线程），只能用可擦除的语法，类型导入都写 type。

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { ErrorCode } from '../../../../shared/errors.ts'
import { checkExportFile, type ExportFile } from '../../../../shared/export-format.ts'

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
  return checked.ok ? { ok: true, file: checked.file } : failure(checked.code, checked.detail)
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
