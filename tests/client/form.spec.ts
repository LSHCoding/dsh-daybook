import { describe, expect, it } from 'vitest'
import {
  baseConfig,
  changedPatch,
  draftFromPatch,
  formValues,
  parseBudget,
  pruneSettled,
  sameConfig,
  validateDraft,
  withField,
  withoutError,
} from '../../src/client/form.ts'
import { checkConfigPatch, DEFAULT_CONFIG, MATERIAL_BUDGET, type DaybookConfig } from '../../src/shared/panel.ts'

const CONFIG: DaybookConfig = { materialBudget: 24_000, runtimeSource: 'auto' }

describe('材料预算的解析', () => {
  it('接受范围内的整数，允许首尾空白和英文千分位逗号', () => {
    expect(parseBudget('24000')).toBe(24_000)
    expect(parseBudget(' 30000 ')).toBe(30_000)
    expect(parseBudget('24,000')).toBe(24_000)
    expect(parseBudget('400,000')).toBe(400_000)
    expect(parseBudget(String(MATERIAL_BUDGET.min))).toBe(MATERIAL_BUDGET.min)
  })

  it('不在范围内、不是整数、写法不对的都不接受', () => {
    for (const text of ['', ' ', '1999', '400001', '24000.5', '24k', '-3000', '2,0,0,0', '24,00', '1e5', '２４０００', '0x5DC0']) {
      expect(parseBudget(text), text).toBeNull()
    }
  })

  it('和 Host 的 checkConfigPatch 判定一致', () => {
    for (const text of ['2000', '1999', '400000', '400001', '24000']) {
      const value = Number(text)
      const hostAccepts = Object.keys(checkConfigPatch({ materialBudget: value }).errors).length === 0
      expect(parseBudget(text) !== null, text).toBe(hostAccepts)
    }
  })
})

describe('暂存与提交', () => {
  it('页面上显示的值：暂存的改动盖在基准值上，预算显示成数字原文', () => {
    expect(formValues(CONFIG, {})).toEqual({ materialBudget: '24000', runtimeSource: 'auto' })
    expect(formValues(CONFIG, { materialBudget: '24,5', runtimeSource: 'mirror' })).toEqual({ materialBudget: '24,5', runtimeSource: 'mirror' })
  })

  it('只提交和基准值不同、而且合法的字段', () => {
    expect(changedPatch(CONFIG, {})).toEqual({})
    expect(changedPatch(CONFIG, { materialBudget: '24,000', runtimeSource: 'auto' })).toEqual({})
    expect(changedPatch(CONFIG, { materialBudget: '30,000' })).toEqual({ materialBudget: 30_000 })
    expect(changedPatch(CONFIG, { materialBudget: 'abc', runtimeSource: 'official' })).toEqual({ runtimeSource: 'official' })
  })

  it('页面自己能查出预算不合法；没动过的字段不查', () => {
    expect(validateDraft({})).toEqual({})
    expect(validateDraft({ materialBudget: '30000' })).toEqual({})
    expect(validateDraft({ materialBudget: '1000' })).toEqual({ materialBudget: 'value-invalid' })
    expect(validateDraft({ materialBudget: '' })).toEqual({ materialBudget: 'value-invalid' })
  })

  it('提交时输入框换成规范写法', () => {
    expect(draftFromPatch({ materialBudget: 30_000, runtimeSource: 'mirror' })).toEqual({ materialBudget: '30000', runtimeSource: 'mirror' })
    expect(draftFromPatch({})).toEqual({})
  })

  it('withField、withoutError 不改原对象；没有可去掉的错误时返回原对象', () => {
    const draft = { runtimeSource: 'mirror' } as const
    expect(withField(draft, 'materialBudget', '5')).toEqual({ runtimeSource: 'mirror', materialBudget: '5' })
    expect(draft).toEqual({ runtimeSource: 'mirror' })
    const errors = { materialBudget: 'value-invalid' } as const
    expect(withoutError(errors, 'materialBudget')).toEqual({})
    expect(withoutError(errors, 'runtimeSource')).toBe(errors)
  })

  it('落定的暂存项（和基准值逐字相同）去掉；正在输入的原文不吞', () => {
    const draft = { materialBudget: '24000', runtimeSource: 'mirror' } as const
    expect(pruneSettled(draft, CONFIG)).toEqual({ runtimeSource: 'mirror' })
    expect(pruneSettled({ materialBudget: '24000 ' }, CONFIG)).toEqual({ materialBudget: '24000 ' })
    const untouched = { materialBudget: '30000' }
    expect(pruneSettled(untouched, CONFIG)).toBe(untouched)
  })

  it('刚保存成功、Host 的新配置还没到：基准盖上刚保存的值；Host 的配置一变就以 Host 为准', () => {
    const accepted = { base: CONFIG, values: { materialBudget: 30_000 } }
    expect(baseConfig(CONFIG, null)).toBe(CONFIG)
    expect(baseConfig(CONFIG, accepted)).toEqual({ materialBudget: 30_000, runtimeSource: 'auto' })
    const changed: DaybookConfig = { materialBudget: 30_000, runtimeSource: 'auto' }
    expect(baseConfig(changed, accepted)).toBe(changed)
    expect(sameConfig(CONFIG, { ...CONFIG })).toBe(true)
    expect(sameConfig(CONFIG, DEFAULT_CONFIG)).toBe(true)
    expect(sameConfig(CONFIG, { ...CONFIG, runtimeSource: 'official' })).toBe(false)
  })
})
