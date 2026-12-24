// 表行 → 领域对象（shared/types.ts）。SELECT 的列清单和映射写在一起，联表查询时用前缀区分（t_title、p_name…）。

import type {
  BlockKind, ChangeSource, ConversationMode, Entry, EntrySourceKind, ModelInfo, Note, Project, SessionCorrection, SessionStatus, Task,
  TaskStatus, TimeBlock, TimeBlockChange,
} from '../../../shared/types.ts'
import { flag, int, intOrNull, oneOf, str, strOrNull, type Row } from './sql.ts'

export const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'done']
export const SESSION_STATUSES: readonly SessionStatus[] = ['running', 'paused', 'ended']
export const SOURCE_KINDS: readonly EntrySourceKind[] = ['user', 'ai_conversation', 'review_insight']
export const CHANGE_SOURCES: readonly ChangeSource[] = ['user', 'ai']
const BLOCK_KINDS: readonly BlockKind[] = ['task', 'routine']
const CONVERSATION_STATUSES = ['starting', 'active', 'unknown'] as const
const CONVERSATION_MODES: readonly ConversationMode[] = ['materials', 'scope-only', 'unscoped']
const CORRECTION_KINDS = ['start', 'end', 'reconcile'] as const

/** 给列清单加表别名，例如 cols('t', TASK_COLUMNS) → "t.id, t.project_id, …"。 */
export function cols(alias: string, columns: readonly string[]): string {
  return columns.map(c => `${alias}.${c}`).join(', ')
}

export const PROJECT_COLUMNS = ['id', 'name', 'intent', 'color', 'folder_id', 'archived_at', 'created_at', 'updated_at'] as const

