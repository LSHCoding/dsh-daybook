// @vitest-environment jsdom
// 选模型和推理强度的按钮（V0.1.9 design/model-pick.md）：「今天」、浮窗、小窗、复盘、规划都在；菜单写什么、选了调什么；
// 用不了了、清单没读到、dsh 没连上；第一次使用说明里的模型名；换了模型再试。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { CAPTURE_METHODS, type AppParams } from '../../../src/shared/app-api.ts'
import { modelNow, NO_PICK } from '../../../src/shared/model-pick.ts'
import type { Talk } from '../../../src/shared/talk.ts'
import type { AppStatus, ModelCatalog, ModelOption, ModelPick, ModelSource, ModelUse } from '../../../src/shared/types.ts'
import { onlineStatus, preview, PROJECT_ID } from './ai-fixtures.ts'
import {
  captureState, disposeControllers, fail, FakeBridge, installDomStubs, mainBridge, mountCapture, mountMain, NOW, ok, prefs, project, settle,
  status, trapUnhandled,
} from './helpers.tsx'
import { PLAN_ID, planDetail } from './review-fixtures.ts'

const levels = (...ids: string[]): ModelOption['efforts'] => ids.map(id => ({ id, name: `${id}!` }))
const FLASH: ModelOption = { provider: 'ds', providerName: 'DeepSeek', model: 'flash', name: 'DeepSeek Flash', efforts: levels('off', 'low', 'max') }
const K3: ModelOption = { provider: 'kimi', providerName: 'Kimi', model: 'k3', name: 'Kimi K3', efforts: levels('low', 'high', 'max') }
const K2: ModelOption = { provider: 'kimi', providerName: 'Kimi', model: 'k2', name: 'Kimi K2', efforts: [] }
const ODD: ModelOption = { ...FLASH, model: 'odd', name: 'DeepSeek Odd', efforts: levels('off', 'auto', 'ultra') }
/** 同一家的两个中间隔着别家：菜单里要归到一起。 */
const OPTIONS = [FLASH, K3, K2, ODD]
const pickOf = ({ provider, model, name }: ModelOption, effort: string | null = null): ModelPick => ({
  model: { provider, model, name }, effort,
})
const GONE: ModelPick = { model: { provider: 'kimi', model: 'old', name: 'Kimi Old' }, effort: null }

let checkUnhandled: () => void
beforeAll(() => {
  installDomStubs()
  // jsdom 没有版面：输入框聚焦前要看它画没画出来，当作都画出来了
  HTMLTextAreaElement.prototype.getClientRects = () => [new DOMRect()] as unknown as DOMRectList
})
beforeEach(() => {
  checkUnhandled = trapUnhandled()
})
afterEach(() => {
  cleanup()
  disposeControllers()
  vi.restoreAllMocks()
  checkUnhandled()
})

/** 主进程那一半：记住选了什么，选完推一次 app.status（和真的一样，此刻用哪个由 shared 的 modelNow 算）。 */
class Models {
  catalog: ModelCatalog = { options: OPTIONS, fallback: FLASH }
  picks: Record<ModelUse, ModelPick> = { talk: NO_PICK, gen: NO_PICK }
  readonly bridge: FakeBridge

  constructor(bridge: FakeBridge, picks: Partial<Record<ModelUse, ModelPick>> = {}) {
    this.bridge = bridge
    this.picks = { ...this.picks, ...picks }
    bridge
      .handle('app.status', () => ok(this.status()))
      .handle('models.list', () => ok({ ...this.catalog, picks: this.picks }))
      .handle('models.pick', ({ use, pick }) => {
        this.picks = { ...this.picks, [use]: pick }
        bridge.emit('app.status', this.status())
        return ok({})
      })
  }

  status(): AppStatus {
    const now = (use: ModelUse): ReturnType<typeof modelNow> => modelNow(this.picks[use], this.catalog, 'DeepSeek Flash')
    return onlineStatus({ models: { talk: now('talk'), gen: now('gen') } })
  }

