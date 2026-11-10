// 警告块里的说明文字在浅色、深色主题里都读得清（WCAG 1.4.3：正文至少 4.5:1）。浅色主题里警告色的字（amber-600）放在
// 警告底色（amber-100）上只有约 2.6:1，所以这些块的文字用正文颜色，警告色只留给边框、标记条、图标和短标记。
// 颜色取自 app.css 的声明和 dsh-theme.css 的主题变量（按 var() 一层层解开），不依赖浏览器。

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type Declarations = ReadonlyMap<string, string>

/** 顶层规则：选择器（逗号分开的每一个，空白合并）→ 声明，同一选择器出现多次时后面的覆盖前面的。@media、@keyframes 整块跳过。 */
function parseRules(css: string): Map<string, Declarations> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = new Map<string, Declarations>()
  let depth = 0
  let start = 0
  let selector = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '{') {
      if (depth === 0) {
        selector = text.slice(start, i).trim()
        start = i + 1
      }
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth !== 0) continue
      const body = text.slice(start, i)
      start = i + 1
      if (selector.startsWith('@')) continue
      const declarations = new Map<string, string>()
      for (const part of body.split(';')) {
        const colon = part.indexOf(':')
        if (colon > 0) declarations.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim())
      }
      for (const one of selector.split(',').map(value => value.replace(/\s+/g, ' ').trim())) {
        rules.set(one, new Map([...(rules.get(one) ?? []), ...declarations]))
      }
    }
  }
  return rules
}

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

const APP = parseRules(read('../../../src/app/renderer/styles/app.css'))
const THEME = parseRules(read('../../../src/app/renderer/styles/dsh-theme.css'))
const LIGHT = new Map([...(THEME.get(':root') ?? []), ...(THEME.get('body') ?? [])])
const DARK = new Map([...LIGHT, ...(THEME.get('body[data-ds-dark-theme]') ?? [])])

function resolve(value: string, tokens: ReadonlyMap<string, string>, depth = 0): string {
  const match = /^var\((--[\w-]+)\)$/.exec(value.trim())
  const name = match?.[1]
  if (name === undefined) return value.trim()
  const next = tokens.get(name)
  if (next === undefined || depth > 20) throw new Error(`cannot resolve ${name}`)
  return resolve(next, tokens, depth + 1)
}

function declared(selector: string, property: string): string {
  const value = APP.get(selector)?.get(property)
  if (value === undefined) throw new Error(`${selector} has no ${property}`)
  return value
}

/** 不透明的 #rgb、#rrggbb 的相对亮度（WCAG 2.x）。 */
function luminance(hex: string): number {
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex)?.[1]
  if (digits === undefined) throw new Error(`not an opaque hex colour: ${hex}`)
  const full = digits.length === 3 ? digits.replace(/./g, digit => digit + digit) : digits
  const channel = (offset: number): number => {
    const value = Number.parseInt(full.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
}

function contrast(text: string, background: string, tokens: ReadonlyMap<string, string>): number {
  const [a, b] = [luminance(resolve(text, tokens)), luminance(resolve(background, tokens))]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const NO_HOST = ".db-send-target[data-state='no-host']"

/** [说明, 文字所在的规则, 底色所在的规则]。 */
const BLOCKS: ReadonlyArray<[string, string, string]> = [
  ['建议上要处理的标记', '.db-proposal-issue', '.db-proposal-issue'],
  ['发送不了时的发送目标行', NO_HOST, NO_HOST],
  ['发送目标行里的补充说明', '.db-send-target .db-field-hint', NO_HOST],
  ['警告提示块（没开成、结果不明、确认汇总、跳过的建议）', '.db-notice-warn', '.db-notice-warn'],
  ['超出预算', '.db-preview-over', '.db-preview-over'],
  ['超出预算时的补充说明', '.db-preview-over .db-field-hint', '.db-preview-over'],
  ['生成失败时的补充说明', '.db-job .db-field-hint', '.db-notice-warn'],
  ['生成失败时重试出错的说明', '.db-job .db-form-error', '.db-notice-warn'],
  ['复盘条目的无效来源、缺少来源', '.db-review-problem', '.db-review-problem'],
  ['已修改的来源芯片', '.db-source-chip-modified', '.db-source-chip-modified'],
]

describe('警告块的文字对比度（WCAG 1.4.3）', () => {
  it('计算本身：浅色主题里警告色的字放在警告底色上不到 4.5:1，正是要避开的组合', () => {
    expect(contrast('var(--dsw-alias-state-warn-label)', 'var(--dsw-alias-state-warn-tertiary)', LIGHT)).toBeLessThan(3)
    expect(contrast('#000', '#fff', LIGHT)).toBeCloseTo(21, 5)
  })

  for (const [name, textRule, backgroundRule] of BLOCKS) {
    it(`${name}：浅色、深色主题都不低于 4.5:1`, () => {
      const text = declared(textRule, 'color')
      const background = declared(backgroundRule, 'background')
      expect(contrast(text, background, LIGHT)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(text, background, DARK)).toBeGreaterThanOrEqual(4.5)
    })
  }
})