export function projectFromRow(row: Row): Project {
  const folderId = strOrNull(row, 'folder_id')
  return {
    id: str(row, 'id'),
    name: str(row, 'name'),
    intent: str(row, 'intent'),
    color: int(row, 'color'),
    ...(folderId === null ? {} : { folderId }),
    archivedAt: intOrNull(row, 'archived_at'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export const NOTE_COLUMNS = ['id', 'project_id', 'title', 'body', 'created_at', 'updated_at'] as const

export function noteFromRow(row: Row): Note {
  return {
    id: str(row, 'id'),
    projectId: str(row, 'project_id'),
    title: str(row, 'title'),
    body: str(row, 'body'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export const TASK_COLUMNS = [
  'id', 'project_id', 'title', 'status', 'description', 'due_date', 'due_time', 'estimate_minutes', 'archived_at', 'completed_at', 'source',
  'proposal_id', 'created_at', 'updated_at',
] as const

export function taskFromRow(row: Row): Task {
  return {
    id: str(row, 'id'),
    projectId: strOrNull(row, 'project_id'),
    title: str(row, 'title'),
    status: oneOf(str(row, 'status'), TASK_STATUSES),
    description: str(row, 'description'),
    dueDate: strOrNull(row, 'due_date'),
    dueTime: strOrNull(row, 'due_time'),
    estimateMinutes: intOrNull(row, 'estimate_minutes'),
    archivedAt: intOrNull(row, 'archived_at'),
    completedAt: intOrNull(row, 'completed_at'),
    source: oneOf(str(row, 'source'), CHANGE_SOURCES),
    proposalId: strOrNull(row, 'proposal_id'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export const BLOCK_COLUMNS = [
  'id', 'kind', 'task_id', 'project_id', 'title', 'start_at', 'end_at', 'tz', 'note', 'source', 'proposal_id', 'created_at', 'updated_at',
] as const

export function blockFromRow(row: Row): TimeBlock {
  return {
    id: str(row, 'id'),
    kind: oneOf(str(row, 'kind'), BLOCK_KINDS),
    taskId: strOrNull(row, 'task_id'),
    projectId: strOrNull(row, 'project_id'),
    title: str(row, 'title'),
    startAt: int(row, 'start_at'),
    endAt: int(row, 'end_at'),
    tz: str(row, 'tz'),
    note: str(row, 'note'),
    source: oneOf(str(row, 'source'), CHANGE_SOURCES),
    proposalId: strOrNull(row, 'proposal_id'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export function blockChangeFromRow(row: Row): TimeBlockChange {
  return {
    id: int(row, 'id'),
    blockId: str(row, 'block_id'),
    oldStart: int(row, 'old_start'),
    oldEnd: int(row, 'old_end'),
    newStart: int(row, 'new_start'),
    newEnd: int(row, 'new_end'),
    changedAt: int(row, 'changed_at'),
    source: oneOf(str(row, 'source'), CHANGE_SOURCES),
    proposalId: strOrNull(row, 'proposal_id'),
  }
}

export const SESSION_COLUMNS = [
  'id', 'task_id', 'block_id', 'focus_title', 'status', 'reconcile_pending', 'started_at', 'ended_at', 'last_activity_at', 'tz', 'pause_count',
  'created_at', 'updated_at', 'proposal_id', 'project_id',
] as const

/** 会话本身的列（区间与修正记录另外查）。 */
export interface SessionCore {
  id: string
  taskId: string | null
  blockId: string | null
  focusTitle: string | null
  status: SessionStatus
  reconcilePending: boolean
  startedAt: number
  endedAt: number | null
  lastActivityAt: number
  tz: string
  pauseCount: number
  createdAt: number
  updatedAt: number
  /** 补记专注建议确认后写入的建议 ID（V0.1.4）；用户自己记的为 null。 */
  proposalId: string | null
  /** 独立专注直接归属的项目；挂了任务的会话恒为 null，项目跟着任务走。 */
  projectId: string | null
}

export function sessionCoreFromRow(row: Row): SessionCore {
  return {
    id: str(row, 'id'),
    taskId: strOrNull(row, 'task_id'),
    blockId: strOrNull(row, 'block_id'),
    focusTitle: strOrNull(row, 'focus_title'),
    status: oneOf(str(row, 'status'), SESSION_STATUSES),
    reconcilePending: flag(row, 'reconcile_pending'),
    startedAt: int(row, 'started_at'),
    endedAt: intOrNull(row, 'ended_at'),
    lastActivityAt: int(row, 'last_activity_at'),
    tz: str(row, 'tz'),
    pauseCount: int(row, 'pause_count'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
    proposalId: strOrNull(row, 'proposal_id'),
    projectId: strOrNull(row, 'project_id'),
  }
}

export function correctionFromRow(row: Row): SessionCorrection {
  return {
    kind: oneOf(str(row, 'kind'), CORRECTION_KINDS),
    oldValue: strOrNull(row, 'old_value'),
    newValue: strOrNull(row, 'new_value'),
    correctedAt: int(row, 'corrected_at'),
    note: str(row, 'note'),
  }
}

export const ENTRY_COLUMNS = [
  'id', 'body', 'recorded_at', 'tz', 'project_id', 'task_id', 'session_id', 'source_kind', 'source_ref', 'created_at', 'updated_at',
] as const

export function entryFromRow(row: Row): Entry {
  return {
    id: str(row, 'id'),
    body: str(row, 'body'),
    recordedAt: int(row, 'recorded_at'),
    tz: str(row, 'tz'),
    projectId: strOrNull(row, 'project_id'),
    taskId: strOrNull(row, 'task_id'),
    sessionId: strOrNull(row, 'session_id'),
    sourceKind: oneOf(str(row, 'source_kind'), SOURCE_KINDS),
    sourceRef: strOrNull(row, 'source_ref'),
    createdAt: int(row, 'created_at'),
    updatedAt: int(row, 'updated_at'),
  }
}

export function conversationStatus(value: string): 'starting' | 'active' | 'unknown' {
  return oneOf(value, CONVERSATION_STATUSES)
}

export function conversationMode(value: string): ConversationMode {
  return oneOf(value, CONVERSATION_MODES)
}

/** model_json → ModelInfo；不是预期形状时当作没有（只读显示，不报错也不记内容）。 */
export function parseModelInfo(json: string | null): ModelInfo | null {
  if (json === null) return null
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const { provider, model, name } = record
  if (typeof provider !== 'string' || typeof model !== 'string' || typeof name !== 'string') return null
  return { provider, model, name }
}
