// 复盘（需求 V-01 至 V-06、AT-17、AT-19、AT-20、AT-24；design-spec 7.2 reviews、10.6、10.7，D19、D23）。
//
// - 生成：范围只能是项目、日期范围、项目 + 日期范围（10.1）。发送时按当前数据重新收集（排除项按 ID 保留，超限状态以这次为准，
//   X-01 边界），记下这次的排除项（生成失败时范围和排除项照样保留，AT-24「不丢输入」），组装提示词（shared/prompts/review.ts），
//   交给生成任务（gen-jobs.ts）。没有记录时的提前提示在 materials.preview 的 noEntries 里（AT-17）。
// - 结束：解析（shared/review-output.ts）失败不存任何版本，原文留在生成任务里直到用户看过（D23）；成功后按实际发送的条目和
//   程序统计校验引用（10.6），存为新的草稿版本：快照（只存引用）、原文、解析结果、校验结果、用量、模型。
//   重新生成是同一份复盘的新版本，旧版本连同用户的编辑都留着（V-04）；状态回到草稿，新版本要用户再保存。
// - 编辑：edits_json 记下编辑后的文字和模型原文（「已编辑」，可查看原文）；改回原文就去掉这条编辑。解析结果本身不改。
// - 来源芯片：快照里每条来源现在的状态（正常 / 已修改 / 已删除，AT-19），按快照的更新时间比对，不改写旧复盘。
// - 删除：只删复盘和它的版本；它产生的建议留着，可以同时拒绝待确认的（需求覆盖审查 14）；从它保留的认识显示「来源已删除」。
// - 导出 Markdown（V-06）：保存位置由注入的函数问用户（系统保存对话框），文件 0600，先写临时文件再改名（同数据导出）。
// - 下一步承接（V-05）：「作为任务」「保留为认识」生成 create_task / save_entry 建议，确定的幂等键
//   review:<版本 ID>:<序号>:<task|entry>，同一次点击重复发来返回同一条建议（审查 SEC-07）；未选择的不入库。
// 日志只记数量、状态和错误码，不记任何正文。

import type { GenerationStarted } from '../../../shared/app-api.ts'
import { DaybookError } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { sentIds, toSnapshot } from '../../../shared/materials.ts'
import { buildReviewPrompt } from '../../../shared/prompts/review.ts'
import { reviewsToMarkdown, reviewToMarkdown, type ReviewMarkdownInput } from '../../../shared/review-markdown.ts'
import { checkReview, parseReviewOutput, parseStoredReviewOutput } from '../../../shared/review-output.ts'
import { localDateOf } from '../../../shared/time.ts'
import type {
  Id, MaterialRequest, MaterialSnapshot, ProposalFields, ProposalView, ReviewDetail, ReviewEdit, ReviewOutput, ReviewSection, ReviewSummary,
  ReviewVersion, Scope, TaskProposalFields,
} from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { parseSnapshot, parseStoredScope } from './ai/records.ts'
import { write, type DomainContext } from './context.ts'
import { errnoOf, writeExportFile } from './dataio/files.ts'
import type { GenDone, GenerationJobs, GenOutcome } from './gen-jobs.ts'
import { emptyReviewOutput, emptySnapshot, parseJsonValue, parseReviewCheck, parseReviewEdits, parseUsage, REVIEW_SECTIONS } from './gen/stored.ts'
import { tGen } from './gen/strings.ts'
import { reviewSummaries } from './loaders.ts'
import { MATERIAL_REQUEST_CHECK, sourceStatuses, type MaterialService } from './materials.ts'
import { dropNul, ensure, idOf, LIMITS } from './params.ts'
import { capText, PROPOSAL_LIMITS, type ProposalService } from './proposals.ts'
import { parseModelInfo } from './rows.ts'
import { exec, int, intOrNull, many, one, oneOf, str, strOrNull, type Row } from './sql.ts'
import { projectReviews } from './timeline.ts'

const PROPOSAL_STATUSES = ['pending', 'created', 'rejected'] as const

/** 导出 Markdown 时系统保存对话框要显示的东西（gen-wiring.ts 交给 Electron）。 */
export interface MarkdownSaveRequest {
  title: string
  /** 写在保存面板顶部的提示（只有 macOS 显示）。 */
  message: string
  /** 建议的文件名，放在「文稿」目录下。 */
  defaultName: string
  /** 文件类型过滤器的名字（只列 .md）。 */
  filterName: string
}