  get picked(): Array<AppParams<'models.pick'>> {
    return this.bridge.callsTo('models.pick')
  }
}

const main = (): FakeBridge => mainBridge()
  .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
  .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
  .handle('gen.jobs', () => ok([]))
const button = (scope: HTMLElement = document.body): HTMLElement => {
  const found = scope.querySelector<HTMLElement>('.db-model-btn')
  if (found === null) throw new Error('没有选模型的按钮')
  return found
}
const box = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>('.db-tk-composer textarea')!
/** 等 setTimeout 0 的聚焦和攒在一起的重读。 */
async function tick(ms = 70): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  })
  await settle()
}
async function openMenu(scope?: HTMLElement): Promise<HTMLElement> {
  fireEvent.click(button(scope))
  await settle()
  return screen.getByRole('menu', { name: '选模型和推理强度' })
}
/** 菜单从上到下的字；选中的前面加 *，分隔线是 -。 */
function lines(menu: HTMLElement): string[] {
  return [...menu.children].filter(child => !child.classList.contains('db-menu')).map((child) => {
    if (child.getAttribute('role') === 'separator') return '-'
    const text = [...child.querySelectorAll('span')].map(span => span.textContent).join(' | ')
    return `${child.getAttribute('aria-checked') === 'true' ? '*' : ''}${text === '' ? child.textContent : text}`
  })
}
const press = (key: string): boolean => fireEvent.keyDown(document.activeElement!, { key })

async function home(picks: Partial<Record<ModelUse, ModelPick>> = {}): Promise<Models> {
  const models = new Models(main(), picks)
  await mountMain(models.bridge, { name: 'home' })
  await tick()
  return models
}

