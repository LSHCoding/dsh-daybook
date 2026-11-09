// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApi, POST_GUARD_MS } from '../../src/client/api.ts'
import { createScopeChip, type ScopeChipApi } from '../../src/client/ScopeChip.tsx'
import type { DaybookTranslate } from '../../src/client/locale.ts'
import type { ActionResult, SessionScopeResponse } from '../../src/shared/panel.ts'
import { deferred, installRejectionTraps, setVisibility, stallingFetch, tEn, tZh, type Deferred } from './fixtures.ts'

installRejectionTraps()

afterEach(() => {
  cleanup()
})

const CONVERSATION = `cnv_${'b'.repeat(32)}`
const ATTACHED: SessionScopeResponse = {
  attached: true, conversationId: CONVERSATION, scopeLabel: '任务「实现最小对照」', entryCount: 3, mode: 'materials',
}

interface ScopeCall {
  sessionId: string
  signal: AbortSignal | undefined
  reply: Deferred<SessionScopeResponse | null>
}

function fakeApi() {
  const scopeCalls: ScopeCall[] = []
  const api = {
    sessionScope: vi.fn<ScopeChipApi['sessionScope']>((sessionId, signal) => {
      const reply = deferred<SessionScopeResponse | null>()
      scopeCalls.push({ sessionId, signal, reply })
      return reply.promise
    }),
    companion: vi.fn<ScopeChipApi['companion']>(() => Promise.resolve({ ok: true })),
  }
  return { api, scopeCalls }
}

function renderChip(options: { sessionId?: string; t?: DaybookTranslate } = {}) {
  const { api, scopeCalls } = fakeApi()
  const Chip = createScopeChip({ api, language: () => (options.t === tEn ? 'en' : 'zh') })
  const t = options.t ?? tZh
  const view = render(<Chip sessionId={options.sessionId ?? 'ses-1'} t={t} />)
  const rerender = (sessionId: string | undefined): void => {
    view.rerender(<Chip sessionId={sessionId} t={t} />)
  }
  return { api, scopeCalls, container: view.container, rerender }
}

async function answer(call: ScopeCall | undefined, value: SessionScopeResponse | null): Promise<void> {
  await act(async () => {
    call?.reply.resolve(value)
    await call?.reply.promise
  })
}

