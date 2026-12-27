// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { validateShortcut } from '../../../src/app/renderer/main/pages/SettingsPage.tsx'
import type { RulesInfo } from '../../../src/shared/talk.ts'
import type { Prefs, ShortcutStatus } from '../../../src/shared/types.ts'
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

function settingsBridge(): FakeBridge {
  let current: Prefs = prefs()
  return mainBridge()
    .handle('prefs.get', () => ok(current))
    .handle('prefs.update', ({ patch }) => {
      current = { ...current, ...patch }
      const shortcuts: ShortcutStatus[] = [
        { command: 'capture', accelerator: current.shortcuts.capture, registered: true },
        { command: 'main', accelerator: current.shortcuts.main, registered: false, error: { code: 'daybook/shortcut/taken' } },
      ]
      return ok({ prefs: current, shortcuts, saved: true })
    })
    .handle('mcp.info', () => ok({ ...current.mcp, status: 'off' as const, token: 'a'.repeat(64) }))
    .handle('data.info', () => ok({
      dataDir: '/home/u/.dsh/daybook',
      dbPath: '/home/u/.dsh/daybook/daybook.db',
      launcherPath: null,
      backupsDir: '/home/u/.dsh/daybook/backups',
      backupCount: 2,
      logsDir: '/home/u/.dsh/daybook/logs',
    }))
}


/** 录制框：读屏名「{name}：{组合}，点按后录制新组合」，录制中「{name}：请按下组合键…」。 */
function recorder(name: string): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: new RegExp(`^${name}[：:]`) })
}

/** 「⋯」→「手动输入写法…」：输入框读屏名同行名，预填并全选。 */
function openManual(name: string): HTMLInputElement {
  fireEvent.click(screen.getByRole('button', { name: `「${name}」的更多操作` }))
  fireEvent.click(screen.getByRole('menuitem', { name: '手动输入写法…' }))
  return screen.getByRole<HTMLInputElement>('textbox', { name })
}

function typeManual(input: HTMLInputElement, value: string, key = 'Enter'): void {
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key })
}

const WEB = { id: 'h1', profile: 'web', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: 'DeepSeek-V4', agentAvailable: true, pagesOnline: 1 }

