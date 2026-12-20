// @vitest-environment jsdom
// 搜索结果跟着数据走（审查 #22）：别处删了记录、改了任务以后，搜索页（挂着或重新挂载）、回车、快速查找都不再列着旧结果。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { buildSnippet, searchTerms } from '../../../src/shared/search-text.ts'
import type { SearchHit } from '../../../src/shared/types.ts'
import { project } from './fixtures.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle, type FakeBridge } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

function hit(id: string, snippet: string): SearchHit {
  return { kind: 'entry', id, snippet, at: 1, taskId: null, taskTitle: null, projectId: null, projectName: null, sourceKind: 'user' }
}

const BOTH = [hit('ent_1', '昨天的读书会安排'), hit('ent_2', '今天的读书笔记')]
const ONE = [hit('ent_2', '今天的读书笔记')]

function bridgeWith(current: { hits: SearchHit[] }): FakeBridge {
  return mainBridge().handle('search.query', () => ok({ hits: current.hits, hasMore: false }))
}

/** 高亮会把命中词拆成单独的 mark 元素，getByText 找不到整句：按整页文字判断。 */
const shown = (text: string): boolean => (document.body.textContent ?? '').includes(text)
const status = (): string | undefined => document.querySelector('.db-search-status')?.textContent

/** 真实时钟走一段：快速查找的去抖是 setTimeout，用假时钟会盖住「重查」本身要不要等的问题。 */
async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  })
  await settle()
}

