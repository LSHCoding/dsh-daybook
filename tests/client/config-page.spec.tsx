// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApi, POST_GUARD_MS, type FetchLike } from '../../src/client/api.ts'
import { ConfigPage, describeShortcut, type ConfigPageApi } from '../../src/client/ConfigPage.tsx'
import type { DaybookTranslate } from '../../src/client/locale.ts'
import type { Locale } from '../../src/shared/i18n/index.ts'
import type { ActionResult, ConfigUpdateResult, PanelStatus } from '../../src/shared/panel.ts'
import type { ErrorInfo } from '../../src/shared/errors.ts'
import {
  createFakeStore,
  deferred,
  installRejectionTraps,
  makeAppState,
  makeCompanion,
  makeStatus,
  stallingFetch,
  tEn,
  tZh,
  type FakeStore,
} from './fixtures.ts'

installRejectionTraps()

afterEach(() => {
  cleanup()
})

const MB = 1024 * 1024

interface FakeApi extends ConfigPageApi {
  saveConfig: ReturnType<typeof vi.fn<ConfigPageApi['saveConfig']>>
  companion: ReturnType<typeof vi.fn<ConfigPageApi['companion']>>
  runtime: ReturnType<typeof vi.fn<ConfigPageApi['runtime']>>
}

function fakeApi(): FakeApi {
  return {
    saveConfig: vi.fn<ConfigPageApi['saveConfig']>(() => Promise.resolve({ ok: true })),
    companion: vi.fn<ConfigPageApi['companion']>(() => Promise.resolve({ ok: true })),
    runtime: vi.fn<ConfigPageApi['runtime']>(() => Promise.resolve({ ok: true })),
  }
}

function renderPage(status: PanelStatus | null, options: {
  error?: ErrorInfo | null
  t?: DaybookTranslate
  language?: Locale
  api?: FakeApi
} = {}): { store: FakeStore; api: FakeApi; container: HTMLElement; unmount: () => void } {
  const store = createFakeStore({ status, error: options.error ?? null })
  const api = options.api ?? fakeApi()
  const view = render(<ConfigPage t={options.t ?? tZh} store={store} api={api} language={options.language ?? 'zh'} />)
  return { store, api, container: view.container, unmount: view.unmount }
}

const button = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name })
const budgetInput = (label = '材料预算上限'): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(label)
const sourceSelect = (label = '下载源'): HTMLSelectElement => screen.getByLabelText<HTMLSelectElement>(label)
const text = (container: HTMLElement, selector: string): string => container.querySelector(selector)?.textContent ?? ''
const toneOf = (container: HTMLElement, selector: string): string | null =>
  container.querySelector(`${selector} svg`)?.getAttribute('data-tone') ?? null
const messageOf = (element: HTMLElement): string =>
  document.getElementById(element.getAttribute('aria-describedby') ?? '')?.textContent ?? ''

/** 让已经结算的 Promise 回调和随之而来的 React 更新都执行完。 */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('加载与连接', () => {
  it('还没有状态时显示正在读取；轮询失败时说明原因并重试', () => {
    const { store } = renderPage(null)
    expect(screen.getByRole('status').textContent).toBe('正在读取 daybook 的状态…')
    act(() => {
      store.set({ status: null, error: { code: 'daybook/channel/closed', detail: 'Failed to fetch' } })
    })
    expect(screen.getByRole('status').textContent).toBe('连不上 daybook 插件（与 dsh 的连接已断开（Failed to fetch）），正在重试…')
  })

  it('有过状态之后轮询出错：照常显示上次的状态，顶部提示正在重连', () => {
    renderPage(makeStatus(), { error: { code: 'daybook/channel/timeout' } })
    expect(screen.getByText('和 daybook 插件的连接断了，正在重连；下面显示的可能不是最新状态。')).toBeTruthy()
    expect(button('保存')).toBeTruthy()
  })
})

