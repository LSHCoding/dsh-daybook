// 导出、恢复与全量清除（design-spec 11、5.2；需求 S-04、S-05、T-05；验收 AT-25、AT-26、AT-30；testing-plan 第 3、3.2 节）。
// 真实的临时库、真实的工作线程（Node 直接跑 TypeScript 源文件），主程序那一侧用 harness.ts 里照约定实现的 DataIoShell。

import { execFileSync, spawn } from 'node:child_process'
import fs, {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { threadId } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { DELETE_REQUEST_FILE } from '../../../src/companion/runtime.ts'
import { parseStoredScope } from '../../../src/app/main/domain/ai/records.ts'
import { confirmWordFor, DATAIO_WORKER_FILE, dataIoEnv, electronDialogs, type DataIoShell } from '../../../src/app/main/dataio-wiring.ts'
import { BACKUP_PREFIX, exportFields, readExportData, RUNTIME_DELETE_MARKER } from '../../../src/app/main/domain/dataio.ts'
import { backupStamp, clearWorkingDirectory, CLEARING_INFIX, databaseFiles, newBackupPath } from '../../../src/app/main/domain/dataio/files.ts'
import {
  contentFreeDetail, EXPORT_FIELD_NAMES, jsonFailureDetail, MAX_DETAIL_CHARS, parseExportBytes, UNKNOWN_KEY,
} from '../../../src/app/main/domain/dataio/parse.ts'
import { probeSocket, removeStaleSockets, SOCKET_NAMES } from '../../../src/app/main/domain/dataio/sockets.ts'
import { createEndpoint } from '../../../src/app/main/endpoint.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import { SCHEMA_VERSION, tx } from '../../../src/app/main/store/db.ts'
import { newId } from '../../../src/app/main/store/ids.ts'
import { MIGRATIONS } from '../../../src/app/main/store/schema.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import {
  checkExportFile, EXPORT_FORMAT, EXPORT_TABLES, makeExportFile, type ExportData, type ExportFile,
} from '../../../src/shared/export-format.ts'
import { tUi } from '../../../src/shared/i18n/ui.ts'
import { scopeKey } from '../../../src/shared/materials.ts'
import type { Scope } from '../../../src/shared/types.ts'
import { DataIoHarness, WORKER_SOURCE, type HarnessOptions } from './dataio/harness.ts'
import { SECRET, seedAll, SENTINEL } from './dataio/seed.ts'

const harnesses: DataIoHarness[] = []
const shortDirs: string[] = []

/** 短路径的临时目录（socket 路径有长度上限）。 */
function shortDir(): string {
  const dir = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'dbk-') : '/tmp/dbk-')
  shortDirs.push(dir)
  return dir
}

