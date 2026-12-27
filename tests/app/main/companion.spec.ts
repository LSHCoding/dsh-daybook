// 主进程组装的集成测试：真实的 socket 服务、双向认证、数据库和领域服务，Electron 换成 FakePlatform。
// 覆盖 design-spec 5.4–5.8（启动、发现文件、退出与重启、关机与用户退出的判定、bye 的原因）、9.1–9.3（窗口、Dock、快捷键、菜单栏）、
// 9.6–9.7（小窗归属、会话核对）、第 6 节的 Host 请求、冒烟模式与端到端命令（第 13 节）。
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../../../src/app/main/channels.ts'
import { relaunchArgs } from '../../../src/app/main/companion.ts'
import { readDiscovery } from '../../../src/app/main/discovery.ts'
import { createDomain } from '../../../src/app/main/domain/index.ts'
import { openDatabase, SCHEMA_VERSION } from '../../../src/app/main/store/db.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import type { AppResult, CaptureState } from '../../../src/shared/app-api.ts'
import type { AppState, SmokeReport } from '../../../src/shared/protocol.ts'
import { SEARCH_QUERY_MAX_LENGTH } from '../../../src/shared/limits.ts'
import type { RulesInfo } from '../../../src/shared/talk.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import type { AppStatus, Prefs, Project, SearchResult, Task, WorkSession } from '../../../src/shared/types.ts'
import { startCompanion, START_TIME, type Harness, type HarnessOptions } from './infra/companion-harness.ts'
import type { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('companion')
const running: Harness[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
})

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await startCompanion(join(tempDir(), 'daybook'), options)
  running.push(harness)
  return harness
}

async function seedTask(harness: Harness): Promise<{ project: Project; task: Task }> {
  const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文实验' })
  const task = await harness.ok<Task>('tasks.create', { title: '实现最小对照', projectId: project.id })
  return { project, task }
}

function lastStatus(harness: Harness): AppStatus {
  return harness.platform.window('main').sentOf('app.status').at(-1) as AppStatus
}

describe('启动', () => {
  it('发现文件写明数据目录、安装副本和运行时目录；两个窗口建好但隐藏；菜单栏、快捷键、应用菜单就绪；Dock 收起', async () => {
    const harness = await start()
    const read = readDiscovery(harness.paths.discoveryFile)
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.discovery).toMatchObject({
      pid: process.pid,
      appVersion: '0.1.0',
      dataDir: harness.home,
      appDir: join(harness.home, 'app', '0.1.0-aaaaaaaaaaaa'),
      runtimeDir: join(harness.home, 'runtime', '44.10.2-darwin-arm64'),
      busy: false,
    })
    const { platform } = harness
    expect(platform.windows.map(window => [window.kind, window.visible])).toEqual([['main', false], ['capture', false]])
    expect(platform.window('capture').bounds.width).toBe(560)
    expect([...platform.shortcuts.registered.keys()]).toEqual(['Control+Alt+N', 'Control+Alt+M', 'Control+Alt+O'])
    expect(platform.menus.at(-1)).toMatchObject({ quit: '退出 daybook', edit: '编辑', window: '窗口' })
    await waitUntil(() => platform.tray.models.length > 0)
    expect(platform.tray.last).toMatchObject({ icon: 'idle', attention: false })
    await waitUntil(() => platform.dock?.calls.includes('hide') === true)
    expect(platform.window('main').sentOf('app.status').length).toBeGreaterThan(0)
  })

  it('第一次启动（还没问过开机自启）：显示主窗口，界面就绪后收到 autostart.ask（5.6、D31）', async () => {
    const harness = await start({ prefs: { autostartAsked: false }, load: false })
    const main = harness.platform.window('main')
    await waitUntil(() => main.visible)
    expect(main.focused).toBe(true)
    expect(main.sentOf('autostart.ask')).toEqual([])
    // 页面加载完还不算就绪：界面挂载、订阅事件之前送过去的事件会被预加载脚本丢掉，等界面第一次经桥调用再送。
    main.load()
    expect(main.sentOf('autostart.ask')).toEqual([])
    await harness.ready('main')
    expect(main.sentOf('autostart.ask')).toEqual([{}])
    expect(main.sentOf('app.status')).toHaveLength(1)
    expect(harness.platform.dock?.calls).not.toContain('hide')
  })

  it('启动时有未结束的会话：置为待核对，主窗口打开核对对话框（9.7、A-01 验收）', async () => {
    const harness = await start({
      load: false,
      before: (paths) => {
        const db = openDatabase(paths.dbFile)
        const { services } = createDomain({ db, now: () => START_TIME - 3_600_000, tz: () => 'Asia/Shanghai', emit: () => {}, log: { info() {}, warn() {}, error() {} } })
        const project = services.projects.create({ name: '论文实验' }).project
        const task = services.tasks.create({ title: '实现最小对照', projectId: project.id })
        services.sessions.start({ taskId: task.id })
        db.close()
      },
    })
    const main = harness.platform.window('main')
    await waitUntil(() => main.visible)
    await harness.ready('main')
    const [info] = main.sentOf('reconcile.needed') as Array<{ reason: string; taskTitle: string; session: WorkSession }>
    expect(info).toMatchObject({ reason: 'startup', taskTitle: '实现最小对照' })
    expect(info?.session.reconcilePending).toBe(true)
  })

  it('数据库打不开：照常运行，状态里写明原因，领域方法和保存报同样的错误（7.1）', async () => {
    const harness = await start({
      before: (paths) => {
        mkdirSync(paths.dbDir, { recursive: true })
        writeFileSync(paths.dbFile, 'this is not a sqlite database at all, just text'.repeat(200))
      },
    })
    const status = await harness.ok<AppStatus>('app.status')
    expect(status.dataError).toMatchObject({ code: 'daybook/db/unavailable' })
    await expect(harness.call('projects.list')).resolves.toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
    const { draft } = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    await expect(harness.call('capture.saveDraft', { text: '离线也能写', target: null, clientRequestId: draft.clientRequestId }, 'capture'))
      .resolves.toMatchObject({ ok: true })
    expect(readFileSync(harness.paths.dbFile, 'utf8')).toContain('this is not a sqlite database')
    await waitUntil(() => harness.platform.tray.last?.attention === true)
  })
})

