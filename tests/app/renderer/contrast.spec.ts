// 小程序色板的对比度（WCAG 1.4.3：正文 ≥ 4.5:1），浅色、深色两套都测。
// 颜色取自 styles/tokens.css（全是不透明十六进制），配对照设计稿的 palette-check.py（Dev-Docs/V0.1.2/design/full-d）。
// 改了 tokens.css 里的颜色要同时重跑 palette-check.py。

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type Tokens = ReadonlyMap<string, string>

/** 顶层块：选择器（空白合并）→ 块体。@media 整块跳过。 */
function topLevelBlocks(css: string): Map<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks = new Map<string, string>()
  let depth = 0
  let start = 0
  let selector = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '{') {
      if (depth === 0) {
        selector = text.slice(start, i).replace(/\s+/g, ' ').trim()
        start = i + 1
      }
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        if (!selector.startsWith('@')) blocks.set(selector, text.slice(start, i))
        start = i + 1
      }
    }
  }
  return blocks
}

function colorsOf(block: string | undefined): Map<string, string> {
  const colors = new Map<string, string>()
  for (const match of (block ?? '').matchAll(/--db-([a-z0-9-]+):\s*(#[0-9a-f]{6})\b/gi)) colors.set(match[1] ?? '', match[2] ?? '')
  return colors
}

const blocks = topLevelBlocks(readFileSync(new URL('../../../src/app/renderer/styles/tokens.css', import.meta.url), 'utf8'))
const LIGHT: Tokens = colorsOf(blocks.get(':root'))
const DARK: Tokens = new Map([...LIGHT, ...colorsOf(blocks.get(":root[data-theme='dark']"))])

/** 不透明 #rrggbb 的相对亮度（WCAG 2.x）。 */
function luminance(hex: string): number {
  const channel = (offset: number): number => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

function color(tokens: Tokens, name: string): string {
  if (name === 'white') return '#FFFFFF'
  const value = tokens.get(name)
  if (value === undefined) throw new Error(`tokens.css has no --db-${name}`)
  return value
}

/** [前景, 背景]，都是 --db-* 的名字（去掉前缀）；white 是 #FFFFFF。 */
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['text', 'bg'], ['text', 'bg-sidebar'], ['text', 'surface'], ['text', 'selected'], ['text', 'ai-tint'], ['text', 'pc-7-tint'],
  ['text-2', 'bg'], ['text-2', 'surface'], ['text-2', 'ai-tint'], ['text-2', 'pc-7-tint'], ['text-2', 'pc-3-tint'],
  ['text-3', 'bg'], ['text-3', 'bg-sidebar'], ['text-3', 'surface'], ['text-3', 'surface-sunken'], ['text-3', 'ai-tint'], ['text-3', 'hover'],
  ['accent', 'bg'], ['green', 'green-wash'], ['red', 'red-tint'], ['orange', 'orange-tint'], ['ai', 'ai-tint'],
  // 选中底上会出现的文字
  ['text-2', 'selected'], ['text-3', 'selected'], ['orange', 'selected'], ['red', 'selected'], ['accent', 'selected'], ['green', 'selected'], ['ai', 'selected'],
  // 实心按钮上的白字，含悬停和按下
  ['white', 'accent-fill'], ['white', 'accent-fill-hover'], ['white', 'accent-fill-pressed'],
  ['white', 'red-fill'], ['white', 'red-fill-hover'], ['white', 'red-fill-pressed'],
  // 专注页月视图格子里的日期：没有内容的日子、四档绿（还没到的日子是 text-3 / bg，上面已经有了）
  ['text-3', 'line'], ['heat-text', 'heat-1'], ['heat-text', 'heat-2'], ['heat-text-strong', 'heat-3'], ['heat-text-strong', 'heat-4'],
]

describe('色板对比度（WCAG 1.4.3）', () => {
  it('计算本身：黑白 21:1，灰 #777 放在白底上不到 4.5:1', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5)
  })

  it('tokens.css 读得到浅色和深色两套颜色', () => {
    expect(LIGHT.size).toBeGreaterThan(60)
    expect(color(LIGHT, 'bg')).toBe('#FBFAF7')
    expect(color(DARK, 'bg')).toBe('#1C1B19')
  })

  for (const [name, tokens] of [['浅色', LIGHT], ['深色', DARK]] as const) {
    for (const [foreground, background] of PAIRS) {
      it(`${name}：${foreground} / ${background} 不低于 4.5:1`, () => {
        expect(contrast(color(tokens, foreground), color(tokens, background))).toBeGreaterThanOrEqual(4.5)
      })
    }
  }
})

describe('周视图表头的今天日期', () => {
  it('周末的灰字规则排除今天：两条规则优先级相同，后写的灰字会盖掉今天圆底上的白字', () => {
    const css = readFileSync(new URL('../../../src/app/renderer/styles/screens.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const weekend = css.match(/\.db-week-day\[data-weekend\]([^{]*)\.db-week-date\s*\{/)
    expect(weekend?.[1]).toContain(':not(.db-today)')
  })
})