function harness(options?: HarnessOptions): DataIoHarness {
  const h = new DataIoHarness(options)
  harnesses.push(h)
  return h
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.close()
  for (const dir of shortDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function snapshot(h: DataIoHarness): ExportData {
  const db = h.db
  if (db === null) throw new Error('database is not open')
  return readExportData(db)
}

async function exportTo(h: DataIoHarness, file: string): Promise<ExportFile> {
  h.dialogs.savePath = file
  const result = await h.handlers['data.export']({})
  expect(result.path).toBe(file)
  return JSON.parse(readFileSync(file, 'utf8')) as ExportFile
}

async function restoreFrom(h: DataIoHarness, file: string): Promise<{ restored: boolean; backupPath: string | null }> {
  h.dialogs.openPath = file
  return await h.handlers['data.restore']({})
}

async function expectRejected(run: unknown, code: string, detail?: string | RegExp): Promise<DaybookError> {
  let caught: unknown
  try {
    await run
  } catch (error) {
    caught = error
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(DaybookError)
  const error = caught as DaybookError
  expect(error.code).toBe(code)
  if (typeof detail === 'string') expect(error.detail).toBe(detail)
  else if (detail !== undefined) expect(error.detail).toMatch(detail)
  return error
}

/** 数据目录下全部文件（含子目录）。 */
function allFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...allFiles(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

/** 原始字节里出现了哨兵的文件（UTF-8 和 UTF-16 两种写法都查）。 */
function filesContaining(dir: string, needle: string): string[] {
  const utf8 = Buffer.from(needle, 'utf8')
  const utf16 = Buffer.from(needle, 'utf16le')
  return allFiles(dir).filter((file) => {
    const bytes = readFileSync(file)
    return bytes.includes(utf8) || bytes.includes(utf16)
  })
}

function rowCount(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.['n'] ?? 0)
}

/**
 * 固定交错：fs 的这个同步函数每次调用之后（when 为 'before' 时是调用之前）执行 hook（参数是它操作的路径），hook 第一次返回 true 之后不再执行。
 * 用来模拟别的进程正好抢在这一步前后动手，不靠抢时机。经 syncBuiltinESMExports 让被测代码的具名 import 也换成这一版，结束后还原。
 */
function interleave<T>(
  name: 'openSync' | 'renameSync' | 'rmSync',
  hook: (path: string) => boolean,
  run: () => T,
  when: 'before' | 'after' = 'after',
): T {
  const original = fs[name] as (...args: unknown[]) => unknown
  let fired = false
  const fire = (path: unknown): void => {
    if (fired) return
    // 先置上：hook 里动手时可能再调到这个函数（rmSync 内部会 lstat），不能重入
    fired = true
    fired = hook(String(path))
  }
  const hooked = (...args: unknown[]): unknown => {
    if (when === 'before') fire(args[0])
    const value = original.apply(fs, args)
    if (when === 'after') fire(args[0])
    return value
  }
  ;(fs as unknown as Record<string, unknown>)[name] = hooked
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    ;(fs as unknown as Record<string, unknown>)[name] = original
    syncBuiltinESMExports()
  }
}

const BUSINESS_TABLES = [
  'project_folders', 'projects', 'tasks', 'time_blocks', 'time_block_changes', 'work_sessions', 'session_intervals', 'session_corrections',
  'session_originals',
  'entries', 'search_index', 'search_map', 'conversations', 'conversation_returned_ids', 'reviews', 'review_versions', 'plans', 'plan_versions',
  'proposals', 'scope_memory', 'focus_items',
]

/** 恢复之后应当和原数据完全一样，除了恢复规则改写的两处：对话停止共享、未结束的会话待核对。 */
function expectedAfterRestore(data: ExportData): ExportData {
  return {
    ...data,
    conversations: data.conversations.map(row => ({ ...row, sharing: false })),
    workSessions: data.workSessions.map(row => (row.status === 'ended' ? row : { ...row, reconcilePending: true })),
    // 那边的 dsh 会话在这台机器上不存在，接着商量时另开一个（V0.1.9）
    talks: data.talks.map(row => ({ ...row, sessionId: null })),
  }
}

describe('导出（S-04、AT-25）', () => {
  it('写出 0600 的导出文件：同目录临时文件改名而来，内容是全部业务表，对话框上写明可能含敏感内容', async () => {
    const h = harness()
    seedAll(h)
    h.s.projects.createFolder({ name: '研究' })
    h.s.focus.createItem({ title: '阅读' })
    const before = snapshot(h)
    const target = join(h.root, 'out', 'export.json')
    mkdirSync(join(h.root, 'out'))
    // 选了覆盖一个已有的文件：整个替换
    writeFileSync(target, 'old content')
    const file = await exportTo(h, target)
    expect(file.format).toBe(EXPORT_FORMAT)
    expect(file.appVersion).toBe('0.1.0')
    expect(file.timeZone).toBe('Asia/Shanghai')
    expect(file.data).toEqual(before)
    expect(checkExportFile(file).ok).toBe(true)
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600)
    // 临时文件改名到位，没有留下
    expect(readdirSync(join(h.root, 'out'))).toEqual(['export.json'])
    // 系统保存对话框：标题、敏感内容提示、建议的文件名（本机日期）
    expect(h.dialogs.saveRequests).toEqual([{
      title: tUi('zh', 'settings.data.export'),
      message: tUi('zh', 'settings.data.exportNotice'),
      defaultName: 'daybook-export-2026-11-11.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    }])
    expect(h.busy).toEqual([true, false])
    // 每张表都有行，每一列都在对应表里（对应表漏列时往返比较看不出来的，这里补上）
    for (const table of EXPORT_TABLES) {
      expect(file.data[table].length, table).toBeGreaterThan(0)
      for (const row of file.data[table]) expect(Object.keys(row).sort(), table).toEqual(exportFields(table).sort())
    }
  })

  it('文件里没有密钥和业务表以外的东西（口令、偏好、日志、草稿、meta、环境变量里的哨兵都不进文件）', async () => {
    const h = harness()
    seedAll(h)
    mkdirSync(h.paths.runDir, { recursive: true })
    writeFileSync(h.paths.tokenFile, SECRET)
    writeFileSync(h.paths.prefsFile, JSON.stringify({ version: 1, preferredProfile: SECRET }))
    mkdirSync(h.paths.draftsDir, { recursive: true })
    writeFileSync(h.paths.captureDraftFile, JSON.stringify({ version: 1, text: SECRET, target: null, clientRequestId: 'cap_x', updatedAt: 0 }))
    h.logger.info('test.secret', { token: SECRET })
    h.db?.prepare("INSERT INTO meta (key, value) VALUES ('api_key', ?)").run(SECRET)
    const saved = process.env['DEEPSEEK_API_KEY']
    process.env['DEEPSEEK_API_KEY'] = SECRET
    try {
      const target = join(h.root, 'export.json')
      await exportTo(h, target)
      const text = readFileSync(target, 'utf8')
      expect(text).not.toContain(SECRET)
      // 业务内容在（说明上面的检查不是因为文件是空的）
      expect(text).toContain(SENTINEL)
      expect(text).not.toContain('search_index')
      expect(text).not.toContain('max_app_version')
    } finally {
      if (saved === undefined) delete process.env['DEEPSEEK_API_KEY']
      else process.env['DEEPSEEK_API_KEY'] = saved
    }
  })

  it('取消保存对话框：不读库、不写文件、不置忙碌', async () => {
    const h = harness()
    h.dialogs.savePath = null
    expect(await h.handlers['data.export']({})).toEqual({ path: null })
    expect(h.busy).toEqual([])
  })

  it('写不出来：报 daybook/export/write-failed（说明只有错误码），不留临时文件', async () => {
    const h = harness()
    seedAll(h)
    h.dialogs.savePath = join(h.root, 'missing-dir', 'export.json')
    await expectRejected(h.handlers['data.export']({}), 'daybook/export/write-failed', 'ENOENT')
    expect(existsSync(join(h.root, 'missing-dir'))).toBe(false)
    expect(h.busy).toEqual([true, false])
    expect(h.memory.dump()).not.toContain('missing-dir')
  })

  it('库打不开时导出报 daybook/db/unavailable', async () => {
    const h = harness({ openDb: false })
    h.dialogs.savePath = join(h.root, 'export.json')
    await expectRejected(h.handlers['data.export']({}), 'daybook/db/unavailable')
    expect(existsSync(join(h.root, 'export.json'))).toBe(false)
    // 不先弹保存对话框
    expect(h.dialogs.saveRequests).toEqual([])
  })

  it('参数只接受空对象', async () => {
    const h = harness()
    await expectRejected(Promise.resolve().then(() => h.handlers['data.export']({ x: 1 } as never)), 'daybook/invalid-params')
    await expectRejected(Promise.resolve().then(() => h.handlers['data.restore']({ x: 1 } as never)), 'daybook/invalid-params')
  })
})

describe('恢复（S-04、AT-25、AT-26）', () => {
  it.each([270, 1000])('日期范围包含 %i 个项目时，对话、复盘和排除记忆都能恢复', async (count) => {
    const source = harness()
    const db = source.db
    if (db === null) throw new Error('database is not open')
    const projectIds = tx(db, () => Array.from({ length: count }, (_, i) => source.s.projects.create({ name: `项目 ${i + 1}` }).project.id))
    const scope: Scope = { kind: 'range', from: '2026-11-10', to: '2026-11-12', projectIds, includeInbox: false, includeNoProject: true }
    const key = scopeKey(scope)
    const scopeJson = JSON.stringify(scope)
    const now = source.now()
    const excluded = source.s.entries.create({ body: '不发送的记录', target: { kind: 'project', id: projectIds[0]! } }).id
    db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, started_at, created_at, updated_at)
      VALUES (?, 'active', 'scope-only', ?, ?, ?, ?, ?)`).run(newId('conversation'), scopeJson, key, now, now, now)
    db.prepare(`INSERT INTO reviews (id, scope_json, scope_key, project_ids_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?)`).run(newId('review'), scopeJson, key, JSON.stringify(projectIds), now, now)
    db.prepare('INSERT INTO scope_memory (scope_key, excluded_json, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify([excluded]), now)

    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
  })

  it('任务的截止时间：导出带 dueTime，恢复后原样还在；版本 5 的旧文件（没有 dueTime）照常恢复，截止日期不丢', async () => {
    const source = harness()
    const timed = source.s.tasks.create({ title: '带时间', dueDate: '2026-11-20', dueTime: '14:30' })
    const dated = source.s.tasks.create({ title: '只有日期', dueDate: '2026-11-21' })
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    expect(exported.data.tasks.map(row => [row.id, row.dueDate, row.dueTime])).toEqual([
      [timed.id, '2026-11-20', '14:30'], [dated.id, '2026-11-21', null],
    ])

    const target = harness()
    await restoreFrom(target, file)
    expect(target.s.tasks.find(timed.id)).toMatchObject({ dueDate: '2026-11-20', dueTime: '14:30' })
    expect(target.s.tasks.find(dated.id)).toMatchObject({ dueDate: '2026-11-21', dueTime: null })

    // 版本 5 的文件：任务行里没有 dueTime
    const old = join(source.root, 'export-v5.json')
    writeFileSync(old, JSON.stringify({
      ...exported,
      schemaVersion: 5,
      data: { ...exported.data, tasks: exported.data.tasks.map(({ dueTime: _time, ...row }) => row) },
    }))
    const fromV5 = harness()
    expect((await restoreFrom(fromV5, old)).restored).toBe(true)
    expect(fromV5.s.tasks.find(timed.id)).toMatchObject({ dueDate: '2026-11-20', dueTime: null })
    expect(fromV5.s.tasks.find(dated.id)).toMatchObject({ dueDate: '2026-11-21', dueTime: null })
  })

  it('导出 → 恢复到空库：对象、关联、会话、记录、复盘、规划、建议都一样；全文索引重建；恢复前的备份能打开', async () => {
    const source = harness()
    const ids = seedAll(source)
    const original = snapshot(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)

    const target = harness()
    const result = await restoreFrom(target, file)
    expect(result.restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(original))

    // 领域服务照常工作：搜索靠重建的索引，详情页的关联都在
    const query = { text: SENTINEL.slice(0, 12), includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
    const found = target.s.search.query(query)
    expect(found.hits.map(hit => hit.kind).sort()).toEqual(['entry', 'entry', 'project', 'task'])
    expect(found).toEqual(source.s.search.query(query))
    expect(target.s.search.query({ ...query, text: '组会' })).toEqual(source.s.search.query({ ...query, text: '组会' }))
    const task = target.s.tasks.detail({ id: ids.taskDoing })
    expect(task.item.task.dueDate).toBe('2026-11-20')
    expect(task.conversations.map(c => c.id)).toEqual([ids.conversation])
    expect(target.s.entries.get({ id: ids.entryInSession }).entry.sessionId).toBe(ids.endedSession)
    const ended = target.s.sessions.detail({ id: ids.endedSession })
    expect(ended.session.corrections.map(c => c.kind)).toEqual(['start'])
    expect(ended.session.intervals).toHaveLength(2)

    // 备份：空库的样子（恢复前目标库是空的），文件 0600，名字按约定
    expect(result.backupPath).not.toBeNull()
    const backupPath = result.backupPath ?? ''
    expect(basename(backupPath)).toMatch(/^daybook-before-restore-20261111T010000Z-[0-9a-f]{8}\.db$/)
    expect(backupPath.startsWith(target.paths.backupsDir)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    const backup = new DatabaseSync(backupPath, { readOnly: true })
    try {
      expect(rowCount(backup, 'projects')).toBe(0)
    } finally {
      backup.close()
    }
    expect(target.changed).toEqual([['all']])
    expect(target.busy).toEqual([true, false])
    expect(target.dialogs.openRequests).toEqual([{ title: tUi('zh', 'settings.data.restore.title'), filters: [{ name: 'JSON', extensions: ['json'] }] }])
  })

  it('独立专注导出再恢复，保留工作区间，未结束的会话进入待核对', async () => {
    const source = harness()
    const startedAt = source.clock.now
    const ended = source.s.sessions.start({})
    source.clock.now += 60_000
    source.s.sessions.end({ id: ended.id })
    const active = source.s.sessions.start({})
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    expect(exported.data.workSessions).toMatchObject([
      { id: ended.id, taskId: null, blockId: null, status: 'ended' },
      { id: active.id, taskId: null, blockId: null, status: 'running' },
    ])

    const target = harness()
    target.clock.now = source.clock.now
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(exported.data))
    const { session } = target.s.sessions.detail({ id: ended.id })
    expect(session.intervals).toEqual([{ startAt: startedAt, endAt: source.clock.now }])
    expect(target.s.sessions.pendingReconcile()?.session).toMatchObject({
      id: active.id, taskId: null, blockId: null, reconcilePending: true,
    })
  })

  it('V0.1.4：AI 补记的专注（proposalId）和外部 Agent 的四种建议导出再恢复不变；版本 6 的文件（会话没有 proposalId）照常恢复', async () => {
    const source = harness()
    const task = source.s.tasks.create({ title: '写周报' })
    const proposalId = newId('proposal')
    const now = source.clock.now
    const session = source.s.sessions.add({ taskId: task.id, startAt: now - 30 * 60_000, endAt: now - 60_000 }, { proposalId })
    const mine = source.s.sessions.add({ startAt: source.clock.now - 90 * 60_000, endAt: source.clock.now - 60 * 60_000 })
    const db = source.db
    if (db === null) throw new Error('database is not open')
    const conversation = newId('conversation')
    db.prepare(`INSERT INTO conversations (id, status, mode, sharing, include_new, opening_question, dsh_session_id, host_profile,
      started_at, created_at, updated_at) VALUES (?, 'active', 'unscoped', 1, 0, '', 'mcp:codex:2026-11-11', 'Codex', ?, ?, ?)`)
      .run(conversation, now, now, now)
    const insert = db.prepare(`INSERT INTO proposals (id, kind, origin_kind, origin_id, fields_json, source_ids_json, reason, source_check_json,
      depends_on, status, result_json, idempotency_key, args_hash, created_at, decided_at) VALUES (?, ?, 'conversation', ?, ?, '[]', '', ?, NULL, ?, ?, ?, 'h', ?, ?)`)
    const check = JSON.stringify({ kind: 'checked', valid: [], invalid: [] })
    insert.run(proposalId, 'add_focus_session', conversation, JSON.stringify({ taskId: task.id, title: '', startAt: 1, endAt: 2, tz: 'Asia/Shanghai' }),
      check, 'created', JSON.stringify([{ type: 'session', id: session.id }]), 'mcp:codex:2026-11-11:aa:0', now, now)
    insert.run(newId('proposal'), 'update_task', conversation, JSON.stringify({ taskId: task.id, changes: { dueDate: null } }), check, 'pending', null,
      'mcp:codex:2026-11-11:aa:1', now, null)
    insert.run(newId('proposal'), 'set_task_status', conversation, JSON.stringify({ taskId: task.id, status: 'done' }), check, 'rejected', null,
      'mcp:codex:2026-11-11:aa:2', now, now)
    // routine 是 V0.1.9 起改日常块标题、项目时带的
    const change = { blockId: newId('block'), note: 'x', routine: { title: '站会', projectId: null } }
    insert.run(newId('proposal'), 'update_time_block', conversation, JSON.stringify(change), check, 'pending', null,
      'mcp:codex:2026-11-11:aa:3', now, null)

    // V0.1.7：日常块和带项目的独立专注在 fields 里多出的键，按 JSON 原样往返
    const projectId = newId('project')
    const routine = { taskId: null, startAt: 1, endAt: 2, tz: 'Asia/Shanghai', note: '', routine: { title: '午饭', projectId } }
    const focus = { taskId: null, title: '读论文', startAt: 1, endAt: 2, tz: 'Asia/Shanghai', projectId }
    insert.run(newId('proposal'), 'create_time_block', conversation, JSON.stringify(routine), check, 'pending', null, 'mcp:codex:2026-11-11:aa:4', now, null)
    insert.run(newId('proposal'), 'add_focus_session', conversation, JSON.stringify(focus), check, 'pending', null, 'mcp:codex:2026-11-11:aa:5', now, null)

    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    const exportedSessions = new Map(exported.data.workSessions.map(row => [row.id, row.proposalId]))
    expect(exportedSessions.get(session.id)).toBe(proposalId)
    expect(exportedSessions.get(mine.id)).toBeNull()
    expect(exported.data.proposals.map(row => row.kind)).toEqual([
      'add_focus_session', 'update_task', 'set_task_status', 'update_time_block', 'create_time_block', 'add_focus_session',
    ])
    expect(exported.data.proposals.slice(-3).map(row => row.fields)).toEqual([change, routine, focus])

    const target = harness()
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(exported.data))
    expect(target.s.sessions.detail({ id: session.id }).session.proposalId).toBe(proposalId)
    expect(target.s.sessions.detail({ id: mine.id }).session).not.toHaveProperty('proposalId')

    // 版本 6 的文件：会话行里没有 proposalId，恢复后都按用户自己记的处理
    const old = join(source.root, 'export-v6.json')
    writeFileSync(old, JSON.stringify({
      ...exported,
      schemaVersion: 6,
      data: { ...exported.data, proposals: [], workSessions: exported.data.workSessions.map(({ proposalId: _id, ...row }) => row) },
      counts: { ...exported.counts, proposals: 0 },
    }))
    const fromV6 = harness()
    expect((await restoreFrom(fromV6, old)).restored).toBe(true)
    expect(fromV6.s.sessions.detail({ id: session.id }).session).not.toHaveProperty('proposalId')
    expect(fromV6.s.sessions.detail({ id: session.id }).session.taskId).toBe(task.id)
  })

  it('项目笔记：导出带 notes，整库恢复后原样写回（标题、正文、时间）；版本 8 的旧文件没有 notes，恢复后目标库里原有的笔记也被替换掉', async () => {
    const source = harness()
    const { project } = source.s.projects.create({ name: '写作' })
    const first = source.s.notes.create({ projectId: project.id, title: '参考文献', body: '## 待读\n\n- 论文 A' })
    source.clock.now += 1000
    const second = source.s.notes.create({ projectId: project.id, title: '想法', body: '' })
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
    expect(exported.counts.notes).toBe(2)
    expect(exported.data.notes).toEqual([first, second])

    const target = harness()
    const other = target.s.projects.create({ name: '旧项目' }).project
    target.s.notes.create({ projectId: other.id, title: '旧笔记' })
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(exported.data))
    expect(target.s.notes.list({ projectId: project.id })).toEqual([second, first])
    expect(target.s.notes.list({ projectId: other.id })).toEqual([])

    // 版本 8 的文件：没有 notes 表，也没有 counts.notes
    const { notes: _notes, ...data } = exported.data
    const { notes: _count, ...counts } = exported.counts
    const old = join(source.root, 'export-v8.json')
    writeFileSync(old, JSON.stringify({ ...exported, schemaVersion: 8, data, counts }))
    const fromV8 = harness()
    const mine = fromV8.s.projects.create({ name: '本机项目' }).project
    fromV8.s.notes.create({ projectId: mine.id, title: '会被替换' })
    expect((await restoreFrom(fromV8, old)).restored).toBe(true)
    expect(fromV8.s.notes.list({ projectId: project.id })).toEqual([])
    expect(fromV8.db?.prepare('SELECT COUNT(*) AS n FROM notes').get()?.['n']).toBe(0)
  })

  it('和内置 Agent 的对话：导出带 talks、talkObjects，恢复后原样写回；版本 10 的旧文件没有它们，恢复后目标库里原有的也被替换掉', async () => {
    const source = harness()
    seedAll(source)
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.counts).toMatchObject({ talks: 2, talkObjects: 2 })
    expect(exported.data.talks[0]).toMatchObject({ live: true, sessionId: 'ses_talk_1', data: { v: 1, messages: [{ text: `明天改图 ${SENTINEL}` }] } })
    const { talks: _talks, talkObjects: _objects, ...data } = exported.data
    const { talks: _talkCount, talkObjects: _objectCount, ...counts } = exported.counts
    const old = join(source.root, 'export-v10.json')
    writeFileSync(old, JSON.stringify({ ...exported, schemaVersion: 10, data, counts }))
    const target = harness()
    seedAll(target)
    target.db?.prepare("INSERT INTO meta (key, value) VALUES ('talk_wraps', '[]')").run()
    expect((await restoreFrom(target, old)).restored).toBe(true)
    expect(snapshot(target)).toMatchObject({ talks: [], talkObjects: [] })
    expect(target.db?.prepare("SELECT value FROM meta WHERE key = 'talk_wraps'").get()).toBeUndefined()
    // 声明是版本 11 却没有这两张表：文件被截断或改过
    writeFileSync(old, JSON.stringify({ ...exported, data, counts }))
    await expect(restoreFrom(target, old)).rejects.toMatchObject({ code: 'daybook/restore/invalid-format' })
  })

  it('独立专注的项目导出再恢复不变；版本 9 的文件（会话没有 projectId）照常恢复，按没有项目处理', async () => {
    const source = harness()
    const { project } = source.s.projects.create({ name: '写作' })
    const { id } = source.s.sessions.add({ startAt: source.clock.now - 60 * 60_000, endAt: source.clock.now - 30 * 60_000 })
    source.s.sessions.setProject({ id, projectId: project.id })
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.data.workSessions).toMatchObject([{ id, taskId: null, projectId: project.id }])

    const target = harness()
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(exported.data))
    expect(target.s.sessions.detail({ id })).toMatchObject({ session: { projectId: project.id }, projectName: '写作' })

    const old = join(source.root, 'export-v9.json')
    const workSessions = exported.data.workSessions.map(({ projectId: _p, ...row }) => row)
    writeFileSync(old, JSON.stringify({ ...exported, schemaVersion: 9, data: { ...exported.data, workSessions } }))
    const fromV9 = harness()
    expect((await restoreFrom(fromV9, old)).restored).toBe(true)
    expect(fromV9.s.sessions.detail({ id }).session).not.toHaveProperty('projectId')
  })

  it('导出恢复常用专注事项和已删除事项的会话名称', async () => {
    const source = harness()
    const item = source.s.focus.createItem({ title: '写作' })
    const removed = source.s.focus.createItem({ title: '阅读' })
    const session = source.s.sessions.start({ focusItemId: removed.id })
    source.clock.now += 60_000
    source.s.sessions.end({ id: session.id })
    source.s.focus.removeItem({ id: removed.id })
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.data.focusItems).toEqual([item])
    expect(exported.data.workSessions).toMatchObject([{ id: session.id, focusTitle: removed.title, taskId: null, blockId: null }])

    const target = harness()
    target.s.focus.createItem({ title: '旧事项' })
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(exported.data))
  })

  it('导出和恢复保留项目文件夹、项目归属和自选颜色', async () => {
    const source = harness()
    const folder = source.s.projects.createFolder({ name: '研究' })
    const { project } = source.s.projects.create({ name: '写作', folderId: folder.id, color: 11 })
    const { project: unfiled } = source.s.projects.create({ name: '阅读', color: 3 })
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.data.projectFolders).toEqual([folder])
    expect(exported.data.projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: project.id, folderId: folder.id, color: 11 }),
      expect.objectContaining({ id: unfiled.id, folderId: null, color: 3 }),
    ]))

    const target = harness()
    target.s.projects.createFolder({ name: '恢复前的文件夹' })
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(target.s.projects.listFolders({})).toEqual([folder])
    expect(target.s.projects.get({ id: project.id }).project).toMatchObject({ folderId: folder.id, color: 11 })
    expect(snapshot(target)).toEqual(exported.data)
  })

  it('删除任务之后照常导出、恢复：对话保留指向已删除任务的 task_id，移走的记录跟着项目（V0.1.1）', async () => {
    const source = harness()
    const ids = seedAll(source, { openSession: false })
    // 种子把 projectB 归档了，归档项目里的任务只读：先取消归档才能删
    source.s.projects.unarchive({ id: ids.projectB })
    source.s.tasks.remove({ id: ids.taskDoing })
    source.s.tasks.remove({ id: ids.taskDone })
    const original = snapshot(source)
    expect(original.tasks.map(task => task.id)).not.toContain(ids.taskDoing)
    expect(original.conversations.find(conversation => conversation.id === ids.conversation)?.taskId).toBe(ids.taskDoing)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)

    const target = harness()
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(original))
    expect(target.s.entries.get({ id: ids.entryInSession }).entry).toMatchObject({ taskId: null, sessionId: null, projectId: ids.projectB })
  })

  it('恢复进行中导出：忙碌标记按计数开关，先结束的导出不会把它关掉', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    seedAll(target, { openSession: false })
    const before = snapshot(target)
    const exporting: Array<Promise<unknown>> = []
    target.dialogs.savePath = join(target.root, 'during.json')
    target.onBusy = (busy) => {
      if (busy && exporting.length === 0) exporting.push(Promise.resolve(target.handlers['data.export']({})))
    }
    await restoreFrom(target, file)
    await Promise.all(exporting)
    expect(exporting).toHaveLength(1)
    expect(target.busy).toEqual([true, false])
    // 导出读到的是恢复之前的数据（读在恢复写库之前，同一个线程里不会交错）
    const during = JSON.parse(readFileSync(join(target.root, 'during.json'), 'utf8')) as ExportFile
    expect(during.data).toEqual(before)
  })

  it('恢复到已有数据的库：全量替换，备份里是替换前的数据', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const original = snapshot(source)

    const target = harness()
    const mine = target.s.projects.create({ name: '目标库自己的项目' }).project.id
    target.s.entries.create({ body: '目标库自己的记录', target: { kind: 'inbox' } })
    const result = await restoreFrom(target, file)
    expect(snapshot(target)).toEqual(expectedAfterRestore(original))
    expect(target.s.projects.find(mine)).toBeNull()
    const backup = new DatabaseSync(result.backupPath ?? '', { readOnly: true })
    try {
      expect(backup.prepare('SELECT id FROM projects').all().map(row => row['id'])).toEqual([mine])
      expect(rowCount(backup, 'entries')).toBe(1)
    } finally {
      backup.close()
    }
  })

  describe('修正会话的原始起止（审查 S3-data-2）', () => {
    /** 种子之外再来一个运行 0–9、暂停 9–18、运行 18–27、结束改短到 5 的会话。 */
    function seedCorrected(h: DataIoHarness, taskId: string): { sessionId: string; t0: number; minute: (m: number) => number } {
      const t0 = h.clock.now
      const minute = (m: number): number => t0 + m * 60_000
      const sessionId = h.s.sessions.start({ taskId }).id
      h.clock.now = minute(9)
      h.s.sessions.pause({ id: sessionId })
      h.clock.now = minute(18)
      h.s.sessions.resume({ id: sessionId })
      h.clock.now = minute(27)
      h.s.sessions.end({ id: sessionId })
      h.clock.now = minute(60)
      h.s.sessions.correct({ id: sessionId, endAt: minute(5) })
      return { sessionId, t0, minute }
    }

    it('导出再恢复之后，把结束改回去还能还原暂停', async () => {
      const source = harness()
      const ids = seedAll(source, { openSession: false })
      const { sessionId, minute } = seedCorrected(source, ids.taskDoing)
      const file = join(source.root, 'export.json')
      const exported = await exportTo(source, file)
      expect(exported.schemaVersion).toBe(SCHEMA_VERSION)
      expect(exported.data.sessionOriginals.find(row => row.sessionId === sessionId)).toEqual({
        sessionId,
        startedAt: minute(0),
        endedAt: minute(27),
        intervals: [{ startAt: minute(0), endAt: minute(9) }, { startAt: minute(18), endAt: minute(27) }],
      })

      const target = harness()
      target.clock.now = source.clock.now
      await restoreFrom(target, file)
      const back = target.s.sessions.correct({ id: sessionId, endAt: minute(27) })
      expect(back.intervals).toEqual([{ startAt: minute(0), endAt: minute(9) }, { startAt: minute(18), endAt: minute(27) }])
    })

    it('结构版本 1 的导出文件（没有这张表）照常恢复，恢复后修正可用', async () => {
      const source = harness()
      const ids = seedAll(source, { openSession: false })
      const { sessionId, minute } = seedCorrected(source, ids.taskDoing)
      const exported = await exportTo(source, join(source.root, 'export.json'))
      const original = snapshot(source)
      // 版本 1 的文件：去掉后续版本新增的键，版本号写 1
      const {
        sessionOriginals: _dropped, focusItems: _items, projectFolders: _folders, workSessions, projects, tasks, ...oldData
      } = exported.data
      const { sessionOriginals: _droppedCount, focusItems: _itemCount, projectFolders: _folderCount, ...oldCounts } = exported.counts
      const file = join(source.root, 'export-v1.json')
      const data = {
        ...oldData,
        workSessions: workSessions.map(({ focusTitle: _title, ...row }) => row),
        projects: projects.map(({ folderId: _folder, ...row }) => row),
        tasks: tasks.map(({ dueTime: _time, ...row }) => row),
      }
      writeFileSync(file, JSON.stringify({ ...exported, schemaVersion: 1, data, counts: oldCounts }))

      const target = harness()
      target.clock.now = source.clock.now
      expect((await restoreFrom(target, file)).restored).toBe(true)
      // 除了这张新表是空的，其余和文件一样
      expect(snapshot(target)).toEqual(expectedAfterRestore({ ...original, sessionOriginals: [] }))

      // 恢复之后修正：以恢复来的当前区间（0–5）作基线
      const later = target.s.sessions.correct({ id: sessionId, endAt: minute(20) })
      expect(later.intervals).toEqual([{ startAt: minute(0), endAt: minute(20) }])
      const row = target.db?.prepare('SELECT started_at, ended_at, intervals_json FROM session_originals WHERE session_id = ?').get(sessionId)
      expect(row).toEqual({
        started_at: minute(0),
        ended_at: minute(5),
        intervals_json: JSON.stringify([{ startAt: minute(0), endAt: minute(5) }]),
      })
      // 再导出的文件带着这张表，版本是当前版本，校验通过
      const again = await exportTo(target, join(target.root, 'again.json'))
      expect(again.schemaVersion).toBe(SCHEMA_VERSION)
      expect(again.data.sessionOriginals).toHaveLength(1)
      expect(checkExportFile(again).ok).toBe(true)
    })
  })

  it('带「含无项目任务」的日期范围经导出、恢复后不变，范围键也对得上（记住的排除项、重新生成都靠它）', async () => {
    const source = harness()
    const ids = seedAll(source)
    const scope: Scope = {
      kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [ids.projectA], includeInbox: false, includeNoProject: true,
    }
    source.db?.prepare('UPDATE reviews SET scope_json = ?, scope_key = ? WHERE id = ?').run(JSON.stringify(scope), scopeKey(scope), ids.review)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    await restoreFrom(target, file)
    const row = target.db?.prepare('SELECT scope_json, scope_key FROM reviews WHERE id = ?').get(ids.review)
    expect(row?.['scope_key']).toBe(scopeKey(scope))
    expect(parseStoredScope(JSON.parse(String(row?.['scope_json'])))).toEqual(scope)
    // 旧的范围没有这个字段：解析出来也不会多出来，范围键不变
    const old: Scope = { kind: 'range', from: '2026-11-11', to: '2026-11-11', projectIds: [ids.projectA], includeInbox: false }
    expect(parseStoredScope(JSON.parse(JSON.stringify(old)))).toEqual(old)
    expect(parseStoredScope(old)).not.toHaveProperty('includeNoProject')
  })

  it('恢复出来的对话一律停止共享（审查加固 9）', async () => {
    const source = harness()
    const ids = seedAll(source)
    const file = join(source.root, 'export.json')
    const exported = await exportTo(source, file)
    expect(exported.data.conversations.every(row => row.sharing)).toBe(true)
    const target = harness()
    await restoreFrom(target, file)
    const rows = target.db?.prepare('SELECT id, sharing, include_new FROM conversations ORDER BY rowid').all() ?? []
    expect(rows.map(row => [row['id'], row['sharing']])).toEqual([[ids.conversation, 0], [ids.unscopedConversation, 0]])
    // 别的开关原样（允许读新增材料的开关只在 sharing 打开时起作用）
    expect(rows[0]?.['include_new']).toBe(1)
  })

  it('文件里未结束的会话恢复后待核对，并通知界面打开核对对话框', async () => {
    const source = harness()
    const ids = seedAll(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    target.clock.now += 3 * 60 * 60_000
    await restoreFrom(target, file)
    expect(target.reconciles).toHaveLength(1)
    expect(target.reconciles[0]?.session.id).toBe(ids.openSession)
    expect(target.reconciles[0]?.reason).toBe('startup')
    expect(target.s.sessions.pendingReconcile()?.session.id).toBe(ids.openSession)
    // 待核对期间不能直接结束，要先核对（9.7）
    expect(() => target.s.sessions.end({ id: ids.openSession })).toThrow(DaybookError)
  })

  it('解析在工作线程里进行（审查 SEC-18）', async () => {
    const source = harness()
    seedAll(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    await restoreFrom(target, file)
    const restored = target.memory.find('dataio.restored')
    expect(restored?.fields?.['thread']).toEqual(expect.any(Number))
    expect(restored?.fields?.['thread']).not.toBe(threadId)
  })

  it('备份路径里有单引号也能 VACUUM INTO（绑定参数，审查 API G-15）', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness({ name: "o'brien's daybook" })
    target.s.projects.create({ name: '恢复前' })
    const result = await restoreFrom(target, file)
    expect(result.backupPath).toContain("o'brien's daybook")
    const backup = new DatabaseSync(result.backupPath ?? '', { readOnly: true })
    try {
      expect(rowCount(backup, 'projects')).toBe(1)
    } finally {
      backup.close()
    }
  })

  describe('不合格的文件被拒绝，当前数据不变（AT-26）', () => {
    async function rejectWith(
      content: string | Uint8Array, code: string, detail?: string | RegExp, options?: HarnessOptions,
    ): Promise<{ h: DataIoHarness; error: DaybookError }> {
      const h = harness(options)
      seedAll(h, { openSession: false })
      const before = snapshot(h)
      const file = join(h.root, 'bad.json')
      writeFileSync(file, content)
      const error = await expectRejected(restoreFrom(h, file), code, detail)
      expect(snapshot(h)).toEqual(before)
      // 没有走到备份那一步
      expect(existsSync(h.paths.backupsDir) ? readdirSync(h.paths.backupsDir) : []).toEqual([])
      expect(h.busy).toEqual([true, false])
      expect(h.changed).toEqual([])
      // 界面拿到的说明（错误码和 detail，dispatcher 经 toInfo 送出）和日志里都没有文件内容
      expect(JSON.stringify(error.toInfo())).not.toContain(SENTINEL)
      expect(error.message).not.toContain(SENTINEL)
      expect(h.memory.dump()).not.toContain(SENTINEL)
      return { h, error }
    }

    async function validExport(): Promise<ExportFile> {
      const source = harness()
      seedAll(source, { openSession: false })
      return await exportTo(source, join(source.root, 'export.json'))
    }

    it('JSON 写坏了：只说「json」和偏移量', async () => {
      const text = JSON.stringify(await validExport())
      await rejectWith(text.slice(0, Math.floor(text.length / 2)), 'daybook/restore/invalid-format', /^json( at \d+)?$/)
      await rejectWith(`{"format":"dsh-daybook-export","x": ${SENTINEL}}`, 'daybook/restore/invalid-format', /^json( at \d+)?$/)
    })

    it('不是 daybook 的导出文件', async () => {
      await rejectWith(JSON.stringify({ hello: SENTINEL }), 'daybook/restore/invalid-format', 'format')
    })

    it('格式版本或结构版本不符', async () => {
      const file = await validExport()
      await rejectWith(JSON.stringify({ ...file, formatVersion: 2 }), 'daybook/restore/version-mismatch', 'formatVersion')
      await rejectWith(JSON.stringify({ ...file, schemaVersion: 99 }), 'daybook/restore/version-mismatch', 'schemaVersion')
    })

    it('当前结构版本的文件缺 sessionOriginals：拒绝（只有版本 1 的文件才按空表处理）', async () => {
      const file = await validExport()
      const { sessionOriginals: _dropped, ...data } = file.data
      await rejectWith(JSON.stringify({ ...file, data }), 'daybook/restore/invalid-format', 'data.sessionOriginals')
    })

    it('引用断裂：记录指向不存在的任务', async () => {
      const file = await validExport()
      const entries = file.data.entries.map((row, i) => (i === 0 ? { ...row, taskId: `tsk_${'f'.repeat(32)}`, projectId: null } : row))
      await rejectWith(JSON.stringify({ ...file, data: { ...file.data, entries } }), 'daybook/restore/integrity', 'entries[0].taskId')
    })

    it('字段不合格、条数和 counts 不一致', async () => {
      const file = await validExport()
      const tasks = file.data.tasks.map((row, i) => (i === 1 ? { ...row, status: 'blocked' } : row))
      await rejectWith(JSON.stringify({ ...file, data: { ...file.data, tasks } }), 'daybook/restore/invalid-record', 'tasks[1].status')
      await rejectWith(JSON.stringify({ ...file, counts: { ...file.counts, entries: 999 } }), 'daybook/restore/invalid-format', 'counts.entries')
    })

    it('文件里多出来的键：说明只给位置，键名不带出来（键名也是文件内容，11.2）', async () => {
      const file = await validExport()
      // 文件头、data 下、行里各多一个键；键名里有哨兵、空格、冒号、点和方括号（点后面那段像下标，也不能当成位置放出去）
      const odd = `${SENTINEL} salary: 250k.status[1]`
      const projects = file.data.projects.map((row, i) => (i === 0 ? { ...row, [odd]: 'x' } : row))
      const inHead = JSON.stringify({ ...file, [odd]: 1 })
      const inData = JSON.stringify({ ...file, data: { ...file.data, [odd]: [] } })
      const inRow = JSON.stringify({ ...file, data: { ...file.data, projects } })
      const outcomes = [
        await rejectWith(inHead, 'daybook/restore/invalid-format', '(unknown key)'),
        await rejectWith(inData, 'daybook/restore/invalid-format', 'data.(unknown key)'),
        await rejectWith(inRow, 'daybook/restore/invalid-record', 'projects[0].(unknown key)'),
      ]
      for (const { h, error } of outcomes) {
        expect(JSON.stringify(error.toInfo())).not.toMatch(/salary|250k/)
        expect(h.memory.find('dataio.restore-rejected')?.fields).toEqual({ code: error.code })
      }
    })

    it('不是合法的 UTF-8', async () => {
      const bytes = Buffer.concat([Buffer.from('{"format":"'), Buffer.from([0xff, 0xfe, 0xfd]), Buffer.from('"}')])
      await rejectWith(bytes, 'daybook/restore/invalid-format', 'utf-8')
    })

    it('超过大小上限', async () => {
      const text = JSON.stringify(await validExport())
      await rejectWith(text, 'daybook/restore/too-large', 'size', { testing: { maxRestoreBytes: 1024 } })
    })
  })

  it('读不出来的文件：不存在、是目录', async () => {
    const h = harness()
    seedAll(h, { openSession: false })
    await expectRejected(restoreFrom(h, join(h.root, 'nope.json')), 'daybook/restore/unreadable', 'ENOENT')
    if (process.platform !== 'win32') await expectRejected(restoreFrom(h, h.root), 'daybook/restore/unreadable', 'not-a-file')
  })

  it('开头带 BOM 的文件照常恢复', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(file)]))
    const target = harness()
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
  })

  it('写库的事务失败：整体回滚，当前数据不变，备份已经在了', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    seedAll(target, { openSession: false })
    const before = snapshot(target)
    // 写到最后一张表时失败
    target.db?.exec("CREATE TEMP TRIGGER fail_restore BEFORE INSERT ON scope_memory BEGIN SELECT RAISE(ABORT, 'boom'); END")
    await expectRejected(restoreFrom(target, file), 'daybook/restore/failed')
    expect(snapshot(target)).toEqual(before)
    expect(readdirSync(target.paths.backupsDir)).toHaveLength(1)
    // 全文索引也是原来的（同一个事务里回滚）
    const query = { text: SENTINEL.slice(0, 12), includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
    expect(target.s.search.query(query).hits.length).toBeGreaterThan(0)
    expect(target.changed).toEqual([])
  })

  it('文件里的 U+0000 不写进库（node:sqlite 读 TEXT 时在它那里截断）', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const exported = await exportTo(source, join(source.root, 'export.json'))
    const nul = String.fromCharCode(0)
    const entries = exported.data.entries.map((row, i) => (i === 0 ? { ...row, body: `前半${nul}后半` } : row))
    const file = join(source.root, 'nul.json')
    writeFileSync(file, JSON.stringify(makeExportFile({ ...exported, data: { ...exported.data, entries } })))
    const target = harness()
    await restoreFrom(target, file)
    const id = exported.data.entries[0]?.id ?? ''
    expect(target.s.entries.get({ id }).entry.body).toBe('前半后半')
  })

  it('取消打开对话框：不恢复、不备份、不置忙碌', async () => {
    const h = harness()
    h.dialogs.openPath = null
    expect(await h.handlers['data.restore']({})).toEqual({ restored: false, backupPath: null })
    expect(h.busy).toEqual([])
  })

  it('同一时间只做一件：恢复进行中再恢复、再清除都被拒绝', async () => {
    const h = harness()
    let open: () => void = () => {}
    h.dialogs.openGate = new Promise((resolve) => {
      open = resolve
    })
    h.dialogs.openPath = null
    const first = h.handlers['data.restore']({})
    await expectRejected(Promise.resolve().then(() => h.handlers['data.restore']({})), 'daybook/restore/failed', 'busy')
    await expectRejected(Promise.resolve().then(() => h.handlers['data.clear']({ confirmWord: '清除', resetPrefs: false, deleteRuntime: false })),
      'daybook/internal', 'busy')
    open()
    expect(await first).toEqual({ restored: false, backupPath: null })
  })

  it('工作线程入口能单独打成 CJS 产物（只依赖 node:*），打出来的文件在工作线程里完成恢复', async () => {
    // 和构建里 lib/app/dataio-worker.cjs 的打包规则相同：工作线程里加载不了 electron，不能拿主进程的 main.cjs 来跑
    const out = mkdtempSync(join(tmpdir(), 'daybook-worker-build-'))
    shortDirs.push(out)
    const { build } = await import('tsdown')
    await build({
      config: false,
      logLevel: 'silent',
      entry: { 'dataio-worker': WORKER_SOURCE },
      outDir: out,
      format: ['cjs'],
      platform: 'node',
      target: 'es2024',
      dts: false,
      clean: false,
      deps: { alwaysBundle: () => true },
      outputOptions: { entryFileNames: DATAIO_WORKER_FILE },
    })
    const bundled = join(out, DATAIO_WORKER_FILE)
    const requires = [...readFileSync(bundled, 'utf8').matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1] ?? '')
    expect(requires.length).toBeGreaterThan(0)
    expect(requires.filter(name => !name.startsWith('node:'))).toEqual([])
    // 恢复前的体检用 SQLite，在主线程做；工作线程的产物不该把它带进来
    expect(requires).not.toContain('node:sqlite')

    const source = harness()
    seedAll(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness({ workerFile: bundled })
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
    expect(target.memory.find('dataio.restored')?.fields?.['thread']).not.toBe(threadId)

    // 全量清除清空教练工作目录也走同一个产物（审查 S3-data-4）
    mkdirSync(join(target.paths.coachDir, 'sub'), { recursive: true, mode: 0o700 })
    writeFileSync(join(target.paths.coachDir, 'sub', 'notes.md'), SENTINEL)
    await target.handlers['data.clear']({ confirmWord: '清除', resetPrefs: false, deleteRuntime: false })
    expect(readdirSync(target.paths.coachDir)).toEqual([])
    expect(target.memory.find('dataio.cleared')?.fields?.['coachThread']).not.toBe(threadId)
  })

  it('工作线程起不来：报失败，当前数据不变', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness({ workerFile: join(source.root, DATAIO_WORKER_FILE) })
    seedAll(target, { openSession: false })
    const before = snapshot(target)
    await expectRejected(restoreFrom(target, file), 'daybook/restore/failed', 'worker')
    expect(snapshot(target)).toEqual(before)
    expect(target.busy).toEqual([true, false])
  })

  it('解析期间库被关掉（正在退出）：放弃，不往别处写', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness()
    target.dialogs.openPath = file
    // 忙碌标记置上之后（已经拿到库、开始解析）的下一轮里退出、关库
    target.onBusy = (busy) => {
      if (busy) {
        setImmediate(() => {
          target.closeForQuit()
        })
      }
    }
    await expectRejected(target.handlers['data.restore']({}), 'daybook/restore/failed', 'closed')
    expect(target.busy).toEqual([true, false])
  })

  describe('库能打开但有坏页（审查 S3-data-1）', () => {
    const NEWER = 'written-after-the-export-file'

    /** 把 entries 的根页写成乱码再重开：文件头和 meta 页完好，能打开，dataError 为空，读到这张表才报错。 */
    function damageEntriesPage(h: DataIoHarness): { offset: number; garbage: Buffer } {
      const db = h.db
      if (db === null) throw new Error('database is not open')
      const pageSize = Number(db.prepare('PRAGMA page_size').get()?.['page_size'])
      const root = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'entries'").get()?.['rootpage'])
      const offset = (root - 1) * pageSize
      const garbage = Buffer.alloc(pageSize, 0xab)
      h.reopenDatabase(() => {
        const fd = openSync(h.paths.dbFile, 'r+')
        try {
          writeSync(fd, garbage, 0, garbage.length, offset)
        } finally {
          closeSync(fd)
        }
      })
      expect(h.db).not.toBeNull()
      expect(h.dataError).toBeNull()
      return { offset, garbage }
    }

    /** 让这个连接接下来执行 sql 时报一个 SQLite 错误：模拟体检通过之后才坏掉的页（真实的坏页都会被体检先查出来）。 */
    function failStatement(db: DatabaseSync | null, sql: string, errcode: number): void {
      if (db === null) throw new Error('database is not open')
      const failure = (): never => {
        throw Object.assign(new Error('injected'), { code: 'ERR_SQLITE_ERROR', errcode })
      }
      const prepare = db.prepare.bind(db)
      const exec = db.exec.bind(db)
      db.prepare = ((text: string) => (text === sql ? { run: failure, get: failure } : prepare(text))) as typeof db.prepare
      db.exec = (text: string) => {
        if (text === sql) failure()
        exec(text)
      }
    }

    function pageSizeOf(db: DatabaseSync | null): number {
      if (db === null) throw new Error('database is not open')
      return Number(db.prepare('PRAGMA page_size').get()?.['page_size'])
    }

    /** 这个连接上的 VACUUM INTO 跑完之后执行 then：模拟体检和 VACUUM 都通过、替换之前才坏掉的页。 */
    function afterVacuum(db: DatabaseSync | null, then: () => void): void {
      if (db === null) throw new Error('database is not open')
      const prepare = db.prepare.bind(db)
      db.prepare = ((text: string) => {
        const statement = prepare(text)
        if (text !== 'VACUUM INTO ?') return statement
        return {
          run: (target: string) => {
            const out = statement.run(target)
            then()
            return out
          },
        }
      }) as typeof db.prepare
    }

    it('体检查出坏页：改走换新库，原文件原样进 backups/，旧连接不再使用', async () => {
      const source = harness()
      const ids = seedAll(source)
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      const { offset, garbage } = damageEntriesPage(target)
      // 导出之后才写的内容：只在坏库里，恢复后要能在备份里找到
      target.s.projects.create({ name: NEWER })
      const damaged = target.db
      expect(() => damaged?.prepare('SELECT body FROM entries').all()).toThrow()

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      // 不把连接对象交给 expect：已关闭的 DatabaseSync 在比较、打印时读属性会抛错
      expect(target.db === damaged).toBe(false)
      expect(damaged?.isOpen).toBe(false)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      expect(target.db?.prepare('PRAGMA integrity_check').get()?.['integrity_check']).toBe('ok')
      const backupPath = result.backupPath ?? ''
      expect(dirname(backupPath)).toBe(target.paths.backupsDir)
      expect(basename(backupPath).startsWith(BACKUP_PREFIX)).toBe(true)
      // 备份就是那个坏文件本身：写坏的页原样在，导出之后写的内容也在；坏库上不再多做一份 VACUUM 副本
      expect(readFileSync(backupPath).subarray(offset, offset + garbage.length).equals(garbage)).toBe(true)
      expect(filesContaining(target.paths.backupsDir, NEWER)).not.toEqual([])
      expect(readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db'))).toEqual([basename(backupPath)])
      expect(readdirSync(target.paths.dbDir).filter(name => name.includes('.restoring-'))).toEqual([])
      // 通知走的是换上的新库
      expect(target.changed.at(-1)).toEqual(['all'])
      expect(target.reconciles.map(info => info.session.id)).toEqual([ids.openSession])
      expect(target.busy).toEqual([true, false])
      // 日志只记事件，不带检查结果的文字
      expect(target.memory.find('dataio.database-damaged')?.fields ?? {}).toEqual({})
      expect(target.memory.find('dataio.backup-failed')).toBeUndefined()
      expect(target.memory.find('dataio.restored')?.fields?.['fresh']).toBe(true)
    })

    it('丢失写（一页退回旧版本，页结构合法，表和索引对不上）：先于 VACUUM 查出来，换新库，不再报唯一约束冲突', async () => {
      const target = harness()
      const task = target.s.tasks.create({ title: '丢失写' })
      for (let i = 0; i < 80; i++) target.s.entries.create({ body: `旧 ${i} ${'x'.repeat(240)}`, target: { kind: 'task', id: task.id } })
      const pageSize = pageSizeOf(target.db)
      let before = Buffer.alloc(0)
      target.reopenDatabase(() => {
        before = readFileSync(target.paths.dbFile)
      })
      for (let i = 0; i < 3; i++) target.s.entries.create({ body: `后写 ${i} ${'y'.repeat(240)}`, target: { kind: 'task', id: task.id } })
      // 恢复用这个库自己的导出文件：ID 相同，在原库上替换才会撞主键（SQLITE_CONSTRAINT_PRIMARYKEY，1555），不是损坏，以前的处理走不通
      const file = join(target.root, 'export.json')
      await exportTo(target, file)
      const expected = expectedAfterRestore(snapshot(target))
      // 找 entries 表里被后来的写入改过的叶子页，把它退回旧版本（dbstat 是表函数，只读）
      const leaves = (target.db?.prepare("SELECT pageno FROM dbstat WHERE name = 'entries' AND pagetype = 'leaf'").all() ?? [])
        .map(row => Number(row['pageno']))
      target.reopenDatabase(() => {
        const now = readFileSync(target.paths.dbFile)
        const page = leaves.findLast((no) => {
          const offset = (no - 1) * pageSize
          return !now.subarray(offset, offset + pageSize).equals(before.subarray(offset, offset + pageSize))
        })
        if (page === undefined) throw new Error('no changed leaf page')
        const fd = openSync(target.paths.dbFile, 'r+')
        try {
          writeSync(fd, before, (page - 1) * pageSize, pageSize, (page - 1) * pageSize)
        } finally {
          closeSync(fd)
        }
      })
      const damaged = target.db
      expect(target.dataError).toBeNull()
      expect(damaged?.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check']).not.toBe('ok')

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(snapshot(target)).toEqual(expected)
      expect(target.db?.prepare('PRAGMA integrity_check').get()?.['integrity_check']).toBe('ok')
      expect(readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db'))).toEqual([basename(result.backupPath ?? '')])
      // 是体检查出来的：不同版本的 SQLite 上 VACUUM 对这种页有的报错、有的照抄，不能靠它
      expect(target.memory.find('dataio.database-damaged')).toBeDefined()
      expect(target.memory.find('dataio.backup-failed')).toBeUndefined()
    })

    it('没用过的表的索引根页写坏（VACUUM 和替换都读不到）：换新库，之后工作会话照常可用', async () => {
      const source = harness()
      const task = source.s.tasks.create({ title: '没用过工作会话' })
      source.s.entries.create({ body: '一条记录', target: { kind: 'task', id: task.id } })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      target.s.tasks.create({ title: '当前库' })
      const pageSize = pageSizeOf(target.db)
      const root = Number(target.db?.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'session_corrections_session'").get()?.['rootpage'])
      target.reopenDatabase(() => {
        const fd = openSync(target.paths.dbFile, 'r+')
        try {
          writeSync(fd, Buffer.alloc(pageSize, 0xab), 0, pageSize, (root - 1) * pageSize)
        } finally {
          closeSync(fd)
        }
      })
      const damaged = target.db
      expect(target.dataError).toBeNull()

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(target.db?.prepare('PRAGMA integrity_check').get()?.['integrity_check']).toBe('ok')
      expect(readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db'))).toEqual([basename(result.backupPath ?? '')])
      const started = target.s.sessions.start({ taskId: task.id })
      expect(target.s.sessions.end({ id: started.id }).status).toBe('ended')
    })

    it('库没坏：不换连接，照常在原库上替换', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)
      const target = harness()
      seedAll(target, { openSession: false })
      const db = target.db

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === db).toBe(true)
      expect(target.reopens).toBe(0)
      expect(target.memory.find('dataio.database-damaged')).toBeUndefined()
      expect(target.memory.find('dataio.restored')?.fields?.['fresh']).toBe(false)
    })

    it('体检通过之后 VACUUM 才报损坏：同样换新库', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      target.s.projects.create({ name: NEWER })
      const db = target.db
      failStatement(db, 'VACUUM INTO ?', 779)

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === db).toBe(false)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      // 日志只有错误码；扩展码 779（SQLITE_CORRUPT_INDEX）的低 8 位才是 11
      const failed = target.memory.find('dataio.backup-failed')?.fields
      expect(failed?.['error']).toBe('ERR_SQLITE_ERROR')
      expect(failed?.['sqlite']).toBe(779)
      expect(Object.keys(failed ?? {}).sort()).toEqual(['error', 'sqlite'])
      expect(filesContaining(target.paths.backupsDir, NEWER)).not.toEqual([])
    })

    it('体检和 VACUUM 都通过、替换时才报损坏（这期间才坏的页）：换新库，备份路径给 VACUUM 的副本，坏掉的原文件也留在 backups/', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      const task = target.s.tasks.create({ title: '当前库' })
      for (let i = 0; i < 40; i++) target.s.entries.create({ body: `记录 ${i} ${'x'.repeat(240)}`, target: { kind: 'task', id: task.id } })
      // 导出之后才写的内容：只在当前库里
      target.s.entries.create({ body: NEWER, target: { kind: 'task', id: task.id } })
      // 关一次库，WAL 检查点进主文件，下面写坏的才是连接真正读得到的页
      target.reopenDatabase(() => {})
      const damaged = target.db
      const pageSize = pageSizeOf(damaged)
      const leaves = (damaged?.prepare("SELECT pageno FROM dbstat WHERE name = 'entries' AND pagetype = 'leaf'").all() ?? [])
        .map(row => Number(row['pageno']))
      afterVacuum(damaged, () => {
        const fd = openSync(target.paths.dbFile, 'r+')
        try {
          writeSync(fd, Buffer.alloc(pageSize, 0xab), 0, pageSize, (Math.max(...leaves) - 1) * pageSize)
        } finally {
          closeSync(fd)
        }
        // 清掉页缓存，接下来的替换才会读到坏页
        damaged?.prepare('PRAGMA shrink_memory').get()
      })

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      expect(Number(target.memory.find('dataio.restore-rolled-back')?.fields?.['sqlite']) & 0xff).toBe(11)
      // 备份路径给的是页坏掉之前做的副本：完整，导出之后写的内容读得出来
      const backupPath = result.backupPath ?? ''
      expect(dirname(backupPath)).toBe(target.paths.backupsDir)
      const copy = new DatabaseSync(backupPath, { readOnly: true })
      try {
        expect(copy.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check']).toBe('ok')
        expect(copy.prepare('SELECT COUNT(*) AS n FROM entries WHERE body = ?').get(NEWER)?.['n']).toBe(1)
      } finally {
        copy.close()
      }
      // 坏掉的原文件也挪进来了，不删不覆盖（红线 1）
      const others = readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db') && name !== basename(backupPath))
      expect(others).toHaveLength(1)
      const original = new DatabaseSync(join(target.paths.backupsDir, others[0] ?? ''), { readOnly: true })
      try {
        expect(original.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check']).not.toBe('ok')
      } finally {
        original.close()
      }
    })

    it('文件头的写版本翻了一位（库变只读，体检都通过）：替换报只读时换新库，原文件进 backups/，保存记录恢复正常', async () => {
      const source = harness()
      const ids = seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      target.s.tasks.create({ title: '当前库' })
      target.s.projects.create({ name: NEWER })
      // 关闭时 WAL 已检查点进主文件，这时把第 18 字节（写版本）从 2 改成 3：SQLite 读到大于 2 的写版本就把库当只读
      target.reopenDatabase(() => {
        const fd = openSync(target.paths.dbFile, 'r+')
        try {
          writeSync(fd, Buffer.from([3]), 0, 1, 18)
        } finally {
          closeSync(fd)
        }
      })
      const readOnly = target.db
      expect(target.dataError).toBeNull()
      expect(readOnly?.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check']).toBe('ok')
      expect(() => target.s.tasks.create({ title: '写不进去' })).toThrow(/readonly/)

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === readOnly).toBe(false)
      expect(readOnly?.isOpen).toBe(false)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      expect(Number(target.memory.find('dataio.restore-rolled-back')?.fields?.['sqlite']) & 0xff).toBe(8)
      expect(readFileSync(target.paths.dbFile)[18]).not.toBe(3)
      // 原文件原样挪进 backups/（写版本还是 3）；备份路径给的是能正常写的 VACUUM 副本。两份里都有导出之后写的内容
      const backups = readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db')).map(name => join(target.paths.backupsDir, name))
      expect(backups).toHaveLength(2)
      expect(backups.filter(path => readFileSync(path)[18] === 3)).toHaveLength(1)
      expect(backups).toContain(result.backupPath)
      expect(readFileSync(result.backupPath ?? '')[18]).not.toBe(3)
      for (const path of backups) expect(readFileSync(path).includes(NEWER)).toBe(true)
      // 原来报错的写入恢复正常
      target.s.entries.create({ body: '恢复后的新记录', target: { kind: 'task', id: ids.taskDoing } })
      const query = { text: '恢复后的新记录', includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
      expect(target.s.search.query(query).hits).toHaveLength(1)
    })

    it.skipIf(process.platform === 'win32')('库文件和目录真的不可写：临时库建不出来，报 restore/failed (build)，原文件一个字节都不变', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      // 库文件 0400 时 SQLite 按只读打开；打开之后再收紧目录（目录先收紧的话连 -shm 都建不出来，库根本打不开）
      target.reopenDatabase(() => {
        chmodSync(target.paths.dbFile, 0o400)
      })
      const db = target.db
      expect(target.dataError).toBeNull()
      const reopens = target.reopens
      const bytes = readFileSync(target.paths.dbFile)
      chmodSync(target.paths.dbDir, 0o500)
      try {
        const error = await expectRejected(restoreFrom(target, file), 'daybook/restore/failed', 'build')
        expect(error.message).not.toContain(target.root)
      } finally {
        chmodSync(target.paths.dbDir, 0o700)
      }

      expect(target.db === db).toBe(true)
      expect(db?.isOpen).toBe(true)
      expect(target.reopens).toBe(reopens)
      expect(readFileSync(target.paths.dbFile).equals(bytes)).toBe(true)
      expect(Number(target.memory.find('dataio.restore-rolled-back')?.fields?.['sqlite']) & 0xff).toBe(8)
      expect(target.memory.find('dataio.restore-build-failed')?.fields).toEqual({ error: 'daybook/db/unavailable' })
    })

    it('FTS5 结构记录丢失（VACUUM 读得过）：体检查出来，换新库', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      target.reopenDatabase(() => {
        // 删掉 FTS5 的结构记录：VACUUM 把影子表当普通表照抄、不校验。影子表默认受 defensive 保护，只有这条测试用的连接关掉它
        const raw = new DatabaseSync(target.paths.dbFile, { defensive: false })
        try {
          raw.exec('DELETE FROM search_index_data WHERE id = 10')
        } finally {
          raw.close()
        }
      })
      const damaged = target.db
      expect(target.dataError).toBeNull()

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      const query = { text: SENTINEL.slice(0, 12), includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
      expect(target.s.search.query(query).hits.length).toBeGreaterThan(0)
    })

    it('FTS5 配置页的版本号错了（体检自己报 SQLITE_ERROR）：算没通过，换新库，保存记录和搜索恢复正常', async () => {
      const source = harness()
      const ids = seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      const own = target.s.tasks.create({ title: '当前库' })
      target.reopenDatabase(() => {
        // 影子表默认受 defensive 保护，只有这条测试用的连接关掉它
        const raw = new DatabaseSync(target.paths.dbFile, { defensive: false })
        try {
          raw.exec("UPDATE search_index_config SET v = 7 WHERE k = 'version'")
        } finally {
          raw.close()
        }
      })
      const damaged = target.db
      expect(target.dataError).toBeNull()
      expect(() => target.s.entries.create({ body: '写不进去', target: { kind: 'task', id: own.id } })).toThrow()

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(target.memory.find('dataio.database-damaged')).toBeDefined()
      expect(target.memory.find('dataio.integrity-check-failed')).toBeUndefined()
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      expect(readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db'))).toEqual([basename(result.backupPath ?? '')])
      target.s.entries.create({ body: '恢复后的新记录', target: { kind: 'task', id: ids.taskDoing } })
      const query = { text: '恢复后的新记录', includeInbox: true, includeArchived: true, limit: 50, offset: 0 }
      expect(target.s.search.query(query).hits).toHaveLength(1)
    })

    /** 改建表语句里的一个字节（语句是明文，SQL 还能解析，integrity_check 看不出来）：table 这条语句里 word 的第二个字符。 */
    function flipDdl(h: DataIoHarness, table: string, word: string): void {
      h.reopenDatabase(() => {
        const bytes = readFileSync(h.paths.dbFile)
        const at = bytes.indexOf(word, bytes.indexOf(`CREATE TABLE ${table}`)) + 1
        expect(at).toBeGreaterThan(0)
        const fd = openSync(h.paths.dbFile, 'r+')
        try {
          writeSync(fd, Buffer.from([(bytes[at] ?? 0) ^ 0x01]), 0, 1, at)
        } finally {
          closeSync(fd)
        }
      })
      expect(h.dataError).toBeNull()
    }

    it('建表语句错了一个字符、表里有数据（替换报 SQLITE_ERROR）：换新库，原来报错的操作恢复正常', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      flipDdl(target, 'projects', 'archived_at')
      const damaged = target.db
      expect(damaged?.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check']).toBe('ok')
      expect(() => target.s.tasks.list({})).toThrow(/no such column/)

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      expect(target.memory.find('dataio.database-damaged')).toBeDefined()
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      expect(target.s.tasks.list({}).length).toBeGreaterThan(0)
      expect(readdirSync(target.paths.backupsDir).filter(name => name.endsWith('.db'))).toEqual([basename(result.backupPath ?? '')])
    })

    it('空表的建表语句错了一个字符（替换不报错）：不再报成功就留着坏语句，换新库，修正会话可用', async () => {
      const source = harness()
      const task = source.s.tasks.create({ title: '没用过工作会话' })
      source.s.entries.create({ body: '一条记录', target: { kind: 'task', id: task.id } })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      target.s.tasks.create({ title: '当前库' })
      flipDdl(target, 'session_corrections', 'corrected_at')
      const damaged = target.db

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === damaged).toBe(false)
      const ddl = target.db?.prepare("SELECT sql FROM sqlite_schema WHERE name = 'session_corrections'").get()?.['sql']
      expect(ddl).toContain('corrected_at')
      const started = target.s.sessions.start({ taskId: task.id })
      target.clock.now += 4 * 60_000
      target.s.sessions.end({ id: started.id })
      target.clock.now += 4 * 60_000
      expect(target.s.sessions.correct({ id: started.id, endAt: started.startedAt + 2 * 60_000 }).id).toBe(started.id)
    })

    it('经版本 1 迁移上来的健康库：结构比较不误报，留在原连接上替换', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness({ openDb: false })
      mkdirSync(target.paths.dbDir, { recursive: true, mode: 0o700 })
      const v1 = new DatabaseSync(target.paths.dbFile)
      try {
        v1.exec('BEGIN')
        MIGRATIONS[0]?.(v1)
        v1.exec('PRAGMA user_version = 1')
        v1.exec('COMMIT')
      } finally {
        v1.close()
      }
      target.reopenDatabase(() => {})
      expect(target.db?.prepare('PRAGMA user_version').get()?.['user_version']).toBe(SCHEMA_VERSION)
      const db = target.db
      const reopens = target.reopens

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === db).toBe(true)
      expect(target.reopens).toBe(reopens)
      expect(target.memory.find('dataio.database-damaged')).toBeUndefined()
    })

    // Windows 上打开着的文件删不掉，这个状态到不了
    it.skipIf(process.platform === 'win32')('运行中库文件被外部删掉：不往已删除的文件里写，换新库，VACUUM 的副本留着原数据', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      target.s.projects.create({ name: NEWER })
      const db = target.db
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${target.paths.dbFile}${suffix}`, { force: true })

      const result = await restoreFrom(target, file)

      expect(result.restored).toBe(true)
      expect(target.db === db).toBe(false)
      expect(target.memory.find('dataio.database-file-missing')).toBeDefined()
      expect(existsSync(target.paths.dbFile)).toBe(true)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      // 重开之后数据还在：写进的是路径上真实的文件
      target.reopenDatabase(() => {})
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
      // 这时只有 VACUUM 的副本存着被删掉的文件里的内容，要作为这次恢复的备份交给用户
      const backupPath = result.backupPath ?? ''
      expect(dirname(backupPath)).toBe(target.paths.backupsDir)
      const backup = new DatabaseSync(backupPath, { readOnly: true })
      try {
        expect(backup.prepare('SELECT COUNT(*) AS n FROM projects WHERE name = ?').get(NEWER)?.['n']).toBe(1)
      } finally {
        backup.close()
      }
    })

    it('体检本身出错（不是损坏）：报 restore/failed，不备份、不换库，错误只带错误码', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      const before = snapshot(target)
      const db = target.db
      failStatement(db, 'PRAGMA integrity_check(1)', 10)

      await expectRejected(restoreFrom(target, file), 'daybook/restore/failed', 'ERR_SQLITE_ERROR')

      expect(target.db === db).toBe(true)
      expect(snapshot(target)).toEqual(before)
      expect(target.changed).toEqual([])
      expect(existsSync(target.paths.backupsDir) ? readdirSync(target.paths.backupsDir) : []).toEqual([])
      expect(target.memory.find('dataio.integrity-check-failed')?.fields).toEqual({ error: 'ERR_SQLITE_ERROR', sqlite: 10 })
    })

    it.skipIf(process.platform === 'win32')('坏库但临时库建不出来：报恢复失败（不是「数据文件无法打开」），说明里没有路径，当前库和连接不动', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      damageEntriesPage(target)
      const db = target.db
      const reopens = target.reopens
      const bytes = readFileSync(target.paths.dbFile)
      chmodSync(target.paths.dbDir, 0o500)
      try {
        const error = await expectRejected(restoreFrom(target, file), 'daybook/restore/failed', 'build')
        expect(error.message).not.toContain(target.root)
      } finally {
        chmodSync(target.paths.dbDir, 0o700)
      }

      expect(target.db === db).toBe(true)
      expect(db?.isOpen).toBe(true)
      expect(target.reopens).toBe(reopens)
      expect(target.dataError).toBeNull()
      expect(readFileSync(target.paths.dbFile).equals(bytes)).toBe(true)
      expect(existsSync(target.paths.backupsDir) ? readdirSync(target.paths.backupsDir) : []).toEqual([])
      expect(target.memory.find('dataio.restore-build-failed')?.fields).toEqual({ error: 'daybook/db/unavailable' })
      // 放开权限后再恢复照常成功
      expect((await restoreFrom(target, file)).restored).toBe(true)
      expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
    })

    it('其他 VACUUM 错误不走这条路：报 restore/failed，连接、库文件和数据都不动', async () => {
      const source = harness()
      seedAll(source, { openSession: false })
      const file = join(source.root, 'export.json')
      await exportTo(source, file)

      const target = harness()
      seedAll(target, { openSession: false })
      const before = snapshot(target)
      const db = target.db
      const reopens = target.reopens
      // backups 是个文件：VACUUM INTO 打不开目标（SQLITE_CANTOPEN，不是损坏）
      writeFileSync(target.paths.backupsDir, 'not a directory')

      await expectRejected(restoreFrom(target, file), 'daybook/restore/failed', 'ERR_SQLITE_ERROR')

      expect(Number(target.memory.find('dataio.backup-failed')?.fields?.['sqlite']) & 0xff).toBe(14)
      expect(target.db === db).toBe(true)
      expect(db?.isOpen).toBe(true)
      expect(target.reopens).toBe(reopens)
      expect(snapshot(target)).toEqual(before)
      expect(target.changed).toEqual([])
      expect(readFileSync(target.paths.backupsDir, 'utf8')).toBe('not a directory')
    })
  })

  it('库打不开时也能恢复：原文件原样挪进备份目录，换上恢复出来的库（7.1、红线 1）', async () => {
    const source = harness()
    const ids = seedAll(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)

    const target = harness({ openDb: false })
    mkdirSync(target.paths.dbDir, { recursive: true })
    const broken = Buffer.from(`not a database ${SENTINEL}`.repeat(64))
    writeFileSync(target.paths.dbFile, broken)
    // 模拟主程序启动时打不开库
    target.reopenDatabase(() => {})
    expect(target.db).toBeNull()
    expect(target.dataError?.code).toBe('daybook/db/unavailable')
    // 坏库旁边的 -wal 也要一起挪走（备份目录里的那份才完整）
    writeFileSync(`${target.paths.dbFile}-wal`, 'stale wal')

    const result = await restoreFrom(target, file)
    expect(result.restored).toBe(true)
    expect(target.db).not.toBeNull()
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
    // 原文件连同它的 -wal 一起挪走，字节不变
    const backupPath = result.backupPath ?? ''
    expect(basename(backupPath).startsWith(BACKUP_PREFIX)).toBe(true)
    expect(readFileSync(backupPath)).toEqual(broken)
    expect(readFileSync(`${backupPath}-wal`, 'utf8')).toBe('stale wal')
    // 临时库没有留下
    expect(readdirSync(target.paths.dbDir).filter(name => name.includes('.restoring-'))).toEqual([])
    expect(target.reconciles.map(info => info.session.id)).toEqual([ids.openSession])
  })

  it('数据目录里还没有库文件时恢复：没有可备份的，backupPath 为 null', async () => {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness({ openDb: false })
    const result = await restoreFrom(target, file)
    expect(result).toEqual({ restored: true, backupPath: null })
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
  })
})

