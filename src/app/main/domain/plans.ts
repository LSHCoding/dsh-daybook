// 规划（需求 P-01 至 P-04、AT-22、AT-23、AT-24；design-spec 7.2 plans、10.8、10.9，D16、D41，第 19 节冲突 6、7）。
//
// - 预览：生成前总有预览（D41），和发送用同一份组装（gen/plan-materials.ts）：所选任务（说明可单独排除）、已有安排的数量和形式
//   （未选任务的块和忙碌块只有起止）、勾选时的记录。没有窗口、没有任务时预览照常给出，生成时才拒绝（P-01）。
// - 生成：没有窗口 → daybook/plan/no-windows，没有任务 → daybook/plan/no-tasks；发送时按当前数据重新组装，超限要选截取；
//   「修改要求再生成」把上一版草案（带用户的修改）和这句要求放进提示词，结果是同一个规划的新版本，旧版本保留。
//   上一版用到的材料这次有被拿掉的（新排除、取消勾选、删除、改过、项目改名、被截取）时，草案只回传结构（红线 4、D19）。
//   解析失败不存版本，原文留在生成任务里直到用户看过（D23）。
// - 校验：每次读取都按当前日历重新跑（AT-23：生成期间改了日历也按现在的数据，10.8「按校验时的当前数据」）。这一版已经确认
//   创建出来的块照样是「已有块」，按它们现在的位置比（用户可能在周视图里挪过、删过；确认时 proposals 服务也这样比），
//   只是已经创建的条目不和自己建出来的块比，别的条目也不再和它的草案位置比。模型自称「不冲突」不算数。
//   每条引用的来源按这一版实际发送的条目查（10.6、红线 4），不在其中的列在 invalidSources 里。
// - 编辑：edits_json 记下每条的修改（起止、任务、新任务的标题与项目），模型输出本身不改；改后立即重跑校验。已经确认创建的条目不能再改。
// - 确认所选：每条草案生成一条建议（来源是这个规划，幂等键 plan:<版本 ID>:<block|newTask>:<序号>），立即经 proposals 服务确认，
//   确认时按当前日历重新校验（AT-23），与已有块重叠的要逐条「仍然创建」（AT-22：已有块从不被移动或删除）。
//   整个确认在一个事务里：新任务和引用它的块一起成败，崩溃时不留下半批；每条各自一个保存点，失败的留着原因、成功的照常创建。
//   重复调用返回已有的建议和结果，不产生第二批（审查 SEC-07）。规划的建议不进待确认页的「全部」，确认后在「已处理」里（冲突 7）；
//   用户没法拒绝规划的建议，所以这里也从不替用户拒绝：草案改了就同步那一条建议，不另建一条再把旧的标成「已拒绝」。
// 日志只记数量和错误码，不记任务名、记录正文和模型输出。

import type { AppParams, GenerationStarted } from '../../../shared/app-api.ts'
import { checkCitations } from '../../../shared/citations.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { sentIds } from '../../../shared/materials.ts'
import { checkPlan, effectiveBlock, parsePlanOutput, parseStoredPlanOutput } from '../../../shared/plan-output.ts'
import { buildPlanPrompt } from '../../../shared/prompts/plan.ts'
import type { TaskFacts } from '../../../shared/time-rules.ts'
import { dayRange, localDateOf, parseHhMm, toLocalDateTime } from '../../../shared/time.ts'
import type {
  BlockIssue, ConfirmItem, ConfirmOutcome, Id, MaterialPreview, MaterialSnapshot, PlanBlockCheck, PlanDetail, PlanItemEdit, PlanItemState,
  PlanOutput, PlanRequest, PlanSummary, PlanVersion, ProposalFields, ProposalStatus,
} from '../../../shared/types.ts'
import { v } from '../../../shared/validate.ts'
import { newId } from '../store/ids.ts'
import { parseSnapshot } from './ai/records.ts'
import { write, type DomainContext } from './context.ts'
import type { GenDone, GenerationJobs, GenOutcome } from './gen-jobs.ts'
import { buildPlanMaterials, planHorizon, type PlanMaterials } from './gen/plan-materials.ts'
import {
  copyPlanEdit, copyPlanRequest, emptySnapshot, fallbackPlanRequest, PLAN_EDIT_KEY, PLAN_REQUEST_CHECK, parsePlanEdits,
  parseStoredPlanRequest, parseUsage, uniqueIds,
} from './gen/stored.ts'
import type { DomainServices } from './index.ts'
import type { MaterialService } from './materials.ts'
import { dropNul, ensure, EPOCH, idOf, MAX_EPOCH } from './params.ts'
import { capText, parseProposalResult, PROPOSAL_LIMITS, stableHash, type ProposalService } from './proposals.ts'
import { parseModelInfo } from './rows.ts'
import { exec, int, many, one, oneOf, str, strOrNull, type Row } from './sql.ts'

export interface PlanDeps {
  ctx: DomainContext
  services: DomainServices
  /** 材料预算（选定 Host 推来的 materialBudget）。 */
  materials: MaterialService
  proposals: ProposalService
  jobs: GenerationJobs
  locale: () => Locale
}

/** 修改要求的上限（字符）：一句话的要求，挡住明显异常的请求。 */
export const MAX_REVISION_NOTE = 2_000
/** 「未来七天」的最后一个开始日：再往后七天的终点超出日期的上限（ai/records.ts 的 SCOPE_DATE）。 */
const LAST_WEEK_START = '9999-12-24'
const ESTIMATE_MAX = 1_000_000
const EMPTY_OUTPUT: PlanOutput = { blocks: [], newTasks: [], unscheduled: [], assumptions: [] }

