// 语言与明暗跟随 dsh（design-spec 4.1 第 10 点、12）：只读 locale.preference、ui-theme.preference，脱敏读取，页面上报的语言兜底。

import { describe, expect, it } from 'vitest'
import {
  AppearanceSync, readAppearancePreferences, resolveAppearance, type SettingsDescriber,
} from '../../src/web/appearance.ts'

function settings(rows: Array<{ ns: string; value: unknown }>, calls: unknown[] = []): SettingsDescriber {
  return {
    describe: (options) => {
      calls.push(options)
      return rows
    },
  }
}

describe('readAppearancePreferences', () => {
  it('只取两个命名空间的 preference，按脱敏方式读', () => {
    const calls: unknown[] = []
    const prefs = readAppearancePreferences(settings([
      { ns: 'llm-deepseek', value: { preference: 'zh', apiKey: 'secret' } },
      { ns: 'locale', value: { preference: 'zh-CN' } },
      { ns: 'ui-theme', value: { preference: 'dark' } },
    ], calls))
    expect(prefs).toEqual({ locale: 'zh', theme: 'dark' })
    expect(calls).toEqual([{ redactSecrets: true }])
  })

  it('没有偏好、认不出的值、settings 不在或抛异常时按没有偏好处理', () => {
    expect(readAppearancePreferences(undefined)).toEqual({ locale: null, theme: 'system' })
    expect(readAppearancePreferences(settings([{ ns: 'locale', value: {} }, { ns: 'ui-theme', value: { preference: 'sepia' } }])))
      .toEqual({ locale: null, theme: 'system' })
    expect(readAppearancePreferences(settings([{ ns: 'locale', value: { preference: 'fr' } }, { ns: 'ui-theme', value: null }])))
      .toEqual({ locale: null, theme: 'system' })
    const broken: SettingsDescriber = {
      describe: () => {
        throw new Error('settings is unloading')
      },
    }
    expect(readAppearancePreferences(broken)).toEqual({ locale: null, theme: 'system' })
  })
})

describe('resolveAppearance', () => {
  it('语言先看 dsh 的偏好，再看页面上报的生效语言；都没有时为 null', () => {
    expect(resolveAppearance({ locale: 'en', theme: 'light' }, 'zh-CN')).toEqual({ locale: 'en', theme: 'light' })
    expect(resolveAppearance({ locale: null, theme: 'system' }, 'zh-Hans-CN')).toEqual({ locale: 'zh', theme: 'system' })
    expect(resolveAppearance({ locale: null, theme: 'dark' }, 'en-US')).toEqual({ locale: 'en', theme: 'dark' })
    expect(resolveAppearance({ locale: null, theme: 'system' }, null)).toEqual({ locale: null, theme: 'system' })
  })
})

describe('AppearanceSync', () => {
  it('settings 出现、刷新、页面上报时重算，结果变了才通知', () => {
    const rows = [{ ns: 'locale', value: { preference: '' } }, { ns: 'ui-theme', value: { preference: 'system' } }]
    const sync = new AppearanceSync()
    let changes = 0
    sync.onChange(() => {
      changes += 1
    })
    expect(sync.get()).toEqual({ locale: null, theme: 'system' })
    expect(sync.locale()).toBeNull()
    sync.setSettings(settings(rows))
    expect(changes).toBe(0)
    sync.setReportedLocale('zh-CN')
    expect(sync.get()).toEqual({ locale: 'zh', theme: 'system' })
    expect(sync.reportedLocale()).toBe('zh')
    expect(changes).toBe(1)
    sync.setReportedLocale('zh-CN')
    sync.setReportedLocale('zh-TW')
    expect(changes).toBe(1)
    rows[0] = { ns: 'locale', value: { preference: 'en' } }
    rows[1] = { ns: 'ui-theme', value: { preference: 'dark' } }
    sync.refresh()
    expect(sync.get()).toEqual({ locale: 'en', theme: 'dark' })
    expect(sync.locale()).toBe('en')
    expect(changes).toBe(2)
    // settings 服务撤下：回到页面上报的语言和跟随系统的明暗。
    sync.setSettings(undefined)
    expect(sync.get()).toEqual({ locale: 'zh', theme: 'system' })
    expect(changes).toBe(3)
  })

  it('监听者抛异常不影响其他监听者', () => {
    const sync = new AppearanceSync()
    let called = false
    sync.onChange(() => {
      throw new Error('listener failed')
    })
    sync.onChange(() => {
      called = true
    })
    sync.setReportedLocale('en')
    expect(called).toBe(true)
  })
})