export interface ReviewDeps {
  ctx: DomainContext
  materials: MaterialService
  proposals: ProposalService
  jobs: GenerationJobs
  /** 小程序当前的界面语言（提示词、导出的 Markdown、对话框文案）。 */
  locale: () => Locale
  /** 问用户把导出的 Markdown 存到哪里；取消时返回 null。 */
  chooseSavePath: (request: MarkdownSaveRequest) => Promise<string | null>
}

const GENERATE_CHECK = v.object({
  // 材料请求的字段由 MATERIAL_REQUEST_CHECK 和 materials.build 校验，这里只查生成自己的字段
  scope: v.any(),
  exclusions: v.any(),
  excludeTypes: v.any(),
  truncate: v.any(),
  reviewId: v.optional(idOf('review')),
  hostId: v.optional(v.string({ min: 1, max: 200 })),
})
const JOB_CHECK = v.object({ jobId: v.string({ min: 1, max: 200 }) })
const LIST_CHECK = v.object({ projectId: v.optional(idOf('project')) })
const GET_CHECK = v.object({ id: idOf('review'), versionId: v.optional(idOf('reviewVersion')) })
const EDIT_CHECK = v.object({
  versionId: idOf('reviewVersion'),
  section: v.literal(...REVIEW_SECTIONS),
  index: v.number({ integer: true, min: 0, max: 100_000 }),
  // 长度另查：超长报 review/too-long（说明上限），不报 invalid-params（界面只能显示字段名）
  text: v.string(),
})
const ID_CHECK = v.object({ id: idOf('review') })
const REMOVE_CHECK = v.object({ id: idOf('review'), rejectPending: v.boolean() })
const EXPORT_CHECK = v.object({
  reviewIds: v.optional(v.array(idOf('review'), { min: 1, max: 1_000 })),
  projectId: v.optional(idOf('project')),
  versionId: v.optional(idOf('reviewVersion')),
})
const PROPOSE_CHECK = v.object({ versionId: idOf('reviewVersion'), index: v.number({ integer: true, min: 0, max: 100_000 }), as: v.literal('task', 'insight') })

/** 生成结束时把结果存到哪里：已有的复盘（重新生成）或新建一份；范围、范围键和发送时的快照。 */
interface StoreTarget {
  reviewId: Id | null
  scope: Scope
  scopeKey: string
  snapshot: MaterialSnapshot
}

interface ReviewRow {
  id: Id
  /** 认不出（只可能来自恢复的数据）时为 null。 */
  scope: Scope | null
  scopeKey: string
  status: 'draft' | 'saved'
  currentVersionId: Id | null
}

/** 范围涉及的项目（时间线归属：日期范围复盘出现在每个所选项目的时间线上，10.1）。 */
function projectIdsOf(scope: Scope): Id[] {
  switch (scope.kind) {
    case 'project':
    case 'project-range':
      return [scope.projectId]
    case 'range':
      return [...scope.projectIds]
    case 'task':
      return []
  }
}

/** 一条复盘条目的模型原文；序号不在范围内时报参数错误。 */
function originalText(output: ReviewOutput, section: ReviewSection, index: number): string {
  if (section === 'goal') {
    if (index !== 0) throw new DaybookError('daybook/invalid-params', 'index')
    return output.goal.text
  }
  const item = output[section][index]
  if (item === undefined) throw new DaybookError('daybook/invalid-params', 'index')
  return item.text
}

/** 下一步「作为任务」：第一行作标题，整段放进说明（标题有 200 字上限，用户确认前可以改）。 */
function nextStepTask(text: string, projectId: Id | null): TaskProposalFields {
  const firstLine = text.split('\n', 1)[0]?.trim() ?? ''
  const title = capText(firstLine === '' ? text : firstLine, PROPOSAL_LIMITS.title)
  const description = title === text ? '' : capText(text, PROPOSAL_LIMITS.description)
  return { title, description, projectId, dueDate: null, estimateMinutes: null }
}

