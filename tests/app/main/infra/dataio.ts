// 主进程测试里接上导出、恢复与全量清除（src/app/main/dataio-wiring.ts）用到的东西：恢复的工作线程入口（直接跑 TypeScript 源文件）
// 和「解析中」停住的放行开关。gated-dataio-worker.ts 在工作线程里由 Node 直接按 TypeScript 运行时也引用这里，
// 所以只用可擦除的语法、只 import node:*。

import { fileURLToPath } from 'node:url'

/** 真正的恢复工作线程入口（构建后是 lib/app/dataio-worker.cjs）。 */
export const RESTORE_WORKER = fileURLToPath(new URL('../../../../src/app/main/domain/dataio/worker.ts', import.meta.url))

/** 等测试放行之后才解析的工作线程（gated-dataio-worker.ts）。 */
export const GATED_RESTORE_WORKER = fileURLToPath(new URL('./gated-dataio-worker.ts', import.meta.url))

/** 放行一次恢复的信号文件：测试看过「解析中」的状态之后建它。 */
export function restoreGate(file: string): string {
  return `${file}.go`
}
