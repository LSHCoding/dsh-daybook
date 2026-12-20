// 手工试用小程序（不经 dsh）：用构建好的 lib/app 和本机缓存的 Electron 运行时启动小程序。
//
// 用法：
//   pnpm build
//   node scripts/dev-app.mjs [--home <目录>] [--runtime <目录>] [--mode smoke|e2e] [-- <其他 Electron 参数>]
//
// - --home：小程序的数据目录（相当于 <dsh>/daybook）。不给时新建一个临时目录，路径打印在标准输出里，退出后不删，
//   方便查看数据库、日志和发现文件；给已有目录时沿用里面的数据。同一个数据目录只能有一个小程序在运行
//   （单实例锁按 --daybook-home 判定：userData 由小程序自己设成 <home>/electron，design-spec 5.4、D6），
//   指向日常用的 ~/.dsh/daybook 时，日常的小程序在运行就只会把它带到前面。
//   带到前面靠 --daybook-open=main：second-instance 对没有 open 的启动按设计不显示窗口，所以脚本在用户没给
//   --daybook-open 时默认补上它（给了 --daybook-open=capture 之类就用用户的）。
//   命令行和 Host、启动入口、开机自启一样，不传 --user-data-dir：传了就会把小程序没按 --daybook-home 设 userData 的问题盖住。
// - --runtime：Electron 运行时的版本目录（里面有 Electron.app、electron.exe 或 electron）。不给时用
//   <仓库>/.smoke-runtime/<版本>-<平台>-<架构>，也就是 pnpm smoke 下载的那一份；还没有时先跑一次 pnpm smoke。
// - --mode：传给小程序的 --daybook-mode（只在调试冒烟、端到端模式时用）。
// - `--` 之后的参数原样传给 Electron，例如 Linux 上需要时加 --no-sandbox。
//
// 小程序的标准输出和标准错误直接接到本进程上。按 Ctrl+C 只转发一次 SIGINT，让小程序正常退出；再按一次强制结束。
// 坑：子进程默认和本脚本在同一个进程组，终端的 Ctrl+C 会同时发给两者，再加上转发就是两次 SIGINT。Electron 收到第一次
// 之后改回系统默认处理（只给一次正常退出的机会），第二次直接结束进程，来不及删发现文件。所以在 macOS、Linux 上让
// 子进程单独成组（detached），只由本脚本转发。Windows 没有能转发的 SIGINT，按 Ctrl+C 时直接结束小程序（不走正常退出，
// 下次启动时小程序自己清理残留的发现文件）。
// 不继承 ELECTRON_RUN_AS_NODE：dsh 桌面版里的终端带着它，传下去 Electron 就按 Node 运行、不开窗口。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const appDir = join(root, 'lib', 'app')
const usage = 'usage: node scripts/dev-app.mjs [--home <dir>] [--runtime <dir>] [--mode smoke|e2e] [-- <electron args>]'

function fail(message) {
  console.error(`[dev-app] ${message}`)
  process.exit(1)
}

/**
 * 运行时版本：src/companion/electron-release.ts 里的 ELECTRON_VERSION（RuntimeManager 按它下载，目录名也按它取）。
 * 那是 TypeScript 文件，这里用正则读；读不出来时退回 devDependencies 里的 electron
 * （scripts/update-electron-checksums.mjs 也是按它生成 electron-release.ts 的）。
 */
function electronVersion() {
  try {
    const source = readFileSync(join(root, 'src', 'companion', 'electron-release.ts'), 'utf8')
    const match = /ELECTRON_VERSION\s*=\s*'([^']+)'/.exec(source)
    if (match) return match[1]
  } catch {
    // 退到下面。
  }
  const require = createRequire(join(root, 'package.json'))
  return JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version
}

/** Electron 可执行文件在版本目录里的位置（同 src/companion/runtime.ts 的 executableSegments）。 */
function executableIn(dir) {
  if (process.platform === 'darwin') return join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  if (process.platform === 'win32') return join(dir, 'electron.exe')
  return join(dir, 'electron')
}

const argv = process.argv.slice(2)
const separator = argv.indexOf('--')
let options
try {
  ({ values: options } = parseArgs({
    args: separator === -1 ? argv : argv.slice(0, separator),
    options: {
      home: { type: 'string' },
      runtime: { type: 'string' },
      mode: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  }))
} catch (error) {
  fail(`${error.message}\n${usage}`)
}
if (options.help) {
  console.log(usage)
  process.exit(0)
}
const extra = separator === -1 ? [] : argv.slice(separator + 1)
if (options.mode !== undefined && options.mode !== 'smoke' && options.mode !== 'e2e') fail(`--mode must be smoke or e2e\n${usage}`)

if (!existsSync(join(appDir, 'main.cjs'))) fail('lib/app/main.cjs is missing; run pnpm build first')

const runtimeDir = options.runtime === undefined
  ? join(root, '.smoke-runtime', `${electronVersion()}-${process.platform}-${process.arch}`)
  : resolve(options.runtime)
const executable = executableIn(runtimeDir)
if (!existsSync(executable)) {
  fail(`no Electron executable at ${executable}\nrun pnpm smoke once to download the runtime, or pass --runtime <version directory>`)
}
if (!existsSync(join(runtimeDir, '.ready'))) console.warn(`[dev-app] ${runtimeDir} has no .ready marker; it may be incomplete`)

let home
if (options.home === undefined) {
  home = mkdtempSync(join(tmpdir(), 'daybook-dev-'))
} else {
  home = resolve(options.home)
  mkdirSync(home, { recursive: true })
}
console.log(`daybook home: ${home}`)

const args = [appDir, `--daybook-home=${home}`]
if (options.mode !== undefined) args.push(`--daybook-mode=${options.mode}`)
args.push(...extra)
// 手工试用就是要看到窗口；不补的话，同一个数据目录已有实例时第二个进程只让它记一行日志，主窗口仍然隐藏。
if (!args.some(arg => arg.startsWith('--daybook-open='))) args.push('--daybook-open=main')

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const posix = process.platform !== 'win32'
const child = spawn(executable, args, {
  cwd: homedir(),
  env,
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: posix,
  shell: false,
})

child.on('error', (error) => {
  console.error(`[dev-app] cannot start Electron: ${error.message}`)
  process.exitCode = 1
})

child.on('exit', (code, signal) => {
  console.log(`[dev-app] daybook exited with ${signal === null ? `code ${code}` : `signal ${signal}`}`)
  process.exitCode = code ?? 1
})

let interrupts = 0
function forward(signal) {
  if (child.exitCode !== null || child.signalCode !== null) return
  interrupts += 1
  if (interrupts === 1) {
    console.log(`\n[dev-app] asking daybook to quit (${signal}); press Ctrl+C again to force it`)
    if (posix) child.kill(signal)
    else child.kill()
    return
  }
  console.log('\n[dev-app] forcing daybook to quit')
  // 子进程单独成组：连同它起的 Chromium 辅助进程一起结束。
  if (posix && child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // 进程组已经不在了，退到只结束主进程。
    }
  }
  child.kill('SIGKILL')
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    forward(signal)
  })
}
