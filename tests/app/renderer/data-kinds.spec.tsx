// @vitest-environment jsdom
// 数据变化的订阅口径（审查 #99、#176、#178）：侧栏只取收件箱数量；项目改名换色时当前会话和联了项目名的查询要重读。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

describe('侧栏收件箱数量', () => {
  it('只调 entries.inboxCount，不读整个收件箱', async () => {
    const bridge = mainBridge().handle('entries.inboxCount', () => ok(7))
    const { controller } = await mountMain(bridge)
    act(() => {
      controller.bump(['entries'])
    })
    await settle()
    expect(bridge.callsTo('entries.inboxCount').length).toBeGreaterThanOrEqual(2)
    expect(bridge.callsTo('entries.inbox')).toHaveLength(0)
    expect(controller.state.inboxCount).toBe(7)
  })
})

describe('项目改名或换色（只发 projects）', () => {
  it('重读当前会话：专注页和记录对话框读的项目名跟着变', async () => {
    const bridge = mainBridge()
    const { controller } = await mountMain(bridge)
    const before = bridge.callsTo('sessions.current').length
    act(() => {
      controller.bump(['projects'])
    })
    await settle()
    expect(bridge.callsTo('sessions.current').length).toBe(before + 1)
  })

  it('搜索页的任务列表也重读（命中行用 tasks.list 的项目名、色）', async () => {
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [], hasMore: false }))
    const { controller } = await mountMain(bridge, { name: 'search', query: '读书' })
    const before = bridge.callsTo('tasks.list').length
    act(() => {
      controller.bump(['projects'])
    })
    await settle()
    expect(bridge.callsTo('tasks.list').length).toBeGreaterThan(before)
  })
})
