// 和内置 Agent 的对话接进主进程（V0.1.9 design-spec 1、2.4、2.5）：真实的 Companion、socket、数据库和 MCP 监听，Host 和模型由测试扮演。
// 一句话从 talk.send 走到 Host 收到 agent.send，扮演模型的一方拿着交过来的地址和口令连 MCP、交预览，用户点写入后落库。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { wireAi } from '../../../src/app/main/ai-wiring.ts'
import { wireDataIoInto } from '../../../src/app/main/dataio-wiring.ts'
import { wireGen } from '../../../src/app/main/gen-wiring.ts'
import { wireMcp } from '../../../src/app/main/mcp-wiring.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import { wireTalks } from '../../../src/app/main/talk-wiring.ts'
import type { McpInfo } from '../../../src/shared/app-api.ts'
import type { AgentSendParams, HostState } from '../../../src/shared/protocol.ts'
import type { Talk, TalkChat } from '../../../src/shared/talk.ts'
import type { CalendarData, Task } from '../../../src/shared/types.ts'
import { startCompanion, type Harness, type HarnessOptions } from './infra/companion-harness.ts'
import { RESTORE_WORKER } from './infra/dataio.ts'
import type { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('talk-wiring')
const running: Harness[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
})

/** 条件要经 IPC 去问的（infra 的 waitUntil 只收同步的条件，给它异步函数会当场通过）。 */
async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  }
}

const RULE = '# 总则\n\nSECRET-RULE 先看日程。\n'
const STATE: HostState = {
  materialBudget: 24_000, appearance: { locale: 'zh', theme: 'light' }, model: { available: true, name: 'fake' }, pagesOnline: 0, agent: { available: true },
}

async function start(options: Omit<HarnessOptions, 'wire'> & { silenceMs?: number } = {}): Promise<Harness> {
  const root = tempDir()
  const sockets = join(root, 'sockets')
  mkdirSync(sockets, { recursive: true, mode: 0o700 })
  const home = join(root, 'daybook')
  const { before, silenceMs, ...rest } = options
  const harness = await startCompanion(home, {
    ...rest,
    before: (paths) => {
      mkdirSync(paths.rulesDir, { recursive: true })
      writeFileSync(join(paths.rulesDir, 'AGENTS.md'), RULE)
      before?.(paths)
    },
    wire: (companion) => {
      // 和入口 index.ts 同一个顺序
      const mcp = wireMcp(companion, { tokenFile: companionPaths(home).mcpTokenFile })
      const talks = wireTalks(companion, {
        endpoint: mcp.talkEndpoint, onReady: mcp.onTalksReady, ...(silenceMs === undefined ? {} : { silenceMs }),
      })
      wireAi(companion, {
        onReady: (ai) => {
          mcp.onAiReady(ai)
          talks.onAiReady(ai)
        },
      })
      wireGen(companion, { agentPort: mcp.agentPort, onReady: mcp.onGenReady })
      wireDataIoInto(companion, { workerFile: RESTORE_WORKER, testing: { sockets: { tmpdir: sockets, xdgRuntimeDir: '' } } })
    },
  })
  running.push(harness)
  return harness
}

/** 扮演 dsh 插件：记下每次 agent.send，回一个会话 ID。 */
async function agentHost(harness: Harness): Promise<{ host: FakeHost; sends: AgentSendParams[]; cancels: string[] }> {
  const host = await harness.connect({ profile: 'web' })
  const sends: AgentSendParams[] = []
  const cancels: string[] = []
  host.handle('agent.send', (params) => {
    sends.push(params)
    return { sessionId: params.sessionId ?? 'ses-1' }
  })
  host.handle('agent.cancel', ({ talkId }) => {
    cancels.push(talkId)
    return {}
  })
  host.peer.notify('host.state', STATE)
  await until(async () => (await harness.ok<{ hosts: Array<{ agentAvailable: boolean }> }>('app.status')).hosts[0]?.agentAvailable === true)
  return { host, sends, cancels }
}

interface RpcReply {
  status: number
  result?: { isError?: boolean; content: Array<{ text: string }>; tools: Array<{ name: string; description: string }> }
  error?: { code: number }
}

