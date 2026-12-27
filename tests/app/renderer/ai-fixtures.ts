// 路径 B 界面测试用的数据样例：在线的 Host、材料预览、对话记录、行动建议。不依赖 DOM，纯逻辑测试也能用。

import type {
  AppStatus, ConversationDetail, ConversationSummary, HostView, MaterialPreview, MaterialRef, MaterialType, PreviewItem, Proposal,
  ProposalFields, ProposalView, ProgramStats,
} from '../../../src/shared/types.ts'
import { at, NOW, status, TZ } from './fixtures.ts'

/** 固定的对象 ID（<前缀>_<32 位十六进制>，界面按前缀认出材料类型）。 */
export function fid(prefix: string, n: number): string {
  return `${prefix}_${n.toString(16).padStart(32, '0')}`
}

export const TASK_ID = fid('tsk', 1)
export const PROJECT_ID = fid('prj', 1)
export const CONVERSATION_ID = fid('cnv', 1)

export function host(overrides: Partial<HostView> = {}): HostView {
  return {
    id: 'host-web',
    profile: 'web',
    hostVersion: '0.1.0',
    connectedAt: NOW,
    outdated: null,
    modelAvailable: true,
    modelName: 'deepseek-v4',
    agentAvailable: true,
    pagesOnline: 1,
    ...overrides,
  }
}

/** 选定的 Host 在线、有模型。 */
export function onlineStatus(overrides: Partial<AppStatus> = {}): AppStatus {
  return status({ connection: 'connected', hosts: [host()], activeHostId: 'host-web', ...overrides })
}

export function stats(overrides: Partial<ProgramStats> = {}): ProgramStats {
  return {
    tasks: { total: 1, todo: 1, doing: 0, done: 0 },
    blocks: { count: 2, plannedMinutes: 300 },
    sessions: { count: 1, actualMinutes: 108 },
    entries: { total: 3, user: 2, aiConversation: 1, reviewInsight: 0 },
    range: null,
    ...overrides,
  }
}

export function ref(type: MaterialType, id: string, extra: Partial<MaterialRef> = {}): MaterialRef {
  return { type, id, updatedAt: NOW, ...extra }
}

export function item(type: MaterialType, id: string, label: string, extra: Partial<PreviewItem> = {}): PreviewItem {
  return { ref: ref(type, id), label, excerpt: '', excluded: false, ...extra }
}

export const ENTRY_1 = fid('ent', 1)
export const ENTRY_2 = fid('ent', 2)
export const ENTRY_3 = fid('ent', 3)

/** 任务范围的预览：项目意图 1、任务 1、时间块 2、会话 1、记录 3（手写 2、AI 内容 1）。 */
export function preview(overrides: Partial<MaterialPreview> = {}): MaterialPreview {
  return {
    scopeKey: `task:${TASK_ID}`,
    scopeLabel: '任务「实现最小对照」',
    groups: [
      { type: 'project', items: [item('project', PROJECT_ID, '方案验证')] },
      { type: 'task', items: [item('task', TASK_ID, '实现最小对照')] },
      { type: 'block', items: [item('block', fid('blk', 1), '11-11 09:30–11:30'), item('block', fid('blk', 2), '11-12 14:00–15:00')] },
      { type: 'session', items: [item('session', fid('wss', 1), '11-11 09:05–10:53')] },
      {
        type: 'entry',
        items: [
          item('entry', ENTRY_1, '11-11 10:42', { excerpt: '今天原本要实现，但发现评价标准还没有明确。', sourceKind: 'user' }),
          item('entry', ENTRY_2, '11-11 11:30', { excerpt: '先明确一个可验证的结果', sourceKind: 'ai_conversation' }),
          item('entry', ENTRY_3, '11-12 09:10', { excerpt: '已写出评价标准；实现尚未开始。', sourceKind: 'user' }),
        ],
      },
    ],
    excludedTypes: [],
    stats: stats(),
    budget: { limit: 24000, estimated: 3212 },
    overBudget: false,
    truncated: [],
    noEntries: false,
    rememberedExclusions: 0,
    ...overrides,
  }
}

export function conversationSummary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: CONVERSATION_ID,
    status: 'active',
    mode: 'materials',
    sharing: true,
    includeNewMaterial: false,
    scopeLabel: '任务「实现最小对照」',
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    dshSessionId: 'session-42',
    hostProfile: 'web',
    model: { provider: 'deepseek', model: 'deepseek-v4', name: 'DeepSeek V4' },
    startedAt: at('2026-11-11', '09:00'),
    ...overrides,
  }
}

export function conversationDetail(overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  const summary = overrides.summary ?? conversationSummary()
  return {
    summary,
    openingQuestion: '我总觉得推进不顺，想理一下卡在哪。',
    snapshot: {
      version: 1,
      generatedAt: summary.startedAt,
      tz: TZ,
      scope: { kind: 'task', taskId: TASK_ID },
      scopeLabel: summary.scopeLabel,
      // 和 sources 对应：第三条是发送过、后来被删除的记录。
      items: [
        ref('task', TASK_ID, { title: '实现最小对照' }),
        ref('entry', ENTRY_1, { time: '2026-11-11 10:42' }),
        ref('entry', ENTRY_3, { time: '2026-11-12 09:10' }),
      ],
      stats: stats(),
      excluded: [ref('entry', ENTRY_2, { time: '2026-11-11 11:30' })],
      truncated: [],
      budget: { limit: 24000, estimated: 3212 },
    },
    sources: [
      { ref: ref('task', TASK_ID, { title: '实现最小对照' }), status: 'ok' },
      { ref: ref('entry', ENTRY_1, { time: '2026-11-11 10:42' }), status: 'modified' },
      { ref: ref('entry', ENTRY_3, { time: '2026-11-12 09:10' }), status: 'deleted' },
    ],
    proposals: [],
    savedEntries: [],
    ...overrides,
  }
}

let proposalSeq = 100

export function proposal(data: ProposalFields, overrides: Partial<Proposal> = {}): Proposal {
  proposalSeq += 1
  return {
    id: fid('prp', proposalSeq),
    kind: data.kind,
    origin: 'conversation',
    originId: CONVERSATION_ID,
    data,
    sourceIds: [ENTRY_1],
    reason: '先做一个小验证',
    dependsOn: null,
    status: 'pending',
    result: null,
    createdAt: at('2026-11-11', '09:30'),
    decidedAt: null,
    ...overrides,
  }
}

export function view(value: Proposal, overrides: Partial<ProposalView> = {}): ProposalView {
  return {
    proposal: value,
    flags: [],
    invalidSourceIds: [],
    overlaps: [],
    originLabel: '对话 · 11-11 09:00',
    originDeleted: false,
    taskTitle: null,
    ...overrides,
  }
}

export function taskProposal(title: string, overrides: Partial<Proposal> = {}): Proposal {
  return proposal({
    kind: 'create_task',
    fields: { title, description: '只跑 30 分钟', projectId: null, dueDate: '2026-11-13', estimateMinutes: 30 },
  }, overrides)
}

export function blockProposal(taskId: string | null, overrides: Partial<Proposal> = {}): Proposal {
  return proposal({
    kind: 'create_time_block',
    fields: { taskId, startAt: at('2026-11-13', '09:30'), endAt: at('2026-11-13', '10:00'), tz: TZ, note: '' },
  }, overrides)
}

export function entryProposal(body: string, overrides: Partial<Proposal> = {}): Proposal {
  return proposal({ kind: 'save_entry', fields: { body, target: { kind: 'task', id: TASK_ID } } }, overrides)
}
