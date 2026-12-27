// 导出、恢复与全量清除接进主进程（design-spec 11、7.1、5.2，需求 S-04、S-05、T-05）：经 companion-harness 起真实的 Companion，
// 真实的临时库、真实的工作线程（直接跑 TypeScript 源文件），对话框换成 FakePlatform 里排好的回答。
// 领域部分（文件格式、校验、备份、清除的每一步）在 tests/app/domain/dataio.spec.ts 里测过；这里测主程序这一侧：
// 方法表接上了、选文件的对话框、重开数据库（DataIoShell 的约定）、忙碌标记到 Host 和发现文件、偏好与小窗草稿的重置、
// 清除后退出删运行时，换库之后 AI 链路和复盘、规划照常回答，以及换库时在途和结束了的生成不把旧数据带过来
// （库正常打开时的恢复也换一次连接；生成任务取消、丢掉）。

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { OpenDialogOptions } from 'electron'
import { afterEach, describe, expect, it } from 'vitest'
import { wireAi } from '../../../src/app/main/ai-wiring.ts'
import type { CompanionExtensionHost } from '../../../src/app/main/companion.ts'
import { electronDialogs, wireDataIoInto } from '../../../src/app/main/dataio-wiring.ts'
import { readDiscovery } from '../../../src/app/main/discovery.ts'
import { BACKUP_PREFIX } from '../../../src/app/main/domain/dataio.ts'
import { createGenExtension } from '../../../src/app/main/gen-wiring.ts'
import { defaultPrefs } from '../../../src/app/main/prefs.ts'
import type { CaptureState, DataInfo, GenerationJobView, GenerationProgress } from '../../../src/shared/app-api.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { EXPORT_FORMAT, type ExportFile } from '../../../src/shared/export-format.ts'
import { tUi } from '../../../src/shared/i18n/ui.ts'
import type { AppState, AppToHostRequests } from '../../../src/shared/protocol.ts'
import type {
  AppStatus, ConversationDetail, Entry, EntryView, MaterialPreview, Note, PlanSummary, Prefs, Project, ProposalView, ReconcileInfo,
  ReviewSummary,
  SearchResult, Task, TaskDetail, TaskListItem,
} from '../../../src/shared/types.ts'
import { DataIoHarness } from '../domain/dataio/harness.ts'
import { seedAll, type Seeded } from '../domain/dataio/seed.ts'
import { startCompanion, type Harness, type HarnessOptions } from './infra/companion-harness.ts'
import { GATED_RESTORE_WORKER, RESTORE_WORKER, restoreGate } from './infra/dataio.ts'
import type { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('dataio-wiring')
const running: Harness[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
})

const SENTINEL = 'sentinel-dataio-wiring-5d2c'
const CLEAR = { confirmWord: '清除', resetPrefs: false, deleteRuntime: false }

interface StartOptions extends Omit<HarnessOptions, 'wire'> {
  /** 数据目录名（同一个测试里起第二个小程序时换一个）。 */
  name?: string
  /** 同时接上 AI 链路和复盘、规划（入口 index.ts 里的 wireAi、wireGen）。 */
  ai?: boolean
  /** 恢复用的工作线程入口；默认是真正的 worker.ts。 */
  workerFile?: string
}

/** 按入口 index.ts 的顺序起一个小程序：先接线（wireAi 等、wireDataIoInto），再 start。 */
async function start(options: StartOptions = {}): Promise<Harness> {
  const { name = 'daybook', ai = false, workerFile = RESTORE_WORKER, ...rest } = options
  const root = tempDir()
  // 清除残留 socket 时只查测试自己的临时目录，不碰这台机器上真的 $TMPDIR、$XDG_RUNTIME_DIR
  const sockets = join(root, 'sockets')
  mkdirSync(sockets, { recursive: true, mode: 0o700 })
  const harness = await startCompanion(join(root, name), {
    ...rest,
    wire: (companion) => {
      if (ai) {
        wireAi(companion)
        companion.extend(host => createGenExtension(host, { chooseSavePath: () => Promise.resolve(null) }))
      }
      wireDataIoInto(companion, { workerFile, testing: { sockets: { tmpdir: sockets, xdgRuntimeDir: '' } } })
    },
  })
  running.push(harness)
  return harness
}

async function seed(harness: Harness): Promise<{ project: Project; task: Task; entry: Entry }> {
  const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文实验', intent: '弄清评价标准' })
  const task = await harness.ok<Task>('tasks.create', { title: '实现最小对照', projectId: project.id })
  const entry = await harness.ok<Entry>('entries.create', { body: `试了 batch=8 不收敛 ${SENTINEL}`, target: { kind: 'task', id: task.id } })
  return { project, task, entry }
}

/** 导出到 file（保存对话框选了它）。 */
async function exportTo(harness: Harness, file: string): Promise<ExportFile> {
  harness.platform.saveAnswers.push(file)
  await expect(harness.ok('data.export')).resolves.toEqual({ path: file })
  return JSON.parse(readFileSync(file, 'utf8')) as ExportFile
}

/** 从 file 恢复（打开对话框选了它）。 */
async function restoreFrom(harness: Harness, file: string): Promise<{ restored: boolean; backupPath: string | null }> {
  harness.platform.openAnswers.push(file)
  return await harness.ok('data.restore')
}

