// 复盘、规划、生成任务的界面测试用数据样例（不依赖 DOM，纯逻辑测试也能用）。
// 复盘：三条事实回顾里一条正常、一条来源已修改、一条引用了材料以外的 ID 且没有有效来源；解释里引用了已删除的时间块；
// 第一条事实回顾被用户编辑过；引用的会话次数与程序统计不符。
// 规划：四条建议块（正常；与周会重叠；排给候选新任务；时间已过且超出窗口），一条候选新任务，一条没安排的，一条总的假设。

import type { GenerationJobView } from '../../../src/shared/app-api.ts'
import type {
  CalendarBlock, MaterialSnapshot, PlanDetail, PlanOutput, ReviewDetail, ReviewOutput, ReviewVersion, Scope, TokenUsage,
} from '../../../src/shared/types.ts'
import { at, block, calendarBlock, NOW, TZ } from './fixtures.ts'
import { ENTRY_1, ENTRY_3, fid, PROJECT_ID, ref, stats } from './ai-fixtures.ts'

export const REVIEW_ID = fid('rev', 1)
export const REVIEW_VERSION_1 = fid('rvv', 1)
export const REVIEW_VERSION_2 = fid('rvv', 2)
export const DELETED_BLOCK = fid('blk', 7)
/** 模型编出来的、不在这次材料里的 ID。 */
export const INVALID_ID = fid('ent', 99)

export const REVIEW_SCOPE: Extract<Scope, { kind: 'project-range' }> = { kind: 'project-range', projectId: PROJECT_ID, from: '2026-11-03', to: '2026-11-09' }

export function reviewOutput(): ReviewOutput {
  return {
    goal: { text: '完成一个小规模方案验证，确认评价标准可行', missing: false },
    facts: [
      { text: '11-11 发现评价标准未明确，实现推迟', sources: [ENTRY_1] },
      { text: '11-12 评价标准已写出，实现尚未开始', sources: [ENTRY_3] },
      { text: '计划块都按时开始了', sources: [INVALID_ID] },
    ],
    practices: [
      { text: '先定标准再实现', kind: 'observed', sources: [ENTRY_1] },
      { text: '计划时间与实际投入差距大', kind: 'interpretation', sources: [] },
    ],
    explanations: [
      { text: '11-12 的计划块没有对应会话，原因未知', kind: 'unknown', sources: [DELETED_BLOCK] },
      { text: '评价标准没定下来让实现推迟', kind: 'hypothesis', sources: [ENTRY_1] },
    ],
    questions: [{ text: '「最小对照」的最小边界是什么？' }],
    nextSteps: [{ text: '明天先跑一个 30 分钟的对照' }, { text: '把评价标准写进任务说明' }],
    statsQuoted: [{ metric: 'sessions.count', value: 3 }],
  }
}

export function snapshot(scope: Scope = REVIEW_SCOPE): MaterialSnapshot {
  return {
    version: 1,
    generatedAt: NOW,
    tz: TZ,
    scope,
    scopeLabel: '方案验证 · 11-03 至 11-09',
    items: [ref('entry', ENTRY_1, { time: '2026-11-11 10:42' }), ref('entry', ENTRY_3, { time: '2026-11-12 09:10' })],
    stats: stats(),
    excluded: [ref('entry', fid('ent', 5), { time: '2026-11-10 08:00' })],
    truncated: [ref('session', fid('wss', 4), { time: '2026-11-03 09:00' })],
    budget: { limit: 24000, estimated: 23900 },
    requestedExclusions: [fid('ent', 5)],
  }
}

export function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 500, outputTokens: 800, totalTokens: null, ...overrides }
}

export function reviewVersion(overrides: Partial<ReviewVersion> = {}): ReviewVersion {
  return {
    id: REVIEW_VERSION_1,
    versionNo: 1,
    output: reviewOutput(),
    check: {
      items: { 'facts.2': { invalidSources: [INVALID_ID], missingSources: true } },
      statsMismatches: [{ metric: 'sessions.count', quoted: 3, actual: 1 }],
      hasProblems: true,
    },
    edits: {
      'facts.0': { text: '11-11 发现评价标准没有定下来，实现往后推了', original: '11-11 发现评价标准未明确，实现推迟', editedAt: NOW },
    },
    snapshot: snapshot(),
    model: { provider: 'deepseek', model: 'deepseek-v4', name: 'DeepSeek V4' },
    usage: usage(),
    generatedAt: at('2026-11-10', '21:00'),
    ...overrides,
  }
}

