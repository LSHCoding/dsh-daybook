import { describe, expect, it } from 'vitest'
import { CONFIG_PAGE_CSS, SCOPE_CHIP_CSS } from '../../src/client/styles.ts'

// AGENTS.md「代码分层」与 design-spec 4.5：Client 的样式只用 dsh 的主题变量 --dsw-alias-*，不写字面颜色；
// 类名一律带 daybook- 前缀，不和 dsh、其他插件撞名。
const SHEETS = { CONFIG_PAGE_CSS, SCOPE_CHIP_CSS }

describe('Client 样式', () => {
  it('CSS 变量只用 --dsw-alias-*', () => {
    for (const [name, css] of Object.entries(SHEETS)) {
      const variables = [...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1])
      expect(variables.length, name).toBeGreaterThan(0)
      expect(variables.filter(variable => !variable?.startsWith('--dsw-alias-')), name).toEqual([])
    }
  })

  it('不写字面颜色', () => {
    for (const [name, css] of Object.entries(SHEETS)) {
      expect(css, name).not.toMatch(/#[0-9a-f]{3,8}\b/i)
      expect(css, name).not.toMatch(/\b(?:rgba?|hsla?|oklch|color-mix)\(/i)
      expect(css, name).not.toMatch(/:\s*(?:white|black|red|green|blue|gray|grey)\b/i)
    }
  })

  it('类名都带 daybook- 前缀，动画名也是', () => {
    for (const [name, css] of Object.entries(SHEETS)) {
      const classes = [...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(match => match[1])
      expect(classes.length, name).toBeGreaterThan(0)
      // 「1.5」之类的数字不会被上面的模式匹配到（类名不能以数字开头）。
      expect(classes.filter(cls => !cls?.startsWith('daybook-')), name).toEqual([])
      const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map(match => match[1])
      expect(keyframes.filter(frame => !frame?.startsWith('daybook-')), name).toEqual([])
    }
  })
})