/** 一份每张业务表都有行的导出文件（行动建议、对话记录、复盘、规划都在里面），由 dataio 单测的环境写出。 */
async function seededExport(file: string, openSession: boolean): Promise<Seeded> {
  const source = new DataIoHarness()
  try {
    const seeded = seedAll(source, { openSession })
    source.dialogs.savePath = file
    await source.handlers['data.export']({})
    return seeded
  } finally {
    source.close()
  }
}

function lastStatus(harness: Harness): AppStatus {
  return harness.platform.window('main').sentOf('app.status').at(-1) as AppStatus
}

/**
 * 全部项目的名称，按名称排序。打开新库时会建默认项目「生活」（V0.1.5），测试时钟固定，它和测试建的项目 created_at 相同，
 * 列表里的先后取决于随机 ID，所以按名称排。
 */
async function projectNames(harness: Harness): Promise<string[]> {
  return (await harness.ok<Project[]>('projects.list', { includeArchived: true })).map(project => project.name).sort()
}

/** Host 收到的 app.state 里 busy 的变化（相邻相同的合并成一个）。 */
function busyTimeline(host: FakeHost): boolean[] {
  const timeline: boolean[] = []
  for (const state of host.notificationsOf('app.state') as AppState[]) {
    if (timeline.at(-1) !== state.busy) timeline.push(state.busy)
  }
  return timeline
}

function discoveryBusy(harness: Harness): boolean | null {
  const read = readDiscovery(harness.paths.discoveryFile)
  return read.ok ? (read.discovery.busy ?? null) : null
}

/** dir 下（递归）原始字节里含有 text 的普通文件。 */
function filesContaining(dir: string, text: string): string[] {
  const found: string[] = []
  const needle = Buffer.from(text, 'utf8')
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const path = join(dir, name)
    if (lstatSync(path).isFile() && readFileSync(path).includes(needle)) found.push(path)
  }
  return found
}

function rowsOf(file: string, sql: string): unknown[] {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare(sql).all().map(row => row['value'])
  } finally {
    db.close()
  }
}

/** 当前连接是不是 db（直接比引用：expect 的 toBe 不等时会深比较，去读已关闭连接的属性而抛错）。 */
function sameConnection(harness: Harness, db: DatabaseSync | null): boolean {
  return harness.companion.dataIoShell().database() === db
}

/** 复盘的生成请求：一个项目的全部材料。 */
function reviewRequest(projectId: string): Record<string, unknown> {
  return { scope: { kind: 'project', projectId }, exclusions: [], excludeTypes: [], truncate: false }
}

/** 规划的生成请求：明天（种子数据的「今天」是 2026-11-11）上午一个时段，只排 taskId。 */
function planRequest(taskId: string): Record<string, unknown> {
  const day = '2026-11-12'
  return {
    request: {
      horizon: 'day',
      startDate: day,
      windows: [{ date: day, start: '09:00', end: '12:00' }],
      taskIds: [taskId],
      includeEntries: false,
      exclusions: [],
      truncate: false,
    },
  }
}

/** 一份能解析、引用也对得上的复盘输出（引用 entryId）：落库的那一步没被挡住，就会存成一份复盘。 */
function reviewOutput(entryId: string): string {
  const output = {
    goal: { text: '弄清评价标准', missing: false },
    facts: [{ text: '试过 batch=8 不收敛', sources: [entryId] }],
    practices: [],
    explanations: [],
    questions: [],
    nextSteps: [{ text: '换一个学习率再跑' }],
    statsQuoted: [],
  }
  return ['```json', JSON.stringify(output), '```', ''].join('\n')
}

type GenStartResult = AppToHostRequests['gen.start']['result']

interface HostGeneration {
  /** 收到的 gen.start（jobId）。 */
  started: string[]
  /** 收到的 gen.cancel（jobId）。 */
  cancelled: string[]
  /** hold 时放行还没回复的 gen.start。 */
  accept: () => void
}

/** Host 一侧的生成：gen.start 立即接受（hold 时等测试放行，任务在这之前停在 starting），gen.cancel 记下来。 */
function serveGeneration(host: FakeHost, hold = false): HostGeneration {
  const waiting: Array<() => void> = []
  const generation: HostGeneration = {
    started: [],
    cancelled: [],
    accept: () => {
      for (const release of waiting.splice(0)) release()
    },
  }
  host.handle('gen.start', (params) => {
    generation.started.push(params.jobId)
    const accepted: GenStartResult = { accepted: true, model: null }
    if (!hold) return accepted
    return new Promise<GenStartResult>((resolve) => {
      waiting.push(() => {
        resolve(accepted)
      })
    })
  })
  host.handle('gen.cancel', (params) => {
    generation.cancelled.push(params.jobId)
    return {}
  })
  return generation
}

/** 小程序按顺序处理同一条连接上的帧：ping 的回复回来时，之前发的 gen.event 已经交给生成任务、处理完了。 */
async function settle(host: FakeHost): Promise<void> {
  await host.peer.request('ping', {})
}

/** 推给主窗口的某个任务的 gen.progress。 */
function progressOf(harness: Harness, jobId: string): GenerationProgress[] {
  return (harness.platform.window('main').sentOf('gen.progress') as GenerationProgress[]).filter(event => event.jobId === jobId)
}

