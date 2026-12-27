import { describe, expect, it } from 'vitest'
import { modelNow, NO_PICK, optionOf, pickModel, requestOf, sourceRank } from '../../src/shared/model-pick.ts'
import type { ModelCatalog, ModelOption, ModelPick } from '../../src/shared/types.ts'

const effort = (id: string) => ({ id, name: id.toUpperCase() })
const FLASH: ModelOption = { provider: 'deepseek', model: 'flash', providerName: 'DeepSeek', name: 'DeepSeek Flash', efforts: ['off', 'low', 'high'].map(effort) }
const KIMI: ModelOption = { provider: 'kimi', model: 'k3', providerName: 'Kimi', name: 'Kimi K3', efforts: ['low', 'high', 'max'].map(effort) }
/** 同一个模型 ID 从另一家路由过来。 */
const ROUTED: ModelOption = { ...KIMI, provider: 'router', name: 'Kimi K3 (Router)', efforts: [] }
const CATALOG: ModelCatalog = { options: [FLASH, KIMI, ROUTED], fallback: { provider: 'deepseek', model: 'flash' } }
const UNREAD: ModelCatalog = { options: null, fallback: null }
const kimi = (level: string | null = null): ModelPick => ({ model: { provider: 'kimi', model: 'k3', name: 'Kimi K3' }, effort: level })

describe('optionOf', () => {
  it('厂商和模型都对上才算：同一个模型 ID 换一家就是另一个', () => {
    expect(optionOf(CATALOG.options, { provider: 'router', model: 'k3' })).toBe(ROUTED)
    expect(optionOf(CATALOG.options, { provider: 'deepseek', model: 'k3' })).toBeUndefined()
    expect(optionOf(null, { provider: 'kimi', model: 'k3' })).toBeUndefined()
    expect(optionOf(CATALOG.options, null)).toBeUndefined()
  })
})

describe('modelNow', () => {
  it('跟着默认：用清单里的名字，查不到就用 dsh 报的', () => {
    expect(modelNow(NO_PICK, CATALOG, 'flash')).toEqual({ name: 'DeepSeek Flash', picked: false, gone: false, effort: null })
    expect(modelNow(NO_PICK, UNREAD, 'flash')).toEqual({ name: 'flash', picked: false, gone: false, effort: null })
    expect(modelNow(NO_PICK, { options: [], fallback: null }, null)).toEqual({ name: null, picked: false, gone: false, effort: null })
  })

  it('选的不在清单里是用不了了；清单还没读到时不算', () => {
    expect(modelNow(kimi('low'), CATALOG, 'flash')).toMatchObject({ name: 'Kimi K3', picked: true, gone: false, effort: effort('low') })
    expect(modelNow(kimi('low'), { ...CATALOG, options: [FLASH] }, 'flash')).toMatchObject({ name: 'Kimi K3', picked: true, gone: true, effort: null })
    // 只有它那一家还没读到：不算
    expect(modelNow(kimi('low'), { ...CATALOG, options: [FLASH], unread: ['kimi'] }, 'flash')).toMatchObject({ gone: false, effort: { id: 'low' } })
    expect(modelNow(kimi('low'), UNREAD, 'flash')).toEqual({ name: 'Kimi K3', picked: true, gone: false, effort: { id: 'low', name: 'low' } })
  })

  it('模型没有选的那一档：按自动显示', () => {
    expect(modelNow(kimi('off'), CATALOG, null).effort).toBeNull()
    expect(modelNow({ model: null, effort: 'max' }, CATALOG, null).effort).toBeNull()
    expect(modelNow({ model: null, effort: 'high' }, CATALOG, null).effort).toEqual(effort('high'))
  })
})

describe('同名的两家', () => {
  // dsh 里就是这样：密钥那家先登记，两家的模型 ID 和名字完全一样
  const API: ModelOption = { ...FLASH, provider: 'deepseek-official', providerName: 'DeepSeek API' }
  const ACCOUNT: ModelOption = { ...FLASH, provider: 'deepseek-account', providerName: 'DeepSeek Account' }
  const BOTH: ModelCatalog = { options: [API, ACCOUNT, KIMI], fallback: { provider: 'deepseek-account', model: 'flash' } }
  const api: ModelPick = { model: { provider: 'deepseek-official', model: 'flash', name: 'DeepSeek Flash' }, effort: null }

  it('写上是哪一家；没有同名的不写', () => {
    expect(modelNow(NO_PICK, BOTH, null).source).toEqual({ provider: 'deepseek-account', providerName: 'DeepSeek Account' })
    expect(modelNow(api, BOTH, null).source).toEqual({ provider: 'deepseek-official', providerName: 'DeepSeek API' })
    expect(modelNow(kimi(), BOTH, null)).not.toHaveProperty('source')
    // 密钥删掉以后那家没了，另一家同名的还在：说「用不了了」的是哪一个也要写
    expect(modelNow(api, { ...BOTH, options: [ACCOUNT, KIMI] }, null)).toMatchObject({ gone: true, source: { provider: 'deepseek-official' } })
  })

  it('自己选了一家、dsh 的默认是另一家：给出默认的那个；跟着默认、同一家、默认不在清单里时没有', () => {
    const instead = { name: 'DeepSeek Flash', source: { provider: 'deepseek-account', providerName: 'DeepSeek Account' } }
    expect(modelNow(api, BOTH, null).instead).toEqual(instead)
    expect(modelNow(kimi(), BOTH, null).instead).toEqual(instead)
    expect(modelNow(NO_PICK, BOTH, null)).not.toHaveProperty('instead')
    expect(modelNow(api, { ...BOTH, fallback: { provider: 'deepseek-official', model: 'flash' } }, null)).not.toHaveProperty('instead')
    expect(modelNow(api, { ...BOTH, fallback: { provider: 'gone', model: 'x' } }, null)).not.toHaveProperty('instead')
  })

  it('先后和 dsh 自己的菜单一致：账号、密钥、其余', () => {
    expect(['kimi', 'deepseek-official', 'deepseek-account'].toSorted((a, b) => sourceRank(a) - sourceRank(b))).toEqual(['deepseek-account', 'deepseek-official', 'kimi'])
  })
})

describe('pickModel', () => {
  it('新模型也有这一档就留着，没有就回到自动', () => {
    expect(pickModel({ model: null, effort: 'high' }, KIMI, CATALOG)).toEqual(kimi('high'))
    expect(pickModel({ model: null, effort: 'off' }, KIMI, CATALOG)).toEqual(kimi())
    expect(pickModel(kimi('low'), ROUTED, CATALOG).effort).toBeNull()
  })

  it('回到默认：按默认模型有没有这一档算；默认是哪个不知道时回到自动', () => {
    expect(pickModel(kimi('low'), null, CATALOG)).toEqual({ model: null, effort: 'low' })
    expect(pickModel(kimi('max'), null, CATALOG)).toEqual(NO_PICK)
    expect(pickModel(kimi('low'), null, { ...CATALOG, fallback: null })).toEqual(NO_PICK)
  })
})

describe('requestOf', () => {
  it('什么都没选时不带；只带选了的，不带显示名', () => {
    expect(requestOf(NO_PICK)).toBeUndefined()
    expect(requestOf(kimi())).toStrictEqual({ model: { provider: 'kimi', model: 'k3' } })
    expect(requestOf({ model: null, effort: 'low' })).toStrictEqual({ effort: 'low' })
    expect(requestOf(kimi('low'))).toStrictEqual({ model: { provider: 'kimi', model: 'k3' }, effort: 'low' })
  })
})
