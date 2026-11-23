// 全文搜索（需求 R-05、N-01；design-spec 7.5、D26）。
// - 查询按空白切词，每个词做和索引相同的规范化（NFKC、转小写、控制字符当空白）；多个词取交集。
// - 长度 ≥ 3 的词写成 FTS5 字符串交给 MATCH：两侧加双引号、词里的 " 写成 ""，
//   否则 c++、follow-up、AND、NEAR(、* 会被当成 FTS5 语法而报错（审查 API I-5）。
// - 更短的词（中文常见的两个字）trigram 匹配不了，对索引文本用 LIKE，%、_、转义符本身都先转义。
// - 片段由程序从原文截取（命中位置前后各约 40 个字），不用 FTS 的 snippet()（trigram 下对短词无效）。

import type { DatabaseSync } from 'node:sqlite'
import { DaybookError } from '../../../shared/errors.ts'
import { addDays, isLocalDate, startOfLocalDay } from '../../../shared/time.ts'
import type { EntrySourceKind, Id, SearchHit, SearchQuery, SearchResult } from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import type { DomainContext } from './context.ts'
import { ensure, idOf, LIMITS } from './params.ts'
import { SOURCE_KINDS } from './rows.ts'
import { joinFields, normalizeText } from './search-index.ts'
import { int, manyOnce, oneOf, placeholders, str, strOrNull, type Param, type Row } from './sql.ts'

const QUERY_CHECK = v.object({
  text: v.string({ max: LIMITS.query }),
  projectId: v.optional(idOf('project')),
  taskId: v.optional(idOf('task')),
  from: v.optional(v.test(isLocalDate)),
  to: v.optional(v.test(isLocalDate)),
  sourceKinds: v.optional(v.array(v.literal('user', 'ai_conversation', 'review_insight'), { max: SOURCE_KINDS.length })),
  includeInbox: v.boolean(),
  includeArchived: v.boolean(),
  limit: v.number({ integer: true, min: 1, max: 200 }),
  offset: v.number({ integer: true, min: 0, max: 1_000_000 }),
})

/** 命中位置前后各取多少个字。 */
const SNIPPET_CONTEXT = 40
const ELLIPSIS = '…'
// LIKE 的转义符用代码生成，避免源码里出现需要再转义的反斜杠
const LIKE_ESCAPE = String.fromCharCode(92)

/** 切词并规范化；去掉重复的词。控制字符在规范化里已换成空格，所以也是分隔符（U+0000 进不了 MATCH 和 LIKE）。 */
export function searchTerms(text: string): string[] {
  return [...new Set(normalizeText(text).split(/\s+/).filter(term => term !== ''))]
}

/** 写成 FTS5 字符串：两侧加双引号，词里的双引号写成两个。 */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

/** LIKE 模式：%、_ 和转义符本身前面加转义符，两侧加 %。 */
export function likePattern(term: string): string {
  let escaped = ''
  for (const ch of term) escaped += ch === '%' || ch === '_' || ch === LIKE_ESCAPE ? LIKE_ESCAPE + ch : ch
  return `%${escaped}%`
}

/** trigram 能处理的词：至少 3 个字。trigram 分词按 Unicode 码点切，这里也按码点计数。 */
function isLongTerm(term: string): boolean {
  return Array.from(term).length >= 3
}

/**
 * 从原文截取片段：在原文里找第一个命中的词，前后各取约 40 个字；找不到时取开头。
 * 规范化可能改变长度（全角转半角、连字展开），所以逐个码点规范化并记下它在原文里的位置。
 */
export function buildSnippet(original: string, terms: readonly string[]): string {
  const chars = Array.from(original)
  let normalized = ''
  const origin: number[] = []
  chars.forEach((ch, index) => {
    const n = normalizeText(ch)
    for (let k = 0; k < n.length; k++) origin.push(index)
    normalized += n
  })
  let start = 0
  let end = Math.min(chars.length, SNIPPET_CONTEXT * 2)
  for (const term of terms) {
    const pos = normalized.indexOf(term)
    if (pos === -1) continue
    const hitStart = origin[pos] ?? 0
    const hitEnd = (origin[pos + term.length - 1] ?? hitStart) + 1
    start = Math.max(0, hitStart - SNIPPET_CONTEXT)
    end = Math.min(chars.length, hitEnd + SNIPPET_CONTEXT)
    break
  }
  const body = chars.slice(start, end).join('').replace(/\s+/g, ' ').trim()
  return `${start > 0 ? ELLIPSIS : ''}${body}${end < chars.length ? ELLIPSIS : ''}`
}

interface Clause {
  sql: string
  params: Param[]
}