describe('方法表接上了', () => {
  it('data.export、data.restore、data.clear 不再回「还没实现」；不合格的参数照样拒绝', async () => {
    const harness = await start()
    const db = harness.companion.dataIoShell().database()
    await expect(harness.ok('data.export')).resolves.toEqual({ path: null })
    await expect(harness.ok('data.restore')).resolves.toEqual({ restored: false, backupPath: null })
    // 取消了打开对话框：没有恢复，连接也不换
    expect(sameConnection(harness, db)).toBe(true)
    await expect(harness.call('data.clear', { confirmWord: '清除' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
    await expect(harness.call('data.export', { path: '/tmp/x.json' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
    // 这三个方法只有主窗口能调
    await expect(harness.call('data.export', {}, 'capture')).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } })
  })
})

describe('导出（S-04、11.1）', () => {
  it('写到保存对话框选的位置（0600）：全部业务数据，对话框写明可能含敏感内容；导出期间忙碌标记推给 Host，结束后关掉', async () => {
    const harness = await start()
    const host = await harness.connect()
    const { project, task, entry } = await seed(harness)
    // 项目笔记（V0.1.5）经 IPC 写入，和别的业务表一起导出
    const note = await harness.ok<Note>('notes.create', { projectId: project.id, title: '实验记录', body: '- 第一轮' })
    const file = join(tempDir(), 'export.json')
    const exported = await exportTo(harness, file)
    expect(exported.data.notes).toEqual([note])
    expect(exported).toMatchObject({ format: EXPORT_FORMAT, formatVersion: 1, timeZone: 'Asia/Shanghai', appVersion: '0.1.0' })
    // 启动时建好的默认项目「生活」（V0.1.5）也导出了，文件头记着它的 ID
    const lifeId = exported.data.projects.find(row => row.name === '生活')?.id
    expect(lifeId).toBeDefined()
    expect(exported.routineProjectId).toBe(lifeId)
    expect(exported.data.projects.map(row => row.id).sort()).toEqual([project.id, lifeId].sort())
    expect(exported.data.tasks.map(row => row.id)).toEqual([task.id])
    expect(exported.data.entries.map(row => row.id)).toEqual([entry.id])
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(harness.platform.saveDialogs.map(dialog => dialog.request)).toEqual([{
      title: tUi('zh', 'settings.data.export'),
      message: tUi('zh', 'settings.data.exportNotice'),
      defaultName: 'daybook-export-2026-11-11.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    }])
    await waitUntil(() => busyTimeline(host).length === 3)
    expect(busyTimeline(host)).toEqual([false, true, false])
    expect(discoveryBusy(harness)).toBe(false)
  })

  it('取消保存对话框：什么都不写，也不置忙碌', async () => {
    const harness = await start()
    const host = await harness.connect()
    await seed(harness)
    await expect(harness.ok('data.export')).resolves.toEqual({ path: null })
    expect(harness.platform.saveDialogs).toHaveLength(1)
    // 连上后的第一条 app.state 经 socket 异步到达
    await waitUntil(() => busyTimeline(host).length > 0)
    expect(busyTimeline(host)).toEqual([false])
  })
})

describe('选文件的对话框', () => {
  it('主窗口可见时挂在主窗口上；主窗口隐藏时不带父窗口，先把应用带到前台', async () => {
    const harness = await start()
    const { platform } = harness
    const steals = (): number => platform.appCalls.filter(call => call === 'focusSteal').length
    const before = steals()
    await harness.ok('data.export')
    expect(platform.saveDialogs[0]?.parent).toBeNull()
    expect(steals()).toBe(before + 1)

    const main = platform.window('main')
    platform.activate()
    await waitUntil(() => main.visible)
    const shown = steals()
    await harness.ok('data.restore')
    expect(platform.openDialogs[0]?.parent).toBe(main)
    expect(platform.openDialogs[0]?.request).toEqual({ title: tUi('zh', 'settings.data.restore.title'), filters: [{ name: 'JSON', extensions: ['json'] }] })
    expect(steals()).toBe(shown)
  })

  it('Electron 的打开对话框同样从「文稿」目录开始，只选一个文件', async () => {
    const opens: OpenDialogOptions[] = []
    const dialogs = electronDialogs({
      showSaveDialog: () => Promise.resolve({ canceled: true, filePath: '' }),
      showOpenDialog: (options) => {
        opens.push(options)
        return Promise.resolve({ canceled: false, filePaths: ['/docs/a.json'] })
      },
      defaultDir: () => '/docs',
    })
    await expect(dialogs.openFile({ title: 't', filters: [] })).resolves.toBe('/docs/a.json')
    expect(opens).toEqual([{ title: 't', defaultPath: '/docs', filters: [], properties: ['openFile'] }])
  })
})

describe('恢复（S-04、11.2）', () => {
  it('恢复刚导出的文件：数据回到导出时的样子，回复里是恢复前的备份（含导出之后的改动），界面收到 data.changed', async () => {
    const harness = await start()
    const { project, task } = await seed(harness)
    const file = join(tempDir(), 'export.json')
    await exportTo(harness, file)
    await harness.ok('projects.create', { name: '导出之后才建的项目' })
    await harness.ok('tasks.update', { id: task.id, title: '导出之后改的名字' })
    const main = harness.platform.window('main')
    const changes = main.sentOf('data.changed').length
    const db = harness.companion.dataIoShell().database()

    const result = await restoreFrom(harness, file)
    expect(result.restored).toBe(true)
    // 在原来的连接上整体替换之后关库重开了一次：挂在旧连接上的服务写不进恢复出来的数据（见下面「换库时的生成」）
    expect(sameConnection(harness, db)).toBe(false)
    expect(db?.isOpen).toBe(false)
    const backupPath = result.backupPath ?? ''
    expect(dirname(backupPath)).toBe(harness.paths.backupsDir)
    expect(basename(backupPath).startsWith(BACKUP_PREFIX)).toBe(true)
    expect(rowsOf(backupPath, 'SELECT name AS value FROM projects ORDER BY name')).toEqual(['导出之后才建的项目', '生活', '论文实验'])
    // 文件头带着「生活」的 ID：恢复后沿用文件里的那个，不再多建一个
    expect(await projectNames(harness)).toEqual(['生活', project.name])
    expect((await harness.ok<TaskDetail>('tasks.detail', { id: task.id })).item.task.title).toBe('实现最小对照')
    expect(main.sentOf('data.changed').slice(changes)).toContainEqual({ kinds: ['all'] })
    await expect(harness.ok<DataInfo>('data.info')).resolves.toMatchObject({ backupCount: 1 })
    // 全文索引按恢复后的数据重建
    const found = await harness.ok<SearchResult>('search.query', { text: SENTINEL, includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
    expect(found.hits).toHaveLength(1)
  })

  it('解析在工作线程里进行：期间 app.state 和发现文件都是 busy，主进程照常回答别的调用，恢复和清除不能同时做；结束后关掉', async () => {
    const harness = await start({ workerFile: GATED_RESTORE_WORKER })
    const host = await harness.connect()
    await seed(harness)
    const file = join(tempDir(), 'export.json')
    await exportTo(harness, file)
    await waitUntil(() => busyTimeline(host).length === 3)

    harness.platform.openAnswers.push(file)
    const restoring = harness.call('data.restore')
    await waitUntil(() => busyTimeline(host).length === 4)
    expect(busyTimeline(host).at(-1)).toBe(true)
    expect(discoveryBusy(harness)).toBe(true)
    // 事件循环没有被大文件卡住：路径 A 照常
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
    await harness.ok('projects.create', { name: '恢复进行中建的项目' })
    await expect(harness.call('data.clear', CLEAR)).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'busy' } })
    await expect(harness.call('data.restore')).resolves.toEqual({ ok: false, error: { code: 'daybook/restore/failed', detail: 'busy' } })
    // 恢复进行中导出：导出先结束，不能把恢复的忙碌标记关掉
    harness.platform.saveAnswers.push(join(tempDir(), 'during.json'))
    await harness.ok('data.export')
    expect(discoveryBusy(harness)).toBe(true)

    writeFileSync(restoreGate(file), '')
    await expect(restoring).resolves.toMatchObject({ ok: true, value: { restored: true } })
    await waitUntil(() => busyTimeline(host).length === 5)
    expect(busyTimeline(host)).toEqual([false, true, false, true, false])
    expect(discoveryBusy(harness)).toBe(false)
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
  })

  it('文件不合格：拒绝、当前数据不动、不留备份，忙碌标记照样关掉', async () => {
    const harness = await start()
    const host = await harness.connect()
    await seed(harness)
    const file = join(tempDir(), 'broken.json')
    writeFileSync(file, `{"format":"${EXPORT_FORMAT}","formatVersion":1,"data":`)
    harness.platform.openAnswers.push(file)
    const db = harness.companion.dataIoShell().database()
    const result = await harness.call('data.restore')
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error.code).toMatch(/^daybook\/restore\//)
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
    // 数据没换，连接也不换（在途的生成照常结束）
    expect(sameConnection(harness, db)).toBe(true)
    expect(existsSync(harness.paths.backupsDir) ? readdirSync(harness.paths.backupsDir) : []).toEqual([])
    await waitUntil(() => busyTimeline(host).length === 3)
    expect(discoveryBusy(harness)).toBe(false)
  })

  it('文件里有未结束的会话：恢复后置为待核对，主窗口打开核对对话框（11.2 第 4 步、9.7）', async () => {
    const harness = await start()
    const file = join(tempDir(), 'seeded.json')
    const seeded = await seededExport(file, true)
    await restoreFrom(harness, file)
    const main = harness.platform.window('main')
    await waitUntil(() => main.sentOf('reconcile.needed').length > 0)
    const [info] = main.sentOf('reconcile.needed') as ReconcileInfo[]
    expect(info?.session.id).toBe(seeded.openSession)
    expect(info?.session.reconcilePending).toBe(true)
    await waitUntil(() => main.visible)
  })

  it('库打不开时从导出文件恢复：换上恢复出来的库，dataError 清掉并推给界面，打不开的原文件原样挪进备份目录（7.1、红线 1）', async () => {
    const first = await start({ name: 'first' })
    await seed(first)
    const file = join(tempDir(), 'export.json')
    await exportTo(first, file)
    await first.close()

    const broken = 'this is not a sqlite database at all, just text'.repeat(200)
    const harness = await start({
      name: 'second',
      ai: true,
      before: (paths) => {
        mkdirSync(paths.dbDir, { recursive: true })
        writeFileSync(paths.dbFile, broken)
      },
    })
    expect((await harness.ok<AppStatus>('app.status')).dataError).toMatchObject({ code: 'daybook/db/unavailable' })
    await expect(harness.call('proposals.count')).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })

    const result = await restoreFrom(harness, file)
    expect(result.restored).toBe(true)
    const backupPath = result.backupPath ?? ''
    expect(dirname(backupPath)).toBe(harness.paths.backupsDir)
    expect(readFileSync(backupPath, 'utf8')).toBe(broken)
    expect((await harness.ok<AppStatus>('app.status')).dataError).toBeNull()
    expect(lastStatus(harness).dataError).toBeNull()
    // 换上的新库里只有文件里的「生活」，没有再建一个
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
    // AI 链路在换上的库上建好了服务
    await expect(harness.ok('proposals.count')).resolves.toEqual({ pending: 0 })
  })
})

describe('全量清除（S-05、T-05、11.3）', () => {
  it('确认词在主进程核对（中文界面「清除」）；清空业务表、恢复前的备份和小窗草稿，界面收到 data.changed，偏好不动', async () => {
    const harness = await start()
    await seed(harness)
    const file = join(tempDir(), 'export.json')
    await exportTo(harness, file)
    await restoreFrom(harness, file)
    await expect(harness.ok<DataInfo>('data.info')).resolves.toMatchObject({ backupCount: 1 })

    await expect(harness.call('data.clear', { ...CLEAR, confirmWord: 'DELETE' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'daybook/clear/confirm-mismatch' } })
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])

    const main = harness.platform.window('main')
    const changes = main.sentOf('data.changed').length
    await expect(harness.ok('data.clear', { ...CLEAR, confirmWord: ' 清除 ' })).resolves.toEqual({})
    // 清除换的是空库：只剩打开时重新建的默认项目「生活」
    expect(await projectNames(harness)).toEqual(['生活'])
    await expect(harness.ok<TaskListItem[]>('tasks.list', { includeDone: true, includeArchived: true })).resolves.toEqual([])
    await expect(harness.ok<EntryView[]>('entries.inbox')).resolves.toEqual([])
    const found = await harness.ok<SearchResult>('search.query', { text: SENTINEL, includeInbox: true, includeArchived: true, limit: 50, offset: 0 })
    expect(found.hits).toEqual([])
    await expect(harness.ok<DataInfo>('data.info')).resolves.toMatchObject({ backupCount: 0 })
    expect(main.sentOf('data.changed').slice(changes)).toContainEqual({ kinds: ['all'] })
    expect(filesContaining(harness.home, SENTINEL)).toEqual([])
    expect((await harness.ok<Prefs>('prefs.get')).autostartAsked).toBe(true)
    expect(existsSync(harness.paths.runtimeDeleteMarker)).toBe(false)
    expect(harness.platform.exits).toEqual([])
    // 导出、恢复、清除一路下来，日志里只有事件、错误码和数量，没有内容和路径（第 14 节）
    expect(harness.logger.dump()).not.toContain(SENTINEL)
    expect(harness.logger.dump()).not.toContain(file)
    // 清空后的新库照常可写
    await seed(harness)
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
  })

  it('英文界面的确认词是 DELETE（和界面同一个文案键）', async () => {
    const harness = await start({ prefs: { locale: 'en' } })
    await seed(harness)
    await expect(harness.call('data.clear', CLEAR)).resolves.toMatchObject({ ok: false, error: { code: 'daybook/clear/confirm-mismatch' } })
    await expect(harness.ok('data.clear', { ...CLEAR, confirmWord: 'DELETE' })).resolves.toEqual({})
    // 默认项目按英文界面叫 Life
    expect(await projectNames(harness)).toEqual(['Life'])
  })

  it('清除之前的小窗草稿不会回来：内存里换成空草稿和新键，晚到的旧键草稿被拒，小窗界面重新加载', async () => {
    const harness = await start()
    const before = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    await harness.ok('capture.saveDraft', { text: `${SENTINEL} 草稿`, target: null, clientRequestId: before.draft.clientRequestId }, 'capture')
    expect(readFileSync(harness.paths.captureDraftFile, 'utf8')).toContain(SENTINEL)
    const capture = harness.platform.window('capture')
    expect(capture.calls).not.toContain('reload')

    await harness.ok('data.clear', CLEAR)
    expect(existsSync(harness.paths.captureDraftFile)).toBe(false)
    // 小窗界面里留着的输入也要清掉：重新加载，就绪之后读到的是空草稿和新键
    expect(capture.calls).toContain('reload')
    await harness.ready('capture')
    const after = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    expect(after.draft.text).toBe('')
    expect(after.draft.clientRequestId).not.toBe(before.draft.clientRequestId)
    // 清除之前发出、晚到的草稿带着旧键：拒绝，不写回文件
    await expect(harness.call('capture.saveDraft', { text: `${SENTINEL} 晚到`, target: null, clientRequestId: before.draft.clientRequestId }, 'capture'))
      .resolves.toMatchObject({ ok: false, error: { code: 'daybook/entry/request-reused' } })
    expect(existsSync(harness.paths.captureDraftFile)).toBe(false)
    expect(filesContaining(harness.home, SENTINEL)).toEqual([])
    expect(harness.logger.dump()).not.toContain(SENTINEL)
    // 新键照常写草稿
    await harness.ok('capture.saveDraft', { text: '清除之后的新草稿', target: null, clientRequestId: after.draft.clientRequestId }, 'capture')
    expect(readFileSync(harness.paths.captureDraftFile, 'utf8')).toContain('清除之后的新草稿')
  })

  it('勾了「同时重置小程序偏好」：偏好回到默认值并写盘，注销开机自启，快捷键按默认组合重新登记，外观跟着变', async () => {
    const harness = await start()
    await harness.ok('prefs.update', { patch: { autostart: true, theme: 'dark', weekStart: 0, shortcuts: { capture: 'Control+Alt+J', main: 'Control+Alt+M' } } })
    expect([...harness.platform.shortcuts.registered.keys()]).toContain('Control+Alt+J')
    expect(lastStatus(harness).appearance.theme).toBe('dark')

    await harness.ok('data.clear', { ...CLEAR, resetPrefs: true })
    expect(await harness.ok<Prefs>('prefs.get')).toEqual(defaultPrefs())
    expect(JSON.parse(readFileSync(harness.paths.prefsFile, 'utf8'))).toEqual(defaultPrefs())
    expect(harness.platform.autostartCalls.at(-1)).toMatchObject({ enabled: false })
    expect([...harness.platform.shortcuts.registered.keys()].sort()).toEqual(['Control+Alt+M', 'Control+Alt+N', 'Control+Alt+O'])
    expect(lastStatus(harness).appearance.theme).toBe('light')
    expect(harness.logger.find('prefs.reset')?.fields).toEqual({ autostart: true })
  })

  it('重置偏好后模型选择回到默认并推给界面；再选回同一个照样推', async () => {
    const harness = await start()
    await harness.connect({ profile: 'web' })
    await waitUntil(() => lastStatus(harness).models !== null)
    const pick = { use: 'talk', pick: { model: { provider: 'kimi', model: 'k3', name: 'Kimi K3' }, effort: null } }
    await harness.ok('models.pick', pick)
    expect(lastStatus(harness).models?.talk.picked).toBe(true)
    await harness.ok('data.clear', { ...CLEAR, resetPrefs: true })
    expect(lastStatus(harness).models?.talk.picked).toBe(false)
    await harness.ok('models.pick', pick)
    expect(lastStatus(harness).models?.talk.picked).toBe(true)
  })

  it('注销开机自启失败只记日志，清除照常完成', async () => {
    const harness = await start()
    harness.platform.autostartResult = { ok: false, error: { code: 'daybook/autostart/failed', detail: 'denied' } }
    await expect(harness.ok('data.clear', { ...CLEAR, resetPrefs: true })).resolves.toEqual({})
    expect(harness.logger.find('autostart.disable-failed')?.fields).toEqual({ code: 'daybook/autostart/failed' })
    expect((await harness.ok<Prefs>('prefs.get')).autostart).toBe(false)
  })

  it('勾了「同时删除运行时」：先回复界面，再写待删标记、向 Host 发 bye runtime-delete 后退出，不重启（5.2）', async () => {
    const harness = await start()
    const host = await harness.connect()
    await expect(harness.ok('data.clear', { ...CLEAR, deleteRuntime: true })).resolves.toEqual({})
    expect(harness.platform.exits).toEqual([])
    expect(await host.waitForNotification('bye')).toEqual({ reason: 'runtime-delete' })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.exits).toEqual([0])
    expect(existsSync(harness.paths.runtimeDeleteMarker)).toBe(true)
    expect(harness.platform.relaunches).toEqual([])
  })
})

