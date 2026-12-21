// @vitest-environment jsdom
// 搜索结果打开的记录：目的地里那一条带 data-highlight 并滚到视口中间（spec/search.md 4.3，审查 #23）。
// 收件箱、项目时间线、任务详情里的记录行都要读 state.highlightEntry。
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import type { ProjectDetail, SearchHit } from '../../../src/shared/types.ts'
import { openSearchHit } from '../../../src/app/renderer/main/search-model.ts'
import {
  disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, project, settle, task, taskDetail,
} from './helpers.tsx'

beforeAll(installDomStubs)
afterEach(() => {
  cleanup()
  disposeControllers()
  vi.restoreAllMocks()
})

function hitOf(id: string, owner: Partial<Pick<SearchHit, 'taskId' | 'projectId'>> = {}): SearchHit {
  return { kind: 'entry', id, snippet: '蓝鲸', at: 1, taskId: null, taskTitle: null, projectId: null, projectName: null, sourceKind: 'user', ...owner }
}

/** 哪些元素被调过 scrollIntoView。 */
function scrolledElements(spy: { mock: { contexts: unknown[] } }): Element[] {
  return spy.mock.contexts.filter((context): context is Element => context instanceof Element)
}

const highlighted = (): string[] => Array.from(document.querySelectorAll('[data-highlight]')).map(element => element.getAttribute('data-entry') ?? '')

describe('记录行高亮', () => {
  it('收件箱：数据先到，高亮后设（快速查找回车）：那一行带高亮并滚到中间', async () => {
    const A = entry({ id: 'ent_a', body: '买猫粮' })
    const B = entry({ id: 'ent_b', body: '蓝鲸项目的访谈' })
    const bridge = mainBridge().handle('entries.inbox', () => ok([entryView(A), entryView(B)]))
    const { controller } = await mountMain(bridge)
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    act(() => {
      openSearchHit(controller, hitOf('ent_b'), 'finder', '搜索')
    })
    await settle()
    expect(highlighted()).toEqual(['ent_b'])
    expect(scrolledElements(spy).map(element => element.getAttribute('data-entry'))).toEqual(['ent_b'])
    expect(spy).toHaveBeenCalledWith({ block: 'center' })
  })

  it('收件箱：只滚一次，之后别的行变化不把列表拉回来', async () => {
    const entries = [entry({ id: 'ent_a', body: '买猫粮' }), entry({ id: 'ent_b', body: '蓝鲸项目的访谈' })]
    const bridge = mainBridge().handle('entries.inbox', () => ok(entries.map(item => entryView(item))))
    const { controller } = await mountMain(bridge, { name: 'inbox' })
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    act(() => {
      controller.highlightEntryRow('ent_b')
    })
    await settle()
    entries.shift()
    act(() => {
      controller.bump(['entries'])
    })
    await settle()
    expect(scrolledElements(spy)).toHaveLength(1)
  })

  it('项目时间线：展开时间线栏，目标那一条带高亮并滚到中间', async () => {
    const target = entry({ id: 'ent_t', body: '蓝鲸项目的第一次访谈', projectId: 'prj_1' })
    const others = Array.from({ length: 5 }, (_, index) => entry({ id: `ent_${index}`, body: `第 ${index} 条记录`, projectId: 'prj_1' }))
    const detail: ProjectDetail = {
      project: project({ id: 'prj_1', name: '方案验证' }),
      tasks: [],
      timeline: [...others, target].map((item, index) => ({ kind: 'entry' as const, at: 100 - index, entry: entryView(item, { projectName: '方案验证' }) })),
      duplicateName: false, planned: { count: 0, durationMs: 0 },
    }
    const bridge = mainBridge().handle('projects.get', () => ok(detail))
    const { controller } = await mountMain(bridge)
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    act(() => {
      openSearchHit(controller, hitOf('ent_t', { projectId: 'prj_1' }), 'finder', '搜索')
    })
    await settle()
    const inTimeline = document.querySelector('aside [data-entry="ent_t"]')
    expect(inTimeline).not.toBeNull()
    expect(inTimeline?.hasAttribute('data-highlight')).toBe(true)
    expect(document.querySelectorAll('aside [data-highlight]')).toHaveLength(1)
    expect(scrolledElements(spy)).toContain(inTimeline)
  })

  it('任务详情：记录行带高亮并滚到中间', async () => {
    const item = task({ id: 'tsk_1', title: '整理访谈', projectId: null })
    const target = entry({ id: 'ent_t', body: '蓝鲸项目的第一次访谈', taskId: 'tsk_1' })
    const bridge = mainBridge()
      .handle('tasks.detail', () => ok(taskDetail(item, {
        entries: [entryView(entry({ id: 'ent_x', body: '别的记录', taskId: 'tsk_1' })), entryView(target)],
      })))
    const { controller } = await mountMain(bridge)
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView')
    act(() => {
      openSearchHit(controller, hitOf('ent_t', { taskId: 'tsk_1' }), 'finder', '搜索')
    })
    await settle()
    expect(highlighted()).toEqual(['ent_t'])
    expect(scrolledElements(spy).map(element => element.getAttribute('data-entry'))).toContain('ent_t')
  })
})