export function reviewService(deps: ReviewDeps) {
  const { ctx, materials, proposals, jobs } = deps
  const { db } = ctx

  // ───────────── 读 ─────────────

  function reviewFromRow(row: Row): ReviewRow {
    return {
      id: str(row, 'id'),
      scope: parseStoredScope(parseJsonValue(str(row, 'scope_json'))),
      scopeKey: str(row, 'scope_key'),
      status: str(row, 'status') === 'saved' ? 'saved' : 'draft',
      currentVersionId: strOrNull(row, 'current_version_id'),
    }
  }

  function findReview(id: Id): ReviewRow | null {
    const row = one(db, 'SELECT id, scope_json, scope_key, status, current_version_id FROM reviews WHERE id = ?', id)
    return row === undefined ? null : reviewFromRow(row)
  }

  function loadReview(id: Id): ReviewRow {
    const found = findReview(id)
    if (found === null) throw new DaybookError('daybook/not-found', 'review')
    return found
  }

  /** 范围认不出时用版本快照里的范围（快照也认不出时就是快照替身里的那个）。 */
  function scopeOf(review: ReviewRow, version: ReviewVersion): Scope {
    return review.scope ?? version.snapshot.scope
  }

  function loadVersion(versionId: Id): { review: ReviewRow; version: ReviewVersion } {
    const row = one(db, `SELECT id, review_id, version_no, snapshot_json, parsed_json, check_json, edits_json, model_json, usage_json, generated_at
      FROM review_versions WHERE id = ?`, versionId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'review')
    const review = loadReview(str(row, 'review_id'))
    const generatedAt = int(row, 'generated_at')
    const day = localDateOf(generatedAt, ctx.tz())
    const fallbackScope: Scope = review.scope ?? { kind: 'range', from: day, to: day, projectIds: [], includeInbox: false }
    const snapshot = parseSnapshot(strOrNull(row, 'snapshot_json')) ?? emptySnapshot(fallbackScope, generatedAt, ctx.tz())
    const parsed = parseStoredReviewOutput(str(row, 'parsed_json'))
    const output = parsed.ok ? parsed.output : emptyReviewOutput()
    const version: ReviewVersion = {
      id: str(row, 'id'),
      versionNo: int(row, 'version_no'),
      output,
      check: parseReviewCheck(strOrNull(row, 'check_json')) ?? checkReview(output, sentIds(snapshot), snapshot.stats),
      edits: parseReviewEdits(strOrNull(row, 'edits_json')),
      snapshot,
      model: parseModelInfo(strOrNull(row, 'model_json')),
      usage: parseUsage(strOrNull(row, 'usage_json')),
      generatedAt,
    }
    return { review, version }
  }

  function summaryOf(id: Id): ReviewSummary {
    const summary = reviewSummaries(db, 'r.id = ?', [id])[0]
    if (summary === undefined) throw new DaybookError('daybook/not-found', 'review')
    return summary
  }

  function detail(review: ReviewRow, version: ReviewVersion): ReviewDetail {
    const versions = many(db, 'SELECT id, version_no, generated_at FROM review_versions WHERE review_id = ? ORDER BY version_no', review.id)
      .map(row => ({ id: str(row, 'id'), versionNo: int(row, 'version_no'), generatedAt: int(row, 'generated_at') }))
    const sources: ReviewDetail['sources'] = {}
    for (const source of sourceStatuses(db, version.snapshot.items)) sources[source.ref.id] = source
    const nextSteps = nextStepStatuses(review.id, version.id)
    return { summary: summaryOf(review.id), scope: scopeOf(review, version), version, versions, sources, nextSteps }
  }

  /**
   * 这一版的下一步转成的建议现在是什么状态（只读）：按确定的幂等键 review:<版本 ID>:<序号>:<task|entry> 认。
   * 界面靠它在离开页面再回来、建议在待确认页被确认或拒绝以后还写得出「已加入待确认 / 已创建 / 已拒绝」，不用另存状态。
   */
  function nextStepStatuses(reviewId: Id, versionId: Id): ReviewDetail['nextSteps'] {
    const prefix = `review:${versionId}:`
    const statuses: ReviewDetail['nextSteps'] = {}
    for (const row of many(db, "SELECT idempotency_key, status FROM proposals WHERE origin_kind = 'review' AND origin_id = ?", reviewId)) {
      const key = strOrNull(row, 'idempotency_key')
      if (key === null || !key.startsWith(prefix)) continue
      statuses[key.slice(prefix.length)] = oneOf(str(row, 'status'), PROPOSAL_STATUSES)
    }
    return statuses
  }

  /** 复盘列表（V-04）：全部，或出现在某个项目时间线上的（日期范围复盘出现在每个所选项目上）。新的在前。 */
  function list(params: { projectId?: Id }): ReviewSummary[] {
    ensure(LIST_CHECK, params)
    return params.projectId === undefined ? reviewSummaries(db, '1 = 1', []) : projectReviews(db, params.projectId)
  }

  /** 一份复盘的某个版本（不给版本时是当前版本），带来源的当前状态（AT-19）。 */
  function get(params: { id: Id; versionId?: Id }): ReviewDetail {
    ensure(GET_CHECK, params)
    const review = loadReview(params.id)
    const versionId = params.versionId ?? review.currentVersionId
    if (versionId === null) throw new DaybookError('daybook/not-found', 'review')
    const loaded = loadVersion(versionId)
    if (loaded.review.id !== review.id) throw new DaybookError('daybook/not-found', 'review')
    return detail(review, loaded.version)
  }

  // ───────────── 生成 ─────────────

  /**
   * 生成（或重新生成）复盘（10.7）。Host 接受之后返回 jobId；进度、结束都经 gen.progress 推给界面。
   * 不可用的发送目标、超出预算的材料在发出之前就报错，不留下任何东西（AT-24）。
   */
  async function generate(params: MaterialRequest & { reviewId?: Id; hostId?: string }): Promise<GenerationStarted> {
    ensure(GENERATE_CHECK, params)
    const { scope, exclusions, excludeTypes, truncate } = params
    const request: MaterialRequest = { scope, exclusions, excludeTypes, truncate }
    ensure(MATERIAL_REQUEST_CHECK, request)
    // 复盘的范围：项目、日期范围、项目 + 日期范围（10.1「哪些入口用哪些范围」）
    if (request.scope.kind === 'task') throw new DaybookError('daybook/scope/invalid')
    const existing = params.reviewId === undefined ? null : loadReview(params.reviewId)
    jobs.ensureTarget(params.hostId)
    // 发送时按当前数据重新收集（X-01 边界）：预览之后改了的、删了的都以现在为准
    const built = materials.build(request)
    if (existing !== null && existing.scopeKey !== built.key) throw new DaybookError('daybook/invalid-params', 'reviewId')
    if (built.result.baseOverBudget) throw new DaybookError('daybook/scope/base-over-budget')
    if (built.result.overBudget && !request.truncate) throw new DaybookError('daybook/scope/over-budget')
    write(ctx, [], () => {
      materials.rememberExclusions(built.key, built.toRemember)
    })
    // 另存用户自己逐条排除的 ID，重新生成时只预填这份（见 MaterialSnapshot.requestedExclusions）
    const snapshot = { ...toSnapshot(built.result.package), requestedExclusions: [...request.exclusions] }
    const prompt = buildReviewPrompt(built.result.payload, deps.locale())
    const target = { reviewId: existing?.id ?? null, scope: built.scope, scopeKey: built.key, snapshot }
    ctx.log.info('review: generating', { items: snapshot.items.length, truncated: snapshot.truncated.length, regenerate: existing !== null })
    return await jobs.start({
      kind: 'review',
      purpose: 'daybook-review',
      system: prompt.system,
      user: prompt.user,
      ...(params.hostId === undefined ? {} : { hostId: params.hostId }),
      complete: done => storeVersion(target, done),
    })
  }

  /** 生成结束：解析、校验、存为新的草稿版本（在 gen-jobs 收到 done 时调用）。 */
  function storeVersion(target: StoreTarget, done: GenDone): GenOutcome {
    // 生成期间数据库被恢复或清除过：那个库已经关了，结果不能写进换上来的库（范围里的对象可能都不在了）
    if (!db.isOpen) throw new DaybookError('daybook/db/unavailable')
    // node:sqlite 读 TEXT 时会在 U+0000 处截断（params.ts 的 dropNul）：原文先去掉它
    const raw = dropNul(done.text)
    const parsed = parseReviewOutput(raw)
    if (!parsed.ok) {
      ctx.log.info('review: output not parsed', { reason: parsed.reason })
      return { kind: 'parse-failed' }
    }
    const check = checkReview(parsed.output, sentIds(target.snapshot), target.snapshot.stats)
    return write(ctx, ['reviews'], () => {
      const now = ctx.now()
      let reviewId = target.reviewId
      if (reviewId === null) {
        reviewId = newId('review')
        exec(db, `INSERT INTO reviews (id, scope_json, scope_key, project_ids_json, status, current_version_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'draft', NULL, ?, ?)`, reviewId, JSON.stringify(target.scope), target.scopeKey,
        JSON.stringify(projectIdsOf(target.scope)), now, now)
      } else if (findReview(reviewId) === null) {
        // 重新生成期间用户删掉了这份复盘：不让它借新版本复活
        throw new DaybookError('daybook/not-found', 'review')
      }
      const versionNo = int(one(db, 'SELECT COALESCE(MAX(version_no), 0) AS n FROM review_versions WHERE review_id = ?', reviewId) ?? { n: 0 }, 'n') + 1
      const versionId = newId('reviewVersion')
      exec(db, `INSERT INTO review_versions (id, review_id, version_no, snapshot_json, raw_text, parsed_json, check_json, edits_json, model_json,
        usage_json, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
      versionId, reviewId, versionNo, JSON.stringify(target.snapshot), raw, JSON.stringify(parsed.output), JSON.stringify(check),
      done.model === null ? null : JSON.stringify(done.model), done.usage === null ? null : JSON.stringify(done.usage), now)
      exec(db, "UPDATE reviews SET current_version_id = ?, status = 'draft', updated_at = ? WHERE id = ?", versionId, now, reviewId)
      ctx.log.info('review: version stored', { versionNo, problems: check.hasProblems })
      return { kind: 'stored', target: { id: reviewId, versionId } }
    })
  }

  function cancel(params: { jobId: string }): Record<string, never> {
    ensure(JOB_CHECK, params)
    jobs.cancel(params.jobId, 'review')
    return {}
  }

  // ───────────── 草稿管理 ─────────────

  /** 编辑一条（V-04）：edits_json 记下编辑后的文字和模型原文；改回原文就去掉「已编辑」。 */
  function editItem(params: { versionId: Id; section: ReviewSection; index: number; text: string }): ReviewDetail {
    ensure(EDIT_CHECK, params)
    if (params.text.length > LIMITS.text) throw new DaybookError('daybook/review/too-long')
    return write(ctx, ['reviews'], () => {
      const { review, version } = loadVersion(params.versionId)
      const key = `${params.section}.${params.index}`
      // 解析结果从不改写，模型原文一直在 output 里；序号也按它核对
      const original = originalText(version.output, params.section, params.index)
      const text = dropNul(params.text)
      const now = ctx.now()
      const edits: Record<string, ReviewEdit> = Object.fromEntries(Object.entries(version.edits).filter(([k]) => k !== key))
      if (text !== original) edits[key] = { text, original, editedAt: now }
      exec(db, 'UPDATE review_versions SET edits_json = ? WHERE id = ?', JSON.stringify(edits), version.id)
      exec(db, 'UPDATE reviews SET updated_at = ? WHERE id = ?', now, review.id)
      return detail(review, { ...version, edits })
    })
  }

  /** 保存（状态改为「已保存」）。 */
  function save(params: { id: Id }): ReviewDetail {
    ensure(ID_CHECK, params)
    write(ctx, ['reviews'], () => {
      const review = loadReview(params.id)
      exec(db, "UPDATE reviews SET status = 'saved', updated_at = ? WHERE id = ?", ctx.now(), review.id)
    })
    return get({ id: params.id })
  }

  /** 删除（V-04）：复盘和它的版本；rejectPending 时同时拒绝它产生的待确认建议（需求覆盖审查 14）。 */
  function remove(params: { id: Id; rejectPending: boolean }): Record<string, never> {
    ensure(REMOVE_CHECK, params)
    return write(ctx, ['reviews', 'entries'], (also) => {
      const review = loadReview(params.id)
      if (params.rejectPending && proposals.rejectPendingOf('review', review.id) > 0) also('proposals')
      exec(db, 'DELETE FROM reviews WHERE id = ?', review.id)
      ctx.log.info('review: removed')
      return {}
    })
  }

  // ───────────── 导出 ─────────────

  function markdownInput(id: Id, locale: Locale, versionId?: Id): ReviewMarkdownInput {
    const review = loadReview(id)
    const wanted = versionId ?? review.currentVersionId
    if (wanted === null) throw new DaybookError('daybook/not-found', 'review')
    const loaded = loadVersion(wanted)
    if (loaded.review.id !== review.id) throw new DaybookError('daybook/not-found', 'review')
    const { version } = loaded
    const sources: ReviewDetail['sources'] = {}
    for (const source of sourceStatuses(db, version.snapshot.items)) sources[source.ref.id] = source
    return { locale, scopeLabel: version.snapshot.scopeLabel, status: review.status, tz: ctx.tz(), version, sources }
  }

  /** 导出 Markdown（V-06）：单篇或按项目批量。用户取消保存时返回 path: null。 */
  async function exportMarkdown(params: { reviewIds?: Id[]; projectId?: Id; versionId?: Id }): Promise<{ path: string | null }> {
    ensure(EXPORT_CHECK, params)
    if ((params.reviewIds === undefined) === (params.projectId === undefined)) throw new DaybookError('daybook/invalid-params', 'reviewIds')
    // versionId 只给单篇导出用：复盘页停在旧版本时导出屏幕上这一版；批量导出一律用各自的当前版本
    if (params.versionId !== undefined && params.reviewIds?.length !== 1) throw new DaybookError('daybook/invalid-params', 'versionId')
    // 按项目导出只含这个项目自己范围的复盘，和列表的分组、确认框写的份数同一口径。坑：projectReviews 还带着选中这个项目的
    // 日期范围复盘（时间线要显示它们），那些复盘里有别的项目的内容，用户点的是「导出这个项目的复盘」，不能夹带进文件
    const ids = params.reviewIds === undefined
      ? projectReviews(db, params.projectId ?? '').filter(review => review.projectId === params.projectId).map(review => review.id).reverse()
      : [...new Set(params.reviewIds)]
    if (ids.length === 0) throw new DaybookError('daybook/not-found', 'review')
    // 先确认都在，再弹对话框；写文件之前按当时的数据重新生成正文（对话框可能开了很久）
    for (const id of ids) loadReview(id)
    const locale = deps.locale()
    const day = localDateOf(ctx.now(), ctx.tz())
    const path = await deps.chooseSavePath({
      title: tGen(locale, 'export.title'),
      message: tGen(locale, 'export.message'),
      defaultName: ids.length === 1 ? `daybook-review-${day}.md` : `daybook-reviews-${day}.md`,
      filterName: tGen(locale, 'export.filter'),
    })
    if (path === null) return { path: null }
    const inputs = ids.map(id => markdownInput(id, locale, params.versionId))
    const first = inputs[0]
    const text = inputs.length === 1 && first !== undefined ? reviewToMarkdown(first) : reviewsToMarkdown(inputs)
    try {
      await writeExportFile(path, text)
    } catch (error) {
      ctx.log.warn('review: export write failed', { error: errnoOf(error) })
      throw new DaybookError('daybook/export/write-failed', errnoOf(error))
    }
    ctx.log.info('review: exported', { reviews: inputs.length })
    return { path }
  }

  // ───────────── 下一步承接 ─────────────

  /** 范围里唯一的、没有归档的项目：下一步建议的默认归属（用户确认前可以改）。 */
  function defaultProject(scope: Scope): Id | null {
    const ids = projectIdsOf(scope)
    const only = ids.length === 1 ? ids[0] : undefined
    if (only === undefined) return null
    const row = one(db, 'SELECT archived_at FROM projects WHERE id = ?', only)
    return row === undefined || intOrNull(row, 'archived_at') !== null ? null : only
  }

  /**
   * 「作为任务」「保留为认识」（V-05）：生成一条待确认的建议，来源是这份复盘。用的是用户看到的文字（编辑过就用编辑后的）。
   * 确定的幂等键：同一个版本、同一条、同一种操作重复点击返回同一条建议（审查 SEC-07）。
   */
  function proposeNextStep(params: { versionId: Id; index: number; as: 'task' | 'insight' }): { view: ProposalView; created: boolean } {
    ensure(PROPOSE_CHECK, params)
    const { review, version } = loadVersion(params.versionId)
    const step = version.output.nextSteps[params.index]
    if (step === undefined) throw new DaybookError('daybook/invalid-params', 'index')
    const text = (version.edits[`nextSteps.${params.index}`]?.text ?? step.text).trim()
    if (text === '') throw new DaybookError('daybook/proposal/invalid')
    const projectId = defaultProject(scopeOf(review, version))
    const data: ProposalFields = params.as === 'task'
      ? { kind: 'create_task', fields: nextStepTask(text, projectId) }
      : { kind: 'save_entry', fields: { body: capText(text, PROPOSAL_LIMITS.body), target: projectId === null ? { kind: 'inbox' } : { kind: 'project', id: projectId } } }
    const key = `review:${version.id}:${params.index}:${params.as === 'task' ? 'task' : 'entry'}`
    // created 为 false 是这一条以前转过（可能已被确认或拒绝）：返回原来那一条，界面据此说明，不假装又生成了一条。
    // 被拒绝的不另建一条（幂等键不变，审查 SEC-07）；要不要允许拒绝后重新转，留给维护者决定。
    return proposals.submitFromOrigin({ origin: 'review', originId: review.id, key, data })
  }

  return { list, get, generate, cancel, editItem, save, remove, exportMarkdown, proposeNextStep }
}

export type ReviewService = ReturnType<typeof reviewService>
