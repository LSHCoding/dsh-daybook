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

  class FakeMenuItem {
    readonly role: string
    readonly type: string
    readonly submenu?: FakeMenu
    label: string

    constructor(options: ItemOptions) {
      this.role = options.role?.toLowerCase() ?? ''
      this.type = options.type ?? 'normal'
      this.label = options.label ?? options.role ?? ''
      const submenu = options.submenu ?? defaults[this.role]
      if (submenu !== undefined) this.submenu = FakeMenu.buildFromTemplate(submenu)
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

function menu() {
  const platform = createElectronPlatform({ appDir: '', logger: new MemoryLogger() })
  platform.setAppMenu({
    appName: 'daybook', about: '关于 daybook', settings: '设置…', quit: '退出 daybook', edit: '编辑', window: '窗口',
  }, { settings: () => {}, quit: () => {} })
  return electron.FakeMenu.setApplicationMenu.mock.lastCall?.[0]
}

describe('macOS 应用菜单', () => {
  it('窗口菜单有原生 Close role（⌘W），保留 Electron 的默认窗口操作', () => {
    const windows = menu()?.items.find(item => item.role?.toLowerCase() === 'windowmenu')
    expect(windows?.submenu?.items.map(item => item.role)).toEqual(['close', 'minimize', 'zoom', '', 'front'])
  })
})
