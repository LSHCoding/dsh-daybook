import { describe, expect, it } from 'vitest'
import {
  CAPTURE_BACKGROUND, nextLastDshAppearance, resolveAppearance, resolveLocale, resolveTheme, systemLocale, TITLE_BAR_SYMBOL,
  WINDOW_BACKGROUND, type SystemAppearanceSource,
} from '../../../src/app/main/appearance.ts'
import { placeholders, type Bilingual } from '../../../src/shared/i18n/index.ts'
import { connectionLabel, MAIN_STRINGS, tMain } from '../../../src/shared/i18n/main.ts'

function system(languages: string[], dark: boolean): SystemAppearanceSource {
  return { getPreferredSystemLanguages: () => languages, nativeTheme: { shouldUseDarkColors: dark } }
}

describe('语言', () => {
  it('固定中文、英文时不看别的', () => {
    expect(resolveLocale('zh', { locale: 'en', theme: 'dark' }, null, ['en-US'])).toBe('zh')
    expect(resolveLocale('en', null, { locale: 'zh', theme: 'light' }, ['zh-CN'])).toBe('en')
  })

  it('跟随 dsh：用选定 Host 推来的值；离线时用记下的值；都没有时跟随系统', () => {
    expect(resolveLocale('dsh', { locale: 'en', theme: 'system' }, { locale: 'zh', theme: 'light' }, ['zh-CN'])).toBe('en')
    expect(resolveLocale('dsh', null, { locale: 'zh', theme: 'light' }, ['en-US'])).toBe('zh')
    expect(resolveLocale('dsh', null, null, ['zh-Hans-CN'])).toBe('zh')
    expect(resolveLocale('dsh', { locale: null, theme: 'system' }, { locale: 'zh', theme: 'light' }, ['en-GB'])).toBe('en')
  })

  it('跟随系统：取第一个认得出的语言，都不认识时用英文', () => {
    expect(resolveLocale('system', { locale: 'zh', theme: 'dark' }, null, ['fr-FR', 'zh-TW'])).toBe('zh')
    expect(systemLocale(['de', 'ja'])).toBe('en')
    expect(systemLocale([])).toBe('en')
  })
})

describe('明暗', () => {
  it('固定浅色、深色时不看别的', () => {
    expect(resolveTheme('light', { locale: null, theme: 'dark' }, null, true)).toBe('light')
    expect(resolveTheme('dark', null, null, false)).toBe('dark')
  })

  it('跟随 dsh：dsh 固定明暗时用它；dsh 也是跟随系统、离线且没记下时跟随系统', () => {
    expect(resolveTheme('dsh', { locale: null, theme: 'dark' }, null, false)).toBe('dark')
    expect(resolveTheme('dsh', { locale: null, theme: 'system' }, { locale: null, theme: 'light' }, true)).toBe('dark')
    expect(resolveTheme('dsh', null, { locale: null, theme: 'light' }, true)).toBe('light')
    expect(resolveTheme('dsh', null, null, true)).toBe('dark')
  })

  it('跟随系统', () => {
    expect(resolveTheme('system', { locale: null, theme: 'light' }, null, true)).toBe('dark')
    expect(resolveTheme('system', null, null, false)).toBe('light')
  })
})

describe('resolveAppearance / nextLastDshAppearance', () => {
  it('从偏好、选定 Host 的外观和系统算出生效值（注入 app.getPreferredSystemLanguages 与 nativeTheme）', () => {
    const prefs = { locale: 'dsh' as const, theme: 'dsh' as const, lastDshAppearance: null }
    expect(resolveAppearance(prefs, { locale: 'zh', theme: 'dark' }, system(['en-US'], false))).toEqual({ locale: 'zh', theme: 'dark' })
    expect(resolveAppearance(prefs, null, system(['zh-CN'], true))).toEqual({ locale: 'zh', theme: 'dark' })
    expect(resolveAppearance({ ...prefs, locale: 'system', theme: 'light' }, { locale: 'zh', theme: 'dark' }, system(['en'], true)))
      .toEqual({ locale: 'en', theme: 'light' })
  })

  it('选定 Host 推来的外观变了才更新记下的值', () => {
    expect(nextLastDshAppearance({ locale: 'en', theme: 'dark' }, null)).toEqual({ locale: 'en', theme: 'dark' })
    expect(nextLastDshAppearance({ locale: 'en', theme: 'dark' }, { locale: 'en', theme: 'dark' })).toBeNull()
    expect(nextLastDshAppearance({ locale: null, theme: 'dark' }, { locale: 'en', theme: 'dark' })).toEqual({ locale: null, theme: 'dark' })
    expect(nextLastDshAppearance(null, { locale: 'en', theme: 'dark' })).toBeNull()
  })

  it('窗口底色取 tokens.css 的 bg，小窗底色取 surface', () => {
    expect(WINDOW_BACKGROUND).toEqual({ light: '#FBFAF7', dark: '#1C1B19' })
    expect(CAPTURE_BACKGROUND).toEqual({ light: '#FFFFFF', dark: '#2B2A26' })
    expect(TITLE_BAR_SYMBOL).toEqual({ light: '#23211D', dark: '#EDE9E2' })
  })
})

/** 每份字典：两种语言的键一致，同一键的占位符一致，没有空串（与 tests/shared/i18n.spec.ts 同样的检查）。 */
function expectParity(dict: Bilingual<string>): void {
  expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.zh).sort())
  for (const key of Object.keys(dict.zh)) {
    const zh = dict.zh[key] ?? ''
    const en = dict.en[key] ?? ''
    expect(zh, key).not.toBe('')
    expect(en, key).not.toBe('')
    expect(placeholders(en), key).toEqual(placeholders(zh))
  }
}

describe('主进程文案（shared/i18n/main.ts）', () => {
  it('中英两份的键和占位符一致', () => {
    expectParity(MAIN_STRINGS)
  })

  it('菜单栏、连接状态、退出与自启的文案', () => {
    expect(tMain('zh', 'tray.session.running', { task: '实现最小对照', duration: '00:42' })).toBe('当前专注：实现最小对照 · 00:42')
    expect(tMain('en', 'tray.proposals', { count: 3 })).toBe('Suggestions to confirm (3)')
    expect(tMain('zh', 'quit.keepSession')).toBe('先不结束，下次启动时核对')
    expect(tMain('en', 'autostart.ask.title')).toBe('Start daybook when you log in?')
  })

  it('连接状态：dsh 正常退出只是「未运行」，认证失败才是「连接异常」并带原因', () => {
    expect(connectionLabel('zh', 'offline', null)).toBe('dsh 未运行')
    expect(connectionLabel('en', 'connected', null)).toBe('Connected')
    expect(connectionLabel('zh', 'connecting', null)).toBe('正在连接')
    expect(connectionLabel('zh', 'error', { code: 'daybook/channel/protocol-mismatch' })).toBe('连接异常：小程序与 dsh 插件的版本不兼容')
    expect(connectionLabel('en', 'error', null)).toContain('Connection problem')
  })
})
