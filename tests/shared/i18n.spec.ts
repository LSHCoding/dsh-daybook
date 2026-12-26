import { describe, expect, it } from 'vitest'
import { ERROR_CODES } from '../../src/shared/errors.ts'
import { COMMON_STRINGS, formatDuration, formatDurationShort } from '../../src/shared/i18n/common.ts'
import { ERROR_STRINGS, errorMessage } from '../../src/shared/i18n/errors.ts'
import { format, mapLocaleTag, placeholders, type Bilingual } from '../../src/shared/i18n/index.ts'

/** 每份字典：两种语言的键一致，同一键的占位符一致，没有空串。 */
export function expectParity(dict: Bilingual<string>): void {
  expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.zh).sort())
  for (const key of Object.keys(dict.zh)) {
    const zh = dict.zh[key] ?? ''
    const en = dict.en[key] ?? ''
    expect(zh, key).not.toBe('')
    expect(en, key).not.toBe('')
    expect(placeholders(en), key).toEqual(placeholders(zh))
  }
}

describe('文案字典', () => {
  it('公共字典两种语言一致', () => {
    expectParity(COMMON_STRINGS)
  })

  it('每个错误码都有中英文文案', () => {
    expectParity(ERROR_STRINGS)
    expect(Object.keys(ERROR_STRINGS.zh).sort()).toEqual([...ERROR_CODES].sort())
  })

  it('未知错误码按 internal 显示', () => {
    expect(errorMessage('zh', { code: 'daybook/nope' })).toBe(ERROR_STRINGS.zh['daybook/internal'])
    expect(errorMessage('en', { code: 'daybook/shortcut/system-conflict' }, { name: 'Spotlight' })).toContain('Spotlight')
  })

  it('format 与语言标签', () => {
    expect(format('{a} 和 {b}', { a: 1 })).toBe('1 和 {b}')
    expect(mapLocaleTag('zh-CN')).toBe('zh')
    expect(mapLocaleTag('en-US')).toBe('en')
    expect(mapLocaleTag('fr')).toBeNull()
    expect(mapLocaleTag(undefined)).toBeNull()
  })

  it('时长显示', () => {
    expect(formatDuration('zh', 108 * 60_000)).toBe('1 小时 48 分')
    expect(formatDuration('en', 108 * 60_000)).toBe('1h 48m')
    expect(formatDuration('zh', 60 * 60_000)).toBe('1 小时')
    expect(formatDuration('en', 30_000)).toBe('0m')
  })

  it('时长短写：中英文都写成 5h 19m', () => {
    for (const locale of ['zh', 'en'] as const) {
      expect([45, 120, 319, 648].map(minutes => formatDurationShort(locale, minutes * 60_000))).toEqual(['45m', '2h', '5h 19m', '10h 48m'])
    }
  })
})
