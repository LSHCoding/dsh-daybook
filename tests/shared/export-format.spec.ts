import { describe, expect, it } from 'vitest'

import {
  checkExportFile,
  emptyExportData,
  EXPORT_SCHEMA_VERSION,
  EXPORT_TABLES,
  makeExportFile,
  type ExportData,
  type ExportFile,
} from '../../src/shared/export-format.ts'

const hex = (n: number): string => n.toString(16).padStart(32, '0')
const ID = {
  pfd: (n: number) => `pfd_${hex(n)}`,
  prj: (n: number) => `prj_${hex(n)}`,
  tsk: (n: number) => `tsk_${hex(n)}`,
  nte: (n: number) => `nte_${hex(n)}`,
  blk: (n: number) => `blk_${hex(n)}`,
  fci: (n: number) => `fci_${hex(n)}`,
  wss: (n: number) => `wss_${hex(n)}`,
  ent: (n: number) => `ent_${hex(n)}`,
  cnv: (n: number) => `cnv_${hex(n)}`,
  rev: (n: number) => `rev_${hex(n)}`,
  rvv: (n: number) => `rvv_${hex(n)}`,
  pln: (n: number) => `pln_${hex(n)}`,
  plv: (n: number) => `plv_${hex(n)}`,
  prp: (n: number) => `prp_${hex(n)}`,
}
const T0 = 1_762_600_000_000
const SENTINEL = 'SENTINEL-7f3a-do-not-log'

function sample(): ExportData {
  const d = emptyExportData()
  d.projects.push({ id: ID.prj(1), folderId: null, name: '写作', intent: '', color: 3, archivedAt: null, createdAt: T0, updatedAt: T0 })
  d.notes.push({ id: ID.nte(1), projectId: ID.prj(1), title: '参考文献', body: '## 待读\n\n- 论文 A', createdAt: T0, updatedAt: T0 + 1000 })
  d.tasks.push({
    id: ID.tsk(1), projectId: ID.prj(1), title: '第二章', status: 'doing', description: '', dueDate: '2026-11-20',
    dueTime: '14:30', estimateMinutes: 90, archivedAt: null, completedAt: null, source: 'user', proposalId: null, createdAt: T0, updatedAt: T0,
  })
  d.timeBlocks.push(
    {
      id: ID.blk(1), kind: 'task', taskId: ID.tsk(1), projectId: null, title: '', startAt: T0, endAt: T0 + 3_600_000, tz: 'Asia/Shanghai', note: '',
      source: 'user', proposalId: null, createdAt: T0, updatedAt: T0,
    },
    {
      id: ID.blk(2), kind: 'routine', taskId: null, projectId: null, title: '组会', startAt: T0 + 7_200_000, endAt: T0 + 9_000_000, tz: 'Asia/Shanghai',
      note: '', source: 'user', proposalId: null, createdAt: T0, updatedAt: T0,
    },
  )
  d.timeBlockChanges.push({
    id: 1, blockId: ID.blk(1), oldStart: T0 - 3_600_000, oldEnd: T0, newStart: T0, newEnd: T0 + 3_600_000, changedAt: T0,
    source: 'user', proposalId: null,
  })
  d.workSessions.push({
    id: ID.wss(1), taskId: ID.tsk(1), blockId: ID.blk(1), focusTitle: null, status: 'ended', reconcilePending: false, startedAt: T0,
    endedAt: T0 + 1_800_000, lastActivityAt: T0 + 1_800_000, tz: 'Asia/Shanghai', pauseCount: 0, createdAt: T0, updatedAt: T0,
    proposalId: null, projectId: null,
  })
  d.sessionIntervals.push({ id: 1, sessionId: ID.wss(1), startAt: T0, endAt: T0 + 1_800_000 })
  d.sessionCorrections.push({
    id: 1, sessionId: ID.wss(1), kind: 'end', oldValue: String(T0 + 1_700_000), newValue: String(T0 + 1_800_000), correctedAt: T0, note: '',
  })
  d.sessionOriginals.push({
    sessionId: ID.wss(1), startedAt: T0, endedAt: T0 + 1_700_000,
    intervals: [{ startAt: T0, endAt: T0 + 600_000 }, { startAt: T0 + 900_000, endAt: T0 + 1_700_000 }],
  })
  d.entries.push({
    id: ID.ent(1), body: `卡在论证顺序 ${SENTINEL}`, recordedAt: T0 + 600_000, tz: 'Asia/Shanghai', projectId: ID.prj(1),
    taskId: ID.tsk(1), sessionId: ID.wss(1), sourceKind: 'user', sourceRef: null, clientRequestId: 'req-1', requestHash: 'h1',
    createdAt: T0, updatedAt: T0,
  })
  d.conversations.push({
    id: ID.cnv(1), status: 'active', mode: 'materials', scope: { kind: 'task', taskId: ID.tsk(1) }, scopeKey: 'task:1',
    snapshot: { items: [] }, sharing: true, includeNew: false, projectId: ID.prj(1), taskId: ID.tsk(1), openingQuestion: '下一步？',
    dshSessionId: 'session-abc', hostProfile: 'daybook-dev', model: { id: 'deepseek-chat' }, startedAt: T0, createdAt: T0, updatedAt: T0,
  })
  d.conversationReturnedIds.push({ conversationId: ID.cnv(1), materialId: ID.ent(1), firstReturnedAt: T0 })
  d.reviews.push({
    id: ID.rev(1), scope: { kind: 'project', projectId: ID.prj(1) }, scopeKey: 'project:1', projectIds: [ID.prj(1)], status: 'saved',
    currentVersionId: ID.rvv(1), createdAt: T0, updatedAt: T0,
  })
  d.reviewVersions.push({
    id: ID.rvv(1), reviewId: ID.rev(1), versionNo: 1, snapshot: {}, rawText: '```json\n{}\n```', parsed: {}, check: {}, edits: {},
    model: null, usage: null, generatedAt: T0,
  })
  d.plans.push({ id: ID.pln(1), request: { from: '2026-11-10' }, currentVersionId: ID.plv(1), createdAt: T0, updatedAt: T0 })
  d.planVersions.push({
    id: ID.plv(1), planId: ID.pln(1), versionNo: 1, request: {}, snapshot: {}, rawText: '', parsed: {}, edits: {},
    model: null, usage: null, generatedAt: T0,
  })
  d.proposals.push(
    {
      id: ID.prp(1), kind: 'create_task', originKind: 'conversation', originId: ID.cnv(1), fields: { title: '列提纲' },
      sourceIds: [ID.ent(1)], reason: '', sourceCheck: { status: 'valid' }, dependsOn: null, status: 'pending', result: null,
      idempotencyKey: 'session-abc:call_0:0', argsHash: 'a1', createdAt: T0, decidedAt: null,
    },
    {
      id: ID.prp(2), kind: 'create_time_block', originKind: 'conversation', originId: ID.cnv(1), fields: {},
      sourceIds: ['not-a-real-id'], reason: '', sourceCheck: { status: 'invalid' }, dependsOn: ID.prp(1), status: 'pending', result: null,
      idempotencyKey: 'session-abc:call_0:1', argsHash: 'a2', createdAt: T0, decidedAt: null,
    },
  )
  d.scopeMemory.push({ scopeKey: 'task:1', excluded: [ID.ent(9)], updatedAt: T0 })
  return d
}