describe('换库失败的回滚（审查 #119）', () => {
  /** renameSync 按 shouldFail 判定的调用抛 EBUSY（模拟 Windows 上杀毒、索引程序短暂占用文件）。 */
  async function withFailingRename<T>(shouldFail: (from: string, to: string) => boolean, run: () => Promise<T>): Promise<T> {
    const original = fs.renameSync
    ;(fs as unknown as Record<string, unknown>).renameSync = (from: fs.PathLike, to: fs.PathLike): void => {
      if (shouldFail(String(from), String(to))) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException
        error.code = 'EBUSY'
        throw error
      }
      original(from, to)
    }
    syncBuiltinESMExports()
    try {
      return await run()
    } finally {
      ;(fs as unknown as Record<string, unknown>).renameSync = original
      syncBuiltinESMExports()
    }
  }

  function brokenTarget(): { target: DataIoHarness; broken: Buffer; file: string } {
    const source = harness()
    seedAll(source, { openSession: false })
    const file = join(source.root, 'export.json')
    const target = harness({ openDb: false })
    mkdirSync(target.paths.dbDir, { recursive: true })
    const broken = Buffer.from('not a database '.repeat(64))
    writeFileSync(target.paths.dbFile, broken)
    target.reopenDatabase(() => {})
    expect(target.db).toBeNull()
    return { target, broken, file }
  }

  it('新库换不上、原文件也挪不回去：不在原位置新建空库，dataError 说明原文件在 backups/，原文件字节不变', async () => {
    const { target, broken, file } = brokenTarget()
    // 导出文件由另一份数据生成
    const source = harnesses[0]!
    await exportTo(source, file)
    target.dialogs.openPath = file
    const failed = await withFailingRename(
      // 临时库 → daybook.db 失败；挪走的原文件 → daybook.db（挪回）也失败
      (from, to) => to === target.paths.dbFile && (from.includes('.restoring-') || from.startsWith(target.paths.backupsDir)),
      async () => await Promise.resolve(target.handlers['data.restore']({})).then(() => null, (error: unknown) => error),
    )
    expect(failed).toBeInstanceOf(DaybookError)
    expect((failed as DaybookError).code).toBe('daybook/restore/original-moved')
    // 没有新建空库：原位置没有文件，库保持关闭，dataError 记下这条
    expect(target.db).toBeNull()
    expect(existsSync(target.paths.dbFile)).toBe(false)
    expect(target.dataError).toMatchObject({ code: 'daybook/restore/original-moved' })
    // 原来的文件完好地留在 backups/，临时库删掉了
    const backups = readdirSync(target.paths.backupsDir).filter(name => !name.includes('-wal') && !name.includes('-shm'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(target.paths.backupsDir, backups[0]!))).toEqual(broken)
    expect(readdirSync(target.paths.dbDir).filter(name => name.includes('.restoring-'))).toEqual([])
  })

  it('新库换不上但原文件放回去了：和以前一样报 restore/failed，数据没有改变', async () => {
    const { target, broken, file } = brokenTarget()
    await exportTo(harnesses[0]!, file)
    target.dialogs.openPath = file
    const failed = await withFailingRename(
      (from, to) => to === target.paths.dbFile && from.includes('.restoring-'),
      async () => await Promise.resolve(target.handlers['data.restore']({})).then(() => null, (error: unknown) => error),
    )
    expect((failed as DaybookError).code).toBe('daybook/restore/failed')
    expect(readFileSync(target.paths.dbFile)).toEqual(broken)
    expect(target.dataError).not.toBeNull()
    expect(target.dataError?.code).not.toBe('daybook/restore/original-moved')
  })
})

