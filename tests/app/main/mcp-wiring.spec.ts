// MCP 接进主进程（design-spec 2.4、7、8）：经 companion-harness 起真实的 Companion，按偏好启停监听、口令文件、mcp.info 与 mcp.rotateToken、
// 退出与偏好重置时关闭监听、端口被占用只记日志，以及监听端口上真的能走通 initialize → tools/list → tools/call。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { wireAi } from '../../../src/app/main/ai-wiring.ts'
import { wireDataIoInto } from '../../../src/app/main/dataio-wiring.ts'
import { wireGen } from '../../../src/app/main/gen-wiring.ts'
import { wireMcp } from '../../../src/app/main/mcp-wiring.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import type { GenerationJobView, McpInfo } from '../../../src/shared/app-api.ts'
import type { McpPrefs, Prefs, Project } from '../../../src/shared/types.ts'
import { startCompanion, type Harness, type HarnessOptions } from './infra/companion-harness.ts'
import { RESTORE_WORKER } from './infra/dataio.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('mcp-wiring')
const running: Harness[] = []
const blockers: Server[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
  for (const blocker of blockers.splice(0)) {
    await new Promise<void>((resolve) => {
      blocker.close(() => {
        resolve()
      })
    })
  }
})

const posix = process.platform !== 'win32'

/** 挑一个当前空闲的端口（绑 0 号再放掉）。 */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => {
    probe.listen(0, '127.0.0.1', resolve)
  })
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve()
    })
  })
  return port
}

function mcpPrefs(port: number, overrides: Partial<McpPrefs> = {}): McpPrefs {
  return { enabled: true, port, visibility: 'basic', writeMode: 'confirm', ...overrides }
}

async function start(options: Omit<HarnessOptions, 'wire'> = {}): Promise<Harness> {
  const root = tempDir()
  const sockets = join(root, 'sockets')
  mkdirSync(sockets, { recursive: true, mode: 0o700 })
  const home = join(root, 'daybook')
  const harness = await startCompanion(home, {
    ...options,
    wire: (companion) => {
      // 和入口 index.ts 同一个顺序
      const mcp = wireMcp(companion, { tokenFile: companionPaths(home).mcpTokenFile })
      wireAi(companion, { onReady: mcp.onAiReady })
      wireGen(companion, {
        agentPort: mcp.agentPort,
        onReady: mcp.onGenReady,
      })
      wireDataIoInto(companion, { workerFile: RESTORE_WORKER, testing: { sockets: { tmpdir: sockets, xdgRuntimeDir: '' } } })
    },
  })
  running.push(harness)
  return harness
}

interface Rpc {
  status: number
  json: {
    result?: {
      isError?: boolean
      content: Array<{ text: string }>
      tools: Array<{ name: string }>
      protocolVersion: string
      serverInfo: unknown
      capabilities: unknown
    }
  } | null
}

async function post(port: number, token: string, message: unknown, agent = 'claude-code'): Promise<Rpc> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp/${agent}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(message),
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? null : JSON.parse(text) as Rpc['json'] }
}

function refused(port: number): Promise<unknown> {
  return fetch(`http://127.0.0.1:${port}/mcp/claude-code`, { method: 'POST' }).then(() => 'connected', (error: unknown) => (error as { cause?: { code?: string } }).cause?.code)
}

const info = (harness: Harness): Promise<McpInfo> => harness.ok<McpInfo>('mcp.info')
const setMcp = (harness: Harness, mcp: McpPrefs): Promise<unknown> => harness.ok('prefs.update', { patch: { mcp } })

