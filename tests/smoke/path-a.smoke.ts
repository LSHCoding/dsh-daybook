// 路径 A 的冒烟：用真实 Electron 启动构建好的小程序（--daybook-mode=e2e，临时数据目录），以 Host 身份完成双向认证后，
// 经 e2e.run 按需求 4.1 的九步走一遍。e2e.run 的 call 以主窗口的身份走和界面完全相同的方法表（同样的校验、同一套领域服务、
// 同一个 SQLite 库），所以这里验证的是真实小程序的数据链路，全程没有 dsh、没有模型。
// 全局快捷键、焦点交还给 IDE、菜单栏图标的状态这些只能在界面上看的部分，在 testing-plan 7.2–7.4 的手工清单里验收。

import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppMethod, AppParams, AppResult } from '../../src/shared/app-api.ts'
import { PROTOCOL_VERSION, type DiscoveryFile } from '../../src/shared/protocol.ts'
import type { Entry, EntryView, TimelineItem } from '../../src/shared/types.ts'
import {
  authenticate,
  companionEnv,
  connectHost,
  isPipe,
  killProcess,
  needsNoSandbox,
  spawnCompanion,
  waitForDiscovery,
  type CompanionProcess,
  type HostConnection,
} from './companion-helpers.ts'
import { appDir, built, obtainRuntime, readJson, readToken } from './runtime-helpers.ts'

const START_TIMEOUT_MS = 120_000
const CALL_TIMEOUT_MS = 20_000