describe('说话的地方', () => {
  it('「今天」：按钮写此刻的模型，菜单从上到下是强度、跟着默认、按厂商归在一起的模型、说明', async () => {
    await home()
    expect(button().textContent).toBe('DeepSeek Flash')
    // 在那一行的最左边，后面跟着能看到什么
    const foot = document.querySelector('.db-tk-composer-foot')!
    expect(foot.firstElementChild?.contains(button())).toBe(true)
    expect(foot.children[1]?.textContent).toBe('能看到全部内容')
    const menu = await openMenu()
    expect(lines(menu)).toEqual([
      '推理强度 | 自动', '-', '*跟着 dsh 的默认 | DeepSeek Flash',
      'DeepSeek', 'DeepSeek Flash', 'DeepSeek Odd',
      'Kimi', 'Kimi K3 | 关不掉思考', 'Kimi K2',
      '下一句起用。你说的话和它读到的日程、任务会发给选中的这一家。',
    ])
    expect(document.getElementById(menu.getAttribute('aria-describedby') ?? '')?.textContent).toContain('发给选中的这一家')
  })

  it('选一个模型：记在说话那一份，菜单关掉，按钮马上变，焦点回输入框；发出去的那句在它之后', async () => {
    const models = await home()
    models.bridge.handle('talk.send', () => ok({ talkId: 'tlk_1' }))
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    await settle()
    expect(models.picked).toEqual([{ use: 'talk', pick: pickOf(K3) }])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button().textContent).toBe('Kimi K3')
    expect(document.activeElement).toBe(box())
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await tick()
    const order = models.bridge.calls.map(call => call.method)
    expect(order.indexOf('models.pick')).toBeLessThan(order.indexOf('talk.send'))
  })

  it('换模型时强度：新的也有这一档就留着，没有就回到自动；跟回默认也一样', async () => {
    const models = await home({ talk: pickOf(K3, 'high') })
    expect(button().textContent).toBe('Kimi K3 · 高')
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^跟着 dsh 的默认/ }))
    await settle()
    expect(models.picked.at(-1)).toEqual({ use: 'talk', pick: { model: null, effort: null } })
    models.picks = { ...models.picks, talk: pickOf(K3, 'low') }
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^DeepSeek Flash/ }))
    await settle()
    expect(models.picked.at(-1)).toEqual({ use: 'talk', pick: pickOf(FLASH, 'low') })
    expect(button().textContent).toBe('DeepSeek Flash · 低')
  })

  it('全程只用键盘：打开、进强度、选一档、回到输入框；Esc 先关子菜单再关菜单', async () => {
    const models = await home({ talk: pickOf(K3, 'high') })
    button().focus()
    await openMenu()
    expect(document.activeElement?.textContent).toBe('推理强度高')
    press('ArrowRight')
    const sub = screen.getByRole('menu', { name: '推理强度' })
    expect(lines(sub)).toEqual(['自动 | 想一点就回', '低', '*高', '最高'])
    press('Escape')
    expect(screen.queryByRole('menu', { name: '推理强度' })).toBeNull()
    expect(document.activeElement?.textContent).toBe('推理强度高')
    press('ArrowRight')
    press('ArrowDown')
    expect(document.activeElement?.textContent).toBe('低')
    fireEvent.click(document.activeElement!)
    await settle()
    // 只换强度，模型还是原来那个
    expect(models.picked).toEqual([{ use: 'talk', pick: pickOf(K3, 'low') }])
    expect(document.activeElement).toBe(box())
    await openMenu()
    press('Escape')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(box())
    expect(models.picked).toHaveLength(1)
  })

  it('再点一次按钮关菜单：光标回到输入框，接着打的字不会丢', async () => {
    await home()
    box().focus()
    await openMenu()
    expect(document.activeElement).not.toBe(box())
    fireEvent.mouseDown(button())
    fireEvent.click(button())
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(box())
  })

  it('点厂商名、说明小字：焦点留在菜单项上，点菜单项照常', async () => {
    await home()
    const menu = await openMenu()
    // fireEvent 返回 false 是默认动作（把焦点挪走）被拦下了
    expect(fireEvent.mouseDown(within(menu).getByText('Kimi'))).toBe(false)
    expect(fireEvent.mouseDown(menu.querySelector('.db-menu-note')!)).toBe(false)
    expect(fireEvent.mouseDown(within(menu).getByRole('menuitemradio', { name: 'Kimi K2' }))).toBe(true)
  })

  it('菜单开着时 dsh 断开：光标回到输入框', async () => {
    const models = await home()
    box().focus()
    await openMenu()
    act(() => {
      models.bridge.emit('app.status', status())
    })
    await settle()
    expect(document.querySelector('.db-model-btn')).toBeNull()
    expect(document.activeElement).toBe(box())
  })

  it('名字会被截断：悬停看得到全名；用账号登录的那一家和 dsh 里叫一样的名字', async () => {
    const models = await home({ talk: pickOf(K3, 'low') })
    models.catalog = { options: [{ ...FLASH, provider: 'deepseek-account', providerName: 'DeepSeek Account' }, K3], fallback: K3 }
    expect(button().title).toMatch(/^Kimi K3 · 低\n/)
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitemradio', { name: 'DeepSeek Flash' }).title).toBe('DeepSeek Flash')
    expect(lines(menu)).toContain('DeepSeek 账号')
  })

  it('跟着默认时也能只选强度；不认识的档位照 dsh 给的名字写，不和「自动」混在一起', async () => {
    const models = await home()
    models.catalog = { options: OPTIONS, fallback: ODD }
    await openMenu()
    press('ArrowRight')
    const sub = screen.getByRole('menu', { name: '推理强度' })
    expect(lines(sub)).toEqual(['*自动 | 不思考', '不思考', 'auto!', 'ultra!'])
    fireEvent.click(within(sub).getByRole('menuitemradio', { name: 'ultra!' }))
    await settle()
    expect(models.picked).toEqual([{ use: 'talk', pick: { model: null, effort: 'ultra' } }])
    expect(button().textContent).toBe('DeepSeek Odd · ultra!')
  })

  it('没有档位可选的模型：不写推理强度', async () => {
    await home({ talk: pickOf(K2) })
    expect(lines(await openMenu())[0]).toBe('跟着 dsh 的默认 | DeepSeek Flash')
  })

  it('选的那个用不了了：橙色写明白，悬停说怎么办，不替你换；重新选了就好', async () => {
    const models = await home({ talk: GONE })
    expect(button().textContent).toBe('Kimi Old 用不了了，选一个')
    expect(button().dataset.gone).toBe('')
    expect(button().title).toContain('Kimi Old 在 dsh 里已经用不了了')
    expect(models.picked).toEqual([])
    const menu = await openMenu()
    // 一个都没勾：不装作在用默认的
    expect(lines(menu).filter(line => line.startsWith('*'))).toEqual([])
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    await settle()
    expect(button().dataset.gone).toBeUndefined()
    expect(button().textContent).toBe('Kimi K3')
  })

  it('清单还没读到：写正在读，读到了自己补上，焦点不丢；关掉以后不会又弹出来', async () => {
    const models = await home()
    models.catalog = { options: null, fallback: null }
    vi.useFakeTimers()
    try {
      const menu = await openMenu()
      expect(lines(menu)).toEqual(['*跟着 dsh 的默认', '正在读 dsh 里的模型……', expect.stringContaining('下一句起用')])
      expect(document.activeElement?.textContent).toBe('跟着 dsh 的默认')
      models.catalog = { options: OPTIONS, fallback: FLASH }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100)
      })
      expect(lines(menu)).toContain('Kimi K3 | 关不掉思考')
      expect(menu.contains(document.activeElement)).toBe(true)
      press('Escape')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000)
      })
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('清单读不到、选了没存上：说一句，按钮不变', async () => {
    const models = await home()
    models.bridge.handle('models.list', () => fail('daybook/host/offline'))
    fireEvent.click(button())
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.querySelector('.db-toasts')?.textContent).toContain('dsh')
    models.bridge.handle('models.list', () => ok({ ...models.catalog, picks: models.picks })).handle('models.pick', () => fail('daybook/host/offline'))
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    await settle()
    expect(button().textContent).toBe('DeepSeek Flash')
  })

  it('dsh 没连上：不显示', async () => {
    const models = await home()
    act(() => {
      models.bridge.emit('app.status', status())
    })
    expect(document.querySelector('.db-tk-composer')).toBeTruthy()
    expect(document.querySelector('.db-model-btn')).toBeNull()
  })

  it('浮窗、小窗里都有；小窗只调白名单里的方法，窗口为菜单撑高，菜单关了缩回去', async () => {
    const models = new Models(main())
    const { controller } = await mountMain(models.bridge, { name: 'week' })
    fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ', metaKey: true })
    await tick()
    const float = document.querySelector<HTMLElement>('.db-tk-float')!
    fireEvent.mouseDown(within(await openMenu(float)).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    // 点的是菜单，不算点浮窗外面
    expect(document.querySelector('.db-tk-float')).toBeTruthy()
    controller.dispose()
    cleanup()

    const small = new Models(new FakeBridge('capture')
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('capture.state', () => ok(captureState()))
      .handle('capture.saveDraft', () => ok({}))
      .handle('sessions.current', () => ok(null))
      .handle('talk.list', () => ok([])))
    let tall = 130
    const heights = [
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => tall),
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(130),
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(312),
      vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 100, 106, 22)),
    ]
    await mountCapture(small.bridge)
    await tick()
    expect(button().textContent).toBe('DeepSeek Flash')
    const { resizeCapture } = small.bridge.window
    expect(resizeCapture).toHaveBeenLastCalledWith(130)
    await openMenu()
    expect(resizeCapture).toHaveBeenLastCalledWith(122 + 312 + 18)
    // 窗口撑高以后又量了一次：多出来的地方是给菜单的，不分给输入框，不然框沉到窗口底下
    tall = 452
    const more = (): string | undefined => document.querySelector<HTMLElement>('.db-tk-cap-in')?.style.getPropertyValue('--db-cap-more')
    press('ArrowRight')
    await settle()
    expect(more()).toBe('0px')
    press('Escape')
    press('Escape')
    await settle()
    expect(more()).toBe('0px')
    expect(resizeCapture).toHaveBeenLastCalledWith(130)
    expect(small.bridge.window.hideCapture).not.toHaveBeenCalled()
    for (const spy of heights) spy.mockRestore()
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    await settle()
    expect(button().textContent).toBe('Kimi K3')
    for (const call of small.bridge.calls) expect(CAPTURE_METHODS).toContain(call.method)
  })
})