describe('默认关闭与口令文件', () => {
  it('开关关着：mcp.info 不生成也不给口令（设置页只是看一眼，不会在磁盘上留下口令文件）', async () => {
    const harness = await start()
    expect(await info(harness)).toMatchObject({ enabled: false, status: 'off', token: '' })
    expect(existsSync(harness.paths.mcpTokenFile)).toBe(false)
  })

  it('偏好默认关：打开开关才生成口令；mcp.info 给出偏好、状态和 64 位十六进制口令，口令文件 0600，重复读取不变', async () => {
    const harness = await start()
    await setMcp(harness, mcpPrefs(await freePort()))
    const first = await info(harness)
    expect(first).toMatchObject({ enabled: true, visibility: 'basic', writeMode: 'confirm', status: 'listening' })
    expect(first.token).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(harness.paths.mcpTokenFile, 'utf8').trim()).toBe(first.token)
    if (posix) expect(statSync(harness.paths.mcpTokenFile).mode & 0o777).toBe(0o600)
    expect((await info(harness)).token).toBe(first.token)
  })

  it('口令跨重启不变；文件写坏了（不是 64 位十六进制）重新生成', async () => {
    const harness = await start()
    await setMcp(harness, mcpPrefs(await freePort()))
    const { token } = await info(harness)
    const home = harness.home
    await harness.close()
    running.splice(0)
    const again = await startCompanion(home, {
      wire: (companion) => {
        wireMcp(companion, { tokenFile: companionPaths(home).mcpTokenFile })
      },
    })
    running.push(again)
    // 重启后开关是否保留不是这里要测的；重新打开开关，读到文件里原来的口令
    await setMcp(again, mcpPrefs(await freePort()))
    expect((await info(again)).token).toBe(token)
    // 文件被改坏了：重新生成一个合法的，并写回文件
    await again.close()
    running.splice(0)
    writeFileSync(companionPaths(home).mcpTokenFile, 'not-a-token\n')
    const third = await startCompanion(home, {
      wire: (companion) => {
        wireMcp(companion, { tokenFile: companionPaths(home).mcpTokenFile })
      },
    })
    running.push(third)
    await setMcp(third, mcpPrefs(await freePort()))
    const regenerated = (await info(third)).token
    expect(regenerated).toMatch(/^[0-9a-f]{64}$/)
    expect(regenerated).not.toBe(token)
    expect(readFileSync(companionPaths(home).mcpTokenFile, 'utf8').trim()).toBe(regenerated)
  })

  it('mcp.* 方法只有主窗口能调，参数必须为空', async () => {
    const harness = await start()
    expect((await harness.call('mcp.info', {}, 'capture')).ok).toBe(false)
    expect((await harness.call('mcp.rotateToken', {}, 'capture')).ok).toBe(false)
    expect(await harness.call('mcp.info', { x: 1 })).toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
  })
})

