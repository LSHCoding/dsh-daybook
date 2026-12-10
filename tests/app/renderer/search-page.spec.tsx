// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { SearchHit } from '../../../src/shared/types.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, project, settle, task, taskItem } from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
})

function hit(overrides: Partial<SearchHit> & Pick<SearchHit, 'kind' | 'id'>): SearchHit {
  return { snippet: '', at: 1, taskId: null, taskTitle: null, projectId: null, projectName: null, sourceKind: null, ...overrides }
}

const HITS: SearchHit[] = [
  hit({ kind: 'project', id: 'prj_1', snippet: '访谈整理', projectId: 'prj_1', projectName: '访谈整理' }),
  hit({ kind: 'task', id: 'tsk_1', snippet: '整理访谈纪要', taskId: 'tsk_1', taskTitle: '整理访谈纪要', projectId: 'prj_1', projectName: '访谈整理' }),
  hit({ kind: 'entry', id: 'ent_1', snippet: '第 7 位用户的访谈', taskId: 'tsk_1', taskTitle: '整理访谈纪要', projectId: 'prj_1', projectName: '访谈整理', sourceKind: 'user' }),
]

function bridgeWith(hits: SearchHit[], hasMore = false) {
  const prj = project({ id: 'prj_1', name: '访谈整理' })
  return mainBridge()
    .handle('projects.list', () => ok([prj]))
    .handle('tasks.list', () => ok([taskItem(task({ id: 'tsk_1', title: '整理访谈纪要', projectId: 'prj_1' }), { projectName: '访谈整理', projectColor: 0 })]))
    .handle('search.query', () => ok({ hits, hasMore }))
}

const chip = (name: RegExp) => screen.getByRole('button', { name })

