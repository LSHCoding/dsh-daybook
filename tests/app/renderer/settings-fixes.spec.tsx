// @vitest-environment jsdom
// 设置页和相关入口的审查修复（#96 #97 #98 #101 #107 #108 #109 #117 #118 #141 #143 #157）。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { DataInfo, McpInfo } from '../../../src/shared/app-api.ts'
import type { Prefs } from '../../../src/shared/types.ts'
import {
  disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, prefs, settle, status, trapUnhandled, type FakeBridge,
} from './helpers.tsx'

let checkUnhandled: () => void

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  disposeControllers()
  checkUnhandled()
})

function info(backupCount: number): DataInfo {
  return { dataDir: '/data', dbPath: '/data/daybook.db', launcherPath: null, backupsDir: '/backups', backupCount, logsDir: '/logs' }
}

function recorder(name: string): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: new RegExp(`^${name}[：:]`) })
}

/** 快捷键行的说明（页面上别的分区没读到数据时也有 alert）。 */
function alertText(): string {
  return screen.getAllByRole('alert').map(node => node.textContent ?? '').join('\n')
}

async function runRestore(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '恢复…' }))
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '选择文件…' }))
  await settle()
}

describe('恢复（#96 #117 #118）', () => {
  it('恢复成功后「备份」一行的份数重读（恢复前自动备份了一份）', async () => {
    let count = 2
    const bridge = mainBridge()
      .handle('data.info', () => ok(info(count)))
      .handle('data.restore', () => {
        count += 1
        return ok({ restored: true, backupPath: '/backups/b.db' })
      })
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('2 份恢复前的自动备份')).toBeTruthy()
    await runRestore()
    expect(bridge.callsTo('data.info').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('3 份恢复前的自动备份')).toBeTruthy()
    expect(screen.getByText('已恢复。原来的数据备份在 /backups/b.db')).toBeTruthy()
  })

  it('英文下 1 份用单数', async () => {
    const bridge = mainBridge()
      .handle('prefs.get', () => ok(prefs({ locale: 'en' })))
      .handle('app.status', () => ok(status({ appearance: { locale: 'en', theme: 'light' } })))
      .handle('data.info', () => ok(info(1)))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('1 automatic pre-restore backup')).toBeTruthy()
  })

  it('restore/failed 的文案已经说了数据没改，不再套一层', async () => {
    const bridge = mainBridge()
      .handle('data.info', () => ok(info(0)))
      .handle('data.restore', () => fail('daybook/restore/failed'))
    await mountMain(bridge, { name: 'settings' })
    await runRestore()
    expect(screen.getByRole('alert').textContent).toBe('恢复失败，当前数据没有改变')
  })

  it('别的恢复错误仍补一句「当前数据没有改变」', async () => {
    const bridge = mainBridge()
      .handle('data.info', () => ok(info(0)))
      .handle('data.restore', () => fail('daybook/restore/invalid-format'))
    await mountMain(bridge, { name: 'settings' })
    await runRestore()
    expect(screen.getByRole('alert').textContent).toContain('，当前数据没有改变')
  })

  it('原来没有数据文件（backupPath 为 null）：不写空路径', async () => {
    const bridge = mainBridge()
      .handle('data.info', () => ok(info(0)))
      .handle('data.restore', () => ok({ restored: true, backupPath: null }))
    await mountMain(bridge, { name: 'settings' })
    await runRestore()
    expect(screen.getByText('已恢复。原来没有数据文件，不需要备份')).toBeTruthy()
    expect(document.body.textContent).not.toContain('原来的数据备份在')
  })
})

describe('打开插件配置页（#97）', () => {
  it('dsh 没运行时点了的说明，在 dsh 上线后消失', async () => {
    const bridge = mainBridge().handle('app.openDsh', () => ok({ opened: false, navigated: false }))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '打开插件配置页' }))
    await settle()
    expect(screen.getByText('dsh 没有运行，启动 dsh 后再试')).toBeTruthy()
    act(() => {
      controller.setStatus(status({ connection: 'connected' }))
    })
    await settle()
    expect(screen.queryByText('dsh 没有运行，启动 dsh 后再试')).toBeNull()
  })
})

describe('外部 Agent 关闭时的说明（#98）', () => {
  function mcpBridge(enabled: boolean): FakeBridge {
    const current: Prefs = prefs({ mcp: { enabled, port: 39217, visibility: 'basic', writeMode: 'confirm' } })
    // 和主进程一致：开关关着时不给口令。
    return mainBridge()
      .handle('prefs.get', () => ok(current))
      .handle('mcp.info', () => ok<McpInfo>({ ...current.mcp, status: enabled ? 'listening' : 'off', token: enabled ? 'a'.repeat(64) : '' }))
  }

  it('关着：接入方式下面说明要先打开开关，没有片段', async () => {
    await mountMain(mcpBridge(false), { name: 'settings' })
    const group = document.querySelector<HTMLElement>('[data-group="mcp"]')!
    expect(within(group).getByText('打开上面的开关后生成口令，并显示接入片段。')).toBeTruthy()
    expect(group.querySelectorAll('.db-mcp-code')).toHaveLength(0)
  })

  it('打开后：显示片段，不再有这句说明', async () => {
    await mountMain(mcpBridge(true), { name: 'settings' })
    const group = document.querySelector<HTMLElement>('[data-group="mcp"]')!
    expect(within(group).queryByText('打开上面的开关后生成口令，并显示接入片段。')).toBeNull()
    expect(group.querySelectorAll('.db-mcp-code').length).toBeGreaterThan(0)
  })
})