const PLAN_ITEM_EDIT = v.object({
  startAt: v.optional(EPOCH),
  endAt: v.optional(EPOCH),
  taskId: v.optional(v.nullable(idOf('task'))),
  newTaskTitle: v.optional(v.string({ min: 1, max: PROPOSAL_LIMITS.title })),
  newTaskProjectId: v.optional(v.nullable(idOf('project'))),
})
const PREVIEW_CHECK = v.object({ request: PLAN_REQUEST_CHECK })
const GENERATE_CHECK = v.object({
  request: PLAN_REQUEST_CHECK,
  planId: v.optional(idOf('plan')),
  note: v.optional(v.string({ max: MAX_REVISION_NOTE })),
  baseVersionId: v.optional(idOf('planVersion')),
  hostId: v.optional(v.string({ min: 1, max: 200 })),
})
const JOB_CHECK = v.object({ jobId: v.string({ min: 1, max: 200 }) })
const GET_CHECK = v.object({ id: idOf('plan'), versionId: v.optional(idOf('planVersion')) })
const EDIT_CHECK = v.object({ versionId: idOf('planVersion'), key: v.string({ pattern: PLAN_EDIT_KEY }), edit: PLAN_ITEM_EDIT })
const CONFIRM_CHECK = v.object({
  versionId: idOf('planVersion'),
  items: v.array(v.object({
    kind: v.literal('block', 'newTask'),
    index: v.number({ integer: true, min: 0, max: 100_000 }),
    acceptOverlap: v.optional(v.boolean()),
    onlyWithBlock: v.optional(v.boolean()),
  }), { min: 1, max: 500 }),
})

interface PlanRow {
  id: Id
  currentVersionId: Id | null
}

/** 生成结束时把结果存到哪里：已有的规划（「修改要求再生成」）或新建一个；请求、修改要求和发送时的快照。 */
interface StoreTarget {
  planId: Id | null
  request: PlanRequest
  note: string
  snapshot: PlanMaterials['snapshot']
}

/** 一条草案对应的建议（幂等键是 plan:<版本>:<kind>:<序号>，被拒绝之后换成 <键>#<n>）。 */
interface ItemProposal {
  id: Id
  key: string
  status: ProposalStatus
  dependsOn: Id | null
}

type ItemKind = 'block' | 'newTask'

/** 确认所选里的一条（AppApi plans.confirmSelected 的 items）。 */
interface ConfirmSelection {
  kind: ItemKind
  index: number
  acceptOverlap?: boolean
  onlyWithBlock?: boolean
}

/** 一条草案现在的建议字段（应用了用户的修改）和模型给的理由。 */
interface ItemDraft {
  data: ProposalFields
  reason: string
}

/** 一条草案准备好的建议，或者没能准备好的原因。 */
interface Prepared {
  proposal: ItemProposal | null
  error: ErrorInfo | null
}

function itemKey(versionId: Id, kind: ItemKind, index: number): string {
  return `plan:${versionId}:${kind}:${index}`
}