describe('换库之后 AI 链路和复盘、规划照常回答', () => {
  it('恢复带建议、对话、复盘、规划的文件后都读得到；清除之后全空，新库上材料预览照常', async () => {
    const harness = await start({ ai: true })
    const file = join(tempDir(), 'seeded.json')
    const seeded = await seededExport(file, false)
    await expect(harness.ok('proposals.count')).resolves.toEqual({ pending: 0 })

    await restoreFrom(harness, file)
    // 文件里两条待确认的建议，规划产生的那条在规划页里处理，不算进待确认数（proposals.ts 的 pendingCount）
    await expect(harness.ok('proposals.count')).resolves.toEqual({ pending: 1 })
    const pending = await harness.ok<ProposalView[]>('proposals.list', { tab: 'pending' })
    expect(pending.map(view => view.proposal.id)).toEqual([seeded.proposals[1]])
    expect(lastStatus(harness).pendingProposals).toBe(1)
    expect((await harness.ok<ConversationDetail>('conversations.get', { id: seeded.conversation })).summary.sharing).toBe(false)
    expect((await harness.ok<ReviewSummary[]>('reviews.list', {})).map(review => review.id)).toEqual([seeded.review])
    expect((await harness.ok<PlanSummary[]>('plans.list')).map(plan => plan.id)).toEqual([seeded.plan])

    await harness.ok('data.clear', CLEAR)
    await expect(harness.ok('proposals.count')).resolves.toEqual({ pending: 0 })
    expect(lastStatus(harness).pendingProposals).toBe(0)
    await expect(harness.call('conversations.get', { id: seeded.conversation })).resolves.toMatchObject({ ok: false })
    await expect(harness.ok('reviews.list', {})).resolves.toEqual([])
    await expect(harness.ok('plans.list')).resolves.toEqual([])
    const { task } = await seed(harness)
    const preview = await harness.ok<MaterialPreview>('materials.preview', {
      scope: { kind: 'task', taskId: task.id },
      exclusions: [],
      excludeTypes: [],
      truncate: false,
    })
    expect(preview.scopeLabel).toContain('实现最小对照')
  })
})