describe('小窗', () => {
  const open = async (): Promise<Models> => {
    const models = new Models(new FakeBridge('capture')
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('capture.state', () => ok(captureState()))
      .handle('capture.saveDraft', () => ok({}))
      .handle('sessions.current', () => ok(null))
      .handle('talk.list', () => ok([]))
      .handle('talk.send', () => ok({ talkId: 'tlk_1' })))
    await mountCapture(models.bridge)
    await tick()
    return models
  }

  it('收起再呼出后光标在输入框、菜单还开着：Esc 先关菜单，再按才收窗口；说明浮层也一样', async () => {
    const models = await open()
    const { hideCapture } = models.bridge.window
    const popovers = [
      () => openMenu(),
      async () => {
        fireEvent.click(document.querySelector('.db-tk-scope')!)
        await settle()
      },
    ]
    for (const show of popovers) {
      await show()
      expect(document.querySelector('.db-popover')).toBeTruthy()
      // 窗口没有焦点时换焦点不发 focus、blur 事件
      const mute = (event: Event): void => { event.stopImmediatePropagation() }
      for (const type of ['focusin', 'focusout']) window.addEventListener(type, mute, true)
      box().focus()
      for (const type of ['focusin', 'focusout']) window.removeEventListener(type, mute, true)
      expect(document.querySelector('.db-popover')).toBeTruthy()
      press('Escape')
      await settle()
      expect(document.querySelector('.db-popover')).toBeNull()
      expect(document.activeElement).toBe(box())
      expect(hideCapture).not.toHaveBeenCalled()
    }
    press('Escape')
    await settle()
    expect(hideCapture).toHaveBeenCalledTimes(1)
  })

  it('菜单里停在另一个模型上按 ⌘↩：不发，关了菜单再按才发', async () => {
    const models = await open()
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    await openMenu()
    press('ArrowDown')
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', metaKey: true })
    await tick()
    expect(models.bridge.callsTo('talk.send')).toEqual([])
    press('Escape')
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', metaKey: true })
    await tick()
    expect(models.bridge.callsTo('talk.send')).toHaveLength(1)
  })
})

