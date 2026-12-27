// @vitest-environment jsdom
// 页面区之外的错误边界（审查架构建议第 6 条）：任务 Sheet、确认框等浮层、提示气泡、导航和快速记录小窗渲染出错时，
// 窗口不空白、能继续用；浮层出错就关掉并弹一条提示，日志只记异常类型（N-03）。
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { TaskDetail } from '../../../src/shared/types.ts'
import {
  captureState, disposeControllers, FakeBridge, installDomStubs, mainBridge, mountCapture, mountMain, ok, prefs, settle, status, task,
  taskDetail, taskItem,
} from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

const TASK = task({ id: 'tsk_main', title: '实现最小对照' })
const WEEK = { name: 'week', date: '2026-11-11' } as const

/** React 18 的开发版会把渲染异常再以 window 的 error 事件抛一次：接住它；控制台也不刷屏，只留下边界写的那几行。 */
function quietRenderErrors(): { logged: () => unknown[][]; restore: () => void } {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const swallow = (event: ErrorEvent): void => {
    event.preventDefault()
  }
  window.addEventListener('error', swallow)
  return {
    logged: () => spy.mock.calls.filter(call => typeof call[0] === 'string' && call[0].startsWith('[daybook] ') && call[0].endsWith(' render failed')),
    restore: () => {
      window.removeEventListener('error', swallow)
      spy.mockRestore()
    },
  }
}

describe('浮层的错误边界', () => {
  it('任务 Sheet 渲染出错：关掉 Sheet、弹提示，导航和页面还在；数据好了再打开能正常显示', async () => {
    const errors = quietRenderErrors()
    try {
      // 少了 item 的详情：TaskDialog 渲染时读 detail.item.task 抛 TypeError。
      let detail: TaskDetail = { ...taskDetail(TASK), item: undefined } as unknown as TaskDetail
      const bridge = mainBridge().handle('tasks.detail', () => ok(detail))
      const { controller } = await mountMain(bridge, WEEK)
      act(() => {
        controller.openTaskDetails(TASK.id, TASK.title)
      })
      await settle()
      expect(document.querySelector('.db-app')).not.toBeNull()
      expect(screen.queryByRole('dialog', { name: '任务详情' })).toBeNull()
      expect(controller.state.taskDialog).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('这个窗口显示不了，已经关掉')
      expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
      expect(errors.logged()).toContainEqual(['[daybook] task-details render failed', 'TypeError'])
      for (const call of errors.logged()) expect(call[1]).toBe('TypeError')

      // 导航照常能用。
      fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '专注' }))
      await settle()
      expect(controller.state.page).toEqual({ name: 'focus' })

      // 边界不会一直停在出错的状态：数据好了，再打开就是正常的 Sheet。
      detail = taskDetail(TASK, { item: taskItem(TASK) })
      act(() => {
        controller.openTaskDetails(TASK.id, TASK.title)
      })
      await settle()
      expect(within(screen.getByRole('dialog', { name: '任务详情' })).getByRole('heading', { name: TASK.title })).toBeTruthy()
    } finally {
      errors.restore()
    }
  })

  it('确认框渲染出错：按取消处理（等着它的一步不会挂着），弹提示；之后的确认框照常显示', async () => {
    const errors = quietRenderErrors()
    try {
      const { controller } = await mountMain(mainBridge(), WEEK)
      let answer: Promise<string> | null = null
      act(() => {
        answer = controller.confirm({ title: '删除？', buttons: null, cancelButton: 'cancel' } as never)
      })
      await settle()
      await expect(answer).resolves.toBe('cancel')
      expect(controller.state.confirm).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('这个窗口显示不了')
      expect(errors.logged()).toContainEqual(['[daybook] confirm render failed', 'TypeError'])

      act(() => {
        answer = controller.confirm({
          title: '删除这一项？', message: '', cancelButton: 'cancel', defaultButton: 'ok',
          buttons: [{ id: 'cancel', label: '取消' }, { id: 'ok', label: '删除', tone: 'danger' }],
        })
      })
      await settle()
      fireEvent.click(within(screen.getByRole('alertdialog', { name: '删除这一项？' })).getByRole('button', { name: '删除' }))
      await expect(answer).resolves.toBe('ok')
    } finally {
      errors.restore()
    }
  })

  it('提示气泡渲染出错：清掉气泡，窗口其余部分不受影响；之后的气泡照常显示', async () => {
    const errors = quietRenderErrors()
    try {
      const { controller } = await mountMain(mainBridge(), WEEK)
      act(() => {
        // 对象不能当 React 子节点：ToastItem 渲染时抛错。
        controller.toast({ broken: true } as unknown as string)
      })
      await settle()
      expect(controller.state.toasts).toEqual([])
      expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
      expect(errors.logged().some(call => call[0] === '[daybook] toasts render failed')).toBe(true)

      act(() => {
        controller.toast('已归档')
      })
      await settle()
      expect(document.querySelector('.db-toasts')?.textContent).toContain('已归档')
    } finally {
      errors.restore()
    }
  })
})

describe('导航的错误边界', () => {
  it('导航渲染出错：留一列侧栏和「重试」，页面照常显示；数据好了点「重试」恢复', async () => {
    const errors = quietRenderErrors()
    try {
      let folders: unknown[] = [null]
      const bridge = mainBridge().handle('projects.listFolders', () => ok(folders as never))
      await mountMain(bridge, WEEK)
      const fallback = screen.getByTestId('nav-failed')
      expect(fallback.textContent).toContain('导航显示不了')
      expect(screen.getByRole('navigation', { name: '导航' })).toBeTruthy()
      expect(document.querySelector('.db-main h1')).not.toBeNull()
      expect(errors.logged().some(call => call[0] === '[daybook] nav render failed')).toBe(true)

      folders = []
      act(() => {
        bridge.emit('data.changed', { kinds: ['projects'] })
      })
      await settle()
      fireEvent.click(within(fallback).getByRole('button', { name: '重试' }))
      await settle()
      expect(screen.queryByTestId('nav-failed')).toBeNull()
      expect(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '专注' })).toBeTruthy()
    } finally {
      errors.restore()
    }
  })
})

describe('快速记录小窗的错误边界', () => {
  it('小窗渲染出错：显示说明和「重试」，不空白；Esc 照常隐藏', async () => {
    const errors = quietRenderErrors()
    try {
      // 一段对话缺了 previews：「上一段」那一行算状态时抛 TypeError。
      const broken = { id: 'tlk_1', state: 'talking', busy: null, expired: false, live: true, startedAt: 0, previews: null, messages: [] } as never
      const bridge = new FakeBridge('capture')
        .handle('app.status', () => ok(status()))
        .handle('prefs.get', () => ok(prefs()))
        .handle('capture.state', () => ok(captureState()))
        .handle('capture.saveDraft', () => ok({}))
        .handle('capture.targets', () => ok([]))
        .handle('talk.list', () => ok([broken]))
        .handle('talk.index', () => ok({ objectIds: [], days: [] }))
      await mountCapture(bridge)
      expect(screen.getByTestId('capture-failed').textContent).toContain('小窗显示不了')
      expect(within(screen.getByTestId('capture-failed')).getByRole('button', { name: '重试' })).toBeTruthy()
      expect(errors.logged().some(call => call[0] === '[daybook] capture render failed')).toBe(true)

      fireEvent.keyDown(window, { key: 'Escape' })
      await settle()
      expect(bridge.window.hideCapture).toHaveBeenCalledTimes(1)
    } finally {
      errors.restore()
    }
  })
})
