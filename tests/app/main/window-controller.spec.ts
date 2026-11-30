// macOS 浮窗的显示序列，以及快速记录的切换和焦点交还。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CaptureController, handbackPlan, MacWorkspaceWindow } from '../../../src/app/main/window-controller.ts'
import { FakeWindow } from './infra/fake-platform.ts'
import { MemoryLogger } from './infra/helpers.ts'

function setup(platform = 'darwin') {
  const capture = new FakeWindow('capture', { bounds: { x: 0, y: 0, width: 480, height: 160 }, backgroundColor: '#fff' })
  const main = new FakeWindow('main', { bounds: { x: 0, y: 0, width: 1200, height: 800 }, backgroundColor: '#fff' })
  const app: string[] = []
  const events: string[] = []
  const controller = new CaptureController({
    platform,
    window: capture,
    main: () => main,
    app: {
      show: () => app.push('show'),
      hide: () => {
        app.push('hide')
        // app.hide() 连主窗口一起藏起来（macOS 的行为）。
        main.hide()
      },
      focusSteal: () => app.push('focusSteal'),
    },
    beforeShow: () => events.push('beforeShow'),
    onShown: reason => events.push(`shown:${reason}`),
    onHidden: reason => events.push(`hidden:${reason}`),
    logger: new MemoryLogger(),
  })
  return { controller, capture, main, app, events }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('handbackPlan', () => {
  it('9.1 的三行，另加「小窗显示期间主窗口才被打开」', () => {
    expect(handbackPlan('darwin', { mainVisible: false, appFrontmost: false }, false)).toBe('app-hide')
    expect(handbackPlan('darwin', { mainVisible: true, appFrontmost: false }, true)).toBe('app-hide-show-main-inactive')
    expect(handbackPlan('darwin', { mainVisible: true, appFrontmost: true }, true)).toBe('focus-main')
    expect(handbackPlan('darwin', { mainVisible: false, appFrontmost: false }, true)).toBe('focus-main')
    expect(handbackPlan('win32', { mainVisible: false, appFrontmost: false }, false)).toBe('hide-only')
    expect(handbackPlan('linux', { mainVisible: true, appFrontmost: false }, true)).toBe('hide-only')
    expect(handbackPlan('win32', { mainVisible: true, appFrontmost: true }, true)).toBe('focus-main')
  })
})

describe('MacWorkspaceWindow', () => {
  it('主窗口跨空间浮出时先加入当前空间再激活，恢复普通窗口时清除全屏辅助标记', async () => {
    const main = new FakeWindow('main', { bounds: { x: 0, y: 0, width: 1200, height: 800 }, backgroundColor: '#fff' })
    const workspace = new MacWorkspaceWindow(main, {
      show: () => main.calls.push('app.show'),
      focusSteal: () => main.calls.push('app.focusSteal'),
    })
    workspace.show()
    expect(main.calls).toEqual(['workspaces:true:true:true', 'app.show', 'show', 'focus', 'app.focusSteal'])
    await vi.advanceTimersByTimeAsync(50)
    expect(main.calls.at(-1)).toBe('workspaces:false:true:true')
    workspace.reset(false)
    expect(main.calls.at(-1)).toBe('workspaces:false:false:true')
  })

  it('隐藏后出现延迟的 show 事件，也不会把普通窗口重新标成全屏辅助窗口', async () => {
    const main = new FakeWindow('main', { bounds: { x: 0, y: 0, width: 1200, height: 800 }, backgroundColor: '#fff' })
    const showEvent = vi.spyOn(main, 'onceShow').mockImplementation(() => undefined)
    const workspace = new MacWorkspaceWindow(main, { show: vi.fn(), focusSteal: vi.fn() })
    workspace.show()
    main.hide()
    workspace.reset(false)
    showEvent.mock.calls[0]?.[0]()
    await vi.advanceTimersByTimeAsync(1_050)
    expect(main.calls.filter(call => call.startsWith('workspaces:false'))).toEqual(['workspaces:false:false:true'])
  })
})

describe('CaptureController', () => {
  it('macOS 的显示序列：两次 setVisibleOnAllWorkspaces 都带 visibleOnFullScreen 和 skipTransformProcessType', async () => {
    const { controller, capture, app, events } = setup()
    controller.show('shortcut')
    expect(capture.calls).toEqual(['workspaces:true:true:true', 'show', 'focus'])
    expect(app).toEqual(['show', 'focusSteal'])
    expect(events).toEqual(['beforeShow', 'shown:shortcut'])
    await vi.advanceTimersByTimeAsync(50)
    expect(capture.calls.at(-1)).toBe('workspaces:false:true:true')
  })

  it('呼出前本应用不在前台、主窗口不可见：隐藏时 app.hide() 把焦点还回去', () => {
    const { controller, capture, app } = setup()
    controller.show('shortcut')
    controller.hide('esc')
    expect(capture.visible).toBe(false)
    expect(app).toEqual(['show', 'focusSteal', 'hide'])
  })

  it('本应用不在前台、主窗口可见：app.hide() 后约 50 ms 主窗口 showInactive 回来', async () => {
    const { controller, main, app } = setup()
    main.show()
    controller.show('shortcut')
    controller.hide('esc')
    expect(app.at(-1)).toBe('hide')
    expect(main.visible).toBe(false)
    await vi.advanceTimersByTimeAsync(50)
    expect(main.calls.at(-1)).toBe('showInactive')
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(false)
  })

  it('用户正在用主窗口：只隐藏小窗，焦点回到主窗口', () => {
    const { controller, main, app } = setup()
    main.show()
    main.focus()
    controller.show('shortcut')
    main.blur()
    controller.hide('esc')
    expect(app).not.toContain('hide')
    expect(main.focused).toBe(true)
  })

  it('呼出前主窗口可见但在后台，小窗显示期间主窗口被叫到前台（mainRaised）：隐藏时焦点交给主窗口，不 app.hide()、不退回后台', async () => {
    const { controller, main, app } = setup()
    main.show()
    controller.show('shortcut')
    // 小窗里点了「打开主窗口」：主程序把主窗口叫到前台，再隐藏小窗。
    main.focus()
    controller.mainRaised()
    controller.hide('open-main')
    expect(app).not.toContain('hide')
    expect(main.visible).toBe(true)
    expect(main.focused).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(main.calls).not.toContain('showInactive')
  })

  it('mainRaised 只作用于正在显示的这一次：小窗隐藏后再呼出，仍按新的快照交还焦点', () => {
    const { controller, main, app } = setup()
    controller.mainRaised()
    controller.show('shortcut')
    controller.hide('esc')
    expect(app.at(-1)).toBe('hide')
    expect(main.visible).toBe(false)
  })

  it('小窗显示期间主窗口被打开（「打开主窗口」、会话核对）：隐藏时不把它也藏起来', () => {
    const { controller, main, app } = setup()
    controller.show('shortcut')
    main.show()
    controller.hide('open-main')
    expect(app).not.toContain('hide')
    expect(main.visible).toBe(true)
  })

  it('Windows、Linux：只隐藏小窗，焦点由系统决定', () => {
    const { controller, capture, app } = setup('win32')
    controller.show('shortcut')
    expect(capture.calls).toEqual(['show', 'focus'])
    controller.hide('esc')
    expect(app).toEqual([])
  })

  it('macOS 快捷键在快速记录失焦后仍能收起，再按一次可重新唤出', () => {
    const { controller, capture, events } = setup()
    expect(controller.toggle('shortcut')).toBe('shown')
    capture.blur()
    expect(controller.toggle('shortcut')).toBe('hidden')
    expect(capture.visible).toBe(false)
    expect(controller.toggle('shortcut')).toBe('shown')
    expect(capture.focused).toBe(true)
    expect(events).toEqual(['beforeShow', 'shown:shortcut', 'hidden:shortcut', 'beforeShow', 'shown:shortcut'])
  })

  it('快捷键切换（9.2）：不可见 → 显示；可见且有焦点 → 隐藏；可见但没焦点 → 拿回焦点、不隐藏', () => {
    const { controller, capture, events } = setup('linux')
    expect(controller.toggle('shortcut')).toBe('shown')
    capture.blur()
    expect(controller.toggle('shortcut')).toBe('focused')
    expect(capture.visible).toBe(true)
    expect(capture.focused).toBe(true)
    expect(controller.toggle('shortcut')).toBe('hidden')
    expect(capture.visible).toBe(false)
    expect(events.filter(event => event === 'beforeShow')).toHaveLength(1)
  })

  it('显示后 50 ms 内就隐藏：补上关闭「所有空间可见」那一步', () => {
    const { controller, capture } = setup()
    controller.show('shortcut')
    controller.hide('esc')
    expect(capture.calls.filter(call => call.startsWith('workspaces:false'))).toHaveLength(1)
  })
})