/** 来源类型过滤只针对记录；选了部分类型时任务和项目不参与（选全三种等于不过滤）。 */
function restrictsToEntries(kinds: readonly EntrySourceKind[] | undefined): boolean {
  return kinds !== undefined && kinds.length > 0 && !SOURCE_KINDS.every(kind => kinds.includes(kind))
}

export function searchService(ctx: DomainContext) {
  const { db } = ctx

  function query(params: SearchQuery): SearchResult {
    ensure(QUERY_CHECK, params)
    if (params.from !== undefined && params.to !== undefined && params.from > params.to) throw new DaybookError('daybook/invalid-params', 'to')
    const terms = searchTerms(params.text)
    if (terms.length === 0) return { hits: [], hasMore: false }

    // 命中的索引行：长词一个 MATCH（AND 连接），短词各一个 LIKE
    const longTerms = terms.filter(isLongTerm)
    const shortTerms = terms.filter(term => !isLongTerm(term))
    const matchConds: string[] = []
    const matchParams: Param[] = []
    if (longTerms.length > 0) {
      matchConds.push('search_index MATCH ?')
      matchParams.push(longTerms.map(ftsPhrase).join(' AND '))
    }
    for (const term of shortTerms) {
      matchConds.push('text LIKE ? ESCAPE ?')
      matchParams.push(likePattern(term), LIKE_ESCAPE)
    }

    // 日期范围按本机日历日，含首尾两天（C-05、7.4）
    const tz = ctx.tz()
    const start = params.from === undefined ? null : startOfLocalDay(params.from, tz)
    // 日期的上界没有可表示的次日；选中最后一天时没有额外的上限条件。
    const end = params.to === undefined || params.to === '9999-12-31' ? null : startOfLocalDay(addDays(params.to, 1), tz)
    const dateClause = (column: string): Clause => {
      const sql: string[] = []
      const values: Param[] = []
      if (start !== null) {
        sql.push(`${column} >= ?`)
        values.push(start)
      }
      if (end !== null) {
        sql.push(`${column} < ?`)
        values.push(end)
      }
      return { sql: sql.map(s => ` AND ${s}`).join(''), params: values }
    }

    const parts: Clause[] = []
    parts.push(entryPart(params, dateClause('e.recorded_at')))
    if (!restrictsToEntries(params.sourceKinds)) {
      parts.push(taskPart(params, dateClause('t.updated_at')))
      // 按任务过滤时项目不算命中
      if (params.taskId === undefined) parts.push(projectPart(params, dateClause('p.updated_at')))
    }

    // 按时间倒序；同一时刻按记录、任务、项目（越具体越靠前），再按 ID，翻页结果稳定
    const sql = `WITH matched(fts_rowid) AS MATERIALIZED (SELECT rowid FROM search_index WHERE ${matchConds.join(' AND ')})
      SELECT kind, id, at FROM (${parts.map(p => p.sql).join(' UNION ALL ')})
      ORDER BY at DESC, CASE kind WHEN 'entry' THEN 0 WHEN 'task' THEN 1 ELSE 2 END, id LIMIT ? OFFSET ?`
    const rows = manyOnce(db, sql, [...matchParams, ...parts.flatMap(p => p.params), params.limit + 1, params.offset])
    const page = rows.slice(0, params.limit)
    return { hits: buildHits(db, page, terms), hasMore: rows.length > params.limit }
  }

  return { query }
}

export type SearchService = ReturnType<typeof searchService>

function entryPart(params: SearchQuery, date: Clause): Clause {
  let sql = `SELECT 'entry' AS kind, e.id AS id, e.recorded_at AS at
    FROM matched x JOIN search_map m ON m.fts_rowid = x.fts_rowid AND m.kind = 'entry'
    JOIN entries e ON e.id = m.ref_id
    LEFT JOIN tasks t ON t.id = e.task_id
    LEFT JOIN projects p ON p.id = e.project_id
    WHERE 1 = 1`
  const values: Param[] = []
  if (params.projectId !== undefined) {
    sql += ' AND e.project_id = ?'
    values.push(params.projectId)
  }
  if (params.taskId !== undefined) {
    sql += ' AND e.task_id = ?'
    values.push(params.taskId)
  }
  sql += date.sql
  values.push(...date.params)
  const kinds = params.sourceKinds
  if (kinds !== undefined && kinds.length > 0) {
    sql += ` AND e.source_kind IN (${placeholders(kinds.length)})`
    values.push(...kinds)
  }
  if (!params.includeInbox) sql += ' AND (e.project_id IS NOT NULL OR e.task_id IS NOT NULL)'
  // 记录的 project_id 在写入时由任务推导，所以项目归档只看 p；任务归档看 t
  if (!params.includeArchived) sql += ' AND (t.id IS NULL OR t.archived_at IS NULL) AND (p.id IS NULL OR p.archived_at IS NULL)'
  return { sql, params: values }
}