function fileOf(data: ExportData): ExportFile {
  return makeExportFile({ data, exportedAt: new Date(T0).toISOString(), timeZone: 'Asia/Shanghai', appVersion: '0.1.0' })
}

/** 走一遍序列化，和恢复时读到的对象一样。 */
function roundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown
}

function withoutProjectFolders(file: ExportFile) {
  const { projectFolders: _folders, projects, ...remainingData } = file.data
  const { projectFolders: _count, ...counts } = file.counts
  const { tasks, ...rest } = remainingData
  return {
    ...file,
    counts,
    data: {
      ...rest,
      tasks: tasks.map(({ dueTime: _time, ...row }) => row),
      projects: projects.map(({ folderId: _folder, ...row }) => row),
    },
  }
}

/** 版本 5 的文件：有项目文件夹，任务没有 dueTime。 */
function withoutDueTime(file: ExportFile) {
  const { tasks, ...data } = file.data
  return { ...file, schemaVersion: 5, data: { ...data, tasks: tasks.map(({ dueTime: _time, ...row }) => row) } }
}

function expectFail(value: unknown, code: string, detail: string): void {
  const result = checkExportFile(value)
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.code).toBe(code)
  expect(result.detail).toBe(detail)
  expect(result.detail).not.toContain(SENTINEL)
}

