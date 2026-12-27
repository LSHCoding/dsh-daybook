// 界面测试用的数据样例（不依赖 DOM，纯逻辑测试也能用）。

import type { CaptureState, TargetOption } from '../../../src/shared/app-api.ts'
import { zonedToEpoch } from '../../../src/shared/time.ts'
import type {
  AppStatus, CalendarBlock, CurrentSession, Entry, EntryView, Prefs, Project, Task, TaskDetail, TaskListItem, TimeBlock, WorkSession,
} from '../../../src/shared/types.ts'

export const TZ = 'Asia/Shanghai'
/** 测试里的「现在」：2026-11-11（周三）10:00，上海时间。 */
export const NOW = zonedToEpoch({ year: 2026, month: 11, day: 11, hour: 10, minute: 0 }, TZ)

export function at(date: string, time: string, tz = TZ): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return zonedToEpoch({ year: year!, month: month!, day: day!, hour: hour!, minute: minute! }, tz)
}

let seq = 0
export function id(prefix: string): string {
  seq += 1
  return `${prefix}_${seq.toString(16).padStart(32, '0')}`
}

export function prefs(overrides: Partial<Prefs> = {}): Prefs {
  return {
    version: 1,
    shortcuts: { capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+O' },
    autostart: false,
    autostartAsked: true,
    hideCaptureAfterSave: true,
    promptEntryAfterSession: true,
    weekStart: 1,
    locale: 'zh',
    theme: 'light',
    lastDshAppearance: null,
    aiNoticeAcknowledged: false,
    agentNoticeAcknowledged: overrides.aiNoticeAcknowledged ?? false, // 用例里多半是两份都看过；分开的另给
    mainWindow: null,
    captureWindow: null,
    lastPage: null,
    preferredProfile: null,
    mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' },
    agent: { rulesDir: null, visibility: 'full' },
    models: {},
    ...overrides,
  }
}

export function status(overrides: Partial<AppStatus> = {}): AppStatus {
  return {
    appVersion: '0.1.0',
    connection: 'offline',
    connectionError: null,
    hosts: [],
    activeHostId: null,
    preferredProfile: null,
    shortcuts: [
      { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
      { command: 'main', accelerator: 'Control+Alt+M', registered: true },
      { command: 'compose', accelerator: 'Control+Alt+O', registered: true },
    ],
    pendingProposals: 0,
    dataError: null,
    updateAvailable: false,
    materialBudget: 24000,
    models: null,
    appearance: { locale: 'zh', theme: 'light' },
    ...overrides,
  }
}

export function project(overrides: Partial<Project> = {}): Project {
  return { id: id('prj'), name: '方案验证', intent: '', color: 0, archivedAt: null, createdAt: NOW, updatedAt: NOW, ...overrides }
}

export function task(overrides: Partial<Task> = {}): Task {
  return {
    id: id('tsk'),
    projectId: null,
    title: '实现最小对照',
    status: 'todo',
    description: '',
    dueDate: null,
    dueTime: null,
    estimateMinutes: null,
    archivedAt: null,
    completedAt: null,
    source: 'user',
    proposalId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

export function taskItem(value: Task, overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    task: value,
    projectName: null,
    projectColor: null,
    projectArchived: false,
    overdue: false,
    daysUntilDue: null,
    plannedCount: 0,
    actualCount: 0,
    hasOpenSession: false,
    ...overrides,
  }
}

export function block(overrides: Partial<TimeBlock> = {}): TimeBlock {
  return {
    id: id('blk'),
    kind: 'task',
    taskId: null,
    projectId: null,
    title: '',
    startAt: at('2026-11-11', '09:00'),
    endAt: at('2026-11-11', '10:00'),
    tz: TZ,
    note: '',
    source: 'user',
    proposalId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

export function calendarBlock(value: TimeBlock, overrides: Partial<CalendarBlock> = {}): CalendarBlock {
  return {
    block: value,
    taskTitle: value.kind === 'task' ? '实现最小对照' : null,
    taskStatus: value.kind === 'task' ? 'todo' : null,
    projectId: null,
    projectName: null,
    projectColor: null,
    overdue: false,
    archived: false,
    ...overrides,
  }
}

export function session(overrides: Partial<WorkSession> = {}): WorkSession {
  const startedAt = overrides.startedAt ?? at('2026-11-11', '09:05')
  return {
    id: id('wss'),
    taskId: id('tsk'),
    blockId: null,
    status: 'ended',
    startedAt,
    endedAt: at('2026-11-11', '10:53'),
    lastActivityAt: at('2026-11-11', '10:53'),
    tz: TZ,
    pauseCount: 1,
    reconcilePending: false,
    intervals: [{ startAt: startedAt, endAt: at('2026-11-11', '10:53') }],
    corrections: [],
    createdAt: startedAt,
    updatedAt: startedAt,
    ...overrides,
  }
}

export function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: id('ent'),
    body: '今天原本要实现，但发现评价标准还没有明确。',
    recordedAt: at('2026-11-11', '10:42'),
    tz: TZ,
    projectId: null,
    taskId: null,
    sessionId: null,
    sourceKind: 'user',
    sourceRef: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

export function entryView(value: Entry, overrides: Partial<EntryView> = {}): EntryView {
  return { entry: value, taskTitle: null, projectName: null, sourceDeleted: false, ...overrides }
}

export function taskDetail(value: Task, overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    item: taskItem(value),
    project: null,
    blocks: [],
    blockChanges: [],
    sessions: [],
    actualMs: 0,
    entries: [],
    conversations: [],
    reviews: [],
    canMove: true,
    ...overrides,
  }
}

export function currentSession(value: WorkSession, taskTitle = '实现最小对照'): CurrentSession {
  return { session: value, taskTitle, projectName: null }
}

export function captureState(overrides: Partial<CaptureState> = {}): CaptureState {
  return {
    draft: { text: '', target: null, clientRequestId: 'req-1' },
    target: { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' },
    hideAfterSave: true,
    ...overrides,
  }
}

export function targetOption(kind: 'task' | 'project', title: string, projectName: string | null = null): TargetOption {
  return { target: { kind, id: id(kind === 'task' ? 'tsk' : 'prj') }, title, projectName, projectId: projectName === null ? null : id('prj'), projectColor: projectName === null ? null : 0 }
}

