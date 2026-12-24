// @vitest-environment jsdom
// 2026-12-21 审查里上一轮没补完的几处（#83、#88、#124）：专注记录按日截取跨午夜的会话、
// 对话记录页删除记录后的焦点落点、任务和项目表单里 aria-keyshortcuts 按平台写。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, block, calendarBlock, disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, prefs, session,
  settle, trapUnhandled,
} from './helpers.tsx'
import { CONVERSATION_ID, conversationDetail, onlineStatus, TASK_ID } from './ai-fixtures.ts'
import type { FocusHistoryItem } from '../../../src/shared/types.ts'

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
  vi.restoreAllMocks()
  checkUnhandled()
})

function historyItem(
  id: string, startedAt: number, endedAt: number, durationMs: number, extra: Partial<FocusHistoryItem> = {},
): FocusHistoryItem {
  return {
    id, startedAt, endedAt, durationMs, status: 'ended', taskId: null, taskTitle: null, blockId: null, focusTitle: null,
    reconcilePending: false, ...extra,
  }
}

describe('#83 专注记录按日截取跨午夜的会话', () => {
  it('跨午夜的一段在两天的组里各出现一次，时长只算落在那天里的部分', async () => {
    const MIN = 60_000
    const crossing = historyItem('wss_cross', at('2026-11-10', '23:00'), at('2026-11-11', '01:00'), 120 * MIN, {
      days: [{ date: '2026-11-10', durationMs: 60 * MIN }, { date: '2026-11-11', durationMs: 60 * MIN }],
    })
    const today = historyItem('wss_today', at('2026-11-11', '09:00'), at('2026-11-11', '09:30'), 30 * MIN)
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok({ today: { count: 2, durationMs: 90 * MIN }, total: { count: 2, durationMs: 150 * MIN } }))
      .handle('focus.history', () => ok({ items: [today, crossing], next: null }))
    await mountMain(bridge, { name: 'focus' })
    const days = [...document.querySelectorAll<HTMLElement>('.db-log-day')]
    expect(days.length).toBe(2)
    // 今天：次数和时长和左边「今天」统计一致
    expect(days[0]?.querySelector('.db-section-meta')?.textContent).toBe('1 小时 30 分 · 2 次')
    expect(days[1]?.querySelector('.db-section-meta')?.textContent).toBe('1 小时 · 1 次')
    // 每一行显示落在那天里的时长，不是整段的 2 小时
    expect(days[1]?.querySelector('.db-log-dur')?.textContent).toBe('1 小时')
    // 同一段的两行不能共用 Tab 停点
    expect(document.querySelectorAll('[data-roving="focus-log"][tabindex="0"]').length).toBe(1)
  })
})

describe('#83 只有跨午夜会话到达的日子', () => {
  it('最新一条是昨晚跨到今天的会话时，今天的组排在昨天前面，Tab 停点在今天', async () => {
    const MIN = 60_000
    const crossing = historyItem('wss_cross', at('2026-11-10', '23:00'), at('2026-11-11', '01:00'), 120 * MIN, {
      days: [{ date: '2026-11-10', durationMs: 60 * MIN }, { date: '2026-11-11', durationMs: 60 * MIN }],
    })
    const bridge = mainBridge()
      .handle('focus.listItems', () => ok([]))
      .handle('focus.overview', () => ok({ today: { count: 1, durationMs: 60 * MIN }, total: { count: 1, durationMs: 120 * MIN } }))
      .handle('focus.history', () => ok({ items: [crossing], next: null }))
    await mountMain(bridge, { name: 'focus' })
    const days = [...document.querySelectorAll<HTMLElement>('.db-log-day')]
    expect(days.length).toBe(2)
    expect(days[0]?.querySelector('.db-log-dur')?.textContent).toBe('1 小时')
    const stop = document.querySelector<HTMLElement>('[data-roving="focus-log"][tabindex="0"]')
    expect(days[0]?.contains(stop)).toBe(true)
  })
})

