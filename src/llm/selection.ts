// 这一次用哪个模型、多大推理强度：内置 Agent（agent/service.ts）和复盘规划（llm/gen.ts）共用（V0.1.9 design/model-pick.md）。
//
// 分两步：chooseModel 定模型，在请求模型、进 dsh 历史之前就能拒绝；settleEffort 定强度。
// 强度传错的后果是整次请求发不出去（dsh 报 UNSUPPORTED_REASONING_EFFORT，不会自己换一档），所以只传这个模型认的，拿不准就不传。

import { DaybookError, type ErrorInfo } from '../shared/errors.ts'
import { isGone, MODEL_NAME_MAX } from '../shared/model-pick.ts'
import type { AgentSendParams, ModelRequest } from '../shared/protocol.ts'
import type { ModelCatalog } from '../shared/types.ts'
import { v } from '../shared/validate.ts'
import { readString } from './chunks.ts'
import { idOf } from './reasoning.ts'
import type { GenDefaultModel, GenLlm, GenModelSelection, ModelReasoning } from './types.ts'

const NAME = v.string({ min: 1, max: MODEL_NAME_MAX })

/** 小程序带来的选择（ModelRequest）。 */
export const PICK_PARAMS = v.object({
  model: v.optional(v.object({ provider: NAME, model: NAME }, { exact: false })),
  effort: v.optional(NAME),
}, { exact: false })

/** 用户没选强度时怎么定：前三种是说话（AgentSendParams.reasoning），gen 是复盘和规划。 */
export type AutoEffort = AgentSendParams['reasoning'] | 'gen'

/** 读默认模型的选择。服务不在、读取抛错、provider 或 model 为空时返回 null（按「没有可用的模型」处理）。 */
export function readSelection(defaults: GenDefaultModel | undefined): GenModelSelection | null {
  let raw: unknown
  try {
    raw = defaults?.currentSelection()
  } catch {
    return null
  }
  const provider = readString(raw, 'provider')
  const model = readString(raw, 'model')
  if (provider.trim() === '' || model.trim() === '') return null
  const reasoningEffort = readString(raw, 'reasoningEffort')
  return reasoningEffort === '' ? { provider, model } : { provider, model, reasoningEffort }
}

/**
 * 定模型：选了就用选的，没选用 dsh 的默认（连同默认里的强度）。选的模型不在 dsh 里时抛 model-gone，不换成另一家；
 * 清单（或者那一家）还没读到时放行。选了模型就不带默认的强度：那是给另一个模型设的。
 */
export function chooseModel(
  pick: ModelRequest | undefined, catalog: ModelCatalog, defaults: GenDefaultModel | undefined, llm: Pick<GenLlm, 'listProviders'>,
): GenModelSelection {
  if (pick?.model !== undefined) {
    const { provider, model } = pick.model
    // 清单隔几秒才重读：那一家刚从 dsh 里删掉时它还在清单里，再看一眼登记着的。
    if (isGone(catalog, pick.model) || (catalog.options !== null && isRemoved(llm, provider))) throw new DaybookError('daybook/llm/model-gone')
    return { provider, model }
  }
  const selection = readSelection(defaults)
  if (selection === null) throw new DaybookError('daybook/llm/no-model')
  return selection
}

/** 确实读到了登记着的厂商、里面没有这一家。读不到不算。 */
function isRemoved(llm: Pick<GenLlm, 'listProviders'>, provider: string): boolean {
  try {
    const listed = llm.listProviders?.()
    return Array.isArray(listed) && !listed.some(item => idOf(item) === provider)
  } catch {
    return false
  }
}

/** 定强度。chosen 是 chooseModel 给的；reasoning 为 null 是不知道这个模型有哪些档位。 */
export function settleEffort(
  chosen: GenModelSelection, pick: ModelRequest | undefined, reasoning: ModelReasoning | null, auto: AutoEffort,
): GenModelSelection {
  const { reasoningEffort: preset, ...model } = chosen
  const efforts = reasoning?.efforts.map(effort => effort.id) ?? []
  const picked = pick?.effort !== undefined && efforts.includes(pick.effort) ? pick.effort : undefined
  const effort = picked ?? autoEffort()
  return effort === undefined ? model : { ...model, reasoningEffort: effort }

  function autoEffort(): string | undefined {
    if (auto === 'off' || auto === 'low') return efforts.includes(auto) ? auto : efforts[0]
    // 跟着默认时照用户在 dsh 里设的；知道这个模型不认就不带。
    if (pick?.model === undefined) return preset !== undefined && (reasoning === null || efforts.includes(preset)) ? preset : undefined
    if (auto === 'default') return undefined
    // 默认是 off 的不算：dsh-llm-pi-ai 给关得掉思考的模型一律报 off，不是模型自己的意思，复盘不思考就写不深。
    if (reasoning?.defaultEffort !== undefined && reasoning.defaultEffort !== 'off') return reasoning.defaultEffort
    // 不传的话服务商多半用最高一档，又慢又占输出上限。
    const thinking = efforts.filter(id => id !== 'off')
    return thinking[Math.floor(thinking.length / 2)]
  }
}

/** 用的是自己选的模型时，「没有可用的模型」要说成「选的用不了了」：密钥删了、路线没了，都要请求发出去才知道。 */
export function pickedError<T extends ErrorInfo>(error: T, pick: ModelRequest | undefined): T | { code: 'daybook/llm/model-gone' } {
  return pick?.model !== undefined && error.code === 'daybook/llm/no-model' ? { code: 'daybook/llm/model-gone' } : error
}