describe('启停监听', () => {
  it('打开开关：监听 127.0.0.1:<端口>；initialize → tools/list → tools/call 走通，调用记进日志', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port))
    const state = await info(harness)
    expect(state).toMatchObject({ enabled: true, port, status: 'listening' })
    expect(harness.logger.find('mcp.listening')?.fields).toEqual({ port })

    const init = await post(port, state.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    expect(init.json?.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'daybook', version: '0.1.0' } })
    expect((await post(port, state.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const listed = await post(port, state.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(listed.json?.result?.tools.map(tool => tool.name)).toContain('daybook_list_projects')

    const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文实验', intent: 'INTENT-SECRET' })
    const called = await post(port, state.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'daybook_list_projects', arguments: {} } }, 'kimi')
    expect(called.json?.result?.isError).toBeUndefined()
    const text = called.json?.result?.content[0]?.text ?? ''
    expect(text).toContain(project.id)
    expect(text).toContain('论文实验')
    expect(text).not.toContain('INTENT-SECRET')
    expect(harness.logger.find('mcp.call')?.fields).toMatchObject({ agent: 'kimi', tool: 'daybook_list_projects', ok: true })
  })

  it('可见范围改了立即生效，不用重启监听', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port))
    const { token } = await info(harness)
    await harness.ok('projects.create', { name: 'P', intent: 'INTENT-VISIBLE' })
    const call = async (): Promise<string> => {
      const reply = await post(port, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daybook_list_projects', arguments: {} } })
      return reply.json?.result?.content[0]?.text ?? ''
    }
    expect(await call()).not.toContain('INTENT-VISIBLE')
    await setMcp(harness, mcpPrefs(port, { visibility: 'full' }))
    expect(await call()).toContain('INTENT-VISIBLE')
    expect(harness.logger.events().filter(event => event === 'mcp.listening')).toHaveLength(1)
  })

  it('改端口：旧端口立即释放，新端口可用；关开关：端口释放', async () => {
    const harness = await start()
    const [one, two] = [await freePort(), await freePort()]
    await setMcp(harness, mcpPrefs(one))
    const { token } = await info(harness)
    expect((await post(one, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    await setMcp(harness, mcpPrefs(two))
    expect(await info(harness)).toMatchObject({ port: two, status: 'listening' })
    expect(await refused(one)).toBe('ECONNREFUSED')
    expect((await post(two, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    await setMcp(harness, mcpPrefs(two, { enabled: false }))
    expect(await info(harness)).toMatchObject({ enabled: false, status: 'off' })
    expect(await refused(two)).toBe('ECONNREFUSED')
  })

  it('启动时偏好里就是开着：不用任何设置修改就监听', async () => {
    const port = await freePort()
    const harness = await start({ prefs: { mcp: mcpPrefs(port) } })
    expect(await info(harness)).toMatchObject({ enabled: true, port, status: 'listening' })
  })

  it('连续快速修改：按最后一次偏好收敛，不留下多余的监听', async () => {
    const harness = await start()
    const [one, two] = [await freePort(), await freePort()]
    await Promise.all([
      setMcp(harness, mcpPrefs(one)),
      setMcp(harness, mcpPrefs(two)),
      setMcp(harness, mcpPrefs(two, { enabled: false })),
      setMcp(harness, mcpPrefs(one)),
    ])
    expect(await info(harness)).toMatchObject({ port: one, status: 'listening' })
    expect(await refused(two)).toBe('ECONNREFUSED')
  })

  it('端口被占用：只记日志，状态 port-in-use，路径 A 照常；换个空闲端口再开就好了', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => {
      blocker.listen(0, '127.0.0.1', resolve)
    })
    blockers.push(blocker)
    const busy = (blocker.address() as AddressInfo).port
    const harness = await start()
    await setMcp(harness, mcpPrefs(busy))
    expect(await info(harness)).toMatchObject({ enabled: true, port: busy, status: 'port-in-use' })
    expect(harness.logger.find('mcp.listen-failed')).toMatchObject({ level: 'warn', fields: { code: 'EADDRINUSE' } })
    await expect(harness.ok('projects.create', { name: '照常' })).resolves.toBeDefined()
    const free = await freePort()
    await setMcp(harness, mcpPrefs(free))
    expect(await info(harness)).toMatchObject({ status: 'listening' })
  })

  it('退出时关闭监听（数据库关闭之前）', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port))
    expect(await info(harness)).toMatchObject({ status: 'listening' })
    await harness.close()
    expect(harness.logger.events()).toContain('mcp.stopped')
    expect(await refused(port)).toBe('ECONNREFUSED')
  })

  it('全量清除并重置偏好：mcp 回到关，端口释放，口令文件不删', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port, { visibility: 'full', writeMode: 'direct' }))
    const { token } = await info(harness)
    await harness.ok('data.clear', { confirmWord: '清除', resetPrefs: true, deleteRuntime: false })
    expect((await harness.ok<Prefs>('prefs.get')).mcp).toEqual({ enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' })
    expect(await refused(port)).toBe('ECONNREFUSED')
    expect(readFileSync(harness.paths.mcpTokenFile, 'utf8').trim()).toBe(token)
    expect(await info(harness)).toMatchObject({ enabled: false, status: 'off', token: '' })
  })

  it('设置页写坏 mcp 字段整次拒绝，监听不变', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port))
    expect(await harness.call('prefs.update', { patch: { mcp: { ...mcpPrefs(port), port: 80 } } })).toMatchObject({ ok: false, error: { code: 'daybook/invalid-params' } })
    expect(await info(harness)).toMatchObject({ port, status: 'listening' })
  })
})