describe('设置页的全局快捷键（S-01、S-02）', () => {
  it('校验规则：空串表示不注册；没有修饰键、只有 Shift、不认识的键不能保存', () => {
    expect(validateShortcut('')).toEqual({ ok: true, canonical: '' })
    expect(validateShortcut('ctrl+alt+k')).toEqual({ ok: true, canonical: 'Control+Alt+K' })
    expect(validateShortcut('K')).toEqual({ ok: false, error: 'no-modifier' })
    expect(validateShortcut('Shift+K')).toEqual({ ok: false, error: 'shift-only' })
    expect(validateShortcut('Ctrl+Enter')).toEqual({ ok: false, error: 'bad-key' })
    expect(validateShortcut('Ctrl++K')).toEqual({ ok: false, error: 'syntax' })
  })

  it('手动输入：写错或重复时说明原因、不改；合法时立即生效并显示注册结果（没有「保存」）', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥N，点按后录制新组合')
    const input = openManual('呼出快速记录')
    expect(input.value).toBe('Control+Alt+N')
    // 预填的写法已经全选：直接打字就替换
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Control+Alt+N'.length])
    typeManual(input, 'K')
    expect(screen.getByRole('alert').textContent).toBe('至少需要一个修饰键，没有更改，仍在用 ⌃⌥N')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    typeManual(input, 'Shift+K')
    expect(screen.getByRole('alert').textContent).toBe('修饰键不能只有 Shift，没有更改，仍在用 ⌃⌥N')
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    typeManual(input, 'Control+Alt+M')
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('和别的全局快捷键相同，没有更改，仍在用 ⌃⌥N')
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    typeManual(openManual('呼出快速记录'), 'ctrl+alt+k')
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { shortcuts: { capture: 'Control+Alt+K', main: 'Control+Alt+M', compose: 'Control+Alt+O' } } }])
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥K，点按后录制新组合')
    expect(screen.getByText('已生效')).toBeTruthy()
    // 合法但注册失败可以保存，并写明原因（S-01 边界）。
    expect(screen.getByText('快捷键已被系统或其他应用占用')).toBeTruthy()
  })

  it('组合没登记上（被占用）时，再提交同一个组合也发给主进程重试；已登记的同一个组合不发', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    // main 的状态是没登记上（settingsBridge 的 prefs.update 才会带状态），先改一次拿到状态
    typeManual(openManual('打开主窗口'), 'ctrl+alt+j')
    await settle()
    expect(bridge.callsTo('prefs.update')).toHaveLength(1)
    typeManual(openManual('打开主窗口'), 'ctrl+alt+j')
    await settle()
    expect(bridge.callsTo('prefs.update')).toHaveLength(2)
    expect(bridge.callsTo('prefs.update')[1]).toEqual({ patch: { shortcuts: { capture: 'Control+Alt+N', main: 'Control+Alt+J', compose: 'Control+Alt+O' } } })
    // 已登记的组合：同一个组合不重发
    typeManual(openManual('呼出快速记录'), 'ctrl+alt+n')
    await settle()
    expect(bridge.callsTo('prefs.update')).toHaveLength(2)
  })

  it('手动输入失焦：改过当作回车，没改就放弃', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    let input = openManual('呼出快速记录')
    fireEvent.blur(input)
    await settle()
    expect(screen.queryByRole('textbox', { name: '呼出快速记录' })).toBeNull()
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    input = openManual('呼出快速记录')
    fireEvent.change(input, { target: { value: 'ctrl+alt+k' } })
    fireEvent.blur(input)
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { shortcuts: { capture: 'Control+Alt+K', main: 'Control+Alt+M', compose: 'Control+Alt+O' } } }])
  })

  it('快捷键生效但写盘失败：提示设置保存失败，仍显示正在使用的组合', async () => {
    const bridge = settingsBridge().handle('prefs.update', ({ patch }) => ok({
      prefs: prefs(patch),
      shortcuts: [{ command: 'capture', accelerator: 'Control+Alt+K', registered: true }],
      saved: false,
    }))
    await mountMain(bridge, { name: 'settings' })
    typeManual(openManual('呼出快速记录'), 'Control+Alt+K')
    await settle()

    expect(screen.getByRole('alert').textContent).toBe('设置保存失败')
    expect(screen.queryByText('快捷键已保存')).toBeNull()
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥K，点按后录制新组合')
    expect(screen.getByText('已生效')).toBeTruthy()
  })

  it('注册失败回退到旧快捷键：显示原因和生效项', async () => {
    const bridge = settingsBridge().handle('prefs.update', () => ok({
      prefs: prefs({ shortcuts: { capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+O' } }),
      shortcuts: [
        { command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+K' } },
        { command: 'main', accelerator: 'Control+Alt+M', registered: true },
      ],
      saved: true,
    }))
    await mountMain(bridge, { name: 'settings' })
    typeManual(openManual('呼出快速记录'), 'Control+Alt+K')
    await settle()
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥N，点按后录制新组合')
    expect(screen.getByText('⌃⌥K 已被系统或其他应用占用，仍在用 ⌃⌥N')).toBeTruthy()
    expect(screen.queryByText('快捷键已保存')).toBeNull()
  })

  it('录制：按下组合键直接生效；只按一个键、按了不支持的键写明原因；Esc 取消；录制时不触发主窗口的快捷键', async () => {
    const bridge = settingsBridge()
    const { controller } = await mountMain(bridge, { name: 'settings' })
    const record = recorder('打开主窗口')
    expect(record.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(record)
    expect(record.getAttribute('aria-pressed')).toBe('true')
    expect(record.getAttribute('aria-label')).toBe('打开主窗口：请按下组合键…')
    // 只按修饰键时继续等待。
    fireEvent.keyDown(record, { key: 'Meta', code: 'MetaLeft', metaKey: true })
    expect(record.getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(record, { key: 'k', code: 'KeyK' })
    expect(screen.getByText('至少要有一个修饰键（⌃ ⌥ ⌘），不能只有 ⇧')).toBeTruthy()
    fireEvent.keyDown(record, { key: 'Enter', code: 'Enter' })
    expect(screen.getByText('这个键不能用作快捷键，试试字母、数字、标点或 F1–F24')).toBeTruthy()
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    fireEvent.keyDown(record, { key: 'n', code: 'KeyN', metaKey: true, altKey: true })
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { shortcuts: { capture: 'Control+Alt+N', main: 'Command+Alt+N', compose: 'Control+Alt+O' } } }])
    expect(recorder('打开主窗口').getAttribute('aria-label')).toBe('打开主窗口：⌥⌘N，点按后录制新组合')
    expect(recorder('打开主窗口').getAttribute('aria-pressed')).toBe('false')
    expect(controller.state.taskForm).toBeNull()
    fireEvent.click(recorder('打开主窗口'))
    fireEvent.keyDown(recorder('打开主窗口'), { key: 'Escape', code: 'Escape' })
    expect(recorder('打开主窗口').getAttribute('aria-pressed')).toBe('false')
    expect(recorder('打开主窗口').getAttribute('aria-label')).toBe('打开主窗口：⌥⌘N，点按后录制新组合')
  })

  it('录成和另一个相同的组合：不改，说明里写明仍在用的组合，Esc 收起', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(recorder('呼出快速记录'))
    fireEvent.keyDown(recorder('呼出快速记录'), { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true })
    expect(screen.getByRole('alert').textContent).toBe('和别的全局快捷键相同，没有更改，仍在用 ⌃⌥N')
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    fireEvent.keyDown(recorder('呼出快速记录'), { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('第三个「到今天输入」默认 ⌃⌥O，录成另外两个里的任何一个都不改（V0.1.9）', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    expect(recorder('到今天输入').getAttribute('aria-label')).toBe('到今天输入：⌃⌥O，点按后录制新组合')
    for (const taken of ['Control+Alt+N', 'Control+Alt+M']) {
      typeManual(openManual('到今天输入'), taken)
      expect(screen.getByRole('alert').textContent).toBe('和别的全局快捷键相同，没有更改，仍在用 ⌃⌥O')
    }
    expect(bridge.callsTo('prefs.update')).toHaveLength(0)
    typeManual(openManual('到今天输入'), 'Control+Alt+I')
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { shortcuts: { capture: 'Control+Alt+N', main: 'Control+Alt+M', compose: 'Control+Alt+I' } } }])
  })

  it('清空表示不注册：「⋯」→「清除，不注册」，说明写只能从菜单栏打开', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '「打开主窗口」的更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /清除，不注册/ }))
    await settle()
    expect(bridge.callsTo('prefs.update')[0]).toEqual({ patch: { shortcuts: { capture: 'Control+Alt+N', main: '', compose: 'Control+Alt+O' } } })
    expect(screen.getByText('未设置，只能从菜单栏打开')).toBeTruthy()
    expect(recorder('打开主窗口').getAttribute('aria-label')).toBe('打开主窗口：未设置，点按后录制新组合')
  })
})