describe('换库时的生成：恢复是全量替换（S-04），清除连 AI 历史一起清掉（AT-30）', () => {
  it('库正常打开时恢复：Host 还没接受的复盘生成也取消，迟到的原文没有留下', async () => {
    const harness = await start({ ai: true })
    const host = await harness.connect()
    const generation = serveGeneration(host, true)
    const { project, entry } = await seed(harness)
    const file = join(tempDir(), 'export.json')
    expect((await exportTo(harness, file)).data.reviews).toEqual([])

    // Host 还没回复 gen.start：任务停在 starting，gen.jobs 里看不到它，恢复也要丢掉这次生成。
    const generating = harness.call('reviews.generate', reviewRequest(project.id))
    await waitUntil(() => generation.started.length === 1)
    await expect(restoreFrom(harness, file)).resolves.toMatchObject({ restored: true })
    await expect(harness.ok('reviews.list', {})).resolves.toEqual([])

    const jobId = generation.started[0]!
    generation.accept()
    const started = await generating
    // Host 不理会取消，照样发来原来的材料。
    host.peer.notify('gen.event', { jobId, type: 'delta', text: SENTINEL })
    host.peer.notify('gen.event', { jobId, type: 'done', text: reviewOutput(entry.id), usage: null, model: null })
    await settle(host)
    await expect(harness.ok('reviews.list', {})).resolves.toEqual([])
    await expect(harness.ok('gen.jobs')).resolves.toEqual([])
    expect(progressOf(harness, jobId)).toEqual([])
    expect(generation.cancelled).toEqual([jobId])
    expect(started).toEqual({ ok: false, error: { code: 'daybook/llm/cancelled' } })
  })

  it('库正常打开时恢复：进行中的生成取消（请 Host 停下，界面收到「已取消」），gen.jobs 里没有它，之后到达的结果丢掉', async () => {
    const harness = await start({ ai: true })
    const host = await harness.connect()
    const generation = serveGeneration(host)
    const { project, entry } = await seed(harness)
    const file = join(tempDir(), 'export.json')
    await exportTo(harness, file)
    const { jobId } = await harness.ok<{ jobId: string }>('reviews.generate', reviewRequest(project.id))
    host.peer.notify('gen.event', { jobId, type: 'delta', text: `写到一半 ${SENTINEL}` })
    await settle(host)
    expect(await harness.ok<GenerationJobView[]>('gen.jobs')).toMatchObject([{ jobId, state: 'streaming' }])

    await restoreFrom(harness, file)
    await expect(harness.ok('gen.jobs')).resolves.toEqual([])
    expect(progressOf(harness, jobId).at(-1)).toEqual({ jobId, kind: 'review', state: 'cancelled' })
    await waitUntil(() => generation.cancelled.length === 1)
    expect(generation.cancelled).toEqual([jobId])
    // 界面最后收到的是「数据整体换了」，排在「已取消」之后（和清除一样先换库、后通知）
    const sent = harness.platform.window('main').sent
    const cancelledAt = sent.findIndex(item => item.event === 'gen.progress' && (item.payload as GenerationProgress).state === 'cancelled')
    const replacedAt = sent.findLastIndex(item => item.event === 'data.changed' && (item.payload as { kinds: string[] }).kinds.includes('all'))
    expect(cancelledAt).toBeGreaterThan(-1)
    expect(replacedAt).toBeGreaterThan(cancelledAt)

    // Host 没理会取消，照样把结果发来
    const events = progressOf(harness, jobId).length
    host.peer.notify('gen.event', { jobId, type: 'done', text: reviewOutput(entry.id), usage: null, model: null })
    await settle(host)
    await expect(harness.ok('reviews.list', {})).resolves.toEqual([])
    await expect(harness.ok('gen.jobs')).resolves.toEqual([])
    expect(progressOf(harness, jobId)).toHaveLength(events)
    expect(harness.logger.dump()).not.toContain(SENTINEL)
  })

  it('全量清除：进行中的复盘、规划生成取消，结束了还没看过的连同模型原文丢掉；之后到达的结果不再出现', async () => {
    const harness = await start({ ai: true })
    const host = await harness.connect()
    const generation = serveGeneration(host)
    const { project, task } = await seed(harness)
    // 结束了还没看过：模型没按格式写，原文留在任务里等用户看
    const first = await harness.ok<{ jobId: string }>('reviews.generate', reviewRequest(project.id))
    host.peer.notify('gen.event', { jobId: first.jobId, type: 'done', text: `没按格式写 ${SENTINEL}`, usage: null, model: null })
    // 进行中：已经推来一段
    const second = await harness.ok<{ jobId: string }>('reviews.generate', reviewRequest(project.id))
    host.peer.notify('gen.event', { jobId: second.jobId, type: 'delta', text: `写到一半 ${SENTINEL}` })
    const plan = await harness.ok<{ jobId: string }>('plans.generate', planRequest(task.id))
    host.peer.notify('gen.event', { jobId: plan.jobId, type: 'delta', text: `规划写到一半 ${SENTINEL}` })
    await settle(host)
    const before = await harness.ok<GenerationJobView[]>('gen.jobs')
    expect(before.map(job => [job.jobId, job.state])).toEqual([[plan.jobId, 'streaming'], [second.jobId, 'streaming'], [first.jobId, 'parse-failed']])
    expect(JSON.stringify(before)).toContain(SENTINEL)

    await harness.ok('data.clear', CLEAR)
    await expect(harness.ok('gen.jobs')).resolves.toEqual([])
    expect(progressOf(harness, second.jobId).at(-1)).toEqual({ jobId: second.jobId, kind: 'review', state: 'cancelled' })
    expect(progressOf(harness, plan.jobId).at(-1)).toEqual({ jobId: plan.jobId, kind: 'plan', state: 'cancelled' })
    await waitUntil(() => generation.cancelled.length === 2)
    expect([...generation.cancelled].sort()).toEqual([second.jobId, plan.jobId].sort())
    const sent = harness.platform.window('main').sent
    const cancelledAt = sent.findLastIndex(item => item.event === 'gen.progress' && (item.payload as GenerationProgress).state === 'cancelled')
    const replacedAt = sent.findLastIndex(item => item.event === 'data.changed' && (item.payload as { kinds: string[] }).kinds.includes('all'))
    expect(replacedAt).toBeGreaterThan(cancelledAt)

    const events = progressOf(harness, second.jobId).length + progressOf(harness, plan.jobId).length
    host.peer.notify('gen.event', { jobId: second.jobId, type: 'done', text: `写完了 ${SENTINEL}`, usage: null, model: null })
    host.peer.notify('gen.event', { jobId: plan.jobId, type: 'done', text: `规划写完了 ${SENTINEL}`, usage: null, model: null })
    await settle(host)
    await expect(harness.ok('gen.jobs')).resolves.toEqual([])
    expect(progressOf(harness, second.jobId).length + progressOf(harness, plan.jobId).length).toBe(events)
    await expect(harness.ok('reviews.list', {})).resolves.toEqual([])
    await expect(harness.ok('plans.list')).resolves.toEqual([])
    expect(filesContaining(harness.home, SENTINEL)).toEqual([])
    expect(harness.logger.dump()).not.toContain(SENTINEL)
  })

  it('库正常打开时恢复：恢复出来的 starting 对话照样经过启动收尾（有 dsh 会话的标为结果不明，10.3 第 7 步）', async () => {
    const harness = await start({ ai: true })
    const file = join(tempDir(), 'seeded.json')
    const seeded = await seededExport(file, false)
    const exported = JSON.parse(readFileSync(file, 'utf8')) as ExportFile
    const row = exported.data.conversations.find(item => item.id === seeded.conversation)
    if (row === undefined) throw new Error('seeded conversation missing')
    expect(row.dshSessionId).not.toBeNull()
    row.status = 'starting'
    writeFileSync(file, JSON.stringify(exported))

    await expect(restoreFrom(harness, file)).resolves.toMatchObject({ restored: true })
    // 没修好时：恢复没有换连接，扩展的 databaseOpened 不再跑，它一直停在 starting
    expect((await harness.ok<ConversationDetail>('conversations.get', { id: seeded.conversation })).summary.status).toBe('unknown')
  })
})