describe('搜索页', () => {
  it('跳去收件箱删掉一条再返回：重新挂载就按新数据重查，不再列着已删的记录', async () => {
    const data = { hits: BOTH }
    const bridge = bridgeWith(data)
    const { controller } = await mountMain(bridge, { name: 'search', query: '读书' })
    expect(status()).toBe('找到 2 条结果')
    act(() => {
      controller.jump({ name: 'inbox' }, '搜索')
    })
    await settle()
    // 搜索页已经卸载：删记录发生在它不在的时候。
    data.hits = ONE
    act(() => {
      controller.bump(['entries'])
    })
    await settle()
    act(() => {
      controller.goBack()
    })
    await settle()
    expect(status()).toBe('找到 1 条结果')
    expect(shown('昨天的读书会')).toBe(false)
  })

  it('回车重新查：数据没有版本变化时也刷新', async () => {
    const data = { hits: BOTH }
    const bridge = bridgeWith(data)
    await mountMain(bridge, { name: 'search', query: '读书' })
    expect(status()).toBe('找到 2 条结果')
    const before = bridge.callsTo('search.query').length
    data.hits = ONE
    fireEvent.keyDown(screen.getByRole('searchbox', { name: '关键词' }), { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('search.query').length).toBe(before + 1)
    expect(status()).toBe('找到 1 条结果')
  })

  it('挂着时数据变了：静默重查，等回包期间还显示已有的结果、不换成骨架', async () => {
    const data = { hits: BOTH }
    const bridge = bridgeWith(data)
    const { controller } = await mountMain(bridge, { name: 'search', query: '读书' })
    let release: (() => void) | undefined
    bridge.handle('search.query', () => new Promise((resolve) => {
      release = () => {
        resolve(ok({ hits: ONE, hasMore: false }))
      }
    }))
    act(() => {
      controller.bump(['entries'])
    })
    await settle()
    expect(shown('昨天的读书会')).toBe(true)
    expect(document.querySelector('[aria-busy="true"]')).toBeNull()
    await act(async () => {
      release?.()
      await Promise.resolve()
    })
    await settle()
    expect(shown('昨天的读书会')).toBe(false)
    expect(status()).toBe('找到 1 条结果')
  })

  it('没有变化时返回不重查（跳出去再回来仍用已有结果）', async () => {
    const bridge = bridgeWith({ hits: BOTH })
    const { controller } = await mountMain(bridge, { name: 'search', query: '读书' })
    const before = bridge.callsTo('search.query').length
    act(() => {
      controller.jump({ name: 'inbox' }, '搜索')
    })
    await settle()
    act(() => {
      controller.goBack()
    })
    await settle()
    expect(bridge.callsTo('search.query').length).toBe(before)
    expect(status()).toBe('找到 2 条结果')
  })
})

describe('快速查找', () => {
  it('框里的词还在、数据变了：重查并保留已显示的结果直到新结果回来', async () => {
    const data = { hits: BOTH }
    const bridge = bridgeWith(data)
    const { controller } = await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    const box = screen.getByRole('combobox', { name: '搜索' })
    fireEvent.change(box, { target: { value: '读书' } })
    await wait(300)
    expect(shown('昨天的读书会安排')).toBe(true)
    const before = bridge.callsTo('search.query').length
    data.hits = ONE
    act(() => {
      controller.bump(['entries'])
    })
    // 去抖期间旧结果还在，不闪成骨架。
    expect(shown('昨天的读书会安排')).toBe(true)
    await wait(300)
    expect(bridge.callsTo('search.query').length).toBe(before + 1)
    expect(shown('昨天的读书会安排')).toBe(false)
    expect(shown('今天的读书笔记')).toBe(true)
  })

  it('弹层关着、框里还留着词时，数据变化不在后台重查', async () => {
    const bridge = bridgeWith({ hits: BOTH })
    const { controller } = await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    const box = screen.getByRole('combobox', { name: '搜索' })
    fireEvent.change(box, { target: { value: '读书' } })
    await wait(300)
    fireEvent.keyDown(box, { key: 'Escape' })
    const before = bridge.callsTo('search.query').length
    act(() => {
      controller.bump(['entries'])
    })
    await wait(300)
    expect(bridge.callsTo('search.query').length).toBe(before)
  })

  it('回车打开项目：焦点从搜索框交给侧栏里这个项目那一行（spec/search.md 4.1）', async () => {
    const research = project({ name: '研究' })
    const projectHit = { ...hit(research.id, '研究'), kind: 'project' as const, projectId: research.id, projectName: '研究' }
    const bridge = mainBridge()
      .handle('search.query', () => ok({ hits: [projectHit], hasMore: false }))
      .handle('projects.list', () => ok([research]))
    await mountMain(bridge)
    fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '项目' }))
    await settle()
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    const box = screen.getByRole('combobox', { name: '搜索' })
    fireEvent.change(box, { target: { value: '研究' } })
    await wait(300)
    fireEvent.keyDown(box, { key: 'Enter' })
    await wait(50)
    expect(document.activeElement).not.toBe(box)
    expect((document.activeElement as HTMLElement | null)?.dataset.fk).toBe(`tree:${research.id}`)
  })

  it('长记录的命中词在第 40 字以后：行里按前 10 后 50 再截，看得到高亮的命中词（审查 #24）', async () => {
    const body = `${'前面是一段很长的铺垫文字，'.repeat(8)}蓝鲸项目的第一次访谈在周三${'后面还有不少补充的说明，'.repeat(8)}`
    // 主进程给的片段（命中前后各约 40 字）：命中词在片段的第 40 字上。
    const long = hit('ent_9', buildSnippet(body, searchTerms('蓝鲸')))
    const bridge = mainBridge().handle('search.query', () => ok({ hits: [long], hasMore: false }))
    await mountMain(bridge)
    fireEvent.keyDown(window, { key: 'f', code: 'KeyF', metaKey: true })
    fireEvent.change(screen.getByRole('combobox', { name: '搜索' }), { target: { value: '蓝鲸' } })
    await wait(300)
    const title = document.querySelector('.db-search-opt-title')
    expect(title?.querySelector('mark')?.textContent).toBe('蓝鲸')
    // 命中词前面只剩 10 字上下的铺垫（加一个开头的省略号），后面接着 50 字上下。
    const text = title?.textContent ?? ''
    expect(text.indexOf('蓝鲸')).toBeLessThanOrEqual(12)
    expect(text.startsWith('…')).toBe(true)
    expect(text.length).toBeLessThanOrEqual(1 + 10 + 2 + 50 + 1)
  })
})
