// 全局快捷键（design-spec 9.2，需求 A-02、S-01、S-02）：登记、失败时退回旧组合、两个命令互换、按住只算一次、macOS 系统快捷键冲突。
import { describe, expect, it } from 'vitest'
import { ShortcutManager, TRIGGER_GUARD_MS, type ShortcutCommand } from '../../../src/app/main/shortcuts.ts'
import type { Locale } from '../../../src/shared/i18n/index.ts'
import { FakeShortcuts } from './infra/fake-platform.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

const DEFAULTS = { capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+O' }

/** 只有 ⌘Space（聚焦搜索，编号 64）启用的系统快捷键。 */
const SPOTLIGHT_XML = `<?xml version="1.0"?><plist version="1.0"><dict><key>AppleSymbolicHotKeys</key><dict>
  <key>64</key><dict><key>enabled</key><true/><key>value</key><dict>
  <key>parameters</key><array><integer>32</integer><integer>49</integer><integer>1048576</integer></array>
  <key>type</key><string>standard</string></dict></dict></dict></dict></plist>`

function setup(options: { platform?: string; xml?: string | null } = {}) {
  const backend = new FakeShortcuts()
  const triggered: ShortcutCommand[] = []
  const clock = { now: 0 }
  const locale = { value: 'zh' as Locale }
  let statusEvents = 0
  const platform = options.platform ?? 'darwin'
  const manager = new ShortcutManager({
    platform,
    backend,
    readSystemHotkeys: options.xml === undefined ? undefined : () => Promise.resolve(options.xml ?? null),
    locale: () => locale.value,
    onTrigger: command => triggered.push(command),
    onStatus: () => {
      statusEvents++
    },
    logger: new MemoryLogger(),
    now: () => clock.now,
  })
  return { manager, backend, triggered, clock, locale, statusEvents: () => statusEvents }
}

describe('ShortcutManager', () => {
  it('登记三个默认快捷键，状态里报已生效', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    expect([...backend.registered.keys()]).toEqual(['Control+Alt+N', 'Control+Alt+M', 'Control+Alt+O'])
    expect(manager.statuses()).toEqual([
      { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
      { command: 'main', accelerator: 'Control+Alt+M', registered: true },
      { command: 'compose', accelerator: 'Control+Alt+O', registered: true },
    ])
    expect(manager.activeAccelerator('capture')).toBe('Control+Alt+N')
  })

  it('按下时触发对应的命令；按住不放的自动重复只算一次', () => {
    const { manager, backend, triggered, clock } = setup()
    manager.apply(DEFAULTS)
    backend.press('Control+Alt+N')
    for (let i = 0; i < 10; i++) {
      clock.now += 33
      backend.press('Control+Alt+N')
    }
    expect(triggered).toEqual(['capture'])
    clock.now += TRIGGER_GUARD_MS
    backend.press('Control+Alt+N')
    backend.press('Control+Alt+M')
    expect(triggered).toEqual(['capture', 'capture', 'main'])
  })

  it('清空表示不登记：状态是没有设置，不算失败', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    manager.apply({ capture: '', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(backend.registered.has('Control+Alt+N')).toBe(false)
    expect(manager.status('capture')).toEqual({ command: 'capture', accelerator: '', registered: false })
  })

  it('组合被占用：没有可退回的时报 taken、未生效', () => {
    const { manager, backend } = setup({ platform: 'win32' })
    backend.taken.add('Control+Alt+N')
    manager.apply(DEFAULTS)
    expect(manager.status('capture')).toEqual({
      command: 'capture', accelerator: 'Control+Alt+N', registered: false, error: { code: 'daybook/shortcut/taken' },
    })
    expect(manager.status('main').registered).toBe(true)
  })

  it('改成被占用的新组合：恢复旧的并提示，error.detail 是没登记上的新组合（S-02）', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    backend.taken.add('Control+Alt+K')
    manager.apply({ capture: 'Control+Alt+K', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(backend.registered.has('Control+Alt+N')).toBe(true)
    expect(manager.status('capture')).toEqual({
      command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+K' },
    })
    // 占用它的应用退出后再 apply 同样的值：重新登记新组合。
    backend.taken.delete('Control+Alt+K')
    manager.apply({ capture: 'Control+Alt+K', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(manager.status('capture')).toEqual({ command: 'capture', accelerator: 'Control+Alt+K', registered: true })
    expect(backend.registered.has('Control+Alt+N')).toBe(false)
  })

  it('fallbacks()：列出退回了旧组合的命令和仍在生效的旧组合（主程序据此写回偏好）；没有旧组合可退时不算', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    expect(manager.fallbacks()).toEqual([])
    backend.taken.add('Control+Alt+K')
    manager.apply({ capture: 'Control+Alt+K', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(manager.fallbacks()).toEqual([{ command: 'capture', accelerator: 'Control+Alt+N' }])
    // 偏好写回旧组合后按它 apply：同一组键不重新登记，提示也清掉。
    backend.calls.length = 0
    manager.apply(DEFAULTS)
    expect(backend.calls).toEqual([])
    expect(manager.fallbacks()).toEqual([])
    expect(manager.status('capture')).toEqual({ command: 'capture', accelerator: 'Control+Alt+N', registered: true })
    const fresh = setup()
    fresh.backend.taken.add('Control+Alt+K')
    fresh.manager.apply({ capture: 'Control+Alt+K', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(fresh.manager.fallbacks()).toEqual([])
  })

  it('两个命令互换组合也能成功；设成同一组键时后一个报占用', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    manager.apply({ capture: 'Control+Alt+M', main: 'Control+Alt+N', compose: DEFAULTS.compose })
    expect(manager.statuses().map(status => [status.accelerator, status.registered])).toEqual([['Control+Alt+M', true], ['Control+Alt+N', true], ['Control+Alt+O', true]])
    backend.press('Control+Alt+M')
    const duplicate = setup()
    duplicate.manager.apply({ capture: 'Control+Alt+N', main: 'Control+Alt+N', compose: DEFAULTS.compose })
    expect(duplicate.manager.status('main')).toMatchObject({ registered: false, error: { code: 'daybook/shortcut/duplicate' } })
  })

  it('三个互不相同：到「今天」输入和另两个任一个撞上时报 duplicate；清空后别的命令可以用它', () => {
    const { manager, backend, triggered } = setup()
    manager.apply(DEFAULTS)
    backend.press('Control+Alt+O')
    expect(triggered).toEqual(['compose'])
    manager.apply({ ...DEFAULTS, compose: DEFAULTS.main })
    expect(manager.status('compose')).toEqual({
      command: 'compose', accelerator: 'Control+Alt+O', registered: true, error: { code: 'daybook/shortcut/duplicate', detail: 'Control+Alt+M' },
    })
    manager.apply({ ...DEFAULTS, capture: DEFAULTS.compose })
    expect(manager.status('capture')).toMatchObject({ accelerator: 'Control+Alt+N', error: { code: 'daybook/shortcut/duplicate' } })
    manager.apply({ ...DEFAULTS, compose: '', capture: DEFAULTS.compose })
    expect(manager.status('capture')).toEqual({ command: 'capture', accelerator: 'Control+Alt+O', registered: true })
    expect(manager.status('compose')).toEqual({ command: 'compose', accelerator: '', registered: false })
  })

  it('同一组物理按键换个写法：不注销重登记，只更新写法', () => {
    const { manager, backend } = setup()
    manager.apply({ capture: 'Command+P', main: DEFAULTS.main, compose: DEFAULTS.compose })
    backend.calls.length = 0
    manager.apply({ capture: 'Super+P', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(backend.calls).toEqual([])
    expect(manager.status('capture')).toEqual({ command: 'capture', accelerator: 'Super+P', registered: true })
  })

  it('写法不合法时报 invalid', () => {
    const { manager } = setup()
    manager.apply({ capture: 'N', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(manager.status('capture')).toMatchObject({ registered: false, error: { code: 'daybook/shortcut/invalid', detail: 'no-modifier' } })
  })

  it('macOS：和已启用的系统快捷键相同时带冲突警告，名称跟着语言变', async () => {
    const { manager, locale, statusEvents } = setup({ xml: SPOTLIGHT_XML })
    manager.apply({ capture: 'Command+Space', main: DEFAULTS.main, compose: DEFAULTS.compose })
    await manager.settled()
    expect(manager.status('capture')).toEqual({
      command: 'capture',
      accelerator: 'Command+Space',
      registered: true,
      warning: { code: 'daybook/shortcut/system-conflict', detail: '显示“聚焦”搜索' },
    })
    expect(manager.status('main').warning).toBeUndefined()
    const before = statusEvents()
    locale.value = 'en'
    manager.refreshLocale()
    expect(statusEvents()).toBe(before + 1)
    expect(manager.status('capture').warning?.detail).toBe('Show Spotlight search')
  })

  it('dispose 注销全部，之后不再登记', () => {
    const { manager, backend } = setup()
    manager.apply(DEFAULTS)
    manager.dispose()
    expect(backend.registered.size).toBe(0)
    manager.apply({ capture: 'Control+Alt+K', main: DEFAULTS.main, compose: DEFAULTS.compose })
    expect(backend.registered.size).toBe(0)
  })
})