describe('交给 Agent 的复盘任务跟着开关和可见范围（审查 #115）', () => {
  async function startReview(harness: Harness, prefs: McpPrefs): Promise<{ token: string; jobId: string; projectId: string }> {
    await setMcp(harness, prefs)
    const { token } = await info(harness)
    const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文', intent: '' })
    await harness.ok('entries.create', { body: '一条记录', target: { kind: 'project', id: project.id } })
    const started = await post(prefs.port, token, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daybook_review_start', arguments: { projectId: project.id } },
    })
    const text = started.json?.result?.content[0]?.text ?? ''
    const jobId = /"jobId":"([^"]+)"/.exec(text)?.[1] ?? ''
    expect(jobId, text).not.toBe('')
    return { token, jobId, projectId: project.id }
  }

  const stateOf = async (harness: Harness, jobId: string): Promise<string | undefined> => (await harness.ok<GenerationJobView[]>('gen.jobs')).find(job => job.jobId === jobId)?.state

  it('可见范围从「全部内容」降到「标题与日程」：在途的任务结束为已取消，同类任务的名额释放', async () => {
    const harness = await start()
    const prefs = mcpPrefs(await freePort(), { visibility: 'full' })
    const { token, jobId, projectId } = await startReview(harness, prefs)
    expect(await stateOf(harness, jobId)).toBe('streaming')
    await setMcp(harness, { ...prefs, visibility: 'basic' })
    await info(harness)
    expect(await stateOf(harness, jobId)).toBe('cancelled')
    // 升回「全部内容」后可以再开一份复盘（没有被旧任务占着名额）
    await setMcp(harness, prefs)
    await info(harness)
    const again = await post(prefs.port, token, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'daybook_review_start', arguments: { projectId } },
    })
    expect(again.json?.result?.isError).not.toBe(true)
  })

  it('关掉开关：在途的任务结束为已取消', async () => {
    const harness = await start()
    const prefs = mcpPrefs(await freePort(), { visibility: 'full' })
    const { jobId } = await startReview(harness, prefs)
    await setMcp(harness, { ...prefs, enabled: false })
    await info(harness)
    expect(await stateOf(harness, jobId)).toBe('cancelled')
  })

  it('只改端口、写入方式时不取消', async () => {
    const harness = await start()
    const prefs = mcpPrefs(await freePort(), { visibility: 'full' })
    const { jobId } = await startReview(harness, prefs)
    await setMcp(harness, { ...prefs, writeMode: 'direct' })
    await setMcp(harness, { ...prefs, writeMode: 'direct', port: await freePort() })
    await info(harness)
    expect(await stateOf(harness, jobId)).toBe('streaming')
  })
})

describe('重新生成口令', () => {
  it('立即生效：旧口令 401，新口令可用，文件里是新口令（0600），日志不含口令', async () => {
    const harness = await start()
    const port = await freePort()
    await setMcp(harness, mcpPrefs(port))
    const before = await info(harness)
    expect((await post(port, before.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    const after = await harness.ok<McpInfo>('mcp.rotateToken')
    expect(after.token).toMatch(/^[0-9a-f]{64}$/)
    expect(after.token).not.toBe(before.token)
    expect(after.status).toBe('listening')
    expect((await post(port, before.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401)
    expect((await post(port, after.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    expect(readFileSync(harness.paths.mcpTokenFile, 'utf8').trim()).toBe(after.token)
    if (posix) expect(statSync(harness.paths.mcpTokenFile).mode & 0o777).toBe(0o600)
    expect(harness.logger.events()).toContain('mcp.token-rotated')
    expect(harness.logger.dump()).not.toContain(before.token)
    expect(harness.logger.dump()).not.toContain(after.token)
  })
})

describe('CompanionExtension 的 prefsChanged、stopping 钩子', () => {
  it('启动时带着读入的偏好调一次；只有 mcp 变了才再调；出错只记日志，修改照常生效', async () => {
    const seen: Array<McpPrefs> = []
    let fail = false
    const root = tempDir()
    const harness = await startCompanion(join(root, 'daybook'), {
      prefs: { mcp: mcpPrefs(40123, { enabled: false }) },
      wire: (companion) => {
        companion.extend(() => ({
          prefsChanged: (prefs) => {
            seen.push(prefs.mcp)
            if (fail) throw new Error('boom')
          },
        }))
      },
    })
    running.push(harness)
    expect(seen).toEqual([mcpPrefs(40123, { enabled: false })])
    await harness.ok('prefs.update', { patch: { weekStart: 0 } })
    expect(seen).toHaveLength(1)
    fail = true
    await expect(setMcp(harness, mcpPrefs(40124, { enabled: false }))).resolves.toBeDefined()
    expect(seen).toHaveLength(2)
    expect(harness.logger.find('extension.prefs-changed-failed')).toMatchObject({ level: 'warn', fields: { error: 'Error' } })
    expect((await harness.ok<Prefs>('prefs.get')).mcp.port).toBe(40124)
  })

  it('stopping 出错不拦退出：后面的收尾照常做', async () => {
    const root = tempDir()
    const harness = await startCompanion(join(root, 'daybook'), {
      wire: (companion) => {
        companion.extend(() => ({
          stopping: () => Promise.reject(new Error('boom')),
        }))
      },
    })
    running.push(harness)
    await harness.close()
    expect(harness.logger.find('extension.stopping-failed')).toMatchObject({ level: 'warn', fields: { error: 'Error' } })
    expect(harness.platform.exits.length).toBeGreaterThan(0)
  })
})
