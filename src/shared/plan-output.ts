// 规划输出的解析与程序校验（design-spec 10.8，需求 P-02、P-04）。模型自称「不冲突」不算数。

import type { Id, PlanBlockCheck, PlanItemEdit, PlanOutput, PlanWindow } from './types.ts'
import { extractJsonBlock, parseJsonSafe } from './json-block.ts'
import { checkBlock, overlaps, type ExistingBlock, type TaskFacts } from './time-rules.ts'
import { addDays, isLocalDate, parseLocalDateTime } from './time.ts'

const MAX_TEXT = 1_000
const MAX_ITEMS = 100

export type PlanParseResult = { ok: true; output: PlanOutput } | { ok: false; reason: 'no-json' | 'invalid-json' | 'invalid-shape' }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown, max = MAX_TEXT): string | null {
  return typeof v === 'string' && v.length <= max ? v : null
}

function strList(v: unknown): string[] | null {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > 30) return null
  const out: string[] = []
  for (const x of v) {
    const s = str(x)
    if (s === null) return null
    out.push(s)
  }
  return out
}

function list<T>(v: unknown, item: (x: unknown) => T | null): T[] | null {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > MAX_ITEMS) return null
  const out: T[] = []
  for (const x of v) {
    const r = item(x)
    if (r === null) return null
    out.push(r)
  }
  return out
}

export function parsePlanOutput(raw: string): PlanParseResult {
  const block = extractJsonBlock(raw)
  if (block === null) return { ok: false, reason: 'no-json' }
  const parsed = parseJsonSafe(block)
  if (!parsed.ok) return { ok: false, reason: 'invalid-json' }
  const v = parsed.value
  if (!isRecord(v)) return { ok: false, reason: 'invalid-shape' }
  const blocks = list(v.blocks, (x) => {
    if (!isRecord(x)) return null
    const taskId = x.taskId === null || x.taskId === undefined ? null : str(x.taskId, 64)
    const newTaskIndex = x.newTaskIndex === undefined ? -1 : x.newTaskIndex
    const start = str(x.start, 32)
    const end = str(x.end, 32)
    const reason = str(x.reason ?? '')
    const assumptions = strList(x.assumptions)
    const sources = strList(x.sources)
    if ((x.taskId !== null && x.taskId !== undefined && taskId === null) || typeof newTaskIndex !== 'number' || !Number.isInteger(newTaskIndex)) return null
    if (start === null || end === null || reason === null || assumptions === null || sources === null) return null
    return { taskId, newTaskIndex, start, end, reason, assumptions, sources }
  })
  const newTasks = list(v.newTasks, (x) => {
    if (!isRecord(x)) return null
    const title = str(x.title, 200)
    const reason = str(x.reason ?? '')
    const est = x.estimateMinutes === undefined || x.estimateMinutes === null ? null : x.estimateMinutes
    if (title === null || title.trim() === '' || reason === null) return null
    if (est !== null && (typeof est !== 'number' || !Number.isInteger(est) || est <= 0)) return null
    return { title, estimateMinutes: est, reason }
  })
  const unscheduled = list(v.unscheduled, (x) => {
    if (!isRecord(x)) return null
    const taskId = x.taskId === null || x.taskId === undefined ? null : str(x.taskId, 64)
    const title = str(x.title ?? '', 200)
    const reason = str(x.reason ?? '')
    if (title === null || reason === null) return null
    return { taskId, title, reason }
  })
  const assumptions = strList(v.assumptions)
  if (blocks === null || newTasks === null || unscheduled === null || assumptions === null) return { ok: false, reason: 'invalid-shape' }
  return { ok: true, output: { blocks, newTasks, unscheduled, assumptions } }
}

export interface PlanCheckContext {
  tz: string
  now: number
  windows: readonly PlanWindow[]
  /** 校验时的当前已有时间块（AT-23：生成期间用户改了日历也按当前数据）。 */
  existing: readonly ExistingBlock[]
  /** 任务的当前事实。 */
  tasks: ReadonlyMap<Id, TaskFacts>
}

/** 一条建议块在应用编辑之后的起止与任务。 */
export function effectiveBlock(output: PlanOutput, index: number, edits: Readonly<Record<string, PlanItemEdit>>, tz: string): {
  startAt: number | null
  endAt: number | null
  taskId: Id | null
  newTaskIndex: number
} {
  const b = output.blocks[index]
  const edit = edits[`block.${index}`]
  if (b === undefined) return { startAt: null, endAt: null, taskId: null, newTaskIndex: -1 }
  const startAt = edit?.startAt ?? parseLocalDateTime(b.start, tz)
  // 规划窗口的 24:00 是次日的开始（D32）。只接受它作为规划块的结束，不放宽其他本地时间输入。
  const endDate = b.end.endsWith('T24:00') ? b.end.slice(0, -6) : ''
  const endAt = edit?.endAt ?? parseLocalDateTime(isLocalDate(endDate) ? `${addDays(endDate, 1)}T00:00` : b.end, tz)
  const taskId = edit !== undefined && edit.taskId !== undefined ? edit.taskId : b.taskId
  const newTaskIndex = edit !== undefined && edit.taskId !== undefined && edit.taskId !== null ? -1 : b.newTaskIndex
  return { startAt, endAt, taskId, newTaskIndex }
}

/**
 * 逐条校验建议块：窗口、重叠（已有块与其他建议）、跨午夜、过去、任务状态、截止日期。
 * 来源是否属于实际发送的条目（invalidSources）要看这一版的材料快照，由主进程的规划服务补上。
 */
export function checkPlan(
  output: PlanOutput,
  edits: Readonly<Record<string, PlanItemEdit>>,
  ctx: PlanCheckContext,
): Array<Omit<PlanBlockCheck, 'invalidSources'>> {
  const eff = output.blocks.map((_, i) => effectiveBlock(output, i, edits, ctx.tz))
  return eff.map((b, index) => {
    if (b.startAt === null || b.endAt === null) {
      return { index, startAt: b.startAt, endAt: b.endAt, errors: [{ code: 'invalid-range' }], warnings: [] }
    }
    const isNewTask = b.taskId === null && b.newTaskIndex >= 0 && b.newTaskIndex < output.newTasks.length
    let task: TaskFacts | null = null
    if (isNewTask) task = { exists: true, archived: false, done: false, dueDate: null }
    else if (b.taskId !== null) task = ctx.tasks.get(b.taskId) ?? { exists: false, archived: false, done: false, dueDate: null }
    const result = checkBlock({
      kind: 'task',
      taskId: isNewTask ? `new:${b.newTaskIndex}` : b.taskId,
      title: '',
      startAt: b.startAt,
      endAt: b.endAt,
      tz: ctx.tz,
      task,
      existing: ctx.existing,
      now: ctx.now,
      windows: ctx.windows,
    })
    const errors = [...result.errors]
    if (task !== null && task.exists && task.done) errors.push({ code: 'task-done' })
    const warnings = [...result.warnings]
    // 建议之间也不能重叠。
    const clashes: string[] = []
    eff.forEach((o, j) => {
      if (j !== index && o.startAt !== null && o.endAt !== null && overlaps(b.startAt as number, b.endAt as number, o.startAt, o.endAt)) clashes.push(`plan:${j}`)
    })
    if (clashes.length > 0) warnings.push({ code: 'overlap', detail: clashes.join(',') })
    return { index, startAt: b.startAt, endAt: b.endAt, errors, warnings }
  })
}
