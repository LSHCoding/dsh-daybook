import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_EVENTS, APP_METHODS } from '../../../src/shared/app-api.ts'
import { COMMON_STRINGS } from '../../../src/shared/i18n/common.ts'
import { placeholders } from '../../../src/shared/i18n/index.ts'
import { TALK_STRINGS } from '../../../src/shared/i18n/talk.ts'
import { pluralUiKey, tUi, UI_STRINGS } from '../../../src/shared/i18n/ui.ts'
import { describeError } from '../../../src/app/renderer/i18n.ts'
import { formatShortcut, matchCaptureCommand, matchMainCommand, MAIN_SHORTCUTS } from '../../../src/app/renderer/shortcuts.ts'
import { resolveAppearance } from '../../../src/app/renderer/appearance.ts'
import { timeRange } from '../../../src/app/renderer/format.ts'
import type { BlockIssueCode } from '../../../src/shared/types.ts'
import { at, prefs, status, TZ } from './fixtures.ts'

const RENDERER_DIR = join(import.meta.dirname, '../../../src/app/renderer')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (/\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

describe('界面文案字典（design-spec 12）', () => {
  it('中英文的键一致，同一键的占位符一致，没有空串', () => {
    expect(Object.keys(UI_STRINGS.en).sort()).toEqual(Object.keys(UI_STRINGS.zh).sort())
    for (const key of Object.keys(UI_STRINGS.zh) as Array<keyof typeof UI_STRINGS.zh>) {
      expect(UI_STRINGS.zh[key], key).not.toBe('')
      expect(UI_STRINGS.en[key], key).not.toBe('')
      expect(placeholders(UI_STRINGS.en[key]), key).toEqual(placeholders(UI_STRINGS.zh[key]))
    }
  })

  it('「今天」页和对话的字典也一样（V0.1.9）', () => {
    expect(Object.keys(TALK_STRINGS.en).sort()).toEqual(Object.keys(TALK_STRINGS.zh).sort())
    for (const key of Object.keys(TALK_STRINGS.zh) as Array<keyof typeof TALK_STRINGS.zh>) {
      expect(TALK_STRINGS.zh[key], key).not.toBe('')
      expect(TALK_STRINGS.en[key], key).not.toBe('')
      expect(placeholders(TALK_STRINGS.en[key]), key).toEqual(placeholders(TALK_STRINGS.zh[key]))
    }
  })

  it('界面代码里写死的文案键都在字典里', () => {
    const keys = new Set<string>([...Object.keys(UI_STRINGS.zh), ...Object.keys(COMMON_STRINGS.zh)])
    const prefixes = new Set([...keys].map(key => key.split('.')[0] ?? ''))
    // 方法名（projects.list）和事件名（capture.shown）也长这样：按接口表排除。
    const apiNames = new Set<string>([...APP_METHODS, ...APP_EVENTS])
    const missing: string[] = []
    for (const file of sourceFiles(RENDERER_DIR)) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/'([a-z][a-zA-Z]*\.[a-zA-Z0-9_.-]+)'/g)) {
        const key = match[1] ?? ''
        if (!prefixes.has(key.split('.')[0] ?? '') || apiNames.has(key)) continue
        if (!keys.has(key)) missing.push(key)
      }
    }
    expect(missing).toEqual([])
  })

  it('时间块校验的每个问题码都有文案', () => {
    // 写成「问题码 → true」的对象：契约里新增问题码时这里过不了类型检查，提醒补文案。
    const codes: Record<BlockIssueCode, true> = {
      'invalid-range': true, 'crosses-midnight': true, 'task-required': true, 'title-required': true, 'task-archived': true,
      'task-missing': true, 'task-done': true, 'overlap': true, 'after-due-date': true, 'in-past': true, 'outside-window': true,
    }
    for (const code of Object.keys(codes)) expect(Object.hasOwn(UI_STRINGS.zh, `block.issue.${code}`), code).toBe(true)
  })

  it('错误说明：文案后附系统错误信息；带 {name} 的文案用 detail 填进去', () => {
    expect(describeError('zh', { code: 'daybook/db/write-failed', detail: 'SQLITE_FULL' })).toBe('保存失败（SQLITE_FULL）')
    expect(describeError('en', { code: 'daybook/db/write-failed' })).toBe('Saving failed')
    expect(describeError('zh', { code: 'daybook/shortcut/system-conflict', detail: '聚焦搜索' })).toBe('可能与系统快捷键冲突：聚焦搜索')
    // 超长：说上限，不露出字段名
    expect(describeError('zh', { code: 'daybook/entry/too-long' })).toContain('1,000,000')
    expect(describeError('en', { code: 'daybook/entry/too-long' })).toContain('1,000,000')
    expect(describeError('zh', { code: 'daybook/review/too-long' })).toContain('20,000')
    expect(describeError('en', { code: 'daybook/review/too-long' })).toContain('20,000')
  })
})