describe('小程序（需求 5.10、A-01、A-06；design-spec 5.5、5.8）', () => {
  it('已连接：图标加文字，带小程序版本、连接的 profile 和进程号', () => {
    const { container } = renderPage(makeStatus({
      companion: makeCompanion({
        appState: makeAppState({
          hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: true }, { profile: 'work', hostVersion: '0.2.0', active: false }],
        }),
      }),
    }))
    expect(text(container, '[data-daybook-status]')).toBe('已连接小程序 · 版本 0.1.0')
    expect(toneOf(container, '[data-daybook-status]')).toBe('ok')
    expect(screen.getByText('连接着小程序的 profile：daybook-dev（插件 0.1.0，发送目标）、work（插件 0.2.0）')).toBeTruthy()
    expect(screen.getByText('小程序进程号：4242')).toBeTruthy()
  })

  it('各个状态都有文字和对应的图标', () => {
    const cases: Array<[PanelStatus, string, string]> = [
      [makeStatus({ companion: makeCompanion({ state: 'waiting-runtime', appState: null }), runtime: { state: 'downloading', version: '44.10.2', dir: '' } }),
        '小程序正在准备', 'ongoing'],
      [makeStatus({ companion: makeCompanion({ state: 'waiting-runtime', appState: null }), runtime: { state: 'failed', version: '44.10.2', dir: '' } }),
        '小程序正在准备', 'warning'],
      [makeStatus({ companion: makeCompanion({ state: 'waiting-runtime', appState: null }), runtime: { state: 'missing', version: '44.10.2', dir: '', paused: true } }),
        '小程序正在准备', 'idle'],
      [makeStatus({ companion: makeCompanion({ state: 'connecting' }) }), '正在连接小程序', 'ongoing'],
      [makeStatus({ companion: makeCompanion({ state: 'starting' }) }), '正在启动小程序', 'ongoing'],
      [makeStatus({ companion: makeCompanion({ state: 'reconnecting' }) }), '和小程序的连接断了，正在重连', 'warning'],
      // failed 既可能是重启次数用完，也可能是身份校验失败（design-spec 5.5），所以写「连接异常」，原因另起一行。
      [makeStatus({ companion: makeCompanion({ state: 'failed' }) }), '小程序连接异常', 'error'],
      [makeStatus({ companion: makeCompanion({ state: 'stopped-by-user' }) }), '小程序已退出', 'idle'],
      [makeStatus({ companion: makeCompanion({ state: 'paused' }) }), '运行时已删除，小程序已停止', 'idle'],
      [makeStatus({ companion: makeCompanion({ outdated: 'host-newer' }) }), '已连接小程序 · 版本 0.1.0', 'warning'],
    ]
    for (const [status, line, tone] of cases) {
      const { container, unmount } = renderPage(status)
      expect(text(container, '[data-daybook-status]'), line).toBe(line)
      expect(toneOf(container, '[data-daybook-status]'), line).toBe(tone)
      unmount()
    }
  })

  it('五种状态图标的形状互不相同（N-08：不只靠颜色），图标对读屏隐藏', () => {
    const tones = ['ok', 'warning', 'error', 'ongoing', 'idle'] as const
    const statuses: Record<typeof tones[number], PanelStatus> = {
      ok: makeStatus(),
      warning: makeStatus({ companion: makeCompanion({ state: 'reconnecting' }) }),
      error: makeStatus({ companion: makeCompanion({ state: 'failed' }) }),
      ongoing: makeStatus({ companion: makeCompanion({ state: 'starting' }) }),
      idle: makeStatus({ companion: makeCompanion({ state: 'stopped-by-user' }) }),
    }
    const shapes = tones.map((tone) => {
      const { container, unmount } = renderPage(statuses[tone])
      const icon = container.querySelector('[data-daybook-status] svg')
      expect(icon?.getAttribute('aria-hidden')).toBe('true')
      const shape = icon?.innerHTML ?? ''
      unmount()
      return shape
    })
    expect(new Set(shapes).size).toBe(tones.length)
  })

  it('没能启动：写出原因；60 秒内第 3 次意外退出后说明不再自动重启', () => {
    // 没有连接时 Host 不报进程号。
    const { pid: _pid, ...companion } = makeCompanion({
      state: 'failed', error: { code: 'daybook/companion/exited' }, restartsExhausted: true, appState: null,
    })
    renderPage(makeStatus({ companion }))
    expect(screen.getByRole('alert').textContent).toBe('原因：小程序意外退出')
    expect(screen.getByText('60 秒内连续意外退出了 3 次，已停止自动重启。可以点「启动小程序」再试。')).toBeTruthy()
    expect(screen.queryByText(/小程序进程号/)).toBeNull()
  })

  it('版本落后的提示：插件更新（或小程序发现了新副本）时提示重启小窗；插件更旧时提示升级插件', () => {
    const newer = renderPage(makeStatus({ companion: makeCompanion({ outdated: 'host-newer' }) }))
    expect(text(newer.container, '[data-daybook-outdated]')).toBe('有新版本，重启小窗以更新。')
    newer.unmount()
    const available = renderPage(makeStatus({ companion: makeCompanion({ appState: makeAppState({ updateAvailable: true }) }) }))
    expect(text(available.container, '[data-daybook-outdated]')).toBe('有新版本，重启小窗以更新。')
    available.unmount()
    const older = renderPage(makeStatus({ companion: makeCompanion({ outdated: 'host-older' }) }))
    expect(text(older.container, '[data-daybook-outdated]')).toBe('这个 profile 的插件版本比小程序旧，请升级插件。')
    older.unmount()
    const same = renderPage(makeStatus())
    expect(same.container.querySelector('[data-daybook-outdated]')).toBeNull()
  })

  it('小程序在做长操作时说明可能响应较慢', () => {
    renderPage(makeStatus({ companion: makeCompanion({ appState: makeAppState({ busy: true }) }) }))
    expect(screen.getByText('小程序正在恢复、清除或备份数据，完成前可能响应较慢。')).toBeTruthy()
  })

  it('已连接时「打开主窗口」「重启小窗」可用、「启动小程序」不可用；点了发出对应的 companion 请求', async () => {
    const { api } = renderPage(makeStatus())
    expect(button('启动小程序').disabled).toBe(true)
    fireEvent.click(button('打开主窗口'))
    await flush()
    fireEvent.click(button('重启小窗'))
    await flush()
    expect(api.companion.mock.calls).toEqual([[{ action: 'open-main' }], [{ action: 'restart' }]])
  })

  it('小程序已退出时只能「启动小程序」；运行时没就绪时也不能启动', async () => {
    const { api, unmount } = renderPage(makeStatus({ companion: makeCompanion({ state: 'stopped-by-user', appState: null }) }))
    expect(button('打开主窗口').disabled).toBe(true)
    expect(button('重启小窗').disabled).toBe(true)
    fireEvent.click(button('启动小程序'))
    await flush()
    expect(api.companion).toHaveBeenCalledWith({ action: 'start' })
    unmount()
    renderPage(makeStatus({
      companion: makeCompanion({ state: 'failed', appState: null }),
      runtime: { state: 'missing', version: '44.10.2', dir: '', paused: true },
    }))
    expect(button('启动小程序').disabled).toBe(true)
  })

  it('动作执行期间其他动作按钮不可用；失败时写出原因', async () => {
    const reply = deferred<ActionResult>()
    const api = fakeApi()
    api.companion.mockImplementation(() => reply.promise)
    renderPage(makeStatus(), { api })
    fireEvent.click(button('重启小窗'))
    expect(button('打开主窗口').disabled).toBe(true)
    expect(button('删除运行时').disabled).toBe(true)
    fireEvent.click(button('重启小窗'))
    expect(api.companion).toHaveBeenCalledTimes(1)
    await act(async () => {
      reply.resolve({ ok: false, error: { code: 'daybook/channel/closed' } })
      await reply.promise
    })
    expect(screen.getByText('操作没有完成：与 dsh 的连接已断开')).toBeTruthy()
    expect(button('打开主窗口').disabled).toBe(false)
  })
})

