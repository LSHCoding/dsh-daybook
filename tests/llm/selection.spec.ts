// 这一次用哪个模型、多大强度（src/llm/selection.ts）。两件事不能错：不能发到用户没选的那一家，不能带着模型不认的强度发（发不出去）。

import { describe, expect, it } from 'vitest'
import { chooseModel as choose, PICK_PARAMS, pickedError, settleEffort } from '../../src/llm/selection.ts'
import type { AutoEffort } from '../../src/llm/selection.ts'
import type { GenDefaultModel, GenLlm, GenModelSelection, ModelReasoning } from '../../src/llm/types.ts'
import type { ModelRequest } from '../../src/shared/protocol.ts'
import type { ModelCatalog } from '../../src/shared/types.ts'
import { validate } from '../../src/shared/validate.ts'
import { KIMI, modelLookup } from './models.ts'

const FLASH = { provider: 'deepseek', model: 'flash' }
const defaults: GenDefaultModel = { currentSelection: () => ({ ...FLASH, reasoningEffort: 'medium' }) }
const listed = modelLookup([{ ...FLASH }, { ...KIMI }]).get()
const unread = modelLookup(null).get()

const chooseModel = (
  pick: ModelRequest | undefined, catalog: ModelCatalog, none: GenDefaultModel | undefined, llm: Pick<GenLlm, 'listProviders'> = {},
): GenModelSelection => choose(pick, catalog, none, llm)

const thrown = (run: () => unknown): unknown => {
  try {
    run()
    return null
  } catch (error) {
    return (error as { code?: unknown }).code
  }
}

function reasoning(efforts: string[], defaultEffort?: string): ModelReasoning {
  return { efforts: efforts.map(id => ({ id, name: id })), ...defaultEffort === undefined ? {} : { defaultEffort } }
}

describe('chooseModel', () => {
  it('选了就用选的，不带默认模型的强度；没选用默认，连同默认里的强度', () => {
    expect(chooseModel({ model: KIMI }, listed, defaults)).toEqual(KIMI)
    // 选的正好是默认的那个，也一样不带。
    expect(chooseModel({ model: FLASH }, listed, defaults)).toEqual(FLASH)
    expect(chooseModel(undefined, listed, defaults)).toEqual({ ...FLASH, reasoningEffort: 'medium' })
    expect(chooseModel({ effort: 'low' }, listed, defaults)).toEqual({ ...FLASH, reasoningEffort: 'medium' })
  })

  it('清单里没有选的那个：model-gone，不退回默认；同名但不是同一家的也算没有', () => {
    expect(thrown(() => chooseModel({ model: { ...KIMI, model: 'kimi-k2' } }, listed, defaults))).toBe('daybook/llm/model-gone')
    expect(thrown(() => chooseModel({ model: { ...KIMI, provider: 'openrouter' } }, listed, defaults))).toBe('daybook/llm/model-gone')
    expect(thrown(() => chooseModel({ model: KIMI }, modelLookup([]).get(), defaults))).toBe('daybook/llm/model-gone')
  })

  it('清单还没读到时放行；跟着默认时不核对清单', () => {
    expect(chooseModel({ model: KIMI }, unread, defaults)).toEqual(KIMI)
    expect(chooseModel(undefined, modelLookup([]).get(), defaults)).toMatchObject(FLASH)
  })

  it('清单读到了、选的那一家第一次没读到：放行，不说用不了了；别家的照旧核对', () => {
    const half: ModelCatalog = { ...modelLookup([FLASH]).get(), unread: [KIMI.provider] }
    expect(chooseModel({ model: KIMI }, half, defaults)).toEqual(KIMI)
    expect(thrown(() => chooseModel({ model: { ...FLASH, model: 'gone' } }, half, defaults))).toBe('daybook/llm/model-gone')
  })

  it('那一家刚从 dsh 里删掉、清单还没重读：model-gone；登记着的读不到、清单还没读到时不管', () => {
    const only = (...ids: string[]) => ({ listProviders: () => ids.map(id => ({ id })) })
    const broken = {
      listProviders: () => {
        throw new Error('x')
      },
    }
    expect(thrown(() => chooseModel({ model: KIMI }, listed, defaults, only('deepseek')))).toBe('daybook/llm/model-gone')
    expect(chooseModel({ model: KIMI }, listed, defaults, only('deepseek', 'moonshot'))).toEqual(KIMI)
    expect(chooseModel({ model: KIMI }, listed, defaults, broken)).toEqual(KIMI)
    expect(chooseModel({ model: KIMI }, unread, defaults, only('deepseek'))).toEqual(KIMI)
  })

  it('没有默认模型：没选时 no-model，选了照样能用', () => {
    const broken: GenDefaultModel = {
      currentSelection: () => {
        throw new Error('no selection')
      },
    }
    for (const none of [undefined, broken, { currentSelection: () => ({ provider: ' ', model: 'm' }) }]) {
      expect(thrown(() => chooseModel(undefined, listed, none))).toBe('daybook/llm/no-model')
      expect(chooseModel({ model: KIMI }, listed, none)).toEqual(KIMI)
    }
  })
})

