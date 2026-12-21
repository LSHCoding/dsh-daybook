// 复盘输出的解析与校验（design-spec 10.6、10.7）。解析失败不保存为复盘版本（D23）。

import type { Id, ProgramStats, ReviewCheck, ReviewItemCheck, ReviewOutput, ReviewSection } from './types.ts'
import { extractJsonBlock, parseJsonSafe } from './json-block.ts'
import { checkCitations } from './citations.ts'
import { STAT_METRICS } from './prompts/review.ts'

const MAX_TEXT = 2_000
const MAX_ITEMS = 60
const MAX_SOURCES = 30

export type ReviewParseResult = { ok: true; output: ReviewOutput } | { ok: false; reason: 'no-json' | 'invalid-json' | 'invalid-shape' }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function text(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length <= max ? v : null
}

function sources(v: unknown, maxItems: number, maxId: number): Id[] | null {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > maxItems) return null
  const out: Id[] = []
  for (const s of v) {
    if (typeof s !== 'string' || s.length > maxId) return null
    out.push(s)
  }
  return out
}

function list<T>(v: unknown, maxItems: number, item: (x: unknown) => T | null): T[] | null {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > maxItems) return null
  const out: T[] = []
  for (const x of v) {
    const parsed = item(x)
    if (parsed === null) return null
    out.push(parsed)
  }
  return out
}

/** 解析模型回复。类型不对就整体判为不合格（V-02「未能解析为结构化复盘」），缺少的可选部分按空处理。 */
export function parseReviewOutput(raw: string): ReviewParseResult {
  const block = extractJsonBlock(raw)
  if (block === null) return { ok: false, reason: 'no-json' }
  const parsed = parseJsonSafe(block)
  if (!parsed.ok) return { ok: false, reason: 'invalid-json' }
  return reviewOutputOf(parsed.value, 'model')
}

/** 读已保存的结构化版本，不把新的模型输出限额套到历史正文上。 */
export function parseStoredReviewOutput(raw: string): ReviewParseResult {
  const parsed = parseJsonSafe(raw)
  return parsed.ok ? reviewOutputOf(parsed.value, 'stored') : { ok: false, reason: 'invalid-json' }
}

function reviewOutputOf(v: unknown, from: 'model' | 'stored'): ReviewParseResult {
  if (!isRecord(v)) return { ok: false, reason: 'invalid-shape' }
  const maxItems = from === 'model' ? MAX_ITEMS : Infinity
  const readText = (value: unknown): string | null => text(value, from === 'model' ? MAX_TEXT : Infinity)
  const readSources = (value: unknown): Id[] | null => sources(value, from === 'model' ? MAX_SOURCES : Infinity, from === 'model' ? 64 : Infinity)

  let goal: ReviewOutput['goal'] = { text: '', missing: true }
  if (v.goal !== undefined && v.goal !== null) {
    if (!isRecord(v.goal)) return { ok: false, reason: 'invalid-shape' }
    const t = readText(v.goal.text ?? '')
    const missing = v.goal.missing === undefined ? false : v.goal.missing
    if (t === null || typeof missing !== 'boolean') return { ok: false, reason: 'invalid-shape' }
    goal = { text: t, missing }
  }
  const facts = list(v.facts, maxItems, (x) => {
    if (!isRecord(x)) return null
    const t = readText(x.text)
    const s = readSources(x.sources)
    return t === null || s === null ? null : { text: t, sources: s }
  })
  const practices = list(v.practices, maxItems, (x) => {
    if (!isRecord(x)) return null
    const t = readText(x.text)
    const s = readSources(x.sources)
    const kind: 'observed' | 'interpretation' | null = x.kind === 'observed' || x.kind === 'interpretation' ? x.kind : null
    return t === null || s === null || kind === null ? null : { text: t, kind, sources: s }
  })
  const explanations = list(v.explanations, maxItems, (x) => {
    if (!isRecord(x)) return null
    const t = readText(x.text)
    const s = readSources(x.sources)
    const kind: 'hypothesis' | 'unknown' | null = x.kind === 'hypothesis' || x.kind === 'unknown' ? x.kind : null
    return t === null || s === null || kind === null ? null : { text: t, kind, sources: s }
  })
  const plain = (x: unknown): { text: string } | null => {
    if (!isRecord(x)) return null
    const t = readText(x.text)
    return t === null ? null : { text: t }
  }
  const questions = list(v.questions, maxItems, plain)
  const nextSteps = list(v.nextSteps, maxItems, plain)
  const statsQuoted = list(v.statsQuoted, maxItems, (x) => {
    if (!isRecord(x) || typeof x.metric !== 'string' || typeof x.value !== 'number' || !Number.isFinite(x.value)) return null
    return { metric: from === 'model' ? x.metric.slice(0, 64) : x.metric, value: x.value }
  })
  if (facts === null || practices === null || explanations === null || questions === null || nextSteps === null || statsQuoted === null) {
    return { ok: false, reason: 'invalid-shape' }
  }
  return { ok: true, output: { goal, facts, practices, explanations, questions, nextSteps, statsQuoted } }
}

/** 取 ProgramStats 里某个指标的值；不认识的指标返回 null。 */
export function statValue(stats: ProgramStats, metric: string): number | null {
  if (!(STAT_METRICS as readonly string[]).includes(metric)) return null
  const [group, key] = metric.split('.') as [keyof ProgramStats, string]
  const g = stats[group]
  if (g === null || typeof g !== 'object') return null
  const value = (g as unknown as Record<string, unknown>)[key]
  return typeof value === 'number' ? value : null
}

/** 引用与统计校验（X-05）：无效来源、事实缺少来源、与程序统计不符。 */
export function checkReview(output: ReviewOutput, allowed: ReadonlySet<Id>, stats: ProgramStats): ReviewCheck {
  const items: Record<string, ReviewItemCheck> = {}
  let hasProblems = false
  const sections: Array<[ReviewSection, Array<{ sources: Id[] }>]> = [
    ['facts', output.facts],
    ['practices', output.practices],
    ['explanations', output.explanations],
  ]
  for (const [section, list] of sections) {
    list.forEach((item, index) => {
      const { valid, invalid } = checkCitations(item.sources, allowed)
      const missingSources = section === 'facts' && valid.length === 0
      if (invalid.length > 0 || missingSources) {
        items[`${section}.${index}`] = { invalidSources: invalid, missingSources }
        hasProblems = true
      }
    })
  }
  const statsMismatches: ReviewCheck['statsMismatches'] = []
  for (const q of output.statsQuoted) {
    const actual = statValue(stats, q.metric)
    if (actual === null || actual !== q.value) {
      statsMismatches.push({ metric: q.metric, quoted: q.value, actual })
      hasProblems = true
    }
  }
  return { items, statsMismatches, hasProblems }
}
