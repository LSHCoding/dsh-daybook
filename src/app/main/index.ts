// 小程序主进程入口（构建为 lib/app/main.cjs）。Electron 以「可执行文件 <引导目录或 lib/app> --daybook-home=...」启动时加载。
// 这里只负责组装：启动分支在 startup.ts，流程在 companion.ts，Electron 的调用在 electron-platform.ts。
// 主进程模块的顶层不写有副作用的代码；这个入口是唯一的例外（Electron 加载它就是要执行 main）。
// 不 await 任何东西：Electron 要等主模块执行完才发 ready。

import { app } from 'electron'
import { homedir } from 'node:os'
import { wireAi } from './ai-wiring.ts'
import { readAppInfo } from './app-info.ts'
import { Companion } from './companion.ts'
import { wireDataIoInto } from './dataio-wiring.ts'
import { createElectronPlatform } from './electron-platform.ts'
import { wireGen } from './gen-wiring.ts'
import { wireMcp } from './mcp-wiring.ts'
import { wireTalks } from './talk-wiring.ts'
import { nodeTakeoverDeps } from './instance.ts'
import { errorCode, FileLogger, type CompanionLogger } from './logger.ts'
import { isDefaultHome, runtimeVersionDir } from './paths.ts'
import { runStartup } from './startup.ts'

function writeStderr(text: string): void {
  try {
    process.stderr.write(text)
  } catch {
    // stderr 断了（启动方关了管道）：日志文件里还有。
  }
}

/**
 * 最先挂上 stdout、stderr 的 error 监听：启动方（dev-app、冒烟测试）关了管道之后再写，EPIPE 会作为 'error' 事件抛出；
 * 没人接的 'error' 事件就是未捕获异常，常驻的小程序不能因为这个退出。
 */
function guardStdio(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => {
      // 管道断了：不再写，日志文件照常。
    })
  }
}

function installCrashHandlers(logger: CompanionLogger, crash: () => void): void {
  // 主进程的未捕获异常默认会弹出 Electron 的错误对话框，对常驻的小程序来说比退出还糟。记下错误码和调用栈的「at …」行后退出，
  // dsh 在线时由 Host 按意外退出重启（5.5）。message 可能带着内容（JSON.parse 的报错会引用输入的一段），不写出去。
  process.on('uncaughtException', (error) => {
    logger.error('main.uncaught-exception', { error: errorCode(error) })
    const frames = (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).join('\n')
    writeStderr(`[daybook] uncaught ${errorCode(error)}\n${frames}\n`)
    crash()
  })
  // 未处理的拒绝只记日志：后台任务都经过 runTask，走到这里的是漏网的，不值得为它退出。
  process.on('unhandledRejection', (reason) => {
    logger.warn('main.unhandled-rejection', { error: errorCode(reason) })
  })
}

function main(): void {
  guardStdio()
  // 没有窗口时 Electron 默认在最后一个窗口关闭时退出；小程序常驻，窗口的关闭在 companion.ts 里拦成隐藏。
  app.on('window-all-closed', () => {})
  runStartup({
    argv: process.argv,
    app,
    writeStderr,
    createLogger: paths => new FileLogger({
      dir: paths.logsDir,
      echo: (line) => {
        writeStderr(`[daybook] ${line}`)
      },
    }),
    takeoverDeps: (paths, logger) => nodeTakeoverDeps({ paths, logger }),
    startPrimary: (startup, logger) => {
      const appInfo = readAppInfo(__dirname)
      const companion = new Companion({
        platform: createElectronPlatform({ appDir: __dirname, logger }),
        args: startup.args,
        paths: startup.paths,
        lock: startup.lock,
        home: startup.home,
        logger,
        app: appInfo,
        runtimeDir: runtimeVersionDir(process.execPath, startup.paths.home),
        defaultHome: isDefaultHome(startup.paths.home, { homedir: homedir() }),
      })
      installCrashHandlers(logger, () => {
        companion.crash(1)
      })
      // MCP 先接：wireAi、wireGen、wireTalks 的就绪回调和生成端口都从它来（V0.1.4 design-spec 2.1）
      const mcp = wireMcp(companion, { tokenFile: startup.paths.mcpTokenFile })
      const talks = wireTalks(companion, { endpoint: mcp.talkEndpoint, onReady: mcp.onTalksReady })
      wireAi(companion, {
        onReady: (ai) => {
          mcp.onAiReady(ai)
          talks.onAiReady(ai)
        },
      })
      wireGen(companion, { agentPort: mcp.agentPort, onReady: mcp.onGenReady })
      wireDataIoInto(companion)
      companion.start()
    },
  })
}

main()