describe('与 Host 的连接', () => {
  it('Host 连上后收到 app.state（快捷键注册状态、profile）；界面收到 app.status 的连接状态', async () => {
    const harness = await start()
    const host = await harness.connect({ profile: 'web' })
    const state = await host.waitForNotification('app.state') as AppState
    expect(state.shortcuts.map(shortcut => [shortcut.command, shortcut.registered])).toEqual([['capture', true], ['main', true], ['compose', true]])
    expect(state.hosts).toEqual([{ profile: 'web', hostVersion: '0.1.0', active: true }])
    await waitUntil(() => lastStatus(harness).connection === 'connected')
    expect(lastStatus(harness).hosts.map(view => view.profile)).toEqual(['web'])
  })

  it('dsh 正常退出只显示「dsh 未运行」；认证失败才是「连接异常」，菜单栏进入需要注意（需求覆盖审查 7）', async () => {
    const harness = await start()
    const host = await harness.connect()
    await host.bye('shutdown')
    await waitUntil(() => lastStatus(harness).connection === 'offline')
    await waitUntil(() => harness.platform.tray.last?.attention === false)
    const read = readDiscovery(harness.paths.discoveryFile)
    if (!read.ok) throw new Error('no discovery')
    const token = readFileSync(harness.paths.tokenFile, 'utf8').trim()
    const { FakeHost } = await import('./infra/fake-host.ts')
    await expect(FakeHost.connect({ endpoint: read.discovery.endpoint, token, corruptHostProof: true })).rejects.toBeInstanceOf(RpcError)
    await waitUntil(() => lastStatus(harness).connection === 'error')
    await waitUntil(() => harness.platform.tray.last?.attention === true)
  })

  it('ui.show：capture 显示小窗；main 带页面时显示主窗口并导航；页面形状不对时拒绝', async () => {
    const harness = await start()
    const host = await harness.connect()
    const { platform } = harness
    await host.peer.request('ui.show', { target: 'capture' })
    expect(platform.window('capture').visible).toBe(true)
    expect(platform.window('capture').sentOf('capture.shown').length).toBe(1)
    await host.peer.request('ui.show', { target: 'main', page: { name: 'settings' } })
    await waitUntil(() => platform.window('main').visible)
    expect(platform.window('main').sentOf('ui.navigate')).toContainEqual({ page: { name: 'settings' } })
    expect(platform.window('capture').userClose()).toBe(true)
    await waitUntil(() => platform.dock?.calls.at(-1) === 'show')
    const error = await host.peer.request('ui.show', { target: 'main', page: { name: 'settings', extra: 1 } as never }).catch((e: unknown) => e)
    expect(error).toMatchObject({ info: { code: 'daybook/invalid-params' } })
  })

  it('tool.*、scope.summary、conversation.bindSession 暂时回 daybook/host/unavailable', async () => {
    const harness = await start()
    const host = await harness.connect()
    await expect(host.peer.request('scope.summary', { sessionId: 's', sessionChain: ['s'] })).rejects.toMatchObject({ info: { code: 'daybook/host/unavailable' } })
    await expect(host.peer.request('tool.materials', { sessionId: 's', sessionChain: [], callId: 'c', args: {} }))
      .rejects.toMatchObject({ info: { code: 'daybook/host/unavailable' } })
    await expect(host.peer.request('ping', {})).resolves.toEqual({})
  })

  it('两个 Host：都收到 app.state；界面切换发送目标只影响选定的那个，记进偏好；打开 dsh 发给选定的 Host', async () => {
    const harness = await start()
    const web = await harness.connect({ profile: 'web' })
    const desktop = await harness.connect({ profile: 'desktop', desktop: true })
    await waitUntil(() => lastStatus(harness).hosts.length === 2)
    for (const host of [web, desktop]) await waitUntil(() => host.notificationsOf('app.state').some(state => (state as AppState).hosts.length === 2))
    expect(lastStatus(harness).activeHostId).toBe(web.hostId)
    const opened: string[] = []
    web.handle('dsh.open', () => {
      opened.push('web')
      return { open: 'dsh://open', navigated: false }
    })
    desktop.handle('dsh.open', () => {
      opened.push('desktop')
      return { open: null, navigated: true }
    })
    await expect(harness.ok('app.openDsh', { target: 'app' })).resolves.toEqual({ opened: true, navigated: false })
    expect(harness.platform.opened).toEqual(['dsh://open'])
    await harness.ok('app.selectHost', { hostId: desktop.hostId })
    expect((await harness.ok<Prefs>('prefs.get')).preferredProfile).toBe('desktop')
    await expect(harness.ok('app.openDsh', { target: 'plugin-page' })).resolves.toEqual({ opened: true, navigated: true })
    expect(opened).toEqual(['web', 'desktop'])
    await expect(harness.call('app.selectHost', { hostId: 'host-nope' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/host/target-offline' } })
    // prefs.update 不收发送目标（只能经 app.selectHost 改）。
    await expect(harness.call('prefs.update', { patch: { preferredProfile: 'web' } })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
  })

  it('选模型：两个窗口都能读清单、改选择；记在当前发送目标的 profile 下，状态推给两个窗口，写进偏好', async () => {
    const harness = await start()
    const pick = { model: { provider: 'kimi', model: 'k3', name: 'Kimi K3' }, effort: 'low' }
    for (const method of ['models.list', 'models.pick']) {
      await expect(harness.call(method, method === 'models.list' ? {} : { use: 'talk', pick })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/host/offline' } })
    }
    const web = await harness.connect({ profile: 'web' })
    const catalog = {
      options: [{ provider: 'kimi', model: 'k3', providerName: 'Kimi', name: 'Kimi K3', efforts: [{ id: 'low', name: 'Low' }] }],
      fallback: null,
    }
    web.peer.notify('host.state', {
      materialBudget: 8_000, appearance: { locale: 'zh', theme: 'light' }, model: { available: true, name: 'flash' }, catalog, pagesOnline: 0, agent: { available: true },
    })
    await waitUntil(() => lastStatus(harness).models?.talk.name === 'flash')
    const none = { model: null, effort: null }
    await expect(harness.ok('models.list', {}, 'capture')).resolves.toEqual({ ...catalog, picks: { talk: none, gen: none } })
    await expect(harness.ok('models.pick', { use: 'talk', pick }, 'capture')).resolves.toEqual({})
    for (const kind of ['main', 'capture'] as const) {
      expect((harness.platform.window(kind).sentOf('app.status').at(-1) as AppStatus).models).toEqual({
        talk: { name: 'Kimi K3', picked: true, gone: false, effort: { id: 'low', name: 'Low' } },
        gen: { name: 'flash', picked: false, gone: false, effort: null },
      })
    }
    expect(JSON.parse(readFileSync(harness.paths.prefsFile, 'utf8'))).toMatchObject({ models: { web: { talk: pick } } })
    // 不在清单里的也存：清单可能刚好过期，界面标成用不了了
    await harness.ok('models.pick', { use: 'gen', pick: { model: { provider: 'glm', model: 'g5', name: 'GLM 5' }, effort: null } })
    expect(lastStatus(harness).models?.gen).toMatchObject({ name: 'GLM 5', gone: true })
    const desktop = await harness.connect({ profile: 'desktop' })
    await harness.ok('app.selectHost', { hostId: desktop.hostId })
    expect(lastStatus(harness).models?.talk.picked).toBe(false)
    for (const bad of [
      {}, { use: 'coach', pick }, { use: 'talk', pick: { model: null } }, { use: 'talk', pick: { model: null, effort: '' } }, { use: 'talk', pick, profile: 'web' },
      { use: 'talk', pick: { model: { provider: 'p', model: 'm' }, effort: null } }, { use: 'talk', pick: { model: { provider: 'p', model: 'm', name: 'n'.repeat(201) }, effort: null } },
    ]) await expect(harness.call('models.pick', bad)).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
    await expect(harness.call('prefs.update', { patch: { models: {} } })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
  })

  it('打开 dsh：dsh 离线时说明；Host 给的地址不是 dsh:// 或本机地址时拒绝', async () => {
    const harness = await start()
    await expect(harness.ok('app.openDsh', { target: 'app' })).resolves.toEqual({ opened: false, navigated: false, message: 'daybook/host/offline' })
    const host = await harness.connect()
    host.handle('dsh.open', () => ({ open: 'https://evil.example/?token=x', navigated: false }))
    await expect(harness.call('app.openDsh', { target: 'app' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/host/unavailable' } })
    expect(harness.platform.opened).toEqual([])
    expect(harness.logger.dump()).not.toContain('evil.example')
  })
})

describe('退出与重启（5.7、5.8）', () => {
  it('退出时等小窗冲刷草稿，期间只允许小窗提交草稿和回执', async () => {
    const harness = await start()
    const { draft } = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    const capture = harness.platform.window('capture')
    await harness.ok('capture.saveDraft', { ...draft, text: '已经落盘' }, 'capture')

    const quitting = harness.companion.requestQuit({ kind: 'user' })
    await Promise.resolve()
    expect(capture.sentOf('capture.flushDraft')).toEqual([{}])
    expect(harness.platform.exits).toEqual([])
    await expect(harness.companion.requestQuit({ kind: 'shutdown' })).resolves.toBe('busy')
    await expect(harness.call('capture.draftFlushed', {}, 'main')).resolves.toMatchObject({ ok: false })
    await expect(harness.call('tasks.list')).resolves.toMatchObject({ ok: false, error: { detail: 'quitting' } })

    await harness.ok('capture.saveDraft', { ...draft, text: '已经落盘，再加一句' }, 'capture')
    expect(harness.platform.exits).toEqual([])
    await harness.ok('capture.draftFlushed', {}, 'capture')
    await expect(quitting).resolves.toBe('quit')
    expect(harness.platform.exits).toHaveLength(1)
    expect(JSON.parse(readFileSync(harness.paths.captureDraftFile, 'utf8'))).toMatchObject({ text: '已经落盘，再加一句' })
  })

  it('退出时请主窗口补存说明、笔记正文：补存期间只放行它的 tasks.update、notes.update 和回执，写完才往下收尾（审查 #8）', async () => {
    const harness = await start({ timings: { captureFlushMs: 2_000, mainFlushMs: 2_000 } })
    const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文' })
    const task = await harness.ok<Task>('tasks.create', { title: '写摘要', projectId: project.id })
    const note = await harness.ok<{ id: string }>('notes.create', { projectId: project.id, title: '实验记录' })
    const main = harness.platform.window('main')

    const quitting = harness.companion.requestQuit({ kind: 'user' })
    await Promise.resolve()
    expect(main.sentOf('ui.flushEdits')).toEqual([{}])
    await expect(harness.companion.requestQuit({ kind: 'shutdown' })).resolves.toBe('busy')
    await harness.ok('tasks.update', { id: task.id, description: '刚打完的最后一句' })
    await harness.ok('notes.update', { id: note.id, body: '正文最后一段' })
    // 读请求、别的写入、小窗冒充回执都不放行
    await expect(harness.call('tasks.list')).resolves.toMatchObject({ ok: false, error: { detail: 'quitting' } })
    await expect(harness.call('projects.update', { id: project.id, name: '改名' })).resolves.toMatchObject({ ok: false, error: { detail: 'quitting' } })
    await expect(harness.call('ui.editsFlushed', {}, 'capture')).resolves.toMatchObject({ ok: false })
    await harness.ok('capture.draftFlushed', {}, 'capture')
    expect(harness.platform.exits).toEqual([])
    await harness.ok('ui.editsFlushed', {})
    await expect(quitting).resolves.toBe('quit')
    expect(harness.platform.exits).toHaveLength(1)
    // 回执之后补存通道关上
    await expect(harness.call('tasks.update', { id: task.id, description: '晚到的' })).resolves.toMatchObject({ ok: false, error: { detail: 'quitting' } })

    const db = openDatabase(harness.paths.dbFile)
    expect(db.prepare('SELECT description FROM tasks WHERE id = ?').get(task.id)).toMatchObject({ description: '刚打完的最后一句' })
    expect(db.prepare('SELECT body FROM notes WHERE id = ?').get(note.id)).toMatchObject({ body: '正文最后一段' })
    db.close()
  })

  it('主窗口一直不回执：等到超时照样退出', async () => {
    const harness = await start({ timings: { mainFlushMs: 30 } })
    await harness.ok('capture.state', {}, 'capture')
    const quitting = harness.companion.requestQuit({ kind: 'user' })
    await Promise.resolve()
    await harness.ok('capture.draftFlushed', {}, 'capture')
    await expect(quitting).resolves.toBe('quit')
    expect(harness.platform.exits).toHaveLength(1)
    expect(harness.logger.events('warn')).toContain('main.quit-flush-timeout')
  })

  it('Host 的 app.quit restart：先回复再 bye restart，带原参数重启，以 0 退出，删除发现文件、口令和 socket', async () => {
    const harness = await start({ args: ['--daybook-open=main', '--daybook-launch=host'] })
    const host = await harness.connect()
    const endpoint = readDiscovery(harness.paths.discoveryFile)
    await expect(host.peer.request('app.quit', { reason: 'restart' })).resolves.toEqual({})
    expect(await host.waitForNotification('bye')).toEqual({ reason: 'restart' })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.exits).toEqual([0])
    expect(harness.platform.relaunches).toEqual([relaunchArgs(harness.platform.argv)])
    expect(harness.platform.relaunches[0]).not.toContain('--daybook-open=main')
    expect(existsSync(harness.paths.discoveryFile)).toBe(false)
    expect(existsSync(harness.paths.tokenFile)).toBe(false)
    if (endpoint.ok && process.platform !== 'win32') expect(existsSync(endpoint.discovery.endpoint)).toBe(false)
    await host.waitClosed()
    // 收尾之后界面再来的调用（收到最后的事件回头查）不碰已经关掉的数据库，也不记警告。
    const warnings = harness.logger.events('warn').length
    await expect(harness.call('sessions.current')).resolves.toEqual({ ok: false, error: { code: 'daybook/internal', detail: 'quitting' } })
    expect(harness.logger.events('warn')).toHaveLength(warnings)
  })

  it('配置页要求退出以删除运行时：只退出，任何 Host 都不会收到后台删除通知', async () => {
    const harness = await start()
    const host = await harness.connect({ profile: 'requester' })
    const other = await harness.connect({ profile: 'other' })
    await host.peer.request('app.quit', { reason: 'runtime-delete' })
    expect(await host.waitForNotification('bye')).toEqual({ reason: 'shutdown' })
    expect(await other.waitForNotification('bye')).toEqual({ reason: 'shutdown' })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(existsSync(harness.paths.runtimeDeleteMarker)).toBe(false)
    expect(harness.platform.relaunches).toEqual([])
  })

  it('⌘Q、Dock「退出」（before-quit）：有会话时异步询问；选「保持」后会话待核对，bye user-quit', async () => {
    const harness = await start()
    const host = await harness.connect()
    const { task } = await seedTask(harness)
    const session = await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
    harness.platform.messageBoxAnswers.push(1)
    expect(harness.platform.beforeQuit()).toBe(true)
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.messageBoxes).toHaveLength(1)
    expect(harness.platform.messageBoxes[0]?.request).toMatchObject({ message: '还有一段未结束的专注：实现最小对照', cancelId: 2 })
    expect(host.notificationsOf('bye')).toEqual([{ reason: 'user-quit' }])
    const db = openDatabase(harness.paths.dbFile)
    const row = db.prepare('SELECT reconcile_pending, status FROM work_sessions WHERE id = ?').get(session.id)
    db.close()
    expect(row).toMatchObject({ reconcile_pending: 1, status: 'running' })
  })

  it('用户选「结束会话」：会话结束后退出；选「取消」：不退出', async () => {
    const harness = await start()
    const { task } = await seedTask(harness)
    const session = await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
    harness.platform.messageBoxAnswers.push(2)
    await harness.ok('app.quit')
    await waitUntil(() => harness.platform.messageBoxes.length === 1)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20)
    })
    expect(harness.platform.exits).toEqual([])
    harness.platform.messageBoxAnswers.push(0)
    await harness.ok('app.quit')
    await waitUntil(() => harness.platform.exits.length === 1)
    const db = openDatabase(harness.paths.dbFile)
    const row = db.prepare('SELECT status FROM work_sessions WHERE id = ?').get(session.id)
    db.close()
    expect(row).toMatchObject({ status: 'ended' })
  })

  it('系统关机：不弹询问，bye shutdown，会话置为待核对；之后的 before-quit 放行', async () => {
    const harness = await start()
    const host = await harness.connect()
    const { task } = await seedTask(harness)
    await harness.ok('sessions.start', { taskId: task.id })
    harness.platform.powerShutdown()
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.messageBoxes).toEqual([])
    expect(host.notificationsOf('bye')).toEqual([{ reason: 'shutdown' }])
    expect(harness.platform.beforeQuit()).toBe(false)
  })

  it('收尾进行到关闭 socket 服务时再来一次 before-quit：仍然拦下，等收尾走完（不让 Electron 跳过后面的步骤）', async () => {
    const harness = await start()
    let release: () => void = () => {}
    let stopping = false
    harness.companion.extend(() => ({
      stopping: () => new Promise<void>((resolve) => {
        stopping = true
        release = resolve
      }),
    }))
    await harness.ok('app.quit')
    await waitUntil(() => stopping)
    expect(harness.platform.exits).toEqual([])
    // 收尾中的第二次退出：拦下，发现文件还在，也还没 exit
    expect(harness.platform.beforeQuit()).toBe(true)
    expect(existsSync(harness.paths.discoveryFile)).toBe(true)
    expect(harness.platform.exits).toEqual([])
    release()
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(existsSync(harness.paths.discoveryFile)).toBe(false)
    // 收尾结束之后放行
    expect(harness.platform.beforeQuit()).toBe(false)
  })

  it('Windows 的 session-end（窗口事件）同样按关机处理', async () => {
    const harness = await start({ platform: { platform: 'win32' } })
    const host = await harness.connect()
    harness.platform.window('main').sessionEnd()
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(host.notificationsOf('bye')).toEqual([{ reason: 'shutdown' }])
  })

  it('收到的信号按关机处理（不弹询问）', async () => {
    const harness = await start()
    const { task } = await seedTask(harness)
    await harness.ok('sessions.start', { taskId: task.id })
    harness.platform.signal('SIGTERM')
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.messageBoxes).toEqual([])
  })

  it('界面的「重启小窗」：重启自己；有新副本时 bye 说 update', async () => {
    const harness = await start()
    const host = await harness.connect()
    await harness.ok('app.restart')
    expect(await host.waitForNotification('bye')).toEqual({ reason: 'restart' })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.relaunches).toHaveLength(1)
  })

  it('窗口的关闭只是隐藏（A-03、5.7）', async () => {
    const harness = await start()
    const host = await harness.connect()
    await host.peer.request('ui.show', { target: 'main' })
    const main = harness.platform.window('main')
    await waitUntil(() => main.visible)
    expect(main.userClose()).toBe(true)
    expect(main.visible).toBe(false)
    expect(main.destroyed).toBe(false)
    const capture = harness.platform.window('capture')
    await host.peer.request('ui.show', { target: 'capture' })
    expect(capture.userClose()).toBe(true)
    expect(capture.visible).toBe(false)
  })
})

describe('窗口、快捷键与小窗', () => {
  it('第二个实例：additionalData.open 决定打开哪个窗口；argv 只作兜底；没有意图时什么都不做', async () => {
    const harness = await start()
    const { platform } = harness
    platform.secondInstance(['electron', 'boot'], { version: 1, open: null, launch: 'autostart' })
    expect(platform.windows.some(window => window.visible)).toBe(false)
    platform.secondInstance(['electron', 'boot'], { version: 1, open: 'capture', launch: 'launcher' })
    expect(platform.window('capture').visible).toBe(true)
    platform.secondInstance(['electron', 'boot', '--daybook-open=main'], undefined)
    await waitUntil(() => platform.window('main').visible)
  })

  it('ready 之前来的第二个实例意图不丢：监听在 ready 之前就挂上，窗口建好后再打开（审查 #6）', async () => {
    const harness = await start({
      beforeReady: (platform) => {
        platform.secondInstance(['electron', 'boot'], { version: 1, open: 'capture', launch: 'host' })
      },
    })
    expect(harness.logger.find('instance.second')?.fields).toEqual({ open: 'capture', launch: 'host' })
    await waitUntil(() => harness.platform.window('capture').visible)
  })

  it('macOS 主窗口快捷键：在当前 Space 浮出，失焦后仍能隐藏，再按可重新打开', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    platform.shortcuts.press('Control+Alt+M')
    expect(main.calls).toEqual(expect.arrayContaining(['floating:true', 'workspaces:true:true:true']))
    expect(main.focused).toBe(true)
    main.blur()
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    expect(main.visible).toBe(false)
    expect(main.calls).toContain('floating:false')
    expect(platform.appCalls).not.toContain('hide')
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
  })

  it.each([false, true])('macOS 快速记录：普通主窗口打开时收起 Dock，按快捷键关闭后恢复（小窗失焦：%s）', async (captureBlurred) => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    const capture = platform.window('capture')
    platform.trayAction?.('open-main')
    const dock = platform.dock
    if (dock === null) throw new Error('expected macOS Dock')
    await waitUntil(() => main.focused && dock.calls.at(-1) === 'show')
    const hideDock = dock.hide.bind(dock)
    vi.spyOn(dock, 'hide').mockImplementation(() => {
      hideDock()
      main.blur()
    })
    const dockCalls = dock.calls.length
    platform.shortcuts.press('Control+Alt+N')
    expect(dock.calls.slice(dockCalls)).toEqual(['hide'])
    expect(capture.calls).toContain('workspaces:true:true:true')
    expect(main.focused).toBe(false)
    expect(capture.focused).toBe(true)
    if (captureBlurred) capture.blur()
    const appCalls = platform.appCalls.length
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+N')
    expect(capture.visible).toBe(false)
    expect(main.focused).toBe(!captureBlurred)
    expect(platform.appCalls.slice(appCalls).includes('hide')).toBe(captureBlurred)
    await waitUntil(() => main.visible && dock.calls.at(-1) === 'show')
    expect(main.calls).not.toContain('floating:true')
  })

  it('macOS 主窗口单独收起；再次浮出后用菜单栏打开可恢复普通窗口', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    const capture = platform.window('capture')
    platform.shortcuts.press('Control+Alt+M')
    expect(main.visible).toBe(true)
    platform.shortcuts.press('Control+Alt+N')
    expect(capture.visible).toBe(true)
    const appCalls = platform.appCalls.length
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    expect(main.visible).toBe(false)
    expect(capture.visible).toBe(true)
    expect(platform.appCalls.slice(appCalls)).not.toContain('hide')
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    const mainCalls = main.calls.length
    platform.trayAction?.('open-main')
    await waitUntil(() => main.calls.slice(mainCalls).includes('floating:false'))
    expect(main.calls.slice(mainCalls)).toContain('workspaces:false:false:true')
    expect(main.visible).toBe(true)
    expect(capture.visible).toBe(true)
  })

  it.each(['win32', 'linux'] as const)('%s 快捷键沿用主窗口前置、小窗失焦后聚焦的规则', async (os) => {
    const harness = await start({ platform: { platform: os } })
    const { platform } = harness
    const main = platform.window('main')
    const capture = platform.window('capture')
    platform.shortcuts.press('Control+Alt+M')
    await waitUntil(() => main.focused)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    expect(main.visible).toBe(true)
    platform.shortcuts.press('Control+Alt+N')
    capture.blur()
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+N')
    expect(capture.visible).toBe(true)
    expect(capture.focused).toBe(true)
    expect(main.calls).not.toContain('floating:true')
  })

  it('⌃⌥O：叫出主窗口并让界面去「今天」的输入框；在别的页面时再按还是去「今天」，不收起', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 1)
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
    expect(main.calls).toContain('floating:true')
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 2)
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
    // 看着别的日子的页、日历也一样
    for (const page of [{ name: 'home', date: '2020-01-01' }, { name: 'week' }] as const) {
      await harness.ok('ui.context', { context: null, page })
      const sent = main.sentOf('ui.compose').length
      platform.monotonicNow += 500
      platform.shortcuts.press('Control+Alt+O')
      await waitUntil(() => main.sentOf('ui.compose').length === sent + 1)
      expect(main.visible).toBe(true)
    }
  })

  it('⌃⌥O：在「今天」又在最前面时再按就收起，焦点还给原来的应用；第三次又叫出来', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 1)
    await harness.ok('ui.context', { context: null, page: { name: 'home' } })
    const hides = platform.appCalls.filter(call => call === 'hide').length
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => !main.visible)
    expect(platform.appCalls.filter(call => call === 'hide').length).toBe(hides + 1)
    expect(main.sentOf('ui.compose')).toHaveLength(1)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 2)
    expect(main.visible).toBe(true)
    // 从菜单栏、⌃⌥M 打开的：第一次按是去输入框，再按才收起
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    await waitUntil(() => !main.visible)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+M')
    await waitUntil(() => main.visible)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 3)
    expect(main.visible).toBe(true)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => !main.visible)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 4)
    // 开着、但焦点在别的应用：是要过来写，不是要收起
    main.blur()
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 5)
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
  })

  it('⌃⌥O 时小窗开着：收起小窗，焦点给主窗口', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    const capture = platform.window('capture')
    platform.shortcuts.press('Control+Alt+N')
    expect(capture.visible).toBe(true)
    platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 1)
    expect(capture.visible).toBe(false)
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
  })

  it('⌃⌥O 时界面还没就绪：事件先排着，就绪后再送', async () => {
    const harness = await start({ load: false })
    const main = harness.platform.window('main')
    harness.platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.visible)
    expect(main.sentOf('ui.compose')).toEqual([])
    await harness.ready('main')
    await waitUntil(() => main.sentOf('ui.compose').length === 1)
  })

  it.each(['win32', 'linux'] as const)('%s 的 ⌃⌥O：叫出并前置主窗口，不用浮窗', async (os) => {
    const harness = await start({ platform: { platform: os } })
    const main = harness.platform.window('main')
    harness.platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 1)
    expect(main.focused).toBe(true)
    expect(main.calls).not.toContain('floating:true')
    // 和打开主窗口的快捷键一样，在前面时不收起
    await harness.ok('ui.context', { context: null, page: { name: 'home' } })
    harness.platform.monotonicNow += 500
    harness.platform.shortcuts.press('Control+Alt+O')
    await waitUntil(() => main.sentOf('ui.compose').length === 2)
    expect(main.visible).toBe(true)
  })

  it('设置页改快捷键：立即注销旧的、登记新的；新的被占用时退回旧的并提示；不合法的不能保存', async () => {
    const harness = await start()
    const { platform } = harness
    const first = await harness.ok<{ prefs: Prefs; shortcuts: AppStatus['shortcuts'] }>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+K' } } })
    expect(first.prefs.shortcuts.capture).toBe('Control+Alt+K')
    expect(first.shortcuts[0]).toEqual({ command: 'capture', accelerator: 'Control+Alt+K', registered: true })
    expect(platform.shortcuts.registered.has('Control+Alt+N')).toBe(false)
    platform.shortcuts.taken.add('Control+Alt+J')
    const second = await harness.ok<{ shortcuts: AppStatus['shortcuts'] }>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+J' } } })
    expect(second.shortcuts[0]).toEqual({
      command: 'capture', accelerator: 'Control+Alt+K', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+J' },
    })
    await expect(harness.call('prefs.update', { patch: { shortcuts: { capture: 'N' } } }))
      .resolves.toMatchObject({ ok: false, error: { code: 'daybook/shortcut/invalid' } })
    await waitUntil(() => harness.platform.tray.last?.attention === true)
  })

  it('小窗里答应了第一次使用 AI 的说明：记进偏好；别的偏好小窗照旧改不了', async () => {
    const harness = await start()
    expect((await harness.ok<Prefs>('prefs.get')).aiNoticeAcknowledged).toBe(false)
    await harness.ok('prefs.ackAiNotice', {}, 'capture')
    expect(await harness.ok<Prefs>('prefs.get')).toMatchObject({ aiNoticeAcknowledged: true, agentNoticeAcknowledged: true })
    expect((await harness.call('prefs.update', { patch: { theme: 'dark' } }, 'capture')).ok).toBe(false)
  })

  it('启动时被占用、没登记上的快捷键：占用解除后再提交同一个组合就登记上', async () => {
    const harness = await start({ platform: { takenShortcuts: ['Control+Alt+N'] } })
    expect(harness.platform.shortcuts.registered.has('Control+Alt+N')).toBe(false)
    const before = await harness.ok<AppStatus>('app.status')
    expect(before.shortcuts[0]).toMatchObject({ command: 'capture', accelerator: 'Control+Alt+N', registered: false })
    harness.platform.shortcuts.taken.delete('Control+Alt+N')
    const result = await harness.ok<{ shortcuts: AppStatus['shortcuts'] }>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+N' } } })
    expect(result.shortcuts[0]).toEqual({ command: 'capture', accelerator: 'Control+Alt+N', registered: true })
    expect(harness.platform.shortcuts.registered.has('Control+Alt+N')).toBe(true)
  })

  it('新组合被占用、退回旧组合时偏好里写回旧组合：重启后原来能用的快捷键照样登记（9.2「新的失败时恢复旧的」、S-02）', async () => {
    const harness = await start()
    harness.platform.shortcuts.taken.add('Control+Alt+J')
    const result = await harness.ok<{ prefs: Prefs; shortcuts: AppStatus['shortcuts'] }>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+J' } } })
    // 设置页显示仍在生效的旧组合，状态里说明新组合为什么没登记上。
    expect(result.prefs.shortcuts).toEqual({ capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+O' })
    expect(result.shortcuts[0]).toEqual({
      command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+J' },
    })
    const saved = JSON.parse(readFileSync(harness.paths.prefsFile, 'utf8')) as Prefs
    expect(saved.shortcuts).toEqual({ capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+O' })
    await harness.close()
    // 重启：⌃⌥J 仍被别的应用占着，原来的 ⌃⌥N 照样登记上，没有问题要提示。
    const again = await start({ prefs: saved, platform: { takenShortcuts: ['Control+Alt+J'] } })
    expect([...again.platform.shortcuts.registered.keys()]).toEqual(['Control+Alt+N', 'Control+Alt+M', 'Control+Alt+O'])
    const status = await again.ok<AppStatus>('app.status')
    expect(status.shortcuts).toEqual([
      { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
      { command: 'main', accelerator: 'Control+Alt+M', registered: true },
      { command: 'compose', accelerator: 'Control+Alt+O', registered: true },
    ])
  })

  it.each([true, false])('快捷键回退以最终写盘为准（初次写盘阻塞：%s）', async (blockFirstWrite) => {
    const harness = await start()
    const file = harness.paths.prefsFile
    const moved = join(harness.home, 'prefs-on-disk.json')
    const block = (): void => {
      renameSync(file, moved)
      mkdirSync(file)
    }
    const unblock = (): void => {
      rmdirSync(file)
      renameSync(moved, file)
    }
    const storedShortcut = (): string => (JSON.parse(readFileSync(file, 'utf8')) as Prefs).shortcuts.capture

    if (blockFirstWrite) block()
    vi.spyOn(harness.platform.shortcuts, 'register').mockImplementationOnce(() => {
      if (blockFirstWrite) unblock()
      else block()
      return false
    })

    const result = await harness.ok<AppResult<'prefs.update'>>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+J' } } })
    expect(result).toMatchObject({
      saved: blockFirstWrite,
      prefs: { shortcuts: { capture: 'Control+Alt+N' } },
    })
    expect(result.shortcuts.find(item => item.command === 'capture')).toEqual({
      command: 'capture', accelerator: 'Control+Alt+N', registered: true,
      error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+J' },
    })
    if (!blockFirstWrite) {
      unblock()
      expect(storedShortcut()).toBe('Control+Alt+J')
      await harness.close()
    }
    expect(storedShortcut()).toBe('Control+Alt+N')
  })

  it('关闭自启时写盘失败：IPC 报告没保存，故障恢复后退出写回偏好', async () => {
    const harness = await start({ prefs: { autostart: true } })
    const file = harness.paths.prefsFile
    const moved = join(harness.home, 'prefs-on-disk.json')
    renameSync(file, moved)
    mkdirSync(file)

    await expect(harness.ok('prefs.update', { patch: { autostart: false } })).resolves.toMatchObject({
      saved: false,
      prefs: { autostart: false },
    })
    expect(harness.platform.autostartCalls.at(-1)?.enabled).toBe(false)
    rmdirSync(file)
    renameSync(moved, file)
    await harness.close()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ autostart: false })
  })

  it('没有旧组合可退（原来清空了）时新组合照样保存并提示（S-01 边界：合法但登记失败可以保存）', async () => {
    const harness = await start({ prefs: { shortcuts: { capture: '', main: 'Control+Alt+M', compose: 'Control+Alt+O' } }, platform: { takenShortcuts: ['Control+Alt+J'] } })
    const result = await harness.ok<{ prefs: Prefs; shortcuts: AppStatus['shortcuts'] }>('prefs.update', { patch: { shortcuts: { capture: 'Control+Alt+J' } } })
    expect(result.prefs.shortcuts.capture).toBe('Control+Alt+J')
    expect(result.shortcuts[0]).toEqual({ command: 'capture', accelerator: 'Control+Alt+J', registered: false, error: { code: 'daybook/shortcut/taken' } })
    await waitUntil(() => harness.platform.tray.last?.attention === true)
  })

  it('开机自启：打开时按当前的 Electron 和引导目录登记；登记失败时开关退回原值并报错', async () => {
    const harness = await start()
    const { platform } = harness
    await harness.ok('prefs.update', { patch: { autostart: true, autostartAsked: true } })
    const target = { electron: platform.execPath, bootDir: harness.paths.bootDir, home: harness.home, noSandbox: false }
    expect(platform.autostartCalls).toEqual([{ enabled: true, target }])
    platform.autostartResult = { ok: false, error: { code: 'daybook/autostart/failed', detail: 'EACCES' } }
    await expect(harness.call('prefs.update', { patch: { autostart: false } }))
      .resolves.toEqual({ ok: false, error: { code: 'daybook/autostart/failed', detail: 'EACCES' } })
    expect((await harness.ok<Prefs>('prefs.get')).autostart).toBe(true)
  })

  it('Linux 上本实例带 --no-sandbox 时，开机自启登记也带（macOS 上不管 argv）', async () => {
    const linux = await start({ platform: { platform: 'linux', argv: ['electron', 'lib/app', '--daybook-home=/tmp/x', '--no-sandbox'] } })
    await linux.ok('prefs.update', { patch: { autostart: true, autostartAsked: true } })
    expect(linux.platform.autostartCalls.at(-1)?.target.noSandbox).toBe(true)
    const mac = await start({ platform: { platform: 'darwin', argv: ['electron', 'lib/app', '--daybook-home=/tmp/x', '--no-sandbox'] } })
    await mac.ok('prefs.update', { patch: { autostart: true, autostartAsked: true } })
    expect(mac.platform.autostartCalls.at(-1)?.target.noSandbox).toBe(false)
  })

  it('页面上下文只在呼出那一刻主窗口在前台时用（R-02 第三级、AT-07）', async () => {
    const harness = await start()
    const { platform } = harness
    const { task } = await seedTask(harness)
    await harness.ok('ui.context', { context: { kind: 'task', id: task.id }, page: { name: 'task', id: task.id } })
    platform.shortcuts.press('Control+Alt+N')
    expect((await harness.ok<CaptureState>('capture.state', {}, 'capture')).target.rule).toBe('inbox')
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+N')
    const main = platform.window('main')
    platform.shortcuts.press('Control+Alt+M')
    await waitUntil(() => main.focused)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+N')
    const state = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    expect(state.target).toMatchObject({ target: { kind: 'task', id: task.id }, rule: 'page-context' })
    // 主窗口记下了上次的页面。
    await harness.companion.requestQuit({ kind: 'shutdown' })
    expect(JSON.parse(readFileSync(harness.paths.prefsFile, 'utf8'))).toMatchObject({ lastPage: { name: 'task', id: task.id } })
  })

  it('从任务页进入长搜索后，快速记录不再沿用刚离开的任务归属', async () => {
    const harness = await start()
    const { platform } = harness
    const { task } = await seedTask(harness)
    const taskPage = { name: 'task', id: task.id }
    await harness.ok('ui.context', { context: { kind: 'task', id: task.id }, page: taskPage })
    const updated = await harness.call('ui.context', { context: null, page: { name: 'search', query: '长'.repeat(SEARCH_QUERY_MAX_LENGTH + 1) } })

    platform.shortcuts.press('Control+Alt+M')
    await waitUntil(() => platform.window('main').focused)
    platform.monotonicNow += 500
    platform.shortcuts.press('Control+Alt+N')
    const { draft, target } = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    expect(target).toMatchObject({ rule: 'inbox', target: { kind: 'inbox' } })
    expect(updated).toEqual({ ok: true, value: {} })
    await expect(harness.ok('capture.save', { text: '搜索中的记录', target: null, clientRequestId: draft.clientRequestId }, 'capture'))
      .resolves.toMatchObject({ entry: { taskId: null, projectId: null } })
    expect((await harness.ok<Prefs>('prefs.get')).lastPage).toEqual(taskPage)
  })

  it('从别的应用用鼠标重新聚焦小窗后，隐藏时不抢回主窗口焦点', async () => {
    const { platform } = await start()
    const main = platform.window('main')
    const capture = platform.window('capture')
    main.show()
    main.focus()
    platform.shortcuts.press('Control+Alt+N')
    main.blur()
    capture.blur()

    capture.focus()
    expect(capture.focused).toBe(true)
    expect(capture.userClose()).toBe(true)

    expect(platform.appCalls.at(-1)).toBe('hide')
    expect(main.focused).toBe(false)
  })

  it('点击主窗口，再直接点击小窗：关闭小窗时焦点交还给主窗口', async () => {
    const { platform } = await start()
    const main = platform.window('main')
    const capture = platform.window('capture')
    main.show()
    platform.shortcuts.press('Control+Alt+N')
    capture.blur()
    main.focus()
    main.blur()
    capture.focus()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const appCalls = platform.appCalls.length
    expect(capture.userClose()).toBe(true)

    expect(platform.appCalls.slice(appCalls)).not.toContain('hide')
    expect(main.focused).toBe(true)
  })

  it('使用主窗口后切去其他应用，再点击小窗：关闭小窗时焦点交还给其他应用', async () => {
    const { platform } = await start()
    const main = platform.window('main')
    const capture = platform.window('capture')
    main.show()
    main.focus()
    platform.shortcuts.press('Control+Alt+N')
    main.blur()
    capture.blur()
    main.focus()
    main.blur()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    capture.focus()
    expect(capture.userClose()).toBe(true)

    expect(platform.appCalls.at(-1)).toBe('hide')
    expect(main.focused).toBe(false)
  })

  it('小窗：只能调用 CAPTURE_METHODS；调整高度；打开主窗口后小窗让开；隐藏', async () => {
    const harness = await start()
    const { platform } = harness
    const capture = platform.window('capture')
    await expect(harness.call('projects.create', { name: 'x' }, 'capture')).resolves.toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: 'method' } })
    platform.shortcuts.press('Control+Alt+N')
    platform.ipc.send(IPC.resizeCapture, capture.sender, 298)
    expect(capture.bounds.height).toBe(298)
    platform.ipc.send(IPC.openMain, capture.sender, { name: 'inbox' })
    await waitUntil(() => platform.window('main').visible && !capture.visible)
    expect(platform.window('main').sentOf('ui.navigate')).toEqual([{ page: { name: 'inbox' } }])
    platform.shortcuts.press('Control+Alt+N')
    platform.ipc.send(IPC.hideCapture, capture.sender)
    expect(capture.visible).toBe(false)
  })

  it('主窗口全屏时退出：记住的是全屏之前的位置和大小，不是整块屏幕', async () => {
    const harness = await start()
    const main = harness.platform.window('main')
    main.show()
    const normal = { x: 264, y: 136, width: 1200, height: 800 }
    // 进入全屏：getBounds 是整屏框，getNormalBounds 还是原来的窗口。
    main.bounds = { x: 0, y: 33, width: 1728, height: 1084 }
    main.normalBounds = normal
    main.emit('resized')
    await harness.close()
    expect(JSON.parse(readFileSync(harness.paths.prefsFile, 'utf8'))).toMatchObject({ mainWindow: normal })
  })

  it('小窗：用户拖高后内容变化不缩回；只拖宽度不改高度下限；拖得比内容矮时弹回', async () => {
    const harness = await start()
    const { platform } = harness
    const capture = platform.window('capture')
    platform.shortcuts.press('Control+Alt+N')
    const drag = (width: number, height: number): void => {
      capture.bounds = { ...capture.bounds, width, height }
      capture.emit('resized')
    }
    drag(600, 300)
    platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds).toMatchObject({ width: 600, height: 300 })
    // 选择器打开时窗口按内容长高，期间只拖宽度；收起后回到用户拖出的 300，不停在 446。
    platform.ipc.send(IPC.resizeCapture, capture.sender, 446)
    expect(capture.bounds.height).toBe(446)
    drag(640, 446)
    platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds).toMatchObject({ width: 640, height: 300 })
    // 拖得比内容矮：弹回内容高度；之后内容变矮时按内容走。
    platform.ipc.send(IPC.resizeCapture, capture.sender, 260)
    drag(640, 200)
    expect(capture.bounds.height).toBe(260)
    platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds.height).toBe(200)
    // 拖出的宽、高连同位置写进偏好（V0.1.3 跨重启沿用）。
    const prefs = await harness.ok<Prefs>('prefs.get')
    expect(prefs.captureWindow).toMatchObject({ width: 640, height: 200 })
  })

  it('小窗：贴着屏幕底时为菜单撑高会往上挪，菜单关了回到原处；挪过以后用户拖走了就不再管', async () => {
    const harness = await start()
    const { platform } = harness
    const capture = platform.window('capture')
    platform.shortcuts.press('Control+Alt+N')
    const area = platform.workAreaFor()
    const y = area.y + area.height - 166
    capture.bounds = { ...capture.bounds, y }
    platform.ipc.send(IPC.resizeCapture, capture.sender, 452)
    platform.ipc.send(IPC.resizeCapture, capture.sender, 460)
    expect(capture.bounds).toMatchObject({ y: area.y + area.height - 460, height: 460 })
    platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds).toMatchObject({ y, height: 156 })
    platform.ipc.send(IPC.resizeCapture, capture.sender, 460)
    capture.bounds = { ...capture.bounds, y: area.y + 40 }
    platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds).toMatchObject({ y: area.y + 40, height: 156 })
  })

  it('小窗：偏好里记的宽、高在下次启动时沿用，高度仍是内容高度的下限；旧偏好只有位置时用默认大小', async () => {
    const harness = await start({ prefs: { captureWindow: { x: 100, y: 120, width: 640, height: 300 } } })
    const capture = harness.platform.window('capture')
    expect(capture.bounds).toMatchObject({ width: 640, height: 300 })
    harness.platform.shortcuts.press('Control+Alt+N')
    harness.platform.ipc.send(IPC.resizeCapture, capture.sender, 156)
    expect(capture.bounds).toMatchObject({ width: 640, height: 300 })
    harness.platform.ipc.send(IPC.resizeCapture, capture.sender, 400)
    expect(capture.bounds.height).toBe(400)

    const old = await start({ prefs: { captureWindow: { x: 100, y: 120 } } })
    expect(old.platform.window('capture').bounds).toMatchObject({ width: 560, height: 156 })
  })

  it('主窗口开着但在后台时从小窗「打开主窗口」：小窗让开，焦点留在主窗口，不 app.hide()（9.1 的焦点交还）', async () => {
    const harness = await start()
    const { platform } = harness
    const main = platform.window('main')
    const capture = platform.window('capture')
    platform.trayAction?.('open-main')
    await waitUntil(() => main.visible && main.focused)
    // 用户切到了别的应用，主窗口还开着；再按快捷键呼出小窗（9.1 第二行的情形）。
    main.blur()
    platform.shortcuts.press('Control+Alt+N')
    expect(capture.visible).toBe(true)
    const appCalls = platform.appCalls.length
    platform.ipc.send(IPC.openMain, capture.sender, { name: 'inbox' })
    await waitUntil(() => !capture.visible)
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
    expect(platform.appCalls.slice(appCalls)).not.toContain('hide')
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100)
    })
    expect(main.calls).not.toContain('showInactive')
  })

  it('小窗保存：归到运行中的会话；收到 data.changed；菜单栏显示任务名，从菜单结束会话（A-04 验收）', async () => {
    const harness = await start()
    const { platform } = harness
    const { task } = await seedTask(harness)
    const session = await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
    await waitUntil(() => platform.tray.last?.icon === 'running')
    const item = platform.tray.last?.items.find(entry => entry.kind === 'submenu')
    expect(item).toMatchObject({ label: '当前专注：实现最小对照 · 00:00' })
    const { draft } = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    const saved = await harness.ok<{ entry: { sessionId: string | null } }>('capture.save', { text: '试了 batch=8', target: null, clientRequestId: draft.clientRequestId }, 'capture')
    expect(saved.entry.sessionId).toBe(session.id)
    expect(platform.window('capture').sentOf('data.changed')).toContainEqual({ kinds: ['entries'] })
    platform.trayAction?.('session-end')
    await waitUntil(() => platform.tray.last?.icon === 'idle')
    const current = await harness.ok('sessions.current')
    expect(current).toBeNull()
    // 设置里默认开着「结束后提示记一条」：叫出主窗口，打开和在里面结束时一样的输入框（R-01、流程 4.3）
    await waitUntil(() => platform.window('main').sentOf('ui.notice').length > 0)
    expect(platform.window('main').visible).toBe(true)
    expect(platform.window('main').sentOf('ui.notice')).toEqual([{ kind: 'session-ended', sessionId: session.id }])
  })

  it('菜单栏结束会话、设置里关了「结束后提示记一条」：只结束，不叫出主窗口', async () => {
    const harness = await start({ prefs: { promptEntryAfterSession: false } })
    const { platform } = harness
    const { task } = await seedTask(harness)
    await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
    await waitUntil(() => platform.tray.last?.icon === 'running')
    platform.trayAction?.('session-end')
    await waitUntil(() => platform.tray.last?.icon === 'idle')
    expect(platform.window('main').sentOf('ui.notice')).toEqual([])
    expect(platform.window('main').visible).toBe(false)
  })

  it('菜单栏「打开 dsh」时 dsh 没有运行：叫出主窗口说明怎样启动（A-07）', async () => {
    const harness = await start()
    const { platform } = harness
    await waitUntil(() => platform.tray.models.length > 0)
    platform.trayAction?.('open-dsh')
    await waitUntil(() => platform.window('main').sentOf('ui.notice').length > 0)
    expect(platform.window('main').visible).toBe(true)
    expect(platform.window('main').sentOf('ui.notice')).toEqual([{ kind: 'dsh-offline' }])
  })

  it.each([
    { title: 'Host 没有可打开的页面', code: 'daybook/host/unavailable', reply: () => ({ open: null, navigated: false }) },
    { title: 'Host 返回非本机地址', code: 'daybook/host/unavailable', reply: () => ({ open: 'https://example.test/?token=x', navigated: false }) },
    { title: 'Host 请求超时', code: 'daybook/channel/timeout', reply: () => { throw new DaybookError('daybook/channel/timeout') } },
  ])('菜单栏打开 dsh 失败时叫出主窗口说明：$title', async ({ code, reply }) => {
    const harness = await start()
    const { platform } = harness
    const host = await harness.connect()
    host.handle('dsh.open', reply)
    await waitUntil(() => platform.tray.models.length > 0)
    platform.trayAction?.('open-dsh')
    const main = platform.window('main')
    await waitUntil(() => main.sentOf('ui.notice').length > 0 || harness.logger.events('warn').includes('task.failed'))
    expect(main.visible).toBe(true)
    const notices = main.sentOf('ui.notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'error', error: { code } })
    expect(platform.opened).toEqual([])
    expect(harness.logger.dump()).not.toContain('example.test')
  })

  it('菜单栏「需要核对」读库出错：异常不出菜单的回调（常驻的小程序不能因此退出），记日志，照样打开主窗口', async () => {
    const harness = await start()
    const { platform } = harness
    const { task } = await seedTask(harness)
    await harness.ok('sessions.start', { taskId: task.id })
    // 用另一个连接把会话表改名：之后读会话都会以 SQLite 错误失败（模拟 I/O 错误、文件损坏）。
    const db = openDatabase(harness.paths.dbFile)
    db.exec('ALTER TABLE work_sessions RENAME TO work_sessions_hidden')
    db.close()
    expect(() => platform.trayAction?.('session-reconcile')).not.toThrow()
    await waitUntil(() => platform.window('main').visible)
    expect(harness.logger.events('warn')).toContain('tray.reconcile-failed')
    expect(platform.window('main').sentOf('reconcile.needed')).toEqual([])
    // 其他菜单项同样不往外抛；失败的原因在主窗口里说明（N-02）
    expect(() => platform.trayAction?.('session-end')).not.toThrow()
    expect(platform.exits).toEqual([])
    await waitUntil(() => platform.window('main').sentOf('ui.notice').length > 0)
    expect(platform.window('main').sentOf('ui.notice')).toEqual([{ kind: 'error', error: expect.objectContaining({ code: expect.any(String) as unknown }) as unknown }])
  })

  it('菜单栏的「待确认的行动建议」一直都在，没有建议时不带数量，点开进入主窗口的待确认页（9.3、A-04）', async () => {
    const harness = await start()
    const { platform } = harness
    await waitUntil(() => platform.tray.models.length > 0)
    expect(platform.tray.last?.items).toContainEqual({ kind: 'action', action: 'proposals', label: '待确认的行动建议', accelerator: null })
    platform.trayAction?.('proposals')
    await waitUntil(() => platform.window('main').visible)
    expect(platform.window('main').sentOf('ui.navigate')).toEqual([{ page: { name: 'proposals' } }])
  })

  it('界面崩溃后：事件先排着，重新加载的界面就绪时一起送到（9.1 的崩溃处理）', async () => {
    const harness = await start()
    const main = harness.platform.window('main')
    main.rendererGone('crashed')
    expect(main.calls).toContain('reload')
    const sentBefore = main.sent.length
    const { draft } = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    await harness.ok('capture.save', { text: '崩溃期间记的', target: null, clientRequestId: draft.clientRequestId }, 'capture')
    expect(harness.platform.window('capture').sentOf('data.changed')).toContainEqual({ kinds: ['entries'] })
    expect(main.sent).toHaveLength(sentBefore)
    await harness.ready('main')
    expect(main.sentOf('data.changed').at(-1)).toEqual({ kinds: ['entries'] })
    expect(main.sent.at(-1)?.event).toBe('app.status')
  })

  it('会话心跳发现长空白：通知主窗口打开核对对话框并把主窗口叫出来（9.7）', async () => {
    const harness = await start({ timings: { heartbeatMs: 20 } })
    const { task } = await seedTask(harness)
    await harness.ok('sessions.start', { taskId: task.id })
    harness.clock.now += 20 * 60_000
    const main = harness.platform.window('main')
    await waitUntil(() => main.sentOf('reconcile.needed').length > 0)
    expect(main.sentOf('reconcile.needed')[0]).toMatchObject({ reason: 'long-gap', taskTitle: '实现最小对照' })
    await waitUntil(() => main.visible)
    await waitUntil(() => harness.platform.tray.last?.attention === true)
  })

  it('data.info 与 data.openFolder：只打开已知的目录，启动入口只在访达里显示', async () => {
    const harness = await start()
    await expect(harness.ok('data.info')).resolves.toEqual({
      dataDir: harness.home,
      dbPath: harness.paths.dbFile,
      launcherPath: null,
      backupsDir: harness.paths.backupsDir,
      backupCount: 0,
      logsDir: harness.paths.logsDir,
    })
    await harness.ok('data.openFolder', { which: 'data' })
    await harness.ok('data.openFolder', { which: 'backups' })
    writeFileSync(join(harness.paths.backupsDir, 'daybook-before-restore-1.db'), '')
    await expect(harness.ok('data.info')).resolves.toMatchObject({ backupCount: 1 })
    writeFileSync(harness.paths.launcherPath, '')
    await harness.ok('data.openFolder', { which: 'launcher' })
    expect(harness.platform.openedPaths).toEqual([harness.home, harness.paths.backupsDir])
    expect(harness.platform.revealed).toEqual([harness.paths.launcherPath])
    await expect(harness.call('data.openFolder', { which: '/etc' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
  })
})

describe('冒烟模式与端到端命令', () => {
  it('认证完成、两个界面就绪（界面经桥调用过方法）之后发一次 smoke.report；呼出耗时取输入框拿到焦点的时刻', async () => {
    const harness = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeRounds: 3, smokeFocusMs: 500 } })
    const { platform } = harness
    const capture = platform.window('capture')
    // 扮演界面：小窗一显示，输入框就拿到焦点（预加载脚本报告）。
    const focus = setInterval(() => {
      if (capture.visible) platform.ipc.send(IPC.captureFocused, capture.sender)
    }, 5)
    try {
      const host = await harness.connect()
      for (const window of platform.windows) await harness.ready(window.kind)
      const report = await host.waitForNotification('smoke.report', 1, 10_000) as SmokeReport
      expect(report).toMatchObject({
        dbVersion: SCHEMA_VERSION,
        sqliteSelfCheck: true,
        windows: { main: true, capture: true },
        rendererReady: { main: true, capture: true },
        tray: true,
      })
      expect(report.captureShowMs).toEqual(expect.any(Number))
      expect(capture.visible).toBe(false)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      })
      expect(host.notificationsOf('smoke.report')).toHaveLength(1)
    } finally {
      clearInterval(focus)
    }
  })

  it('量不到呼出耗时时说明原因：窗口有系统焦点但界面没报告，和系统不给焦点分开（审查 #142）', async () => {
    // 界面没报告：窗口拿到了焦点，输入框没发信号
    const silent = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeRounds: 2, smokeFocusMs: 80 } })
    for (const window of silent.platform.windows) await silent.ready(window.kind)
    const silentHost = await silent.connect()
    const silentReport = await silentHost.waitForNotification('smoke.report', 1, 10_000) as SmokeReport
    expect(silentReport.captureShowMs).toBeNull()
    expect(silentReport.captureFocusIssue).toBe('ui-no-report')
    await silent.companion.requestQuit({ kind: 'shutdown' })

    // 系统不给焦点：窗口显示了，焦点没给
    const denied = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeRounds: 2, smokeFocusMs: 80 } })
    denied.platform.window('capture').focus = (): void => {}
    for (const window of denied.platform.windows) await denied.ready(window.kind)
    const deniedHost = await denied.connect()
    const deniedReport = await deniedHost.waitForNotification('smoke.report', 1, 10_000) as SmokeReport
    expect(deniedReport.captureShowMs).toBeNull()
    expect(deniedReport.captureFocusIssue).toBe('os-no-focus')
  })

  it('页面加载完（did-finish-load）但界面脚本没跑起来、从不调用桥：不算就绪，到点照实报告 rendererReady 为 false', async () => {
    const harness = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeReportMs: 50 } })
    const { platform } = harness
    for (const window of platform.windows) window.load()
    const host = await harness.connect()
    const report = await host.waitForNotification('smoke.report', 1, 5_000) as SmokeReport
    expect(report.rendererReady).toEqual({ main: false, capture: false })
    expect(report.captureShowMs).toBeNull()
    // 事件一直排着，没有送进还没订阅的界面。
    expect(platform.window('main').sent).toEqual([])
  })

  it('只有一个界面就绪时同样照实报告', async () => {
    const harness = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeReportMs: 50 } })
    const host = await harness.connect()
    await harness.ready('main')
    harness.platform.window('capture').load()
    const report = await host.waitForNotification('smoke.report', 1, 5_000) as SmokeReport
    expect(report.rendererReady).toEqual({ main: true, capture: false })
  })

  it('界面一直不就绪：到点照实报告；冒烟模式下 restart 不重启自己', async () => {
    const harness = await start({ args: ['--daybook-mode=smoke'], load: false, timings: { smokeReportMs: 50 } })
    const host = await harness.connect()
    const report = await host.waitForNotification('smoke.report', 1, 5_000) as SmokeReport
    expect(report.rendererReady).toEqual({ main: false, capture: false })
    expect(report.captureShowMs).toBeNull()
    await host.peer.request('app.quit', { reason: 'restart' })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.relaunches).toEqual([])
  })

  it('冒烟模式下没有 Host 连着超过上限就退出（测试中途死掉时不留下常驻的小程序）', async () => {
    const harness = await start({ args: ['--daybook-mode=smoke'], timings: { smokeIdleMs: 50 } })
    await waitUntil(() => harness.platform.exits.length === 1)
    expect(harness.platform.relaunches).toEqual([])
    expect(harness.logger.events('warn')).toContain('smoke.idle-exit')
  })

  it('端到端模式：e2e 的 Host 能经 e2e.run 以主窗口的身份走方法表；别的 Host 没有这个方法', async () => {
    const harness = await start({ args: ['--daybook-mode=e2e'] })
    const e2e = await harness.connect({ e2e: true })
    const created = await e2e.peer.request('e2e.run', { command: { action: 'call', params: { method: 'projects.create', params: { name: '端到端' } } } })
    expect(created).toMatchObject({ ok: true, data: { project: { name: '端到端' } } })
    const bad = await e2e.peer.request('e2e.run', { command: { action: 'call', params: { method: 'projects.create', params: [] } } })
    expect(bad).toEqual({ ok: false, error: { code: 'daybook/invalid-params', detail: '(root)' } })
    const status = await e2e.peer.request('e2e.run', { command: { action: 'status' } })
    expect(status).toMatchObject({ ok: true, data: { status: { appVersion: '0.1.0' }, windows: { main: { exists: true, visible: false } } } })
    const plain = await harness.connect()
    await expect(plain.peer.request('e2e.run', { command: { action: 'status' } })).rejects.toMatchObject({ rpcCode: -32601 })
  })

  it('两个 Host 读写同一个库（AT-40 的数据部分）：一边经 e2e.run 写入，另一边读到完全相同的结果，界面收到两边写入的 data.changed', async () => {
    // tool.materials、tool.propose 由后面的切片接上；在那之前用端到端命令走同一套方法表和领域服务，证明两个 profile 看到的是同一份数据。
    const harness = await start({ args: ['--daybook-mode=e2e'] })
    const web = await harness.connect({ profile: 'web', e2e: true })
    const desktop = await harness.connect({ profile: 'desktop', desktop: true, e2e: true })
    const call = async <T>(host: FakeHost, method: string, params: unknown): Promise<T> => {
      const result = await host.peer.request('e2e.run', { command: { action: 'call', params: { method, params } } })
      if (!result.ok) throw new Error(`${method} failed: ${JSON.stringify(result.error)}`)
      return result.data as T
    }
    const changedBefore = harness.platform.window('main').sentOf('data.changed').length
    const { project } = await call<{ project: Project }>(web, 'projects.create', { name: '论文实验' })
    const task = await call<Task>(desktop, 'tasks.create', { title: '实现最小对照', projectId: project.id })
    await call(web, 'entries.create', { body: '两边都能搜到', target: { kind: 'task', id: task.id } })
    const query = { text: '都能搜', includeInbox: true, includeArchived: false, limit: 20, offset: 0 }
    const fromWeb = await call<SearchResult>(web, 'search.query', query)
    expect(fromWeb.hits.length).toBeGreaterThan(0)
    expect(await call(desktop, 'search.query', query)).toEqual(fromWeb)
    expect(await call(desktop, 'tasks.list', { projectId: project.id })).toEqual(await call(web, 'tasks.list', { projectId: project.id }))
    expect(await call(web, 'projects.get', { id: project.id })).toEqual(await call(desktop, 'projects.get', { id: project.id }))
    await waitUntil(() => harness.platform.window('main').sentOf('data.changed').length >= changedBefore + 3)
  })

  it('数据目录是默认目录时，即使以 e2e 模式启动也不开放', async () => {
    const harness = await start({ args: ['--daybook-mode=e2e'], defaultHome: true })
    const host = await harness.connect({ e2e: true })
    await expect(host.peer.request('e2e.run', { command: { action: 'status' } })).rejects.toMatchObject({ rpcCode: -32601 })
  })
})