describe('设置页的其他项（S-01、S-03、S-04、S-05）', () => {
  it('开关和选项即时保存；写明材料预算等在 dsh 的插件配置页', async () => {
    const bridge = settingsBridge()
    const { controller } = await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('材料预算、运行时、工具与技能的说明在 dsh 的插件配置页里')).toBeTruthy()
    fireEvent.click(screen.getByRole('switch', { name: '登录时自动启动' }))
    await settle()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { autostart: true, autostartAsked: true } })
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '周起始' })).getByRole('radio', { name: '周日' }))
    await settle()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { weekStart: 0 } })
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '语言' })).getByRole('radio', { name: 'English' }))
    await settle()
    expect(controller.state.locale).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy()
  })

  it('单选分段：只有选中的一项在 Tab 顺序里，方向键换一项并立即生效', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    const group = screen.getByRole('radiogroup', { name: '周起始' })
    const monday = within(group).getByRole('radio', { name: '周一' })
    const sunday = within(group).getByRole('radio', { name: '周日' })
    expect([monday.tabIndex, sunday.tabIndex]).toEqual([0, -1])
    monday.focus()
    fireEvent.keyDown(monday, { key: 'ArrowRight' })
    await settle()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { weekStart: 0 } })
    expect(document.activeElement).toBe(sunday)
    expect(sunday.getAttribute('aria-checked')).toBe('true')
  })

  it('明暗固定为深色时立即写到 html[data-theme]', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '明暗' })).getByRole('radio', { name: '深色' }))
    await settle()
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(true)
  })

  it('写入失败时说明原因，界面不改', async () => {
    const bridge = settingsBridge().handle('prefs.update', () => fail('daybook/autostart/failed'))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('switch', { name: '登录时自动启动' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('登录时自动启动设置失败')
    expect(screen.getByRole<HTMLInputElement>('switch', { name: '登录时自动启动' }).checked).toBe(false)
  })

  it('发送目标列出在线的 dsh profile，选定的不在线时提示', async () => {
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({ connection: 'connected', hosts: [WEB], activeHostId: 'h1', preferredProfile: 'work' })))
      .handle('app.selectHost', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    const select = screen.getByRole('button', { name: /^发送目标/ })
    expect(select.textContent).toBe('web（DeepSeek-V4）')
    expect(select.getAttribute('aria-haspopup')).toBe('menu')
    fireEvent.click(select)
    expect(screen.getAllByRole('menuitemradio').map(item => item.getAttribute('aria-label'))).toEqual(['web（DeepSeek-V4）'])
    expect(screen.getByText('选定的 work 不在线，不会自动换用别的 profile')).toBeTruthy()
  })

  it('没有在线的 dsh 时，选定的 profile 照样提示不在线', async () => {
    const bridge = settingsBridge().handle('app.status', () => ok(status({ connection: 'offline', hosts: [], activeHostId: null, preferredProfile: 'work' })))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('没有在线的 dsh')).toBeTruthy()
    expect(screen.getByText('选定的 work 不在线，不会自动换用别的 profile')).toBeTruthy()
    // 打不开插件配置页：提前写明，按钮 aria-disabled 但仍可聚焦；点了照样走打不开的分支
    expect(screen.getByText('dsh 没有运行时打不开')).toBeTruthy()
    const open = screen.getByRole('button', { name: '打开插件配置页' })
    expect(open.getAttribute('aria-disabled')).toBe('true')
  })

  it('选定的 profile 不在线、也没有选定的 Host 时，按钮停在它上面；改选调用 app.selectHost 并按新状态显示', async () => {
    const desk = { ...WEB, id: 'h2', profile: 'desktop', outdated: 'host-newer' as const, modelAvailable: false, modelName: null }
    let selected: string | null = null
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({
        connection: 'connected',
        hosts: [WEB, desk],
        activeHostId: selected,
        preferredProfile: selected === null ? 'work' : null,
      })))
      .handle('app.selectHost', ({ hostId }) => {
        selected = hostId
        return ok({})
      })
    await mountMain(bridge, { name: 'settings' })
    const select = screen.getByRole('button', { name: /^发送目标/ })
    expect(select.textContent).toBe('work（不在线）')
    fireEvent.click(select)
    const options = screen.getAllByRole('menuitemradio')
    expect(options.map(option => option.getAttribute('aria-label') ?? option.textContent)).toEqual([
      expect.stringContaining('work（不在线）'),
      'web（DeepSeek-V4）',
      'desktop（没有可用的模型） · 插件版本与小程序不一致',
    ])
    expect(options[0]?.getAttribute('aria-checked')).toBe('true')
    expect(options[0]?.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText('选定的 work 不在线，不会自动换用别的 profile')).toBeTruthy()
    fireEvent.click(options[1]!)
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'h1' }])
    expect(screen.getByRole('button', { name: /^发送目标/ }).textContent).toBe('web（DeepSeek-V4）')
    expect(screen.queryByText(/不会自动换用别的 profile/)).toBeNull()
  })

  it('有在线的 dsh、还没选发送目标：按钮写「请选择」', async () => {
    const bridge = settingsBridge().handle('app.status', () => ok(status({ connection: 'connected', hosts: [WEB], activeHostId: null, preferredProfile: null })))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByRole('button', { name: /^发送目标/ }).textContent).toBe('请选择')
  })

  it('选了版本不一致的 profile：说明行提示更新', async () => {
    const desk = { ...WEB, id: 'h2', profile: 'desktop', outdated: 'host-newer' as const }
    const bridge = settingsBridge().handle('app.status', () => ok(status({ connection: 'connected', hosts: [desk], activeHostId: 'h2', preferredProfile: null })))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('插件版本与小程序不一致，更新后再用')).toBeTruthy()
  })

  it('数据：位置只读显示并可打开；导出前提示敏感内容；恢复失败时原因留在页面上', async () => {
    const bridge = settingsBridge()
      .handle('data.openFolder', () => ok({}))
      .handle('data.export', () => ok({ path: '/tmp/daybook-export.json' }))
      .handle('data.restore', () => fail('daybook/restore/invalid-format'))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('/home/u/.dsh/daybook')).toBeTruthy()
    expect(screen.getByText('还没有生成')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '打开' })[0]!)
    await settle()
    expect(bridge.callsTo('data.openFolder')).toEqual([{ which: 'data' }])
    fireEvent.click(screen.getByRole('button', { name: '导出全部' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '导出全部' })
    expect(dialog.textContent).toContain('可能有敏感内容')
    fireEvent.click(within(dialog).getByRole('button', { name: '导出全部' }))
    await settle()
    expect(screen.getByText('已导出到 /tmp/daybook-export.json')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '恢复…' }))
    await settle()
    const restore = screen.getByRole('alertdialog')
    expect(restore.textContent).toContain('先备份')
    fireEvent.click(within(restore).getByRole('button', { name: '选择文件…' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('不是 daybook 的导出文件，当前数据没有改变')
  })

  it('打开文件夹失败：原因留在那一行', async () => {
    const bridge = settingsBridge().handle('data.openFolder', () => fail('daybook/not-found', 'folder'))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getAllByRole('button', { name: '打开' })[0]!)
    await settle()
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('恢复后打开清除确认框：等最新备份数量，读取期间不让确认', async () => {
    let backupCount = 0
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const bridge = settingsBridge()
      .handle('data.info', async () => {
        if (backupCount > 0) await pending
        return ok({ dataDir: '/data', dbPath: '/data/daybook.db', launcherPath: null, backupsDir: '/backups', backupCount, logsDir: '/logs' })
      })
      .handle('data.restore', () => {
        backupCount += 1
        return ok({ restored: true, backupPath: '/backups/backup.db' })
      })
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '恢复…' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '选择文件…' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    expect(dialog.textContent).not.toContain('备份目录里的 0 份')
    const clear = within(dialog).getByRole<HTMLButtonElement>('button', { name: '清除全部数据' })
    expect(clear.disabled).toBe(true)
    release()
    await settle()
    expect(dialog.textContent).toContain('备份目录里的 1 份恢复前的自动备份')
    expect(dialog.textContent).toContain('/backups')
    expect(clear.disabled).toBe(false)
  })

  it('清除全部数据：列出备份目录，输入确认词才能执行，偏好与运行时分别勾选', async () => {
    const bridge = settingsBridge().handle('data.clear', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    // 列出备份目录和其中恢复前的自动备份份数（design-spec 11.3）。
    expect(dialog.textContent).toContain('备份目录里的 2 份恢复前的自动备份')
    expect(dialog.textContent).toContain('/home/u/.dsh/daybook/backups')
    // 教练工作目录里 Agent 写下的文件也会清掉（审查 S3-data-4）
    expect(dialog.textContent).toContain('教练工作目录（coach/）里的文件')
    expect(dialog.textContent).toContain('不受影响')
    expect(dialog.textContent).toContain('应用外的导出文件')
    // 说过的话和每次带过去的日程在 dsh 的会话里还有一份，这里删不到，要说
    expect(dialog.textContent).toContain('dsh 里的会话：')
    expect(dialog.textContent).toContain('删除后不能撤销')
    const confirm = within(dialog).getByRole('button', { name: '清除全部数据' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清' } })
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除运行时' }))
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await settle()
    expect(bridge.callsTo('data.clear')).toEqual([{ confirmWord: '清除', resetPrefs: false, deleteRuntime: true }])
    // 勾了运行时：清除完 daybook 直接退出，不换页
    expect(controller.state.page).toEqual({ name: 'settings' })
  })

  it('没勾运行时：清除后回到首页「今天」并提示', async () => {
    const bridge = settingsBridge().handle('data.clear', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'home' })
    expect(controller.state.toasts.map(toast => toast.text)).toContain('已清除全部数据')
  })

  it('清除时恢复偏好为默认值：立即重读偏好和状态，界面按默认值显示，不用等重启', async () => {
    let current: Prefs = prefs({ theme: 'dark', autostart: true, weekStart: 0, shortcuts: { capture: 'Control+Alt+J', main: 'Control+Alt+M', compose: 'Control+Alt+O' } })
    let cleared = false
    const bridge = settingsBridge()
      .handle('prefs.get', () => ok(current))
      .handle('app.status', () => ok(status({ pendingProposals: cleared ? 0 : 3 })))
      .handle('data.clear', ({ resetPrefs }) => {
        cleared = true
        if (resetPrefs) current = prefs()
        return ok({})
      })
    const { controller } = await mountMain(bridge, { name: 'settings' })
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时把小程序偏好恢复为默认值' }))
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    expect(bridge.callsTo('prefs.get')).toHaveLength(2)
    expect(controller.state.prefs).toEqual(prefs())
    expect(controller.state.status?.pendingProposals).toBe(0)
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    act(() => {
      controller.navigate({ name: 'settings' })
    })
    expect(screen.getByRole<HTMLInputElement>('switch', { name: '登录时自动启动' }).checked).toBe(false)
    expect(within(screen.getByRole('radiogroup', { name: '周起始' })).getByRole('radio', { name: '周一' }).getAttribute('aria-checked')).toBe('true')
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥N，点按后录制新组合')
  })

  it('教练工作目录里有删不掉的文件：对话框留着说明，重读偏好和状态，不跳走；勾了运行时写明这次没删，再清除时沿用勾选', async () => {
    let current: Prefs = prefs({ theme: 'dark' })
    const bridge = settingsBridge()
      .handle('prefs.get', () => ok(current))
      .handle('data.clear', ({ resetPrefs }) => {
        if (resetPrefs) current = prefs()
        return fail('daybook/clear/incomplete', 'EPERM')
      })
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时把小程序偏好恢复为默认值' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除运行时' }))
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()

    expect(within(dialog).getByRole('alert').textContent).toBe(
      '其余数据已清除，但教练工作目录里有文件删不掉（在数据目录的 coach/ 或 coach.clearing-… 文件夹里）。请手动删除后再清除一次（EPERM）。运行时这次没有删除：处理完这些文件后，再清除一次并勾选「同时删除运行时」。',
    )
    expect(controller.state.page).toEqual({ name: 'settings' })
    // 其余步骤都做了：偏好已经是默认值，界面不留旧的
    expect(controller.state.prefs).toEqual(prefs())
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    // 可以处理好之后再试：勾选沿用，这次会一起删除运行时
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '清除全部数据' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    expect(bridge.callsTo('data.clear').at(-1)).toMatchObject({ deleteRuntime: true, resetPrefs: true })
  })

  it('清除进行中不能关对话框：没清干净的说明留在对话框里，备份份数跟着重读', async () => {
    let finish: () => void = () => {}
    let backups = 2
    const bridge = settingsBridge()
      .handle('data.info', () => ok({
        dataDir: '/home/u/.dsh/daybook',
        dbPath: '/home/u/.dsh/daybook/daybook.db',
        launcherPath: null,
        backupsDir: '/home/u/.dsh/daybook/backups',
        backupCount: backups,
        logsDir: '/home/u/.dsh/daybook/logs',
      }))
      .handle('data.clear', () => new Promise((resolve) => {
        finish = () => {
          backups = 0
          resolve(fail('daybook/clear/incomplete', 'EPERM'))
        }
      }))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    expect(dialog.textContent).toContain('2 份恢复前的自动备份')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    const cancel = within(dialog).getByRole<HTMLButtonElement>('button', { name: '取消' })
    expect(cancel.disabled).toBe(true)
    expect(within(dialog).getByRole<HTMLInputElement>('textbox').readOnly).toBe(true)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await settle()
    expect(screen.getByRole('dialog', { name: '清除全部数据？' })).toBe(dialog)
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('教练工作目录里有文件删不掉')
    expect(dialog.textContent).toContain('（现在没有）')
    expect(cancel.disabled).toBe(false)
    fireEvent.click(cancel)
    await settle()
    expect(screen.queryByRole('dialog', { name: '清除全部数据？' })).toBeNull()
  })

  it('清除进行中被菜单栏跳到别的页面：没清干净的说明改用提示气泡显示', async () => {
    let finish: () => void = () => {}
    const bridge = settingsBridge().handle('data.clear', () => new Promise((resolve) => {
      finish = () => {
        resolve(fail('daybook/clear/incomplete', 'EPERM'))
      }
    }))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    act(() => {
      controller.navigate({ name: 'proposals' })
    })
    await settle()
    expect(screen.queryByRole('dialog', { name: '清除全部数据？' })).toBeNull()
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await settle()
    expect(controller.state.toasts.map(toast => toast.text).join('\n')).toContain('教练工作目录里有文件删不掉')
    expect(controller.state.toasts.at(-1)?.tone).toBe('error')
  })

  it('数据位置读不到时设置页写加载失败并能重试，清除照样能做，说明里不写目录和份数', async () => {
    const bridge = settingsBridge().handle('data.info', () => fail('daybook/internal')).handle('data.clear', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByRole('alert').textContent).toContain('加载失败')
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    expect(dialog.textContent).toContain('备份目录里全部恢复前的自动备份')
    expect(dialog.textContent).toContain('教练工作目录（coach/）里的文件')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除全部数据' }))
    await settle()
    expect(bridge.callsTo('data.clear')).toHaveLength(1)
  })

  it('存着的快捷键变了时，设置页的录制框跟着换成新值', async () => {
    const { controller } = await mountMain(settingsBridge(), { name: 'settings' })
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥N，点按后录制新组合')
    act(() => {
      controller.setPrefs(prefs({ shortcuts: { capture: 'Control+Alt+J', main: 'Control+Alt+M', compose: 'Control+Alt+O' } }))
    })
    expect(recorder('呼出快速记录').getAttribute('aria-label')).toBe('呼出快速记录：⌃⌥J，点按后录制新组合')
  })

  it('关于：版本号；有新版本时版本行有「重启小窗」，没有顶部提示条', async () => {
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({ appVersion: '0.1.2', updateAvailable: true })))
      .handle('app.restart', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('daybook 0.1.2')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '重启小窗' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '重启小窗' }))
    await settle()
    expect(bridge.callsTo('app.restart')).toHaveLength(1)
  })
})

