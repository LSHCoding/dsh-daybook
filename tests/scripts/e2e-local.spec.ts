import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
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