describe('全量清除（S-05、T-05、AT-30）', () => {
  const clearParams = { confirmWord: '清除', resetPrefs: false, deleteRuntime: false }

  it('确认词在主进程核对：中文界面「清除」，英文界面「DELETE」，和界面用同一个文案', async () => {
    expect(confirmWordFor('zh')).toBe('清除')
    expect(confirmWordFor('en')).toBe('DELETE')
    const h = harness()
    seedAll(h, { openSession: false })
    const before = snapshot(h)
    for (const word of ['DELETE', '清 除', '', 'delete']) {
      await expectRejected(h.handlers['data.clear']({ ...clearParams, confirmWord: word }), 'daybook/clear/confirm-mismatch')
    }
    expect(snapshot(h)).toEqual(before)
    expect(h.busy).toEqual([])
    h.localeValue = 'en'
    await expectRejected(h.handlers['data.clear']({ ...clearParams, confirmWord: '清除' }), 'daybook/clear/confirm-mismatch')
    await h.handlers['data.clear']({ ...clearParams, confirmWord: ' DELETE ' })
    expect(rowCount(h.db ?? new DatabaseSync(':memory:'), 'projects')).toBe(0)
  })

  it('参数不合格时报 daybook/invalid-params', async () => {
    const h = harness()
    await expectRejected(Promise.resolve().then(() => h.handlers['data.clear']({ confirmWord: '清除' } as never)), 'daybook/invalid-params')
  })

  it('恢复一次后清除：业务表为空，备份、草稿删掉，数据目录下任何文件（含 -wal、backups/、日志）的原始字节里都没有哨兵', async () => {
    const source = harness()
    seedAll(source)
    source.s.projects.createFolder({ name: SENTINEL })
    source.s.focus.createItem({ title: SENTINEL })
    const file = join(source.root, 'export.json')
    await exportTo(source, file)

    const h = harness()
    seedAll(h)
    await restoreFrom(h, file)
    mkdirSync(h.paths.draftsDir, { recursive: true })
    writeFileSync(h.paths.captureDraftFile, JSON.stringify({ version: 1, text: SENTINEL, target: null, clientRequestId: 'cap_x', updatedAt: 0 }))
    writeFileSync(join(h.paths.draftsDir, 'capture.json.123.abcdef.tmp'), SENTINEL)
    // 默认的规则文件夹是用户的内容，一起清；数据目录之外的（用户自己指定的文件夹）不碰
    mkdirSync(h.paths.rulesDir, { recursive: true })
    writeFileSync(join(h.paths.rulesDir, 'AGENTS.md'), SENTINEL)
    const ownRules = join(h.root, 'own-rules.md')
    writeFileSync(ownRules, SENTINEL)
    // Windows 上建符号链接要管理员权限或开发者模式
    if (process.platform !== 'win32') symlinkSync(ownRules, join(h.paths.rulesDir, 'linked.md'))
    // 检查本身有意义：清除前确实有文件带着哨兵（库、WAL、备份、草稿）
    expect(filesContaining(h.home, SENTINEL).length).toBeGreaterThan(2)
    expect(readdirSync(h.paths.backupsDir)).toHaveLength(1)

    await h.handlers['data.clear'](clearParams)

    expect(filesContaining(h.home, SENTINEL)).toEqual([])
    const db = h.db
    expect(db).not.toBeNull()
    if (db === null) return
    for (const table of BUSINESS_TABLES) expect(rowCount(db, table), table).toBe(0)
    // 按迁移重建：结构版本和写过它的小程序版本都在
    expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(SCHEMA_VERSION)
    expect(db.prepare("SELECT value FROM meta WHERE key = 'max_app_version'").get()?.['value']).toBe('0.1.0')
    expect(readdirSync(h.paths.backupsDir)).toEqual([])
    expect(readdirSync(h.paths.draftsDir)).toEqual([])
    expect(existsSync(h.paths.rulesDir)).toBe(false)
    expect(readFileSync(ownRules, 'utf8')).toBe(SENTINEL)
    expect(h.draftResets).toBe(1)
    expect(h.webStorageClears).toBe(1)
    expect(h.changed.at(-1)).toEqual(['all'])
    expect(h.busy.slice(-2)).toEqual([true, false])
    // 应用外的导出文件不受影响
    expect(readFileSync(file, 'utf8')).toContain(SENTINEL)
    // 清除后照常可用
    expect(h.s.projects.create({ name: '新的开始' }).project.name).toBe('新的开始')
  })

  describe('教练工作目录 coach/（审查 S3-data-4）', () => {
    const allSteps = { ...clearParams, resetPrefs: true, deleteRuntime: true }

    it('里面的文件和子目录清掉，目录本身留着（dsh 的会话 cwd 要它存在），权限不变', async () => {
      const h = harness()
      seedAll(h, { openSession: false })
      mkdirSync(join(h.paths.coachDir, 'sub', 'deep'), { recursive: true, mode: 0o700 })
      writeFileSync(join(h.paths.coachDir, 'notes.md'), `记录原文 ${SENTINEL}`)
      writeFileSync(join(h.paths.coachDir, '.hidden'), SENTINEL)
      writeFileSync(join(h.paths.coachDir, 'sub', 'deep', 'draft.md'), SENTINEL)
      expect(filesContaining(h.paths.coachDir, SENTINEL)).toHaveLength(3)

      await h.handlers['data.clear'](clearParams)

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(statSync(h.paths.coachDir).isDirectory()).toBe(true)
      if (process.platform !== 'win32') expect(statSync(h.paths.coachDir).mode & 0o777).toBe(0o700)
      expect(filesContaining(h.home, SENTINEL)).toEqual([])
      // 在工作线程里删：Agent 装过依赖时文件很多，不能占住主进程
      const cleared = h.memory.find('dataio.cleared')?.fields
      expect(cleared?.['coachThread']).not.toBe(threadId)
      expect(cleared?.['coach']).toBe(3)
      expect(cleared?.['coachFailed']).toBe(0)
    })

    it('工作线程起不来：退回主线程照样删干净', async () => {
      const h = harness({ workerFile: join(tmpdir(), `daybook-no-such-worker-${process.pid}.cjs`) })
      seedAll(h, { openSession: false })
      mkdirSync(h.paths.coachDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(h.paths.coachDir, 'notes.md'), SENTINEL)

      await h.handlers['data.clear'](clearParams)

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(h.memory.find('dataio.cleared')?.fields?.['coachThread']).toBe(threadId)
    })

    it.skipIf(process.platform === 'win32')('里面有只读目录（tar 解出来的 0555）：补上权限删干净，偏好和运行时照常处理并退出', async () => {
      const h = harness()
      seedAll(h, { openSession: false })
      mkdirSync(join(h.paths.coachDir, 'pkg', 'lib'), { recursive: true, mode: 0o700 })
      writeFileSync(join(h.paths.coachDir, 'pkg', 'lib', 'a.md'), SENTINEL)
      writeFileSync(join(h.paths.coachDir, 'zz-notes.md'), SENTINEL)
      chmodSync(join(h.paths.coachDir, 'pkg', 'lib'), 0o555)
      chmodSync(join(h.paths.coachDir, 'pkg'), 0o555)

      await h.handlers['data.clear'](allSteps)
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(filesContaining(h.home, SENTINEL)).toEqual([])
      expect(h.prefsResets).toBe(1)
      expect(existsSync(h.paths.runtimeDeleteMarker)).toBe(true)
      expect(h.quits).toEqual([{ kind: 'clear-runtime' }])
    })

    it.skipIf(process.platform === 'win32')('coach 自己没有写权限：补上属主权限再清', async () => {
      const h = harness()
      seedAll(h, { openSession: false })
      mkdirSync(h.paths.coachDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(h.paths.coachDir, 'notes.md'), SENTINEL)
      chmodSync(h.paths.coachDir, 0o500)

      await h.handlers['data.clear'](clearParams)

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(statSync(h.paths.coachDir).mode & 0o777).toBe(0o700)
    })

    it.skipIf(process.platform === 'win32')('改名要求目录自己可写的系统（macOS 15 及更早）：补上权限再挪，照样清干净', () => {
      const coach = join(shortDir(), 'coach')
      mkdirSync(coach, { mode: 0o700 })
      writeFileSync(join(coach, 'notes.md'), SENTINEL)
      chmodSync(coach, 0o500)
      let refused = 0
      const result = interleave('renameSync', (path) => {
        // 第一次改名时目录还没有写权限：照那些系统的规则拒绝
        if ((statSync(path).mode & 0o200) === 0) {
          refused++
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        }
        return true
      }, () => clearWorkingDirectory(coach), 'before')
      expect(refused).toBe(1)
      expect(result).toEqual({ removed: 1, failed: 0, error: null })
      expect(readdirSync(coach)).toEqual([])
    })

    it.skipIf(process.platform === 'win32')('只读目录里指向外面的符号链接：只删链接，外面的目录权限和内容都不变', async () => {
      const h = harness()
      const outside = join(h.root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'keep.txt'), SENTINEL)
      chmodSync(outside, 0o500)
      mkdirSync(join(h.paths.coachDir, 'ro'), { recursive: true, mode: 0o700 })
      symlinkSync(outside, join(h.paths.coachDir, 'ro', 'out'))
      writeFileSync(join(h.paths.coachDir, 'ro', 'x.md'), SENTINEL)
      chmodSync(join(h.paths.coachDir, 'ro'), 0o500)
      try {
        await h.handlers['data.clear'](clearParams)

        expect(readdirSync(h.paths.coachDir)).toEqual([])
        expect(statSync(outside).mode & 0o777).toBe(0o500)
        expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe(SENTINEL)
      } finally {
        chmodSync(outside, 0o700)
      }
    })

    // macOS 的文件系统不允许这种名字；Linux 上名字可以是任意字节（比如解压 GBK 打包的归档）
    it.runIf(process.platform === 'linux')('文件名不是合法 UTF-8：照样删掉，不会因为名字对不上而悄悄留下', async () => {
      const h = harness()
      mkdirSync(h.paths.coachDir, { recursive: true, mode: 0o700 })
      writeFileSync(Buffer.concat([Buffer.from(`${h.paths.coachDir}/`), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x2e, 0x6d, 0x64])]), SENTINEL)

      await h.handlers['data.clear'](clearParams)

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(h.memory.find('dataio.cleared')?.fields?.['coachFailed']).toBe(0)
    })

    it('clearWorkingDirectory 的结果：删掉的条目数；目录不存在时什么都不做，也不建它', () => {
      const dir = join(shortDir(), 'coach')
      mkdirSync(dir, { mode: 0o700 })
      writeFileSync(join(dir, 'a.md'), 'x')
      mkdirSync(join(dir, 'sub'))
      writeFileSync(join(dir, 'sub', 'b.md'), 'x')
      expect(clearWorkingDirectory(dir)).toEqual({ removed: 2, failed: 0, error: null })
      expect(readdirSync(dir)).toEqual([])
      const missing = join(dir, 'missing')
      expect(clearWorkingDirectory(missing)).toEqual({ removed: 0, failed: 0, error: null })
      expect(existsSync(missing)).toBe(false)
    })

    it('有删不掉的条目：后面的步骤照做，最后报 clear/incomplete（只带错误码），不自动退出', async () => {
      // 工作线程换成只回结果的桩：不同平台上「删不掉」的造法不一样，这条只看 clear 收到结果后的流程
      const stub = join(shortDir(), 'stub-worker.mjs')
      writeFileSync(stub, "import { parentPort, threadId } from 'node:worker_threads'\nparentPort.postMessage({ removed: 2, failed: 1, error: 'EPERM', threadId })\n")
      const h = harness({ workerFile: stub })
      seedAll(h, { openSession: false })

      await expectRejected(h.handlers['data.clear'](allSteps), 'daybook/clear/incomplete', 'EPERM')
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(rowCount(h.db ?? new DatabaseSync(':memory:'), 'projects')).toBe(0)
      expect(h.prefsResets).toBe(1)
      // 这时小程序不退出，待删标记留着的话，Host 重启时会因为运行时在用而保留它、删掉标记，用户以为的「待删」就丢了：不写，再清除一次时一起删
      expect(existsSync(h.paths.runtimeDeleteMarker)).toBe(false)
      expect(h.memory.find('dataio.cleared')?.fields?.['runtime']).toBe(false)
      // 删不掉的文件要让用户看到：退出会把提示一起关掉，这时不退出
      expect(h.quits).toEqual([])
      expect(h.changed.at(-1)).toEqual(['all'])
      expect(h.busy).toEqual([true, false])
      expect(h.memory.find('dataio.clear-coach-incomplete')?.fields).toEqual({ removed: 2, failed: 1, error: 'EPERM' })
      expect(h.memory.find('dataio.cleared')?.fields?.['coachFailed']).toBe(1)
    })

    it.runIf(process.platform === 'darwin')('真实的不可变文件（uchg）：能删的删掉，留在隔离目录，报 clear/incomplete；去掉标记后再清一次成功、删运行时并退出', async () => {
      const h = harness()
      seedAll(h, { openSession: false })
      mkdirSync(h.paths.coachDir, { recursive: true, mode: 0o700 })
      const locked = join(h.paths.coachDir, 'locked.md')
      writeFileSync(locked, 'x')
      writeFileSync(join(h.paths.coachDir, 'notes.md'), SENTINEL)
      execFileSync('chflags', ['uchg', locked])
      let isolated = locked
      try {
        await expectRejected(h.handlers['data.clear'](allSteps), 'daybook/clear/incomplete', 'EPERM')
        // coach/ 本身已经空了，可以继续用；删不掉的在隔离目录里
        expect(readdirSync(h.paths.coachDir)).toEqual([])
        const dirs = readdirSync(h.home).filter(name => name.startsWith(`coach${CLEARING_INFIX}`))
        expect(dirs).toHaveLength(1)
        isolated = join(h.home, dirs[0] ?? '', 'locked.md')
        expect(readdirSync(dirname(isolated))).toEqual(['locked.md'])
        expect(h.memory.find('dataio.clear-coach-incomplete')?.fields).toEqual({ removed: 1, failed: 1, error: 'EPERM' })
        expect(filesContaining(h.home, SENTINEL)).toEqual([])
        expect(h.prefsResets).toBe(1)
        expect(existsSync(h.paths.runtimeDeleteMarker)).toBe(false)
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(h.quits).toEqual([])
      } finally {
        execFileSync('chflags', ['nouchg', isolated])
      }
      await h.handlers['data.clear'](allSteps)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(readdirSync(h.paths.coachDir)).toEqual([])
      // 上次留下的隔离目录这次一并扫掉；运行时这时才写待删标记
      expect(readdirSync(h.home).filter(name => name.startsWith(`coach${CLEARING_INFIX}`))).toEqual([])
      expect(existsSync(h.paths.runtimeDeleteMarker)).toBe(true)
      expect(h.quits).toEqual([{ kind: 'clear-runtime' }])
    })

    it.skipIf(process.platform === 'win32')('coach 本身挪不走（父目录只读，改名报 EACCES，里面的文件其实删得掉）：不退回按名字删，文件不动，如实报告', () => {
      const root = shortDir()
      const coach = join(root, 'coach')
      mkdirSync(coach, { mode: 0o700 })
      writeFileSync(join(coach, 'notes.md'), SENTINEL)
      chmodSync(root, 0o500)
      try {
        expect(clearWorkingDirectory(coach)).toEqual({ removed: 0, failed: 1, error: 'EACCES' })
        // coach 自己是 0700，退回按名字删的话这个文件已经没了
        expect(readFileSync(join(coach, 'notes.md'), 'utf8')).toBe(SENTINEL)
      } finally {
        chmodSync(root, 0o700)
      }
      expect(clearWorkingDirectory(coach)).toEqual({ removed: 1, failed: 0, error: null })
      expect(readdirSync(coach)).toEqual([])
    })

    it.skipIf(process.platform === 'win32')('子目录没有读权限（打不开）：不补权限，按删不掉报告；用户改好权限后再清一次成功', () => {
      const root = shortDir()
      const coach = join(root, 'coach')
      mkdirSync(join(coach, 'locked'), { recursive: true, mode: 0o700 })
      writeFileSync(join(coach, 'locked', 'notes.md'), SENTINEL)
      writeFileSync(join(coach, 'other.md'), 'x')
      chmodSync(join(coach, 'locked'), 0o000)
      let locked = join(coach, 'locked')
      try {
        expect(clearWorkingDirectory(coach)).toEqual({ removed: 1, failed: 1, error: 'EACCES' })
        expect(readdirSync(coach)).toEqual([])
        const dirs = readdirSync(root).filter(name => name.startsWith(`coach${CLEARING_INFIX}`))
        expect(dirs).toHaveLength(1)
        locked = join(root, dirs[0] ?? '', 'locked')
        expect(statSync(locked).mode & 0o777).toBe(0)
      } finally {
        chmodSync(locked, 0o700)
      }
      expect(clearWorkingDirectory(coach)).toEqual({ removed: 1, failed: 0, error: null })
      expect(readdirSync(root)).toEqual(['coach'])
    })

    // 这几条要建符号链接，Windows 上要额外权限
    describe.skipIf(process.platform === 'win32')('清除途中 coach 被别的进程换掉（Agent 的后台命令写得到它）', () => {
      /** coach 里有两个条目，排在后面的和外面的目录同名；按名字逐个删时后一个会解析到外面。 */
      function raceFixture(): { coach: string; outside: string; precious: string } {
        const root = shortDir()
        const coach = join(root, 'coach')
        const outside = join(root, 'outside')
        const precious = join(outside, 'important', 'nested', 'thesis.docx')
        mkdirSync(dirname(precious), { recursive: true })
        writeFileSync(precious, SENTINEL)
        writeFileSync(join(outside, 'keep.txt'), 'keep')
        mkdirSync(coach, { mode: 0o700 })
        writeFileSync(join(coach, 'a-first'), '')
        writeFileSync(join(coach, 'important'), '')
        return { coach, outside, precious }
      }

      /** 清空 coach、删掉它，在原路径放一个指向外面的链接（攻击进程做的就是这几步）。 */
      function swapForLink(coach: string, outside: string): void {
        for (const name of readdirSync(coach)) unlinkSync(join(coach, name))
        rmdirSync(coach)
        symlinkSync(outside, coach)
      }

      it('删完第一个条目后 coach 被换成链接：外面的同名目录还在，coach 最后是空的真目录', () => {
        const { coach, outside, precious } = raceFixture()

        // 钩子不看路径，第一次 rmSync 之后就换：实现要是按名字逐个删（路径里没有 .clearing-），后一个名字就解析到外面
        const result = interleave('rmSync', () => {
          swapForLink(coach, outside)
          return true
        }, () => clearWorkingDirectory(coach))

        expect(readFileSync(precious, 'utf8')).toBe(SENTINEL)
        expect(readdirSync(outside).sort()).toEqual(['important', 'keep.txt'])
        expect(lstatSync(coach).isDirectory()).toBe(true)
        expect(readdirSync(coach)).toEqual([])
        expect(readdirSync(dirname(coach)).filter(name => name.includes(CLEARING_INFIX))).toEqual([])
        expect(result).toMatchObject({ failed: 0, error: null })
      })

      it('刚挪走名字就被链接占了：再挪一次，建回真目录，外面不受影响', () => {
        const { coach, outside, precious } = raceFixture()

        const result = interleave('renameSync', (path) => {
          if (path !== coach) return false
          symlinkSync(outside, coach)
          return true
        }, () => clearWorkingDirectory(coach))

        expect(readFileSync(precious, 'utf8')).toBe(SENTINEL)
        expect(lstatSync(coach).isDirectory()).toBe(true)
        expect(readdirSync(coach)).toEqual([])
        expect(result).toMatchObject({ failed: 0, error: null })
      })

      it('删的时候又有文件写进 coach：再来一轮清掉；一直有人写时报告还剩多少，不说成清干净了', () => {
        const once = raceFixture()
        const result = interleave('rmSync', (path) => {
          if (!path.includes(CLEARING_INFIX)) return false
          writeFileSync(join(once.coach, 'late.md'), SENTINEL)
          return true
        }, () => clearWorkingDirectory(once.coach))
        expect(readdirSync(once.coach)).toEqual([])
        expect(result).toMatchObject({ failed: 0, error: null })

        const always = raceFixture()
        const stubborn = interleave('rmSync', (path) => {
          if (!path.includes(CLEARING_INFIX)) return false
          // 每删一轮都写回来：这里一直返回 false，钩子不摘
          writeFileSync(join(always.coach, 'late.md'), SENTINEL)
          return false
        }, () => clearWorkingDirectory(always.coach))
        expect(stubborn.failed).toBeGreaterThan(0)
        expect(stubborn.error).toBe('ENOTEMPTY')
      })

      // Linux 和 Windows 上还在运行的沙箱进程能改隔离目录内部：补权限打开目录的前后，都可能把它换成指向外面的链接
      it.each([
        ['打开之前', 'before'],
        ['打开之后', 'after'],
      ] as const)('只读目录在%s被换成链接：链接指向的目录和它的子目录权限都不变', (_label, when) => {
        const root = shortDir()
        const coach = join(root, 'coach')
        const outside = join(root, 'outside')
        mkdirSync(join(outside, 'sub'), { recursive: true })
        chmodSync(join(outside, 'sub'), 0o555)
        chmodSync(outside, 0o555)
        mkdirSync(join(coach, 'ro'), { recursive: true, mode: 0o700 })
        writeFileSync(join(coach, 'ro', 'x.md'), SENTINEL)
        chmodSync(join(coach, 'ro'), 0o555)
        let swapped = false

        try {
          const result = interleave('openSync', (path) => {
            // 第一次 rm 因为没有写权限失败之后，补权限时打开这个目录：这一刻把真目录挪开，原名字上放链接
            if (!path.includes(CLEARING_INFIX) || !path.endsWith('/ro')) return false
            // macOS 15 及更早的系统上，改名只读目录要先补写权限；挪开后还原，被测代码看到的权限不变
            chmodSync(path, 0o755)
            renameSync(path, `${path}.moved`)
            chmodSync(`${path}.moved`, 0o555)
            symlinkSync(outside, path)
            swapped = true
            return true
          }, () => clearWorkingDirectory(coach), when)

          expect(swapped).toBe(true)
          expect(statSync(outside).mode & 0o777).toBe(0o555)
          expect(statSync(join(outside, 'sub')).mode & 0o777).toBe(0o555)
          // 链接只删链接本身，挪开的真目录下一轮扫掉
          expect(result).toMatchObject({ failed: 0, error: null })
          expect(readdirSync(coach)).toEqual([])
          expect(readdirSync(root).filter(name => name.includes(CLEARING_INFIX))).toEqual([])
        } finally {
          chmodSync(join(outside, 'sub'), 0o700)
          chmodSync(outside, 0o700)
        }
      })

      it('上次留下的隔离目录这次一并清掉，coach 不在时也一样（也不建它）', () => {
        const root = shortDir()
        const coach = join(root, 'coach')
        const leftover = `${coach}${CLEARING_INFIX}deadbeef`
        mkdirSync(join(leftover, 'sub'), { recursive: true })
        writeFileSync(join(leftover, 'sub', 'notes.md'), SENTINEL)
        // 名字只是相似的目录不是隔离目录，不能动
        mkdirSync(`${coach}-other${CLEARING_INFIX}x`)

        expect(clearWorkingDirectory(coach)).toEqual({ removed: 1, failed: 0, error: null })

        expect(existsSync(coach)).toBe(false)
        expect(readdirSync(root)).toEqual([`coach-other${CLEARING_INFIX}x`])
      })
    })

    it('目录不存在时照常清除，也不建它', async () => {
      const h = harness()
      seedAll(h, { openSession: false })
      expect(existsSync(h.paths.coachDir)).toBe(false)
      await h.handlers['data.clear'](clearParams)
      expect(existsSync(h.paths.coachDir)).toBe(false)
      expect(h.changed.at(-1)).toEqual(['all'])
    })

    // Windows 上建符号链接要额外权限，这两条只在 macOS、Linux 上跑
    it.skipIf(process.platform === 'win32')('里面指向外面的符号链接只删链接本身，链接指向的文件和目录不受影响', async () => {
      const h = harness()
      const outside = join(h.root, 'outside')
      mkdirSync(join(outside, 'inner'), { recursive: true })
      writeFileSync(join(outside, 'keep.txt'), SENTINEL)
      writeFileSync(join(outside, 'inner', 'keep.txt'), SENTINEL)
      mkdirSync(join(h.paths.coachDir, 'sub'), { recursive: true, mode: 0o700 })
      symlinkSync(outside, join(h.paths.coachDir, 'link-dir'))
      symlinkSync(join(outside, 'keep.txt'), join(h.paths.coachDir, 'link-file'))
      symlinkSync(outside, join(h.paths.coachDir, 'sub', 'nested-link'))

      await h.handlers['data.clear'](clearParams)

      expect(readdirSync(h.paths.coachDir)).toEqual([])
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe(SENTINEL)
      expect(readFileSync(join(outside, 'inner', 'keep.txt'), 'utf8')).toBe(SENTINEL)
    })

    it.skipIf(process.platform === 'win32')('coach 本身被换成符号链接：只解开链接、建回空目录，不顺着它删到数据目录外面', async () => {
      const h = harness()
      const outside = join(h.root, 'outside')
      mkdirSync(join(outside, 'inner'), { recursive: true })
      writeFileSync(join(outside, 'keep.txt'), SENTINEL)
      writeFileSync(join(outside, 'inner', 'keep.txt'), SENTINEL)
      symlinkSync(outside, h.paths.coachDir)

      await h.handlers['data.clear'](clearParams)

      expect(lstatSync(h.paths.coachDir).isDirectory()).toBe(true)
      expect(readdirSync(h.paths.coachDir)).toEqual([])
      if (process.platform !== 'win32') expect(statSync(h.paths.coachDir).mode & 0o777).toBe(0o700)
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe(SENTINEL)
      expect(readFileSync(join(outside, 'inner', 'keep.txt'), 'utf8')).toBe(SENTINEL)
    })
  })

  it('偏好和运行时只在勾选时处理；勾了运行时先写待删标记，回复之后再按 runtime-delete 退出', async () => {
    const h = harness()
    seedAll(h, { openSession: false })
    await h.handlers['data.clear'](clearParams)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.prefsResets).toBe(0)
    expect(h.quits).toEqual([])
    expect(existsSync(join(h.paths.runtimeDir, RUNTIME_DELETE_MARKER))).toBe(false)

    await h.handlers['data.clear']({ ...clearParams, resetPrefs: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.prefsResets).toBe(1)
    expect(h.quits).toEqual([])
    expect(existsSync(join(h.paths.runtimeDir, RUNTIME_DELETE_MARKER))).toBe(false)

    const result = h.handlers['data.clear']({ ...clearParams, deleteRuntime: true })
    await result
    // 回复界面的时候还没有开始退出
    expect(h.quits).toEqual([])
    expect(existsSync(h.paths.runtimeDeleteMarker)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(h.paths.runtimeDeleteMarker).mode & 0o777).toBe(0o600)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.quits).toEqual([{ kind: 'clear-runtime' }])
    expect(h.prefsResets).toBe(1)
  })

  it('库清空之后某一步失败：如实报错（只带错误码），界面照常刷新', async () => {
    const h = harness()
    seedAll(h, { openSession: false })
    // backups 是个文件：列不出目录
    writeFileSync(h.paths.backupsDir, SENTINEL)
    await expectRejected(h.handlers['data.clear'](clearParams), 'daybook/internal', 'ENOTDIR')
    expect(rowCount(h.db ?? new DatabaseSync(':memory:'), 'projects')).toBe(0)
    expect(h.changed.at(-1)).toEqual(['all'])
    expect(h.busy).toEqual([true, false])
    // 互斥标记放开了，可以再试
    await expectRejected(h.handlers['data.clear'](clearParams), 'daybook/internal', 'ENOTDIR')
  })

  it('待删标记的文件名和 Host 的 RuntimeManager、小程序的路径表一致（5.2）', () => {
    expect(RUNTIME_DELETE_MARKER).toBe(DELETE_REQUEST_FILE)
    expect(basename(companionPaths('/x/.dsh/daybook').runtimeDeleteMarker)).toBe(RUNTIME_DELETE_MARKER)
  })

  it('库打不开时清除：删掉坏文件，按迁移建一个空库', async () => {
    const h = harness({ openDb: false })
    mkdirSync(h.paths.dbDir, { recursive: true })
    writeFileSync(h.paths.dbFile, `garbage ${SENTINEL}`)
    h.reopenDatabase(() => {})
    expect(h.db).toBeNull()
    await h.handlers['data.clear'](clearParams)
    expect(h.db).not.toBeNull()
    expect(h.dataError).toBeNull()
    expect(filesContaining(h.home, SENTINEL)).toEqual([])
  })

  it('清除残留的旧 socket：当前端点和还有人在用的留下，连不上的删掉', async () => {
    if (process.platform === 'win32') return
    // socket 路径有长度上限（macOS 104 字节），系统临时目录太深，换一个短的
    const root = shortDir()
    const runDir = join(root, 'run')
    mkdirSync(runDir)
    const hex = (n: number): string => n.toString(16).padStart(32, '0')
    const current = join(runDir, `s-${hex(1)}.sock`)
    const stale = join(runDir, `s-${hex(2)}.sock`)
    const xdg = join(root, 'xdg')
    const tmp = join(root, 'tmp')
    mkdirSync(xdg, { mode: 0o700 })
    mkdirSync(tmp, { mode: 0o700 })
    const staleXdg = join(xdg, `daybook-${hex(3)}.sock`)
    const liveXdg = join(xdg, `daybook-${hex(4)}.sock`)
    const staleTempDir = join(tmp, 'daybook-abc123')
    mkdirSync(staleTempDir, { mode: 0o700 })
    const staleTemp = join(staleTempDir, 's.sock')
    const servers: Server[] = []
    const listen = async (path: string): Promise<void> => {
      const server = createServer()
      servers.push(server)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => {
          server.off('error', reject)
          resolve()
        })
      })
    }
    try {
      await listen(current)
      await listen(liveXdg)
      for (const path of [stale, staleXdg, staleTemp]) await leaveStaleSocket(path)
      // 不是 socket 的同名文件不碰
      const notSocket = join(runDir, `s-${hex(5)}.sock`)
      writeFileSync(notSocket, '')

      const result = await removeStaleSockets({ runDir, current, platform: 'linux', tmpdir: tmp, xdgRuntimeDir: xdg, probeTimeoutMs: 1_000 })
      expect(result.removed).toBe(3)
      expect(existsSync(current)).toBe(true)
      expect(existsSync(liveXdg)).toBe(true)
      expect(existsSync(notSocket)).toBe(true)
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(staleXdg)).toBe(false)
      expect(existsSync(staleTempDir)).toBe(false)
    } finally {
      for (const server of servers) server.close()
    }
  })

  it('全量清除时经发现文件认出当前端点，只删残留的', async () => {
    if (process.platform === 'win32') return
    const root = shortDir()
    const h = harness({ parent: root, name: 'h' })
    mkdirSync(h.paths.runDir, { recursive: true })
    const current = join(h.paths.runDir, `s-${'1'.repeat(32)}.sock`)
    const stale = join(h.paths.runDir, `s-${'2'.repeat(32)}.sock`)
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(current, () => {
        resolve()
      })
    })
    let connections = 0
    server.on('connection', (socket) => {
      connections++
      socket.destroy()
    })
    try {
      await leaveStaleSocket(stale)
      writeFileSync(h.paths.discoveryFile, JSON.stringify({ version: 1, endpoint: current }))
      await h.handlers['data.clear']({ confirmWord: '清除', resetPrefs: false, deleteRuntime: false })
      expect(existsSync(current)).toBe(true)
      expect(existsSync(stale)).toBe(false)
      // 当前端点不去试连
      expect(connections).toBe(0)
      expect(h.memory.find('dataio.cleared')?.fields?.['sockets']).toBe(1)
    } finally {
      server.close()
    }
  })

  it('socket 的命名规则和 endpoint.ts 生成的一致', () => {
    if (process.platform === 'win32') return
    const root = shortDir()
    const inRun = createEndpoint({ runDir: join(root, 'run'), platform: 'darwin', uid: null })
    expect(basename(inRun.path)).toMatch(SOCKET_NAMES.run)
    const xdg = join(root, 'xdg')
    mkdirSync(xdg, { mode: 0o700 })
    const inXdg = createEndpoint({ runDir: join(root, 'run'), platform: 'linux', xdgRuntimeDir: xdg })
    expect(dirname(inXdg.path)).toBe(xdg)
    expect(basename(inXdg.path)).toMatch(SOCKET_NAMES.xdg)
    const tmp = join(root, 'tmp')
    mkdirSync(tmp, { mode: 0o700 })
    const longRun = join(root, 'x'.repeat(100), 'run')
    const fallback = createEndpoint({ runDir: longRun, platform: 'darwin', tmpdir: tmp })
    expect(fallback.tempDir).not.toBeNull()
    expect(basename(fallback.tempDir ?? '')).toMatch(SOCKET_NAMES.tempDir)
    expect(basename(fallback.path)).toBe(SOCKET_NAMES.tempSocket)
  })
})