describe('全局状态：提示条、连接浮层', () => {
  it('数据文件打不开：提示条写原因和下一步，设置页上按钮是「去恢复」，焦点交给「恢复…」', async () => {
    const bridge = settingsBridge().handle('app.status', () => ok(status({ dataError: { code: 'daybook/db/unavailable' } })))
    const { controller } = await mountMain(bridge, { name: 'week' })
    const region = screen.getByRole('region', { name: '提示' })
    expect(within(region).getByRole('alert').textContent).toContain('数据文件无法打开')
    fireEvent.click(within(region).getByRole('button', { name: '去设置' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'settings' })
    expect(within(screen.getByRole('region', { name: '提示' })).getByRole('button', { name: '去恢复' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '恢复…' }))
  })

  it('连接浮层：profile 不在线时能改用在线的 profile', async () => {
    const desk = { ...WEB, id: 'h2', profile: 'desktop' }
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({ connection: 'connected', hosts: [desk], activeHostId: null, preferredProfile: 'web' })))
      .handle('app.selectHost', () => ok({}))
    await mountMain(bridge, { name: 'week' })
    fireEvent.click(screen.getByRole('button', { name: /^web 不在线：/ }))
    const dialog = screen.getByRole('dialog', { name: 'dsh 连接' })
    expect(dialog.textContent).toContain('选定的 web 不在线')
    fireEvent.click(within(dialog).getByRole('button', { name: '改用 desktop' }))
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'h2' }])
    expect(screen.queryByRole('dialog', { name: 'dsh 连接' })).toBeNull()
  })
})