function taskPart(params: SearchQuery, date: Clause): Clause {
  let sql = `SELECT 'task' AS kind, t.id AS id, t.updated_at AS at
    FROM matched x JOIN search_map m ON m.fts_rowid = x.fts_rowid AND m.kind = 'task'
    JOIN tasks t ON t.id = m.ref_id
    LEFT JOIN projects p ON p.id = t.project_id
    WHERE 1 = 1`
  const values: Param[] = []
  if (params.projectId !== undefined) {
    sql += ' AND t.project_id = ?'
    values.push(params.projectId)
  }
  if (params.taskId !== undefined) {
    sql += ' AND t.id = ?'
    values.push(params.taskId)
  }
  sql += date.sql
  values.push(...date.params)
  if (!params.includeArchived) sql += ' AND t.archived_at IS NULL AND (p.id IS NULL OR p.archived_at IS NULL)'
  return { sql, params: values }
}

function projectPart(params: SearchQuery, date: Clause): Clause {
  let sql = `SELECT 'project' AS kind, p.id AS id, p.updated_at AS at
    FROM matched x JOIN search_map m ON m.fts_rowid = x.fts_rowid AND m.kind = 'project'
    JOIN projects p ON p.id = m.ref_id
    WHERE 1 = 1`
  const values: Param[] = []
  if (params.projectId !== undefined) {
    sql += ' AND p.id = ?'
    values.push(params.projectId)
  }
  sql += date.sql
  values.push(...date.params)
  if (!params.includeArchived) sql += ' AND p.archived_at IS NULL'
  return { sql, params: values }
}

/** 给这一页的命中补上原文片段、归属与时间（每类一次查询）。 */
function buildHits(db: DatabaseSync, page: readonly Row[], terms: readonly string[]): SearchHit[] {
  const ids = (kind: string): Id[] => page.filter(row => str(row, 'kind') === kind).map(row => str(row, 'id'))
  const details = new Map<string, SearchHit>()

  const entryIds = ids('entry')
  if (entryIds.length > 0) {
    for (const row of manyOnce(db, `SELECT e.id, e.body, e.recorded_at, e.task_id, e.project_id, e.source_kind, t.title AS t_title, p.name AS p_name
      FROM entries e LEFT JOIN tasks t ON t.id = e.task_id LEFT JOIN projects p ON p.id = e.project_id
      WHERE e.id IN (${placeholders(entryIds.length)})`, entryIds)) {
      details.set(`entry:${str(row, 'id')}`, {
        kind: 'entry',
        id: str(row, 'id'),
        snippet: buildSnippet(str(row, 'body'), terms),
        at: int(row, 'recorded_at'),
        taskId: strOrNull(row, 'task_id'),
        taskTitle: strOrNull(row, 't_title'),
        projectId: strOrNull(row, 'project_id'),
        projectName: strOrNull(row, 'p_name'),
        sourceKind: oneOf(str(row, 'source_kind'), SOURCE_KINDS),
      })
    }
  }

  const taskIds = ids('task')
  if (taskIds.length > 0) {
    for (const row of manyOnce(db, `SELECT t.id, t.title, t.description, t.updated_at, t.project_id, p.name AS p_name
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id IN (${placeholders(taskIds.length)})`, taskIds)) {
      const title = str(row, 'title')
      details.set(`task:${str(row, 'id')}`, {
        kind: 'task',
        id: str(row, 'id'),
        snippet: buildSnippet(joinFields(title, str(row, 'description')), terms),
        at: int(row, 'updated_at'),
        taskId: str(row, 'id'),
        taskTitle: title,
        projectId: strOrNull(row, 'project_id'),
        projectName: strOrNull(row, 'p_name'),
        sourceKind: null,
      })
    }
  }

  const projectIds = ids('project')
  if (projectIds.length > 0) {
    for (const row of manyOnce(db, `SELECT id, name, intent, updated_at FROM projects WHERE id IN (${placeholders(projectIds.length)})`,
      projectIds)) {
      const name = str(row, 'name')
      details.set(`project:${str(row, 'id')}`, {
        kind: 'project',
        id: str(row, 'id'),
        snippet: buildSnippet(joinFields(name, str(row, 'intent')), terms),
        at: int(row, 'updated_at'),
        taskId: null,
        taskTitle: null,
        projectId: str(row, 'id'),
        projectName: name,
        sourceKind: null,
      })
    }
  }

  const hits: SearchHit[] = []
  for (const row of page) {
    const hit = details.get(`${str(row, 'kind')}:${str(row, 'id')}`)
    if (hit !== undefined) hits.push(hit)
  }
  return hits
}
