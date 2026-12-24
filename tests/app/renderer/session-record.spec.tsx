// @vitest-environment jsdom
// 专注记录详情（专注页、侧栏会话卡点开）里再弹出的对话框（删除会话的确认、记一条）要叠在详情上面：
// 详情由 MainApp 里的 SessionRecordHost 画，排在 ComposerHost、ConfirmHost 之前。原来各处自己 portal 到 .db-app 末尾，
// DOM 顺序在它们后面，同样的 z-index 下详情盖住确认框，Esc 也先关了详情。
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  at, disposeControllers, entry, entryView, installDomStubs, mainBridge, mountMain, ok, project, session, settle, type FakeBridge,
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
  it('专注页：「删除专注…」的确认框叠在详情上面，焦点在它里面，Esc 先关确认框，详情还在', async () => {
    const bridge = recordBridge()
    await mountMain(bridge, { name: 'focus' })
    fireEvent.click(screen.getByRole('button', { name: /^独立专注 09:30/ }))
    await settle()
    const record = screen.getByRole('dialog', { name: /独立专注/ })
    fireEvent.click(within(record).getByRole('button', { name: '删除专注…' }))
    await settle()
    const confirm = screen.getByRole('alertdialog', { name: '删除这段专注？' })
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

  it('侧栏会话卡：点独立专注打开详情，「记一条」同样叠在详情上面（进行中的会话没有「删除专注…」）', async () => {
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

describe('专注记录详情里的项目', () => {
  it('独立专注：选中项目就保存，详情、历史行和删除确认都按这个项目显示；再选「无项目」清空', async () => {
    const reading = project({ id: 'prj_read', name: '阅读', color: 5 })
    let projectId: string | null = null
    const bridge = recordBridge()
      .handle('projects.list', () => ok([reading, project({ id: 'prj_old', name: '旧项目', archivedAt: 1 })]))
      .handle('sessions.detail', () => ok({
        session: { ...STANDALONE, ...(projectId === null ? {} : { projectId }) },
        taskTitle: null,
        projectName: projectId === null ? null : reading.name,
        entries: [entryView(entry({ sessionId: STANDALONE.id, taskId: null, projectId }))],
      }))
      .handle('focus.history', () => ok({
        items: [{
          startedAt: STANDALONE.startedAt, id: STANDALONE.id, endedAt: STANDALONE.endedAt, durationMs: 30 * 60_000, status: 'ended',
          taskId: null, taskTitle: null, blockId: null, focusTitle: null, reconcilePending: false,
          projectName: projectId === null ? null : reading.name, projectColor: projectId === null ? null : reading.color,
        }],
        next: null,
      }))
      .handle('sessions.setProject', (params) => {
        projectId = params.projectId
        return ok(STANDALONE)
      })
    await mountMain(bridge, { name: 'focus' })
    const row = screen.getByRole('button', { name: /^独立专注 09:30/ })
    expect(row.textContent).toContain('· 独立专注')
    expect(row.querySelector('[data-standalone]')).not.toBeNull()
    fireEvent.click(row)
    await settle()
    const record = screen.getByRole('dialog', { name: /独立专注/ })
    const field = within(record).getByRole('combobox', { name: '项目' })
    expect(field.textContent).toContain('无项目')
    fireEvent.click(field)
    await settle()
    expect(screen.queryByRole('option', { name: /旧项目/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /阅读/ }))
    await settle()
    expect(bridge.callsTo('sessions.setProject')).toEqual([{ id: STANDALONE.id, projectId: reading.id }])
    expect(field.textContent).toContain('阅读')
    expect(record.textContent).toContain('这些想法归在同一个项目')
    const moved = document.querySelector<HTMLElement>('.db-log-row')!
    expect(moved.textContent).toContain('· 阅读')
    expect(moved.querySelector('[data-standalone]')).toBeNull()

    fireEvent.click(within(record).getByRole('button', { name: '删除专注…' }))
    await settle()
    const confirm = screen.getByRole('alertdialog')
    expect(confirm.textContent).toContain('留在项目里')
    expect(confirm.textContent).not.toContain('收件箱')
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    await settle()

    fireEvent.click(field)
    await settle()
    fireEvent.click(screen.getByRole('option', { name: /无项目/ }))
    await settle()
    expect(bridge.callsTo('sessions.setProject').at(-1)).toEqual({ id: STANDALONE.id, projectId: null })
    expect(record.textContent).toContain('同时在收件箱里')
  })

  it('项目页时间线列出归到它的独立专注，点开是专注记录详情', async () => {
    const reading = project({ id: 'prj_read', name: '阅读' })
    const value = { ...STANDALONE, focusTitle: '读论文', projectId: reading.id }
    const bridge = recordBridge(value).handle('projects.get', () => ok({
      project: reading, tasks: [], timeline: [{ kind: 'session', at: value.startedAt, session: value, taskTitle: null }],
      duplicateName: false, planned: { count: 0, durationMs: 0 },
    }))
    const { controller } = await mountMain(bridge, { name: 'project', id: reading.id })
    if (screen.queryByRole('complementary', { name: '时间线' }) === null) fireEvent.click(screen.getByRole('button', { name: '展开时间线' }))
    const link = document.querySelector<HTMLElement>(`[data-tl="session:${value.id}"] button`)!
    expect(link.textContent).toContain('读论文')
    fireEvent.click(link)
    await settle()
    expect(controller.state.sessionRecord).toEqual({ id: value.id, title: '读论文' })
  })

  it('挂了任务的专注没有项目选择', async () => {
    const value = session({ id: 'wss_task', taskId: 'tsk_a' })
    const bridge = recordBridge(value).handle('sessions.detail', () => ok({ session: value, taskTitle: '写周报', projectName: '工作', entries: [] }))
    const { controller } = await mountMain(bridge, { name: 'focus' })
    act(() => {
      controller.openSessionRecord(value.id, '写周报')
    })
    await settle()
    const record = screen.getByRole('dialog', { name: '写周报' })
    expect(record.textContent).toContain('累计')
    expect(within(record).queryByRole('combobox', { name: '项目' })).toBeNull()
  })
})
