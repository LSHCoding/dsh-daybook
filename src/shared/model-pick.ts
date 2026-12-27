// 选模型的纯逻辑（V0.1.9，design/model-pick.md）：主进程据此算「此刻用哪个」，界面据此画菜单，Host 据此核对。

import type { ModelRequest } from './protocol.ts'
import type { ModelCatalog, ModelNow, ModelOption, ModelPick, ModelRef, ModelSource } from './types.ts'

/** 什么都没选：跟着 dsh 的默认，强度自动。 */
export const NO_PICK: ModelPick = { model: null, effort: null }

/** 单个名字、ID 的上限：清单来自第三方适配器，长度没有保证。 */
export const MODEL_NAME_MAX = 200
/** 清单最多这么多个：接了 OpenRouter 这类聚合服务时一家就有四百多个。 */
export const MODEL_OPTIONS_MAX = 1_000
/** 一个模型最多这么多档。 */
export const MODEL_EFFORTS_MAX = 20

export function optionOf(options: readonly ModelOption[] | null, ref: ModelRef | null): ModelOption | undefined {
  if (options === null || ref === null) return undefined
  return options.find(option => option.provider === ref.provider && option.model === ref.model)
}

/** 用账号登录的 DeepSeek 和用密钥的 DeepSeek 在 dsh 里是两家，模型完全同名。 */
export const DEEPSEEK_ACCOUNT = 'deepseek-account'
export const DEEPSEEK_API = 'deepseek-official'

/**
 * 菜单里各家的先后，和 dsh 自己的菜单一致：账号、密钥、其余照登记的顺序。
 * 坑：dsh 先登记密钥那家，照登记顺序列的话，第一个 DeepSeek 就是没配密钥也列得出来、一用就被拒的那个。
 */
export function sourceRank(provider: string): number {
  return provider === DEEPSEEK_ACCOUNT ? 0 : provider === DEEPSEEK_API ? 1 : 2
}

/** 这个模型是哪一家的；清单里没有这一家时只有 ID。 */
export function sourceOf(options: readonly ModelOption[] | null, { provider }: ModelRef): ModelSource {
  return { provider, providerName: options?.find(option => option.provider === provider)?.providerName ?? provider }
}

/** 别家也有同名的模型时，它是哪一家的；没有同名的就不用写。 */
export function twinSource(options: readonly ModelOption[] | null, model: ModelRef & { name: string }): ModelSource | undefined {
  const twins = options?.some(item => item.name === model.name && item.provider !== model.provider) === true
  return twins ? sourceOf(options, model) : undefined
}

/** 选的模型用不了了：清单读到了、里面没有。清单或者它那一家还没读到时先认它是在的，一启动就说用不了了，用户会白白重选。 */
export function isGone(catalog: ModelCatalog, ref: ModelRef): boolean {
  return catalog.options !== null && optionOf(catalog.options, ref) === undefined && catalog.unread?.includes(ref.provider) !== true
}

/** 此刻用哪个模型。fallbackName 是 dsh 报的默认模型名。 */
export function modelNow(pick: ModelPick, catalog: ModelCatalog, fallbackName: string | null): ModelNow {
  const { options, fallback } = catalog
  const option = optionOf(options, pick.model ?? fallback)
  const gone = pick.model !== null && isGone(catalog, pick.model)
  let effort: ModelNow['effort'] = null
  if (pick.effort !== null && !gone) {
    if (option !== undefined) effort = option.efforts.find(item => item.id === pick.effort) ?? null
    else if (options === null || pick.model !== null) effort = { id: pick.effort, name: pick.effort }
  }
  // 选的那个已经不在了也要写：菜单里可能还有别家同名的，不写就像在说那一个
  const shown = option ?? pick.model
  const source = shown === null ? undefined : twinSource(options, shown)
  const byDefault = optionOf(options, fallback)
  return {
    name: pick.model === null ? option?.name ?? fallbackName : option?.name ?? pick.model.name,
    picked: pick.model !== null,
    gone,
    effort,
    ...(source === undefined ? {} : { source }),
    ...(pick.model === null || byDefault === undefined || byDefault.provider === pick.model.provider
      ? {}
      : { instead: { name: byDefault.name, source: sourceOf(options, byDefault) } }),
  }
}

/** 换成另一个模型（null 是跟着 dsh 的默认）：新的也有这一档就留着，没有就回到自动。 */
export function pickModel(current: ModelPick, option: ModelOption | null, catalog: ModelCatalog): ModelPick {
  const next = option ?? optionOf(catalog.options, catalog.fallback)
  const keep = current.effort !== null && next?.efforts.some(item => item.id === current.effort) === true
  return {
    model: option === null ? null : { provider: option.provider, model: option.model, name: option.name },
    effort: keep ? current.effort : null,
  }
}

/** 交给 Host 的那一份；什么都没选时不带。 */
export function requestOf(pick: ModelPick): ModelRequest | undefined {
  if (pick.model === null && pick.effort === null) return undefined
  return {
    ...(pick.model === null ? {} : { model: { provider: pick.model.provider, model: pick.model.model } }),
    ...(pick.effort === null ? {} : { effort: pick.effort }),
  }
}
