// 恢复文件的工作线程入口（design-spec 11.2 第 1 步，审查 SEC-18）：读文件、JSON.parse、逐表逐行校验、引用完整性都在这里做，
// 主进程的事件循环不被大文件卡住（期间 app.state.busy 为 true）。做完把结果发回主线程后退出。
// 构建成单独的 lib/app/dataio-worker.cjs（和主进程的 main.cjs 分开：工作线程里 require('electron') 会失败，不能拿主进程的包来跑）；
// 单测里由 Node 直接按 TypeScript 运行这个文件。
// 模块顶层有副作用是这个入口的本分，和 src/app/main/index.ts 一样；只在工作线程里、收到恢复请求时才动。

import { isMainThread, parentPort, threadId, workerData } from 'node:worker_threads'
import { isParseRequest, parseRestoreFile, type ParseOutcome } from './parse.ts'

/** 发回主线程的消息：解析结果，加上在哪个线程里做的（日志和单测核对「确实不在主线程」）。 */
export type WorkerReply = ParseOutcome & { threadId: number }

function run(): void {
  const port = parentPort
  const request: unknown = workerData
  if (isMainThread || port === null || !isParseRequest(request)) return
  let reply: WorkerReply
  try {
    reply = { ...parseRestoreFile(request.file, request.maxBytes), threadId }
  } catch {
    // 校验器自己出错（不该发生）：只报失败，不带 message（可能引用文件内容）
    reply = { ok: false, code: 'daybook/restore/failed', detail: 'parse', threadId }
  }
  port.postMessage(reply)
}

run()