describe('范围芯片（需求 5.12；design-spec 4.5）', () => {
  it('挂载时按会话 ID 取范围；附加了范围就显示「已附加：…· N 条记录 · 查看范围」', async () => {
    const { scopeCalls, container } = renderChip()
    expect(scopeCalls.map(call => call.sessionId)).toEqual(['ses-1'])
    expect(scopeCalls[0]?.signal).toBeInstanceOf(AbortSignal)
    // 回复到达之前什么也不显示。
    expect(container.innerHTML).toBe('')
    await answer(scopeCalls[0], ATTACHED)
    const chip = screen.getByRole('group', { name: 'daybook 范围' })
    expect(chip.textContent).toContain('已附加：任务「实现最小对照」 · 3 条记录')
    expect(screen.getByRole('button', { name: '查看范围' })).toBeTruthy()
  })

  it('没有附加范围、请求失败、回复不对时什么也不渲染', async () => {
    for (const value of [{ attached: false }, null] satisfies Array<SessionScopeResponse | null>) {
      const { scopeCalls, container } = renderChip()
      await answer(scopeCalls[0], value)
      expect(container.innerHTML).toBe('')
      cleanup()
    }
    const { scopeCalls, container } = renderChip()
    await act(async () => {
      scopeCalls[0]?.reply.reject(new Error('boom'))
      await scopeCalls[0]?.reply.promise.catch(() => undefined)
    })
    expect(container.innerHTML).toBe('')
  })

  it('请求同步抛错也不会冒出 slot', async () => {
    const api = {
      sessionScope: vi.fn<ScopeChipApi['sessionScope']>(() => {
        throw new Error('boom')
      }),
      companion: vi.fn<ScopeChipApi['companion']>(() => Promise.resolve({ ok: true })),
    }
    const Chip = createScopeChip({ api, language: () => 'zh' })
    const { container } = render(<Chip sessionId="ses-1" t={tZh} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.innerHTML).toBe('')
  })

  it('渲染时出错（例如翻译函数抛异常）由错误边界接住，什么也不显示', async () => {
    // React 18 的开发版会把渲染异常再以 window 的 error 事件抛一次，jsdom 会把没人处理的打印出来；这里只是不让它刷屏。
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const swallow = (event: ErrorEvent): void => {
      event.preventDefault()
    }
    window.addEventListener('error', swallow)
    try {
      const broken: DaybookTranslate = () => {
        throw new Error('locale gone')
      }
      const { scopeCalls, container } = renderChip({ t: broken })
      await answer(scopeCalls[0], ATTACHED)
      expect(container.innerHTML).toBe('')
    } finally {
      window.removeEventListener('error', swallow)
      spy.mockRestore()
    }
  })

  it('没有会话 ID 时不请求、不显示', () => {
    const { api } = fakeApi()
    const Chip = createScopeChip({ api, language: () => 'zh' })
    const { container } = render(<Chip t={tZh} />)
    expect(api.sessionScope).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')
  })

  it('点「查看范围」请 Host 让小程序打开这条对话记录', async () => {
    const { api, scopeCalls } = renderChip()
    await answer(scopeCalls[0], ATTACHED)
    fireEvent.click(screen.getByRole('button', { name: '查看范围' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.companion).toHaveBeenCalledTimes(1)
    expect(api.companion).toHaveBeenCalledWith({ action: 'open-conversation', conversationId: CONVERSATION })
  })

  it('打开期间按钮不可用；打不开时在芯片里写出原因', async () => {
    const { api, scopeCalls } = renderChip()
    const reply = deferred<ActionResult>()
    api.companion.mockImplementation(() => reply.promise)
    await answer(scopeCalls[0], ATTACHED)
    const view = screen.getByRole<HTMLButtonElement>('button', { name: '查看范围' })
    fireEvent.click(view)
    expect(view.disabled).toBe(true)
    fireEvent.click(view)
    expect(api.companion).toHaveBeenCalledTimes(1)
    await act(async () => {
      reply.resolve({ ok: false, error: { code: 'daybook/host/offline' } })
      await reply.promise
    })
    expect(screen.getByRole('status').textContent).toBe('没能打开：dsh 没有运行')
    expect(view.disabled).toBe(false)
  })

  it('「查看范围」的请求卡在半路：60 秒后按钮重新可用，写出超时', async () => {
    vi.useFakeTimers()
    try {
      // 取范围照常回复，「查看范围」的 POST 接真实的 createApi，连接卡住不回复。
      const { fetch, calls } = stallingFetch()
      const api: ScopeChipApi = { sessionScope: () => Promise.resolve(ATTACHED), companion: createApi(fetch).companion }
      const Chip = createScopeChip({ api, language: () => 'zh' })
      render(<Chip sessionId="ses-1" t={tZh} />)
      await act(async () => {
        await Promise.resolve()
      })
      const view = screen.getByRole<HTMLButtonElement>('button', { name: '查看范围' })
      fireEvent.click(view)
      expect(view.disabled).toBe(true)
      expect(calls).toHaveLength(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POST_GUARD_MS)
      })
      expect(view.disabled).toBe(false)
      expect(screen.getByRole('status').textContent).toBe('没能打开：等待响应超时')
    } finally {
      vi.useRealTimers()
    }
  })

  it('换了会话：中止上一个请求，先清空，再按新会话取', async () => {
    const { scopeCalls, container, rerender } = renderChip()
    await answer(scopeCalls[0], ATTACHED)
    expect(container.innerHTML).not.toBe('')

    rerender('ses-2')
    expect(container.innerHTML).toBe('')
    expect(scopeCalls.map(call => call.sessionId)).toEqual(['ses-1', 'ses-2'])
    // 上一个会话的回复晚到也不会显示到新会话上。
    rerender('ses-3')
    await answer(scopeCalls[1], ATTACHED)
    expect(scopeCalls[1]?.signal?.aborted).toBe(true)
    expect(container.innerHTML).toBe('')
    await answer(scopeCalls[2], { ...ATTACHED, scopeLabel: '项目「论文」', entryCount: 1 })
    expect(screen.getByRole('group').textContent).toContain('已附加：项目「论文」 · 1 条记录')
  })

  it('页面重新可见、窗口重新获得焦点时再取一次；期间仍显示上一次的结果，停止共享后芯片消失', async () => {
    const { scopeCalls, container } = renderChip()
    await answer(scopeCalls[0], ATTACHED)

    const restore = setVisibility('hidden')
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      // 隐藏时不取。
      expect(scopeCalls).toHaveLength(1)
    } finally {
      restore()
    }
    const visible = setVisibility('visible')
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(scopeCalls).toHaveLength(2)
      expect(container.innerHTML).not.toBe('')
      await answer(scopeCalls[1], { attached: false })
      expect(container.innerHTML).toBe('')

      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      expect(scopeCalls).toHaveLength(3)
      await answer(scopeCalls[2], ATTACHED)
      expect(container.innerHTML).not.toBe('')
    } finally {
      visible()
    }
  })

  it('卸载后中止在途的请求，移除监听', async () => {
    const { scopeCalls } = renderChip()
    cleanup()
    expect(scopeCalls[0]?.signal?.aborted).toBe(true)
    const restore = setVisibility('visible')
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    } finally {
      restore()
    }
    await answer(scopeCalls[0], ATTACHED)
    expect(scopeCalls).toHaveLength(1)
  })

  it('英文界面：记录数单复数', async () => {
    const { scopeCalls, rerender } = renderChip({ t: tEn })
    await answer(scopeCalls[0], { ...ATTACHED, scopeLabel: 'Task "Minimal baseline"', entryCount: 1 })
    expect(screen.getByRole('group', { name: 'daybook scope' }).textContent).toContain('Attached: Task "Minimal baseline" · 1 note')
    rerender('ses-2')
    await answer(scopeCalls[1], { ...ATTACHED, scopeLabel: 'Task "Minimal baseline"', entryCount: 4 })
    expect(screen.getByRole('group').textContent).toContain('· 4 notes')
    expect(screen.getByRole('button', { name: 'View scope' })).toBeTruthy()
  })
})
