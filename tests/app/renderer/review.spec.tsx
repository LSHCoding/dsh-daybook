// @vitest-environment jsdom
// 复盘页、复盘列表和新建复盘的面板（需求 V-01 至 V-06、5.8、路径 C 4.5，design-spec 10.6、10.7）：
// 来源芯片的状态（正常 / 已修改 / 来源已删除 / 来源无效，AT-19）、已编辑标记与模型原文、观察 / 解释 / 未知分开标出、
// 用量的显示、与程序统计不符、下一步转为待确认的建议、保存、导出前的敏感内容提示、删除时一起拒绝待确认建议、版本切换；
// 列表按项目分组、按项目导出；面板里的范围预设、没有记录时的提前提示（AT-17）、生成后的进度、取消、失败与重试、完成后跳到复盘。
// 重试发出的总是面板里现在显示、预览过的（红线 4）：面板里改了排除项、范围，重试按改过的发；列表、复盘页上的「重试」只是打开面板。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { AppParams } from '../../../src/shared/app-api.ts'
import type { MaterialPreview, ProposalView, ReviewDetail, Scope } from '../../../src/shared/types.ts'
import {
  task,
  disposeControllers, entry, entryView, fail, inputOutsideAct, installDomStubs, mainBridge, mountMain, ok, prefs, project, settle, status,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import { taskDetail } from './fixtures.ts'
import { CONVERSATION_ID, ENTRY_1, fid, onlineStatus, preview, PROJECT_ID, ref, taskProposal, TASK_ID, view } from './ai-fixtures.ts'
import { INVALID_ID, REVIEW_ID, REVIEW_SCOPE, REVIEW_VERSION_1, REVIEW_VERSION_2, reviewDetail, reviewVersion } from './review-fixtures.ts'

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
  detail?: (params: AppParams<'reviews.get'>) => ReviewDetail
  preview?: (params: AppParams<'materials.preview'>) => MaterialPreview
  online?: boolean
}

function reviewBridge(setup: Setup = {}): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(setup.online === false ? status() : onlineStatus()))
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('reviews.get', params => ok(setup.detail?.(params) ?? reviewDetail()))
    .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' })]))
    .handle('materials.preview', params => ok(setup.preview?.(params) ?? preview({ scopeLabel: '方案验证 · 11-03 至 11-09' })))
    .handle('reviews.generate', () => ok({ jobId: 'job-1' }))
    .handle('reviews.cancel', () => ok({}))
    .handle('gen.jobs', () => ok([]))
    .handle('gen.markSeen', () => ok({}))
}

