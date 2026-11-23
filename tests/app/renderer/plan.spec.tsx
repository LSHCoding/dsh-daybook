// @vitest-environment jsdom
// 规划页（需求 P-01 至 P-04、5.9、路径 D 4.6，design-spec 10.8）：没有窗口不能生成、生成前的预览与请求、输入离开页面后还在、
// 生成的进度与失败；草案按天列出、校验的问题逐条写明、有问题的默认不勾选、确认不了的不能勾（AT-22）；
// 确认清单（新任务的全部字段、一起创建的新任务、重叠逐条「仍然创建」）、结果汇总（不显示全部完成）；改时间、改新任务；修改要求再生成。
// 重试发出的总是用户看过预览的输入（红线 4）：新建规划的「重试」按表单现在的输入发；修改再生成失败后修改要求不丢，
// 「重试」打开表单、按那次的输入预填。换版本时页面留着这一版，焦点不丢。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { AppParams } from '../../../src/shared/app-api.ts'
import type { ConfirmOutcome, MaterialPreview, PlanDetail } from '../../../src/shared/types.ts'
import {
  at, disposeControllers, fail, inputOutsideAct, installDomStubs, mainBridge, mountMain, ok, prefs, project, settle, task, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { ENTRY_1, ENTRY_2, fid, item, onlineStatus, preview, PROJECT_ID } from './ai-fixtures.ts'
import { jobView, meeting, PLAN_ID, PLAN_VERSION_1, planDetail, TASK_A, TASK_B } from './review-fixtures.ts'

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
  checkUnhandled()
})

interface Setup {
  detail?: () => PlanDetail
  confirm?: (items: Array<{ kind: 'block' | 'newTask'; index: number; acceptOverlap?: boolean }>) => ConfirmOutcome[]
}

/**
 * 规划预览：和 plans.preview 一样，任务的勾选只决定发不发说明（exclusion: description），已有安排不能排除（none），
 * 规划预览里没有项目和会话。
 */
function planPreview(): MaterialPreview {
  return preview({
    scopeLabel: '规划 · 11-11 至 11-17',
    groups: [
      { type: 'project', items: [] },
      {
        type: 'task',
        exclusion: 'description',
        items: [
          item('task', TASK_A, '实现最小对照', { excerpt: '只做一个对照组' }),
          item('task', TASK_B, '整理结果'),
        ],
      },
      {
        type: 'block',
        exclusion: 'none',
        items: [
          item('block', fid('blk', 1), '11-12 14:00–15:00', { excerpt: '已有安排（只发送起止时间，不发送标题）' }),
          item('block', fid('blk', 2), '11-13 09:30–10:00 实现最小对照'),
        ],
      },
      { type: 'session', items: [] },
      { type: 'entry', items: [item('entry', ENTRY_1, '11-11 10:42', { excerpt: '今天原本要实现，但发现评价标准还没有明确。', sourceKind: 'user' })] },
    ],
  })
}

function planBridge(setup: Setup = {}): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(onlineStatus()))
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('tasks.list', () => ok([
      taskItem(task({ id: TASK_A, title: '实现最小对照', dueDate: '2026-11-13', estimateMinutes: 240 }), { projectName: '方案验证' }),
      taskItem(task({ id: TASK_B, title: '整理结果' })),
    ]))
    .handle('plans.list', () => ok([]))
    .handle('plans.preview', () => ok(planPreview()))
    .handle('plans.generate', () => ok({ jobId: 'plan-job-1' }))
    .handle('plans.get', () => ok(setup.detail?.() ?? planDetail()))
    .handle('plans.editItem', () => ok(planDetail()))
    .handle('plans.confirmSelected', params => ok(setup.confirm?.(params.items) ?? params.items.map((item, i) => ({
      id: `prp_${i}`, ok: true as const, result: [{ type: item.kind === 'newTask' ? 'task' as const : 'block' as const, id: `obj_${i}` }], alreadyDone: false,
    }))))
    .handle('blocks.range', () => ok({ blocks: [meeting()], dueTasks: [] }))
    .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
    .handle('gen.jobs', () => ok([]))
    .handle('gen.markSeen', () => ok({}))
}

function disabled(element: HTMLElement): boolean {
  return element instanceof HTMLButtonElement && element.disabled
}

function checked(element: HTMLElement): boolean {
  return element instanceof HTMLInputElement && element.checked
}

function inputDisabled(element: HTMLElement): boolean {
  return element instanceof HTMLInputElement && element.disabled
}

