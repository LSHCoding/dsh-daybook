// 菜单栏图标和菜单的模型（design-spec 9.3，需求 A-04、N-08）。
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { attentionReasons, buildTrayModel, formatClock, trayIconFile, type TrayInput, type TrayItem } from '../../../src/app/main/tray-model.ts'

const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'assets', 'tray')

function input(overrides: Partial<TrayInput> = {}): TrayInput {
  return {
    locale: 'zh',
    platform: 'darwin',
    shortcuts: [
      { command: 'capture', accelerator: 'Control+Alt+N', registered: true },
      { command: 'main', accelerator: 'Control+Alt+M', registered: true },
    ],
    accelerators: { capture: 'Control+Alt+N', main: 'Control+Alt+M' },
    session: null,
    connection: 'connected',
    connectionError: null,
    updateAvailable: false,
    pendingProposals: 0,
    dataError: null,
    permissionsProblem: false,
    discoveryProblem: false,
    rendererProblem: false,
    ...overrides,
  }
}

function labels(items: TrayItem[]): string[] {
  return items.map((item) => {
    switch (item.kind) {
      case 'separator':
        return '---'
      case 'status':
        return `(${item.label})`
      case 'action':
        return item.label
      case 'submenu':
        return `${item.label} > ${labels(item.items).join(' | ')}`
    }
  })
}