describe('设置页的协作规则（V0.1.9）', () => {
  const FILES = [
    { file: 'AGENTS.md', initial: true, changed: false, bytes: 100, skipped: false },
    { file: 'workflows/schedule.md', initial: true, changed: true, bytes: 100, skipped: false },
    { file: 'mine.md', initial: false, changed: false, bytes: 90000, skipped: true },
  ]
  const info = (overrides: Partial<RulesInfo> = {}): RulesInfo => ({ dir: '/home/u/.dsh/daybook/rules', isDefault: true, problem: null, files: FILES, ...overrides })

  function group(): HTMLElement {
    const element = document.querySelector<HTMLElement>('[data-group="rules"]')
    if (element === null) throw new Error('no rules group')
    return element
  }

  it('列出文件和状态；换文件夹走系统的选文件夹窗口；带不进去的写明怎么办', async () => {
    const bridge = settingsBridge()
      .handle('rules.info', () => ok(info()))
      .handle('rules.pick', () => ok(info({ dir: '/home/u/notes', isDefault: false })))
      .handle('rules.open', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    const rules = group()
    expect(within(rules).getByText('/home/u/.dsh/daybook/rules')).toBeTruthy()
    const rows = within(within(rules).getByRole('list', { name: '规则文件' })).getAllByRole('button').map(button => button.textContent)
    expect(rows).toEqual(['AGENTS.md总则：什么话按哪个文件办、先确认再写入', 'workflows/schedule.md怎么记录、安排和调整任务与日程改过', 'mine.md你加的没带上'])
    expect(rules.textContent).toContain('规则合起来超过 64 KB')
    expect(within(rules).queryByRole('button', { name: '换回默认的' })).toBeNull()
    fireEvent.click(within(rules).getByRole('button', { name: '换一个…' }))
    await settle()
    expect(bridge.callsTo('rules.pick')).toHaveLength(1)
    fireEvent.click(within(rules).getByRole('button', { name: '在访达中打开' }))
    await settle()
    expect(bridge.callsTo('rules.open')).toHaveLength(1)
  })

  it('只是 AGENTS.md 读不了（不是 UTF-8）：文件夹照样能打开、能恢复；文件夹本身读不了才不能', async () => {
    const files = [{ file: 'AGENTS.md', initial: true, changed: true, bytes: 100, skipped: true }, ...FILES.slice(1, 2)]
    let now = info({ problem: 'unreadable', files })
    await mountMain(settingsBridge().handle('rules.info', () => ok(now)), { name: 'settings' })
    const usable = (): boolean[] => ['在访达中打开', '恢复规则…'].map(name => !within(group()).getByRole<HTMLButtonElement>('button', { name }).disabled)
    expect(within(group()).getByRole('alert').textContent).toContain('UTF-8')
    expect(usable()).toEqual([true, true])
    now = info({ problem: 'unreadable', files: [] })
    fireEvent.focus(window)
    await settle()
    expect(usable()).toEqual([false, false])
  })

  it('文件夹里没有 AGENTS.md：说明怎么办，「补上缺的文件」不覆盖任何文件', async () => {
    const bridge = settingsBridge()
      .handle('rules.info', () => ok(info({ isDefault: false, problem: 'no-agents-md', files: [] })))
      .handle('rules.reset', () => ok(info()))
    await mountMain(bridge, { name: 'settings' })
    expect(within(group()).getByRole('alert').textContent).toContain('没有 AGENTS.md')
    expect(within(group()).getByRole('button', { name: '换回默认的' })).toBeTruthy()
    fireEvent.click(within(group()).getByRole('button', { name: '补上缺的文件' }))
    await settle()
    expect(bridge.callsTo('rules.reset')).toEqual([{ files: [] }])
  })

  it('看改过哪些；恢复时默认不勾，勾上的才覆盖', async () => {
    const bridge = settingsBridge()
      .handle('rules.info', () => ok(info()))
      .handle('rules.read', ({ file }) => ok({ file, text: '甲\n我加的\n', initial: '甲\n原来的\n' }))
      .handle('rules.reset', () => ok(info()))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('button', { name: /workflows\/schedule\.md/ }))
    await settle()
    const file = screen.getByRole('dialog', { name: 'workflows/schedule.md' })
    fireEvent.click(within(file).getByRole('radio', { name: '改了哪些' }))
    expect([...file.querySelectorAll('[data-type]')].map(line => [line.getAttribute('data-type'), line.textContent])).toEqual(
      [['same', '甲'], ['del', '−原来的'], ['add', '+我加的']])
    fireEvent.keyDown(file, { key: 'Escape' })
    fireEvent.click(within(group()).getByRole('button', { name: '恢复规则…' }))
    await settle()
    const reset = screen.getByRole('dialog', { name: '恢复初始版本' })
    expect(within(reset).getByRole('button', { name: '补上缺的文件' })).toBeTruthy()
    fireEvent.click(within(reset).getByRole('checkbox'))
    fireEvent.click(within(reset).getByRole('button', { name: '换回 1 个文件' }))
    await settle()
    expect(bridge.callsTo('rules.reset')).toEqual([{ files: ['workflows/schedule.md'] }])
  })

  it.each([
    [true, '默认的协作规则文件夹（rules/），改过的内容一起删', '应用外的导出文件'],
    [false, '应用外的导出文件，你指定的协作规则文件夹', '应用外的导出文件，你指定的协作规则文件夹'],
  ])('全量清除的说明写清规则文件夹清不清（默认的：%s）', async (isDefault, listed, kept) => {
    const bridge = settingsBridge().handle('rules.info', () => ok(info({ isDefault })))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据？' })
    expect(dialog.textContent).toContain('和 Agent 商量的对话')
    expect(dialog.textContent).toContain(listed)
    expect(dialog.textContent).toContain(kept)
    expect(dialog.textContent?.includes('默认的协作规则文件夹')).toBe(isDefault)
  })

  it('内置 Agent 能看到的范围记进偏好', async () => {
    const bridge = settingsBridge().handle('rules.info', () => ok(info()))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(within(group()).getByRole('radiogroup', { name: '内置 Agent 能看到的内容' })).getByRole('radio', { name: '标题与日程' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { agent: { rulesDir: null, visibility: 'basic' } } }])
  })
})