describe('export-format', () => {
  it('accepts a complete file after a JSON round trip', () => {
    const file = fileOf(sample())
    const result = checkExportFile(roundTrip(file))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.file.data.entries[0]?.body).toContain(SENTINEL)
    for (const table of EXPORT_TABLES) expect(result.file.counts[table]).toBe(file.data[table].length)
  })

  it('accepts an empty export', () => {
    expect(checkExportFile(roundTrip(fileOf(emptyExportData()))).ok).toBe(true)
  })

  it.each([2, 3])('restores a schema-%d backup without focus item fields', (schemaVersion) => {
    const file = withoutProjectFolders(fileOf(sample()))
    const { focusItems: _items, workSessions, ...data } = file.data
    const { focusItems: _count, ...counts } = file.counts
    const legacySessions = workSessions.map(({ focusTitle: _title, ...row }) => row)
    const result = checkExportFile(roundTrip({ ...file, schemaVersion, data: { ...data, workSessions: legacySessions }, counts }))
    expect(result.ok && result.file.data.focusItems).toEqual([])
    expect(result.ok && result.file.data.workSessions[0]).toMatchObject({ taskId: ID.tsk(1), blockId: ID.blk(1), focusTitle: null })
  })

  it('restores a schema-4 backup with project colors and no folders', () => {
    const file = withoutProjectFolders(fileOf(sample()))
    const result = checkExportFile(roundTrip({ ...file, schemaVersion: 4 }))
    expect(result.ok && result.file.data.projectFolders).toEqual([])
    expect(result.ok && result.file.data.projects[0]).toMatchObject({ folderId: null, color: 3 })
  })

  it('preserves folders, project membership and colors in a schema-5 backup', () => {
    const data = sample()
    data.projectFolders.push({ id: ID.pfd(1), name: '研究' })
    data.projects[0]!.folderId = ID.pfd(1)
    data.projects[0]!.color = 11
    const result = checkExportFile(roundTrip(fileOf(data)))
    expect(result.ok && result.file.data).toEqual(data)
  })

  it('keeps the task due time through a JSON round trip', () => {
    const data = sample()
    const result = checkExportFile(roundTrip(fileOf(data)))
    expect(result.ok && result.file.data.tasks[0]).toMatchObject({ dueDate: '2026-11-20', dueTime: '14:30' })
  })

  it('restores a schema-5 backup without due times: the dates stay, the times are empty', () => {
    const file = withoutDueTime(fileOf(sample()))
    const result = checkExportFile(roundTrip(file))
    expect(result.ok && result.file.data.tasks[0]).toMatchObject({ dueDate: '2026-11-20', dueTime: null })
  })

  it('keeps the four agent proposal kinds and the AI-logged session through a JSON round trip (schema 7)', () => {
    const d = sample()
    d.workSessions[0]!.proposalId = ID.prp(3)
    d.proposals.push(...(['add_focus_session', 'update_task', 'set_task_status', 'update_time_block'] as const).map((kind, n) => ({
      id: ID.prp(3 + n), kind, originKind: 'conversation' as const, originId: ID.cnv(1), fields: {}, sourceIds: [], reason: '',
      sourceCheck: { kind: 'checked', valid: [], invalid: [] }, dependsOn: null, status: 'created' as const, result: [{ type: 'session', id: ID.wss(1) }],
      idempotencyKey: `mcp:codex:2026-12-15:abcd:${n}`, argsHash: 'h', createdAt: T0, decidedAt: T0,
    })))
    const result = checkExportFile(roundTrip(fileOf(d)))
    expect(result.ok).toBe(true)
    expect(result.ok && result.file.data.workSessions[0]?.proposalId).toBe(ID.prp(3))
    expect(result.ok && result.file.data.proposals.map(p => p.kind).slice(2)).toEqual(['add_focus_session', 'update_task', 'set_task_status', 'update_time_block'])
  })

  it('restores a schema-6 backup without session proposal IDs: every session counts as logged by the user', () => {
    const file = fileOf(sample())
    const { workSessions, ...data } = file.data
    const legacy = { ...file, schemaVersion: 6, data: { ...data, workSessions: workSessions.map(({ proposalId: _id, ...row }) => row) } }
    const result = checkExportFile(roundTrip(legacy))
    expect(result.ok).toBe(true)
    expect(result.ok && result.file.data.workSessions[0]).toMatchObject({ id: ID.wss(1), proposalId: null })
    expect(result.ok && result.file.data.tasks[0]).toMatchObject({ dueTime: '14:30' })
    // 版本 6 已经有截止时间：缺了说明文件被截断或改过，不替它补
    const { tasks, ...rest } = legacy.data
    const truncated = { ...legacy, data: { ...rest, tasks: tasks.map(({ dueTime: _time, ...row }) => row) } }
    expectFail(roundTrip(truncated), 'daybook/restore/invalid-record', 'tasks[0].dueTime')
  })

  it('writes the default routine project only when it is one of the exported projects (schema 8)', () => {
    const base = { data: sample(), exportedAt: new Date(T0).toISOString(), timeZone: 'Asia/Shanghai', appVersion: '0.1.5' }
    expect(makeExportFile({ ...base, routineProjectId: ID.prj(1) }).routineProjectId).toBe(ID.prj(1))
    // meta 里的键指向已经不在的项目、或者没有键：写 null
    expect(makeExportFile({ ...base, routineProjectId: ID.prj(9) }).routineProjectId).toBeNull()
    expect(makeExportFile(base).routineProjectId).toBeNull()
    const file = makeExportFile({ ...base, routineProjectId: ID.prj(1) })
    const result = checkExportFile(roundTrip(file))
    expect(result.ok && result.file.routineProjectId).toBe(ID.prj(1))
    // 更早的文件没有这个字段；null 也接受；不是项目 ID 的值算损坏
    const { routineProjectId: _id, ...older } = file
    expect(checkExportFile(roundTrip(older)).ok).toBe(true)
    expect(checkExportFile(roundTrip({ ...file, routineProjectId: null })).ok).toBe(true)
    expectFail(roundTrip({ ...file, routineProjectId: ID.tsk(1) }), 'daybook/restore/invalid-format', 'routineProjectId')
  })

  it('keeps project notes through a JSON round trip (schema 9)', () => {
    const data = sample()
    const result = checkExportFile(roundTrip(fileOf(data)))
    expect(result.ok && result.file.data.notes).toEqual(data.notes)
    expect(result.ok && result.file.counts.notes).toBe(1)
  })

  it('restores a schema-8 backup without notes: the table is empty and the other tables are untouched', () => {
    const file = fileOf(sample())
    const { notes: _notes, ...data } = file.data
    const { notes: _count, ...counts } = file.counts
    const legacy = roundTrip({ ...file, schemaVersion: 8, data, counts })
    const result = checkExportFile(legacy)
    expect(result.ok).toBe(true)
    expect(result.ok && result.file.data.notes).toEqual([])
    expect(result.ok && result.file.counts.notes).toBe(0)
    expect(result.ok && result.file.data.timeBlocks).toEqual(file.data.timeBlocks)
    // 版本 8 已经有日常块的项目：缺了说明文件被截断或改过，不替它补
    const timeBlocks = data.timeBlocks.map(({ projectId: _p, ...row }) => row)
    const truncated = { ...(legacy as Record<string, unknown>), data: { ...data, timeBlocks } }
    expectFail(roundTrip(truncated), 'daybook/restore/invalid-record', 'timeBlocks[0].projectId')
  })

  it('does not relax schema 9: a missing notes table, a bad note row or a dangling project is rejected', () => {
    const file = roundTrip(fileOf(sample())) as ExportFile
    const { notes: _notes, ...withoutNotes } = file.data
    expectFail({ ...file, data: withoutNotes }, 'daybook/restore/invalid-format', 'data.notes')
    const note = file.data.notes[0]!
    const rows = (notes: unknown[]) => ({ ...file, data: { ...file.data, notes }, counts: { ...file.counts, notes: notes.length } })
    expectFail(rows([{ ...note, id: ID.tsk(1) }]), 'daybook/restore/invalid-record', 'notes[0].id')
    expectFail(rows([{ ...note, title: '   ' }]), 'daybook/restore/invalid-record', 'notes[0].title')
    const { body: _body, ...noBody } = note
    expectFail(rows([noBody]), 'daybook/restore/invalid-record', 'notes[0].body')
    expectFail(rows([{ ...note, projectId: null }]), 'daybook/restore/invalid-record', 'notes[0].projectId')
    expectFail(rows([{ ...note, projectId: ID.prj(9) }]), 'daybook/restore/integrity', 'notes[0].projectId')
    expectFail(rows([note, note]), 'daybook/restore/integrity', 'notes[1].id duplicate')
  })

  it('does not relax schema 7: a session without proposalId or an unknown proposal kind is rejected', () => {
    const file = fileOf(sample())
    const { proposalId: _id, ...session } = file.data.workSessions[0]!
    expectFail(roundTrip({ ...file, data: { ...file.data, workSessions: [session] } }), 'daybook/restore/invalid-record', 'workSessions[0].proposalId')
    const proposals = file.data.proposals.map((p, n) => (n === 0 ? { ...p, kind: 'delete_task' } : p))
    expectFail(roundTrip({ ...file, data: { ...file.data, proposals } }), 'daybook/restore/invalid-record', 'proposals[0].kind')
  })

  it('does not relax the current schema: a missing, malformed or dateless due time is rejected', () => {
    const file = roundTrip(fileOf(sample())) as ExportFile
    const task = file.data.tasks[0]!
    const { dueTime: _time, ...missing } = task
    expectFail({ ...file, data: { ...file.data, tasks: [missing] } }, 'daybook/restore/invalid-record', 'tasks[0].dueTime')
    expectFail({ ...file, data: { ...file.data, tasks: [{ ...task, dueTime: '24:00' }] } }, 'daybook/restore/invalid-record', 'tasks[0].dueTime')
    expectFail({ ...file, data: { ...file.data, tasks: [{ ...task, dueTime: '9:30' }] } }, 'daybook/restore/invalid-record', 'tasks[0].dueTime')
    expectFail({ ...file, data: { ...file.data, tasks: [{ ...task, dueDate: null }] } }, 'daybook/restore/integrity', 'tasks[0].dueTime')
  })

  it('validates project folders and references in the current schema', () => {
    const file = fileOf(sample())
    const { projectFolders: _folders, ...missingTable } = file.data
    expectFail(roundTrip({ ...file, data: missingTable }), 'daybook/restore/invalid-format', 'data.projectFolders')
    const { folderId: _folder, ...missingField } = file.data.projects[0]!
    expectFail(roundTrip({ ...file, data: { ...file.data, projects: [missingField] } }), 'daybook/restore/invalid-record', 'projects[0].folderId')

    const wrongId = { ...sample(), projectFolders: [{ id: ID.prj(1), name: '研究' }] }
    expectFail(roundTrip(fileOf(wrongId)), 'daybook/restore/invalid-record', 'projectFolders[0].id')
    const badName = { ...sample(), projectFolders: [{ id: ID.pfd(1), name: '   ' }] }
    expectFail(roundTrip(fileOf(badName)), 'daybook/restore/invalid-record', 'projectFolders[0].name')
    const duplicate = { ...sample(), projectFolders: [{ id: ID.pfd(1), name: '研究' }, { id: ID.pfd(1), name: '工作' }] }
    expectFail(roundTrip(fileOf(duplicate)), 'daybook/restore/integrity', 'projectFolders[1].id duplicate')

    const missingReference = sample()
    missingReference.projects[0]!.folderId = ID.pfd(1)
    expectFail(roundTrip(fileOf(missingReference)), 'daybook/restore/integrity', 'projects[0].folderId')
  })

  it('preserves focus items and the independent names of past sessions', () => {
    const data = sample()
    data.focusItems.push({ id: ID.fci(1), title: '写作' })
    const past = { ...data.workSessions[0]!, id: ID.wss(2), taskId: null, blockId: null, focusTitle: '已删除的阅读事项' }
    data.workSessions.push(past)
    const result = checkExportFile(roundTrip(fileOf(data)))
    expect(result.ok && result.file.data.focusItems).toEqual(data.focusItems)
    expect(result.ok && result.file.data.workSessions[1]).toEqual(past)
  })

  it('validates focus data without fabricating missing fields in the current schema', () => {
    const file = fileOf(sample())
    const { focusItems: _items, ...missingTable } = file.data
    expectFail(roundTrip({ ...file, data: missingTable }), 'daybook/restore/invalid-format', 'data.focusItems')
    const { focusTitle: _title, ...missingField } = file.data.workSessions[0]!
    const data = { ...file.data, workSessions: [missingField] }
    expectFail(roundTrip({ ...file, data }), 'daybook/restore/invalid-record', 'workSessions[0].focusTitle')

    const invalidId = { ...sample(), focusItems: [{ id: ID.tsk(1), title: '阅读' }] }
    expectFail(roundTrip(fileOf(invalidId)), 'daybook/restore/invalid-record', 'focusItems[0].id')
    const invalidTitle = { ...sample(), focusItems: [{ id: ID.fci(1), title: '   ' }] }
    expectFail(roundTrip(fileOf(invalidTitle)), 'daybook/restore/invalid-record', 'focusItems[0].title')
    const duplicate = { ...sample(), focusItems: [{ id: ID.fci(1), title: '阅读' }, { id: ID.fci(1), title: '写作' }] }
    expectFail(roundTrip(fileOf(duplicate)), 'daybook/restore/integrity', 'focusItems[1].id duplicate')

    const attached = sample()
    attached.workSessions[0]!.focusTitle = '阅读'
    expectFail(roundTrip(fileOf(attached)), 'daybook/restore/integrity', 'workSessions[0].focusTitle')
  })

  it('rejects files that are not daybook exports', () => {
    expectFail(null, 'daybook/restore/invalid-format', 'format')
    expectFail([], 'daybook/restore/invalid-format', 'format')
    expectFail({ format: 'other' }, 'daybook/restore/invalid-format', 'format')
  })

  it('rejects newer format and schema versions', () => {
    const file = roundTrip(fileOf(sample())) as Record<string, unknown>
    expectFail({ ...file, formatVersion: 2 }, 'daybook/restore/version-mismatch', 'formatVersion')
    expectFail({ ...file, schemaVersion: EXPORT_SCHEMA_VERSION + 1 }, 'daybook/restore/version-mismatch', 'schemaVersion')
  })

  describe('结构版本 1 的文件（没有 sessionOriginals）', () => {
    /** 版本 1 形态的文件内容不含以后添加的表和字段。 */
    type LooseFile = Record<string, unknown> & { data: Record<string, unknown>; counts: Record<string, unknown> }

    function v1File(): LooseFile {
      const file = roundTrip(withoutProjectFolders(fileOf(sample()))) as LooseFile
      delete file.data.sessionOriginals
      delete file.counts.sessionOriginals
      delete file.data.focusItems
      delete file.counts.focusItems
      for (const session of file.data.workSessions as Array<Record<string, unknown>>) delete session.focusTitle
      file.schemaVersion = 1
      return file
    }

    it('照常通过，这张表按空表处理，传入的对象不被改动', () => {
      const file = v1File()
      const before = structuredClone(file)
      const result = checkExportFile(file)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.file.data.sessionOriginals).toEqual([])
      expect(result.file.counts.sessionOriginals).toBe(0)
      expect(result.file.data.workSessions).toMatchObject([{ focusTitle: null }])
      expect(file).toEqual(before)
    })

    it('其余校验不放宽：缺别的表、counts 对不上、引用断裂一样拒绝', () => {
      const noEntries = v1File()
      delete noEntries.data.entries
      expectFail(noEntries, 'daybook/restore/invalid-format', 'data.entries')
      const badCount = v1File()
      badCount.counts.tasks = 5
      expectFail(badCount, 'daybook/restore/invalid-format', 'counts.tasks')
      // 版本 1 的文件里写了这张表也不是无条件放行：有行就要过校验
      const stray = v1File()
      stray.data.sessionOriginals = [{ sessionId: ID.wss(99), startedAt: T0, endedAt: T0 + 1, intervals: [] }]
      stray.counts.sessionOriginals = 1
      expectFail(stray, 'daybook/restore/integrity', 'sessionOriginals[0].sessionId')
    })

    it('当前结构版本的文件缺这张表：拒绝（说明被截断或改过）', () => {
      const file = roundTrip(fileOf(sample())) as LooseFile
      delete file.data.sessionOriginals
      expectFail(file, 'daybook/restore/invalid-format', 'data.sessionOriginals')
      const noCount = roundTrip(fileOf(sample())) as { counts: Record<string, unknown> }
      delete noCount.counts.sessionOriginals
      expectFail(noCount, 'daybook/restore/invalid-format', 'counts.sessionOriginals')
    })
  })

  it('checks session originals: interval order, one row per session, ended sessions only', () => {
    const backwards = sample()
    const row = backwards.sessionOriginals[0]
    if (row) row.intervals = [{ startAt: T0 + 2, endAt: T0 + 1 }]
    expectFail(roundTrip(fileOf(backwards)), 'daybook/restore/invalid-record', 'sessionOriginals[0].intervals[0].endAt')

    const extraKey = sample()
    const extra = extraKey.sessionOriginals[0]
    if (extra) (extra.intervals[0] as unknown as Record<string, unknown>).note = SENTINEL
    expectFail(roundTrip(fileOf(extraKey)), 'daybook/restore/invalid-record', 'sessionOriginals[0].intervals[0].note')

    const duplicate = sample()
    duplicate.sessionOriginals.push(structuredClone(duplicate.sessionOriginals[0] as ExportData['sessionOriginals'][number]))
    expectFail(roundTrip(fileOf(duplicate)), 'daybook/restore/integrity', 'sessionOriginals[1].sessionId duplicate')

    const missing = sample()
    const orphan = missing.sessionOriginals[0]
    if (orphan) orphan.sessionId = ID.wss(99)
    expectFail(roundTrip(fileOf(missing)), 'daybook/restore/integrity', 'sessionOriginals[0].sessionId')

    const open = sample()
    const session = open.workSessions[0]
    if (session) {
      session.status = 'running'
      session.endedAt = null
    }
    expectFail(roundTrip(fileOf(open)), 'daybook/restore/integrity', 'sessionOriginals[0].sessionId')
  })

  it('rejects a missing header field, an unknown table and mismatched counts', () => {
    const file = roundTrip(fileOf(sample())) as Record<string, unknown>
    const { timeZone: _tz, ...noTz } = file
    expectFail(noTz, 'daybook/restore/invalid-format', 'timeZone')
    expectFail({ ...file, data: { ...(file.data as object), extra: [] } }, 'daybook/restore/invalid-format', 'data.extra')
    expectFail({ ...file, counts: { ...(file.counts as object), tasks: 5 } }, 'daybook/restore/invalid-format', 'counts.tasks')
    const data = { ...(file.data as Record<string, unknown>) }
    delete data.entries
    expectFail({ ...file, data }, 'daybook/restore/invalid-format', 'data.entries')
  })

  it('reports the table, row and field of a bad record without the content', () => {
    const d = sample()
    const bad = roundTrip(fileOf(d)) as { data: { tasks: Array<Record<string, unknown>>; entries: Array<Record<string, unknown>> } }
    const task = bad.data.tasks[0]
    if (task !== undefined) task.status = 'later'
    expectFail(bad, 'daybook/restore/invalid-record', 'tasks[0].status')

    const extra = roundTrip(fileOf(d)) as typeof bad
    const entry = extra.data.entries[0]
    if (entry !== undefined) entry.secret = SENTINEL
    expectFail(extra, 'daybook/restore/invalid-record', 'entries[0].secret')

    const badId = roundTrip(fileOf(d)) as typeof bad
    const task2 = badId.data.tasks[0]
    if (task2 !== undefined) task2.id = 'tsk_1'
    expectFail(badId, 'daybook/restore/invalid-record', 'tasks[0].id')
  })

  it('rejects values that JSON cannot carry inside JSON columns', () => {
    const d = sample()
    const conversation = d.conversations[0]
    if (conversation !== undefined) conversation.scope = { n: Number.NaN }
    expectFail(fileOf(d), 'daybook/restore/invalid-record', 'conversations[0].scope')
  })

  it('checks references between tables', () => {
    const cases: Array<[string, (d: ExportData) => void]> = [
      ['tasks[0].projectId', (d) => { const t = d.tasks[0]; if (t) t.projectId = ID.prj(99) }],
      ['timeBlocks[1].taskId', (d) => { const b = d.timeBlocks[1]; if (b) b.taskId = ID.tsk(1) }],
      ['timeBlocks[0].taskId', (d) => { const b = d.timeBlocks[0]; if (b) b.taskId = null }],
      ['timeBlocks[0].endAt', (d) => { const b = d.timeBlocks[0]; if (b) b.endAt = b.startAt }],
      ['timeBlockChanges[0].blockId', (d) => { const c = d.timeBlockChanges[0]; if (c) c.blockId = ID.blk(99) }],
      ['workSessions[0].taskId', (d) => { const s = d.workSessions[0]; if (s) s.taskId = ID.tsk(99) }],
      ['workSessions[0].blockId', (d) => { const s = d.workSessions[0]; if (s) s.taskId = null }],
      ['workSessions[0].endedAt', (d) => { const s = d.workSessions[0]; if (s) s.endedAt = null }],
      ['sessionIntervals[0].endAt', (d) => { const x = d.sessionIntervals[0]; if (x) x.endAt = x.startAt - 1 }],
      ['entries[0].sessionId', (d) => { const e = d.entries[0]; if (e) e.sessionId = ID.wss(99) }],
      ['conversationReturnedIds[0].conversationId', (d) => { const x = d.conversationReturnedIds[0]; if (x) x.conversationId = ID.cnv(99) }],
      ['reviewVersions[0].reviewId', (d) => { const x = d.reviewVersions[0]; if (x) x.reviewId = ID.rev(99) }],
      ['planVersions[0].planId', (d) => { const x = d.planVersions[0]; if (x) x.planId = ID.pln(99) }],
      ['proposals[1].dependsOn', (d) => { const p = d.proposals[1]; if (p) p.dependsOn = ID.prp(99) }],
      ['proposals[0].dependsOn', (d) => { const p = d.proposals[0]; if (p) p.dependsOn = p.id }],
    ]
    for (const [detail, mutate] of cases) {
      const d = sample()
      mutate(d)
      expectFail(roundTrip(fileOf(d)), 'daybook/restore/integrity', detail)
    }
  })

  it('requires the current version to belong to its own review or plan', () => {
    const d = sample()
    d.reviews.push({ ...structuredClone(d.reviews[0] as ExportData['reviews'][number]), id: ID.rev(2), scopeKey: 'project:2' })
    expectFail(roundTrip(fileOf(d)), 'daybook/restore/integrity', 'reviews[1].currentVersionId')

    const p = sample()
    const plan = p.plans[0]
    if (plan) plan.currentVersionId = ID.plv(99)
    expectFail(roundTrip(fileOf(p)), 'daybook/restore/integrity', 'plans[0].currentVersionId')
  })

  it('rejects duplicate keys that the database would refuse', () => {
    const dupTask = sample()
    dupTask.tasks.push({ ...structuredClone(dupTask.tasks[0] as ExportData['tasks'][number]) })
    expectFail(roundTrip(fileOf(dupTask)), 'daybook/restore/integrity', 'tasks[1].id duplicate')

    const dupRequest = sample()
    dupRequest.entries.push({ ...structuredClone(dupRequest.entries[0] as ExportData['entries'][number]), id: ID.ent(2) })
    expectFail(roundTrip(fileOf(dupRequest)), 'daybook/restore/integrity', 'entries[1].clientRequestId duplicate')

    const dupVersion = sample()
    dupVersion.reviewVersions.push({ ...structuredClone(dupVersion.reviewVersions[0] as ExportData['reviewVersions'][number]), id: ID.rvv(2) })
    expectFail(roundTrip(fileOf(dupVersion)), 'daybook/restore/integrity', 'reviewVersions[1].versionNo duplicate')

    const dupKey = sample()
    const second = dupKey.proposals[1]
    if (second) second.idempotencyKey = 'session-abc:call_0:0'
    expectFail(roundTrip(fileOf(dupKey)), 'daybook/restore/integrity', 'proposals[1].idempotencyKey duplicate')
  })

  it('keeps the project of a standalone session and checks it: it must exist, and a session with a task has none (schema 10)', () => {
    const withSession = (patch: Partial<ExportData['workSessions'][number]>): ExportData => {
      const d = sample()
      d.workSessions.push({ ...d.workSessions[0]!, id: ID.wss(2), taskId: null, blockId: null, projectId: ID.prj(1), ...patch })
      return d
    }
    const result = checkExportFile(roundTrip(fileOf(withSession({}))))
    expect(result.ok && result.file.data.workSessions[1]?.projectId).toBe(ID.prj(1))
    expectFail(roundTrip(fileOf(withSession({ projectId: ID.prj(9) }))), 'daybook/restore/integrity', 'workSessions[1].projectId')
    expectFail(roundTrip(fileOf(withSession({ taskId: ID.tsk(1) }))), 'daybook/restore/integrity', 'workSessions[1].projectId')
    const file = fileOf(sample())
    const { projectId: _p, ...missing } = file.data.workSessions[0]!
    expectFail(roundTrip({ ...file, data: { ...file.data, workSessions: [missing] } }), 'daybook/restore/invalid-record', 'workSessions[0].projectId')
  })

  it('restores a schema-9 backup without session projects, but still requires its notes table', () => {
    const file = fileOf(sample())
    const workSessions = file.data.workSessions.map(({ projectId: _p, ...row }) => row)
    const legacy = { ...file, schemaVersion: 9, data: { ...file.data, workSessions } }
    const result = checkExportFile(roundTrip(legacy))
    expect(result.ok && result.file.data).toEqual(file.data)
    const { notes: _notes, ...withoutNotes } = legacy.data
    expectFail(roundTrip({ ...legacy, data: withoutNotes }), 'daybook/restore/invalid-format', 'data.notes')
    const { notes: _count, ...counts } = file.counts
    expectFail(roundTrip({ ...legacy, counts }), 'daybook/restore/invalid-format', 'counts.notes')
  })

  it('allows at most one open work session', () => {
    const d = sample()
    const open = (n: number): ExportData['workSessions'][number] => ({
      id: ID.wss(n), taskId: ID.tsk(1), blockId: null, focusTitle: null, status: 'running', reconcilePending: false, startedAt: T0,
      endedAt: null, lastActivityAt: T0, tz: 'Asia/Shanghai', pauseCount: 0, createdAt: T0, updatedAt: T0, proposalId: null,
      projectId: null,
    })
    d.workSessions.push(open(2))
    expect(checkExportFile(roundTrip(fileOf(d))).ok).toBe(true)
    d.workSessions.push(open(3))
    expectFail(roundTrip(fileOf(d)), 'daybook/restore/integrity', 'workSessions[2].status more than one open session')
  })
})