describe('buildTrayModel', () => {
  it('空闲：菜单项按 9.3 的顺序，快速记录和主窗口旁显示快捷键；「待确认的行动建议」没有建议时也在（不带数量）', () => {
    const model = buildTrayModel(input())
    expect(model.icon).toBe('idle')
    expect(model.attention).toBe(false)
    expect(model.tooltip).toBe('daybook')
    expect(labels(model.items)).toEqual([
      '快速记录', '打开主窗口', '---', '(没有进行中的专注)', '待确认的行动建议', '---', '打开 dsh', '设置…', '重启小窗', '退出',
    ])
    expect(model.items[0]).toMatchObject({ kind: 'action', action: 'capture', accelerator: 'Control+Alt+N' })
    expect(model.items[1]).toMatchObject({ kind: 'action', action: 'open-main', accelerator: 'Control+Alt+M' })
    expect(model.items[4]).toEqual({ kind: 'action', action: 'proposals', label: '待确认的行动建议', accelerator: null })
    expect(labels(buildTrayModel(input({ locale: 'en' })).items)).toContain('Suggestions to confirm')
  })

  it('计时中：实心圆，「当前会话：任务名 · 00:42」，子项暂停、结束', () => {
    const model = buildTrayModel(input({ session: { taskTitle: '实现最小对照', status: 'running', durationMs: 42 * 60_000, pending: false } }))
    expect(model.icon).toBe('running')
    expect(model.tooltip).toBe('daybook · 计时中')
    const item = model.items.find(entry => entry.kind === 'submenu')
    expect(item).toBeDefined()
    expect(labels([item as TrayItem])).toEqual(['当前专注：实现最小对照 · 00:42 > 暂停 | 结束'])
  })

  it('暂停中：子项继续、结束', () => {
    const model = buildTrayModel(input({ locale: 'en', session: { taskTitle: 'Draft', status: 'paused', durationMs: 65 * 60_000, pending: false } }))
    expect(model.icon).toBe('paused')
    expect(labels(model.items)).toContain('Paused: Draft · 01:05 > Resume | End')
  })

  it('待核对：按暂停显示并标「需要注意」，菜单项打开核对对话框', () => {
    const model = buildTrayModel(input({ session: { taskTitle: '实现最小对照', status: 'running', durationMs: 0, pending: true } }))
    expect(model.icon).toBe('paused')
    expect(model.attention).toBe(true)
    expect(model.tooltip).toBe('daybook · 需要注意')
    expect(model.items[0]).toEqual({ kind: 'status', label: '有专注需要核对' })
    expect(model.items).toContainEqual({ kind: 'action', action: 'session-reconcile', label: '需要核对：实现最小对照', accelerator: null })
  })

  it('连接异常才算需要注意，dsh 未运行（正常离开）不算', () => {
    expect(buildTrayModel(input({ connection: 'offline' })).attention).toBe(false)
    const error = buildTrayModel(input({ connection: 'error', connectionError: { code: 'daybook/channel/protocol-mismatch' } }))
    expect(error.attention).toBe(true)
    expect(error.items[0]).toEqual({ kind: 'status', label: '与 dsh 的连接异常：小程序与 dsh 插件的版本不兼容' })
  })

  it('快捷键没登记上、退回旧组合、可能和系统快捷键冲突都写明原因', () => {
    const reasons = attentionReasons(input({
      shortcuts: [
        { command: 'capture', accelerator: 'Control+Alt+N', registered: true, error: { code: 'daybook/shortcut/taken', detail: 'Control+Alt+K' } },
        { command: 'main', accelerator: 'Command+Space', registered: true, warning: { code: 'daybook/shortcut/system-conflict', detail: 'Spotlight' } },
      ],
    }))
    expect(reasons).toEqual(['快捷键 ⌃⌥K 没有注册成功', '快捷键 ⌘Space 可能与系统快捷键冲突'])
    expect(attentionReasons(input({ shortcuts: [{ command: 'capture', accelerator: 'Control+Alt+N', registered: false, error: { code: 'daybook/shortcut/taken' } }] })))
      .toEqual(['快捷键 ⌃⌥N 没有注册成功'])
    // 清空了快捷键不是问题。
    expect(attentionReasons(input({ shortcuts: [{ command: 'capture', accelerator: '', registered: false }] }))).toEqual([])
  })

  it('有新版本、待确认的建议、数据文件打不开、权限、发现文件、界面出错都进「需要注意」', () => {
    const model = buildTrayModel(input({
      updateAvailable: true,
      pendingProposals: 3,
      dataError: { code: 'daybook/db/too-new' },
      permissionsProblem: true,
      discoveryProblem: true,
      rendererProblem: true,
    }))
    expect(model.attention).toBe(true)
    const separator = model.items.findIndex(item => item.kind === 'separator')
    expect(model.items.slice(0, separator).map(item => (item as { label: string }).label)).toEqual([
      '有新版本，重启小窗以更新',
      '3 条行动建议待确认',
      '数据文件来自更新版本的 daybook，当前版本不能打开',
      '数据目录的权限没能收紧',
      'dsh 暂时找不到小程序：连接信息没能写出',
      '窗口界面出错，下次打开时重新载入',
    ])
    expect(model.items).toContainEqual({ kind: 'action', action: 'proposals', label: '待确认的行动建议（3）', accelerator: null })
  })

  it('数据文件打不开的原因只写一遍；英文数量为 1 时用单数', () => {
    const zh = attentionReasons(input({ dataError: { code: 'daybook/db/unavailable', detail: 'malformed' } }))
    expect(zh).toEqual(['数据文件无法打开'])
    const en = attentionReasons(input({ locale: 'en', dataError: { code: 'daybook/db/unavailable' }, pendingProposals: 1 }))
    expect(en).toEqual(['1 suggestion to confirm', 'The data file cannot be opened'])
    expect(attentionReasons(input({ locale: 'en', pendingProposals: 2 }))).toEqual(['2 suggestions to confirm'])
  })
})

describe('formatClock 与图标文件', () => {
  it('时:分', () => {
    expect(formatClock(0)).toBe('00:00')
    expect(formatClock(42 * 60_000 + 59_000)).toBe('00:42')
    expect(formatClock(125 * 60 * 60_000)).toBe('125:00')
  })

  it('macOS 用模板图；每种状态的图都在 assets/tray/ 里', () => {
    expect(trayIconFile('running', true, 'darwin')).toBe('tray-running-attentionTemplate.png')
    expect(trayIconFile('idle', false, 'win32')).toBe('tray-idle.png')
    for (const icon of ['idle', 'running', 'paused'] as const) {
      for (const attention of [false, true]) {
        for (const platform of ['darwin', 'linux']) expect(existsSync(join(ASSETS, trayIconFile(icon, attention, platform)))).toBe(true)
      }
    }
  })
})
