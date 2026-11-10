// 导出、恢复与全量清除（design-spec 11、5.2；需求 S-04、S-05、T-05；验收 AT-25、AT-26、AT-30；testing-plan 第 3、3.2 节）。
// 真实的临时库、真实的工作线程（Node 直接跑 TypeScript 源文件），主程序那一侧用 harness.ts 里照约定实现的 DataIoShell。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { threadId } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { DELETE_REQUEST_FILE } from '../../../src/companion/runtime.ts'
import { confirmWordFor, DATAIO_WORKER_FILE, dataIoEnv, electronDialogs, type DataIoShell } from '../../../src/app/main/dataio-wiring.ts'
import { BACKUP_PREFIX, exportFields, readExportData, RUNTIME_DELETE_MARKER } from '../../../src/app/main/domain/dataio.ts'
import { backupStamp, databaseFiles, newBackupPath } from '../../../src/app/main/domain/dataio/files.ts'
import {
  contentFreeDetail, EXPORT_FIELD_NAMES, jsonFailureDetail, MAX_DETAIL_CHARS, parseExportBytes, UNKNOWN_KEY,
} from '../../../src/app/main/domain/dataio/parse.ts'
import { probeSocket, removeStaleSockets, SOCKET_NAMES } from '../../../src/app/main/domain/dataio/sockets.ts'
import { createEndpoint } from '../../../src/app/main/endpoint.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import {
  checkExportFile, EXPORT_FORMAT, EXPORT_TABLES, makeExportFile, type ExportData, type ExportFile,
} from '../../../src/shared/export-format.ts'
import { tUi } from '../../../src/shared/i18n/ui.ts'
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

const BUSINESS_TABLES = [
  'projects', 'tasks', 'time_blocks', 'time_block_changes', 'work_sessions', 'session_intervals', 'session_corrections', 'entries',
  'search_index', 'search_map', 'conversations', 'conversation_returned_ids', 'reviews', 'review_versions', 'plans', 'plan_versions',
  'proposals', 'scope_memory',
]

/** 恢复之后应当和原数据完全一样，除了恢复规则改写的两处：对话停止共享、未结束的会话待核对。 */
function expectedAfterRestore(data: ExportData): ExportData {
  return {
    ...data,
    conversations: data.conversations.map(row => ({ ...row, sharing: false })),
    workSessions: data.workSessions.map(row => (row.status === 'ended' ? row : { ...row, reconcilePending: true })),
  }
}

describe('导出（S-04、AT-25）', () => {
  it('写出 0600 的导出文件：同目录临时文件改名而来，内容是全部业务表，对话框上写明可能含敏感内容', async () => {
    const h = harness()
    seedAll(h)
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

    const source = harness()
    seedAll(source)
    const file = join(source.root, 'export.json')
    await exportTo(source, file)
    const target = harness({ workerFile: bundled })
    expect((await restoreFrom(target, file)).restored).toBe(true)
    expect(snapshot(target)).toEqual(expectedAfterRestore(snapshot(source)))
    expect(target.memory.find('dataio.restored')?.fields?.['thread']).not.toBe(threadId)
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
    const file = join(source.root, 'export.json')
    await exportTo(source, file)

    const h = harness()
    seedAll(h)
    await restoreFrom(h, file)
    mkdirSync(h.paths.draftsDir, { recursive: true })
    writeFileSync(h.paths.captureDraftFile, JSON.stringify({ version: 1, text: SENTINEL, target: null, clientRequestId: 'cap_x', updatedAt: 0 }))
    writeFileSync(join(h.paths.draftsDir, 'capture.json.123.abcdef.tmp'), SENTINEL)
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
    expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(1)
    expect(db.prepare("SELECT value FROM meta WHERE key = 'max_app_version'").get()?.['value']).toBe('0.1.0')
    expect(readdirSync(h.paths.backupsDir)).toEqual([])
    expect(readdirSync(h.paths.draftsDir)).toEqual([])
    expect(h.draftResets).toBe(1)
    expect(h.changed.at(-1)).toEqual(['all'])
    expect(h.busy.slice(-2)).toEqual([true, false])
    // 应用外的导出文件不受影响
    expect(readFileSync(file, 'utf8')).toContain(SENTINEL)
    // 清除后照常可用
    expect(h.s.projects.create({ name: '新的开始' }).project.name).toBe('新的开始')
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
    expect(h.quits).toEqual([{ kind: 'host', reason: 'runtime-delete' }])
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
    requestQuit: request => h.requestQuit(request),
    dialogs: h.dialogs,
  }
}
