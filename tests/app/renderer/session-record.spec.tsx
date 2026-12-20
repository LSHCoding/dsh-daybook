// @vitest-environment jsdom
// 专注记录详情（专注页、侧栏会话卡点开）里再弹出的对话框（删除会话的确认、记一条）要叠在详情上面：
// 详情由 MainApp 里的 SessionRecordHost 画，排在 ComposerHost、ConfirmHost 之前。原来各处自己 portal 到 .db-app 末尾，
// DOM 顺序在它们后面，同样的 z-index 下详情盖住确认框，Esc 也先关了详情。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, disposeControllers, installDomStubs, mainBridge, mountMain, ok, session, settle, type FakeBridge,
} from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

const STANDALONE = session({ id: 'wss_solo', taskId: null, pauseCount: 0, startedAt: at('2026-11-11', '09:30'), endedAt: at('2026-11-11', '10:00') })
const RUNNING = session({ id: 'wss_run', taskId: null, status: 'running', endedAt: null, pauseCount: 0, startedAt: at('2026-11-11', '09:30'), lastActivityAt: at('2026-11-11', '09:40') })

function recordBridge(value = STANDALONE): FakeBridge {
  return mainBridge()
    .handle('focus.listItems', () => ok([]))
    .handle('focus.overview', () => ok({ today: { count: 0, durationMs: 0 }, total: { count: 0, durationMs: 0 } }))
    .handle('focus.history', () => ok({
      items: [{
        startedAt: value.startedAt, id: value.id, endedAt: value.endedAt, durationMs: 30 * 60_000, status: value.status,
        taskId: null, taskTitle: null, blockId: null, focusTitle: null, reconcilePending: false,
      }],
      next: null,
    }))
    .handle('sessions.detail', () => ok({ session: value, taskTitle: null, projectName: null, entries: [] }))
    .handle('sessions.remove', () => ok({}))
}

/** 两层对话框在 DOM 里的先后：后面的画在上面，Esc 也交给它。 */
function layerOrder(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')]
    .map(layer => layer.getAttribute('role') === 'alertdialog' ? 'confirm' : layer.classList.contains('db-session-dialog') ? 'record' : 'other')
}

describe('专注记录详情里再弹出的对话框', () => {
  it('专注页：「删除会话…」的确认框叠在详情上面，焦点在它里面，Esc 先关确认框，详情还在', async () => {
    const bridge = recordBridge()
    await mountMain(bridge, { name: 'focus' })
    fireEvent.click(screen.getByRole('button', { name: /^独立专注 09:30/ }))
    await settle()
    const record = screen.getByRole('dialog', { name: /独立专注/ })
    fireEvent.click(within(record).getByRole('button', { name: '删除会话…' }))
    await settle()
    const confirm = screen.getByRole('alertdialog', { name: '删除这个会话？' })
    expect(layerOrder()).toEqual(['record', 'confirm'])
    expect(confirm.closest('[inert]')).toBeNull()
    expect(confirm.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(layerOrder()).toEqual(['record'])
    expect(bridge.callsTo('sessions.remove')).toEqual([])
    // 详情随后能用 Esc 关掉，关掉后控制器里没有残留
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    await settle()
    expect(layerOrder()).toEqual([])
  })

  it('专注页：详情里的「记一条」叠在详情上面', async () => {
    const bridge = recordBridge()
    const { controller } = await mountMain(bridge, { name: 'focus' })
    fireEvent.click(screen.getByRole('button', { name: /^独立专注 09:30/ }))
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: /独立专注/ })).getByRole('button', { name: '记一条' }))
    await settle()
    expect(controller.state.composer?.target).toEqual({ kind: 'session', id: STANDALONE.id })
    const order = layerOrder()
    expect(order.at(-1)).not.toBe('record')
    expect(order).toContain('record')
    const composer = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].at(-1)!
    expect(composer.closest('[inert]')).toBeNull()
    expect(composer.contains(document.activeElement)).toBe(true)
  })

  it('侧栏会话卡：点独立专注打开详情，「记一条」同样叠在详情上面（进行中的会话没有「删除会话…」）', async () => {
    const bridge = recordBridge(RUNNING).handle('sessions.current', () => ok({ session: RUNNING, taskTitle: null, projectName: null }))
    const { controller } = await mountMain(bridge, { name: 'week' })
    fireEvent.click(document.querySelector<HTMLElement>('.db-session-title')!)
    await settle()
    expect(controller.state.sessionRecord?.id).toBe(RUNNING.id)
    fireEvent.click(within(screen.getByRole('dialog', { name: /独立专注/ })).getByRole('button', { name: '记一条' }))
    await settle()
    expect(layerOrder()).toEqual(['record', 'other'])
    const composer = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].at(-1)!
    expect(composer.contains(document.activeElement)).toBe(true)
    act(() => {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    })
    await settle()
    expect(layerOrder()).toEqual(['record'])
  })
})