/** 最小的 MCP 客户端。 */
async function rpc(url: string, token: string, method: string, params?: unknown): Promise<RpcReply> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }),
  })
  return { status: response.status, ...(await response.json() as Omit<RpcReply, 'status'>) }
}

interface ToolReply { isError: boolean; text: string; json: Record<string, unknown> }

async function tool(at: { url: string; token: string }, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const { result } = await rpc(at.url, at.token, 'tools/call', { name, arguments: args })
  const text = result?.content[0]?.text ?? ''
  const match = /<daybook_result[^>]*>\n([\s\S]*)\n<\/daybook_result>/.exec(text)
  return { isError: result?.isError === true, text, json: match === null ? {} : JSON.parse(match[1]!) as Record<string, unknown> }
}

const talkOf = (harness: Harness, id: string): Promise<Talk> => harness.ok<Talk>('talk.get', { id })
const say = async (harness: Harness, text: string, talkId: string | null = null): Promise<string> => (await harness.ok<{ talkId: string }>('talk.send', { talkId, text })).talkId

const WRITE = { n: 1, kind: 'task_block', title: '写方案', start: '2026-11-11T14:00', end: '2026-11-11T16:00' }

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => {
    probe.listen(0, '127.0.0.1', resolve)
  })
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => {
    probe.close(resolve)
  })
  return port
}