describe('协作规则（V0.1.9）', () => {
  /** 安装副本里带初始版本（build-app.mjs 拷进 lib/app/rules/）。 */
  const withInitial = (): Promise<Harness> => start({
    before: (paths) => {
      cpSync(fileURLToPath(new URL('../../../src/app/rules', import.meta.url)), join(paths.home, 'app', '0.1.0-aaaaaaaaaaaa', 'rules'), { recursive: true })
    },
  })

  it('默认文件夹第一次用到时放初始版本；小窗能查不能改；在访达中打开', async () => {
    const harness = await withInitial()
    expect(existsSync(harness.paths.rulesDir)).toBe(false)
    const info = await harness.ok<RulesInfo>('rules.info', {}, 'capture')
    expect(info).toMatchObject({ dir: harness.paths.rulesDir, isDefault: true, problem: null })
    expect(info.files[0]?.file).toBe('AGENTS.md')
    await expect(harness.call('rules.pick', {}, 'capture')).resolves.toMatchObject({ ok: false, error: { detail: 'method' } })
    await expect(harness.call('rules.read', { file: '../prefs.json' })).resolves.toMatchObject({ ok: false, error: { code: 'daybook/not-found' } })
    await harness.ok('rules.open')
    expect(harness.platform.openedPaths).toEqual([realpathSync(harness.paths.rulesDir)])
    writeFileSync(join(harness.paths.rulesDir, 'AGENTS.md'), '改过')
    const reset = await harness.ok<RulesInfo>('rules.reset', { files: ['AGENTS.md'] })
    expect(reset.files.every(item => !item.changed)).toBe(true)
    expect(harness.platform.window('main').sentOf('data.changed')).toContainEqual({ kinds: ['rules'] })
  })

  it('换文件夹：没有 AGENTS.md 时问一次，取消不换、放一份只补缺的；改用默认的换回来', async () => {
    const harness = await withInitial()
    const { platform } = harness
    const own = join(harness.home, '..', 'own-rules')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'mine.md'), '我的')
    // 选文件夹时取消
    platform.openAnswers.push(null)
    expect((await harness.ok<RulesInfo>('rules.pick')).isDefault).toBe(true)
    expect(platform.openDialogs.at(-1)?.request).toMatchObject({ directory: true })
    // 问放不放初始版本时取消
    platform.openAnswers.push(own)
    platform.messageBoxAnswers.push(2)
    expect((await harness.ok<RulesInfo>('rules.pick')).isDefault).toBe(true)
    // 不放，直接用
    platform.openAnswers.push(own)
    platform.messageBoxAnswers.push(1)
    await expect(harness.ok<RulesInfo>('rules.pick')).resolves.toMatchObject({ dir: own, isDefault: false, problem: 'no-agents-md' })
    expect((await harness.ok<Prefs>('prefs.get')).agent.rulesDir).toBe(own)
    expect(existsSync(join(own, 'AGENTS.md'))).toBe(false)
    // 放一份
    platform.openAnswers.push(own)
    platform.messageBoxAnswers.push(0)
    await expect(harness.ok<RulesInfo>('rules.pick')).resolves.toMatchObject({ dir: own, problem: null })
    expect(readFileSync(join(own, 'mine.md'), 'utf8')).toBe('我的')
    // 已经有入口文件的不再问
    platform.openAnswers.push(own)
    await harness.ok('rules.pick')
    expect(platform.messageBoxes).toHaveLength(3)
    await expect(harness.ok<RulesInfo>('rules.useDefault')).resolves.toMatchObject({ dir: harness.paths.rulesDir, isDefault: true })
    // 选中默认文件夹等于用默认的
    platform.openAnswers.push(harness.paths.rulesDir)
    await harness.ok('rules.pick')
    expect((await harness.ok<Prefs>('prefs.get')).agent.rulesDir).toBeNull()
  })
})
