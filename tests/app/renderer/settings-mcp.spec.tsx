// @vitest-environment jsdom
// 设置页「外部 Agent（MCP）」分区（V0.1.4 design-spec 8、9）：开关与监听状态、端口、写入方式和可见内容（切到放宽的那一档要先确认）、
// 各 Agent 的接入片段（口令默认遮住、复制的是完整口令）、重新生成口令（二次确认）。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { McpInfo } from '../../../src/shared/app-api.ts'
import type { McpPrefs, Prefs } from '../../../src/shared/types.ts'
import {
  disposeControllers, fail, installDomStubs, mainBridge, mountMain, ok, prefs, settle, trapUnhandled, type FakeBridge,
} from './helpers.tsx'

let checkUnhandled: () => void
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>

beforeAll(() => {
  installDomStubs()
})

beforeEach(() => {
  checkUnhandled = trapUnhandled()
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

afterEach(() => {
  cleanup()
  disposeControllers()
  checkUnhandled()
})

const TOKEN = 'c0ffee'.repeat(10) + 'abcd'
const NEW_TOKEN = '0123456789abcdef'.repeat(4)

interface McpBridge {
  bridge: FakeBridge
  /** 主进程现在认的口令和监听结果（测试里可以改）。 */
  state: { token: string; status: McpInfo['status'] }
}

function mcpBridge(initial: Partial<McpPrefs> = {}): McpBridge {
  let current: Prefs = prefs({ mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm', ...initial } })
  const state: McpBridge['state'] = { token: TOKEN, status: 'listening' }
  // 和主进程一致（mcp-wiring.ts）：开关关着时不给口令，打开后才生成。
  const info = (): McpInfo => ({ ...current.mcp, status: current.mcp.enabled ? state.status : 'off', token: current.mcp.enabled ? state.token : '' })
  const bridge = mainBridge()
    .handle('prefs.get', () => ok(current))
    .handle('prefs.update', ({ patch }) => {
      current = { ...current, ...patch }
      return ok({ prefs: current, shortcuts: [], saved: true })
    })
    .handle('mcp.info', () => ok(info()))
    .handle('mcp.rotateToken', () => {
      state.token = NEW_TOKEN
      return ok(info())
    })
  return { bridge, state }
}

function group(): HTMLElement {
  const section = document.querySelector<HTMLElement>('[data-group="mcp"]')
  if (section === null) throw new Error('没有外部 Agent 分区')
  return section
}

function codeBoxes(): string[] {
  return [...group().querySelectorAll('.db-mcp-code')].map(box => box.textContent ?? '')
}

describe('外部 Agent（MCP）分区：开关、状态、端口', () => {
  it('默认关闭：开关未打开，状态写已关闭；没有口令就没有片段，接入方式下面说明要先打开开关', async () => {
    await mountMain(mcpBridge().bridge, { name: 'settings' })
    expect(within(group()).getByRole('heading', { name: '外部 Agent（MCP）' })).toBeTruthy()
    expect(within(group()).getByRole<HTMLInputElement>('switch', { name: '允许本机 Agent 通过 MCP 连接' }).checked).toBe(false)
    expect(within(group()).getByText('已关闭')).toBeTruthy()
    expect(codeBoxes()).toHaveLength(0)
    expect(within(group()).getByText('打开上面的开关后生成口令，并显示接入片段。')).toBeTruthy()
  })

  it('打开开关：偏好里 mcp 四项给齐，读到监听结果后状态写正在监听 127.0.0.1:端口', async () => {
    const { bridge } = mcpBridge()
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('switch', { name: '允许本机 Agent 通过 MCP 连接' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { mcp: { enabled: true, port: 39217, visibility: 'basic', writeMode: 'confirm' } } }])
    expect(bridge.callsTo('mcp.info').length).toBeGreaterThanOrEqual(2)
    expect(within(group()).getByText('正在监听 127.0.0.1:39217')).toBeTruthy()
  })

  it('端口被占用时状态提示换端口并重新生成口令', async () => {
    const { bridge, state } = mcpBridge({ enabled: true })
    state.status = 'port-in-use'
    await mountMain(bridge, { name: 'settings' })
    expect(within(group()).getByText('端口被占用，请换一个端口并重新生成口令')).toBeTruthy()
  })

  it('端口：不是 1024 到 65535 的整数时说明原因、不保存；改成合法的端口后保存并提示更新各 Agent 的配置', async () => {
    const { bridge, state } = mcpBridge({ enabled: true })
    const { controller } = await mountMain(bridge, { name: 'settings' })
    const port = within(group()).getByRole<HTMLInputElement>('spinbutton', { name: '端口' })
    expect(port.value).toBe('39217')
    fireEvent.change(port, { target: { value: '80' } })
    fireEvent.blur(port)
    expect(within(group()).getByRole('alert').textContent).toBe('端口要是 1024 到 65535 之间的整数')
    expect(port.getAttribute('aria-invalid')).toBe('true')
    expect(bridge.callsTo('prefs.update')).toEqual([])
    fireEvent.change(port, { target: { value: '40000' } })
    fireEvent.keyDown(port, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { mcp: { enabled: true, port: 40000, visibility: 'basic', writeMode: 'confirm' } } }])
    expect(within(group()).queryByRole('alert')).toBeNull()
    expect(controller.state.toasts.map(toast => toast.text)).toContain('端口已改为 40000，请更新各 Agent 的配置')
    // 片段里的端口跟着变
    expect(codeBoxes().join('\n')).toContain('127.0.0.1:40000/mcp/claude-code')
    expect(state.status).toBe('listening')
  })

  it('端口没改动时失焦不写盘', async () => {
    const { bridge } = mcpBridge()
    await mountMain(bridge, { name: 'settings' })
    fireEvent.blur(within(group()).getByRole('spinbutton', { name: '端口' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([])
  })
})

describe('外部 Agent（MCP）分区：写入方式与可见内容', () => {
  it('写入方式切到直接生效：先弹确认，取消不改；确认后写入偏好；切回先确认不再弹框', async () => {
    const { bridge } = mcpBridge()
    await mountMain(bridge, { name: 'settings' })
    const radios = within(group()).getByRole('radiogroup', { name: 'Agent 的写入' })
    expect(within(radios).getByRole('radio', { name: '先确认' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(radios).getByRole('radio', { name: '直接生效' }))
    await settle()
    let dialog = screen.getByRole('alertdialog', { name: '改为直接生效？' })
    expect(dialog.textContent).toContain('没有一键撤销')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([])
    expect(within(radios).getByRole('radio', { name: '先确认' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(within(radios).getByRole('radio', { name: '直接生效' }))
    await settle()
    dialog = screen.getByRole('alertdialog', { name: '改为直接生效？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '改为直接生效' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'direct' } } }])
    expect(within(radios).getByRole('radio', { name: '直接生效' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(within(radios).getByRole('radio', { name: '先确认' }))
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' } } })
  })

  it('可见内容切到全部内容：确认框写明内容会发给模型服务、删除不会同步；确认后才保存，切回标题与日程不弹框', async () => {
    const { bridge } = mcpBridge()
    await mountMain(bridge, { name: 'settings' })
    const radios = within(group()).getByRole('radiogroup', { name: 'Agent 能看到的内容' })
    fireEvent.click(within(radios).getByRole('radio', { name: '全部内容' }))
    await settle()
    const dialog = screen.getByRole('alertdialog', { name: '让 Agent 看到全部内容？' })
    expect(dialog.textContent).toContain('可能在云端')
    expect(dialog.textContent).toContain('不会同步删掉这些副本')
    expect(dialog.textContent).toContain('还能直接读数据库文件')
    expect(bridge.callsTo('prefs.update')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: '允许看到全部内容' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { mcp: { enabled: false, port: 39217, visibility: 'full', writeMode: 'confirm' } } }])

    fireEvent.click(within(radios).getByRole('radio', { name: '标题与日程' }))
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(bridge.callsTo('prefs.update').at(-1)).toEqual({ patch: { mcp: { enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm' } } })
  })

  it('偏好写入失败：开关和单选保持原值', async () => {
    const { bridge } = mcpBridge()
    bridge.handle('prefs.update', () => fail('daybook/prefs/write-failed'))
    await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('switch', { name: '允许本机 Agent 通过 MCP 连接' }))
    await settle()
    expect(within(group()).getByRole<HTMLInputElement>('switch', { name: '允许本机 Agent 通过 MCP 连接' }).checked).toBe(false)
  })
})

describe('外部 Agent（MCP）分区：接入片段与口令', () => {
  it('口令默认遮住；复制的是完整口令；显示口令后代码框里是完整口令', async () => {
    await mountMain(mcpBridge({ enabled: true }).bridge, { name: 'settings' })
    // Claude Code 有命令和 JSON 两段
    expect(codeBoxes()).toHaveLength(2)
    for (const text of codeBoxes()) {
      expect(text).toContain('••••••••')
      expect(text).not.toContain(TOKEN)
    }
    expect(codeBoxes()[0]).toBe('claude mcp add --scope user --transport http daybook http://127.0.0.1:39217/mcp/claude-code --header "Authorization: Bearer ••••••••"')
    fireEvent.click(within(group()).getByRole('button', { name: '复制命令' }))
    await settle()
    expect(writeText).toHaveBeenCalledWith(`claude mcp add --scope user --transport http daybook http://127.0.0.1:39217/mcp/claude-code --header "Authorization: Bearer ${TOKEN}"`)
    fireEvent.click(within(group()).getByRole('button', { name: '复制JSON' }))
    await settle()
    expect(writeText).toHaveBeenLastCalledWith(`{ "type": "http", "url": "http://127.0.0.1:39217/mcp/claude-code", "headers": { "Authorization": "Bearer ${TOKEN}" } }`)

    const toggle = within(group()).getByRole('button', { name: '显示口令' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(codeBoxes()[0]).toContain(TOKEN)
    expect(within(group()).getByRole('button', { name: '隐藏口令' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(within(group()).getByRole('button', { name: '隐藏口令' }))
    expect(codeBoxes()[0]).not.toContain(TOKEN)
  })

  it('复制成功时提示已复制；剪贴板被拒时退到兜底写法，仍失败则提示手动复制', async () => {
    const { controller } = await mountMain(mcpBridge({ enabled: true }).bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('button', { name: '复制命令' }))
    await settle()
    expect(controller.state.toasts.map(toast => toast.text)).toContain('已复制')
    // jsdom 没有 execCommand：被拒后兜底写法同样失败
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(within(group()).getByRole('button', { name: '复制JSON' }))
    await settle()
    expect(controller.state.toasts.at(-1)).toMatchObject({ text: '没能写入剪贴板，请手动选中内容复制', tone: 'error' })
  })

  it('选 Agent：Codex 是 config.toml 的 TOML，Kimi 等是 mcpServers JSON，路径最后一段跟着 Agent 变', async () => {
    await mountMain(mcpBridge({ enabled: true }).bridge, { name: 'settings' })
    const select = within(group()).getByRole('combobox', { name: '接入方式' })
    expect(select.textContent).toBe('Claude Code')
    fireEvent.click(select)
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Claude Code', 'Codex', 'Kimi Code CLI', 'WorkBuddy', '其他'])
    fireEvent.click(screen.getByRole('option', { name: 'Codex' }))
    expect(codeBoxes()).toEqual(['[mcp_servers.daybook]\nurl = "http://127.0.0.1:39217/mcp/codex"\nhttp_headers = { "Authorization" = "Bearer ••••••••" }'])
    expect(within(group()).getByText(/~\/\.codex\/config\.toml.*改完后重启 Codex 才生效/)).toBeTruthy()
    fireEvent.click(within(group()).getByRole('button', { name: '复制TOML' }))
    await settle()
    expect(writeText.mock.calls.at(-1)?.[0]).toContain(`Bearer ${TOKEN}`)

    fireEvent.click(within(group()).getByRole('combobox', { name: '接入方式' }))
    fireEvent.click(screen.getByRole('option', { name: 'WorkBuddy' }))
    expect(codeBoxes()[0]).toContain('"mcpServers"')
    expect(codeBoxes()[0]).toContain('"type": "http"')
    expect(codeBoxes()[0]).toContain('/mcp/workbuddy')
    expect(within(group()).getByText(/按提示操作。这个写法没有实测过。/)).toBeTruthy()

    fireEvent.click(within(group()).getByRole('combobox', { name: '接入方式' }))
    fireEvent.click(screen.getByRole('option', { name: 'Kimi Code CLI' }))
    expect(codeBoxes()[0]).not.toContain('"type"')
    expect(within(group()).getByText(/只对新开的会话生效。.*"bearerTokenEnvVar"/)).toBeTruthy()

    fireEvent.click(within(group()).getByRole('combobox', { name: '接入方式' }))
    fireEvent.click(screen.getByRole('option', { name: '其他' }))
    expect(codeBoxes()[0]).not.toContain('"type"')
    expect(within(group()).getByText(/VS Code 的 mcp\.json 要把最外层的 mcpServers 改成 servers/)).toBeTruthy()

    fireEvent.click(within(group()).getByRole('combobox', { name: '接入方式' }))
    fireEvent.click(screen.getByRole('option', { name: 'Claude Code' }))
    expect(within(group()).getByText(/claude mcp add-json daybook '<JSON>' --scope user/)).toBeTruthy()
  })

  it('片段下方写明含口令不要提交，建议把读正文的工具设为每次询问', async () => {
    await mountMain(mcpBridge({ enabled: true }).bridge, { name: 'settings' })
    expect(within(group()).getByText('片段里含口令，不要提交到 dotfiles 仓库；口令泄露后点「重新生成口令」。')).toBeTruthy()
    expect(within(group()).getByText('建议在 Agent 里把能读取正文的工具设为「每次询问」。')).toBeTruthy()
  })

  it('重新生成口令：先确认，取消不调用；确认后调用 mcp.rotateToken，片段和复制内容换成新口令', async () => {
    const { bridge } = mcpBridge({ enabled: true })
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('button', { name: '重新生成…' }))
    await settle()
    let dialog = screen.getByRole('alertdialog', { name: '重新生成口令？' })
    expect(dialog.textContent).toContain('旧口令马上失效')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('mcp.rotateToken')).toEqual([])

    fireEvent.click(within(group()).getByRole('button', { name: '重新生成…' }))
    await settle()
    dialog = screen.getByRole('alertdialog', { name: '重新生成口令？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '重新生成' }))
    await settle()
    expect(bridge.callsTo('mcp.rotateToken')).toHaveLength(1)
    expect(controller.state.toasts.map(toast => toast.text)).toContain('口令已重新生成，请更新各 Agent 的配置')
    fireEvent.click(within(group()).getByRole('button', { name: '显示口令' }))
    expect(codeBoxes()[0]).toContain(NEW_TOKEN)
    expect(codeBoxes()[0]).not.toContain(TOKEN)
    fireEvent.click(within(group()).getByRole('button', { name: '复制命令' }))
    await settle()
    expect(writeText.mock.calls.at(-1)?.[0]).toContain(`Bearer ${NEW_TOKEN}`)
  })

  it('重新生成口令失败：提示原因，仍显示旧口令的片段', async () => {
    const { bridge } = mcpBridge({ enabled: true })
    bridge.handle('mcp.rotateToken', () => fail('daybook/db/write-failed'))
    const { controller } = await mountMain(bridge, { name: 'settings' })
    fireEvent.click(within(group()).getByRole('button', { name: '重新生成…' }))
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '重新生成口令？' })).getByRole('button', { name: '重新生成' }))
    await settle()
    expect(controller.state.toasts.at(-1)?.tone).toBe('error')
    fireEvent.click(within(group()).getByRole('button', { name: '显示口令' }))
    expect(codeBoxes()[0]).toContain(TOKEN)
  })

  it('读不到口令（mcp.info 失败）：写加载失败并能重试，没有代码框', async () => {
    const { bridge } = mcpBridge({ enabled: true })
    bridge.handle('mcp.info', () => fail('daybook/internal'))
    await mountMain(bridge, { name: 'settings' })
    expect(codeBoxes()).toEqual([])
    expect(within(group()).getByText(/加载失败/)).toBeTruthy()
    bridge.handle('mcp.info', () => ok({ enabled: false, port: 39217, visibility: 'basic', writeMode: 'confirm', status: 'off', token: TOKEN }))
    fireEvent.click(within(group()).getByRole('button', { name: '重试' }))
    await settle()
    expect(codeBoxes()).toHaveLength(2)
  })

  it('AI 分区的说明里提到外部 Agent 另走 MCP', async () => {
    await mountMain(mcpBridge().bridge, { name: 'settings' })
    expect(screen.getByText(/外部 Agent 另走 MCP/)).toBeTruthy()
  })
})