/** 建议块的幂等键去掉前缀 plan:<版本>:block: 之后的部分：<序号> 或 <序号>#<n>。 */
const BLOCK_KEY_REST = /^(\d+)(?:#\d+)?$/
/** checkPlan 写的「和草案里第 j 条重叠」。 */
const PLAN_CLASH = /^plan:(\d+)$/
/** 建议的幂等键去掉前缀 plan:<版本>: 之后的部分：<block|newTask>:<序号>，可能带 #<n>。 */
const ITEM_KEY_REST = /^(block|newTask):(\d+)(?:#\d+)?$/
const PROPOSAL_STATUSES = ['pending', 'created', 'rejected'] as const

/**
 * 去掉和已经创建的条目有关的重叠（overlap 的 detail 是逗号分隔的块 ID 和 plan:<序号>，shared/plan-output.ts）：
 * 和这一条自己建出来的块（不和自己比），和已经创建的条目的草案位置（那条现在由日历上的块代表，按块现在的位置比过了）。
 */
function withoutCreated(
  warnings: readonly BlockIssue[],
  index: number,
  ownBlocks: ReadonlyMap<Id, number>,
  created: ReadonlySet<number>,
): BlockIssue[] {
  const out: BlockIssue[] = []
  for (const warning of warnings) {
    if (warning.code !== 'overlap') {
      out.push(warning)
      continue
    }
    const parts = (warning.detail ?? '').split(',').filter((part) => {
      if (part === '') return false
      const clash = PLAN_CLASH.exec(part)
      if (clash !== null) return !created.has(Number(clash[1]))
      return ownBlocks.get(part) !== index
    })
    if (parts.length > 0) out.push({ code: 'overlap', detail: parts.join(',') })
  }
  return out
}

/** 校验并规整请求：窗口落在规划的日期里且起止有先后；任务、排除项去重（保持顺序）。 */
function normalizeRequest(request: PlanRequest): PlanRequest {
  if (request.horizon === 'next7' && request.startDate > LAST_WEEK_START) throw new DaybookError('daybook/invalid-params', 'request.startDate')
  const { from, to } = planHorizon(request)
  request.windows.forEach((window, index) => {
    if (window.date < from || window.date > to) throw new DaybookError('daybook/invalid-params', `request.windows[${index}].date`)
    if ((parseHhMm(window.end) ?? 0) <= (parseHhMm(window.start) ?? 0)) throw new DaybookError('daybook/invalid-params', `request.windows[${index}].end`)
  })
  return { ...copyPlanRequest(request), taskIds: uniqueIds(request.taskIds), exclusions: uniqueIds(request.exclusions) }
}

/** 新任务标题的规整：editItem 保存时用它，读出用户改的标题时也过一遍。判断标题是否改过看 titleEdited。 */
function tidyTitle(title: string): string {
  return dropNul(title).trim()
}

/**
 * 用户有没有改过模型写的新任务标题：只比字，不比空白。
 * 坑：标题框是 <input>，用户碰过之后值里的换行就没了；草案行上换行显示成空格，用户照着补一个空格也一样。
 * 这些都算进「改过」的话，模型的转述会经修订块回到模型。
 */
function titleEdited(edited: string, original: string): boolean {
  const letters = (title: string): string => dropNul(title).replace(/\s/g, '')
  return letters(edited) !== letters(original)
}

/**
 * 上一版用到的材料这次是否都还在：每条发过的引用这次还发、内容没改（更新时间相同），这次也没有新排除它。
 * - 坑：排除任务说明时任务本身还在 items 里，光比 items 查不出来，要单独看排除项。只算这次新增的：上一版已经排除的说明没发给过模型，
 *   草案不可能转述它，修改表单又默认沿用排除项，算进去的话这个规划之后每次修订都丢掉理由和新任务。
 *   上一版的请求读不出来时替身（fallbackPlanRequest）的排除项是空的，沿用的也算新增，按拿掉处理。
 * - 块引用了这一版没发送的条目（invalidSources）时也按拿掉处理：这类草案的文字说不清来自哪里。修复前的修订留下的版本靠这一条拦住；
 *   没写来源 ID 的转述认不出来，这种数据只可能在 V0.1.0 发布前的开发库里。
 * 快照读不出来时走的替身（emptySnapshot）没有任何条目，而真实的规划至少发过一个任务：说不清上一版用过什么，按有材料被拿掉处理。
 */
function keepsPreviousMaterials(previous: PlanVersion, current: MaterialSnapshot, exclusions: readonly Id[]): boolean {
  const { items } = previous.snapshot
  if (items.length === 0) return false
  if (previous.checks.some(check => check.invalidSources.length > 0)) return false
  const sent = new Map(current.items.map(ref => [ref.id, ref.updatedAt]))
  const alreadyExcluded = new Set(previous.request.exclusions)
  const newlyExcluded = new Set(exclusions.filter(id => !alreadyExcluded.has(id)))
  return items.every(ref => sent.get(ref.id) === ref.updatedAt && !newlyExcluded.has(ref.id))
}

export function planService(deps: PlanDeps) {
  const { ctx, services, materials, proposals, jobs } = deps
  const { db } = ctx

  function build(request: PlanRequest): PlanMaterials {
    return buildPlanMaterials({ db, request, tz: ctx.tz(), now: ctx.now(), budget: materials.budget(), locale: deps.locale() })
  }

  // ───────────── 读 ─────────────

  function findPlan(id: Id): PlanRow | null {
    const row = one(db, 'SELECT id, current_version_id FROM plans WHERE id = ?', id)
    return row === undefined ? null : { id: str(row, 'id'), currentVersionId: strOrNull(row, 'current_version_id') }
  }

  function loadPlan(id: Id): PlanRow {
    const found = findPlan(id)
    if (found === null) throw new DaybookError('daybook/not-found', 'plan')
    return found
  }

  function versionFromRow(row: Row): PlanVersion {
    const generatedAt = int(row, 'generated_at')
    const request = parseStoredPlanRequest(strOrNull(row, 'request_json')) ?? fallbackPlanRequest(localDateOf(generatedAt, ctx.tz()))
    const horizon = planHorizon(request)
    const parsed = parseStoredPlanOutput(str(row, 'parsed_json'))
    const output = parsed.ok ? parsed.output : EMPTY_OUTPUT
    const edits = parsePlanEdits(strOrNull(row, 'edits_json'))
    const snapshot = parseSnapshot(strOrNull(row, 'snapshot_json'))
      ?? emptySnapshot({ kind: 'range', from: horizon.from, to: horizon.to, projectIds: [], includeInbox: false }, generatedAt, ctx.tz())
    const version: PlanVersion = {
      id: str(row, 'id'),
      versionNo: int(row, 'version_no'),
      request,
      output,
      edits,
      checks: [],
      snapshot,
      model: parseModelInfo(strOrNull(row, 'model_json')),
      usage: parseUsage(strOrNull(row, 'usage_json')),
      generatedAt,
    }
    return { ...version, checks: checksOf(version) }
  }

  function loadVersion(versionId: Id): { plan: PlanRow; version: PlanVersion } {
    const row = one(db, `SELECT id, plan_id, version_no, request_json, snapshot_json, parsed_json, edits_json, model_json, usage_json, generated_at
      FROM plan_versions WHERE id = ?`, versionId)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'plan')
    return { plan: loadPlan(str(row, 'plan_id')), version: versionFromRow(row) }
  }

  /** 这一版已经确认创建的建议块：建议 ID → 条目序号（键是 plan:<版本>:block:<序号>，可能带 #<n>）。 */
  function createdBlockItems(versionId: Id): Map<Id, number> {
    const prefix = `plan:${versionId}:block:`
    const created = new Map<Id, number>()
    for (const row of many(db, `SELECT id, idempotency_key FROM proposals
      WHERE origin_kind = 'plan' AND status = 'created' AND instr(idempotency_key, ?) = 1`, prefix)) {
      const match = BLOCK_KEY_REST.exec(str(row, 'idempotency_key').slice(prefix.length))
      if (match !== null) created.set(str(row, 'id'), Number(match[1]))
    }
    return created
  }

  /**
   * 按当前日历校验每条建议块（P-04、AT-23、10.8「按校验时的当前数据」）：窗口、与已有块和其他建议的重叠、跨午夜、过去、
   * 任务状态、截止日期；再查每条引用的来源是不是这一版实际发送的条目（10.6）。
   * 已有块取和规划日期、各条建议有交集的全部块，包括从这一版确认创建出来的：它们已经是日历上的块，用户可能挪过、删过，
   * 别的条目要按它们现在的位置比（确认时 proposals 服务也这样比，草案上的标记和确认的结果才一致）。
   * 坑：以前把这些块整个排除、和它们的草案位置比，块挪走后真实的重叠查不出来，块删掉后不存在的重叠却还在，那一条默认不勾选。
   */
  function checksOf(version: Pick<PlanVersion, 'id' | 'request' | 'output' | 'edits' | 'snapshot'>): PlanBlockCheck[] {
    const tz = ctx.tz()
    const horizon = planHorizon(version.request)
    let { start, end } = dayRange(horizon.from, horizon.to, tz)
    const effective = version.output.blocks.map((_, index) => effectiveBlock(version.output, index, version.edits, tz))
    for (const block of effective) {
      if (block.startAt === null || block.endAt === null || block.endAt <= block.startAt) continue
      start = Math.min(start, block.startAt)
      end = Math.max(end, block.endAt)
    }
    const rows = many(db, 'SELECT id, start_at, end_at, proposal_id FROM time_blocks WHERE start_at < ? AND end_at > ?', end, start)
    const existing = rows.map(row => ({ id: str(row, 'id'), startAt: int(row, 'start_at'), endAt: int(row, 'end_at') }))
    const createdItems = createdBlockItems(version.id)
    // 日历上从这一版建出来的块 → 建出它的条目
    const ownBlocks = new Map<Id, number>()
    for (const row of rows) {
      const proposalId = strOrNull(row, 'proposal_id')
      const index = proposalId === null ? undefined : createdItems.get(proposalId)
      if (index !== undefined) ownBlocks.set(str(row, 'id'), index)
    }
    const created = new Set(createdItems.values())
    const tasks = new Map<Id, TaskFacts>()
    for (const block of effective) {
      if (block.taskId !== null && !tasks.has(block.taskId)) tasks.set(block.taskId, services.blocks.taskFacts(block.taskId))
    }
    const allowed = sentIds(version.snapshot)
    const checks = checkPlan(version.output, version.edits, { tz, now: ctx.now(), windows: version.request.windows, existing, tasks })
    return checks.map(check => ({
      ...check,
      warnings: created.size === 0 ? check.warnings : withoutCreated(check.warnings, check.index, ownBlocks, created),
      invalidSources: checkCitations(version.output.blocks[check.index]?.sources ?? [], allowed).invalid,
    }))
  }

  function summaryFromRow(row: Row): PlanSummary {
    const request = parseStoredPlanRequest(str(row, 'request_json'))
    return {
      id: str(row, 'id'),
      horizon: request?.horizon ?? 'day',
      startDate: request?.startDate ?? localDateOf(int(row, 'created_at'), ctx.tz()),
      versionCount: int(row, 'version_count'),
      updatedAt: int(row, 'updated_at'),
    }
  }

  const SUMMARY_SELECT = `SELECT p.id, p.request_json, p.created_at, p.updated_at,
    (SELECT COUNT(*) FROM plan_versions v WHERE v.plan_id = p.id) AS version_count FROM plans p`

  function detail(plan: PlanRow, version: PlanVersion): PlanDetail {
    const row = one(db, `${SUMMARY_SELECT} WHERE p.id = ?`, plan.id)
    if (row === undefined) throw new DaybookError('daybook/not-found', 'plan')
    const versions = many(db, 'SELECT id, version_no, generated_at FROM plan_versions WHERE plan_id = ? ORDER BY version_no', plan.id)
      .map(item => ({ id: str(item, 'id'), versionNo: int(item, 'version_no'), generatedAt: int(item, 'generated_at') }))
    // 草案里出现的任务（所选的、建议块指向的、未安排的、编辑改选的）现在的标题：界面显示用，只在本机
    const tz = ctx.tz()
    const effective = version.output.blocks.map((_, index) => effectiveBlock(version.output, index, version.edits, tz).taskId)
    const referenced = uniqueIds([
      ...version.request.taskIds,
      ...effective.filter((id): id is Id => id !== null),
      ...version.output.unscheduled.map(item => item.taskId).filter((id): id is Id => id !== null),
    ])
    const taskTitles: Record<Id, string> = {}
    for (const item of many(db, 'SELECT id, title FROM tasks WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(referenced))) {
      taskTitles[str(item, 'id')] = str(item, 'title')
    }
    return { summary: summaryFromRow(row), version, versions, taskTitles, items: itemStates(version.id) }
  }

  /**
   * 这一版里确认过的条目（PlanDetail.items）：按建议的幂等键 plan:<版本>:<block|newTask>:<序号>[#<n>] 归到条目上。
   * 同一条的建议按 rowid 排，后面的取代前面的；已创建的那条之后不会再有新的（prepare），所以留下的就是现在的状态。
   */
  function itemStates(versionId: Id): Record<string, PlanItemState> {
    const prefix = `plan:${versionId}:`
    const items: Record<string, PlanItemState> = {}
    for (const row of many(db, `SELECT id, idempotency_key, status, result_json FROM proposals
      WHERE origin_kind = 'plan' AND instr(idempotency_key, ?) = 1 ORDER BY rowid`, prefix)) {
      const match = ITEM_KEY_REST.exec(str(row, 'idempotency_key').slice(prefix.length))
      if (match === null) continue
      items[`${match[1]}.${match[2]}`] = {
        proposalId: str(row, 'id'),
        status: oneOf(str(row, 'status'), PROPOSAL_STATUSES),
        result: parseProposalResult(strOrNull(row, 'result_json')),
      }
    }
    return items
  }

  /** 规划列表：新的在前。 */
  function list(params?: Record<string, never>): PlanSummary[] {
    if (params !== undefined) ensure(v.object({}), params)
    return many(db, `${SUMMARY_SELECT} ORDER BY p.updated_at DESC, p.id DESC`).map(summaryFromRow)
  }

  /** 一个规划的某个版本（不给版本时是当前版本），校验按当前日历现算。 */
  function get(params: { id: Id; versionId?: Id }): PlanDetail {
    ensure(GET_CHECK, params)
    const plan = loadPlan(params.id)
    const versionId = params.versionId ?? plan.currentVersionId
    if (versionId === null) throw new DaybookError('daybook/not-found', 'plan')
    const loaded = loadVersion(versionId)
    if (loaded.plan.id !== plan.id) throw new DaybookError('daybook/not-found', 'plan')
    return detail(plan, loaded.version)
  }

  // ───────────── 预览与生成 ─────────────

  /** 发送前的预览（D41）：将发送的任务、已有安排、记录，预算与截取。 */
  function preview(params: { request: PlanRequest }): MaterialPreview {
    ensure(PREVIEW_CHECK, params)
    return build(normalizeRequest(params.request)).preview
  }

  /** 草案应用了用户修改之后的样子（「修改要求再生成」时作为上一版放进提示词）。 */
  function effectiveOutput(version: PlanVersion): PlanOutput {
    const tz = ctx.tz()
    return {
      blocks: version.output.blocks.map((block, index) => {
        const effective = effectiveBlock(version.output, index, version.edits, tz)
        return {
          taskId: effective.taskId,
          newTaskIndex: effective.newTaskIndex,
          start: effective.startAt === null ? block.start : toLocalDateTime(effective.startAt, tz),
          end: effective.endAt === null ? block.end : toLocalDateTime(effective.endAt, tz),
          reason: block.reason,
          assumptions: [...block.assumptions],
          sources: [...block.sources],
        }
      }),
      newTasks: version.output.newTasks.map((task, index) => ({ ...task, title: version.edits[`newTask.${index}`]?.newTaskTitle ?? task.title })),
      unscheduled: version.output.unscheduled.map(item => ({ ...item })),
      assumptions: [...version.output.assumptions],
    }
  }

  /**
   * 上一版用到的材料被拿掉时放进提示词的草案：只有结构（任务引用、起止、预计投入、用户自己写的新任务标题）。
   * 模型写的理由、假设、来源和标题都可能转述被拿掉的记录，预览里标了「已排除」或记录已经删了，这些文字就不能再经草案回到模型（红线 4、D19）。
   * - 新任务只留用户改过标题的，重新编号，块的 newTaskIndex 跟着改；别的新任务和引用它们的块一起去掉。
   *   坑：界面保存新任务时总带上标题框的值（只改项目也一样），edit 里有标题不等于用户改过，要和模型写的比。
   *   模型写的标题可以带 U+0000（JSON 转义解析出来的），editItem 存的是去掉之后的，要按同样的规整再比，否则只改项目也算改过标题。
   * - 块只留所选任务的和上面留下的新任务的。起止认不出的也去掉：那时手里只有模型写的原文，可能是任意文字。
   * - 未安排只留所选任务的，标题换成任务现在的标题。
   */
  function structureOutput(version: PlanVersion, titles: ReadonlyMap<Id, string>): PlanOutput {
    const tz = ctx.tz()
    const newTasks: PlanOutput['newTasks'] = []
    // 新任务的旧序号 → 重新编号后的序号
    const renumbered = new Map<number, number>()
    version.output.newTasks.forEach((task, index) => {
      const edited = tidyTitle(version.edits[`newTask.${index}`]?.newTaskTitle ?? '')
      if (edited === '' || !titleEdited(edited, task.title)) return
      renumbered.set(index, newTasks.length)
      newTasks.push({ title: edited, estimateMinutes: task.estimateMinutes, reason: '' })
    })
    const blocks: PlanOutput['blocks'] = []
    version.output.blocks.forEach((_, index) => {
      const { startAt, endAt, taskId, newTaskIndex } = effectiveBlock(version.output, index, version.edits, tz)
      if (startAt === null || endAt === null) return
      // 引用已有任务的块 newTaskIndex 是 -1（提示词规则 6）
      const nextIndex = taskId === null ? renumbered.get(newTaskIndex) : -1
      if (nextIndex === undefined || (taskId !== null && !titles.has(taskId))) return
      blocks.push({
        taskId,
        newTaskIndex: nextIndex,
        start: toLocalDateTime(startAt, tz),
        end: toLocalDateTime(endAt, tz),
        reason: '',
        assumptions: [],
        sources: [],
      })
    })
    const unscheduled = version.output.unscheduled.flatMap((item) => {
      const title = item.taskId === null ? undefined : titles.get(item.taskId)
      return title === undefined ? [] : [{ taskId: item.taskId, title, reason: '' }]
    })
    return { blocks, newTasks, unscheduled, assumptions: [] }
  }

  /**
   * 上一版发过名字的项目（所选任务的、记录归属的）在组装那份材料之后改过没有。
   * 坑：项目改名不更新任务和记录的 updated_at，只比快照的 items 看不出来，而载荷里写着项目名（tasks[].project、notes[].projectTitle）：
   * 改名之后材料里已经没有旧名，模型写进理由的旧名却还在草案里。项目不能放进快照的 items（那是引用校验的允许集合，sentIds），
   * 所以比 projects.updated_at 和快照的生成时刻。改意图、归档也算改过，代价只是这次修订少带说明文字；系统时钟往回调过时可能漏判。
   */
  function projectsChangedSince(snapshot: MaterialSnapshot): boolean {
    const ids = JSON.stringify(snapshot.items.map(ref => ref.id))
    const changed = one(db, `SELECT 1 AS x FROM projects WHERE updated_at > ? AND id IN (
      SELECT project_id FROM tasks WHERE id IN (SELECT value FROM json_each(?))
      UNION SELECT project_id FROM entries WHERE id IN (SELECT value FROM json_each(?))
    ) LIMIT 1`, snapshot.generatedAt, ids, ids)
    return changed !== undefined
  }

  /** 「修改要求再生成」放进提示词的上一版：材料都还在时连同用户的修改原样带上（模型写的内容只来自这次仍然发送的材料），否则只带结构。 */
  function revisionDraft(
    previous: PlanVersion,
    built: PlanMaterials,
    exclusions: readonly Id[],
  ): { previous: PlanOutput; structureOnly?: true } {
    if (keepsPreviousMaterials(previous, built.snapshot, exclusions) && !projectsChangedSince(previous.snapshot)) {
      return { previous: effectiveOutput(previous) }
    }
    return { previous: structureOutput(previous, new Map(built.payload.tasks.map(task => [task.id, task.title]))), structureOnly: true }
  }

  /** 生成或「修改要求再生成」（10.8）。Host 接受之后返回 jobId。 */
  async function generate(params: AppParams<'plans.generate'>): Promise<GenerationStarted> {
    ensure(GENERATE_CHECK, params)
    const request = normalizeRequest(params.request)
    // 从界面预览到用户确认可能正好跨天。旧草案按已有的修订规则读取。
    if (params.planId === undefined && request.horizon === 'day' && request.startDate < localDateOf(ctx.now(), ctx.tz())) {
      throw new DaybookError('daybook/plan/past-date')
    }
    if (request.windows.length === 0) throw new DaybookError('daybook/plan/no-windows')
    if (request.taskIds.length === 0) throw new DaybookError('daybook/plan/no-tasks')
    const plan = params.planId === undefined ? null : loadPlan(params.planId)
    if (params.baseVersionId !== undefined && plan === null) throw new DaybookError('daybook/invalid-params', 'baseVersionId')
    // 修改的是用户正在看的那一版（规划页可以切到旧版本再改），不给时是当前版本
    const previousId = params.baseVersionId ?? plan?.currentVersionId ?? null
    const previousLoaded = previousId === null ? null : loadVersion(previousId)
    if (previousLoaded !== null && previousLoaded.plan.id !== plan?.id) throw new DaybookError('daybook/invalid-params', 'baseVersionId')
    const previous = previousLoaded?.version ?? null
    const note = dropNul(params.note ?? '').trim()
    jobs.ensureTarget(params.hostId)
    // 发送时按当前数据重新组装（X-01 边界）
    const built = build(request)
    if (built.baseOverBudget) throw new DaybookError('daybook/scope/base-over-budget')
    if (built.overBudget && !request.truncate) throw new DaybookError('daybook/scope/over-budget')
    const revision = previous !== null && note !== '' ? { note, ...revisionDraft(previous, built, request.exclusions) } : undefined
    const prompt = buildPlanPrompt({ payload: built.payload, locale: deps.locale(), ...(revision === undefined ? {} : { revision }) })
    const target = { planId: plan?.id ?? null, request, note, snapshot: built.snapshot }
    ctx.log.info('plan: generating', { tasks: request.taskIds.length, notes: built.payload.notes.length, revision: revision !== undefined })
    return await jobs.start({
      kind: 'plan',
      purpose: 'daybook-plan',
      system: prompt.system,
      user: prompt.user,
      ...(params.hostId === undefined ? {} : { hostId: params.hostId }),
      complete: done => storeVersion(target, done),
    })
  }

  /** 生成结束：解析并存为新版本（在 gen-jobs 收到 done 时调用）。校验不存，每次读取时按当前日历现算。 */
  function storeVersion(target: StoreTarget, done: GenDone): GenOutcome {
    // 生成期间数据库被恢复或清除过：结果不能写进换上来的库
    if (!db.isOpen) throw new DaybookError('daybook/db/unavailable')
    const raw = dropNul(done.text)
    const parsed = parsePlanOutput(raw)
    if (!parsed.ok) {
      ctx.log.info('plan: output not parsed', { reason: parsed.reason })
      return { kind: 'parse-failed' }
    }
    return write(ctx, ['plans'], () => {
      const now = ctx.now()
      const request = copyPlanRequest(target.request)
      const requestJson = JSON.stringify(request)
      let planId = target.planId
      if (planId === null) {
        planId = newId('plan')
        exec(db, 'INSERT INTO plans (id, request_json, current_version_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)',
          planId, requestJson, now, now)
      } else if (findPlan(planId) === null) {
        throw new DaybookError('daybook/not-found', 'plan')
      }
      const versionNo = int(one(db, 'SELECT COALESCE(MAX(version_no), 0) AS n FROM plan_versions WHERE plan_id = ?', planId) ?? { n: 0 }, 'n') + 1
      const versionId = newId('planVersion')
      const model = done.model === null ? null : JSON.stringify(done.model)
      const usage = done.usage === null ? null : JSON.stringify(done.usage)
      exec(db, `INSERT INTO plan_versions (id, plan_id, version_no, request_json, snapshot_json, raw_text, parsed_json, edits_json, model_json,
        usage_json, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
      versionId, planId, versionNo, JSON.stringify({ ...request, note: target.note }), JSON.stringify(target.snapshot), raw,
      JSON.stringify(parsed.output), model, usage, now)
      exec(db, 'UPDATE plans SET request_json = ?, current_version_id = ?, updated_at = ? WHERE id = ?', requestJson, versionId, now, planId)
      ctx.log.info('plan: version stored', { versionNo, blocks: parsed.output.blocks.length, newTasks: parsed.output.newTasks.length })
      return { kind: 'stored', target: { id: planId, versionId } }
    })
  }

  function cancel(params: { jobId: string }): Record<string, never> {
    ensure(JOB_CHECK, params)
    jobs.cancel(params.jobId, 'plan')
    return {}
  }

  // ───────────── 草案里一条对应的建议 ─────────────

  /**
   * 一条草案先后对应过的建议，按写入的先后排（rowid）：不按 created_at，系统时钟往回调过时「最新的那条」会认错，
   * 已被拒绝的旧建议就又被当成当前的那条。建议从不单独删除（只有全量清除），rowid 只增不减。
   */
  function itemProposals(base: string): ItemProposal[] {
    return many(db, `SELECT id, idempotency_key, status, depends_on FROM proposals
      WHERE origin_kind = 'plan' AND (idempotency_key = ? OR instr(idempotency_key, ?) = 1) ORDER BY rowid`, base, `${base}#`)
      .map(row => ({
        id: str(row, 'id'),
        key: str(row, 'idempotency_key'),
        status: oneOf(str(row, 'status'), ['pending', 'created', 'rejected'] as const),
        dependsOn: strOrNull(row, 'depends_on'),
      }))
  }

  function latestProposal(base: string): ItemProposal | null {
    return itemProposals(base).at(-1) ?? null
  }

  // ───────────── 编辑 ─────────────

  /** 修改草案里的一条（需求覆盖审查 4）：存进这一版的 edits_json，模型输出不改；返回重新校验过的草案。 */
  function editItem(params: { versionId: Id; key: string; edit: PlanItemEdit }): PlanDetail {
    ensure(EDIT_CHECK, params)
    return write(ctx, ['plans'], () => {
      const { plan, version } = loadVersion(params.versionId)
      const [kindText, indexText] = params.key.split('.')
      const kind: ItemKind = kindText === 'newTask' ? 'newTask' : 'block'
      const index = Number(indexText)
      const edit = copyPlanEdit(params.edit)
      if (kind === 'block') {
        if (version.output.blocks[index] === undefined) throw new DaybookError('daybook/invalid-params', 'key')
        if (edit.newTaskTitle !== undefined || edit.newTaskProjectId !== undefined) throw new DaybookError('daybook/invalid-params', 'edit')
        if (edit.taskId !== undefined && edit.taskId !== null && !services.blocks.taskFacts(edit.taskId).exists) {
          throw new DaybookError('daybook/not-found', 'task')
        }
      } else {
        if (version.output.newTasks[index] === undefined) throw new DaybookError('daybook/invalid-params', 'key')
        if (edit.startAt !== undefined || edit.endAt !== undefined || edit.taskId !== undefined) throw new DaybookError('daybook/invalid-params', 'edit')
        if (edit.newTaskTitle !== undefined) {
          const title = tidyTitle(edit.newTaskTitle)
          if (title === '') throw new DaybookError('daybook/invalid-params', 'edit.newTaskTitle')
          edit.newTaskTitle = title
        }
        if (edit.newTaskProjectId !== undefined && edit.newTaskProjectId !== null
          && one(db, 'SELECT 1 AS x FROM projects WHERE id = ?', edit.newTaskProjectId) === undefined) {
          throw new DaybookError('daybook/not-found', 'project')
        }
      }
      // 已经确认创建的条目：日历上已经有了对应的对象，草案不能再和它分开改（要改就到周视图里改那个块）
      if (latestProposal(itemKey(version.id, kind, index))?.status === 'created') throw new DaybookError('daybook/proposal/not-pending')
      const edits: Record<string, PlanItemEdit> = { ...version.edits, [params.key]: { ...version.edits[params.key], ...edit } }
      exec(db, 'UPDATE plan_versions SET edits_json = ? WHERE id = ?', JSON.stringify(edits), version.id)
      exec(db, 'UPDATE plans SET updated_at = ? WHERE id = ?', ctx.now(), plan.id)
      const next = { ...version, edits }
      return detail(plan, { ...next, checks: checksOf(next) })
    })
  }

  // ───────────── 确认所选 ─────────────

  function newTaskData(version: PlanVersion, index: number): ItemDraft | null {
    const task = version.output.newTasks[index]
    if (task === undefined) return null
    const edit = version.edits[`newTask.${index}`]
    // 模型给出的超大预计投入按「没有给出」处理（tasks.create 的上限是 1,000,000 分钟），不让整条建议因此建不出来
    const estimate = task.estimateMinutes !== null && task.estimateMinutes <= ESTIMATE_MAX ? task.estimateMinutes : null
    return {
      data: {
        kind: 'create_task',
        fields: {
          title: capText(edit?.newTaskTitle ?? task.title, PROPOSAL_LIMITS.title),
          description: '',
          projectId: edit?.newTaskProjectId ?? null,
          dueDate: null,
          estimateMinutes: estimate,
        },
      },
      reason: capText(task.reason, PROPOSAL_LIMITS.reason),
    }
  }

  /** 一条建议块现在的草案字段；引用新任务时带上它的序号。起止或任务认不出时返回 null。 */
  function blockData(version: PlanVersion, index: number): (ItemDraft & { newTaskIndex: number | null }) | null {
    const block = version.output.blocks[index]
    if (block === undefined) return null
    const tz = ctx.tz()
    const effective = effectiveBlock(version.output, index, version.edits, tz)
    if (effective.startAt === null || effective.endAt === null) return null
    // 模型写了 1970 年以前（或 9999 年以后）的时间：建议的时间点存不下（params.ts 的 EPOCH），按内容不完整处理
    if (effective.startAt < 0 || effective.endAt > MAX_EPOCH) return null
    const newTask =effective.taskId === null && effective.newTaskIndex >= 0 && effective.newTaskIndex < version.output.newTasks.length
    if (!newTask && effective.taskId === null) return null
    const fields = { taskId: newTask ? null : effective.taskId, startAt: effective.startAt, endAt: effective.endAt, tz, note: '' }
    return {
      data: { kind: 'create_time_block', fields },
      reason: capText(block.reason, PROPOSAL_LIMITS.reason),
      newTaskIndex: newTask ? effective.newTaskIndex : null,
    }
  }

  /**
   * 一条草案对应的待确认建议：第一次用确定的键新建；已经创建的原样返回（确认时得到原来的结果）；
   * 还没确认的按现在的草案同步字段和依赖（用户在上次确认失败之后改过这一条）；被拒绝的（只可能经 proposals.reject，
   * 界面不给规划的建议这个按钮）以 <键>#<n> 另建一条。在调用方这一条的保存点里运行。
   */
  function prepare(base: string, planId: Id, draft: ItemDraft, dependency: ItemProposal | null): ItemProposal {
    const all = itemProposals(base)
    const latest = all.at(-1) ?? null
    if (latest?.status === 'created') return latest
    if (latest?.status === 'pending') {
      const dependsOn = dependency?.id ?? null
      if (dependsOn !== null && latest.dependsOn !== dependsOn) {
        // 坑：依赖的新任务建议换了（块先改选已有任务、确认失败，又改回新任务）。proposals 服务的 edit 只会在改选已有任务时
        // 把依赖清空，给不出新的依赖；以前拒绝旧建议另建一条，可用户从没拒绝过它，「已处理」里却多出一条「已拒绝」的规划建议。
        // 这里直接把这条还没确认的规划建议指到现在的新任务建议上（同一版规划里的，刚在前面准备好），再经 edit 同步字段；
        // 同步失败时随这一条的保存点一起撤回。等 proposals 服务提供改依赖的方法后换成调用它（已提请求）
        exec(db, "UPDATE proposals SET depends_on = ? WHERE id = ? AND status = 'pending' AND origin_kind = 'plan'", dependsOn, latest.id)
      }
      const current = proposals.find(latest.id)
      // 改选已有任务时 edit 顺带把依赖清空（proposals.ts）
      if (current !== null && stableHash(current.data) !== stableHash(draft.data)) proposals.edit({ id: latest.id, data: draft.data })
      return { ...latest, dependsOn }
    }
    const key = latest === null ? base : `${base}#${all.length}`
    const submitted = proposals.submitFromOrigin({
      origin: 'plan', originId: planId, key, data: draft.data, reason: draft.reason,
      ...(dependency === null ? {} : { dependsOnKey: dependency.key }),
    })
    const proposal = submitted.view.proposal
    return { id: proposal.id, key, status: proposal.status, dependsOn: proposal.dependsOn }
  }

  /**
   * 确认所选（P-03、4.6 第 6–7 步、AT-22、AT-23）：为每条生成建议并立即确认，按当前日历重新校验；与已有块重叠的条目要 acceptOverlap。
   * 结果和 items 一一对应；没能生成建议的条目（草案里的起止认不出等）id 为空串。
   */
  function confirmSelected(params: { versionId: Id; items: ConfirmSelection[] }): ConfirmOutcome[] {
    ensure(CONFIRM_CHECK, params)
    const seen = new Set<string>()
    params.items.forEach((item, position) => {
      const key = `${item.kind}.${item.index}`
      if (seen.has(key)) throw new DaybookError('daybook/invalid-params', `items[${position}]`)
      seen.add(key)
    })
    return write(ctx, ['plans'], () => {
      const { plan, version } = loadVersion(params.versionId)
      for (const [position, item] of params.items.entries()) {
        const length = item.kind === 'block' ? version.output.blocks.length : version.output.newTasks.length
        if (item.index >= length) throw new DaybookError('daybook/invalid-params', `items[${position}].index`)
      }
      const prepared = new Map<string, Prepared>()
      const attempt = (key: string, run: () => ItemProposal | null): Prepared => {
        const done = prepared.get(key)
        if (done !== undefined) return done
        let result: Prepared
        try {
          // 每条一个保存点：同步、拒绝、新建里任何一步失败，这一条的改动整个撤回，别的条目照常
          const proposal = write(ctx, [], run)
          result = proposal === null ? { proposal: null, error: { code: 'daybook/proposal/invalid' } } : { proposal, error: null }
        } catch (error) {
          result = { proposal: null, error: toErrorInfo(error) }
        }
        prepared.set(key, result)
        return result
      }
      const prepareNewTask = (index: number): Prepared => attempt(`newTask.${index}`, () => {
        const draft = newTaskData(version, index)
        return draft === null ? null : prepare(itemKey(version.id, 'newTask', index), plan.id, draft, null)
      })
      const prepareBlock = (index: number): Prepared => {
        const draft = blockData(version, index)
        // 引用新任务的块：先有那条新任务建议（没勾选它也一样，确认块时在同一个事务里先建任务，10.9）。
        // 坑：新任务建议要在块自己的保存点之外准备。放在里面的话，块的建议提交失败（例如起止超出范围）会把刚建的新任务建议
        // 一起回滚，缓存里却还记着它，引用同一个新任务的下一个块就拿到一条不存在的依赖
        const newTaskIndex = draft?.newTaskIndex ?? null
        const task = newTaskIndex === null ? null : prepareNewTask(newTaskIndex)
        return attempt(`block.${index}`, () => {
          if (draft === null) return null
          if (task !== null && task.proposal === null) throw new DaybookError('daybook/proposal/dependency-failed')
          return prepare(itemKey(version.id, 'block', index), plan.id, draft, task?.proposal ?? null)
        })
      }
      // 先新任务、后块：新任务先建出来，引用它的块直接用它；没勾选的新任务由块的确认在同一保存点里先建（P-03）
      const ordered = [...params.items.filter(item => item.kind === 'newTask'), ...params.items.filter(item => item.kind === 'block')]
      const confirmItems: ConfirmItem[] = []
      for (const item of ordered) {
        const result = item.kind === 'newTask' ? prepareNewTask(item.index) : prepareBlock(item.index)
        if (result.proposal === null) continue
        confirmItems.push({
          id: result.proposal.id,
          ...(item.acceptOverlap === true ? { acceptOverlap: true } : {}),
          ...(item.kind === 'newTask' && item.onlyWithBlock === true ? { onlyWithBlock: true } : {}),
        })
      }
      const confirmed = confirmItems.length === 0 ? [] : proposals.confirm({ items: confirmItems })
      const outcomes = new Map(confirmed.map(outcome => [outcome.id, outcome]))
      const results = params.items.map((item): ConfirmOutcome => {
        const result = prepared.get(`${item.kind}.${item.index}`)
        const proposalId = result?.proposal?.id ?? ''
        const outcome = outcomes.get(proposalId)
        if (outcome !== undefined) return outcome
        return { id: proposalId, ok: false, error: result?.error ?? { code: 'daybook/proposal/invalid' } }
      })
      ctx.log.info('plan: confirmed', { items: results.length, created: results.filter(r => r.ok && !r.alreadyDone).length })
      return results
    })
  }

  return { preview, generate, cancel, get, list, editItem, confirmSelected }
}

export type PlanService = ReturnType<typeof planService>