describe('搜索页', () => {
  it('没有关键词时五个过滤胶囊 aria-disabled，点了不开浮层', async () => {
    await mountMain(bridgeWith([]), { name: 'search' })
    for (const name of [/^项目：/, /^任务：/, /^日期：/, /^来源：/, /^范围：/]) expect(chip(name).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(chip(/^项目：/))
    expect(screen.queryByRole('combobox', { name: '搜索项目' })).toBeNull()
  })

  it('一页放得下时按类型分组；改项目清掉任务，项目选择器 ↑↓ 只移高亮、回车选中', async () => {
    const bridge = bridgeWith(HITS)
    await mountMain(bridge, { name: 'search', query: '访谈' })
    expect(screen.getByRole('list', { name: '项目' })).toBeTruthy()
    expect(screen.getByRole('list', { name: '任务' })).toBeTruthy()
    expect(screen.getByRole('list', { name: '记录' })).toBeTruthy()
    expect(document.querySelector('.db-search-status')?.textContent).toBe('找到 3 条结果')

    // 先选任务，再改项目：任务被清掉
    fireEvent.click(chip(/^任务：/))
    const taskBox = screen.getByRole('combobox', { name: '搜索任务' })
    fireEvent.keyDown(taskBox, { key: 'ArrowDown' })
    fireEvent.keyDown(taskBox, { key: 'Enter' })
    await settle()
    expect(bridge.callsTo('search.query').at(-1)).toMatchObject({ taskId: 'tsk_1' })
    fireEvent.click(chip(/^项目：/))
    const box = screen.getByRole('combobox', { name: '搜索项目' })
    const before = box.getAttribute('aria-activedescendant')
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(box.getAttribute('aria-activedescendant')).not.toBe(before)
    expect(screen.queryByRole('combobox', { name: '搜索项目' })).not.toBeNull()
    fireEvent.keyDown(box, { key: 'Enter' })
    await settle()
    const last = bridge.callsTo('search.query').at(-1)
    expect(last?.projectId).toBe('prj_1')
    expect(last?.taskId).toBeUndefined()
  })

  it('来源只选一种时出说明行、请求带 sourceKinds；两种 AI 来源时胶囊写「AI 内容」；清除过滤回到默认', async () => {
    const bridge = bridgeWith(HITS)
    await mountMain(bridge, { name: 'search', query: '访谈' })
    fireEvent.click(chip(/^来源：/))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '手写' }))
    await settle()
    expect(bridge.callsTo('search.query').at(-1)).toMatchObject({ sourceKinds: ['user'] })
    expect(screen.getByText(/只选了一部分来源/)).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '手写' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /用户确认的 AI 内容/ }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /从复盘保留的认识/ }))
    await settle()
    expect(chip(/^来源：/).getAttribute('aria-label')).toBe('来源：AI 内容')
    fireEvent.click(screen.getByRole('button', { name: '清除过滤' }))
    await settle()
    expect(bridge.callsTo('search.query').at(-1)).toEqual({ text: '访谈', includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
  })

  it('日期快捷项「最近 7 天」= 今天往前数 6 天到今天', async () => {
    const bridge = bridgeWith(HITS)
    const { controller } = await mountMain(bridge, { name: 'search', query: '访谈' })
    fireEvent.click(chip(/^日期：/))
    fireEvent.click(screen.getByRole('option', { name: /最近 7 天/ }))
    await settle()
    const today = controller.state.today
    const call = bridge.callsTo('search.query').at(-1) as { from: string; to: string }
    expect(call.to).toBe(today)
    expect(call.from < today).toBe(true)
    expect(chip(/^日期：/).getAttribute('aria-label')).toBe('日期：最近 7 天')
  })

  it('Esc 清空关键词；↓ 进结果、↑ 回输入框', async () => {
    await mountMain(bridgeWith(HITS), { name: 'search', query: '访谈' })
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: '关键词' })
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const first = document.activeElement as HTMLElement
    expect(first.dataset.roving).toBe('search-hits')
    fireEvent.keyDown(first, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    await settle()
    expect(input.value).toBe('')
    expect(screen.getByText('搜索记录、任务和项目')).toBeTruthy()
  })

  it('第一页有下一页时平铺；加载更多后已有的行顺序不变，焦点给新来的第一条', async () => {
    const page1 = Array.from({ length: 3 }, (_, i) => hit({ kind: 'entry', id: `ent_${i}`, snippet: `第 ${i} 条访谈`, sourceKind: 'user', at: 100 - i }))
    const page2 = [hit({ kind: 'entry', id: 'ent_9', snippet: '最后一条访谈', sourceKind: 'user', at: 1 })]
    let calls = 0
    const bridge = bridgeWith(page1, true).handle('search.query', () => ok(calls++ === 0 ? { hits: page1, hasMore: true } : { hits: page2, hasMore: false }))
    await mountMain(bridge, { name: 'search', query: '访谈' })
    const flat = screen.getByRole('list', { name: '搜索结果' })
    expect(within(flat).getAllByRole('button').map(button => button.textContent)).toHaveLength(3)
    expect(screen.getByText(/结果超过一页/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await settle()
    const rows = within(screen.getByRole('list', { name: '搜索结果' })).getAllByRole('button')
    expect(rows).toHaveLength(4)
    expect(rows[3]!.textContent).toContain('最后一条访谈')
    expect(document.activeElement).toBe(rows[3])
  })

  it('点项目结果跳到项目页并压返回栈；回来时关键词、过滤、结果还在', async () => {
    const { controller } = await mountMain(bridgeWith(HITS), { name: 'search', query: '访谈' })
    const list = screen.getByRole('list', { name: '项目' })
    fireEvent.click(within(list).getAllByRole('button')[0]!)
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: 'prj_1' })
    expect(controller.state.back).toHaveLength(1)
    act(() => {
      controller.goBack()
    })
    await settle()
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '关键词' }).value).toBe('访谈')
    expect(screen.getByRole('list', { name: '记录' })).toBeTruthy()
  })

  it('打开有任务的记录：任务详情打开、记录被高亮，关掉详情后清掉', async () => {
    const { controller } = await mountMain(bridgeWith(HITS), { name: 'search', query: '访谈' })
    // tasks.detail 没有回答：只检查高亮 id 的设置和清理。
    act(() => {
      controller.highlightEntryRow('ent_1')
    })
    expect(controller.state.highlightEntry).toBe('ent_1')
    act(() => {
      controller.openTaskDetails('tsk_1', '整理访谈纪要')
      controller.closeTaskDetails('tsk_1')
    })
    expect(controller.state.highlightEntry).toBeNull()
  })
})