/** 本机时区里「今天往后 days 天的 h:m」的时间点。 */
function at(days: number, hour: number, minute: number): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + days)
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/** 本机时区里「今天往后 days 天」的日历日 YYYY-MM-DD。 */
function localDate(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function newRequestId(): string {
  return `smoke-${randomBytes(8).toString('hex')}`
}

describe.skipIf(!built)(built ? 'path A through the real companion' : 'path A (skipped: lib/app/main.cjs is missing, run pnpm build)', () => {
  let home = ''
  let proc: CompanionProcess | undefined
  let discovery: DiscoveryFile | undefined
  let host: HostConnection | undefined

  /** 经 e2e.run 调用界面用的方法；失败时把错误码写进异常。 */
  async function call<M extends AppMethod>(method: M, params: AppParams<M>): Promise<AppResult<M>> {
    if (host === undefined) throw new Error('not connected; see the first failure')
    const result = await host.peer.request('e2e.run', { command: { action: 'call', params: { method, params } } }, { timeoutMs: CALL_TIMEOUT_MS })
    if (!result.ok) throw new Error(`${method} failed: ${result.error?.code ?? 'unknown'} ${result.error?.detail ?? ''}`)
    return result.data as AppResult<M>
  }

  beforeAll(async () => {
    const appPackage = readJson(join(appDir, 'package.json'), 'lib/app/package.json')
    const build = readJson(join(appDir, 'build.json'), 'lib/app/build.json')
    const install = await obtainRuntime()
    home = mkdtempSync(join(tmpdir(), 'daybook-path-a-'))
    const sandboxArgs = process.platform === 'linux' && await needsNoSandbox(install.executable) ? ['--no-sandbox'] : []
    const env = companionEnv(process.env, process.platform)
    proc = spawnCompanion(install.executable, [appDir, `--daybook-home=${home}`, '--daybook-mode=e2e', ...sandboxArgs], env, 'path-a')
    discovery = await waitForDiscovery(join(home, 'run', 'companion.json'), proc, START_TIMEOUT_MS)
    const token = await readToken(join(home, 'run', 'token'), proc)
    host = await connectHost(discovery.endpoint)
    await authenticate(host, token, {
      protocol: PROTOCOL_VERSION,
      hostVersion: typeof appPackage.version === 'string' ? appPackage.version : '',
      hostBuild: typeof build.hash === 'string' ? build.hash : '',
      profile: 'smoke-path-a',
      pid: process.pid,
      desktop: false,
      e2e: true,
    })
  }, 20 * 60_000)

  afterAll(async () => {
    host?.close()
    await killProcess(proc)
    const endpoint = discovery?.endpoint
    if (endpoint !== undefined && !isPipe(endpoint) && /^daybook-.*\.sock$/.test(basename(endpoint))) rmSync(endpoint, { force: true })
    if (home !== '') rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }, 60_000)

  it('walks the nine steps of requirements 4.1 without dsh or a model', async () => {
    // 1. 新建项目，写下意图
    const { project } = await call('projects.create', { name: '完成一个小规模方案验证', intent: '两周内用真实数据比较两种方案的误差' })
    expect(project.intent).toContain('误差')

    // 2. 三个任务，其中一个填截止日期和预计投入
    const main = await call('tasks.create', { projectId: project.id, title: '整理评价标准', dueDate: localDate(5), estimateMinutes: 120 })
    await call('tasks.create', { projectId: project.id, title: '准备对比数据' })
    await call('tasks.create', { projectId: project.id, title: '写验证小结' })
    expect(main.dueDate).toBe(localDate(5))
    expect(main.estimateMinutes).toBe(120)

    // 3. 明天上午、后天各排一个时间块
    const tomorrow = { kind: 'task' as const, taskId: main.id, title: '', startAt: at(1, 9, 0), endAt: at(1, 10, 30), note: '' }
    const check = await call('blocks.check', { draft: tomorrow })
    expect(check.errors).toEqual([])
    const block = await call('blocks.create', { draft: tomorrow, acceptOverlap: false })
    await call('blocks.create', { draft: { ...tomorrow, startAt: at(2, 14, 0), endAt: at(2, 15, 0) }, acceptOverlap: false })

    // 4. 日常时间块「周会」
    const busy = await call('blocks.create', {
      draft: { kind: 'routine', taskId: null, title: '周会', startAt: at(1, 15, 0), endAt: at(1, 16, 0), note: '' }, acceptOverlap: false,
    })
    expect(busy.taskId).toBeNull()

    // 5. 开始计时
    const session = await call('sessions.start', { taskId: main.id, blockId: block.id })
    expect(session.status).toBe('running')

    // 6. 快速记录：默认归属是进行中的会话
    const running = await call('capture.state', {})
    expect(running.target.rule).toBe('running-session')
    expect(running.target.title).toBe('整理评价标准')
    const first = await call('capture.save', { text: '评价标准先定成误差 < 5%，下周复核', target: null, clientRequestId: newRequestId() })
    expect(first.entry.sessionId).toBe(session.id)
    expect(first.entry.taskId).toBe(main.id)

    // 7. 暂停去开会：暂停的会话不作为自动归属，用户改到项目「周会纪要」
    expect((await call('sessions.pause', { id: session.id })).status).toBe('paused')
    const paused = await call('capture.state', {})
    expect(paused.target.rule).toBe('inbox')
    const { project: minutes } = await call('projects.create', { name: '周会纪要' })
    const second = await call('capture.save', {
      text: '周会：误差的口径要和对方再确认一次', target: { kind: 'project', id: minutes.id }, clientRequestId: newRequestId(),
    })
    expect(second.entry.projectId).toBe(minutes.id)
    expect(second.entry.sessionId).toBeNull()

    // 8. 继续、结束：没有总结表单，任务保持未完成
    expect((await call('sessions.resume', { id: session.id })).status).toBe('running')
    expect((await call('sessions.end', { id: session.id })).status).toBe('ended')

    // 9. 任务详情：两个计划块、一次会话、一条记录；项目时间线有会上那条；搜索能找到两条
    const detail = await call('tasks.detail', { id: main.id })
    expect(detail.item.task.status).not.toBe('done')
    expect(detail.blocks).toHaveLength(2)
    expect(detail.sessions).toHaveLength(1)
    expect(detail.entries.map((view: EntryView) => view.entry.id)).toEqual([first.entry.id])
    const minutesDetail = await call('projects.get', { id: minutes.id })
    const timelineEntries = minutesDetail.timeline
      .filter((item: TimelineItem): item is Extract<TimelineItem, { kind: 'entry' }> => item.kind === 'entry')
      .map(item => item.entry.entry.id)
    expect(timelineEntries).toContain(second.entry.id)
    const found = await call('search.query', { text: '误差', includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
    const foundIds = found.hits.map(hit => hit.id)
    const saved: Entry[] = [first.entry, second.entry]
    for (const entry of saved) expect(foundIds).toContain(entry.id)
    console.log(`[smoke] path A: 2 projects, 3 tasks, 3 blocks, 1 session, 2 entries; search '误差' returned ${found.hits.length} hits`)
  }, 5 * 60_000)
})
