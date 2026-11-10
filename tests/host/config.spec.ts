// 插件 Config（design-spec 4.3）与配置页契约（shared/panel.ts 的 DEFAULT_CONFIG、MATERIAL_BUDGET、checkConfigPatch）要一致：
// 配置页按契约校验后写进 dsh 设置，dsh 再按这里的 Schema 校验；两边对同一个值的判断不同，保存就会「成功」却不生效。

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, readConfig, RUNTIME_SOURCES, SETTINGS_NAMESPACE, type ConfigRefs } from '../../src/config.ts'
import { checkConfigPatch, DEFAULT_CONFIG, MATERIAL_BUDGET } from '../../src/shared/panel.ts'

function accepts(raw: unknown): boolean {
  try {
    Config(raw)
    return true
  } catch {
    return false
  }
}

describe('Config', () => {
  it('默认值就是 DEFAULT_CONFIG，两项都是可原地更新的引用', () => {
    const refs: ConfigRefs = Config({})
    expect(readConfig(refs)).toEqual(DEFAULT_CONFIG)
    expect(DEFAULT_CONFIG.materialBudget).toBe(MATERIAL_BUDGET.default)
    expect(typeof refs.materialBudget.get).toBe('function')
    expect(typeof refs.runtimeSource.get).toBe('function')
    expect(readConfig(Config({ materialBudget: 30_000, runtimeSource: 'official' })))
      .toEqual({ materialBudget: 30_000, runtimeSource: 'official' })
  })

  it('材料预算的范围和配置页的校验一致', () => {
    const samples = [
      MATERIAL_BUDGET.min - 1, MATERIAL_BUDGET.min, MATERIAL_BUDGET.default, MATERIAL_BUDGET.max, MATERIAL_BUDGET.max + 1,
      0, -5, 2_500.5, Number.NaN,
    ]
    for (const value of samples) {
      const page = Object.keys(checkConfigPatch({ materialBudget: value }).errors).length === 0
      expect(accepts({ materialBudget: value }), String(value)).toBe(page)
    }
    expect(accepts({ materialBudget: MATERIAL_BUDGET.min })).toBe(true)
    expect(accepts({ materialBudget: MATERIAL_BUDGET.max })).toBe(true)
    expect(accepts({ materialBudget: MATERIAL_BUDGET.min - 1 })).toBe(false)
    expect(accepts({ materialBudget: MATERIAL_BUDGET.max + 1 })).toBe(false)
  })

  it('下载源只认三个值，和配置页的校验一致', () => {
    expect([...RUNTIME_SOURCES]).toEqual(['auto', 'mirror', 'official'])
    for (const value of [...RUNTIME_SOURCES, 'cdn', '', 1]) {
      const page = Object.keys(checkConfigPatch({ runtimeSource: value }).errors).length === 0
      expect(accepts({ runtimeSource: value }), String(value)).toBe(page)
    }
  })

  it('写设置用的命名空间就是 cordis.patch.yml 里插件条目的 id', async () => {
    const patch = await readFile(join(import.meta.dirname, '..', '..', 'cordis.patch.yml'), 'utf8')
    expect(patch).toMatch(new RegExp(`^\\s*- id: ${SETTINGS_NAMESPACE}$`, 'm'))
    expect(patch).toMatch(/^\s*name: dsh-daybook$/m)
  })
})