describe('全局快捷键的注册状态（design-spec 9.2，来自 app.state）', () => {
  it('按运行 dsh 的电脑的平台显示快捷键', () => {
    const mac = renderPage(makeStatus())
    expect(text(mac.container, '[data-daybook-shortcut="capture"]')).toBe('呼出快速记录⌃⌥N 已生效')
    expect(text(mac.container, '[data-daybook-shortcut="main"]')).toBe('打开主窗口⌃⌥M 已生效')
    expect(toneOf(mac.container, '[data-daybook-shortcut="capture"]')).toBe('ok')
    mac.unmount()
    const windows = renderPage(makeStatus({ platform: 'win32' }))
    expect(text(windows.container, '[data-daybook-shortcut="capture"]')).toBe('呼出快速记录Ctrl+Alt+N 已生效')
  })

  it('没生效写原因，可能冲突写提醒，没有设置写明；还没有 app.state 时说明连上后才有', () => {
    const { container, unmount } = renderPage(makeStatus({
      companion: makeCompanion({
        appState: makeAppState({
          shortcuts: [
            { command: 'main', accelerator: '', registered: false },
            { command: 'capture', accelerator: 'Control+Alt+N', registered: false, error: { code: 'daybook/shortcut/taken' } },
          ],
        }),
      }),
    }))
    // 顺序固定：先快速记录，再主窗口。
    const rows = [...container.querySelectorAll('[data-daybook-shortcut]')].map(row => row.getAttribute('data-daybook-shortcut'))
    expect(rows).toEqual(['capture', 'main'])
    expect(text(container, '[data-daybook-shortcut="capture"]')).toBe('呼出快速记录⌃⌥N 没有生效：快捷键已被系统或其他应用占用')
    expect(toneOf(container, '[data-daybook-shortcut="capture"]')).toBe('error')
    expect(text(container, '[data-daybook-shortcut="main"]')).toBe('打开主窗口没有设置')
    expect(toneOf(container, '[data-daybook-shortcut="main"]')).toBe('idle')
    unmount()
    renderPage(makeStatus({ companion: makeCompanion({ state: 'connecting', appState: null }) }))
    expect(screen.getByText('小程序连接后，这里显示快捷键的注册状态。')).toBeTruthy()
    expect(screen.getByText('快捷键在小程序的「设置」里修改。')).toBeTruthy()
  })

  it('小程序退出后 Host 还留着上一次的 app.state 和握手结果：不再按它们显示快捷键、profile、忙碌和「重启小窗以更新」', () => {
    const stale = makeAppState({
      busy: true,
      updateAvailable: true,
      hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: false }, { profile: 'work', hostVersion: '0.1.0', active: true }],
    })
    for (const outdated of [null, 'host-newer'] as const) {
      const { container, unmount } = renderPage(makeStatus({ companion: makeCompanion({ state: 'stopped-by-user', appState: stale, outdated }) }))
      expect(container.querySelector('[data-daybook-shortcut]')).toBeNull()
      expect(screen.getByText('小程序连接后，这里显示快捷键的注册状态。')).toBeTruthy()
      expect(screen.queryByText(/连接着小程序的 profile/)).toBeNull()
      expect(screen.queryByText(/正在恢复、清除或备份数据/)).toBeNull()
      // 没连着时「重启小窗」不可用，这句提示也就没有意义；「启动小程序」本来就启动最新的副本。
      expect(container.querySelector('[data-daybook-outdated]'), String(outdated)).toBeNull()
      expect(button('重启小窗').disabled).toBe(true)
      expect(container.querySelector('[data-daybook-send-target]')).toBeNull()
      unmount()
    }
  })

  it('插件比小程序旧时，没连着也照常提示升级插件（要升级的是插件，和小程序在不在运行无关）', () => {
    const { container } = renderPage(makeStatus({
      companion: makeCompanion({ state: 'failed', appState: null, outdated: 'host-older', error: { code: 'daybook/companion/protocol-mismatch' } }),
    }))
    expect(text(container, '[data-daybook-outdated]')).toBe('这个 profile 的插件版本比小程序旧，请升级插件。')
  })

  it('协议不兼容而小程序较旧时，指向小程序自己的重启菜单', () => {
    const { container } = renderPage(makeStatus({
      companion: makeCompanion({ state: 'failed', appState: null, outdated: 'host-newer', error: { code: 'daybook/companion/protocol-mismatch' } }),
    }))
    expect(text(container, '[data-daybook-outdated]')).toContain('请在小程序的菜单栏或托盘菜单里选择「重启小窗」以更新。')
    expect(screen.getByRole('button', { name: '重启小窗' })).toHaveProperty('disabled', true)
  })

  it('describeShortcut：登记了但可能与系统快捷键冲突时给出提醒', () => {
    expect(describeShortcut(tZh, 'zh', 'darwin', {
      command: 'capture', accelerator: 'Command+Space', registered: true, warning: { code: 'daybook/shortcut/system-conflict', detail: 'Spotlight' },
    })).toEqual({ tone: 'warning', text: '⌘Space 已登记，可能与系统快捷键冲突：Spotlight' })
    expect(describeShortcut(tEn, 'en', 'linux', { command: 'main', accelerator: 'Control+Alt+M', registered: false }))
      .toEqual({ tone: 'error', text: 'Ctrl+Alt+M is not active: Something went wrong' })
  })
})

