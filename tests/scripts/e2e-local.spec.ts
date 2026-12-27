import { execFile, spawn, spawnSync, type ChildProcess, type ExecFileException } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = new URL('../../scripts/e2e-local.mjs', import.meta.url)

interface Processes {
  home: string
  dshPid: number
  appPid: number
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

// macOS 和 Linux 的脚本使用独立进程组，假 npx 和真实的本机端到端脚本走同一条路径。
describe.skipIf(process.platform === 'win32')('本机端到端脚本的故障收尾', () => {
  it.each(['startup', 'login'])('%s 失败后退出，结束 dsh 和小程序，再删临时目录', async (phase) => {
    const dir = mkdtempSync(join(tmpdir(), 'daybook-e2e-test-'))
    const marker = join(dir, 'processes.json')
    let processes: Processes | undefined
    let app: ChildProcess | undefined
    try {
      mkdirSync(join(dir, 'scripts'))
      mkdirSync(join(dir, 'lib', 'app'), { recursive: true })
      writeFileSync(join(dir, 'lib', 'index.js'), '')
      writeFileSync(join(dir, 'lib', 'app', 'main.cjs'), '')
      const scriptFile = join(dir, 'scripts', 'e2e-local.mjs')
      writeFileSync(scriptFile, readFileSync(script))

      // 只加速 120 秒的启动等待；其余进程和网络行为是真实的，且全部在临时目录或环回地址上。
      const preload = join(dir, 'startup-timeout.mjs')
      writeFileSync(preload, `
const original = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 120_000 ? 1000 : ms, ...args)
`)
      writeFileSync(join(dir, 'npx'), `#!${process.execPath}
const { createServer } = require('node:http')
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
if (!process.argv.includes('--port')) process.exit(0)

const home = process.env.DSH_HOME
const appPid = Number(process.env.DAYBOOK_TEST_APP_PID)
const dataDir = join(home, 'daybook')
const runDir = join(dataDir, 'run')
mkdirSync(runDir, { recursive: true })
writeFileSync(join(runDir, 'companion.json'), JSON.stringify({ pid: appPid, dataDir }))
writeFileSync(process.env.DAYBOOK_TEST_PROCESSES, JSON.stringify({ home, dshPid: process.pid, appPid }))

if (process.env.DAYBOOK_TEST_FAILURE === 'login') {
  const server = createServer(request => request.socket.destroy())
  server.listen(0, '127.0.0.1', () => {
    console.log('dsh web: http://127.0.0.1:' + server.address().port + '/login')
  })
} else {
  setInterval(() => {}, 1000)
}
`, { mode: 0o700 })

      // 这个假小程序由测试进程回收，即使 CI 容器里的 PID 1 不回收子进程也能验证它已退出。
      app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
      const appPid = app.pid
      if (appPid === undefined) throw new Error('failed to start the test companion')
      const run = await new Promise<{ error: ExecFileException | null; stdout: string }>((resolve) => {
        execFile(process.execPath, ['--import', preload, scriptFile], {
          encoding: 'utf8',
          timeout: 6500,
          killSignal: 'SIGKILL',
          env: {
            ...process.env,
            PATH: dir + delimiter + (process.env.PATH ?? ''),
            HOME: dir,
            TMPDIR: dir,
            DAYBOOK_TEST_APP_PID: String(appPid),
            DAYBOOK_TEST_PROCESSES: marker,
            DAYBOOK_TEST_FAILURE: phase,
          },
        }, (error, stdout) => {
          resolve({ error, stdout })
        })
      })
      processes = JSON.parse(readFileSync(marker, 'utf8')) as Processes
      expect(run.stdout).toContain(phase === 'startup' ? 'no dsh web address printed' : 'fetch failed')
      expect(run.error).toMatchObject({ code: 1, killed: false })
      expect(alive(processes.dshPid)).toBe(false)
      expect(alive(processes.appPid)).toBe(false)
      expect(existsSync(processes.home)).toBe(false)
    } finally {
      if (processes !== undefined) kill(-processes.dshPid)
      if (app?.pid !== undefined) kill(-app.pid)
      rmSync(dir, { force: true, recursive: true })
    }
  }, 10_000)
})

describe('未登记范围的工具链路', () => {
  it.each(['daybook_scope', 'daybook_materials', 'cua_run_code', 'pick', 'none'])('工具故障为 %s 时，退出状态反映真实检查结果', (tool) => {
    const dir = mkdtempSync(join(tmpdir(), 'daybook-e2e-tools-'))
    try {
      mkdirSync(join(dir, 'scripts'))
      mkdirSync(join(dir, 'lib', 'app'), { recursive: true })
      writeFileSync(join(dir, 'lib', 'index.js'), '')
      writeFileSync(join(dir, 'lib', 'app', 'main.cjs'), '')
      const scriptFile = join(dir, 'scripts', 'e2e-local.mjs')
      writeFileSync(scriptFile, readFileSync(script))
      const preload = join(dir, 'mock-dsh.mjs')
      writeFileSync(preload, `
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
const require = createRequire(import.meta.url)
const child = require('node:child_process')
const timers = require('node:timers/promises')
const processes = new Map()
let mockAppAlive = true
let discovery
const appPid = 900001
let heartbeatAt = 0
let talk
let model
let pick = { model: null, effort: null }
child.execFileSync = () => ''
child.spawn = (_bin, _args, { env }) => {
  model = env.DEEPSEEK_BASE_URL
  const data = join(env.DSH_HOME, 'daybook')
  discovery = join(data, 'run', 'companion.json')
  mkdirSync(join(data, 'run'), { recursive: true })
  mkdirSync(join(data, 'app', 'copy'), { recursive: true })
  mkdirSync(join(data, 'app', 'boot'), { recursive: true })
  writeFileSync(join(data, 'app', 'copy', '.ready'), '')
  writeFileSync(join(data, 'app', 'boot', 'main.cjs'), '')
  writeFileSync(join(data, 'app', 'boot', 'package.json'), '')
  if (!existsSync(discovery)) writeDiscovery()
  const proc = new EventEmitter()
  Object.assign(proc, { pid: 900002 + processes.size, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() })
  processes.set(proc.pid, proc)
  queueMicrotask(() => proc.stdout.emit('data', 'dsh web: http://127.0.0.1:9999/login'))
  return proc
}
function writeDiscovery() {
  writeFileSync(discovery, JSON.stringify({ pid: appPid, heartbeatAt: ++heartbeatAt }))
}
process.kill = (pid, signal) => {
  if (pid === appPid && mockAppAlive) {
    if (signal === 'SIGTERM') mockAppAlive = false
    return true
  }
  const proc = processes.get(-pid)
  if (proc?.exitCode === null) {
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return true
  }
  throw Object.assign(new Error('stub process exited'), { code: 'ESRCH' })
}
const realDelay = timers.setTimeout
timers.setTimeout = async (duration, value, options) => {
  if (duration === 12_000) writeDiscovery()
  if ([3_000, 12_000, 20_000].includes(duration)) return value
  return await realDelay(duration, value, options)
}
syncBuiltinESMExports()

let capture = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url, { body } = {}) => {
  const path = new URL(url).pathname
  if (path === '/login') return new Response()
  if (path.endsWith('/status')) return Response.json({
    runtime: { state: 'ready' }, companion: { state: 'connected', pid: appPid }, launcherPath: discovery,
  })
  const { command } = JSON.parse(body)
  if (command.action === 'host.counters') return Response.json({ ok: true, data: { coachStart: 0, genStart: 0 } })
  if (command.action === 'host.tool') {
    const name = command.params.name
    if (name === process.env.DAYBOOK_TEST_UNAVAILABLE_TOOL) return Response.json({ ok: false, error: { code: 'daybook/host/unavailable' } })
    const value = name === 'daybook_scope' ? { attached: false, titles: ['整理评价标准'] } : { attached: false, items: [] }
    return Response.json({ ok: true, data: { value } })
  }
  const { method, params } = command.params
  let data = { id: 'row' }
  if (method === 'projects.create') data = { project: { id: params.name === '周会纪要' ? 'meeting' : 'project' } }
  if (method === 'capture.state') data = { target: { rule: capture === 0 ? 'running-session' : 'inbox' } }
  if (method === 'capture.save') data = { entry: ++capture === 1 ? { id: 'first', sessionId: 'row' } : { id: 'second', projectId: 'meeting' } }
  if (method === 'tasks.detail') data = { item: { task: { status: 'todo' } }, blocks: [{}, {}], sessions: [{}], entries: [{}] }
  if (method === 'projects.get') data = { timeline: [{ kind: 'entry', entry: { entry: { id: 'second' } } }] }
  if (method === 'app.status') data = { hosts: [{ agentAvailable: true }] }
  if (method === 'models.list') data = { options: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ provider: 'deepseek-official', model: id, name: id, efforts: [] })), fallback: { provider: 'deepseek-official', model: 'deepseek-flash' } }
  if (method === 'models.pick') pick = params.pick
  if (method === 'talk.send') {
    // 选了却没用上：小程序或 Host 哪一处漏传都是这样
    const used = process.env.DAYBOOK_TEST_UNAVAILABLE_TOOL === 'pick' ? { model: null, effort: null } : pick
    // dsh 每次请求模型都带着全部工具；cua_run_code 是别的插件混进来的
    const names = ['mcp__daybook__daybook_preview', ...process.env.DAYBOOK_TEST_UNAVAILABLE_TOOL === 'cua_run_code' ? ['cua_run_code'] : []]
    const reply = await realFetch(model + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: used.model?.model ?? 'deepseek-flash', thinking: { type: used.effort === null ? 'disabled' : 'enabled' }, output_config: { effort: used.effort }, tools: names.map(name => ({ name })), messages: [{ role: 'user', content: params.text }] }) })
    const [, input] = /"partial_json":"(.*)"}}/.exec(await reply.text())
    talk = { busy: null, live: true, previews: [JSON.parse(JSON.parse('"' + input + '"'))] }
    data = { talkId: 'talk' }
  }
  if (method === 'talk.get') data = talk
  if (method === 'talk.write') data = { wrote: [1] }
  if (method === 'tasks.list') data = [{ task: talk.previews[0].items[0] }]
  if (method === 'search.query') data = { hits: [{ id: 'first' }, { id: 'second' }] }
  return Response.json({ ok: true, data })
}
`)
      const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, scriptFile], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, HOME: dir, DSH_HOME: dir, TMPDIR: dir, DAYBOOK_TEST_UNAVAILABLE_TOOL: tool },
      })
      expect(run.error).toBeUndefined()
      expect(run.stdout).toContain('PASS  same companion process (no second instance)')
      expect(run.stdout).not.toContain('SKIP')
      if (tool === 'none') {
        expect(run.status).toBe(0)
        expect(run.stdout).toContain('28/28 checks passed')
      } else if (tool === 'cua_run_code') {
        expect(run.stdout).toContain('FAIL  the agent only gets daybook tools  (cua_run_code)')
        expect(run.status).toBe(1)
      } else if (tool === 'pick') {
        expect(run.stdout).toContain('FAIL  the picked model and effort are used  (deepseek-flash null)')
        expect(run.status).toBe(1)
      } else {
        expect(run.stdout).toContain(`FAIL  ${tool} without a scope`)
        expect(run.stdout).toContain('daybook/host/unavailable')
        expect(run.status).toBe(1)
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })
})