describe('小件', () => {
  it('JSON 语法错误的说明只有偏移量，不带内容', () => {
    const outcome = parseExportBytes(Buffer.from(`{"a": ${SENTINEL}}`))
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.detail).toMatch(/^json( at \d+)?$/)
    expect(JSON.stringify(outcome)).not.toContain(SENTINEL)
    expect(jsonFailureDetail(new SyntaxError(`Unexpected token 's', "${SENTINEL}" is not valid JSON at position 7`))).toBe('json at 7')
    expect(jsonFailureDetail(new SyntaxError('Unexpected end of JSON input'))).toBe('json')
  })

  it('校验说明只留已知的名字和行号：校验器自己的位置原样，多出来的键换成记号，后面的段一律不要', () => {
    // 校验器给出的各种位置（字段、数组元素、条数、完整性、文件头）原样保留
    for (const detail of [
      'format', 'formatVersion', 'exportedAt', 'data', 'counts', 'data.entries', 'counts.entries', 'tasks[1].status',
      'reviews[0].projectIds[2]', 'scopeMemory[3].excluded[0]', 'entries[0].taskId', 'tasks[2].id duplicate',
      'entries[4].clientRequestId duplicate', 'workSessions[1].status more than one open session', '(root)',
    ]) {
      expect(contentFreeDetail(detail), detail).toBe(detail)
    }
    // 多出来的键（文件头、data 下、行里）：第一个不认识的段换成记号，后面的段（键名里的点）和附加说明都不要
    expect(contentFreeDetail(SENTINEL)).toBe(UNKNOWN_KEY)
    expect(contentFreeDetail('data.Q3 layoff list: Alice, Bob')).toBe(`data.${UNKNOWN_KEY}`)
    expect(contentFreeDetail('projects[0].salary of Carol is 250k')).toBe(`projects[0].${UNKNOWN_KEY}`)
    expect(contentFreeDetail('projects[0].salary.status')).toBe(`projects[0].${UNKNOWN_KEY}`)
    expect(contentFreeDetail('projects[0].x[1]')).toBe(`projects[0].${UNKNOWN_KEY}`)
    expect(contentFreeDetail('tasks[0].secret duplicate')).toBe(`tasks[0].${UNKNOWN_KEY}`)
    expect(contentFreeDetail('data.')).toBe(`data.${UNKNOWN_KEY}`)
    expect(contentFreeDetail('__proto__')).toBe(UNKNOWN_KEY)
    // 下标只认数字
    expect(contentFreeDetail('tasks[x].status')).toBe(UNKNOWN_KEY)
    // 长度有上限
    const long = contentFreeDetail(Array.from({ length: 40 }, () => 'tasks[123456789012]').join('.'))
    expect(long.length).toBe(MAX_DETAIL_CHARS)
  })

  it('校验说明认得的字段名和导出、恢复用的对应表一致（漏了的字段会被当成多出来的键）', () => {
    for (const table of EXPORT_TABLES) expect([...EXPORT_FIELD_NAMES[table]].sort(), table).toEqual(exportFields(table).sort())
    expect(Object.keys(EXPORT_FIELD_NAMES).sort()).toEqual([...EXPORT_TABLES].sort())
    // 每张表的每个字段名都被放行
    for (const table of EXPORT_TABLES) {
      for (const field of exportFields(table)) expect(contentFreeDetail(`${table}[0].${field}`)).toBe(`${table}[0].${field}`)
    }
  })

  it('备份文件名：UTC 时间，不含冒号；撞名时换一个随机部分', () => {
    expect(backupStamp(Date.UTC(2026, 10, 11, 1, 2, 3, 456))).toBe('20261111T010203Z')
    const dir = harness().paths.home
    mkdirSync(dir, { recursive: true })
    const names = ['0000aaaa', '0000aaaa', '0000bbbb']
    const first = join(dir, `${BACKUP_PREFIX}20261111T010203Z-0000aaaa.db`)
    writeFileSync(first, '')
    const path = newBackupPath(dir, Date.UTC(2026, 10, 11, 1, 2, 3), () => names.shift() ?? 'ffffffff')
    expect(basename(path)).toBe(`${BACKUP_PREFIX}20261111T010203Z-0000bbbb.db`)
  })

  it('删除库文件时先删 -wal、-shm，最后删主文件', () => {
    expect(databaseFiles('/d/daybook.db')).toEqual(['/d/daybook.db-wal', '/d/daybook.db-shm', '/d/daybook.db-journal', '/d/daybook.db'])
  })

  it('工作线程入口默认在主进程包的目录下', () => {
    const h = harness()
    expect(dataIoEnv(defaultsOf(h)).workerFile).toBe(join(h.appDir, DATAIO_WORKER_FILE))
    expect(dataIoEnv(h).workerFile).toBe(h.workerFile)
  })

  it('Electron 对话框的适配：取消返回 null，保存默认放在文稿目录', async () => {
    const saves: unknown[] = []
    const dialogs = electronDialogs({
      showSaveDialog: (options) => {
        saves.push(options)
        return Promise.resolve({ canceled: false, filePath: '/docs/x.json' })
      },
      showOpenDialog: () => Promise.resolve({ canceled: true, filePaths: [] }),
      defaultDir: () => '/docs',
    })
    expect(await dialogs.saveFile({ title: 't', message: 'm', defaultName: 'x.json', filters: [] })).toBe('/docs/x.json')
    expect(saves).toEqual([{ title: 't', message: 'm', defaultPath: join('/docs', 'x.json'), filters: [], properties: ['createDirectory', 'showOverwriteConfirmation'] }])
    expect(await dialogs.openFile({ title: 't', filters: [] })).toBeNull()
    const cancelled = electronDialogs({
      showSaveDialog: () => Promise.resolve({ canceled: true, filePath: '' }),
      showOpenDialog: () => Promise.resolve({ canceled: false, filePaths: ['/a.json', '/b.json'] }),
      defaultDir: () => '/docs',
    })
    expect(await cancelled.saveFile({ title: 't', message: 'm', defaultName: 'x.json', filters: [] })).toBeNull()
    expect(await cancelled.openFile({ title: 't', filters: [] })).toBe('/a.json')
  })

  it('探测 socket：没有文件算残留', async () => {
    expect(await probeSocket(join(harness().root, 'none.sock'), 500)).toBe('stale')
  })
})

