// 取模型的显示名（design-spec 10.10：done 事件里的模型显示名用 resolveModelInfo(...).name）。
// 改编自 dsh-promptx 的 src/optimize/service.ts（同一维护者）的 resolveModelName：加了 abort()，任务结束时立即收尾。

import type { GenLlm, GenTimers } from './types.ts'

/** 取显示名最多等这么久；超时、失败或为空时用模型 id。 */
export const MODEL_NAME_TIMEOUT_MS = 5_000

/** 显示名的长度上限（显示名来自适配器，超长的截断，避免把异常数据存进复盘版本）。 */
const MAX_NAME_LENGTH = 200

export interface ModelNameLookup {
  /** 显示名；取不到时是模型 id。不会拒绝，最晚 MODEL_NAME_TIMEOUT_MS 之后有结果。 */
  readonly promise: Promise<string>
  /** 不再需要显示名：立即以模型 id 收尾（已有结果时什么也不做），清掉计时器，中止适配器的查询。 */
  abort(): void
}

/**
 * 开始取显示名。不依赖适配器理会 signal：超时或 abort() 后直接给出结果。
 * 适配器同步抛出、查询失败、返回的结构不对，都退回模型 id。
 */
export function lookupModelName(llm: GenLlm, provider: string, model: string, timers: GenTimers): ModelNameLookup {
  const controller = new AbortController()
  let finish: (name: string) => void = () => {}
  const promise = new Promise<string>((resolve) => {
    let done = false
    finish = (name) => {
      if (done) return
      done = true
      timers.clearTimeout(timer)
      resolve(name)
    }
  })
  const timer = timers.setTimeout(() => {
    finish(model)
    // 超时后让适配器停下正在进行的查询。
    controller.abort()
  }, MODEL_NAME_TIMEOUT_MS)

  let pending: Promise<unknown>
  try {
    // Promise.resolve 同时接住「没有这个方法」（undefined）、同步返回的值和别处实现的 thenable。
    pending = Promise.resolve(llm.resolveModelInfo?.(provider, model, controller.signal))
  } catch {
    pending = Promise.resolve(undefined)
  }
  pending.then(
    (info) => {
      finish(displayName(info, model))
    },
    () => {
      finish(model)
    },
  )

  return {
    promise,
    abort() {
      finish(model)
      controller.abort()
    },
  }
}

function displayName(info: unknown, fallback: string): string {
  // 适配器返回的结构不受类型保证，按 unknown 读。
  const raw = typeof info === 'object' && info !== null ? (info as { name?: unknown }).name : undefined
  const name = typeof raw === 'string' ? raw.trim().slice(0, MAX_NAME_LENGTH) : ''
  return name === '' ? fallback : name
}