describe('#88 对话记录页删除保存的记录后的焦点', () => {
  const NOTES = ['ent_c1', 'ent_c2', 'ent_c3'].map(id => entryView(entry({ id, body: `记录 ${id}`, sourceKind: 'ai_conversation', sourceRef: CONVERSATION_ID, taskId: TASK_ID })))

  function bridgeWith(list: () => typeof NOTES) {
    return mainBridge()
      .handle('app.status', () => ok(onlineStatus()))
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('conversations.get', () => ok(conversationDetail({ savedEntries: list() })))
      .handle('entries.references', () => ok({ conversations: 0, reviews: 0 }))
      .handle('entries.remove', ({ id }) => {
        removed = list().filter(item => item.entry.id !== id)
        current = removed
        return ok({ referencedBy: { conversations: 0, reviews: 0 } })
      })
  }
  let current = NOTES
  let removed = NOTES
  beforeEach(() => {
    current = NOTES
    removed = NOTES
  })

  async function removeNote(controller: { bump: (kinds: ['entries', 'conversations']) => void }, id: string): Promise<void> {
    const trash = within(document.querySelector<HTMLElement>(`[data-entry="${id}"]`)!).getByRole('button', { name: '删除' })
    act(() => {
      trash.focus()
    })
    fireEvent.click(trash)
    await settle()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^删除想法/ }))
    await settle()
    act(() => {
      controller.bump(['entries', 'conversations'])
    })
    await settle()
    expect(document.querySelector(`[data-entry="${id}"]`)).toBeNull()
  }

  function editOf(id: string): HTMLElement {
    return within(document.querySelector<HTMLElement>(`[data-entry="${id}"]`)!).getByRole('button', { name: '编辑' })
  }

  it('删中间一条：焦点交给下一条的「编辑」', async () => {
    const { controller } = await mountMain(bridgeWith(() => current), { name: 'conversation', id: CONVERSATION_ID })
    await removeNote(controller, 'ent_c2')
    expect(document.activeElement).toBe(editOf('ent_c3'))
  })

  it('删最后一条：焦点交给上一条的「编辑」', async () => {
    const { controller } = await mountMain(bridgeWith(() => current), { name: 'conversation', id: CONVERSATION_ID })
    await removeNote(controller, 'ent_c3')
    expect(document.activeElement).toBe(editOf('ent_c2'))
  })

  it('删到一条不剩：焦点落到「对话轮次」小节标题', async () => {
    current = [NOTES[0]!]
    const { controller } = await mountMain(bridgeWith(() => current), { name: 'conversation', id: CONVERSATION_ID })
    await removeNote(controller, 'ent_c1')
    expect(document.activeElement).toBe(document.getElementById('db-coach-rounds-h'))
  })
})

describe('#124 表单里的 aria-keyshortcuts 按平台写', () => {
  async function open(platform: string): Promise<ReturnType<typeof mountMain>> {
    const bridge = mainBridge()
    ;(bridge as { platform: string }).platform = platform
    return await mountMain(bridge, { name: 'projects' })
  }

  it.each([['linux', 'Control+Enter'], ['darwin', 'Meta+Enter']])('%s：新建任务的说明框报 %s', async (platform, keys) => {
    const { controller } = await open(platform)
    act(() => {
      controller.openTaskForm({ projectId: null, selectAfterCreate: false })
    })
    const dialog = screen.getByRole('dialog', { name: '新建任务' })
    expect([...dialog.querySelectorAll('[aria-keyshortcuts]')].map(item => item.getAttribute('aria-keyshortcuts'))).toContain(keys)
    expect([...dialog.querySelectorAll('[aria-keyshortcuts]')].map(item => item.getAttribute('aria-keyshortcuts'))).not.toContain(keys === 'Meta+Enter' ? 'Control+Enter' : 'Meta+Enter')
  })

  it.each([['linux', 'Control+Enter'], ['darwin', 'Meta+Enter']])('%s：新建项目的意图框报 %s', async (platform, keys) => {
    await open(platform)
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '新建项目' }))
    const dialog = screen.getByRole('dialog', { name: '新建项目' })
    expect(within(dialog).getByRole('textbox', { name: /^意图/ }).getAttribute('aria-keyshortcuts')).toBe(keys)
  })
})

describe('#139 移除时间块的确认按 block_id 直查关联的专注', () => {
  it('会话的任务和块的任务对不上时也如实列出，不再读任务详情来过滤', async () => {
    const item = calendarBlock(block({ id: 'blk_x', taskId: 'tsk_b' }), { taskTitle: '任务 B' })
    // 改动前遗留的错位数据：会话属于任务 A，block_id 指向任务 B 的块
    const linked = session({ id: 'wss_a', taskId: 'tsk_a', blockId: 'blk_x' })
    const bridge = mainBridge()
      .handle('blocks.get', () => ok({ block: item, changes: [], sessions: [linked] }))
    const { controller } = await mountMain(bridge, { name: 'week', date: '2026-11-11' })
    act(() => {
      controller.openBlockDetail('blk_x')
    })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '移除时间块…' }))
    await settle()
    const text = screen.getByRole('alertdialog', { name: '移除这个时间块？' }).querySelector('.db-impact')?.textContent ?? ''
    expect(text).toContain('这段计划里的专注 1 次')
    expect(text).not.toContain('没有关联的专注')
    expect(bridge.callsTo('tasks.detail')).toEqual([])
  })
})