function row(key: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.db-plan-draft [data-key="${key}"]`)
  if (element === null) throw new Error(`missing row ${key}`)
  return element
}

async function addWindow(day: string, start: string, end: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: `为 ${day} 添加时间段` }))
  fireEvent.change(screen.getAllByLabelText(`${day} 开始`).at(-1)!, { target: { value: start } })
  fireEvent.change(screen.getAllByLabelText(`${day} 结束`).at(-1)!, { target: { value: end } })
  await settle()
}

describe('规划的输入（P-01）', () => {
  it('没有窗口不能生成，提示先给出可用时间；没有窗口时不读预览', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan' })
    expect(screen.getByText('请先给出可用时间：至少为一天填一段。')).toBeTruthy()
    expect(disabled(screen.getByRole('button', { name: '生成规划' }))).toBe(true)
    expect(bridge.callsTo('plans.preview')).toEqual([])
  })

  it('填了窗口：生成前先看预览（默认全部未完成任务），生成时发出同一份请求', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan' })
    await addWindow('11-12 周四', '09:30', '12:00')
    const request = {
      horizon: 'next7', startDate: '2026-11-11', windows: [{ date: '2026-11-12', start: '09:30', end: '12:00' }],
      taskIds: [TASK_A, TASK_B], includeEntries: false, exclusions: [], truncate: false,
    }
    expect(bridge.callsTo('plans.preview').at(-1)).toEqual({ request })
    expect(screen.getByText('将发送的材料')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '生成规划' }))
    await settle()
    expect(bridge.callsTo('plans.generate')).toEqual([{ request, hostId: 'host-web' }])
    expect(screen.getByText('正在生成规划…')).toBeTruthy()
  })

  it('取消勾选任务、纳入记录都进请求；结束早于开始时不能生成', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan' })
    await addWindow('11-12 周四', '14:00', '09:00')
    expect(screen.getByText('结束必须晚于开始')).toBeTruthy()
    expect(screen.getByText('有时间段没填完整，或结束早于开始，请先改正。')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('11-12 周四 结束'), { target: { value: '18:00' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '整理结果' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '纳入这些任务的记录' }))
    await settle()
    expect(bridge.callsTo('plans.preview').at(-1)?.request).toMatchObject({ taskIds: [TASK_A], includeEntries: true })
  })

  it.each([false, true])('规划日期跨过午夜后回到今天（期间离开页面：%s）', async (leavePage) => {
    let now = at('2026-11-11', '23:58')
    const bridge = planBridge()
    const { controller } = await mountMain(bridge, { name: 'plan' }, { now: () => now })
    fireEvent.click(screen.getByRole('radio', { name: '一天' }))
    await addWindow('11-11 周三', '09:30', '12:00')
    expect(disabled(screen.getByRole('button', { name: '生成规划' }))).toBe(false)
    if (leavePage) {
      controller.navigate({ name: 'week' })
      await settle()
    }

    now = at('2026-11-12', '00:01')
    act(() => {
      controller.setTimeZone(controller.state.tz)
      if (leavePage) controller.navigate({ name: 'plan' })
    })
    await settle()
    expect(screen.getByLabelText('日期')).toHaveProperty('value', '2026-11-12')
    const generate = screen.getByRole('button', { name: '生成规划' })
    expect(disabled(generate)).toBe(true)
    fireEvent.click(generate)
    await settle()
    expect(bridge.callsTo('plans.generate')).toEqual([])

    await addWindow('11-12 周四', '09:30', '12:00')
    fireEvent.click(generate)
    await settle()
    expect(bridge.callsTo('plans.generate').at(-1)?.request).toMatchObject({
      startDate: '2026-11-12', windows: [{ date: '2026-11-12', start: '09:30', end: '12:00' }],
    })
  })

  it('离开规划页再回来，填过的窗口还在（AT-24 不丢输入）', async () => {
    const { controller } = await mountMain(planBridge(), { name: 'plan' })
    await addWindow('11-13 周五', '09:30', '12:00')
    controller.navigate({ name: 'week' })
    await settle()
    controller.navigate({ name: 'plan' })
    await settle()
    expect(screen.getByLabelText('11-13 周五 开始')).toHaveProperty('value', '09:30')
  })

  it('生成失败：写明原因、日历没有变化、输入都还在；「重试」按表单里的输入再发（没改过就和第一次一样）；完成时跳到那份规划', async () => {
    let next = 0
    const bridge = planBridge().handle('plans.generate', () => ok({ jobId: `plan-job-${++next}` }))
    const { controller } = await mountMain(bridge, { name: 'plan' })
    await addWindow('11-12 周四', '09:30', '12:00')
    fireEvent.click(screen.getByRole('button', { name: '生成规划' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'plan-job-1', kind: 'plan', state: 'error', error: { code: 'daybook/llm/rate-limit' } })
    await settle()
    expect(screen.getByText('规划没有生成')).toBeTruthy()
    expect(screen.getByText('模型服务限流或额度不足，请稍后再试')).toBeTruthy()
    expect(screen.getByText('日历和任务都没有变化；输入都还在，可以重试。')).toBeTruthy()
    expect(bridge.callsTo('plans.generate')).toHaveLength(1)
    // 卡片在输入的表单里，「重试」紧挨着发送目标行。
    const card = screen.getByRole('region', { name: '规划没有生成' })
    expect(card.closest('.db-plan-inputs')).not.toBeNull()
    expect(card.nextElementSibling?.classList.contains('db-send-target')).toBe(true)
    fireEvent.click(within(card).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('plans.generate')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    // 失败的那条被这一次取代。
    expect(bridge.callsTo('gen.markSeen')).toContainEqual({ jobId: 'plan-job-1' })
    bridge.emit('gen.progress', { jobId: 'plan-job-2', kind: 'plan', state: 'done', planId: PLAN_ID, versionId: PLAN_VERSION_1 })
    await settle()
    expect(controller.state.page).toEqual({ name: 'plan', id: PLAN_ID })
    expect(bridge.callsTo('gen.markSeen')).toContainEqual({ jobId: 'plan-job-2' })
  })

  it('失败后改了输入（不纳入记录、少一个任务）：「重试」按表单现在显示的发出（红线 4），不是第一次的请求', async () => {
    let next = 0
    const bridge = planBridge().handle('plans.generate', () => ok({ jobId: `plan-job-${++next}` }))
    await mountMain(bridge, { name: 'plan' })
    await addWindow('11-12 周四', '09:30', '12:00')
    fireEvent.click(screen.getByRole('checkbox', { name: '纳入这些任务的记录' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '生成规划' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'plan-job-1', kind: 'plan', state: 'error', error: { code: 'daybook/llm/rate-limit' } })
    await settle()
    fireEvent.click(screen.getByRole('checkbox', { name: '纳入这些任务的记录' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '整理结果' }))
    await settle()
    const visible = bridge.callsTo('plans.preview').at(-1)?.request
    expect(visible).toMatchObject({ taskIds: [TASK_A], includeEntries: false })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('plans.generate')
    expect(calls[0]?.request).toMatchObject({ taskIds: [TASK_A, TASK_B], includeEntries: true })
    expect(calls[1]?.request).toEqual(visible)
  })

  it('窗口重新载入后从 gen.jobs 恢复的、已经生成还没看的规划，可以从规划页打开', async () => {
    const done = jobView({ jobId: 'old-plan', kind: 'plan', state: 'done', chars: 900, target: { id: PLAN_ID, versionId: PLAN_VERSION_1 } })
    const bridge = planBridge().handle('gen.jobs', () => ok([done]))
    const { controller } = await mountMain(bridge, { name: 'plan' })
    const card = screen.getByRole('region', { name: '规划已生成' })
    fireEvent.click(within(card).getByRole('button', { name: '查看' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'plan', id: PLAN_ID })
    expect(bridge.callsTo('gen.markSeen')).toContainEqual({ jobId: 'old-plan' })
  })
})

describe('规划的预览（红线 4：显示不发送的就真的不发送）', () => {
  it('已有安排总会发送、不能勾掉；任务的勾选只决定发不发说明，没有说明的任务不能勾', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan' })
    await addWindow('11-12 周四', '09:30', '12:00')
    fireEvent.click(screen.getByRole('button', { name: '展开计划时间块' }))
    fireEvent.click(screen.getByRole('button', { name: '展开任务' }))
    await settle()
    const blocks = screen.getByRole('list', { name: '计划时间块' })
    expect(within(blocks).queryAllByRole('checkbox')).toEqual([])
    expect(blocks.textContent).toContain('11-13 09:30–10:00 实现最小对照')
    expect(document.querySelector('[data-note="always-sent"]')?.textContent).toContain('总会发送、不能排除')
    expect(document.querySelector('[data-note="task-cascade"]')).toBeNull()
    expect(document.querySelector('[data-note="description-only"]')?.textContent).toContain('任务本身照常发送')
    const tasks = screen.getByRole('list', { name: '任务' })
    expect(inputDisabled(within(tasks).getByRole('checkbox', { name: /^整理结果$/ }))).toBe(true)
    fireEvent.click(within(tasks).getByRole('checkbox', { name: /^实现最小对照只做一个对照组/ }))
    await settle()
    expect(within(screen.getByRole('list', { name: '任务' })).getByText('不发送说明')).toBeTruthy()
    expect(within(screen.getByRole('list', { name: '任务' })).queryByText('已排除')).toBeNull()
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([TASK_A])
  })
})

describe('草案（P-02、P-04、AT-22）', () => {
  it('按天列出；问题逐条写明原因；有问题的默认不勾选，确认不了的不能勾', async () => {
    await mountMain(planBridge(), { name: 'plan', id: PLAN_ID })
    expect(screen.getByRole('heading', { name: '规划 · 未来七天 · 11-11 至 11-17' })).toBeTruthy()
    expect(screen.getByText('11-12 周四')).toBeTruthy()
    expect(checked(within(row('block.0')).getByRole('checkbox'))).toBe(true)
    const overlap = row('block.1')
    expect(checked(within(overlap).getByRole('checkbox'))).toBe(false)
    expect(within(overlap).getByText('与已有安排重叠：')).toBeTruthy()
    expect(within(overlap).getByText('11-12 14:00–15:00 · 周会')).toBeTruthy()
    const past = row('block.3')
    expect(inputDisabled(within(past).getByRole('checkbox'))).toBe(true)
    expect(within(past).getByText('开始时间已经过去')).toBeTruthy()
    expect(within(past).getByText('超出了你给的可用时间')).toBeTruthy()
    expect(within(past).getByText('这条要先编辑时间或任务才能确认。')).toBeTruthy()
    expect(within(row('block.2')).getByText('新任务「跑 30 分钟对照」')).toBeTruthy()
    expect(checked(within(row('newTask.0')).getByRole('checkbox'))).toBe(true)
    expect(screen.getByTestId('plan-unscheduled').textContent).toContain('周会纪要：没有给预计投入')
    expect(screen.getByTestId('plan-assumptions').textContent).toContain('周末不安排')
    expect(screen.getByTestId('usage').textContent).toContain('合计 4,300')
    expect(screen.getByRole('button', { name: '确认所选（3）' })).toBeTruthy()
  })

  it('确认所选：先列出将创建的清单（新任务的全部字段在前），确认后汇总', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '确认所选（3）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 3 项' })
    const items = within(within(dialog).getByRole('list', { name: '将创建的内容' })).getAllByRole('listitem')
    expect(items[0]?.textContent).toContain('跑 30 分钟对照')
    expect(items[0]?.textContent).toContain('无截止日期')
    expect(items[0]?.textContent).toContain('30 分钟')
    expect(items[0]?.textContent).toContain('把实现拆小')
    expect(items[1]?.textContent).toContain('11-12 09:30–11:30 · 实现最小对照')
    expect(bridge.callsTo('plans.confirmSelected')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（3）' }))
    await settle()
    expect(bridge.callsTo('plans.confirmSelected')).toEqual([{
      versionId: PLAN_VERSION_1,
      items: [{ kind: 'newTask', index: 0 }, { kind: 'block', index: 0 }, { kind: 'block', index: 2 }],
    }])
    expect(screen.getByTestId('plan-outcome').textContent).toContain('已创建 3 条')
    expect(within(row('block.0')).getByText('已创建')).toBeTruthy()
    expect(inputDisabled(within(row('block.0')).getByRole('checkbox'))).toBe(true)
  })

  it('连点两下「确认创建」只确认一次，汇总是这一次的结果', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '确认所选（3）' }))
    const create = within(screen.getByRole('dialog')).getByRole('button', { name: '确认创建（3）' })
    fireEvent.click(create)
    fireEvent.click(create)
    await settle()
    expect(bridge.callsTo('plans.confirmSelected')).toHaveLength(1)
    expect(screen.getByTestId('plan-outcome').textContent).toContain('已创建 3 条')
  })

  it('勾上重叠的一条：清单里列出重叠的块，逐条选「仍然创建」才带上（已有安排不被移动）', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.1')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（4）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 4 项' })
    expect(within(dialog).getByText('与已有安排或这一批里的其他建议重叠：')).toBeTruthy()
    expect(within(dialog).getByText('11-12 14:00–15:00 · 周会')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '与已有安排重叠，仍然创建' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（4）' }))
    await settle()
    expect(bridge.callsTo('plans.confirmSelected')[0]?.items).toContainEqual({ kind: 'block', index: 1, acceptOverlap: true })
  })

  it('取消勾选新任务、但引用它的块勾着：新任务只随时间块确认并写明「将同时创建」', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('newTask.0')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '确认所选（2）' }))
    const dialog = screen.getByRole('dialog', { name: '确认所选：将创建 3 项' })
    expect(within(dialog).getByText('将同时创建任务「跑 30 分钟对照」')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建（3）' }))
    await settle()
    expect(bridge.callsTo('plans.confirmSelected')[0]?.items).toEqual([
      { kind: 'newTask', index: 0, onlyWithBlock: true }, { kind: 'block', index: 0 }, { kind: 'block', index: 2 },
    ])
  })

  it('有没创建的就不说全部完成：写明已创建几条、哪条没创建、为什么', async () => {
    const bridge = planBridge({
      confirm: items => items.map((item, i): ConfirmOutcome => (item.kind === 'block' && item.index === 0
        ? { id: `prp_${i}`, ok: false, error: { code: 'daybook/proposal/needs-decision' }, overlaps: [meeting()] }
        : { id: `prp_${i}`, ok: true, result: [{ type: 'task', id: `obj_${i}` }], alreadyDone: false })),
    })
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '确认所选（3）' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认创建（3）' }))
    await settle()
    const outcome = screen.getByTestId('plan-outcome')
    expect(outcome.textContent).toContain('已创建 2 条，1 条未创建')
    expect(within(outcome).getByRole('list', { name: '未创建' }).textContent).toContain('11-12 09:30–11:30 · 实现最小对照')
    // 这一条再确认时要对着主进程报的重叠决定（AT-23：生成之后日历变了）。
    fireEvent.click(screen.getByRole('button', { name: '确认所选（1）' }))
    expect(within(screen.getByRole('dialog')).getByRole('checkbox', { name: '与已有安排重叠，仍然创建' })).toBeTruthy()
  })

  it('夏令时重复小时内的规划块只改任务时保留原起止', async () => {
    const startAt = Date.parse('2026-11-01T06:00:00Z')
    const endAt = Date.parse('2026-11-01T06:30:00Z')
    const detail = planDetail()
    detail.version.checks = detail.version.checks.map(check => (check.index === 0 ? { ...check, startAt, endAt } : check))
    const bridge = planBridge({ detail: () => detail })
    await mountMain(bridge, { name: 'plan', id: PLAN_ID }, { tz: 'America/New_York' })
    const block = row('block.0')
    fireEvent.click(within(block).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(block).getByRole('combobox', { name: '任务' }), { target: { value: TASK_B } })
    fireEvent.click(within(block).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([
      { versionId: PLAN_VERSION_1, key: 'block.0', edit: { startAt, endAt, taskId: TASK_B } },
    ])
  })

  it('改一条的时间：存进这一版，主进程重新校验', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    const block = row('block.0')
    fireEvent.click(within(block).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(block).getByLabelText('开始'), { target: { value: '10:00' } })
    fireEvent.change(within(block).getByLabelText('结束'), { target: { value: '11:00' } })
    fireEvent.click(within(block).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([{
      versionId: PLAN_VERSION_1, key: 'block.0', edit: { startAt: at('2026-11-12', '10:00'), endAt: at('2026-11-12', '11:00'), taskId: TASK_A },
    }])
    expect(screen.getByText('已保存修改，并重新校验')).toBeTruthy()
  })

  it('把规划建议改成全天，提交当天 00:00 到次日 00:00', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    const block = row('block.0')
    fireEvent.click(within(block).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(block).getByLabelText('开始'), { target: { value: '00:00' } })
    fireEvent.change(within(block).getByLabelText('结束'), { target: { value: '00:00' } })
    fireEvent.click(within(block).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([{
      versionId: PLAN_VERSION_1, key: 'block.0', edit: { startAt: at('2026-11-12', '00:00'), endAt: at('2026-11-13', '00:00'), taskId: TASK_A },
    }])
  })

  it('改候选新任务的标题和项目', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    const newTask = row('newTask.0')
    fireEvent.click(within(newTask).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(newTask).getByRole('textbox', { name: '标题' }), { target: { value: '跑一个小对照' } })
    fireEvent.change(within(newTask).getByRole('combobox', { name: '项目' }), { target: { value: PROJECT_ID } })
    fireEvent.click(within(newTask).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([{
      versionId: PLAN_VERSION_1, key: 'newTask.0', edit: { newTaskTitle: '跑一个小对照', newTaskProjectId: PROJECT_ID },
    }])
  })

  it('修改要求再生成：写了要求才能生成，按这一版的输入带上要求和规划 ID', async () => {
    const bridge = planBridge()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    expect(screen.getByText(/这一版发送的任务或记录之后被修改、排除、删除或截取/)).toBeTruthy()
    const generate = screen.getByRole('button', { name: '生成新版本' })
    expect(disabled(generate)).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三上午留给周会准备' } })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
    const { request } = planDetail().version
    expect(bridge.callsTo('plans.generate')).toEqual([{
      request: {
        horizon: request.horizon, startDate: request.startDate, windows: request.windows, taskIds: request.taskIds,
        includeEntries: false, exclusions: [], truncate: false,
      },
      planId: PLAN_ID,
      note: '周三上午留给周会准备',
      baseVersionId: PLAN_VERSION_1,
      hostId: 'host-web',
    }])
  })

  it('重新打开规划页：已经确认创建的条目照样标为「已创建」、不能再勾；模型引用了没发送的来源只提示', async () => {
    const base = planDetail()
    const detail: PlanDetail = {
      ...base,
      version: {
        ...base.version,
        checks: base.version.checks.map(check => (check.index === 2 ? { ...check, invalidSources: [fid('ent', 9)] } : check)),
      },
      items: {
        'block.0': { proposalId: 'prp_a', status: 'created', result: [{ type: 'block', id: 'blk_created' }] },
        // 上次没确认成、还待确认的不算已创建
        'newTask.0': { proposalId: 'prp_b', status: 'pending', result: null },
      },
    }
    await mountMain(planBridge({ detail: () => detail }), { name: 'plan', id: PLAN_ID })
    expect(within(row('block.0')).getByText('已创建')).toBeTruthy()
    expect(inputDisabled(within(row('block.0')).getByRole('checkbox'))).toBe(true)
    expect(checked(within(row('newTask.0')).getByRole('checkbox'))).toBe(true)
    expect(within(row('block.2')).getByText('提醒：这一条引用了 1 个这次没有发送的来源，引用无效，不影响创建')).toBeTruthy()
    expect(within(row('block.0')).queryByText(/没有发送的来源/)).toBeNull()
    expect(screen.getByRole('button', { name: '确认所选（2）' })).toBeTruthy()
  })
})

describe('模型把任务 ID 写成原型上的键（C26）', () => {
  /** 主进程查不到这些 ID，taskTitles 里没有：普通对象上直接取会拿到 Object.prototype 或函数，React 渲染它时白屏。 */
  function poisoned(id: string): PlanDetail {
    const base = planDetail()
    const output = base.version.output
    return {
      ...base,
      version: {
        ...base.version,
        output: {
          ...output,
          blocks: output.blocks.map((block, index) => (index === 0 ? { ...block, taskId: id } : block)),
          unscheduled: [{ taskId: id, title: '模型写的标题', reason: '' }],
        },
        checks: base.version.checks.map(check => (check.index === 0 ? { ...check, errors: [{ code: 'task-missing' as const }] } : check)),
      },
    }
  }

  for (const id of ['__proto__', 'constructor', 'toString']) {
    it(`taskId 和 unscheduled.taskId 是 ${id}：规划页照常显示「任务不存在」`, async () => {
      await mountMain(planBridge({ detail: () => poisoned(id) }), { name: 'plan', id: PLAN_ID })
      expect(screen.queryByTestId('page-failed')).toBeNull()
      expect(within(row('block.0')).getByText('（任务不存在）')).toBeTruthy()
      expect(inputDisabled(within(row('block.0')).getByRole('checkbox'))).toBe(true)
      // 未安排的条目查不到任务时用模型给的标题，reason 为空时只有这个标题。
      expect(screen.getByTestId('plan-unscheduled').textContent).toContain('模型写的标题')
    })
  }

  it('编辑框的任务下拉框里没有这个 ID，照常能打开', async () => {
    await mountMain(planBridge({ detail: () => poisoned('__proto__') }), { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
    await settle()
    expect(within(row('block.0')).getByRole('combobox')).toBeTruthy()
  })

  for (const [name, id] of [['__proto__', '__proto__'], ['已删除任务的 ID', fid('tsk', 99)]] as const) {
    it(`块的任务是${name}：下拉框显示占位项，不改任务直接保存不发出这个 ID，选了任务才能保存`, async () => {
      const bridge = planBridge({ detail: () => poisoned(id) })
      await mountMain(bridge, { name: 'plan', id: PLAN_ID })
      fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
      await settle()
      const select = within(row('block.0')).getByRole<HTMLSelectElement>('combobox', { name: '任务' })
      expect(select.value).toBe('')
      expect(select.selectedOptions[0]?.textContent).toBe('选择任务')
      fireEvent.click(within(row('block.0')).getByRole('button', { name: '保存' }))
      await settle()
      expect(bridge.callsTo('plans.editItem')).toEqual([])
      expect(within(row('block.0')).getByText('请填写日期、开始、结束和任务')).toBeTruthy()

      fireEvent.change(select, { target: { value: TASK_B } })
      fireEvent.click(within(row('block.0')).getByRole('button', { name: '保存' }))
      await settle()
      expect(bridge.callsTo('plans.editItem').map(call => call.edit.taskId)).toEqual([TASK_B])
    })
  }
})

describe('修改要求再生成失败（AT-24 不丢输入、红线 4）', () => {
  async function failRevision(bridge: FakeBridge): Promise<void> {
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三上午留给周会准备' } })
    // 在预览里排除一条记录：重试时也要带上。
    fireEvent.click(screen.getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([ENTRY_1])
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'plan-job-1', kind: 'plan', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
  }

  function revisionBridge(): FakeBridge {
    let next = 0
    return planBridge().handle('plans.generate', () => ok({ jobId: `plan-job-${++next}` }))
  }

  it('卡片上写着那句修改要求；「重试」不直接发，打开表单、预填要求和排除项，看过预览再发；失败的那条被取代', async () => {
    const bridge = revisionBridge()
    await failRevision(bridge)
    const card = screen.getByRole('region', { name: '规划没有生成' })
    expect(within(card).getByText('修改要求：周三上午留给周会准备')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '修改要求' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: '重试' }))
    await settle()
    expect(bridge.callsTo('plans.generate')).toHaveLength(1)
    expect(screen.getByRole('textbox', { name: '修改要求' })).toHaveProperty('value', '周三上午留给周会准备')
    const form = screen.getByRole('region', { name: '修改要求再生成' })
    const inForm = within(form).getByRole('region', { name: '规划没有生成' })
    // 失败的卡片挪进表单，外面不再列一次；「重试」紧挨着发送目标行。
    expect(screen.getAllByRole('region', { name: '规划没有生成' })).toHaveLength(1)
    expect(inForm.nextElementSibling?.classList.contains('db-send-target')).toBe(true)
    const first = bridge.callsTo('plans.generate')[0]
    expect(first?.request.exclusions).toEqual([ENTRY_1])
    expect(bridge.callsTo('plans.preview').at(-1)).toEqual({ request: first?.request })
    fireEvent.click(within(inForm).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('plans.generate')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    expect(bridge.callsTo('gen.markSeen')).toContainEqual({ jobId: 'plan-job-1' })
    expect(screen.queryByRole('region', { name: '规划没有生成' })).toBeNull()
    expect(screen.getByText('正在生成规划…')).toBeTruthy()
  })

  it('改了要求再「生成新版本」：按改过的发', async () => {
    const bridge = revisionBridge()
    await failRevision(bridge)
    fireEvent.click(within(screen.getByRole('region', { name: '规划没有生成' })).getByRole('button', { name: '重试' }))
    await settle()
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三全天留空' } })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
    expect(bridge.callsTo('plans.generate').at(-1)?.note).toBe('周三全天留空')
  })

  it('工具栏的「修改要求再生成」也接着那次改：要求不用重写', async () => {
    const bridge = revisionBridge()
    await failRevision(bridge)
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    expect(screen.getByRole('textbox', { name: '修改要求' })).toHaveProperty('value', '周三上午留给周会准备')
    expect(within(screen.getByRole('region', { name: '修改要求再生成' })).getByRole('region', { name: '规划没有生成' })).toBeTruthy()
  })
})

describe('修改再生成完成时的未保存编辑（红线 1：不静默丢失）', () => {
  const V2 = fid('plv', 2)
  const HELD = '新版本已生成，保存或放弃当前编辑后可以切换。'

  /**
   * plans.get 和主进程一样按 versionId 取、不给时取最新的；保存的编辑写进第一版。v2Exclusions 是第二版自己请求里的排除项。
   * holdLatest() 之后读「最新」的请求停在路上（按版本读的照常返回），调用它返回的函数放行。
   */
  function versionWorld(
    count = 1,
    v2Exclusions: readonly string[] = [],
  ): { bridge: FakeBridge; finish: () => Promise<void>; holdLatest: () => () => void } {
    const base = planDetail()
    const world: { count: number; edits: PlanDetail['version']['edits']; heldReads: Array<() => void> | null } = { count, edits: {}, heldReads: null }
    const holdLatest = (): (() => void) => {
      const pending: Array<() => void> = []
      world.heldReads = pending
      return () => {
        world.heldReads = null
        for (const resolve of pending.splice(0)) resolve()
      }
    }
    const read = (versionId?: string): PlanDetail => {
      const versions = world.count === 1
        ? base.versions
        : [...base.versions, { id: V2, versionNo: 2, generatedAt: base.version.generatedAt + 1000 }]
      const summary = { ...base.summary, versionCount: world.count }
      if (versionId === PLAN_VERSION_1 || world.count === 1) {
        return planDetail({ version: { ...base.version, edits: world.edits }, versions, summary })
      }
      const request = { ...base.version.request, exclusions: [...v2Exclusions] }
      return planDetail({ version: { ...base.version, id: V2, versionNo: 2, edits: {}, request }, versions, summary })
    }
    const bridge = planBridge()
      .handle('plans.get', (params) => {
        const value = ok(read(params.versionId))
        const pending = world.heldReads
        if (pending === null || params.versionId !== undefined) return value
        return new Promise<typeof value>((resolve) => {
          pending.push(() => {
            resolve(value)
          })
        })
      })
      .handle('plans.editItem', (params) => {
        world.edits = { ...world.edits, [params.key]: params.edit }
        return ok(read(params.versionId))
      })
    const finish = async (): Promise<void> => {
      world.count = 2
      // 顺序和主进程一样：写入提交后先推 data.changed，再推任务完成。
      act(() => {
        bridge.emit('data.changed', { kinds: ['plans'] })
        bridge.emit('gen.progress', { jobId: 'plan-job-1', kind: 'plan', state: 'done', planId: PLAN_ID, versionId: V2 })
      })
      await settle()
    }
    return { bridge, finish, holdLatest }
  }

  function versionSelect(): HTMLSelectElement {
    return screen.getByRole<HTMLSelectElement>('combobox', { name: '版本' })
  }

  /** plans.generate 停在路上，由测试决定它什么时候、怎样回来。 */
  function holdGenerate(bridge: FakeBridge): { succeed: () => Promise<void>; failWith: (code: string) => Promise<void> } {
    let answer: (result: ReturnType<typeof ok<{ jobId: string }>>) => void = () => undefined
    bridge.handle('plans.generate', () => new Promise((resolve) => {
      answer = resolve
    }))
    const respond = async (result: ReturnType<typeof ok<{ jobId: string }>>): Promise<void> => {
      await act(async () => {
        answer(result)
      })
      await settle()
    }
    return { succeed: () => respond(ok({ jobId: 'plan-job-2' })), failWith: code => respond(fail(code)) }
  }

  async function sendRevision(bridge: FakeBridge): Promise<void> {
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三上午留给周会准备' } })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
  }

  it('改建议块的时间：改动还在、保存写到当前版本、之后能切到新版本；切过去之前任务不记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(row('block.0')).getByLabelText('开始'), { target: { value: '10:17' } })
    await settle()
    // 新版本到来之前就固定：查询「最新」的话内容会先被换掉。
    expect(bridge.callsTo('plans.get').at(-1)).toEqual({ id: PLAN_ID, versionId: PLAN_VERSION_1 })

    await finish()
    expect(within(row('block.0')).getByLabelText('开始')).toHaveProperty('value', '10:17')
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    expect(versionSelect().disabled).toBe(true)
    expect(screen.getByTestId('version-held').textContent).toBe(HELD)
    expect(bridge.callsTo('gen.markSeen')).toEqual([])

    fireEvent.click(within(row('block.0')).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([{
      versionId: PLAN_VERSION_1, key: 'block.0', edit: { startAt: at('2026-11-12', '10:17'), endAt: at('2026-11-12', '11:30'), taskId: TASK_A },
    }])
    // 保存后留在这一版，靠下拉框切到最新的。
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    expect(versionSelect().disabled).toBe(false)
    expect(screen.queryByTestId('version-held')).toBeNull()
    expect(screen.getByText('正在看版本 1，最新的是版本 2。')).toBeTruthy()
    expect(bridge.callsTo('gen.markSeen')).toEqual([])

    fireEvent.change(versionSelect(), { target: { value: V2 } })
    await settle()
    expect(versionSelect().value).toBe(V2)
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'plan-job-1' }])
  })

  it('改候选新任务的标题：文字还在，保存写到当前版本', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('newTask.0')).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(row('newTask.0')).getByRole('textbox', { name: '标题' }), { target: { value: '改过的新任务' } })
    await settle()
    await finish()
    expect(within(row('newTask.0')).getByRole('textbox', { name: '标题' })).toHaveProperty('value', '改过的新任务')
    expect(screen.getByTestId('version-held')).toBeTruthy()
    fireEvent.click(within(row('newTask.0')).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([{
      versionId: PLAN_VERSION_1, key: 'newTask.0', edit: { newTaskTitle: '改过的新任务', newTaskProjectId: null },
    }])
    expect(within(row('newTask.0')).getByText('改过的新任务')).toBeTruthy()
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
  })

  it('放弃编辑后留在当前版本，什么也不写，切到新版本才算看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(row('block.0')).getByLabelText('开始'), { target: { value: '10:17' } })
    await settle()
    await finish()
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('plans.editItem')).toEqual([])
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    expect(versionSelect().disabled).toBe(false)
    expect(bridge.callsTo('gen.markSeen')).toEqual([])
    fireEvent.change(versionSelect(), { target: { value: V2 } })
    await settle()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'plan-job-1' }])
  })

  it('编辑框开着但没改动：和原来一样切到最新的一版，编辑框随版本关闭，任务记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
    await settle()
    await finish()
    expect(versionSelect().value).toBe(V2)
    expect(within(row('block.0')).queryByLabelText('开始')).toBeNull()
    expect(screen.queryByTestId('version-held')).toBeNull()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'plan-job-1' }])
  })

  it('第一次改动之后「最新」的读取回包紧跟着到：固定在这次输入里就完成了，改动还在', async () => {
    const { bridge, finish, holdLatest } = versionWorld()
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(within(row('block.0')).getByRole('button', { name: '编辑' }))
    await settle()
    const release = holdLatest()
    await finish()
    await inputOutsideAct(within(row('block.0')).getByLabelText<HTMLInputElement>('开始'), '10:17', release)
    expect(within(row('block.0')).getByLabelText('开始')).toHaveProperty('value', '10:17')
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    expect(screen.getByTestId('version-held').textContent).toBe(HELD)
  })

  it('「修改要求」写到一半时新版本到达：写的字还在，按新的这一版接着发', async () => {
    const { bridge, finish } = versionWorld()
    // 窗口重载后从主进程恢复的进行中任务没有来历：页面认不出它属于这份规划，「修改要求再生成」照样能打开。
    bridge
      .handle('gen.jobs', () => ok([jobView({ jobId: 'plan-job-1', kind: 'plan', state: 'streaming', chars: 5 })]))
      .handle('plans.generate', () => ok({ jobId: 'plan-job-2' }))
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '修改要求' })
    field.focus()
    fireEvent.change(field, { target: { value: '周三上午留给周会准备' } })
    await settle()
    await finish()
    expect(versionSelect().value).toBe(V2)
    // 还是同一个输入框：文字和焦点都在，用户可以接着打字。
    expect(screen.getByRole('textbox', { name: '修改要求' })).toBe(field)
    expect(field.value).toBe('周三上午留给周会准备')
    expect(document.activeElement).toBe(field)
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
    expect(bridge.callsTo('plans.generate').at(-1)).toMatchObject({ note: '周三上午留给周会准备', baseVersionId: V2 })
  })

  it('发送还没回来时换了版本：按钮不能再点，只发出一次；回来后表单照常关闭', async () => {
    const { bridge } = versionWorld(2)
    const generate = holdGenerate(bridge)
    await sendRevision(bridge)
    expect(bridge.callsTo('plans.generate')).toHaveLength(1)

    // 版本一变，发送按钮那部分重新挂载：发送状态要还在，不然这里又能点一次，主进程不去重，会多出一次模型调用和一个版本。
    fireEvent.change(versionSelect(), { target: { value: PLAN_VERSION_1 } })
    await settle()
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    const button = screen.getByRole<HTMLButtonElement>('button', { name: '生成新版本' })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    await settle()
    expect(bridge.callsTo('plans.generate')).toHaveLength(1)
    expect(bridge.callsTo('plans.generate')[0]).toMatchObject({ note: '周三上午留给周会准备', baseVersionId: V2 })

    await generate.succeed()
    expect(screen.queryByRole('textbox', { name: '修改要求' })).toBeNull()
  })

  it('发送还没回来时新版本到了、请求失败：失败写在页面上，修改要求还在，能按现在这一版再发', async () => {
    const { bridge, finish } = versionWorld()
    const generate = holdGenerate(bridge)
    await sendRevision(bridge)
    await finish()
    expect(versionSelect().value).toBe(V2)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '生成新版本' }).disabled).toBe(true)

    await generate.failWith('daybook/llm/timeout')
    expect(screen.getByRole('alert').textContent).toContain('模型响应超时')
    expect(screen.getByRole('textbox', { name: '修改要求' })).toHaveProperty('value', '周三上午留给周会准备')

    bridge.handle('plans.generate', () => ok({ jobId: 'plan-job-3' }))
    const button = screen.getByRole<HTMLButtonElement>('button', { name: '生成新版本' })
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    await settle()
    expect(bridge.callsTo('plans.generate')).toHaveLength(2)
    expect(bridge.callsTo('plans.generate').at(-1)).toMatchObject({ note: '周三上午留给周会准备', baseVersionId: V2 })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  /** 打开表单、写修改要求，在预览里排除一条过程记录。 */
  async function excludeEntryInForm(bridge: FakeBridge): Promise<void> {
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三上午留给周会准备' } })
    fireEvent.click(screen.getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([ENTRY_1])
  }

  async function sendAndLastRequest(bridge: FakeBridge): Promise<AppParams<'plans.generate'>> {
    fireEvent.click(screen.getByRole('button', { name: '生成新版本' }))
    await settle()
    const sent = bridge.callsTo('plans.generate').at(-1)
    if (sent === undefined) throw new Error('no plans.generate call')
    return sent
  }

  it('在预览里排除了一条记录、新版本到达：排除项还在，发出去的请求里还有这一条（红线 4）', async () => {
    const { bridge, finish } = versionWorld()
    // 恢复的进行中任务：页面认不出它属于这份规划，表单开着，新版本到达时不会被关掉。
    bridge
      .handle('gen.jobs', () => ok([jobView({ jobId: 'plan-job-1', kind: 'plan', state: 'streaming', chars: 5 })]))
      .handle('plans.generate', () => ok({ jobId: 'plan-job-2' }))
    await excludeEntryInForm(bridge)
    await finish()
    expect(versionSelect().value).toBe(V2)
    // 新的这一版的预览也按这个排除项读，用户看到的就是将发送的。
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([ENTRY_1])
    const sent = await sendAndLastRequest(bridge)
    expect(sent).toMatchObject({ baseVersionId: V2, note: '周三上午留给周会准备' })
    expect(sent.request.exclusions).toEqual([ENTRY_1])
  })

  it('在预览里排除了一条记录、换版本下拉框（再换回来）：发出去的请求里还有这一条', async () => {
    const { bridge } = versionWorld(2)
    bridge.handle('plans.generate', () => ok({ jobId: 'plan-job-2' }))
    await excludeEntryInForm(bridge)
    fireEvent.change(versionSelect(), { target: { value: PLAN_VERSION_1 } })
    await settle()
    expect(versionSelect().value).toBe(PLAN_VERSION_1)
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([ENTRY_1])
    fireEvent.change(versionSelect(), { target: { value: V2 } })
    await settle()
    expect(versionSelect().value).toBe(V2)
    const sent = await sendAndLastRequest(bridge)
    expect(sent.baseVersionId).toBe(V2)
    expect(sent.request.exclusions).toEqual([ENTRY_1])
  })

  it('换到的版本自己有排除项：和表单里的合在一起，都不发送', async () => {
    const { bridge, finish } = versionWorld(1, [ENTRY_2])
    bridge
      .handle('gen.jobs', () => ok([jobView({ jobId: 'plan-job-1', kind: 'plan', state: 'streaming', chars: 5 })]))
      .handle('plans.generate', () => ok({ jobId: 'plan-job-2' }))
    await excludeEntryInForm(bridge)
    await finish()
    expect(versionSelect().value).toBe(V2)
    const sent = await sendAndLastRequest(bridge)
    expect([...sent.request.exclusions].sort()).toEqual([ENTRY_1, ENTRY_2].sort())
  })

  it('失败后按那次的输入重试，再多排除一条、换版本：两条排除都还在', async () => {
    const { bridge } = versionWorld(2)
    let next = 0
    bridge.handle('plans.generate', () => ok({ jobId: `plan-job-${++next}` }))
    await excludeEntryInForm(bridge)
    await sendAndLastRequest(bridge)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'plan-job-1', kind: 'plan', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
    fireEvent.click(within(screen.getByRole('region', { name: '规划没有生成' })).getByRole('button', { name: '重试' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: '展开任务' }))
    fireEvent.click(within(screen.getByRole('list', { name: '任务' })).getByRole('checkbox', { name: /^实现最小对照只做一个对照组/ }))
    await settle()
    expect(bridge.callsTo('plans.preview').at(-1)?.request.exclusions).toEqual([ENTRY_1, TASK_A])
    fireEvent.change(versionSelect(), { target: { value: PLAN_VERSION_1 } })
    await settle()
    const sent = await sendAndLastRequest(bridge)
    expect(sent.baseVersionId).toBe(PLAN_VERSION_1)
    expect(sent.request.exclusions).toEqual([ENTRY_1, TASK_A])
  })

  it('超限时选了截取、换版本：截取沿用用户的选择', async () => {
    const { bridge } = versionWorld(2)
    bridge
      .handle('plans.preview', ({ request }) => ok({
        ...planPreview(),
        overBudget: true,
        budget: { limit: 24000, estimated: request.truncate ? 20000 : 30000 },
      }))
      .handle('plans.generate', () => ok({ jobId: 'plan-job-2' }))
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    fireEvent.click(screen.getByRole('button', { name: '修改要求再生成' }))
    await settle()
    fireEvent.change(screen.getByRole('textbox', { name: '修改要求' }), { target: { value: '周三上午留给周会准备' } })
    fireEvent.click(screen.getByRole('button', { name: '截取' }))
    await settle()
    fireEvent.change(versionSelect(), { target: { value: PLAN_VERSION_1 } })
    await settle()
    expect(bridge.callsTo('plans.preview').at(-1)?.request.truncate).toBe(true)
    expect(screen.getByRole('button', { name: '取消截取' })).toBeTruthy()
    const sent = await sendAndLastRequest(bridge)
    expect(sent.baseVersionId).toBe(PLAN_VERSION_1)
    expect(sent.request.truncate).toBe(true)
  })
})

describe('规划的版本（P-02）', () => {
  it('换版本时页面留着这一版、下拉框还是同一个元素，键盘焦点不丢', async () => {
    const v2Id = fid('plv', 2)
    const versions = [{ id: PLAN_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: v2Id, versionNo: 2, generatedAt: 2 }]
    const base = planDetail()
    const v2 = planDetail({ version: { ...base.version, id: v2Id, versionNo: 2 }, versions })
    const v1 = planDetail({ versions })
    let release: (() => void) | null = null
    const bridge = planBridge().handle('plans.get', async (params) => {
      if (params.versionId === PLAN_VERSION_1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return ok(v1)
      }
      return ok(v2)
    })
    await mountMain(bridge, { name: 'plan', id: PLAN_ID })
    const select = screen.getByRole('combobox', { name: '版本' })
    select.focus()
    fireEvent.change(select, { target: { value: PLAN_VERSION_1 } })
    await settle()
    expect(select.isConnected).toBe(true)
    expect(document.activeElement).toBe(select)
    expect(screen.queryByText('正在看版本 1，最新的是版本 2。旧版本保留着。')).toBeNull()
    act(() => {
      release?.()
    })
    await settle()
    expect(screen.getByRole('combobox', { name: '版本' })).toBe(select)
    expect(document.activeElement).toBe(select)
    expect(select).toHaveProperty('value', PLAN_VERSION_1)
  })
})