describe('说进已有的一段', () => {
  const stuck: Talk = {
    id: 'tlk_1', kind: 'say', date: '2026-11-11', startedAt: NOW, state: 'talking', messages: [{ id: 'm1', role: 'user', at: NOW, text: '明天三点改图' }],
    previews: [], live: false, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [],
    problem: { kind: 'failed', error: { code: 'daybook/llm/model-gone' } }, fresh: false, context: null,
  }

  it('因为模型用不了没发成：写清楚原因；重新选了再点「再试」就是用新的', async () => {
    const models = new Models(main(), { talk: GONE })
    models.bridge.handle('talk.list', () => ok([])).handle('talk.send', () => ok({ talkId: 'tlk_1' })).handle('talk.retry', () => ok({ talkId: 'tlk_1' }))
    await mountMain(models.bridge, { name: 'home' })
    await tick()
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await tick()
    act(() => {
      models.bridge.emit('talk.event', { talk: stuck })
    })
    await tick()
    expect(document.querySelector('.db-tk-line .db-tk-busy')?.textContent).toContain('选的模型在 dsh 里用不了了，请重新选一个')
    // 按钮还在，能看到什么也在
    expect(document.querySelector('.db-tk-composer-foot')?.textContent).toMatch(/^Kimi Old 用不了了，选一个能看到全部内容/)
    fireEvent.click(within(await openMenu()).getByRole('menuitemradio', { name: /^Kimi K3/ }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /^再试/ }))
    await tick()
    expect(models.bridge.callsTo('talk.retry')).toEqual([{ talkId: 'tlk_1' }])
    const order = models.bridge.calls.map(call => call.method)
    expect(order.lastIndexOf('models.pick')).toBeLessThan(order.indexOf('talk.retry'))
    expect(models.picks.talk).toEqual(pickOf(K3))
  })
})