/** 让一个进程在 path 上 listen 后被强制结束：socket 文件留下、没有人在听（正常关闭时 libuv 会删掉它）。 */
async function leaveStaleSocket(path: string): Promise<void> {
  const script = 'require("net").createServer().listen(process.argv[1], () => process.stdout.write("ready"))'
  const child = spawn(process.execPath, ['-e', script, path], { stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => {})
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', () => {
      resolve()
    })
    child.on('exit', () => {
      reject(new Error('listener exited early'))
    })
  })
  child.kill('SIGKILL')
  await new Promise<void>((resolve) => {
    child.on('exit', () => {
      resolve()
    })
  })
}

/** 不带单测专用项（工作线程入口、上限）的主程序接口，看默认值。 */
function defaultsOf(h: DataIoHarness): DataIoShell {
  return {
    paths: h.paths,
    logger: h.logger,
    appVersion: h.appVersion,
    appDir: h.appDir,
    now: () => h.now(),
    timeZone: () => h.timeZone(),
    locale: () => h.locale(),
    database: () => h.database(),
    reopenDatabase: (between) => {
      h.reopenDatabase(between)
    },
    setBusy: (busy) => {
      h.setBusy(busy)
    },
    dataChanged: (kinds) => {
      h.dataChanged(kinds)
    },
    reconcileNeeded: (info) => {
      h.reconcileNeeded(info)
    },
    resetPrefs: () => {
      h.resetPrefs()
    },
    resetCaptureDraft: () => {
      h.resetCaptureDraft()
    },
    clearWebStorage: () => h.clearWebStorage(),
    requestQuit: request => h.requestQuit(request),
    dialogs: h.dialogs,
  }
}