function item(key: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-key="${key}"]`)
  if (element === null) throw new Error(`missing item ${key}`)
  return element
}

/** 页头「⋯」里的一项。 */
function pickMore(name: string): void {
  fireEvent.click(screen.getByRole('button', { name: '复盘更多操作' }))
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

function versionButton(): HTMLElement {
  return screen.getByRole('button', { name: /^版本：/ })
}

/** 版本按钮 + 菜单：点开，选「版本 N …」。 */
function pickVersion(no: number): void {
  fireEvent.click(versionButton())
  fireEvent.click(screen.getByRole('menuitemradio', { name: new RegExp(`^版本 ${no} ·`) }))
}

function disabled(element: HTMLElement): boolean {
  return element instanceof HTMLButtonElement && element.disabled
}

/** 新建复盘抽屉里选项目：项目是选择型按钮（combobox）+ 浮层里的 option。 */
function pickProject(dialog: HTMLElement, name = '方案验证'): void {
  fireEvent.click(within(dialog).getByRole('combobox', { name: '项目' }))
  fireEvent.click(screen.getByRole('option', { name }))
}

/** 抽屉里选日期快捷项：日期按钮打开日期范围浮层，快捷项是 option（名字后面带起止）。 */
function pickPreset(dialog: HTMLElement, name: string): void {
  fireEvent.click(within(dialog).getByRole('combobox', { name: /^日期：/ }))
  fireEvent.click(screen.getByRole('option', { name: new RegExp(`^${name}`) }))
}

function isChecked(element: HTMLElement): boolean {
  return element.getAttribute('aria-checked') === 'true'
}

describe('复盘页：来源芯片（AT-19、X-05）', () => {
  it('来源编号：正常、已修改的能点开预览再打开原文；已删除的写明「来源已删除」、没有原文可开；引用了材料以外的 ID 的标「!」和「来源无效」', async () => {
    const bridge = reviewBridge()
      .handle('entries.get', () => ok(entryView(entry({ id: ENTRY_1, taskId: TASK_ID }))))
      .handle('tasks.detail', () => ok(taskDetail(task({ id: TASK_ID }))))
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const fact1 = item('facts.1')
    const sources = screen.getByRole('region', { name: '来源' })
    expect(within(item('facts.0')).getByRole('button', { name: '打开来源：记录 11-11 10:42' })).toBeTruthy()
    expect(within(fact1).getByRole('button', { name: '打开来源：记录 11-12 09:10（原文已改过）' })).toBeTruthy()
    expect(within(sources).getByText(/原文已改过/)).toBeTruthy()
    // 已删除的来源也有编号，点开的预览里没有「打开原文」；来源节里写明状态。
    const unknown = item('explanations.0')
    fireEvent.click(within(unknown).getByRole('button', { name: '打开来源：时间块 11-12 14:00（来源已删除）' }))
    const preview = screen.getByRole('dialog', { name: /^来源 / })
    expect(within(preview).getByText('来源已删除')).toBeTruthy()
    expect(within(preview).queryByRole('button', { name: '打开原文' })).toBeNull()
    fireEvent.keyDown(preview, { key: 'Escape' })
    expect(within(sources).getByText(/来源已删除/)).toBeTruthy()
    const invalid = item('facts.2')
    expect(within(invalid).getByRole('button', { name: `打开来源：无效来源 …${INVALID_ID.slice(-6)}（来源无效）` }).textContent).toBe('!')
    expect(within(sources).getByText(/来源无效，校验没有通过/)).toBeTruthy()
    expect(within(invalid).getByText('引用了 1 个这次材料以外的来源')).toBeTruthy()
    expect(within(invalid).getByText('缺少来源')).toBeTruthy()

    fireEvent.click(within(item('facts.0')).getByRole('button', { name: '打开来源：记录 11-11 10:42' }))
    fireEvent.click(screen.getByRole('button', { name: '打开原文' }))
    await settle()
    expect(bridge.callsTo('entries.get')).toEqual([{ id: ENTRY_1 }])
    expect(controller.state.taskDialog?.id).toBe(TASK_ID)
    // 有任务的记录开任务详情，那一条也高亮（和搜索结果一样）
    expect(controller.state.highlightEntry).toBe(ENTRY_1)
  })

  it('引用的「打开原文」算跳出去：只挂在项目上的记录进项目页，页头有「‹ 返回」回到这份复盘，记录高亮并展开时间线', async () => {
    const bridge = reviewBridge().handle('entries.get', () => ok(entryView(entry({ id: ENTRY_1, taskId: null, projectId: PROJECT_ID }))))
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('facts.0')).getByRole('button', { name: '打开来源：记录 11-11 10:42' }))
    fireEvent.click(screen.getByRole('button', { name: '打开原文' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'project', id: PROJECT_ID })
    expect(controller.state.back).toHaveLength(1)
    expect(controller.state.back.at(-1)).toMatchObject({ page: { name: 'review', id: REVIEW_ID }, label: '复盘' })
    expect(controller.state.highlightEntry).toBe(ENTRY_1)
    expect(controller.state.sideCollapsed).toBe(false)
    // 「‹ 返回」回到这份复盘
    controller.goBack()
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
  })

  it('只看一天的复盘，记录芯片只写时刻', async () => {
    const day = { ...REVIEW_SCOPE, from: '2026-11-11', to: '2026-11-11' }
    await mountMain(reviewBridge({ detail: () => reviewDetail({ scope: day }) }), { name: 'review', id: REVIEW_ID })
    expect(within(item('facts.0')).getByRole('button', { name: '打开来源：记录 10:42' })).toBeTruthy()
  })

  it('有无效来源、缺少来源时页首说明条数并提供重新生成', async () => {
    await mountMain(reviewBridge(), { name: 'review', id: REVIEW_ID })
    const problems = screen.getByTestId('review-problems')
    expect(problems.textContent).toContain('1 条引用了这次材料以外的来源。1 条事实回顾缺少来源。可以重新生成，也可以自己编辑。')
    expect(within(problems).getByRole('button', { name: '重新生成' })).toBeTruthy()
    // 单条只标出问题，重新生成的入口在页头和上面的汇总里。
    expect(within(item('facts.2')).queryByRole('button', { name: '重新生成' })).toBeNull()
  })

  it('只有一类问题时只写这一类，不写「0 条」', async () => {
    const version = reviewVersion({
      check: { items: { 'facts.2': { invalidSources: [], missingSources: true } }, statsMismatches: [], hasProblems: true },
    })
    await mountMain(reviewBridge({ detail: () => reviewDetail({ version }) }), { name: 'review', id: REVIEW_ID })
    const problems = screen.getByTestId('review-problems')
    expect(problems.textContent).toContain('1 条事实回顾缺少来源。可以重新生成')
    expect(problems.textContent).not.toContain('0 条')
    expect(screen.queryByTestId('review-stats')).toBeNull()
  })

  it('没有问题时不显示问题说明', async () => {
    const version = reviewVersion({ check: { items: {}, statsMismatches: [], hasProblems: false } })
    await mountMain(reviewBridge({ detail: () => reviewDetail({ version }) }), { name: 'review', id: REVIEW_ID })
    expect(screen.queryByTestId('review-problems')).toBeNull()
    expect(item('facts.2').querySelector('.db-review-problem')).toBeNull()
  })
})

describe('复盘页：条目', () => {
  it('编辑过的条目标「你改过」，可以查看、收起模型原文', async () => {
    await mountMain(reviewBridge(), { name: 'review', id: REVIEW_ID })
    const fact0 = item('facts.0')
    expect(within(fact0).getByText('11-11 发现评价标准没有定下来，实现往后推了')).toBeTruthy()
    expect(within(fact0).getByText(/你改过/)).toBeTruthy()
    expect(within(fact0).queryByText('11-11 发现评价标准未明确，实现推迟')).toBeNull()
    fireEvent.click(within(fact0).getByRole('button', { name: '查看模型原文' }))
    expect(within(fact0).getByText('11-11 发现评价标准未明确，实现推迟')).toBeTruthy()
    fireEvent.click(within(fact0).getByRole('button', { name: '收起原文' }))
    expect(within(fact0).queryByText('11-11 发现评价标准未明确，实现推迟')).toBeNull()
    // 没编辑过的没有标记。
    expect(within(item('facts.1')).queryByText(/你改过/)).toBeNull()
  })

  it('编辑一条：存进当前版本（原文由主进程保留）', async () => {
    const bridge = reviewBridge().handle('reviews.editItem', () => ok(reviewDetail()))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const fact1 = item('facts.1')
    fireEvent.click(within(fact1).getByRole('button', { name: '编辑这一条' }))
    fireEvent.change(within(fact1).getByRole('textbox', { name: '编辑「事实回顾」里的这一条' }), { target: { value: '评价标准写出来了' } })
    fireEvent.click(within(fact1).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('reviews.editItem')).toEqual([{ versionId: REVIEW_VERSION_1, section: 'facts', index: 1, text: '评价标准写出来了' }])
    expect(screen.getByText('已保存修改')).toBeTruthy()
  })

  it('观察、解释、未知分开标出（不只靠颜色）；项目意图缺失时说明', async () => {
    const output = reviewVersion().output
    const missing = reviewDetail({ version: reviewVersion({ output: { ...output, goal: { text: '', missing: true } } }) })
    await mountMain(reviewBridge({ detail: () => missing }), { name: 'review', id: REVIEW_ID })
    expect(within(item('practices.0')).getByText('记录中的')).toBeTruthy()
    expect(within(item('practices.1')).getByText('模型解读，待核实')).toBeTruthy()
    expect(within(item('explanations.0')).getByText('未知，材料不足')).toBeTruthy()
    expect(within(item('explanations.1')).getByText('可能原因，待核实')).toBeTruthy()
    expect(item('practices.1').getAttribute('data-kind')).toBe('interpretation')
    expect(screen.getByText('项目意图缺失：项目还没有写明目的或完成标准。')).toBeTruthy()
  })

  it('下一步「作为任务」「保留为认识」生成待确认的建议，之后写明它的状态', async () => {
    const pending: ProposalView = view(taskProposal('跑 30 分钟对照', { origin: 'review', originId: REVIEW_ID }))
    const bridge = reviewBridge().handle('reviews.proposeNextStep', () => ok({ view: pending, created: true }))
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('nextSteps.0')).getByRole('button', { name: '转成任务建议' }))
    await settle()
    fireEvent.click(within(item('nextSteps.1')).getByRole('button', { name: '保留为认识' }))
    await settle()
    expect(bridge.callsTo('reviews.proposeNextStep')).toEqual([
      { versionId: REVIEW_VERSION_1, index: 0, as: 'task' },
      { versionId: REVIEW_VERSION_1, index: 1, as: 'insight' },
    ])
    expect(screen.getByText('已生成「创建任务」的建议，确认后才会创建')).toBeTruthy()
    expect(within(item('nextSteps.0')).getByText('已加入待确认')).toBeTruthy()
    fireEvent.click(within(item('nextSteps.0')).getByRole('button', { name: '查看' }))
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'pending' })
  })
})

describe('复盘页：下一步转成建议后的状态', () => {
  it('转过的下一步一打开就写明状态：待确认、已创建、已拒绝各有各的样子，没转过的仍是按钮', async () => {
    const bridge = reviewBridge({
      detail: () => reviewDetail({ nextSteps: { '0:task': 'pending', '0:entry': 'rejected', '1:task': 'created' } }),
    })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const first = item('nextSteps.0')
    expect(within(first).getByText('已加入待确认').closest('.db-next-status')?.getAttribute('data-state')).toBe('pending')
    const rejected = within(first).getByText('建议已拒绝').closest('.db-next-status')
    expect(rejected?.getAttribute('data-state')).toBe('rejected')
    expect(rejected?.querySelector('svg path')?.getAttribute('d')).toBe('m4 4 8 8M12 4l-8 8')
    const second = item('nextSteps.1')
    expect(within(second).getByText('已创建任务').closest('.db-next-status')?.getAttribute('data-state')).toBe('created')
    expect(within(second).getByRole('button', { name: '保留为认识' })).toBeTruthy()
    expect(within(first).queryByRole('button', { name: '转成任务建议' })).toBeNull()
  })

  it('建议在待确认页被处理以后回到复盘页，状态跟着变；去查看的是已处理页', async () => {
    let statuses: ReviewDetail['nextSteps'] = { '0:task': 'pending' }
    const bridge = reviewBridge({ detail: () => reviewDetail({ nextSteps: statuses }) })
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    expect(within(item('nextSteps.0')).getByText('已加入待确认')).toBeTruthy()
    statuses = { '0:task': 'created' }
    act(() => {
      bridge.emit('data.changed', { kinds: ['proposals'] })
    })
    await settle()
    expect(within(item('nextSteps.0')).getByText('已创建任务')).toBeTruthy()
    fireEvent.click(within(item('nextSteps.0')).getByRole('button', { name: '查看' }))
    expect(controller.state.page).toEqual({ name: 'proposals', tab: 'processed' })
  })

  it('点的是以前转过、已被拒绝的那一条：不说「已生成」，说明被拒绝了，状态牌是已拒绝', async () => {
    const rejected: ProposalView = view({ ...taskProposal('跑 30 分钟对照', { origin: 'review', originId: REVIEW_ID }), status: 'rejected' })
    const bridge = reviewBridge().handle('reviews.proposeNextStep', () => ok({ view: rejected, created: false }))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('nextSteps.0')).getByRole('button', { name: '转成任务建议' }))
    await settle()
    expect(screen.queryByText('已生成「创建任务」的建议，确认后才会创建')).toBeNull()
    expect(screen.getByText('这一条的建议已被拒绝，不会再生成新的')).toBeTruthy()
    expect(within(item('nextSteps.0')).getByText('建议已拒绝').closest('.db-next-status')?.getAttribute('data-state')).toBe('rejected')
  })
})

describe('复盘页：覆盖、用量与校验', () => {
  it('用量：输入含缓存，缓存命中另列，没有报告合计就不显示合计；写明模型', async () => {
    await mountMain(reviewBridge(), { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    const popover = screen.getByRole('dialog', { name: '详情' })
    expect(within(popover).getByText('DeepSeek V4')).toBeTruthy()
    const usageLine = within(popover).getByTestId('usage')
    expect(usageLine.textContent).toBe('输入 3,500 · 缓存命中 2,000 · 输出 800')
    expect(usageLine.textContent).not.toContain('合计')
  })

  it('没有用量就不显示用量，不估算', async () => {
    await mountMain(reviewBridge({ detail: () => reviewDetail({ version: reviewVersion({ usage: null }) }) }), { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    const popover = screen.getByRole('dialog', { name: '详情' })
    expect(within(popover).getByText('DeepSeek V4')).toBeTruthy()
    expect(within(popover).getByTestId('usage').textContent).toBe('—')
  })

  it('覆盖说明、排除和未覆盖的条目（AT-15）、与程序统计不符', async () => {
    await mountMain(reviewBridge(), { name: 'review', id: REVIEW_ID })
    expect(screen.getByTestId('review-coverage').textContent).toBe('任务 1 · 计划 2 次 / 5 小时 · 实际 1 次 / 1 小时 48 分 · 记录 3 条')
    fireEvent.click(screen.getByRole('button', { name: '详情' }))
    const popover = screen.getByRole('dialog', { name: '详情' })
    expect(within(popover).getAllByText('1 条').length).toBe(2)
    expect(within(popover).getByText('材料').nextElementSibling?.textContent).toContain('预算')
    expect(screen.getByTestId('review-stats').textContent).toContain('会话次数：复盘写的是 3，程序统计是 1')
  })
})

describe('复盘页：保存、导出、删除、版本', () => {
  it('标为已确定', async () => {
    const bridge = reviewBridge().handle('reviews.save', () => ok(reviewDetail()))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getByRole('button', { name: '标为已确定' }))
    await settle()
    expect(bridge.callsTo('reviews.save')).toEqual([{ id: REVIEW_ID }])
    expect(screen.getByText('已把这份复盘标为已确定')).toBeTruthy()
  })

  it('导出前提示可能含敏感内容；取消不导出，确认后导出这一份', async () => {
    const bridge = reviewBridge().handle('reviews.exportMarkdown', () => ok({ path: '/tmp/review.md' }))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickMore('导出 .md…')
    let dialog = screen.getByRole('alertdialog', { name: '导出这份复盘？' })
    expect(dialog.textContent).toContain('可能有敏感的工作内容')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('reviews.exportMarkdown')).toEqual([])
    pickMore('导出 .md…')
    dialog = screen.getByRole('alertdialog', { name: '导出这份复盘？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '选择位置…' }))
    await settle()
    // 导出的是屏幕上正在看的这一版（versionId），不是主进程里的当前版本
    expect(bridge.callsTo('reviews.exportMarkdown')).toEqual([{ reviewIds: [REVIEW_ID], versionId: REVIEW_VERSION_1 }])
    expect(screen.getByText('已导出到 /tmp/review.md')).toBeTruthy()
  })

  it('删除时写明它产生的待确认建议条数，可以一起拒绝', async () => {
    const fromReview = (title: string): ProposalView => view(taskProposal(title, { origin: 'review', originId: REVIEW_ID }))
    const bridge = reviewBridge()
      .handle('proposals.list', () => ok([fromReview('a'), fromReview('b'), view(taskProposal('c', { originId: CONVERSATION_ID }))]))
      .handle('reviews.remove', () => ok({}))
      .handle('reviews.list', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickMore('删除复盘…')
    await settle()
    const dialog = screen.getByRole('dialog', { name: '删除这份复盘？' })
    expect(dialog.textContent).toContain('它提出的建议里还有 2 条在待确认')
    // 没选处理方式时危险按钮不可用，选了以后按钮文字跟着变。
    expect(within(dialog).getByRole('button', { name: '删除复盘' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(dialog).getByRole('radio', { name: /删除并拒绝 2 条建议/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: '删除复盘并拒绝 2 条建议' }))
    await settle()
    expect(bridge.callsTo('reviews.remove')).toEqual([{ id: REVIEW_ID, rejectPending: true }])
    // 没有返回栈时按这份复盘的项目筛选列表
    expect(controller.state.page).toEqual({ name: 'reviews', projectId: PROJECT_ID })
    expect(screen.getByText('已删除复盘，并拒绝了 2 条建议')).toBeTruthy()
  })

  it('删除时没有待确认的建议：影响表里写明一起删除、保留、标记，直接是「删除复盘」', async () => {
    const bridge = reviewBridge()
      .handle('proposals.list', () => ok([]))
      .handle('reviews.remove', () => ok({}))
      .handle('reviews.list', () => ok([]))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickMore('删除复盘…')
    await settle()
    const dialog = screen.getByRole('dialog', { name: '删除这份复盘？' })
    for (const key of ['一起删除', '保留', '标记']) expect(within(dialog).getByText(key)).toBeTruthy()
    expect(within(dialog).getByText('删除后不能撤销。')).toBeTruthy()
    expect(within(dialog).queryByRole('radiogroup')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除复盘' }))
    await settle()
    expect(bridge.callsTo('reviews.remove')).toEqual([{ id: REVIEW_ID, rejectPending: false }])
  })

  it('版本菜单：新的在前、当前项打勾，最新的一项写「有 N 条编辑」', async () => {
    const versions = [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }]
    await mountMain(reviewBridge({ detail: () => reviewDetail({ version: reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2 }), versions }) }), { name: 'review', id: REVIEW_ID })
    fireEvent.click(versionButton())
    const items = screen.getAllByRole('menuitemradio')
    expect(items.map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(items[0]?.textContent).toContain('最新 · 有 1 条编辑')
    expect(items[1]?.textContent).toContain('版本 1')
  })

  it('切换到旧版本：按版本读取，说明最新的是哪一版', async () => {
    const v2 = reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} })
    const versions = [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }]
    const bridge = reviewBridge({
      detail: params => reviewDetail({ version: params.versionId === REVIEW_VERSION_1 ? reviewVersion() : v2, versions }),
    })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    expect(within(item('facts.0')).queryByText(/你改过/)).toBeNull()
    pickVersion(1)
    await settle()
    expect(bridge.callsTo('reviews.get').at(-1)).toEqual({ id: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    expect(screen.getByText('正在看版本 1，最新的是版本 2。旧版本和其中的编辑都保留着。')).toBeTruthy()
    expect(within(item('facts.0')).getByText(/你改过/)).toBeTruthy()
  })

  it('换版本时页面留着这一版、版本按钮还是同一个元素，键盘焦点不丢', async () => {
    const v2 = reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} })
    const versions = [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }]
    let release: (() => void) | null = null
    const bridge = reviewBridge().handle('reviews.get', async (params) => {
      if (params.versionId === REVIEW_VERSION_1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return ok(reviewDetail({ version: reviewVersion(), versions }))
      }
      return ok(reviewDetail({ version: v2, versions }))
    })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const select = versionButton()
    select.focus()
    pickVersion(1)
    await settle()
    // 还在读：页面没有换成「正在加载…」，按钮显示选的那一版，下面还是版本 2 的内容。
    expect(select.isConnected).toBe(true)
    expect(document.activeElement).toBe(select)
    expect(select.getAttribute('aria-label')).toContain('版本 1 / 2')
    expect(screen.getByTestId('version-loading')).toBeTruthy()
    expect(within(item('facts.0')).queryByText(/你改过/)).toBeNull()
    act(() => {
      release?.()
    })
    await settle()
    expect(versionButton()).toBe(select)
    expect(document.activeElement).toBe(select)
    expect(within(item('facts.0')).getByText(/你改过/)).toBeTruthy()
    expect(screen.queryByTestId('version-loading')).toBeNull()
  })

  it('换版本没读到：留着正在看的这一版，写明原因，可以重新读取', async () => {
    const v2 = reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} })
    const versions = [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }]
    let broken = true
    const bridge = reviewBridge().handle('reviews.get', (params) => {
      if (params.versionId === REVIEW_VERSION_1) return broken ? fail('daybook/db/unavailable') : ok(reviewDetail({ version: reviewVersion(), versions }))
      return ok(reviewDetail({ version: v2, versions }))
    })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const select = versionButton()
    pickVersion(1)
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('加载失败')
    expect(select.getAttribute('aria-label')).toContain('版本 2 / 2')
    expect(within(item('facts.0')).queryByText(/你改过/)).toBeNull()
    broken = false
    fireEvent.click(screen.getByRole('button', { name: '重新读取' }))
    await settle()
    expect(select.getAttribute('aria-label')).toContain('版本 1 / 2')
    expect(within(item('facts.0')).getByText(/你改过/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('dsh 没有运行时已有的复盘照常查看（A-05）；重新生成说明怎样启动 dsh', async () => {
    await mountMain(reviewBridge({ online: false }), { name: 'review', id: REVIEW_ID })
    expect(item('facts.0')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    expect(screen.getByRole('dialog', { name: 'dsh 未运行' })).toBeTruthy()
  })
})

describe('重新生成（新版本，V-04）', () => {
  it('打开预览面板：范围固定为这份复盘的范围，带上这一版的排除项；生成时带上复盘 ID', async () => {
    const bridge = reviewBridge()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    expect(within(dialog).queryByRole('radio')).toBeNull()
    const excluded = reviewVersion().snapshot.requestedExclusions ?? []
    expect(excluded).toHaveLength(1)
    expect(bridge.callsTo('materials.preview').at(-1)).toEqual({ scope: REVIEW_SCOPE, exclusions: excluded, excludeTypes: [], truncate: true })
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    expect(bridge.callsTo('reviews.generate')).toEqual([{ scope: REVIEW_SCOPE, exclusions: excluded, excludeTypes: [], truncate: true, hostId: 'host-web', reviewId: REVIEW_ID }])
  })

  it('预填的排除项只有发送时用户自己逐条排除的：快照里连带排除的条目不预填，免得被记进范围记忆（审查 #136）', async () => {
    const base = reviewVersion()
    const derived = [ref('block', fid('blk', 8), { time: '2026-11-04 09:00' }), ref('session', fid('wss', 9), { time: '2026-11-04 09:30' })]
    const version = reviewVersion({ snapshot: { ...base.snapshot, excluded: [...base.snapshot.excluded, ...derived] } })
    const bridge = reviewBridge({ detail: () => reviewDetail({ version }) })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual(base.snapshot.requestedExclusions)
  })

  it('复盘页上重新生成失败：「重试」打开面板（范围固定、按那次的排除项预填，失败的那条在面板里），看过预览再发', async () => {
    let next = 0
    const bridge = reviewBridge().handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    let dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const sent = bridge.callsTo('reviews.generate')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.exclusions).toContain(ENTRY_1)
    // 关掉面板（不取消生成），在复盘页上等；生成失败了。
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
    // 失败的卡片在复盘页上；「重试」不直接发，打开面板。
    const card = screen.getByRole('region', { name: '复盘没有生成' })
    fireEvent.click(within(card).getByRole('button', { name: '重试' }))
    await settle()
    expect(bridge.callsTo('reviews.generate')).toHaveLength(1)
    dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    const inPanel = within(dialog).getByRole('region', { name: '复盘没有生成' })
    expect(bridge.callsTo('materials.preview').at(-1)).toEqual({ scope: REVIEW_SCOPE, exclusions: sent[0]?.exclusions, excludeTypes: [], truncate: true })
    fireEvent.click(within(inPanel).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('reviews.generate')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    // 失败的那条被这一次取代。
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
    expect(within(dialog).getByText('正在生成复盘…')).toBeTruthy()
  })

  it('重新生成失败后，页面上的「重新生成」也接着那次的排除项（输入都还在）', async () => {
    const bridge = reviewBridge()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const sent = bridge.callsTo('reviews.generate')[0]
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'cancelled' })
    })
    await settle()
    expect(screen.getByRole('region', { name: '已取消复盘生成' })).toBeTruthy()
    // 工具栏上的「重新生成」（卡片上的「重新生成」是同一件事）。
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '重新生成' }))
    await settle()
    const panel = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    expect(within(panel).getByRole('region', { name: '已取消复盘生成' })).toBeTruthy()
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual(sent?.exclusions)
  })

  it('新版本出来时页面直接换成新版本，旧版本里点过的下一步、打开的编辑框不挂到新版本上', async () => {
    let current = reviewDetail()
    const pending: ProposalView = view(taskProposal('跑 30 分钟对照', { origin: 'review', originId: REVIEW_ID }))
    const bridge = reviewBridge({ detail: () => current }).handle('reviews.proposeNextStep', () => ok({ view: pending, created: true }))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('nextSteps.0')).getByRole('button', { name: '转成任务建议' }))
    await settle()
    expect(within(item('nextSteps.0')).getByText('已加入待确认')).toBeTruthy()
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '编辑这一条' }))
    expect(within(item('facts.1')).getByRole('textbox')).toBeTruthy()

    // 重新生成完成：同一份复盘多了一个版本（主进程推 data.changed，页面按同样的参数重读）。
    const v2 = reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} })
    current = reviewDetail({
      version: v2,
      versions: [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }],
    })
    act(() => {
      bridge.emit('data.changed', { kinds: ['reviews'] })
    })
    await settle()
    expect(versionButton().getAttribute('aria-label')).toContain('版本 2 / 2')
    expect(within(item('nextSteps.0')).getByRole('button', { name: '转成任务建议' })).toBeTruthy()
    expect(within(item('nextSteps.0')).queryByText('已加入待确认')).toBeNull()
    expect(within(item('facts.1')).queryByRole('textbox')).toBeNull()
  })
})

describe('重新生成完成时的未保存编辑（红线 1：不静默丢失）', () => {
  const TYPED = '我正在改写这一条，还没保存'
  const REVIEW_VERSION_3 = fid('rvv', 3)
  const HELD = '新版本已生成，保存或放弃当前编辑后可以切换。'

  /**
   * reviews.get 和主进程一样按 versionId 取、不给时取最新的；保存的编辑写进请求里的那一版。
   * holdLatest() 之后读「最新」的请求停在路上（按版本读的照常返回），调用它返回的函数放行。
   */
  function versionWorld(initial = 1): { bridge: FakeBridge; finish: () => Promise<void>; holdLatest: () => () => void } {
    const all = [
      reviewVersion(),
      reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} }),
      reviewVersion({ id: REVIEW_VERSION_3, versionNo: 3, edits: {} }),
    ]
    const world: { count: number; heldReads: Array<() => void> | null } = { count: initial, heldReads: null }
    const read = (versionId?: string): ReviewDetail => {
      const version = versionId === undefined ? all[world.count - 1]! : all.find(entry => entry.id === versionId)!
      const versions = all.slice(0, world.count).map((entry, i) => ({ id: entry.id, versionNo: entry.versionNo, generatedAt: i + 1 }))
      return reviewDetail({ version, versions, summary: { ...reviewDetail().summary, versionCount: world.count } })
    }
    const holdLatest = (): (() => void) => {
      const pending: Array<() => void> = []
      world.heldReads = pending
      return () => {
        world.heldReads = null
        for (const resolve of pending.splice(0)) resolve()
      }
    }
    const bridge = reviewBridge()
      .handle('reviews.get', (params) => {
        const value = ok(read(params.versionId))
        const pending = world.heldReads
        if (pending === null || params.versionId !== undefined) return value
        return new Promise<typeof value>((resolve) => {
          pending.push(() => {
            resolve(value)
          })
        })
      })
      .handle('reviews.editItem', (params) => {
        const index = all.findIndex(entry => entry.id === params.versionId)
        const target = all[index]!
        all[index] = { ...target, edits: { ...target.edits, [`${params.section}.${params.index}`]: { text: params.text, original: '原文', editedAt: 1 } } }
        return ok(read(params.versionId))
      })
    const finish = async (): Promise<void> => {
      const jobId = `job-${world.count}`
      const versionId = all[world.count]!.id
      world.count += 1
      // 顺序和主进程一样：写入提交后先推 data.changed，再推任务完成。
      act(() => {
        bridge.emit('data.changed', { kinds: ['reviews'] })
        bridge.emit('gen.progress', { jobId, kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId })
      })
      await settle()
    }
    return { bridge, finish, holdLatest }
  }

  /** 版本按钮上显示的版本号（读屏名「版本：版本 2 / 3 · …」）。 */
  function shownVersion(): number {
    return Number(/版本：版本 (\d+) \//.exec(versionButton().getAttribute('aria-label') ?? '')?.[1])
  }

  function versionLocked(): boolean {
    return versionButton().getAttribute('aria-disabled') === 'true'
  }

  function startEdit(key: string, text = TYPED): void {
    fireEvent.click(within(item(key)).getByRole('button', { name: '编辑这一条' }))
    fireEvent.change(within(item(key)).getByRole('textbox'), { target: { value: text } })
  }

  it('文字还在、保存写到当前版本、之后能切到新版本；切过去之前任务不记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    await settle()
    // 新版本到来之前就固定：查询「最新」的话内容会先被换掉。
    expect(bridge.callsTo('reviews.get').at(-1)).toEqual({ id: REVIEW_ID, versionId: REVIEW_VERSION_1 })

    await finish()
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(shownVersion()).toBe(1)
    expect(versionLocked()).toBe(true)
    expect(screen.getByTestId('version-held').textContent).toContain('刚生成了版本')
    expect(document.querySelector('[data-quiet="true"]')?.textContent).toBe(HELD)
    expect(bridge.callsTo('gen.markSeen')).toEqual([])

    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('reviews.editItem')).toEqual([{ versionId: REVIEW_VERSION_1, section: 'facts', index: 1, text: TYPED }])
    expect(within(item('facts.1')).queryByRole('textbox')).toBeNull()
    expect(item('facts.1').textContent).toContain(TYPED)
    // 保存后留在这一版，靠下拉框切到最新的。
    expect(shownVersion()).toBe(1)
    expect(versionLocked()).toBe(false)
    expect(screen.queryByTestId('version-held')).toBeNull()
    expect(screen.getByText('正在看版本 1，最新的是版本 2。旧版本和其中的编辑都保留着。')).toBeTruthy()
    expect(bridge.callsTo('gen.markSeen')).toEqual([])

    pickVersion(2)
    await settle()
    expect(shownVersion()).toBe(2)
    expect(item('facts.1').textContent).not.toContain(TYPED)
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
  })

  it('放弃编辑后同样留在当前版本，什么也不写，切到新版本才算看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    await settle()
    await finish()
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('reviews.editItem')).toEqual([])
    expect(shownVersion()).toBe(1)
    expect(versionLocked()).toBe(false)
    expect(bridge.callsTo('gen.markSeen')).toEqual([])
    pickVersion(2)
    await settle()
    expect(shownVersion()).toBe(2)
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
  })

  it('编辑框开着但没改动：和原来一样切到最新的一版，编辑框随版本关闭，任务记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '编辑这一条' }))
    await settle()
    await finish()
    expect(shownVersion()).toBe(2)
    expect(within(item('facts.1')).queryByRole('textbox')).toBeNull()
    expect(screen.queryByTestId('version-held')).toBeNull()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
  })

  it('改了又改回原样不算有改动：照常切到最新的一版', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const original = item('facts.1').querySelector('.db-review-text')?.textContent ?? ''
    startEdit('facts.1')
    await settle()
    expect(versionLocked()).toBe(true)
    fireEvent.change(within(item('facts.1')).getByRole('textbox'), { target: { value: original } })
    await settle()
    expect(versionLocked()).toBe(false)
    await finish()
    expect(shownVersion()).toBe(2)
  })

  it('编辑框先开着、面板一直开到生成完成：面板关掉，文字还在，任务不记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    await settle()
    fireEvent.click(within(document.querySelector<HTMLElement>('.db-pagehead')!).getByRole('button', { name: '重新生成' }))
    await settle()
    const dialog = screen.getByRole('dialog', { name: /^重新生成复盘/ })
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    await finish()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(screen.getByTestId('version-held')).toBeTruthy()
    expect(bridge.callsTo('gen.markSeen')).toEqual([])
  })

  it('手动选了旧版本在改：新版本到达时不被拉走', async () => {
    const { bridge, finish } = versionWorld(2)
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickVersion(1)
    await settle()
    startEdit('facts.1')
    await settle()
    await finish()
    expect(shownVersion()).toBe(1)
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(screen.getByTestId('version-held')).toBeTruthy()
  })

  it('两处都有改动：保存一处后还固定着，两处都处理完才能换版本', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    startEdit('questions.0', '另一处没保存的改动')
    await settle()
    await finish()
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '保存' }))
    await settle()
    expect(versionLocked()).toBe(true)
    expect(screen.getByTestId('version-held')).toBeTruthy()
    expect(within(item('questions.0')).getByRole('textbox')).toHaveProperty('value', '另一处没保存的改动')
    fireEvent.click(within(item('questions.0')).getByRole('button', { name: '取消' }))
    await settle()
    expect(versionLocked()).toBe(false)
    expect(shownVersion()).toBe(1)
  })

  it('有未保存的编辑时提示里的「看最新版」不换版本：只出提示，编辑框和文字保留；保存后恢复可用', async () => {
    const { bridge, finish } = versionWorld()
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    await settle()
    await finish()
    const latest = screen.getByRole('button', { name: /^看最新版/ })
    expect(latest.getAttribute('aria-disabled')).toBe('true')
    expect(latest.getAttribute('aria-label')).toContain('有未保存的编辑')
    fireEvent.click(latest)
    await settle()
    expect(shownVersion()).toBe(1)
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(controller.state.toasts.map(toast => toast.text)).toContain('有未保存的编辑，保存或放弃后才能换版本')
    expect(bridge.callsTo('gen.markSeen')).toEqual([])

    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '取消' }))
    await settle()
    const free = screen.getByRole('button', { name: '看最新版' })
    expect(free.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(free)
    await settle()
    expect(shownVersion()).toBe(2)
  })

  it('处理完编辑后又来了新版本：没有未保存的编辑，照常跳到最新的，两次任务都记为看过', async () => {
    const { bridge, finish } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    startEdit('facts.1')
    await settle()
    await finish()
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '取消' }))
    await settle()
    await finish()
    expect(shownVersion()).toBe(3)
    expect(bridge.callsTo('gen.markSeen').map(call => call.jobId).sort()).toEqual(['job-1', 'job-2'])
  })

  it('第一次输入（一次粘贴）之后「最新」的读取回包紧跟着到：固定在这次输入里就完成了，文字还在', async () => {
    const { bridge, finish, holdLatest } = versionWorld()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '编辑这一条' }))
    await settle()
    // 重新生成刚写入，重读「最新」的请求还在路上，编辑框这时还没有改动。
    const release = holdLatest()
    await finish()
    await inputOutsideAct(within(item('facts.1')).getByRole<HTMLTextAreaElement>('textbox'), TYPED, release)
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(shownVersion()).toBe(1)
    expect(screen.getByTestId('version-held').textContent).toContain('刚生成了版本')
  })

  it('手动停在旧版本、跳到最新的读取还在路上时开始改：文字还在，写明新版本已生成', async () => {
    const { bridge, finish, holdLatest } = versionWorld(2)
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickVersion(1)
    await settle()
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '编辑这一条' }))
    await settle()
    const release = holdLatest()
    await finish()
    fireEvent.change(within(item('facts.1')).getByRole('textbox'), { target: { value: TYPED } })
    await settle()
    release()
    await settle()
    expect(within(item('facts.1')).getByRole('textbox')).toHaveProperty('value', TYPED)
    expect(shownVersion()).toBe(1)
    expect(screen.getByTestId('version-held').textContent).toContain('刚生成了版本')
  })

  it('手动选了旧版本在改、没有新版本到达：只有旧版本提示，不写「新版本已生成」', async () => {
    const { bridge } = versionWorld(2)
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickVersion(1)
    await settle()
    startEdit('facts.1')
    await settle()
    expect(shownVersion()).toBe(1)
    expect(screen.getByText('正在看版本 1，最新的是版本 2。旧版本和其中的编辑都保留着。')).toBeTruthy()
    expect(screen.queryByTestId('version-held')).toBeNull()
  })
})

describe('复盘列表（V-04、V-06）', () => {
  const summary = (id: string, projectId: string | null, generatedAt: number) => ({
    id, scopeLabel: `范围 ${id}`, projectId, projectIds: projectId === null ? [] : [projectId], status: 'draft' as const, versionCount: 2, generatedAt, updatedAt: generatedAt,
  })

  it('按项目分组；日期范围复盘单独一组；按项目批量导出', async () => {
    const bridge = reviewBridge()
      .handle('reviews.list', () => ok([summary('rev_a', PROJECT_ID, 2), summary('rev_b', null, 1)]))
      .handle('reviews.exportMarkdown', () => ok({ path: null }))
    const { controller } = await mountMain(bridge, { name: 'reviews' })
    const group = screen.getByRole('region', { name: '方案验证' })
    expect(within(group).getByText('范围 rev_a')).toBeTruthy()
    expect(within(group).getByText(/2 个版本/)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '日期范围复盘' })).getByText('范围 rev_b')).toBeTruthy()
    fireEvent.click(within(group).getByRole('button', { name: '导出这个项目的复盘（.md）' }))
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '导出这份复盘？' })).getByRole('button', { name: '选择位置…' }))
    await settle()
    expect(bridge.callsTo('reviews.exportMarkdown')).toEqual([{ projectId: PROJECT_ID }])
    fireEvent.click(screen.getByRole('combobox', { name: '项目' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^方案验证/ }))
    expect(controller.state.page).toEqual({ name: 'reviews', projectId: PROJECT_ID })
  })

  it('筛选菜单里的份数含覆盖这个项目的日期范围复盘，和选中后列表的行数一致；只被日期范围复盘覆盖的项目不在「还没有复盘」里', async () => {
    const OTHER = fid('prj', 2)
    const range = { ...summary('rev_r', null, 3), projectIds: [PROJECT_ID, OTHER] }
    const all = [summary('rev_a', PROJECT_ID, 2), range]
    const bridge = reviewBridge()
      .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' }), project({ id: OTHER, name: '对照实验' })]))
      .handle('reviews.list', params => ok(params.projectId === undefined ? all : all.filter(item => item.projectIds.includes(params.projectId!))))
    await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(screen.getByRole('combobox', { name: '项目' }))
    const menu = screen.getByRole('menu')
    // 方案验证：自己的 1 份 + 日期范围复盘 1 份；对照实验只有日期范围复盘，也是 1 份，排在有复盘的那一段
    expect(within(menu).getByRole('menuitemradio', { name: /^方案验证/ }).textContent).toContain('2')
    const other = within(menu).getByRole('menuitemradio', { name: /^对照实验/ })
    expect(other.textContent).toContain('1')
    const separators = within(menu).getAllByRole('separator')
    expect(separators).toHaveLength(1)
    // 选中以后列表里就是这些行
    fireEvent.click(other)
    await settle()
    expect(bridge.callsTo('reviews.list').at(-1)).toEqual({ projectId: OTHER })
    expect(screen.getAllByRole('button', { name: /、草稿、/ })).toHaveLength(1)
  })

  it('筛选后打开一份复盘再点页头「‹ 复盘」：回到刚才的筛选列表，焦点回到那一行', async () => {
    const all = [summary('rev_a', PROJECT_ID, 2), summary('rev_b', null, 1)]
    const bridge = reviewBridge()
      .handle('reviews.list', params => ok(params.projectId === undefined ? all : all.filter(item => item.projectIds.includes(params.projectId!))))
    const { controller } = await mountMain(bridge, { name: 'reviews', projectId: PROJECT_ID })
    const row = screen.getByRole('button', { name: /^范围 rev_a/ })
    row.focus()
    fireEvent.click(row)
    await settle()
    expect(controller.state.page).toEqual({ name: 'review', id: 'rev_a' })
    fireEvent.click(screen.getByRole('button', { name: /^返回/ }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'reviews', projectId: PROJECT_ID })
    expect(screen.getByRole('combobox', { name: '项目' }).textContent).toContain('方案验证')
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
    })
    expect(document.activeElement?.getAttribute('data-fk')).toBe('rvRow:rev_a')
  })
})

describe('复盘列表上失败的任务（V-02、红线 4）', () => {
  it('「重试」不直接发：打开面板，范围、排除项按那次发出的预填，失败的那条在面板里；看过预览再发，失败的那条被取代', async () => {
    let next = 0
    const bridge = reviewBridge().handle('reviews.list', () => ok([])).handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(screen.getAllByRole('button', { name: '新建复盘' })[0] as HTMLElement)
    await settle()
    let dialog = screen.getByRole('dialog', { name: '新建复盘' })
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    // 关掉面板去别处，生成在后台失败了；回到列表上看到它。
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/network' } })
    })
    await settle()
    const card = screen.getByRole('region', { name: '复盘没有生成' })
    expect(within(card).getByText('范围：方案验证 · 11-03 至 11-09')).toBeTruthy()
    const previews = bridge.callsTo('materials.preview').length
    fireEvent.click(within(card).getByRole('button', { name: '重试' }))
    await settle()
    expect(bridge.callsTo('reviews.generate')).toHaveLength(1)
    dialog = screen.getByRole('dialog', { name: '新建复盘' })
    expect(within(dialog).getByRole('combobox', { name: '项目' }).textContent).toBe('方案验证')
    expect(bridge.callsTo('materials.preview').length).toBeGreaterThan(previews)
    expect(bridge.callsTo('materials.preview').at(-1)).toEqual({
      scope: { kind: 'project', projectId: PROJECT_ID }, exclusions: [ENTRY_1], excludeTypes: [], truncate: false,
    })
    const inPanel = within(dialog).getByRole('region', { name: '复盘没有生成' })
    expect(within(inPanel).getByText('连不上模型服务，请检查网络')).toBeTruthy()
    fireEvent.click(within(inPanel).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('reviews.generate')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
  })

  it('日期范围复盘的「重试」：预填那次勾选的项目，没勾的项目照样不勾', async () => {
    const other = fid('prj', 2)
    let next = 0
    const bridge = reviewBridge()
      .handle('reviews.list', () => ok([]))
      .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' }), project({ id: other, name: '读论文' })]))
      .handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(screen.getAllByRole('button', { name: '新建复盘' })[0] as HTMLElement)
    await settle()
    let dialog = screen.getByRole('dialog', { name: '新建复盘' })
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '读论文' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const sent = bridge.callsTo('reviews.generate')[0]
    expect(sent?.scope).toMatchObject({ kind: 'range', projectIds: [PROJECT_ID] })
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/network' } })
    })
    await settle()
    fireEvent.click(within(screen.getByRole('region', { name: '复盘没有生成' })).getByRole('button', { name: '重试' }))
    await settle()
    dialog = screen.getByRole('dialog', { name: '新建复盘' })
    expect(isChecked(within(dialog).getByRole('radio', { name: '日期范围' }))).toBe(true)
    expect(isChecked(within(dialog).getByRole('checkbox', { name: '方案验证' }))).toBe(true)
    expect(isChecked(within(dialog).getByRole('checkbox', { name: '读论文' }))).toBe(false)
    // 预览按那次的范围读，不先按「一个项目都没有」读一次。
    const scopes = bridge.callsTo('materials.preview').map(call => call.scope)
    expect(scopes.at(-1)).toEqual(sent?.scope)
    expect(scopes.filter(scope => scope.kind === 'range' && scope.projectIds.length === 0)).toEqual([])
    fireEvent.click(within(within(dialog).getByRole('region', { name: '复盘没有生成' })).getByRole('button', { name: '重试' }))
    await settle()
    expect(bridge.callsTo('reviews.generate').at(-1)?.scope).toEqual(sent?.scope)
  })
})

describe('新建复盘的面板（V-01、V-02、4.5）', () => {
  async function openComposer(bridge: FakeBridge): Promise<HTMLElement> {
    await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(screen.getAllByRole('button', { name: '新建复盘' })[0] as HTMLElement)
    await settle()
    return screen.getByRole('dialog', { name: '新建复盘' })
  }

  it('先选范围；日期预设按周起始算；没有记录时生成前就提示（AT-17）', async () => {
    const bridge = reviewBridge({ preview: () => preview({ noEntries: true }) }).handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    expect(within(dialog).getByText('请选择一个项目。')).toBeTruthy()
    expect(disabled(within(dialog).getByRole('button', { name: '生成复盘' }))).toBe(true)
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toEqual({
      scope: { kind: 'range', from: '2026-11-09', to: '2026-11-11', projectIds: [PROJECT_ID], includeInbox: false },
      exclusions: [],
      excludeTypes: [],
      truncate: false,
    })
    pickPreset(dialog, '昨天')
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).toMatchObject({ from: '2026-11-10', to: '2026-11-10' })
    expect(within(dialog).getByText('只有计划和统计，复盘只能整理计划与统计，不能还原过程。')).toBeTruthy()
  })

  it('日期范围可以勾选含无项目任务：默认不勾，勾了才进预览的范围；一个项目都不勾时只勾它也能预览', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    const checkbox = within(dialog).getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' })
    expect(isChecked(checkbox)).toBe(false)
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).not.toHaveProperty('includeNoProject')
    fireEvent.click(checkbox)
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).toMatchObject({ kind: 'range', projectIds: [PROJECT_ID], includeNoProject: true })
    // 取消唯一的项目：还有无项目任务这个来源，不报「至少选一个」
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '方案验证' }))
    await settle()
    expect(within(dialog).queryByText('请至少勾选一个项目，或勾选含收件箱、含无项目任务。')).toBeNull()
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).toMatchObject({ projectIds: [], includeNoProject: true })
    fireEvent.click(checkbox)
    await settle()
    expect(within(dialog).getByText('请至少勾选一个项目，或勾选含收件箱、含无项目任务。')).toBeTruthy()
  })

  it('勾含无项目任务、含收件箱不清掉这一轮的排除：刚排除的内容不回到发送列表；改日期是另一组材料才清（红线 4）', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual([ENTRY_1])
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ scope: { includeNoProject: true }, exclusions: [ENTRY_1] })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '含收件箱里这段时间的记录' }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ scope: { includeInbox: true, includeNoProject: true }, exclusions: [ENTRY_1] })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual([ENTRY_1])
    pickPreset(dialog, '昨天')
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ scope: { from: '2026-11-10', to: '2026-11-10' }, exclusions: [] })
  })

  it('只勾一个来源时取消再勾回：这一轮的排除项还在，不回到发送列表（红线 4）', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    const noProject = within(dialog).getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' })
    fireEvent.click(noProject)
    await settle()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '方案验证' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ scope: { projectIds: [], includeNoProject: true }, exclusions: [ENTRY_1] })
    fireEvent.click(noProject)
    await settle()
    expect(within(dialog).getByText('请至少勾选一个项目，或勾选含收件箱、含无项目任务。')).toBeTruthy()
    fireEvent.click(noProject)
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ scope: { projectIds: [], includeNoProject: true }, exclusions: [ENTRY_1] })
  })

  it('取消唯一来源后改日期，再勾回时重新选择排除项和截取', async () => {
    const bridge = reviewBridge({
      preview: ({ truncate }) => preview({ overBudget: true, budget: { limit: 24000, estimated: truncate ? 20000 : 30000 } }),
    }).handle('reviews.list', () => ok([]))
    const dialog = within(await openComposer(bridge))
    fireEvent.click(dialog.getByRole('radio', { name: '日期范围' }))
    await settle()
    const noProject = dialog.getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' })
    fireEvent.click(noProject)
    fireEvent.click(dialog.getByRole('checkbox', { name: '方案验证' }))
    await settle()
    fireEvent.click(dialog.getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(dialog.getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    fireEvent.click(dialog.getByRole('button', { name: '排除过程记录' }))
    await settle()
    fireEvent.click(dialog.getByRole('button', { name: '截取' }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({ exclusions: [ENTRY_1], excludeTypes: ['entry'], truncate: true })

    fireEvent.click(noProject)
    pickPreset(screen.getByRole('dialog', { name: '新建复盘' }), '今天')
    fireEvent.click(noProject)
    await settle()

    expect(bridge.callsTo('materials.preview').at(-1)).toMatchObject({
      scope: { from: '2026-11-11', to: '2026-11-11', projectIds: [], includeNoProject: true },
      exclusions: [], excludeTypes: [], truncate: false,
    })
    expect(disabled(dialog.getByRole('button', { name: '生成复盘' }))).toBe(true)
  })

  it('没勾含无项目任务、这段时间有这些活动时提示去勾；勾上或没有活动时不提示', async () => {
    const hint = '这段时间还有无项目任务的活动没有算进来：时间块 1 个、会话 2 次、记录 3 条。要一起复盘，勾选上面的「含无项目任务」。'
    let activity = { blocks: 1, sessions: 2, entries: 3 }
    const bridge = reviewBridge({
      // 主进程只在日期范围没勾时给这个字段
      preview: ({ scope }) => (scope.kind === 'range' && scope.includeNoProject !== true ? preview({ noProjectActivity: activity }) : preview()),
    }).handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    expect(within(dialog).queryByText(hint)).toBeNull()
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    expect(within(dialog).getByText(hint).closest('[role="note"]')).not.toBeNull()
    const checkbox = within(dialog).getByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' })
    fireEvent.click(checkbox)
    await settle()
    expect(within(dialog).queryByText(hint)).toBeNull()
    activity = { blocks: 0, sessions: 0, entries: 0 }
    fireEvent.click(checkbox)
    await settle()
    expect(within(dialog).queryByText(/还有无项目任务的活动/)).toBeNull()
  })

  it('重新生成的范围固定、没有这个复选框：不提示去勾', async () => {
    const range: Scope = { kind: 'range', from: '2026-11-03', to: '2026-11-09', projectIds: [PROJECT_ID], includeInbox: false }
    const bridge = reviewBridge({
      detail: () => reviewDetail({ scope: range }),
      preview: () => preview({ scopeLabel: '11-03 至 11-09', noProjectActivity: { blocks: 1, sessions: 2, entries: 3 } }),
    })
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 11-03 至 11-09' })
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).toEqual(range)
    expect(within(dialog).queryByRole('checkbox', { name: '含无项目任务这段时间的计划、会话和记录' })).toBeNull()
    expect(within(dialog).queryByText(/还有无项目任务的活动/)).toBeNull()
  })

  it('项目页「生成复盘」打开面板，范围预先选好这个项目', async () => {
    const bridge = reviewBridge().handle('projects.get', () => ok({
      project: project({ id: PROJECT_ID, name: '方案验证' }), tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 },
    }))
    await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    // 「生成复盘」在页头「⋯」菜单里（spec 5.4）。
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '生成复盘…' }))
    await settle()
    expect(screen.getByRole('dialog', { name: '新建复盘' })).toBeTruthy()
    expect(bridge.callsTo('materials.preview').at(-1)?.scope).toEqual({ kind: 'project', projectId: PROJECT_ID })
  })

  it('项目页 dsh 没有运行时：教练入口标为不可用；菜单里的「生成复盘…」点了说明 dsh 没有运行，不开面板', async () => {
    const bridge = reviewBridge({ online: false }).handle('projects.get', () => ok({
      project: project({ id: PROJECT_ID, name: '方案验证' }), tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 },
    }))
    await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    const coach = screen.getByRole('button', { name: '和教练聊' })
    expect(coach.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '生成复盘…' }))
    await settle()
    expect(screen.getByRole('alertdialog', { name: 'dsh 没有运行' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '新建复盘' })).toBeNull()
  })

  it('生成：面板里显示进度、原始输出，可以取消；完成后跳到这份复盘', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    expect(bridge.callsTo('reviews.generate')).toEqual([{
      scope: { kind: 'project', projectId: PROJECT_ID }, exclusions: [], excludeTypes: [], truncate: false, hostId: 'host-web',
    }])
    expect(within(dialog).getByText('正在生成复盘…')).toBeTruthy()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'streaming', chars: 12, text: '```json\n{"goal"' })
    await settle()
    expect(within(dialog).getByText('已收到 12 字')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '查看原始输出' }))
    expect(within(dialog).getByLabelText('模型的原始输出').textContent).toBe('```json\n{"goal"')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消生成' }))
    await settle()
    expect(bridge.callsTo('reviews.cancel')).toEqual([{ jobId: 'job-1' }])
  })

  it('生成中：显示「这次发出的」快照和复盘草稿骨架；生成期间预览数据变了，快照不变', async () => {
    let entries = 3
    const bridge = reviewBridge({ preview: () => preview({ budget: { limit: 24000, estimated: 3000 + entries } }) }).handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const sent = within(dialog).getByRole('region', { name: '这次发出的' })
    const before = sent.textContent
    expect(before).toContain('3,003 / 预算 24,000')
    expect(within(dialog).getByText('材料已经发出，生成期间改日历、记录不会改变这一次的内容。')).toBeTruthy()
    entries = 90
    act(() => {
      bridge.emit('data.changed', { kinds: ['entries'] })
    })
    await settle()
    expect(within(dialog).getByRole('region', { name: '这次发出的' }).textContent).toBe(before)
  })

  it('第一次使用 AI：抽屉换成说明一屏，列出这一次会发送什么；取消回到材料什么都不发，确认后记进偏好再发', async () => {
    let current = prefs({ aiNoticeAcknowledged: false })
    const bridge = reviewBridge()
      .handle('reviews.list', () => ok([]))
      .handle('prefs.get', () => ok(current))
      .handle('prefs.update', ({ patch }) => {
        current = { ...current, ...patch }
        return ok({ prefs: current, shortcuts: [], saved: true })
      })
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    const notice = within(dialog).getByRole('region', { name: '第一次使用 AI 功能' })
    expect(within(notice).getByText('发送到')).toBeTruthy()
    expect(bridge.callsTo('reviews.generate')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(within(dialog).queryByRole('region', { name: '第一次使用 AI 功能' })).toBeNull()
    expect(bridge.callsTo('reviews.generate')).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '知道了，继续' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { aiNoticeAcknowledged: true } }])
    expect(bridge.callsTo('reviews.generate')).toHaveLength(1)
  })

  it('复盘列表读不到时可以重试', async () => {
    let calls = 0
    const bridge = reviewBridge().handle('reviews.list', () => (++calls === 1 ? { ok: false, error: { code: 'daybook/store/unavailable' } } : ok([])))
    await mountMain(bridge, { name: 'reviews' })
    expect(screen.getByRole('alert').textContent).toContain('加载失败')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('还没有复盘')).toBeTruthy()
  })

  it('完成后关掉面板、跳到这份复盘，提示算看过', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    await settle()
    expect(screen.queryByRole('dialog', { name: '新建复盘' })).toBeNull()
    expect(screen.getByRole('heading', { name: '方案验证' })).toBeTruthy()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
    // 用户就在面板里等着，不另弹「复盘已生成」的提示；只给读屏一句（不显示）。
    expect(document.querySelector('.db-toast')).toBeNull()
    const quiet = screen.getByText('复盘已生成')
    expect(quiet.getAttribute('data-quiet')).toBe('true')
    expect(quiet.classList.contains('db-sr-only')).toBe(true)
  })

  it('失败：写明可读的原因、没有创建任何东西；不自动重试，「重试」发出面板里显示的（没改过就和第一次一样）', async () => {
    let next = 0
    const bridge = reviewBridge().handle('reviews.list', () => ok([])).handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    // 卡片的状态区：进行中和失败后是同一个实时区域（读屏才会读出结果）；已收到的字数不是实时区域。
    const state = within(dialog).getByRole('region', { name: '正在生成复盘…' }).querySelector('.db-job-state')
    expect(state?.getAttribute('role')).toBe('status')
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'streaming', chars: 3, text: 'abc' })
    await settle()
    expect(within(dialog).getByText('已收到 3 字').getAttribute('role')).toBeNull()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    await settle()
    const card = within(dialog).getByRole('region', { name: '复盘没有生成' })
    expect(card.querySelector('.db-job-state')).toBe(state)
    expect(state?.textContent).toBe('复盘没有生成模型响应超时')
    expect(within(dialog).getByText(/没有创建任何复盘、任务或记录/)).toBeTruthy()
    expect(bridge.callsTo('reviews.generate')).toHaveLength(1)
    // 发送目标在底栏（V0.1.2）：「重试」和「生成复盘」都按它发送。
    expect(within(dialog).getByText(/^将发送到：/)).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('reviews.generate')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
    expect(within(dialog).getByText('正在生成复盘…')).toBeTruthy()
  })

  it('失败后在预览里排除了一条记录：「重试」按排除后的发出（红线 4：发送前看到的就是要发出的）', async () => {
    let next = 0
    const bridge = reviewBridge().handle('reviews.list', () => ok([])).handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/rate-limit' } })
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '展开过程记录' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^11-11 10:42/ }))
    await settle()
    expect(bridge.callsTo('materials.preview').at(-1)?.exclusions).toEqual([ENTRY_1])
    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }))
    await settle()
    const calls = bridge.callsTo('reviews.generate')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.exclusions).toEqual([])
    expect(calls[1]?.exclusions).toEqual([ENTRY_1])
  })

  it('失败后把范围改成日期范围：「重试」按改过的范围发；新的预览还在读时不能点', async () => {
    let next = 0
    let hold = false
    let release: (() => void) | null = null
    const bridge = reviewBridge()
      .handle('reviews.list', () => ok([]))
      .handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
      .handle('materials.preview', async () => {
        if (hold) {
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return ok(preview({ scopeLabel: '方案验证' }))
      })
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    await settle()
    hold = true
    fireEvent.click(within(dialog).getByRole('radio', { name: '日期范围' }))
    await settle()
    const retry = within(within(dialog).getByRole('region', { name: '复盘没有生成' })).getByRole('button', { name: '重试' })
    expect(disabled(retry)).toBe(true)
    act(() => {
      release?.()
    })
    await settle()
    expect(disabled(retry)).toBe(false)
    fireEvent.click(retry)
    await settle()
    expect(bridge.callsTo('reviews.generate').at(-1)?.scope).toEqual(bridge.callsTo('materials.preview').at(-1)?.scope)
    expect(bridge.callsTo('reviews.generate').at(-1)?.scope).toMatchObject({ kind: 'range' })
  })

  it('连点两下「重试」只发起一次生成（每次生成都是一次模型调用）', async () => {
    let next = 0
    const bridge = reviewBridge().handle('reviews.list', () => ok([])).handle('reviews.generate', () => ok({ jobId: `job-${++next}` }))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/network' } })
    await settle()
    const retry = within(dialog).getByRole('button', { name: '重试' })
    fireEvent.click(retry)
    fireEvent.click(retry)
    await settle()
    expect(bridge.callsTo('reviews.generate')).toHaveLength(2)
  })

  it('解析失败：显示原文并标「未能解析为结构化复盘」，不保存为复盘，可以重新生成', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'parse-failed', raw: '这不是 JSON' })
    await settle()
    expect(within(dialog).getByText('未能解析为结构化复盘')).toBeTruthy()
    expect(within(dialog).getByLabelText('模型的原始输出').textContent).toBe('这不是 JSON')
    expect(within(dialog).getByRole('button', { name: '重新生成' })).toBeTruthy()
  })

  it('请求本身失败（例如选定的 dsh 不在线）：面板里说明原因，范围和排除项都还在', async () => {
    const bridge = reviewBridge().handle('reviews.list', () => ok([]))
      .handle('reviews.generate', () => ({ ok: false, error: { code: 'daybook/host/target-offline' } }))
    const dialog = await openComposer(bridge)
    pickProject(dialog)
    await settle()
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    expect(within(dialog).getByRole('alert').textContent).toContain('选定的 dsh 不在线')
    expect(within(dialog).getByRole('combobox', { name: '项目' }).textContent).toBe('方案验证')
  })
})