describe('小程序内快捷键（S-02、design-spec 9.9）', () => {
  const key = (init: Partial<{ key: string; code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }>) => ({
    key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...init,
  })

  it('macOS 用 ⌘，Windows、Linux 换成 Ctrl', () => {
    expect(matchMainCommand(key({ key: 'f', code: 'KeyF', metaKey: true }), 'darwin')).toBe('search')
    expect(matchMainCommand(key({ key: 'f', code: 'KeyF', ctrlKey: true }), 'darwin')).toBeNull()
    expect(matchMainCommand(key({ key: 'f', code: 'KeyF', ctrlKey: true }), 'win32')).toBe('search')
    expect(matchMainCommand(key({ key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }), 'darwin')).toBe('toggleTimer')
    expect(matchMainCommand(key({ key: 'N', code: 'KeyN', ctrlKey: true, shiftKey: true }), 'linux')).toBe('newEntry')
    expect(matchMainCommand(key({ key: 'n', code: 'KeyN', ctrlKey: true }), 'linux')).toBe('newTask')
    expect(matchMainCommand(key({ key: '“', code: 'BracketLeft', metaKey: true }), 'darwin')).toBe('prev')
    expect(matchMainCommand(key({ key: '1', code: 'Digit1', metaKey: true }), 'darwin')).toBe('weekView')
    expect(matchCaptureCommand(key({ key: 'Enter', metaKey: true }), 'darwin')).toBe('save')
    expect(matchCaptureCommand(key({ key: 'Enter', ctrlKey: true }), 'win32')).toBe('save')
    expect(matchCaptureCommand(key({ key: 'Enter' }), 'darwin')).toBeNull()
    expect(matchCaptureCommand(key({ key: 'Escape' }), 'darwin')).toBe('hide')
  })

  it('显示写法：⌘⇧N、Ctrl+Shift+N、⌘↩、Esc', () => {
    expect(formatShortcut(MAIN_SHORTCUTS.newEntry, 'darwin')).toBe('⇧⌘N')
    expect(formatShortcut(MAIN_SHORTCUTS.newEntry, 'win32')).toBe('Ctrl+Shift+N')
    expect(formatShortcut('CommandOrControl+Enter', 'darwin')).toBe('⌘↩')
    expect(formatShortcut('CommandOrControl+Enter', 'linux')).toBe('Ctrl+Enter')
    expect(formatShortcut('Escape', 'darwin')).toBe('Esc')
  })
})

describe('语言与外观的解析（S-03、design-spec 12）', () => {
  const system = { dark: true, locale: 'en' as const }

  it('固定的偏好立即生效，不等主进程', () => {
    expect(resolveAppearance(prefs({ locale: 'zh', theme: 'light' }), status({ appearance: { locale: 'en', theme: 'dark' } }), system)).toEqual({ locale: 'zh', theme: 'light' })
  })

  it('跟随 dsh、跟随系统时以主进程解析好的值为准', () => {
    expect(resolveAppearance(prefs({ locale: 'dsh', theme: 'system' }), status({ appearance: { locale: 'en', theme: 'dark' } }), system)).toEqual({ locale: 'en', theme: 'dark' })
  })

  it('状态还没到时用上次同步的 dsh 外观，从未同步过时跟随系统', () => {
    const synced = prefs({ locale: 'dsh', theme: 'dsh', lastDshAppearance: { locale: 'zh', theme: 'light' } })
    expect(resolveAppearance(synced, null, system)).toEqual({ locale: 'zh', theme: 'light' })
    expect(resolveAppearance(prefs({ locale: 'dsh', theme: 'dsh' }), null, system)).toEqual({ locale: 'en', theme: 'dark' })
    expect(resolveAppearance(null, null, { dark: false, locale: 'zh' })).toEqual({ locale: 'zh', theme: 'light' })
  })
})

describe('日期与时刻的显示', () => {
  it('截止日期：还剩几天、今天、已过期（C-04）', () => {
    expect(tUi('en', 'due.inDays', { days: 3 })).toBe('3 days left')
    expect(tUi('en', pluralUiKey('en', 'due.inDays', 1), { days: 1 })).toBe('1 day left')
    expect(tUi('en', pluralUiKey('en', 'due.overdueDays', 1), { days: 1 })).toBe('1 day overdue')
    expect(tUi('en', pluralUiKey('en', 'task.plan.changed', 1), { count: 1 })).toBe('Changed 1 time')
    expect(tUi('en', pluralUiKey('en', 'search.count', 1), { count: 1 })).toBe('1 result')
    expect(tUi('zh', pluralUiKey('zh', 'search.count', 1), { count: 1 })).toBe('找到 1 条结果')
  })

  it('到次日 0:00 结束写成 24:00；跨日期的两端都带日期', () => {
    expect(timeRange(at('2026-11-11', '23:00'), at('2026-11-12', '00:00'), TZ)).toBe('23:00–24:00')
    expect(timeRange(at('2026-11-11', '23:30'), at('2026-11-12', '01:00'), TZ)).toBe('11-11 23:30–11-12 01:00')
  })
})
