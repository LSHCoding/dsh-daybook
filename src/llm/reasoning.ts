// 一个模型有哪些推理档位：读 dsh 的 resolveModelInfo。清单（catalog.ts）逐个问；清单没有时，说话（agent/service.ts）
// 和复盘规划（gen.ts）发请求前现问一次。返回值来自第三方适配器，一律按 unknown 读。

import { MODEL_EFFORTS_MAX, MODEL_NAME_MAX } from '../shared/model-pick.ts'
import { isRecord, readString } from './chunks.ts'
import type { GenLlm, GenModelSelection, GenTimers, ModelReasoning } from './types.ts'

/** 现问一次最多等这么久。 */
const ASK_TIMEOUT_MS = 2_000

/** resolveModelInfo 的返回里的推理档位；返回的不是对象时为 null（没问到）。 */
export function reasoningOf(info: unknown): ModelReasoning | null {
  if (!isRecord(info)) return null
  const raw = isRecord(info.reasoning) ? info.reasoning : {}
  const efforts = (Array.isArray(raw.efforts) ? raw.efforts : []).flatMap((item: unknown) => {
    const id = idOf(item)
    return id === null ? [] : [{ id, name: nameOf(item, id) }]
  }).slice(0, MODEL_EFFORTS_MAX)
  const { defaultEffort } = raw
  return efforts.some(effort => effort.id === defaultEffort) ? { efforts, defaultEffort: defaultEffort as string } : { efforts }
}

/** 清单里没有这个模型的档位时（dsh 刚启动、默认模型不在清单里）现问一次；问不到是 null，不会拒绝。 */
export async function askReasoning(llm: GenLlm, { provider, model }: GenModelSelection, timers: GenTimers): Promise<ModelReasoning | null> {
  const controller = new AbortController()
  let timer: unknown
  try {
    return reasoningOf(await Promise.race([
      Promise.resolve(llm.resolveModelInfo?.(provider, model, controller.signal)),
      new Promise<undefined>((resolve) => {
        timer = timers.setTimeout(() => {
          resolve(undefined)
        }, ASK_TIMEOUT_MS)
      }),
    ]))
  } catch {
    return null
  } finally {
    timers.clearTimeout(timer)
    controller.abort()
  }
}

/** ID 要原样交回给 dsh，截短了就成了另一个，所以超长的整条不要。 */
export function isId(value: string): boolean {
  return value.trim() !== '' && value.length <= MODEL_NAME_MAX
}

export function idOf(item: unknown): string | null {
  const id = readString(item, 'id')
  return isId(id) ? id : null
}

export function nameOf(item: unknown, fallback: string): string {
  return readString(item, 'name').trim().slice(0, MODEL_NAME_MAX) || fallback
}