export function reviewDetail(overrides: Partial<ReviewDetail> = {}): ReviewDetail {
  const version = overrides.version ?? reviewVersion()
  return {
    summary: {
      id: REVIEW_ID,
      scopeLabel: '方案验证 · 11-03 至 11-09',
      projectId: PROJECT_ID,
      projectIds: [PROJECT_ID],
      status: 'draft',
      versionCount: 1,
      generatedAt: version.generatedAt,
      updatedAt: version.generatedAt,
    },
    scope: REVIEW_SCOPE,
    version,
    versions: [{ id: version.id, versionNo: version.versionNo, generatedAt: version.generatedAt }],
    sources: {
      [ENTRY_1]: { ref: ref('entry', ENTRY_1, { time: '2026-11-11 10:42' }), status: 'ok' },
      [ENTRY_3]: { ref: ref('entry', ENTRY_3, { time: '2026-11-12 09:10' }), status: 'modified' },
      [DELETED_BLOCK]: { ref: ref('block', DELETED_BLOCK, { time: '2026-11-12 14:00' }), status: 'deleted' },
    },
    nextSteps: {},
    ...overrides,
  }
}

export function jobView(overrides: Partial<GenerationJobView> = {}): GenerationJobView {
  return { jobId: 'job-1', kind: 'review', state: 'streaming', chars: 0, startedAt: NOW, seen: false, ...overrides }
}

// ───────────────────────────── 规划 ─────────────────────────────

export const PLAN_ID = fid('pln', 1)
export const PLAN_VERSION_1 = fid('plv', 1)
export const TASK_A = fid('tsk', 21)
export const TASK_B = fid('tsk', 22)
export const TASK_C = fid('tsk', 23)
export const MEETING_ID = fid('blk', 30)

export function meeting(): CalendarBlock {
  return calendarBlock(block({ id: MEETING_ID, kind: 'routine', title: '周会', startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00') }))
}

export function planOutput(): PlanOutput {
  return {
    blocks: [
      { taskId: TASK_A, newTaskIndex: -1, start: '2026-11-12T09:30', end: '2026-11-12T11:30', reason: '截止 11-13', assumptions: ['预计 240 分钟'], sources: [] },
      { taskId: TASK_A, newTaskIndex: -1, start: '2026-11-12T14:00', end: '2026-11-12T15:00', reason: '继续实现', assumptions: [], sources: [] },
      { taskId: null, newTaskIndex: 0, start: '2026-11-13T09:30', end: '2026-11-13T10:00', reason: '先跑一个小对照', assumptions: [], sources: [] },
      { taskId: TASK_B, newTaskIndex: -1, start: '2026-11-11T08:00', end: '2026-11-11T09:00', reason: '早点整理', assumptions: [], sources: [] },
    ],
    newTasks: [{ title: '跑 30 分钟对照', estimateMinutes: 30, reason: '把实现拆小' }],
    unscheduled: [{ taskId: TASK_C, title: '周会纪要', reason: '没有给预计投入' }],
    assumptions: ['周末不安排'],
  }
}

export function planDetail(overrides: Partial<PlanDetail> = {}): PlanDetail {
  const windows = [
    { date: '2026-11-12', start: '09:30', end: '12:00' },
    { date: '2026-11-12', start: '14:00', end: '18:00' },
    { date: '2026-11-13', start: '09:30', end: '12:00' },
  ]
  return {
    summary: { id: PLAN_ID, horizon: 'next7', startDate: '2026-11-11', versionCount: 1, updatedAt: NOW },
    version: {
      id: PLAN_VERSION_1,
      versionNo: 1,
      request: {
        horizon: 'next7', startDate: '2026-11-11', windows, taskIds: [TASK_A, TASK_B, TASK_C], includeEntries: false, exclusions: [], truncate: false, note: '',
      },
      output: planOutput(),
      edits: {},
      checks: [
        { index: 0, startAt: at('2026-11-12', '09:30'), endAt: at('2026-11-12', '11:30'), errors: [], warnings: [], invalidSources: [] },
        { index: 1, startAt: at('2026-11-12', '14:00'), endAt: at('2026-11-12', '15:00'), errors: [], warnings: [{ code: 'overlap', detail: MEETING_ID }], invalidSources: [] },
        { index: 2, startAt: at('2026-11-13', '09:30'), endAt: at('2026-11-13', '10:00'), errors: [], warnings: [], invalidSources: [] },
        { index: 3, startAt: at('2026-11-11', '08:00'), endAt: at('2026-11-11', '09:00'), errors: [{ code: 'in-past' }, { code: 'outside-window' }], warnings: [], invalidSources: [] },
      ],
      snapshot: { ...snapshot({ kind: 'range', from: '2026-11-11', to: '2026-11-17', projectIds: [], includeInbox: false }), excluded: [], truncated: [] },
      model: { provider: 'deepseek', model: 'deepseek-v4', name: 'DeepSeek V4' },
      usage: usage({ totalTokens: 4300 }),
      generatedAt: at('2026-11-11', '09:50'),
    },
    versions: [{ id: PLAN_VERSION_1, versionNo: 1, generatedAt: at('2026-11-11', '09:50') }],
    taskTitles: { [TASK_A]: '实现最小对照', [TASK_B]: '整理结果', [TASK_C]: '周会纪要' },
    items: {},
    ...overrides,
  }
}