describe('settleEffort', () => {
  const follow: GenModelSelection = { ...FLASH, reasoningEffort: 'high' }
  const cases: Array<[string, GenModelSelection, ModelRequest | undefined, ModelReasoning | null, AutoEffort, string | undefined]> = [
    // 自己选的强度
    ['选的强度模型认', KIMI, { model: KIMI, effort: 'low' }, reasoning(['low', 'high', 'max']), 'off', 'low'],
    ['选的强度盖过默认里的', follow, { effort: 'max' }, reasoning(['low', 'high', 'max']), 'gen', 'max'],
    ['选的强度模型不认：按自动', KIMI, { model: KIMI, effort: 'medium' }, reasoning(['low', 'high', 'max']), 'off', 'low'],
    ['选的强度模型不认、跟着默认：用默认里的', follow, { effort: 'medium' }, reasoning(['low', 'high']), 'gen', 'high'],
    ['不知道有哪些档位：选的强度不传', KIMI, { model: KIMI, effort: 'low' }, null, 'gen', undefined],
    ['模型没有档位：选的强度不传', KIMI, { model: KIMI, effort: 'low' }, reasoning([]), 'off', undefined],
    // 说话的自动
    ['off：能关就关', follow, undefined, reasoning(['off', 'low', 'high']), 'off', 'off'],
    ['off：关不掉用最低一档', KIMI, { model: KIMI }, reasoning(['low', 'high', 'max'], 'max'), 'off', 'low'],
    ['off：不知道有哪些档位就不传，默认里的也不带', follow, undefined, null, 'off', undefined],
    ['default：照默认里的', follow, undefined, reasoning(['low', 'high']), 'default', 'high'],
    ['default：另选了模型就不传', KIMI, { model: KIMI }, reasoning(['low', 'high'], 'high'), 'default', undefined],
    // 复盘和规划的自动
    ['跟着默认：照默认里的', follow, undefined, reasoning(['low', 'high'], 'low'), 'gen', 'high'],
    ['跟着默认、不知道有哪些档位：和以前一样照带', follow, undefined, null, 'gen', 'high'],
    ['跟着默认、默认里的模型不认：不带', { ...KIMI, reasoningEffort: 'medium' }, undefined, reasoning(['low', 'high', 'max']), 'gen', undefined],
    ['另选了模型：用它声明的', KIMI, { model: KIMI }, reasoning(['low', 'high', 'max'], 'low'), 'gen', 'low'],
    ['另选了模型、没声明：中间一档', KIMI, { model: KIMI }, reasoning(['low', 'high', 'max']), 'gen', 'high'],
    ['中间一档不算 off', KIMI, { model: KIMI }, reasoning(['off', 'low', 'high', 'max']), 'gen', 'high'],
    ['另选了模型、声明的默认是 off（pi-ai 的缺省）：照样取中间一档', KIMI, { model: KIMI }, reasoning(['off', 'minimal', 'low', 'medium', 'high'], 'off'), 'gen', 'medium'],
    ['只有一档', KIMI, { model: KIMI }, reasoning(['low']), 'gen', 'low'],
    ['只能不思考', KIMI, { model: KIMI }, reasoning(['off']), 'gen', undefined],
    ['另选了模型、不知道有哪些档位：不传', KIMI, { model: KIMI }, null, 'gen', undefined],
  ]
  it.each(cases)('%s', (_name, chosen, pick, info, auto, effort) => {
    // 用 toStrictEqual：值为 undefined 的 reasoningEffort 也不能留在请求里。
    const { provider, model } = chosen
    const expected = effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort }
    expect(settleEffort(chosen, pick, info, auto)).toStrictEqual(expected)
  })
})

it('pickedError：只在用自己选的模型时换码，别的错误照旧', () => {
  const none = { code: 'daybook/llm/no-model' }
  expect(pickedError(none, { model: KIMI })).toEqual({ code: 'daybook/llm/model-gone' })
  expect(pickedError(none, { effort: 'low' })).toBe(none)
  expect(pickedError(none, undefined)).toBe(none)
  const auth = { code: 'daybook/llm/auth' }
  expect(pickedError(auth, { model: KIMI })).toBe(auth)
})

it('PICK_PARAMS：残缺的选择不能当成没选', () => {
  for (const good of [{}, { model: KIMI }, { effort: 'low' }, { model: KIMI, effort: 'low', later: 1 }]) expect(validate(PICK_PARAMS, good)).toBeNull()
  expect(validate(PICK_PARAMS, { model: { provider: 'moonshot' } })).toBe('model.model')
  expect(validate(PICK_PARAMS, { model: { provider: '', model: 'x' } })).toBe('model.provider')
  expect(validate(PICK_PARAMS, { effort: 3 })).toBe('effort')
})