describe('一句话走到写入', () => {
  it('发给 Host → 模型连上内置 MCP、看日程、交预览 → 两个窗口都看到 → 点写入落库；模型写不了', async () => {
    const harness = await start()
    const { host, sends } = await agentHost(harness)
    const talkId = await say(harness, '下午两点到四点写方案')
    expect(talkId).toMatch(/^tlk_/)
    expect((await talkOf(harness, talkId)).busy).toMatchObject({ step: 'thinking' })
    await waitUntil(() => sends.length === 1)
    const { mcp, system, text, round, chatId } = sends[0]!
    expect(system).toContain('SECRET-RULE 先看日程。')
    expect(text).toContain('现在：2026-11-11 周三 09:00')
    expect(text.endsWith('下午两点到四点写方案')).toBe(true)
    expect(mcp.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/dsh/${chatId}$`))

    const init = await rpc(mcp.url, mcp.token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    expect(init.status).toBe(200)
    const names = (await rpc(mcp.url, mcp.token, 'tools/list')).result?.tools.map(item => item.name)
    expect(names).toEqual(['daybook_list_projects', 'daybook_list_tasks', 'daybook_get_task', 'daybook_get_schedule', 'daybook_list_entries', 'daybook_search', 'daybook_preview'])
    for (const name of ['daybook_create_tasks', 'daybook_update_time_blocks', 'daybook_plan_start', 'daybook_submit_result']) {
      expect((await rpc(mcp.url, mcp.token, 'tools/call', { name, arguments: { items: [{ title: 'x' }] } })).error?.code, name).toBe(-32602)
    }

    host.peer.notify('agent.event', { talkId, round, type: 'tool', name: 'daybook_get_schedule' })
    await until(async () => (await talkOf(harness, talkId)).busy?.step === 'reading-schedule')
    expect((await tool(mcp, 'daybook_get_schedule', { from: '2026-11-11', to: '2026-11-11' })).json).toMatchObject({ plan: [] })
    const shown = await tool(mcp, 'daybook_preview', { items: [WRITE] })
    expect(shown.json).toMatchObject({ outcome: 'shown', items: [{ n: 1, title: '写方案' }] })
    // 预览一到就能写，不等这一轮说完；到这里库里还什么都没有
    expect(await talkOf(harness, talkId)).toMatchObject({ busy: null, live: true, previews: [{ items: [{ n: 1, title: '写方案' }] }] })
    expect(await harness.ok('tasks.list', {})).toEqual([])
    host.peer.notify('agent.event', { talkId, round, type: 'done', text: '', usage: null, model: null })
    for (const kind of ['main', 'capture'] as const) {
      const events = harness.platform.window(kind).sentOf('talk.event') as Array<{ talk?: Talk; chat?: TalkChat }>
      expect(events.some(({ talk }) => talk?.id === talkId && talk.live), kind).toBe(true)
      // 有了当天的对话，两个窗口都能开新的
      expect(events.some(({ chat }) => chat?.started === true), kind).toBe(true)
    }

    // 小窗里也能点写入
    expect(await harness.ok('talk.write', { talkId }, 'capture')).toMatchObject({ wrote: [1], left: [] })
    const [listed] = await harness.ok<Array<{ task: Task }>>('tasks.list', {})
    expect(listed?.task).toMatchObject({ title: '写方案', status: 'todo' })
    const day = await harness.ok<CalendarData>('blocks.range', { from: Date.UTC(2026, 10, 10, 16), to: Date.UTC(2026, 10, 11, 16) })
    const slot = { startAt: Date.UTC(2026, 10, 11, 6), endAt: Date.UTC(2026, 10, 11, 8) }
    expect(day.blocks).toMatchObject([{ block: { taskId: listed?.task.id, ...slot } }])
    expect(harness.logger.find('mcp.call')?.fields).toMatchObject({ agent: 'dsh' })
    expect(harness.logger.dump()).not.toMatch(/写方案|SECRET-RULE/)
    expect(harness.logger.dump()).not.toContain(mcp.token)
  })

  it('接着说同一段：带着会话 ID；没变的日程不再带；预览不合格时让模型照着改', async () => {
    const harness = await start()
    const { host, sends } = await agentHost(harness)
    const talkId = await say(harness, '写方案')
    await waitUntil(() => sends.length === 1)
    const first = sends[0]!
    const bad = await tool(first.mcp, 'daybook_preview', { items: [{ n: 1, kind: 'task_block', title: '写方案' }] })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('start')
    await tool(first.mcp, 'daybook_preview', { items: [WRITE] })
    host.peer.notify('agent.event', { talkId, round: first.round, type: 'done', text: '', usage: null, model: null })
    await say(harness, '第 1 条推迟半小时', talkId)
    await waitUntil(() => sends.length === 2)
    expect(sends[1]).toMatchObject({ talkId, sessionId: 'ses-1' })
    expect(sends[1]!.round).toBeGreaterThan(first.round)
    expect(sends[1]!.text).not.toContain('<daybook_data>')
    expect(sends[1]!.text).toContain('"start":"2026-11-11T14:00"')
  })
})

describe('没有结果的几种情形', () => {
  it('dsh 没开：新框里说的直接存成想法；已有的一段标成 offline', async () => {
    const harness = await start()
    const noted = await say(harness, '记得买牛奶')
    expect(await talkOf(harness, noted)).toMatchObject({ kind: 'note' })
    const { host, sends } = await agentHost(harness)
    const talkId = await say(harness, '写方案')
    await waitUntil(() => sends.length === 1)
    await tool(sends[0]!.mcp, 'daybook_preview', { items: [WRITE] })
    await host.bye()
    await until(async () => (await harness.ok<{ hosts: unknown[] }>('app.status')).hosts.length === 0)
    await say(harness, '改到三点', talkId)
    expect(await talkOf(harness, talkId)).toMatchObject({ busy: null, live: true, problem: { kind: 'offline' } })
  })

  it('等着的时候连接断了、60 秒没动静、按了停：都有结果，之后迟到的预览不算数', async () => {
    const harness = await start({ silenceMs: 300 })
    const { host, sends, cancels } = await agentHost(harness)
    const quiet = await say(harness, '写方案')
    await until(async () => (await talkOf(harness, quiet)).problem !== null)
    expect(await talkOf(harness, quiet)).toMatchObject({ busy: null, problem: { kind: 'failed', error: { code: 'daybook/talk/no-response' } } })
    await waitUntil(() => cancels.length === 1)
    const late = await tool(sends[0]!.mcp, 'daybook_preview', { items: [WRITE] })
    expect(late.json).toMatchObject({ outcome: 'stale' })
    expect((await talkOf(harness, quiet)).live).toBe(false)

    const lost = await say(harness, '开会')
    await waitUntil(() => sends.length === 2)
    host.socket.destroy()
    await until(async () => (await talkOf(harness, lost)).problem !== null)
    expect(await talkOf(harness, lost)).toMatchObject({ busy: null, problem: { kind: 'offline' } })
  })

  it('数据库不可用：talk.* 照现有办法报错', async () => {
    const harness = await start({
      before: (paths) => {
        mkdirSync(join(paths.dbFile, '..'), { recursive: true })
        writeFileSync(paths.dbFile, 'this is not a sqlite database at all, just text'.repeat(200))
      },
    })
    for (const [method, params] of [['talk.list', {}], ['talk.send', { talkId: null, text: 'x' }]] as const) {
      expect(await harness.call(method, params), method).toMatchObject({ ok: false, error: { code: 'daybook/db/unavailable' } })
    }
  })
})

describe('从备份恢复（库没坏，数据在原来的文件里整体换掉）', () => {
  it('等回话时恢复：dsh 那一轮取消，迟到的预览不落进恢复出来的那一段，它不显示在忙、照样能写入', async () => {
    const harness = await start()
    const { sends, cancels } = await agentHost(harness)
    const talkId = await say(harness, '下午写方案')
    await waitUntil(() => sends.length === 1)
    await tool(sends[0]!.mcp, 'daybook_preview', { items: [WRITE] })
    const file = join(tempDir(), 'backup.json')
    harness.platform.saveAnswers.push(file)
    await harness.ok('data.export')
    await say(harness, '改到三点', talkId)
    await waitUntil(() => sends.length === 2)
    cancels.length = 0

    harness.platform.openAnswers.push(file)
    expect(await harness.ok('data.restore')).toMatchObject({ restored: true })
    await waitUntil(() => cancels.includes(talkId))
    const restored = await talkOf(harness, talkId)
    expect(restored).toMatchObject({ busy: null, live: true, problem: null })
    expect(restored.messages.map(x => x.text)).toEqual(['下午写方案'])
    const late = await tool(sends[1]!.mcp, 'daybook_preview', { items: [{ ...WRITE, start: '2026-11-11T15:00', end: '2026-11-11T17:00' }] })
    // 恢复了别的数据，那个对话就不认了
    expect(late).toMatchObject({ isError: true, text: expect.stringContaining('daybook/not-found') as string })
    expect((await talkOf(harness, talkId)).previews.at(-1)?.items[0]?.startAt).toBe(restored.previews.at(-1)?.items[0]?.startAt)
    expect(await harness.ok('talk.write', { talkId })).toMatchObject({ wrote: [1] })
  })

  it('刚把一次修改并回来就恢复到修改之前：不再标着刚写入，说「撤回」、点撤回都撤得了', async () => {
    const harness = await start()
    const { sends } = await agentHost(harness)
    const talkId = await say(harness, '下午写方案')
    await waitUntil(() => sends.length === 1)
    await tool(sends[0]!.mcp, 'daybook_preview', { items: [WRITE] })
    await harness.ok('talk.write', { talkId })
    const file = join(tempDir(), 'backup.json')
    harness.platform.saveAnswers.push(file)
    await harness.ok('data.export')
    const blockId = (await talkOf(harness, talkId)).results[0]?.objectId
    const child = await say(harness, '改到三点')
    await waitUntil(() => sends.length === 2)
    await tool(sends[1]!.mcp, 'daybook_preview', { items: [{ n: 1, kind: 'move', blockId, start: '2026-11-11T15:00' }] })
    await harness.ok('talk.write', { talkId: child })
    expect(await talkOf(harness, talkId)).toMatchObject({ fresh: true, changedCount: 1 })

    harness.platform.openAnswers.push(file)
    await harness.ok('data.restore')
    expect(await talkOf(harness, talkId)).toMatchObject({ fresh: false, state: 'written' })
    await say(harness, '撤回')
    expect((await talkOf(harness, talkId)).results.map(x => x.undone)).toEqual([true])
  })
})

describe('内置和外部两条路互不相通', () => {
  it('没开「外部 Agent」也能用内置的，不写口令文件；外部开着时两边的口令、路径都打不开对方', async () => {
    const harness = await start()
    const { sends } = await agentHost(harness)
    const talkId = await say(harness, '写方案')
    await waitUntil(() => sends.length === 1)
    const { mcp } = sends[0]!
    expect((await tool(mcp, 'daybook_list_tasks', {})).isError).toBe(false)
    expect(existsSync(harness.paths.mcpTokenFile)).toBe(false)

    const port = await freePort()
    await harness.ok('prefs.update', { patch: { mcp: { enabled: true, port, visibility: 'basic', writeMode: 'direct' } } })
    const info = await harness.ok<McpInfo>('mcp.info')
    expect(info.token).not.toBe(mcp.token)
    const outside = { url: `http://127.0.0.1:${port}/mcp/codex`, token: info.token }
    const { port: insidePort, pathname } = new URL(mcp.url)
    const status = async (url: string, token: string): Promise<number> => (await rpc(url, token, 'tools/list')).status
    expect(await status(outside.url, outside.token)).toBe(200)
    expect(await status(mcp.url, info.token)).toBe(401)
    expect(await status(outside.url, mcp.token)).toBe(401)
    expect(await status(`http://127.0.0.1:${port}${pathname}`, info.token)).toBe(404)
    expect(await status(`http://127.0.0.1:${insidePort}/mcp/codex`, mcp.token)).toBe(404)

    // 外部的 daybook_preview 只核对：库里、对话里都不留东西
    const checked = await tool(outside, 'daybook_preview', { items: [WRITE, { ...WRITE, n: 2, title: '开会', start: '2026-11-11T15:00', end: '2026-11-11T17:00' }] })
    expect(checked.json).toMatchObject({ outcome: 'checked', overlaps: [{ n: 2, with: 1 }] })
    expect(await harness.ok('tasks.list', {})).toEqual([])
    expect((await talkOf(harness, talkId)).previews).toEqual([])
    // 外部照样能写，重叠的那条带上用户的同意
    const slots = [{ title: '写方案', start: '2026-11-11T14:00', end: '2026-11-11T16:00' }, { title: '开会', start: '2026-11-11T15:00', end: '2026-11-11T17:00', allowOverlap: true }]
    expect((await tool(outside, 'daybook_create_time_blocks', { items: slots })).json.results).toMatchObject([{ status: 'created' }, { status: 'created' }])
  })

  it('可见范围各用各的；关掉「外部 Agent」不影响内置的；对话没了就拿不到东西', async () => {
    const harness = await start()
    const { sends } = await agentHost(harness)
    await harness.ok('projects.create', { name: '官网', intent: 'SECRET-INTENT' })
    await say(harness, '写方案')
    await waitUntil(() => sends.length === 1)
    const { mcp, text } = sends[0]!
    expect(text).toContain('SECRET-INTENT')
    expect((await tool(mcp, 'daybook_list_projects', {})).text).toContain('SECRET-INTENT')
    await harness.ok('prefs.update', { patch: { agent: { visibility: 'basic' } } })
    expect((await tool(mcp, 'daybook_list_projects', {})).text).not.toContain('SECRET-INTENT')
    const search = await tool(mcp, 'daybook_search', { query: '官网' })
    expect(search.isError).toBe(true)
    expect(search.text).not.toContain('外部 Agent')
    const gone = mcp.url.replace(/tlk_.*/, `tlk_${'0'.repeat(32)}`)
    // 列工具不核对是哪段对话，真的调用时才核对
    expect((await rpc(gone, mcp.token, 'tools/list')).status).toBe(200)
    expect(await tool({ url: gone, token: mcp.token }, 'daybook_list_projects', {})).toMatchObject({ isError: true })
  })

  it('退出时关掉内置的监听；重启后端口和口令都换', async () => {
    const harness = await start()
    const first = await agentHost(harness)
    await say(harness, '写方案')
    await waitUntil(() => first.sends.length === 1)
    const { mcp } = first.sends[0]!
    await harness.close()
    await expect(rpc(mcp.url, mcp.token, 'tools/list')).rejects.toThrow()
    const again = await start()
    const second = await agentHost(again)
    await say(again, '写方案')
    await waitUntil(() => second.sends.length === 1)
    expect(second.sends[0]?.mcp.token).not.toBe(mcp.token)
  })
})