describe('跟随 dsh 的说明（#109）', () => {
  it('从没同步过：写现在跟着系统，不写「沿用上次同步的」', async () => {
    const bridge = mainBridge().handle('prefs.get', () => ok(prefs({ locale: 'dsh', theme: 'dsh', lastDshAppearance: null })))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getAllByText('没连上过 dsh，现在跟着系统：浅色').length).toBe(1)
    expect(document.body.textContent).not.toContain('沿用上次同步的')
  })

  it('同步过：仍写沿用上次同步的', async () => {
    const bridge = mainBridge().handle('prefs.get', () => ok(prefs({ locale: 'dsh', theme: 'dsh', lastDshAppearance: { locale: 'zh', theme: 'light' } })))
    await mountMain(bridge, { name: 'settings' })
    expect(document.body.textContent).toContain('没连上 dsh，沿用上次同步的浅色')
  })
})

describe('全局快捷键录制（#107 #108）', () => {
  function bridge(): FakeBridge {
    return mainBridge().handle('prefs.update', () => ok({ prefs: prefs(), shortcuts: [], saved: true }))
  }

  it('⌘⇧S 这类窗口内快捷键、⌘C 这类通用组合：不保存，说明原因', async () => {
    const b = bridge()
    await mountMain(b, { name: 'settings' })
    fireEvent.click(recorder('打开主窗口'))
    fireEvent.keyDown(recorder('打开主窗口'), { key: 's', code: 'KeyS', metaKey: true, shiftKey: true })
    expect(alertText()).toContain('这个组合已被 daybook 窗口内的快捷键')
    expect(b.callsTo('prefs.update')).toHaveLength(0)
    fireEvent.click(recorder('打开主窗口'))
    fireEvent.keyDown(recorder('打开主窗口'), { key: 'c', code: 'KeyC', metaKey: true })
    expect(alertText()).toContain('这个组合已被')
    expect(b.callsTo('prefs.update')).toHaveLength(0)
  })

  it('普通组合照常生效', async () => {
    const b = bridge()
    await mountMain(b, { name: 'settings' })
    fireEvent.click(recorder('打开主窗口'))
    fireEvent.keyDown(recorder('打开主窗口'), { key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true })
    expect(b.callsTo('prefs.update')).toHaveLength(1)
  })

  it('物理按键相同、写法不同（⌘⌥K 与 CommandOrControl+Alt+K）：提示和别的全局快捷键相同', async () => {
    const b = mainBridge()
      .handle('prefs.get', () => ok(prefs({ shortcuts: { capture: 'CommandOrControl+Alt+K', main: 'Control+Alt+M', compose: 'Control+Alt+O' } })))
      .handle('prefs.update', () => ok({ prefs: prefs(), shortcuts: [], saved: true }))
    await mountMain(b, { name: 'settings' })
    fireEvent.click(recorder('打开主窗口'))
    fireEvent.keyDown(recorder('打开主窗口'), { key: 'k', code: 'KeyK', metaKey: true, altKey: true })
    expect(alertText()).toContain('和别的全局快捷键相同')
    expect(b.callsTo('prefs.update')).toHaveLength(0)
  })

  it('主进程兜底的 duplicate 状态也写「快捷键不能相同」', async () => {
    const b = mainBridge().handle('app.status', () => ok(status({
      shortcuts: [
        { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
        { command: 'main', accelerator: 'Control+Alt+M', registered: false, error: { code: 'daybook/shortcut/duplicate', detail: 'Command+Alt+K' } },
      ],
    })))
    await mountMain(b, { name: 'settings' })
    expect(document.body.textContent).toContain('快捷键不能相同')
    expect(document.body.textContent).not.toContain('已被系统或其他应用占用')
  })
})

describe('清除并恢复默认偏好后的提示语言（#143）', () => {
  it('界面换成英文后，成功提示也是英文', async () => {
    let current: Prefs = prefs({ locale: 'zh' })
    const b = mainBridge()
      .handle('prefs.get', () => ok(current))
      .handle('data.info', () => ok(info(0)))
      .handle('data.clear', () => {
        current = prefs({ locale: 'en' })
        return ok({})
      })
      .handle('app.status', () => ok(status({ appearance: { locale: 'zh', theme: 'light' } })))
    const { controller } = await mountMain(b, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时把小程序偏好恢复为默认值' }))
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    expect(controller.state.locale).toBe('en')
    expect(controller.state.toasts.map(toast => toast.text)).toContain('All data cleared')
  })
})

describe('数据文件打不开的提示条（#141）', () => {
  it('标题只写一遍原因', async () => {
    const b = mainBridge().handle('app.status', () => ok(status({ dataError: { code: 'daybook/db/unavailable', detail: 'database disk image is malformed' } })))
    await mountMain(b, { name: 'week' })
    const region = screen.getByRole('region', { name: '提示' })
    expect(region.textContent).toContain('数据文件无法打开（database disk image is malformed）')
    expect(region.textContent).not.toContain('数据文件无法打开：')
  })
})
