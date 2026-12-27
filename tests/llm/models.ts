// 能选的模型的替身：直接给出清单跟踪器（src/llm/catalog.ts）会给的结果。

import type { ModelLookup, ModelReasoning } from '../../src/llm/types.ts'

export interface FakeModel {
  provider: string
  model: string
  /** 不写是不知道有哪些档位。 */
  efforts?: string[]
  defaultEffort?: string
}

export const KIMI = { provider: 'moonshot', model: 'kimi-k3' }

/** models 为 null 是清单还没读到。 */
export function modelLookup(models: FakeModel[] | null): ModelLookup {
  const effortsOf = (item: FakeModel) => (item.efforts ?? []).map(id => ({ id, name: id }))
  return {
    get: () => ({
      options: models?.map((item) => {
        const { provider, model } = item
        return { provider, model, providerName: provider, name: model, efforts: effortsOf(item) }
      }) ?? null,
      fallback: null,
    }),
    reasoning: (ref): ModelReasoning | null => {
      const item = models?.find(one => one.provider === ref.provider && one.model === ref.model)
      if (item?.efforts === undefined) return null
      return { efforts: effortsOf(item), ...item.defaultEffort === undefined ? {} : { defaultEffort: item.defaultEffort } }
    },
  }
}