describe('运行时（需求 A-06；design-spec 5.2）', () => {
  it('下载中：进度条、已下载 / 总量、下载源', () => {
    const { container } = renderPage(makeStatus({
      companion: makeCompanion({ state: 'waiting-runtime', appState: null }),
      runtime: { state: 'downloading', version: '44.10.2', dir: '/r', received: 45 * MB, total: 112.5 * MB, source: 'mirror' },
    }))
    expect(text(container, '[data-daybook-runtime]')).toBe('正在下载 Electron 44.10.2')
    expect(toneOf(container, '[data-daybook-runtime]')).toBe('ongoing')
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40')
    expect(text(container, '[data-daybook-progress]')).toBe('45.0 MB / 112.5 MB（40%） · 下载源：国内镜像')
    expect(screen.queryByRole('button', { name: '删除运行时' })).toBeNull()
  })

  it('在等另一个 dsh 进程下载：不确定进度的条，说明原因', () => {
    const { container } = renderPage(makeStatus({ runtime: { state: 'downloading', version: '44.10.2', dir: '' } }))
    expect(screen.getByRole('progressbar').hasAttribute('data-indeterminate')).toBe(true)
    expect(text(container, '[data-daybook-progress]')).toBe('另一个 dsh 进程正在下载运行时，下载完成后这里直接使用。')
  })

  it('下载失败：写出原因，「重试」重新下载', async () => {
    const { api, container } = renderPage(makeStatus({
      runtime: { state: 'failed', version: '44.10.2', dir: '/r', error: { code: 'daybook/runtime/download-failed', detail: 'ECONNRESET' } },
    }))
    expect(text(container, '[data-daybook-runtime]')).toBe('运行时没有准备好：运行时下载失败（ECONNRESET）')
    expect(toneOf(container, '[data-daybook-runtime]')).toBe('error')
    fireEvent.click(button('重试'))
    await flush()
    expect(api.runtime).toHaveBeenCalledWith({ action: 'download' })
  })

  it('删除后暂停：说明自动下载已暂停，「下载」重新下载', async () => {
    const { api, container } = renderPage(makeStatus({
      companion: makeCompanion({ state: 'paused', appState: null }),
      runtime: { state: 'missing', version: '44.10.2', dir: '/r', paused: true, error: { code: 'daybook/runtime/download-failed' } },
    }))
    expect(text(container, '[data-daybook-runtime]')).toBe('运行时已删除，自动下载已暂停；点「下载」重新下载。')
    // 暂停时旧的错误不再相关。
    expect(screen.queryByText('运行时下载失败')).toBeNull()
    fireEvent.click(button('下载'))
    await flush()
    expect(api.runtime).toHaveBeenCalledWith({ action: 'download' })
  })

  it('就绪：写出版本、上次用的下载源和目录；平台不支持时没有按钮', () => {
    const { container, unmount } = renderPage(makeStatus({
      runtime: { state: 'ready', version: '44.10.2', dir: '/Users/me/.dsh/daybook/runtime', source: 'official' },
    }))
    expect(text(container, '[data-daybook-runtime]')).toBe('已就绪 · Electron 44.10.2')
    expect(screen.getByText('下载源：官方源')).toBeTruthy()
    expect(screen.getByText('运行时目录：/Users/me/.dsh/daybook/runtime')).toBeTruthy()
    unmount()
    renderPage(makeStatus({ runtime: { state: 'unsupported', version: '44.10.2', dir: '' } }))
    expect(screen.getByText('这台电脑的系统或处理器不在支持范围内，小程序不能使用。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '删除运行时' })).toBeNull()
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull()
  })

  it('删除运行时先确认：取消不删除、焦点回到按钮；Esc 也能取消；确认后才发 delete，焦点落在运行时的状态行上', async () => {
    const { api, container } = renderPage(makeStatus())
    fireEvent.click(button('删除运行时'))
    expect(button('删除运行时').getAttribute('aria-expanded')).toBe('true')
    const confirmText = '删除前会先让小程序退出；删除后不再自动下载，直到你点「下载」或下次启动插件。'
    expect(screen.getByRole('group', { name: confirmText })).toBeTruthy()
    // 焦点先给「取消」。
    expect(document.activeElement).toBe(button('取消'))
    fireEvent.click(button('取消'))
    expect(screen.queryByRole('group', { name: confirmText })).toBeNull()
    expect(document.activeElement).toBe(button('删除运行时'))
    expect(api.runtime).not.toHaveBeenCalled()

    fireEvent.click(button('删除运行时'))
    fireEvent.keyDown(button('取消'), { key: 'Escape' })
    expect(screen.queryByRole('group', { name: confirmText })).toBeNull()
    expect(api.runtime).not.toHaveBeenCalled()

    fireEvent.click(button('删除运行时'))
    // 键盘用户：焦点在「删除」上按下它。确认面板收起、「删除运行时」在删除期间不可用，焦点不能掉回页面开头。
    button('删除').focus()
    fireEvent.click(button('删除'))
    const statusLine = container.querySelector<HTMLElement>('[data-daybook-runtime]')
    expect(document.activeElement).toBe(statusLine)
    expect(statusLine?.tabIndex).toBe(-1)
    await flush()
    expect(api.runtime).toHaveBeenCalledTimes(1)
    expect(api.runtime).toHaveBeenCalledWith({ action: 'delete' })
    expect(document.activeElement).toBe(statusLine)
  })

  it('小程序 5 秒内没退出、Host 放弃删除：单独说明，不当作一般的失败', async () => {
    const api = fakeApi()
    api.runtime.mockResolvedValue({ ok: false, error: { code: 'daybook/runtime/app-running' } })
    const { container } = renderPage(makeStatus(), { api })
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    await flush()
    expect(text(container, '[data-daybook-delete-abandoned]')).toBe('小程序还在运行，已放弃删除运行时。请先从菜单栏或托盘菜单退出小程序，再删除。')
    expect(screen.queryByText(/操作没有完成/)).toBeNull()
  })

  it('删除时有目录删不掉（小程序已退出、运行时已暂停，同样报 in-use）：按一般失败写出真实原因，不说小程序还在运行', async () => {
    // RuntimeManager.remove() 先暂停、删掉能删的、推出新状态，最后才抛 in-use：新状态经长轮询先到。
    const deleted = makeStatus({
      seq: 2,
      companion: makeCompanion({ state: 'paused', appState: null }),
      runtime: { state: 'missing', version: '44.10.2', dir: '/r', paused: true },
    })
    const failure: ActionResult = { ok: false, error: { code: 'daybook/runtime/in-use', detail: 'EBUSY: resource busy or locked' } }
    const reason = '操作没有完成：运行时正在使用（EBUSY: resource busy or locked）'

    const statusFirst = deferred<ActionResult>()
    const api = fakeApi()
    api.runtime.mockImplementation(() => statusFirst.promise)
    const first = renderPage(makeStatus(), { api })
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    act(() => {
      first.store.set({ status: deleted, error: null })
    })
    await act(async () => {
      statusFirst.resolve(failure)
      await statusFirst.promise
    })
    expect(first.container.querySelector('[data-daybook-delete-abandoned]')).toBeNull()
    expect(screen.getByText(reason)).toBeTruthy()
    first.unmount()

    // 回复先到、新状态后到：新状态一到就改成一般失败。
    const replyFirst = fakeApi()
    replyFirst.runtime.mockResolvedValue(failure)
    const second = renderPage(makeStatus(), { api: replyFirst })
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    await flush()
    act(() => {
      second.store.set({ status: deleted, error: null })
    })
    expect(second.container.querySelector('[data-daybook-delete-abandoned]')).toBeNull()
    expect(screen.getByText(reason)).toBeTruthy()
  })

  it('「已放弃删除」只说明上一次删除：接着做别的动作时收起', async () => {
    const api = fakeApi()
    api.runtime.mockResolvedValueOnce({ ok: false, error: { code: 'daybook/runtime/app-running' } })
    const { container } = renderPage(makeStatus(), { api })
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    await flush()
    expect(container.querySelector('[data-daybook-delete-abandoned]')).not.toBeNull()
    fireEvent.click(button('重启小窗'))
    await flush()
    expect(api.companion).toHaveBeenCalledWith({ action: 'restart' })
    expect(container.querySelector('[data-daybook-delete-abandoned]')).toBeNull()
  })

  it('删除的其他失败按一般失败说明；被小程序占用而留下的版本列出来', async () => {
    const api = fakeApi()
    api.runtime.mockResolvedValue({ ok: false, error: { code: 'daybook/runtime/locked' } })
    const { container } = renderPage(makeStatus({ runtime: { state: 'ready', version: '44.10.2', dir: '', inUse: ['44.9.0-darwin-arm64'] } }), { api })
    expect(screen.getByText('这些版本正在被小程序使用，没有删除：44.9.0-darwin-arm64')).toBeTruthy()
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    await flush()
    expect(screen.getByText('操作没有完成：另一个 dsh 进程正在下载运行时')).toBeTruthy()
    expect(container.querySelector('[data-daybook-delete-abandoned]')).toBeNull()
  })
})

describe('暂存与保存（design-spec 4.5，沿用 dsh-promptx D12）', () => {
  it('改动先暂存，一次保存只发一个请求，只带改过的字段', async () => {
    const { api } = renderPage(makeStatus())
    expect(button('保存').disabled).toBe(true)
    fireEvent.change(budgetInput(), { target: { value: '30,000' } })
    fireEvent.change(sourceSelect(), { target: { value: 'mirror' } })
    // 改了又改回去的字段不算改动。
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    fireEvent.change(sourceSelect(), { target: { value: 'mirror' } })
    expect(api.saveConfig).not.toHaveBeenCalled()
    expect(button('保存').disabled).toBe(false)

    fireEvent.click(button('保存'))
    expect(api.saveConfig).toHaveBeenCalledTimes(1)
    expect(api.saveConfig).toHaveBeenCalledWith({ materialBudget: 30_000, runtimeSource: 'mirror' })
    // 提交规范化后的值，输入框也换成它。
    expect(budgetInput().value).toBe('30000')
    await flush()
  })

  it('没有改动、改回原值时「保存」不可用；没有「取消」按钮', () => {
    renderPage(makeStatus())
    expect(button('保存').disabled).toBe(true)
    fireEvent.change(budgetInput(), { target: { value: '24,000' } })
    expect(button('保存').disabled).toBe(true)
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
  })

  it('预算不合法时字段旁写出要求，「保存」不可用；改对后错误消失', () => {
    renderPage(makeStatus())
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    fireEvent.change(budgetInput(), { target: { value: '1000' } })
    expect(budgetInput().getAttribute('aria-invalid')).toBe('true')
    expect(messageOf(budgetInput())).toBe('请填 2,000 到 400,000 之间的整数。')
    expect(button('保存').disabled).toBe(true)
    fireEvent.change(budgetInput(), { target: { value: '2000' } })
    expect(budgetInput().getAttribute('aria-invalid')).toBeNull()
    expect(messageOf(budgetInput())).toBe('按估算的 token 计，2,000 到 400,000，默认 24,000。下一次预览按新预算计算。')
    expect(button('保存').disabled).toBe(false)
  })

  it('保存中显示「保存中…」，按钮和字段都不可用；完成后 Host 的新配置到达，暂存项落定', async () => {
    const reply = deferred<ConfigUpdateResult>()
    const api = fakeApi()
    api.saveConfig.mockImplementation(() => reply.promise)
    const { store } = renderPage(makeStatus(), { api })
    fireEvent.change(budgetInput(), { target: { value: ' 48000 ' } })
    fireEvent.click(button('保存'))

    expect(button('保存中…').disabled).toBe(true)
    expect(budgetInput().disabled).toBe(true)
    expect(sourceSelect().disabled).toBe(true)
    expect(api.saveConfig).toHaveBeenCalledWith({ materialBudget: 48_000 })
    expect(budgetInput().value).toBe('48000')

    await act(async () => {
      reply.resolve({ ok: true })
      await reply.promise
    })
    expect(budgetInput().disabled).toBe(false)
    // 新配置还没到：按刚保存的值显示，「保存」不会又变回可用。
    expect(budgetInput().value).toBe('48000')
    expect(button('保存').disabled).toBe(true)

    act(() => {
      store.set({ status: makeStatus({ seq: 2, config: { materialBudget: 48_000, runtimeSource: 'auto' } }), error: null })
    })
    expect(budgetInput().value).toBe('48000')
    expect(button('保存').disabled).toBe(true)
    // 落定之后，别处的修改照常显示出来。
    act(() => {
      store.set({ status: makeStatus({ seq: 3, config: { materialBudget: 60_000, runtimeSource: 'auto' } }), error: null })
    })
    expect(budgetInput().value).toBe('60000')
  })

  it('Host 返回字段错误：错误显示在对应字段旁，暂存的值保留，给出提示；改了这个字段后错误消失', async () => {
    const api = fakeApi()
    api.saveConfig.mockResolvedValue({ ok: false, errors: { materialBudget: 'value-invalid', runtimeSource: 'value-invalid' } })
    renderPage(makeStatus(), { api })
    fireEvent.change(budgetInput(), { target: { value: '30000' } })
    fireEvent.change(sourceSelect(), { target: { value: 'mirror' } })
    fireEvent.click(button('保存'))
    await flush()

    expect(budgetInput().value).toBe('30000')
    expect(budgetInput().getAttribute('aria-invalid')).toBe('true')
    expect(messageOf(budgetInput())).toBe('请填 2,000 到 400,000 之间的整数。')
    expect(sourceSelect().value).toBe('mirror')
    expect(sourceSelect().getAttribute('aria-invalid')).toBe('true')
    expect(messageOf(sourceSelect())).toBe('下载源只能选自动、国内镜像或官方源。')
    expect(screen.getByRole('status').textContent).toBe('有设置没有通过检查，改动已保留，改好后再保存。')
    expect(button('保存').disabled).toBe(true)

    fireEvent.change(budgetInput(), { target: { value: '31000' } })
    expect(budgetInput().getAttribute('aria-invalid')).toBeNull()
    expect(sourceSelect().getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    expect(button('保存').disabled).toBe(false)
  })

  it('Host 返回整体错误（例如设置服务不可用）：底部写出原因，改动保留，可以再试', async () => {
    const api = fakeApi()
    api.saveConfig.mockResolvedValueOnce({ ok: false, errors: {}, error: { code: 'daybook/settings/unavailable' } })
    renderPage(makeStatus(), { api })
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    fireEvent.click(button('保存'))
    await flush()
    expect(screen.getByRole('status').textContent).toBe('没有保存成功：dsh 的设置服务不可用。改动已保留，可以再试一次。')
    expect(sourceSelect().value).toBe('official')
    expect(button('保存').disabled).toBe(false)
    fireEvent.click(button('保存'))
    await flush()
    expect(api.saveConfig).toHaveBeenCalledTimes(2)
  })

  it('保存请求同步抛错也不会卡在「保存中…」', async () => {
    const api = fakeApi()
    api.saveConfig.mockImplementation(() => {
      throw new Error('boom')
    })
    renderPage(makeStatus(), { api })
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    fireEvent.click(button('保存'))
    await flush()
    expect(screen.getByRole('status').textContent).toBe('没有保存成功：出现了意外错误（boom）。改动已保留，可以再试一次。')
    expect(button('保存').disabled).toBe(false)
  })
})

describe('AI 与数据（需求 S-01、5.10；design-spec 5.1、5.6、10.3、10.11）', () => {
  it('将发送到的 profile 与模型；没有模型时说明', () => {
    const available = renderPage(makeStatus())
    expect(text(available.container, '[data-daybook-model]')).toBe('将发送到：daybook-dev · DeepSeek V4')
    available.unmount()
    const unnamed = renderPage(makeStatus({ model: { available: true, name: null } }))
    expect(text(unnamed.container, '[data-daybook-model]')).toBe('将发送到：daybook-dev · 默认模型')
    unnamed.unmount()
    const none = renderPage(makeStatus({ model: { available: false, name: null } }))
    expect(text(none.container, '[data-daybook-model]')).toBe('dsh 里还没有可用的模型，请先在 dsh 的设置里配置模型。')
    expect(toneOf(none.container, '[data-daybook-model]')).toBe('warning')
    // 本 profile 就是小程序的发送目标（fixtures 里 daybook-dev 标了 active）：不另外提示。
    expect(none.container.querySelector('[data-daybook-send-target]')).toBeNull()
  })

  it('小程序选定的发送目标是别的 profile：这一行不说「将发送到」本 profile，另起一行写明发到哪里', () => {
    const appState = makeAppState({
      hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: false }, { profile: 'work', hostVersion: '0.1.0', active: true }],
    })
    const other = renderPage(makeStatus({ companion: makeCompanion({ appState }) }))
    expect(text(other.container, '[data-daybook-model]')).toBe('这个 profile 的模型：daybook-dev · DeepSeek V4')
    expect(other.container.textContent).not.toContain('将发送到')
    expect(text(other.container, '[data-daybook-send-target]'))
      .toBe('小程序现在选定的发送目标是 work，开对话、生成复盘和规划会发到那里；可以在小程序里切换。')
    other.unmount()
    const english = renderPage(makeStatus({ companion: makeCompanion({ appState }) }), { t: tEn, language: 'en' })
    expect(text(english.container, '[data-daybook-model]')).toBe('Model in this profile: daybook-dev · DeepSeek V4')
    expect(english.container.textContent).not.toContain('Will send to')
  })

  it('连着小程序却没有一个 profile 是发送目标（选定的 profile 不在线）：同样不说「将发送到」本 profile，提醒等它连上或切换', () => {
    const { container } = renderPage(makeStatus({
      companion: makeCompanion({ appState: makeAppState({ hosts: [{ profile: 'daybook-dev', hostVersion: '0.1.0', active: false }] }) }),
    }))
    expect(text(container, '[data-daybook-model]')).toBe('这个 profile 的模型：daybook-dev · DeepSeek V4')
    expect(text(container, '[data-daybook-send-target]'))
      .toBe('小程序选定的发送目标是另一个 profile，它现在没有连着小程序；开对话、生成复盘和规划要等它连上，或者在小程序里切换。')
  })

  it('不知道发送目标时（没连着、app.state 还没到、Host 没报 profile 名）照旧写「将发送到」，不猜', () => {
    const work = [{ profile: 'work', hostVersion: '0.1.0', active: true }]
    const cases: Array<[PanelStatus, string]> = [
      [makeStatus({ companion: makeCompanion({ state: 'connecting', appState: null }) }), '将发送到：daybook-dev · DeepSeek V4'],
      [makeStatus({ companion: makeCompanion({ appState: null }) }), '将发送到：daybook-dev · DeepSeek V4'],
      [makeStatus({ companion: makeCompanion({ appState: makeAppState({ hosts: [] }) }) }), '将发送到：daybook-dev · DeepSeek V4'],
      [makeStatus({ profile: '', companion: makeCompanion({ appState: makeAppState({ hosts: work }) }) }), '将发送到：— · DeepSeek V4'],
    ]
    for (const [status, line] of cases) {
      const { container, unmount } = renderPage(status)
      expect(text(container, '[data-daybook-model]')).toBe(line)
      expect(container.querySelector('[data-daybook-send-target]')).toBeNull()
      unmount()
    }
  })

  it('工具与技能的说明：五个工具名、技能名、范围规则、教练会话的审批', () => {
    const { container } = renderPage(makeStatus())
    expect(text(container, '[data-daybook-tools]'))
      .toBe('给 dsh Agent 的工具：daybook_scope、daybook_materials、daybook_search、daybook_stats、daybook_propose')
    expect(screen.getByText('教练技能：daybook-coach（在会话里输入 /daybook-coach 也能手动调用）')).toBeTruthy()
    expect(screen.getByText(/只在以前从小程序开出、附加了任务或项目的对话里读得到材料/)).toBeTruthy()
    expect(screen.getByText(/Agent 调用 daybook 以外的工具（读文件、执行命令等）前会先请你批准/)).toBeTruthy()
  })

  it('写明小程序设置里有哪些设置（S-01、design-spec 9.8），包括「记一条」提示和发送目标', () => {
    const { container, unmount } = renderPage(makeStatus())
    expect(text(container, '.daybook-footnote')).toBe(
      '其余设置在小程序的「设置」里：全局快捷键、登录时自动启动、保存后隐藏小窗、结束专注后提示「记一条」、周起始、语言与外观、发送目标、外部 Agent（MCP）、导出与恢复、清除全部数据。',
    )
    unmount()
    const english = renderPage(makeStatus(), { t: tEn, language: 'en' })
    const footnote = text(english.container, '.daybook-footnote')
    expect(footnote).toContain('the prompt to add a note after a focus session ends')
    expect(footnote).toContain('the send target')
    expect(footnote).toContain('external agents (MCP)')
  })

  it('数据目录与启动入口；启动入口还没生成时说明；Windows 权限没收紧时提醒', () => {
    const { unmount } = renderPage(makeStatus())
    expect(screen.getByText('数据目录：/Users/me/.dsh/daybook')).toBeTruthy()
    expect(screen.getByText('启动入口：/Users/me/.dsh/daybook/Daybook.app（dsh 没有运行时，用它启动小程序）')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    unmount()
    const { container } = renderPage(makeStatus({ launcherPath: null, permissionWarning: true, platform: 'win32' }))
    expect(screen.getByText('启动入口会在运行时准备好之后生成。')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('数据目录的权限没能收紧，这台电脑上的其他账户可能读得到 daybook 的数据。')
    expect(toneOf(container, '[data-daybook-permission]')).toBe('warning')
  })

  it('英文界面', () => {
    const { container } = renderPage(makeStatus(), { t: tEn, language: 'en' })
    expect(text(container, '[data-daybook-status]')).toBe('Connected to the companion app · version 0.1.0')
    expect(messageOf(budgetInput('Material budget')))
      .toBe('Estimated tokens, 2,000 to 400,000; the default is 24,000. The next preview uses the new budget.')
    expect(button('Save').disabled).toBe(true)
    expect(button('Restart app')).toBeTruthy()
  })
})

describe('请求卡在半路（连接停住，例如电脑睡眠后唤醒）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 接上真实的 createApi：兜底超时在 api.ts 里，这里核对页面的按钮和「保存中…」会因此恢复。 */
  function renderWithFetch(fetch: FetchLike): void {
    render(<ConfigPage t={tZh} store={createFakeStore({ status: makeStatus(), error: null })} api={createApi(fetch)} language="zh" />)
  }

  it('删除运行时的请求 60 秒没有回复：说明超时，动作按钮重新可用', async () => {
    vi.useFakeTimers()
    renderWithFetch(stallingFetch().fetch)
    fireEvent.click(button('删除运行时'))
    fireEvent.click(button('删除'))
    const actionButtons = ['打开主窗口', '重启小窗', '删除运行时']
    expect(actionButtons.map(name => button(name).disabled)).toEqual([true, true, true])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POST_GUARD_MS - 1)
    })
    expect(button('删除运行时').disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getByText('操作没有完成：等待响应超时')).toBeTruthy()
    expect(actionButtons.map(name => button(name).disabled)).toEqual([false, false, false])
  })

  it('保存的请求 60 秒没有回复：结束「保存中…」，说明超时，改动保留，可以再保存', async () => {
    vi.useFakeTimers()
    renderWithFetch(stallingFetch().fetch)
    fireEvent.change(sourceSelect(), { target: { value: 'official' } })
    fireEvent.click(button('保存'))
    expect(button('保存中…').disabled).toBe(true)
    expect(sourceSelect().disabled).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POST_GUARD_MS)
    })
    expect(screen.getByRole('status').textContent).toBe('没有保存成功：等待响应超时。改动已保留，可以再试一次。')
    expect(sourceSelect().disabled).toBe(false)
    expect(sourceSelect().value).toBe('official')
    expect(button('保存').disabled).toBe(false)
  })
})