describe('DeepSeek 账号和 DeepSeek API 的模型同名', () => {
  // 照 dsh 登记的顺序：密钥那家在前
  const API: ModelOption = { ...FLASH, provider: 'deepseek-official', providerName: 'DeepSeek API' }
  const ACCOUNT: ModelOption = { ...FLASH, provider: 'deepseek-account', providerName: 'DeepSeek Account' }
  const refused = (source?: ModelSource): Talk => ({
    id: 'tlk_1', kind: 'say', date: '2026-11-11', startedAt: NOW, state: 'talking', messages: [{ id: 'm1', role: 'user', at: NOW, text: '明天三点改图' }],
    previews: [], live: false, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [],
    problem: { kind: 'failed', error: { code: 'daybook/llm/auth' }, ...(source === undefined ? {} : { source }) }, fresh: false, context: null,
  })
  const both = async (picked: ModelPick, fallback: ModelOption = ACCOUNT): Promise<Models> => {
    const models = new Models(main(), { talk: picked })
    models.catalog = { options: [API, K3, ACCOUNT], fallback }
    models.bridge.handle('talk.list', () => ok([])).handle('talk.send', () => ok({ talkId: 'tlk_1' })).handle('talk.retry', () => ok({ talkId: 'tlk_1' }))
    await mountMain(models.bridge, { name: 'home' })
    await tick()
    return models
  }
  const say = async (models: Models, talk: Talk): Promise<string> => {
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await tick()
    act(() => {
      models.bridge.emit('talk.event', { talk })
    })
    await tick()
    return document.querySelector('.db-tk-line .db-tk-busy')?.textContent ?? ''
  }

  it('按钮和菜单都写明是哪一家，账号排在最前', async () => {
    await both(pickOf(API, 'low'))
    expect(button().textContent).toBe('DeepSeek Flash · API · 低')
    expect(lines(await openMenu())).toEqual([
      '推理强度 | 低', '-', '跟着 dsh 的默认 | DeepSeek Flash · 账号',
      'DeepSeek 账号', 'DeepSeek Flash', 'DeepSeek API', '*DeepSeek Flash', 'Kimi', 'Kimi K3 | 关不掉思考',
      '下一句起用。你说的话和它读到的日程、任务会发给选中的这一家。',
    ])
  })

  it('同名的两项念出来和悬停都带上是哪一家；没有同名的照旧', async () => {
    await both(NO_PICK)
    const items = within(await openMenu()).getAllByRole('menuitemradio').slice(1)
    expect(items.map(item => item.getAttribute('aria-label') ?? item.textContent)).toEqual(['DeepSeek Flash · 账号', 'DeepSeek Flash · API', 'Kimi K3关不掉思考'])
    expect(items[0]?.getAttribute('title')).toBe('DeepSeek Flash · 账号')
  })

  it('选的那家不认密钥：说清是哪一家；点「改用」换成 dsh 的默认再说一遍，强度留着', async () => {
    const models = await both(pickOf(API, 'low'))
    const line = await say(models, refused({ provider: 'deepseek-official', providerName: 'DeepSeek API' }))
    expect(line).toMatch(/^DeepSeek API：没有通过验证，密钥或登录可能失效了改用 DeepSeek Flash · 账号再试/)
    expect(line).not.toContain('打开 dsh')
    fireEvent.click(screen.getByRole('button', { name: '改用 DeepSeek Flash · 账号' }))
    await tick()
    expect(models.picks.talk).toEqual({ model: null, effort: 'low' })
    expect(models.bridge.callsTo('talk.retry')).toEqual([{ talkId: 'tlk_1' }])
    expect(button().textContent).toBe('DeepSeek Flash · 账号 · 低')
  })

  it('没换成就不再说一遍', async () => {
    const models = await both(pickOf(API))
    models.bridge.handle('models.pick', () => fail('daybook/internal'))
    await say(models, refused({ provider: 'deepseek-official', providerName: 'DeepSeek API' }))
    fireEvent.click(screen.getByRole('button', { name: '改用 DeepSeek Flash · 账号' }))
    await tick()
    expect(models.bridge.callsTo('talk.retry')).toEqual([])
  })

  it('不认的就是 dsh 的默认：不劝用户换到同一家，给「打开 dsh」', async () => {
    const line = await say(await both(NO_PICK), refused({ provider: 'deepseek-account', providerName: 'DeepSeek Account' }))
    expect(line).toMatch(/^DeepSeek 账号：没有通过验证，密钥或登录可能失效了再试.*打开 dsh$/)
    cleanup()
    // 失败之后用户已经自己换到了 Kimi，默认仍是刚才不认的那家
    const later = await say(await both(pickOf(K3)), refused({ provider: 'deepseek-account', providerName: 'DeepSeek Account' }))
    expect(later).not.toContain('改用')
  })

  it('不知道发给了哪一家（升级前留下的），或者只知道 dsh 里的 ID：还是原来那句', async () => {
    expect(await say(await both(NO_PICK), refused())).toMatch(/^模型服务鉴权失败，请检查 dsh 里的模型配置/)
    cleanup()
    const line = await say(await both(pickOf(API)), refused({ provider: 'deepseek-official', providerName: 'deepseek-official' }))
    expect(line).toMatch(/^模型服务鉴权失败，请检查 dsh 里的模型配置改用 DeepSeek Flash · 账号/)
  })
})

