// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { validateShortcut } from '../../../src/app/renderer/main/pages/SettingsPage.tsx'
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
    .handle('data.info', () => ok({
      dataDir: '/home/u/.dsh/daybook',
      dbPath: '/home/u/.dsh/daybook/daybook.db',
      launcherPath: null,
      backupsDir: '/home/u/.dsh/daybook/backups',
      backupCount: 2,
      logsDir: '/home/u/.dsh/daybook/logs',
    }))
}

function field(name: string): HTMLInputElement {
  return screen.getByRole('textbox', { name }) as HTMLInputElement
}

describe('设置页的全局快捷键（S-01、S-02）', () => {
  it('校验规则：空串表示不注册；没有修饰键、只有 Shift、不认识的键不能保存', () => {
    expect(validateShortcut('')).toEqual({ ok: true, canonical: '' })
    expect(validateShortcut('ctrl+alt+k')).toEqual({ ok: true, canonical: 'Control+Alt+K' })
    expect(validateShortcut('K')).toEqual({ ok: false, error: 'no-modifier' })
    expect(validateShortcut('Shift+K')).toEqual({ ok: false, error: 'shift-only' })
    expect(validateShortcut('Ctrl+Enter')).toEqual({ ok: false, error: 'bad-key' })
    expect(validateShortcut('Ctrl++K')).toEqual({ ok: false, error: 'syntax' })
  })

  it('不合法时显示原因、不能保存；合法时保存并显示注册结果', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    const capture = field('呼出快速记录')
    expect(capture.value).toBe('Control+Alt+N')
    const save = screen.getAllByRole('button', { name: '保存' })[0] as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(capture, { target: { value: 'K' } })
    expect(screen.getByText('至少需要一个修饰键')).toBeTruthy()
    expect(capture.getAttribute('aria-invalid')).toBe('true')
    expect(save.disabled).toBe(true)
    fireEvent.change(capture, { target: { value: 'Shift+K' } })
    expect(screen.getByText('修饰键不能只有 Shift')).toBeTruthy()
    fireEvent.change(capture, { target: { value: 'Control+Alt+M' } })
    expect(screen.getByText('两个快捷键不能相同')).toBeTruthy()
    expect(save.disabled).toBe(true)
    fireEvent.change(capture, { target: { value: 'ctrl+alt+k' } })
    expect(screen.getByText('⌃⌥K')).toBeTruthy()
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { shortcuts: { capture: 'Control+Alt+K', main: 'Control+Alt+M' } } }])
    expect(field('呼出快速记录').value).toBe('Control+Alt+K')
    expect(screen.getByText('已生效')).toBeTruthy()
    // 合法但注册失败可以保存，并写明原因（S-01 边界）。
    expect(screen.getByText('快捷键已被系统或其他应用占用')).toBeTruthy()
  })

  it('快捷键生效但写盘失败：提示设置保存失败，仍显示正在使用的组合', async () => {
    const bridge = settingsBridge().handle('prefs.update', ({ patch }) => ok({
      prefs: prefs(patch),
      shortcuts: [{ command: 'capture', accelerator: 'Control+Alt+K', registered: true }],
      saved: false,
    }))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.change(field('呼出快速记录'), { target: { value: 'Control+Alt+K' } })
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0]!)
    await settle()

    expect(screen.getByRole('alert').textContent).toBe('设置保存失败')
    expect(screen.queryByText('快捷键已保存')).toBeNull()
    expect(field('呼出快速记录').value).toBe('Control+Alt+K')
    expect(screen.getByText('已生效')).toBeTruthy()
  })

  it.each(['Control+Alt+M', 'Control+Alt+P'])('注册失败回退到旧快捷键：显示原因和生效项（主窗口 %s）', async (main) => {
    const bridge = settingsBridge().handle('prefs.update', () => ok({
      prefs: prefs({ shortcuts: { capture: 'Control+Alt+N', main } }),
      shortcuts: [
        { command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+K' } },
        { command: 'main', accelerator: main, registered: true },
      ],
      saved: true,
    }))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.change(field('呼出快速记录'), { target: { value: 'Control+Alt+K' } })
    fireEvent.change(field('打开主窗口'), { target: { value: main } })
    fireEvent.click(screen.getAllByRole('button', { name: '保存' })[0]!)
    await settle()
    expect(field('呼出快速记录').value).toBe('Control+Alt+N')
    expect(field('打开主窗口').value).toBe(main)
    expect(screen.getByText('快捷键已被系统或其他应用占用（Control+Alt+K）')).toBeTruthy()
    expect(screen.queryByText('快捷键已保存')).toBeNull()
  })

  it('录制：按下组合键填进文本框；Esc 取消录制；录制时不触发主窗口的快捷键', async () => {
    const bridge = settingsBridge()
    const { controller } = await mountMain(bridge, { name: 'settings' })
    const record = screen.getAllByRole('button', { name: '录制' })[1] as HTMLButtonElement
    fireEvent.click(record)
    expect(record.textContent).toBe('请按下组合键…')
    // 只按修饰键时继续等待。
    fireEvent.keyDown(record, { key: 'Meta', code: 'MetaLeft', metaKey: true })
    expect(field('打开主窗口').value).toBe('Control+Alt+M')
    fireEvent.keyDown(record, { key: 'n', code: 'KeyN', metaKey: true, altKey: true })
    expect(field('打开主窗口').value).toBe('Command+Alt+N')
    expect(record.textContent).toBe('录制')
    expect(controller.state.taskForm).toBeNull()
    fireEvent.click(record)
    fireEvent.keyDown(record, { key: 'Escape', code: 'Escape' })
    expect(record.textContent).toBe('录制')
    expect(field('打开主窗口').value).toBe('Command+Alt+N')
  })

  it('清空表示不注册，可以保存', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    fireEvent.change(field('打开主窗口'), { target: { value: '' } })
    const save = screen.getAllByRole('button', { name: '保存' })[0] as HTMLButtonElement
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await settle()
    expect(bridge.callsTo('prefs.update')[0]).toEqual({ patch: { shortcuts: { capture: 'Control+Alt+N', main: '' } } })
  })
})