describe('重开数据库（DataIoShell.reopenDatabase 的约定）', () => {
  it('关闭 → between → 按迁移重开：between 期间领域方法报数据库不可用；扩展的 databaseOpened 再跑一遍、拿到新库；数据还在', async () => {
    const harness = await start()
    await seed(harness)
    const opened: Array<DatabaseSync | undefined> = []
    harness.companion.extend((host: CompanionExtensionHost) => ({
      databaseOpened: () => {
        opened.push(host.data()?.context.db)
      },
    }))
    expect(opened).toHaveLength(1)
    const shell = harness.companion.dataIoShell()
    const before = shell.database()
    expect(before).toBe(opened[0])

    const during: Array<Promise<unknown>> = []
    shell.reopenDatabase(() => {
      expect(shell.database()).toBeNull()
      during.push(harness.companion.dispatch('projects.list', {}, 'main'))
    })
    expect(during).toHaveLength(1)
    await expect(during[0]).resolves.toEqual({ ok: false, error: { code: 'daybook/db/unavailable' } })
    expect(before?.isOpen).toBe(false)
    expect(opened).toHaveLength(2)
    // 坑：not.toBe 在两边不同时还会做一遍深比较（找 toStrictEqual 的提示），会去读已关闭连接的 isTransaction 而抛错，所以直接比引用
    expect(opened[1] === before).toBe(false)
    expect(opened[1]?.isOpen).toBe(true)
    expect(shell.database()).toBe(opened[1])
    expect(await projectNames(harness)).toEqual(['生活', '论文实验'])
  })

  it('between 抛错时照样重开，再把它的错误抛出', async () => {
    const harness = await start()
    const shell = harness.companion.dataIoShell()
    expect(() => {
      shell.reopenDatabase(() => {
        throw new Error('between failed')
      })
    }).toThrow('between failed')
    expect(shell.database()?.isOpen).toBe(true)
    // 启动时建的「生活」还是那一个，重开不再多建
    expect(await projectNames(harness)).toEqual(['生活'])
  })

  it('重开失败时 dataError 写明原因并推给界面；下一次重开成功时清掉', async () => {
    const harness = await start()
    const shell = harness.companion.dataIoShell()
    const { dbFile } = harness.paths
    shell.reopenDatabase(() => {
      for (const suffix of ['-wal', '-shm']) rmSync(`${dbFile}${suffix}`, { force: true })
      writeFileSync(dbFile, 'this is not a sqlite database at all, just text'.repeat(200))
    })
    expect(shell.database()).toBeNull()
    expect(lastStatus(harness).dataError).toMatchObject({ code: 'daybook/db/unavailable' })
    await expect(harness.call('projects.list', {})).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })

    shell.reopenDatabase(() => {
      rmSync(dbFile, { force: true })
    })
    expect(lastStatus(harness).dataError).toBeNull()
    // 删掉库文件后重开的是空库，只有重新建的「生活」
    expect(await projectNames(harness)).toEqual(['生活'])
  })

  it('正在退出时拒绝：报 daybook/internal quitting，between 不执行，库保持关闭', async () => {
    const harness = await start()
    const shell = harness.companion.dataIoShell()
    await harness.companion.requestQuit({ kind: 'shutdown' })
    let ran = false
    let caught: unknown = null
    try {
      shell.reopenDatabase(() => {
        ran = true
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DaybookError)
    expect(caught).toMatchObject({ code: 'daybook/internal', detail: 'quitting' })
    expect(ran).toBe(false)
    expect(shell.database()).toBeNull()
  })
})