describe('复盘和规划', () => {
  const review = async (models: Models): Promise<HTMLElement> => {
    models.bridge
      .handle('reviews.list', () => ok([]))
      .handle('materials.preview', () => ok(preview({ scopeLabel: '方案验证' })))
      .handle('reviews.generate', () => ok({ jobId: 'job-1' }))
    await mountMain(models.bridge, { name: 'reviews' })
    fireEvent.click(screen.getAllByRole('button', { name: '新建复盘' })[0]!)
    await settle()
    return screen.getByRole('dialog', { name: '新建复盘' })
  }

  it('复盘抽屉：接在「将发送到」后面，记在复盘和规划那一份；Esc 只关菜单，焦点回按钮', async () => {
    const models = new Models(main(), { talk: pickOf(K3) })
    const dialog = await review(models)
    expect(dialog.querySelector('.db-coach-target')?.textContent).toBe('将发送到：web ·DeepSeek Flash')
    button(dialog).focus()
    const menu = await openMenu(dialog)
    expect(dialog.contains(menu)).toBe(true)
    // 「关不掉思考」只在说话时提醒
    expect(lines(menu)).toContain('Kimi K3')
    expect(lines(menu).at(-1)).toBe('复盘和规划都用这个。要发送的材料会发给选中的这一家。')
    press('ArrowRight')
    expect(lines(screen.getByRole('menu', { name: '推理强度' }))[0]).toBe('*自动 | 按 dsh 里的设置')
    press('Escape')
    press('Escape')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: '新建复盘' })).toBe(dialog)
    expect(document.activeElement).toBe(button(dialog))
    fireEvent.click(within(await openMenu(dialog)).getByRole('menuitemradio', { name: 'Kimi K2' }))
    await settle()
    expect(models.picked).toEqual([{ use: 'gen', pick: pickOf(K2) }])
    expect(button(dialog).textContent).toBe('Kimi K2')
  })

  it('复盘里另选了模型：自动写的是按模型选，不再说按 dsh 里的设置', async () => {
    const dialog = await review(new Models(main(), { gen: pickOf(K3) }))
    await openMenu(dialog)
    press('ArrowRight')
    expect(lines(screen.getByRole('menu', { name: '推理强度' }))[0]).toBe('*自动 | 按模型选一档')
  })

  it('第一次使用的说明写真会用的那个，在说明那一屏也能换', async () => {
    const models = new Models(main().handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: false }))), { gen: pickOf(K3) })
    const dialog = await review(models)
    fireEvent.click(within(dialog).getByRole('combobox', { name: '项目' }))
    fireEvent.click(screen.getByRole('option', { name: '方案验证' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const notice = within(dialog).getByRole('region', { name: '第一次使用 AI 功能' })
    expect(notice.textContent).toContain('web · Kimi K3')
    expect(notice.textContent).not.toContain('DeepSeek')
    fireEvent.click(within(await openMenu(dialog)).getByRole('menuitemradio', { name: 'DeepSeek Flash' }))
    await settle()
    expect(within(dialog).getByRole('region', { name: '第一次使用 AI 功能' }).textContent).toContain('web · DeepSeek Flash')
    expect(models.bridge.callsTo('reviews.generate')).toEqual([])
  })

  it('规划的发送条：还不能发、只写着原因时，按钮也在、也能选', async () => {
    const models = new Models(main().handle('plans.list', () => ok([])).handle('plans.preview', () => ok(preview())), { gen: GONE })
    await mountMain(models.bridge, { name: 'plan' })
    const bar = document.querySelector<HTMLElement>('.db-plan-bar')!
    expect(bar.querySelector('.db-plan-status')?.textContent).toBe('请先给出可用时间：至少为一天填一段。')
    expect(button(bar).textContent).toBe('Kimi Old 用不了了，选一个')
    fireEvent.click(within(await openMenu(bar)).getByRole('menuitemradio', { name: 'Kimi K3' }))
    await settle()
    expect(models.picked).toEqual([{ use: 'gen', pick: pickOf(K3) }])
    act(() => {
      models.bridge.emit('app.status', status())
    })
    expect(document.querySelector('.db-model-btn')).toBeNull()
  })

  it('修改要求再生成的表单里也有；菜单里按 Esc 不关表单', async () => {
    const models = new Models(main().handle('plans.list', () => ok([])).handle('plans.get', () => ok(planDetail())).handle('plans.preview', () => ok(preview())))
    await mountMain(models.bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    const bar = document.querySelector<HTMLElement>('.db-plan-revise-bar')!
    await openMenu(bar)
    press('Escape')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('textbox', { name: '修改要求' })).toBeTruthy()
    fireEvent.click(within(await openMenu(bar)).getByRole('menuitemradio', { name: 'Kimi K3' }))
    await settle()
    expect(button(bar).textContent).toBe('Kimi K3')
  })
})

describe('第一次说给 Agent 之前的说明', () => {
  it('主窗口和小窗都写说话用的那个，不是 dsh 的默认', async () => {
    const models = new Models(main().handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: false }))), { talk: pickOf(K3) })
    await mountMain(models.bridge, { name: 'home' })
    await tick()
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await tick()
    expect(screen.getByRole('alertdialog').textContent).toContain('web · Kimi K3')
    disposeControllers()
    cleanup()

    const small = new Models(new FakeBridge('capture')
      .handle('prefs.get', () => ok(prefs()))
      .handle('capture.state', () => ok(captureState()))
      .handle('capture.saveDraft', () => ok({}))
      .handle('talk.list', () => ok([])), { talk: pickOf(K3) })
    await mountCapture(small.bridge)
    await tick()
    fireEvent.change(box(), { target: { value: '明天三点改图' } })
    fireEvent.keyDown(box(), { key: 'Enter', metaKey: true })
    await tick()
    expect(screen.getByRole('region', { name: '第一次使用 AI 功能' }).textContent).toContain('web · Kimi K3')
  })
})
