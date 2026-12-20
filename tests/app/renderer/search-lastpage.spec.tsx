// @vitest-environment jsdom
// 搜索页里改了关键词，主进程记下的「上次页面」要跟着变（#101）；英文数量为 1 时用单数（#157）。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import type { SearchHit } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, settle, status } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

const HIT: SearchHit = { kind: 'entry', id: 'ent_1', snippet: '周报', at: 1, taskId: null, taskTitle: null, projectId: null, projectName: null, sourceKind: 'user' }

/** 真实时钟走一段：去抖是 setTimeout，假时钟会盖住「查询发出时才上报」。 */
async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  })
  await settle()
}

describe('搜索页的上次页面', () => {
  it('页内改了关键词：查询发出后上报新词，页面状态也换成新词，过滤不被重置', async () => {
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [HIT], hasMore: false }))
    const { controller } = await mountMain(bridge, { name: 'search', query: '周报' })
    const calls = bridge.callsTo('ui.context').length
    fireEvent.change(screen.getByRole('searchbox', { name: '关键词' }), { target: { value: '组会' } })
    await wait(400)
    expect(bridge.callsTo('ui.context').slice(calls).at(-1)).toEqual({ context: null, page: { name: 'search', query: '组会' } })
    expect(controller.state.page).toEqual({ name: 'search', query: '组会' })
    expect(controller.state.search.applied).toBe('组会')
    expect(controller.state.search.text).toBe('组会')
    // 页面 query 换了不当成新词：只查了「周报」和「组会」各一次，没有第三次重置
    expect(bridge.callsTo('search.query').map(call => call.text)).toEqual(['周报', '组会'])
    // 不压返回栈
    expect(controller.state.back).toHaveLength(0)
  })
})

describe('英文单数', () => {
  it('搜索页只有 1 条结果：写 1 result', async () => {
    const bridge = mainBridge()
      .handle('prefs.get', () => ok(prefs({ locale: 'en' })))
      .handle('app.status', () => ok(status({ appearance: { locale: 'en', theme: 'light' } })))
      .handle('search.query', () => ok({ hits: [HIT], hasMore: false }))
    await mountMain(bridge, { name: 'search', query: 'weekly' })
    expect(document.querySelector('.db-search-status')?.textContent).toBe('1 result')
  })
})
