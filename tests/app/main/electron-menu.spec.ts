import { describe, expect, it, vi } from 'vitest'
import { createElectronPlatform } from '../../../src/app/main/electron-platform.ts'
import { MemoryLogger } from './infra/helpers.ts'

const electron = vi.hoisted(() => {
  interface ItemOptions {
    label?: string
    role?: string
    type?: string
    submenu?: ItemOptions[]
  }

  // Electron 44.10.2 的 menu-item-roles.ts 在 macOS 上提供这几组默认子项。
  const defaults: Record<string, ItemOptions[]> = {
    windowmenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
    editmenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }, { type: 'separator' },
      { label: 'Substitutions', submenu: [{ role: 'showSubstitutions' }] },
      { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
    ],
  }

  // 和 Electron 一致：没有 role、没有子菜单时，role、submenu 是 null（menu-item.ts 的 overrideReadOnlyProperty 默认值），不是 undefined。
  // 之前这里留 undefined，localizeMenu 对叶子项递归时抛 TypeError 的问题就测不出来。
  class FakeMenuItem {
    readonly role: string | null
    readonly type: string
    readonly submenu: FakeMenu | null
    label: string

    constructor(options: ItemOptions) {
      this.role = options.role?.toLowerCase() ?? null
      this.type = options.type ?? 'normal'
      this.label = options.label ?? options.role ?? ''
      const submenu = options.submenu ?? defaults[this.role ?? '']
      this.submenu = submenu === undefined ? null : FakeMenu.buildFromTemplate(submenu)
    }
  }

  class FakeMenu {
    static readonly setApplicationMenu = vi.fn<(menu: FakeMenu | null) => void>()
    readonly items: FakeMenuItem[]

    static buildFromTemplate(template: ItemOptions[]): FakeMenu {
      return new FakeMenu(template.map(item => new FakeMenuItem(item)))
    }

    constructor(items: FakeMenuItem[]) {
      this.items = items
    }

    insert(pos: number, item: FakeMenuItem): void {
      this.items.splice(pos, 0, item)
    }
  }

  return { FakeMenuItem, FakeMenu }
})

vi.mock('electron', () => ({
  app: {},
  ipcMain: {},
  Menu: electron.FakeMenu,
  MenuItem: electron.FakeMenuItem,
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}))

function menu(locale: 'zh' | 'en' = 'zh') {
  const platform = createElectronPlatform({ appDir: '', logger: new MemoryLogger() })
  const labels = {
    locale,
    appName: 'daybook', about: '关于 daybook', settings: '设置…', quit: '退出 daybook', edit: '编辑', window: '窗口',
  }
  platform.setAppMenu(labels, { settings: () => {}, quit: () => {} })
  return electron.FakeMenu.setApplicationMenu.mock.lastCall?.[0]
}

describe('macOS 应用菜单', () => {
  it('菜单装得上：叶子项的 submenu 是 null 时也不抛错，应用菜单交给 setApplicationMenu', () => {
    electron.FakeMenu.setApplicationMenu.mockClear()
    const installed = menu()
    expect(electron.FakeMenu.setApplicationMenu).toHaveBeenCalledTimes(1)
    const [app] = installed?.items ?? []
    expect(app?.submenu?.items.map(item => item.label)).toContain('设置…')
    expect(app?.submenu?.items.map(item => item.label)).toContain('退出 daybook')
  })

  it('窗口菜单有原生 Close role（⌘W），保留 Electron 的默认窗口操作', () => {
    const windows = menu()?.items.find(item => item.role?.toLowerCase() === 'windowmenu')
    expect(windows?.submenu?.items.map(item => item.role)).toEqual(['close', 'minimize', 'zoom', null, 'front'])
  })

  it.each([
    ['zh', '隐藏 daybook', '复制', '朗读', '开始朗读', '关闭窗口'],
    ['en', 'Hide daybook', 'Copy', 'Speech', 'Start Speaking', 'Close Window'],
  ] as const)('%s 本地化已有的操作和嵌套菜单，保留系统 role', (locale, hide, copy, speech, speak, close) => {
    const [app, edit, window] = menu(locale)?.items ?? []
    expect(app?.submenu?.items.find(item => item.role === 'hide')?.label).toBe(hide)
    expect(edit?.role).toBe('editmenu')
    expect(edit?.submenu?.items.find(item => item.role === 'copy')?.label).toBe(copy)
    expect(edit?.submenu?.items.find(item => item.label === speech)?.submenu?.items[0]).toMatchObject({ role: 'startspeaking', label: speak })
    expect(window?.submenu?.items.find(item => item.role === 'close')?.label).toBe(close)
  })
})