describe('复盘页与列表的细节', () => {
  const summaryOf = (id: string, projectId: string | null) => ({
    id, scopeLabel: `范围 ${id}`, projectId, projectIds: projectId === null ? [] : [projectId], status: 'draft' as const, versionCount: 1, generatedAt: 1, updatedAt: 1,
  })

  it('条目的行内编辑：Esc 收起并还原文字，焦点回到「编辑这一条」；取消、保存也一样', async () => {
    const bridge = reviewBridge().handle('reviews.editItem', () => ok(reviewDetail()))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    const edit = (): HTMLElement => within(item('facts.1')).getByRole('button', { name: '编辑这一条' })
    fireEvent.click(edit())
    let box = within(item('facts.1')).getByRole('textbox')
    fireEvent.change(box, { target: { value: '改了一半' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    await settle()
    expect(item('facts.1').hasAttribute('data-editing')).toBe(false)
    expect(document.activeElement).toBe(edit())
    // 再打开时是原文，不是改了一半的文字
    fireEvent.click(edit())
    box = within(item('facts.1')).getByRole('textbox')
    expect((box as HTMLTextAreaElement).value).not.toBe('改了一半')
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '取消' }))
    await settle()
    expect(document.activeElement).toBe(edit())
    fireEvent.click(edit())
    fireEvent.change(within(item('facts.1')).getByRole('textbox'), { target: { value: '新的事实' } })
    fireEvent.click(within(item('facts.1')).getByRole('button', { name: '保存' }))
    await settle()
    expect(bridge.callsTo('reviews.editItem')).toHaveLength(1)
    expect(document.activeElement).toBe(edit())
  })

  it('页头「查看模型原文」开着时，单条的「收起原文」能收起这一条', async () => {
    await mountMain(reviewBridge(), { name: 'review', id: REVIEW_ID })
    pickMore('查看模型原文')
    const fact0 = item('facts.0')
    expect(within(fact0).getByText('11-11 发现评价标准未明确，实现推迟')).toBeTruthy()
    fireEvent.click(within(fact0).getByRole('button', { name: '收起原文' }))
    expect(within(fact0).queryByText('11-11 发现评价标准未明确，实现推迟')).toBeNull()
    fireEvent.click(within(fact0).getByRole('button', { name: '查看模型原文' }))
    expect(within(fact0).getByText('11-11 发现评价标准未明确，实现推迟')).toBeTruthy()
  })

  it('筛选菜单里没有复盘的项目写 0，并带上变淡的标记', async () => {
    const OTHER = fid('prj', 2)
    const bridge = reviewBridge()
      .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' }), project({ id: OTHER, name: '对照实验' })]))
      .handle('reviews.list', () => ok([summaryOf('rev_a', PROJECT_ID)]))
    await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(screen.getByRole('combobox', { name: '项目' }))
    const menu = screen.getByRole('menu')
    const zero = within(menu).getByRole('menuitemradio', { name: /^对照实验/ })
    expect(zero.querySelector('[data-rv-zero]')?.textContent).toBe('0')
    expect(within(menu).getByRole('menuitemradio', { name: /^方案验证/ }).querySelector('[data-rv-zero]')).toBeNull()
  })

  it('看旧版本时导出的是正在看的这一版', async () => {
    const v2 = reviewVersion({ id: REVIEW_VERSION_2, versionNo: 2, edits: {} })
    const versions = [{ id: REVIEW_VERSION_1, versionNo: 1, generatedAt: 1 }, { id: REVIEW_VERSION_2, versionNo: 2, generatedAt: 2 }]
    const bridge = reviewBridge({
      detail: params => reviewDetail({ version: params.versionId === REVIEW_VERSION_1 ? reviewVersion() : v2, versions }),
    }).handle('reviews.exportMarkdown', () => ok({ path: null }))
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    pickVersion(1)
    await settle()
    pickMore('导出 .md…')
    fireEvent.click(within(screen.getByRole('alertdialog', { name: '导出这份复盘？' })).getByRole('button', { name: '选择位置…' }))
    await settle()
    expect(bridge.callsTo('reviews.exportMarkdown')).toEqual([{ reviewIds: [REVIEW_ID], versionId: REVIEW_VERSION_1 }])
  })

  it('筛选后打开一份复盘并删除：回到刚才的筛选列表', async () => {
    const all = [summaryOf('rev_a', PROJECT_ID), summaryOf('rev_b', null)]
    const bridge = reviewBridge()
      .handle('reviews.list', params => ok(params.projectId === undefined ? all : all.filter(item => item.projectIds.includes(params.projectId!))))
      .handle('proposals.list', () => ok([]))
      .handle('reviews.remove', () => ok({}))
    const { controller } = await mountMain(bridge, { name: 'reviews', projectId: PROJECT_ID })
    fireEvent.click(screen.getByRole('button', { name: /^范围 rev_a/ }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'review', id: 'rev_a' })
    pickMore('删除复盘…')
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除这份复盘？' })).getByRole('button', { name: '删除复盘' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'reviews', projectId: PROJECT_ID })
  })

  it('筛选到没有复盘的项目，点「看全部项目」：焦点落到页头的筛选按钮，不掉到 body', async () => {
    const OTHER = fid('prj', 2)
    const bridge = reviewBridge()
      .handle('projects.list', () => ok([project({ id: PROJECT_ID, name: '方案验证' }), project({ id: OTHER, name: '空项目' })]))
      .handle('reviews.list', params => ok(params.projectId === undefined ? [summaryOf('rev_a', PROJECT_ID)] : []))
    await mountMain(bridge, { name: 'reviews', projectId: OTHER })
    fireEvent.click(screen.getByRole('button', { name: '看全部项目' }))
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
    })
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: '项目' }))
  })

  it('重新生成中删除复盘：先取消这次生成，列表上不留「复盘没有生成」和指向已删复盘的「重试」', async () => {
    const bridge = reviewBridge()
      .handle('proposals.list', () => ok([]))
      .handle('reviews.remove', () => ok({}))
      .handle('reviews.list', () => ok([]))
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    const dialog = screen.getByRole('dialog', { name: '重新生成复盘 · 方案验证 · 11-03 至 11-09' })
    fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
    await settle()
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
    await settle()
    pickMore('删除复盘…')
    await settle()
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除这份复盘？' })).getByRole('button', { name: '删除复盘' }))
    await settle()
    expect(bridge.callsTo('reviews.cancel')).toEqual([{ jobId: 'job-1' }])
    expect(bridge.callsTo('reviews.remove')).toHaveLength(1)
    // 取消后主进程推来的结果、或生成自己失败的结果，都不再出现在界面上
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/not-found' } })
    })
    await settle()
    expect(screen.queryByRole('region', { name: '复盘没有生成' })).toBeNull()
    expect(controller.state.jobs.filter(job => job.jobId === 'job-1')).toEqual([])
  })

  it('「缩小范围」后新预览可用时，焦点落到「生成复盘」', async () => {
    const bridge = reviewBridge({
      preview: ({ scope }) => preview({ overBudget: scope.kind === 'project', budget: { limit: 24000, estimated: scope.kind === 'project' ? 30000 : 3000 } }),
    }).handle('projects.get', () => ok({
      project: project({ id: PROJECT_ID, name: '方案验证' }), tasks: [], timeline: [], duplicateName: false, planned: { count: 0, durationMs: 0 },
    }))
    await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    fireEvent.click(screen.getByRole('button', { name: '项目更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '生成复盘…' }))
    await settle()
    const dialog = within(screen.getByRole('dialog', { name: '新建复盘' }))
    expect(disabled(dialog.getByRole('button', { name: '生成复盘' }))).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: /^改为这个项目最近 7 天/ }))
    await settle()
    const generate = dialog.getByRole('button', { name: '生成复盘' })
    expect(disabled(generate)).toBe(false)
    expect(document.activeElement).toBe(generate)
  })
})
