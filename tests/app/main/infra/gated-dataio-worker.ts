// 测试用的恢复工作线程（tests/app/main/dataio-wiring.spec.ts）：先等测试放行，再交给真正的入口 src/app/main/domain/dataio/worker.ts。
// 工作线程解析恢复文件期间 app.state.busy 为 true（审查 SEC-18）；解析一般几十毫秒就完了，测试来不及在「解析中」查看忙碌标记，
// 所以在这里停住：等恢复文件旁边出现放行文件（dataio.ts 的 restoreGate）再继续。最多等 10 秒，超时照常继续
// （测试会因为没看到忙碌而失败，不会卡住）。
// Node 直接按 TypeScript 去掉类型后运行这个文件（和 dataio.spec.ts 里的工作线程一样），只能用可擦除的语法。
// 模块顶层有副作用是工作线程入口的本分；测试进程里不要 import 它。

import { existsSync } from 'node:fs'
import { workerData } from 'node:worker_threads'
import { restoreGate } from './dataio.ts'

const GATE_WAIT_MS = 10_000

const request = workerData as { file?: unknown } | null
if (typeof request?.file === 'string') {
  const gate = restoreGate(request.file)
  const deadline = Date.now() + GATE_WAIT_MS
  while (!existsSync(gate) && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}
await import('../../../../src/app/main/domain/dataio/worker.ts')