describe('设置页的其他项（S-01、S-03、S-04、S-05）', () => {
  it('开关和选项即时保存；写明材料预算等在 dsh 的插件配置页', async () => {
    const bridge = settingsBridge()
    const { controller } = await mountMain(bridge, { name: 'settings' })
    expect(screen.getByText('材料预算、运行时、工具与技能的说明在 dsh 的插件配置页里。')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: '登录时自动启动' }))
    await settle()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { autostart: true, autostartAsked: true } })
    fireEvent.change(screen.getByRole('combobox', { name: '周起始' }), { target: { value: '0' } })
    await settle()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { weekStart: 0 } })
    fireEvent.change(screen.getByRole('combobox', { name: '语言' }), { target: { value: 'en' } })
    await settle()
    expect(controller.state.locale).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy()
  })

  it('明暗固定为深色时立即写到 html[data-theme]', async () => {
    const bridge = settingsBridge()
    await mountMain(bridge, { name: 'settings' })
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    fireEvent.change(screen.getByRole('combobox', { name: '明暗' }), { target: { value: 'dark' } })
    await settle()
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(true)
  })

  it('写入失败时说明原因，界面不改', async () => {
    const bridge = settingsBridge().handle('prefs.update', () => fail('daybook/autostart/failed'))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('checkbox', { name: '登录时自动启动' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('登录时自动启动设置失败')
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '登录时自动启动' }).checked).toBe(false)
  })

  it('发送目标列出在线的 dsh profile，选定的不在线时提示', async () => {
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({
        connection: 'connected',
        hosts: [{ id: 'h1', profile: 'web', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: 'DeepSeek-V4', pagesOnline: 1 }],
        activeHostId: 'h1',
        preferredProfile: 'work',
      })))
      .handle('app.selectHost', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    const select = screen.getByRole('combobox', { name: '发送目标' }) as HTMLSelectElement
    expect(select.value).toBe('h1')
    expect(within(select).getByRole('option').textContent).toBe('web（DeepSeek-V4）')
    expect(screen.getByText('选定的 work 不在线，不会自动换用别的 profile。')).toBeTruthy()
  })

  it('选定的 profile 不在线、也没有选定的 Host 时，选择框停在它上面；改选调用 app.selectHost 并按新状态显示', async () => {
    const web = { id: 'h1', profile: 'web', hostVersion: '0.1.0', connectedAt: 0, outdated: null, modelAvailable: true, modelName: 'DeepSeek-V4', pagesOnline: 1 }
    const desk = { ...web, id: 'h2', profile: 'desktop', outdated: 'host-newer' as const, modelAvailable: false, modelName: null }
    let selected: string | null = null
    const bridge = settingsBridge()
      .handle('app.status', () => ok(status({
        connection: 'connected',
        hosts: [web, desk],
        activeHostId: selected,
        preferredProfile: selected === null ? 'work' : null,
      })))
      .handle('app.selectHost', ({ hostId }) => {
        selected = hostId
        return ok({})
      })
    await mountMain(bridge, { name: 'settings' })
    const select = screen.getByRole('combobox', { name: '发送目标' }) as HTMLSelectElement
    const options = within(select).getAllByRole<HTMLOptionElement>('option')
    expect(options.map(option => option.textContent)).toEqual([
      'work（不在线）',
      'web（DeepSeek-V4）',
      'desktop（没有可用的模型） · 插件版本与小程序不一致',
    ])
    expect(select.value).toBe(options[0]?.value)
    expect(options[0]?.disabled).toBe(true)
    expect(screen.getByText('选定的 work 不在线，不会自动换用别的 profile。')).toBeTruthy()
    fireEvent.change(select, { target: { value: 'h1' } })
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'h1' }])
    expect(select.value).toBe('h1')
    expect(within(select).queryByText('work（不在线）')).toBeNull()
    expect(screen.queryByText(/不会自动换用别的 profile/)).toBeNull()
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
    const dialog = screen.getByRole('dialog', { name: '导出全部' })
    expect(dialog.textContent).toContain('可能有敏感内容')
    fireEvent.click(within(dialog).getByRole('button', { name: '导出全部' }))
    await settle()
    expect(screen.getByText('已导出到 /tmp/daybook-export.json')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '恢复…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择文件…' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('不是 daybook 的导出文件')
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
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '选择文件…' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    expect(dialog.textContent).not.toContain('0 份恢复前的自动备份')
    const clear = within(dialog).getByRole<HTMLButtonElement>('button', { name: '清除' })
    expect(clear.disabled).toBe(true)
    release()
    await settle()
    expect(dialog.textContent).toContain('备份目录（/backups）里的 1 份恢复前的自动备份')
    expect(clear.disabled).toBe(false)
  })

  it('清除全部数据：列出备份目录，输入确认词才能执行，偏好与运行时分别勾选', async () => {
    const bridge = settingsBridge().handle('data.clear', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    // 列出备份目录和其中恢复前的自动备份份数（design-spec 11.3）。
    expect(dialog.textContent).toContain('备份目录（/home/u/.dsh/daybook/backups）里的 2 份恢复前的自动备份')
    // 教练工作目录里 Agent 写下的文件也会清掉（审查 S3-data-4）
    expect(dialog.textContent).toContain('教练工作目录（coach/）里的文件')
    expect(dialog.textContent).toContain('应用外的导出文件不受影响')
    const confirm = within(dialog).getByRole('button', { name: '清除' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清' } })
    expect(confirm.disabled).toBe(true)
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除运行时' }))
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await settle()
    expect(bridge.callsTo('data.clear')).toEqual([{ confirmWord: '清除', resetPrefs: false, deleteRuntime: true }])
    expect(controller.state.page).toEqual({ name: 'week' })
  })

  it('清除时恢复偏好为默认值：立即重读偏好和状态，界面按默认值显示，不用等重启', async () => {
    let current: Prefs = prefs({ theme: 'dark', autostart: true, weekStart: 0, shortcuts: { capture: 'Control+Alt+J', main: 'Control+Alt+M' } })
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
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时把小程序偏好恢复为默认值' }))
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
    await settle()
    expect(bridge.callsTo('prefs.get')).toHaveLength(2)
    expect(controller.state.prefs).toEqual(prefs())
    expect(controller.state.status?.pendingProposals).toBe(0)
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    act(() => {
      controller.navigate({ name: 'settings' })
    })
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '登录时自动启动' }).checked).toBe(false)
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: '周起始' }).value).toBe('1')
    expect(field('呼出快速记录').value).toBe('Control+Alt+N')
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
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时把小程序偏好恢复为默认值' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除运行时' }))
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
    await settle()

    expect(within(dialog).getByRole('alert').textContent).toBe(
      '其余数据已清除，但教练工作目录里有文件删不掉（在数据目录的 coach/ 或 coach.clearing-… 文件夹里）。请手动删除后再清除一次（EPERM）。运行时这次没有删除：处理完这些文件后，再清除一次并勾选「同时删除运行时」。',
    )
    expect(controller.state.page).toEqual({ name: 'settings' })
    // 其余步骤都做了：偏好已经是默认值，界面不留旧的
    expect(controller.state.prefs).toEqual(prefs())
    expect((document.documentElement.getAttribute('data-theme') === 'dark')).toBe(false)
    // 可以处理好之后再试：勾选沿用，这次会一起删除运行时
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: '清除' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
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
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    expect(dialog.textContent).toContain('2 份恢复前的自动备份')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
    await settle()
    const cancel = within(dialog).getByRole<HTMLButtonElement>('button', { name: '取消' })
    expect(cancel.disabled).toBe(true)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await settle()
    expect(screen.getByRole('dialog', { name: '清除全部数据' })).toBe(dialog)
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('教练工作目录里有文件删不掉')
    expect(dialog.textContent).toContain('0 份恢复前的自动备份')
    expect(cancel.disabled).toBe(false)
    fireEvent.click(cancel)
    await settle()
    expect(screen.queryByRole('dialog', { name: '清除全部数据' })).toBeNull()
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
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
    await settle()
    act(() => {
      controller.navigate({ name: 'proposals' })
    })
    await settle()
    expect(screen.queryByRole('dialog', { name: '清除全部数据' })).toBeNull()
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    await settle()
    expect(controller.state.toasts.map(toast => toast.text).join('\n')).toContain('教练工作目录里有文件删不掉')
    expect(controller.state.toasts.at(-1)?.tone).toBe('error')
  })

  it('数据位置读不到时照样能清除，说明里不写目录和份数', async () => {
    const bridge = settingsBridge().handle('data.info', () => fail('daybook/internal')).handle('data.clear', () => ok({}))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(screen.getByRole('button', { name: '清除全部数据…' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: '清除全部数据' })
    expect(dialog.textContent).toContain('以及备份目录里全部恢复前的自动备份')
    expect(dialog.textContent).toContain('教练工作目录（coach/）里的文件')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '清除' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '清除' }))
    await settle()
    expect(bridge.callsTo('data.clear')).toHaveLength(1)
  })

  it('存着的快捷键变了时，设置页的文本框跟着换成新值', async () => {
    const { controller } = await mountMain(settingsBridge(), { name: 'settings' })
    expect(field('呼出快速记录').value).toBe('Control+Alt+N')
    act(() => {
      controller.setPrefs(prefs({ shortcuts: { capture: 'Control+Alt+J', main: 'Control+Alt+M' } }))
    })
    expect(field('呼出快速记录').value).toBe('Control+Alt+J')
  })
})
