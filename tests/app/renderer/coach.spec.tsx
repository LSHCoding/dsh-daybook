// @vitest-environment jsdom
// 「和教练聊」的范围与材料预览（需求 X-01、5.7、4.4、4.8，design-spec 6、10.1 至 10.3、10.11）：
// 数量与展开、逐条和整类排除（含排除任务的连带说明）、记住的排除项一键恢复、超出预算的三种处理与未覆盖列表、
// 发送目标行（就绪、不在线时切换、没有模型、dsh 没有运行）、第一次使用说明只出现一次、开对话的请求与失败。
// V0.1.9 起任务、项目详情头上的「和教练聊」换成「商量一下」（到「今天」开一段）；这个面板只剩对话记录页的「重试」能打开，
// 这里直接经总控打开。AI 入口按钮不可用时的说明浮层改在复盘列表页的「新建复盘」上验。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { CoachRequest, MainController } from '../../../src/app/renderer/main/controller.ts'
import type { AppParams } from '../../../src/shared/app-api.ts'
import type { AppStatus, ConversationSummary, MaterialPreview, Prefs, ProjectDetail } from '../../../src/shared/types.ts'
import {
  disposeControllers, fail, installDomStubs, mainBridge, mountMain, NOW, ok, prefs, project, settle, status, task, taskDetail, taskItem,
  trapUnhandled, type FakeBridge,
} from './helpers.tsx'
import {
  CONVERSATION_ID, conversationSummary, ENTRY_1, ENTRY_3, fid, host, item, onlineStatus, preview, PROJECT_ID, ref, TASK_ID,
} from './ai-fixtures.ts'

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

const TASK = task({ id: TASK_ID, title: '实现最小对照', projectId: PROJECT_ID })
const TITLE = '和教练聊 · 范围：任务「实现最小对照」'

interface Setup {
  status?: AppStatus
  prefs?: Prefs
  preview?: (params: AppParams<'materials.preview'>) => MaterialPreview
}

function coachBridge(setup: Setup = {}): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(setup.status ?? onlineStatus()))
    .handle('prefs.get', () => ok(setup.prefs ?? prefs({ aiNoticeAcknowledged: true })))
    .handle('tasks.detail', () => ok(taskDetail(TASK, { item: taskItem(TASK, { projectName: '方案验证' }) })))
    .handle('materials.preview', params => ok(setup.preview?.(params) ?? preview()))
}

/** 打开面板：对话记录页的「重试」走的就是 openCoach。 */
async function askCoach(controller: MainController, request: CoachRequest = { scope: { kind: 'task', taskId: TASK_ID }, label: '实现最小对照' }): Promise<void> {
  act(() => {
    controller.openCoach(request)
  })
  await settle()
}

async function openPanel(bridge: FakeBridge): Promise<HTMLElement> {
  const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
  await askCoach(controller)
  return screen.getByRole('dialog', { name: TITLE })
}

/** 同 openPanel，另返回总控（测试里要重读状态）。 */
async function openPanelWith(bridge: FakeBridge): Promise<{ panel: HTMLElement; refresh: () => Promise<void> }> {
  const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
  await askCoach(controller)
  return { panel: screen.getByRole('dialog', { name: TITLE }), refresh: controller.refreshStatus.bind(controller) }
}

/** 面板开着时发送目标的状态变了（dsh 退出、profile 掉线）：改一下假主进程的状态，让总控重读。 */
async function changeStatus(bridge: FakeBridge, next: AppStatus, refresh: () => Promise<void>): Promise<void> {
  bridge.handle('app.status', () => ok(next))
  await act(refresh)
  await settle()
}

/** 按钮是否不可用（getByRole 返回 HTMLElement，这里不做类型断言）。 */
function disabled(element: HTMLElement): boolean {
  return element instanceof HTMLButtonElement && element.disabled
}

function lastPreview(bridge: FakeBridge): AppParams<'materials.preview'> | undefined {
  return bridge.callsTo('materials.preview').at(-1)
}

describe('材料预览面板（X-01、5.7）', () => {
  it('在已归档的任务旁标记其状态，预览仍允许取消勾选', async () => {
    const archived = { ...item('task', fid('tsk', 5), '以前的任务'), archived: true }
    const panel = await openPanel(coachBridge({
      preview: () => preview({
        groups: [{ type: 'task', items: [item('task', TASK_ID, '当前任务'), archived] }],
      }),
    }))
    fireEvent.click(within(panel).getByRole('button', { name: '展开任务' }))
    const list = within(panel).getByRole('list', { name: '任务' })
    expect(within(list).getAllByText('已归档')).toHaveLength(1)
    expect(within(list).getByRole('checkbox', { name: '以前的任务 已归档' }).getAttribute('aria-checked')).toBe('true')
    expect(within(list).getByRole('checkbox', { name: '当前任务' }).getAttribute('aria-checked')).toBe('true')
  })

  it('按类型列出数量和估算，记录按来源类型分列；展开后逐条列出', async () => {
    const bridge = coachBridge()
    const panel = await openPanel(bridge)
    expect(lastPreview(bridge)).toEqual({ scope: { kind: 'task', taskId: TASK_ID }, exclusions: [], excludeTypes: [], truncate: false })
    expect(within(panel).getByText('估算 3,212 / 预算 24,000')).toBeTruthy()
    // 组名是展开按钮，数量写在复选框的读屏名里
    expect(within(panel).getByRole('checkbox', { name: '项目意图（1）' })).toBeTruthy()
    expect(within(panel).getByRole('checkbox', { name: '计划时间块（2）' })).toBeTruthy()
    expect(within(panel).getByRole('checkbox', { name: '想法（3）' })).toBeTruthy()
    expect(within(panel).getByText(/手写 2/)).toBeTruthy()
    expect(within(panel).getByText(/用户确认的 AI 内容 1/)).toBeTruthy()
    const stats = panel.querySelector('.db-pv-stats')?.textContent ?? ''
    for (const part of ['任务 1', '计划 2 段 / 5 小时', '实际 1 次 / 1 小时 48 分', '想法 3 条']) expect(stats).toContain(part)
    expect(within(panel).getByRole('button', { name: /按字符数估算/ })).toBeTruthy()
    expect(within(panel).queryByRole('list', { name: '想法' })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: '展开想法' }))
    const list = within(panel).getByRole('list', { name: '想法' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(within(list).getByText('今天原本要实现，但发现评价标准还没有明确。')).toBeTruthy()
  })

  it('逐条排除：下一次预览带上排除项，那一条标「已排除」，数量写明排除了几条；可以勾回', async () => {
    const bridge = coachBridge()
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '展开想法' }))
    const list = within(panel).getByRole('list', { name: '想法' })
    const first = within(list).getAllByRole('checkbox')[0]
    if (first === undefined) throw new Error('missing checkbox')
    fireEvent.click(first)
    await settle()
    expect(lastPreview(bridge)?.exclusions).toEqual([ENTRY_1])
    expect(within(panel).getByRole('checkbox', { name: '想法（3，已排除 1）' })).toBeTruthy()
    expect(within(list).getByText('已排除')).toBeTruthy()
    expect(within(panel).getByText(/手写 1/)).toBeTruthy()
    fireEvent.click(first)
    await settle()
    expect(lastPreview(bridge)?.exclusions).toEqual([])
  })

  it('写明排除任务会连带它的时间块、会话和记录；随任务排除、记住的排除项不能单独勾回', async () => {
    const cascaded = preview()
    const entries = cascaded.groups.find(group => group.type === 'entry')
    if (entries === undefined) throw new Error('missing group')
    entries.items = entries.items.map(value => (value.ref.id === ENTRY_3 ? { ...value, excluded: true } : value))
    const panel = await openPanel(coachBridge({ preview: () => cascaded }))
    expect(within(panel).getByText('排除任务会同时排除它的时间块、专注和想法。')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '展开想法' }))
    const list = within(panel).getByRole('list', { name: '想法' })
    const boxes = within(list).getAllByRole('checkbox') as HTMLButtonElement[]
    expect(boxes.map(box => box.disabled)).toEqual([false, false, true])
    expect(within(list).getByText('随任务或记住的排除项')).toBeTruthy()
    // 整类排除任务时，连带的行要勾回的是「任务」这一组的勾选框，逐条的所属任务行是禁用的
    expect(within(panel).getByText(/勾回所属任务，或勾回「任务」这一类/)).toBeTruthy()
  })

  it('整类排除：取消一类的勾选，下一次预览带上这一类', async () => {
    const bridge = coachBridge()
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('checkbox', { name: '计划时间块（2）' }))
    await settle()
    expect(lastPreview(bridge)?.excludeTypes).toEqual(['block'])
    expect(within(panel).getByText('整类已排除')).toBeTruthy()
  })

  it('记住的排除项可以一键恢复', async () => {
    const bridge = coachBridge({ preview: () => preview({ rememberedExclusions: 2 }) }).handle('materials.restoreExclusions', () => ok({}))
    const panel = await openPanel(bridge)
    expect(within(panel).getByText('这个范围记住了 2 条排除项。')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '全部恢复' }))
    await settle()
    expect(bridge.callsTo('materials.restoreExclusions')).toEqual([{ scope: { kind: 'task', taskId: TASK_ID } }])
    expect(screen.getByText('已恢复记住的排除项')).toBeTruthy()
    expect(bridge.callsTo('materials.preview').length).toBeGreaterThan(1)
  })

  it('读预览失败时不能发送：面板留着上一次的预览，勾回的那条按会发送显示（不锁住）；重新读取后才能发送（红线 4）', async () => {
    let failing = false
    // 主进程按请求里的排除项标出已排除的条目。
    const bridge = coachBridge().handle('materials.preview', (params) => {
      if (failing) return fail('daybook/db/unavailable')
      const value = preview()
      const groups = value.groups.map(group => ({
        ...group,
        items: group.items.map(entry => ({ ...entry, excluded: params.exclusions.includes(entry.ref.id) })),
      }))
      return ok({ ...value, groups })
    })
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '展开想法' }))
    const row = (): HTMLElement => {
      const found = within(panel).getByText('今天原本要实现，但发现评价标准还没有明确。').closest('li')
      if (found === null) throw new Error('missing row')
      return found
    }
    fireEvent.click(within(row()).getByRole('checkbox'))
    await settle()
    expect(row().getAttribute('data-state')).toBe('excluded')
    failing = true
    fireEvent.click(within(row()).getByRole('checkbox'))
    await settle()
    expect(lastPreview(bridge)?.exclusions).toEqual([])
    expect(within(panel).getByRole('alert').textContent).toContain('加载失败')
    // 这一条会按当前勾选发出：显示成会发送、可以再勾掉，不当成随任务排除的锁住。
    expect(row().getAttribute('data-state')).toBe('included')
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
    expect(disabled(within(panel).getByRole('button', { name: '只附加范围' }))).toBe(true)
    failing = false
    fireEvent.click(within(panel).getByRole('button', { name: '重新读取' }))
    await settle()
    expect(within(panel).queryByRole('alert')).toBeNull()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(false)
  })

  it('范围里没有记录时提前说明（AT-17）；只有项目意图时说明仍可以开始', async () => {
    const empty = preview({ noEntries: true, groups: preview().groups.filter(group => group.type !== 'entry') })
    const panel = await openPanel(coachBridge({ preview: () => empty }))
    expect(within(panel).getByText('这个范围里还没有想法，教练只能根据任务说明和计划来讨论。')).toBeTruthy()
    cleanup()
    disposeControllers()
    const intent = preview({ noEntries: true, groups: [{ type: 'project', items: [item('project', PROJECT_ID, '方案验证')] }] })
    const second = await openPanel(coachBridge({ preview: () => intent }))
    expect(within(second).getByText(/只有项目意图/)).toBeTruthy()
    expect(disabled(within(second).getByRole('button', { name: '开始对话' }))).toBe(false)
  })
})

describe('超出预算（X-01、AT-15、design-spec 10.2）', () => {
  const dropped = [ref('entry', ENTRY_1, { time: '2026-11-11 10:42' }), ref('session', fid('wss', 1), { time: '2026-11-11 09:05' })]

  function overBudget(params: AppParams<'materials.preview'>): MaterialPreview {
    if (params.truncate) return preview({ overBudget: true, budget: { limit: 24000, estimated: 23800 }, truncated: dropped })
    return preview({ overBudget: true, budget: { limit: 24000, estimated: 30000 } })
  }

  it('不能直接发送，给出缩小范围、排除一类、最新优先截取三种处理', async () => {
    const bridge = coachBridge({ preview: overBudget })
    const panel = await openPanel(bridge)
    expect(within(panel).getByText('材料估算 30,000，超出预算 24,000，不能直接发送。可以：')).toBeTruthy()
    const actions = within(panel).getByRole('list', { name: '超出预算时的处理' })
    expect(within(actions).getByText('缩小范围')).toBeTruthy()
    expect(within(actions).getByText('这个范围不能再缩小。')).toBeTruthy()
    expect(within(actions).getByText('排除一类材料')).toBeTruthy()
    expect(within(actions).getByText('最新优先截取')).toBeTruthy()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
    expect(disabled(within(panel).getByRole('button', { name: '只附加范围' }))).toBe(true)
    fireEvent.click(within(actions).getByRole('button', { name: '排除想法' }))
    await settle()
    expect(lastPreview(bridge)?.excludeTypes).toEqual(['entry'])
  })

  it('选择最新优先截取后可以发送，并列出未覆盖的条目', async () => {
    const bridge = coachBridge({ preview: overBudget })
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '截取' }))
    await settle()
    expect(lastPreview(bridge)?.truncate).toBe(true)
    expect(within(panel).getByText('已选择最新优先截取：2 条不会发送。')).toBeTruthy()
    expect(within(panel).getByText('未覆盖 2 条')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '查看列表' }))
    const cut = within(panel).getByRole('list', { name: '未覆盖的条目' })
    expect(within(cut).getByText('想法 · 2026-11-11 10:42')).toBeTruthy()
    expect(within(cut).getByText('专注 · 2026-11-11 09:05')).toBeTruthy()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(false)
    expect(within(panel).getByRole('button', { name: '取消截取' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('切换截取、新的预览还没回来时，预算区按正在显示的那份预览说明，不报不存在的状态', async () => {
    const waiting: Array<() => void> = []
    let hold = false
    const bridge = coachBridge().handle('materials.preview', (params) => {
      if (!hold) return ok(overBudget(params))
      return new Promise((resolve) => {
        waiting.push(() => {
          resolve(ok(overBudget(params)))
        })
      })
    })
    const panel = await openPanel(bridge)
    const box = (): Element | null => panel.querySelector('.db-pv-over')
    const release = async (): Promise<void> => {
      for (const done of waiting.splice(0)) done()
      await settle()
    }
    hold = true
    fireEvent.click(within(panel).getByRole('button', { name: '截取' }))
    await settle()
    // 截取的预览还在路上：显示的仍是没截取的那份，说的是「超出预算」，不是「本身就超出预算」。
    expect(box()?.getAttribute('data-budget')).toBe('over')
    expect(within(panel).queryByText('项目意图、任务列表和统计本身就超出预算，请缩小范围')).toBeNull()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
    await release()
    expect(box()?.getAttribute('data-budget')).toBe('truncated')
    fireEvent.click(within(panel).getByRole('button', { name: '取消截取' }))
    await settle()
    // 不截取的预览还在路上：显示的仍是截取后的那份（估算 23,800），不说它超出预算。
    expect(box()?.getAttribute('data-budget')).toBe('truncated')
    expect(within(panel).queryByText(/材料估算 23,800，超出预算/)).toBeNull()
    await release()
    expect(box()?.getAttribute('data-budget')).toBe('over')
    expect(within(panel).getByText('材料估算 30,000，超出预算 24,000，不能直接发送。可以：')).toBeTruthy()
  })

  it('截取后仍超出（项目意图、任务和统计本身超限）：只能缩小范围', async () => {
    const bridge = coachBridge({ preview: () => preview({ overBudget: true, budget: { limit: 24000, estimated: 26000 } }) })
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '截取' }))
    await settle()
    expect(within(panel).getByText('项目意图、任务列表和统计本身就超出预算，请缩小范围')).toBeTruthy()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
  })

  it('从项目开的对话超出预算时，可以缩小为项目里的一个任务', async () => {
    const other = fid('tsk', 2)
    const detail: ProjectDetail = {
      project: project({ id: PROJECT_ID, name: '方案验证' }),
      tasks: [taskItem(TASK)],
      timeline: [],
      duplicateName: false, planned: { count: 0, durationMs: 0 },
    }
    const projectPreview = preview({
      scopeKey: `project:${PROJECT_ID}`,
      scopeLabel: '项目「方案验证」',
      overBudget: true,
      budget: { limit: 24000, estimated: 30000 },
      groups: [
        { type: 'project', items: [item('project', PROJECT_ID, '方案验证')] },
        { type: 'task', items: [item('task', TASK_ID, '实现最小对照'), item('task', other, '整理结果')] },
      ],
    })
    const bridge = mainBridge()
      .handle('app.status', () => ok(onlineStatus()))
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('projects.get', () => ok(detail))
      .handle('materials.preview', params => ok(params.scope.kind === 'project' ? projectPreview : preview()))
    const { controller } = await mountMain(bridge, { name: 'project', id: PROJECT_ID })
    await askCoach(controller, { scope: { kind: 'project', projectId: PROJECT_ID }, label: '方案验证' })
    const panel = screen.getByRole('dialog', { name: '和教练聊 · 范围：项目「方案验证」' })
    // 菜单里选中就生效（不再有「改为这个任务」那一步）：范围换成这个任务，焦点回问题框，气泡说明
    fireEvent.click(within(panel).getByRole('combobox', { name: '只看其中一个任务' }))
    fireEvent.click(screen.getByRole('option', { name: '整理结果' }))
    await settle()
    expect(lastPreview(bridge)?.scope).toEqual({ kind: 'task', taskId: other })
    expect(screen.getByText('范围改为任务「整理结果」')).toBeTruthy()
    expect(document.activeElement).toBe(within(panel).getByRole('textbox', { name: '开场问题（可选）' }))
    expect(within(panel).getByText('任务', { selector: '.db-coach-scope-kind' })).toBeTruthy()
  })
})

describe('发送目标与可用性（design-spec 6、10.11、4.8）', () => {
  it('就绪时写明将发送到哪个 profile 的哪个模型；开场问题提示 /技能 会触发技能', async () => {
    const panel = await openPanel(coachBridge())
    expect(within(panel).getByText('将发送到：web · deepseek-v4')).toBeTruthy()
    expect(within(panel).getByText(/写了 \/技能名 会触发 dsh 里的那个技能/)).toBeTruthy()
  })

  it('面板开着时选定的 profile 掉线：顶上说明和底栏各写一处，提供切换，不自动换用，发送按钮不可用', async () => {
    const work = host({ id: 'host-work', profile: 'work' })
    const bridge = coachBridge().handle('app.selectHost', () => ok({}))
    const { panel, refresh } = await openPanelWith(bridge)
    await changeStatus(bridge, onlineStatus({ hosts: [work], activeHostId: null, preferredProfile: 'web' }), refresh)
    const callout = panel.querySelector('[data-notice="target-offline"]')
    expect(callout?.textContent).toContain('将发送到：web（不在线）')
    expect(within(panel).getAllByText('将发送到：web（不在线）')).toHaveLength(2)
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
    expect(bridge.callsTo('app.selectHost')).toEqual([])
    fireEvent.click(within(panel).getByRole('button', { name: '切换到 work（deepseek-v4）' }))
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'host-work' }])
  })

  /** 复盘列表页的「新建复盘」：AI 入口按钮（AiEntryButton）。 */
  async function mountEntry(bridge: FakeBridge): Promise<{ entry: HTMLElement; controller: MainController }> {
    const { controller } = await mountMain(bridge.handle('reviews.list', () => ok([])), { name: 'reviews' })
    // 页头和空状态各有一个，用页头那个
    return { entry: screen.getAllByRole('button', { name: '新建复盘' })[0] ?? document.body, controller }
  }

  it('从入口进不来「选定的 profile 不在线」：入口先弹说明浮层，浮层里可以改用在线的那个', async () => {
    const work = host({ id: 'host-work', profile: 'work' })
    const bridge = coachBridge({ status: onlineStatus({ hosts: [work], activeHostId: null, preferredProfile: 'web' }) })
      .handle('app.selectHost', () => ok({}))
    const { entry } = await mountEntry(bridge)
    expect(entry.getAttribute('aria-disabled')).toBe('true')
    expect(document.getElementById(entry.getAttribute('aria-describedby') ?? '')?.textContent).toBe('web 不在线')
    fireEvent.click(entry)
    await settle()
    const why = screen.getByRole('dialog', { name: '选定的 profile 不在线' })
    fireEvent.click(within(why).getByRole('button', { name: '改用 work' }))
    await settle()
    expect(bridge.callsTo('app.selectHost')).toEqual([{ hostId: 'host-work' }])
    expect(bridge.callsTo('materials.preview')).toEqual([])
  })

  it('选定的 Host 没有模型：入口先弹说明浮层；面板开着时变成没有模型，顶上写说明、发送按钮不可用', async () => {
    const noModel = onlineStatus({ hosts: [host({ modelAvailable: false, modelName: null })] })
    const { entry } = await mountEntry(coachBridge({ status: noModel }))
    fireEvent.click(entry)
    await settle()
    expect(within(screen.getByRole('dialog', { name: '没有可用的模型' })).getByText(/当前 profile 里没有能用的模型/)).toBeTruthy()
    cleanup()
    disposeControllers()
    const bridge = coachBridge()
    const { panel, refresh } = await openPanelWith(bridge)
    await changeStatus(bridge, noModel, refresh)
    expect(within(panel).getAllByText('将发送到：web（没有可用的模型）')).toHaveLength(2)
    expect(within(panel).getByText('dsh 里还没有可用的模型，请先在 dsh 的设置里配置模型。')).toBeTruthy()
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
  })

  it('dsh 没有运行：入口可见但标为不可用；点它弹说明浮层（怎样启动、打开 dsh）', async () => {
    const bridge = coachBridge({ status: status() }).handle('app.openDsh', () => ok({ opened: false, navigated: false }))
    const { entry, controller } = await mountEntry(bridge)
    expect(entry.getAttribute('aria-disabled')).toBe('true')
    expect(document.getElementById(entry.getAttribute('aria-describedby') ?? '')?.textContent).toBe('dsh 没有运行')
    fireEvent.click(entry)
    await settle()
    const dialog = screen.getByRole('dialog', { name: 'dsh 未运行' })
    expect(within(dialog).getByText(/打开 dsh 桌面版，或在终端运行 dsh web/)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '稍后再说' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '打开 dsh' }))
    await settle()
    expect(bridge.callsTo('app.openDsh')).toEqual([{ target: 'app' }])
    expect(screen.getByText('dsh 没有运行。请打开 dsh 桌面版，或在终端运行 dsh web。')).toBeTruthy()
    // 重试打开面板这条路也一样：没有 Host 时只说明，不开面板
    await askCoach(controller)
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
    expect(bridge.callsTo('materials.preview')).toEqual([])
  })

  it('dsh 没有运行时点开说明浮层，之后 dsh 连上、再退出：浮层不会自己弹出来抢焦点', async () => {
    const bridge = coachBridge({ status: status({ connection: 'connecting' }) })
    const { entry, controller } = await mountEntry(bridge)
    fireEvent.click(entry)
    await settle()
    expect(screen.getByRole('dialog', { name: '正在连接 dsh' })).toBeTruthy()
    // 连上：浮层随之消失
    bridge.handle('app.status', () => ok(onlineStatus()))
    await act(controller.refreshStatus.bind(controller))
    await settle()
    expect(screen.queryByRole('dialog', { name: '正在连接 dsh' })).toBeNull()
    // 焦点在别处的控件上
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    // dsh 退出
    bridge.handle('app.status', () => ok(status()))
    await act(controller.refreshStatus.bind(controller))
    await settle()
    expect(screen.queryByRole('dialog', { name: 'dsh 未运行' })).toBeNull()
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('面板开着时 dsh 退出了：顶上写「dsh 没有运行」和「打开 dsh」，问题保留，发送按钮不可用', async () => {
    const bridge = coachBridge()
    const { panel, refresh } = await openPanelWith(bridge)
    fireEvent.change(within(panel).getByRole('textbox', { name: '开场问题（可选）' }), { target: { value: '别丢了' } })
    await changeStatus(bridge, status(), refresh)
    expect(panel.querySelector('[data-notice="no-host"]')?.textContent).toContain('dsh 没有运行')
    expect(within(panel).getByRole('button', { name: '打开 dsh' })).toBeTruthy()
    const question = within(panel).getByRole('textbox', { name: '开场问题（可选）' })
    expect(question instanceof HTMLTextAreaElement ? question.value : null).toBe('别丢了')
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(true)
  })
})

describe('抽屉的结构（V0.1.2 spec 5.13）', () => {
  it('顺序是范围、问题、将发送的材料；看得见的标题只写「和教练聊」，读屏名带范围；范围一行写名字和类型', async () => {
    const panel = await openPanel(coachBridge())
    expect(within(panel).getByRole('heading', { name: '和教练聊' })).toBeTruthy()
    expect(within(panel).getByText('实现最小对照', { selector: '.db-coach-scope-val .db-truncate' })).toBeTruthy()
    expect(within(panel).getByText('任务', { selector: '.db-coach-scope-kind' })).toBeTruthy()
    const text = panel.querySelector('.db-panel-body')?.textContent ?? ''
    expect(text.indexOf('范围')).toBeLessThan(text.indexOf('问题'))
    expect(text.indexOf('问题')).toBeLessThan(text.indexOf('将发送的材料'))
    expect(within(panel).getByText(/「只附加范围」不在第一条消息里发送材料/)).toBeTruthy()
  })

  it('点遮罩不关；⌘↩ 在抽屉里任何地方都等于「开始对话」', async () => {
    const bridge = coachBridge().handle('conversations.start', () => ok({ conversationId: CONVERSATION_ID, sessionId: 'session-42' }))
    const panel = await openPanel(bridge)
    const backdrop = panel.parentElement
    if (backdrop === null) throw new Error('missing backdrop')
    fireEvent.click(backdrop)
    expect(screen.getByRole('dialog', { name: TITLE })).toBeTruthy()
    fireEvent.keyDown(within(panel).getByRole('button', { name: '取消' }), { key: 'Enter', metaKey: true })
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.mode)).toEqual(['materials'])
  })

  it('选了截取后：组头写「截取 N」，被截掉的条目写「不发送（截取）」', async () => {
    const dropped = [ref('entry', ENTRY_1, { time: '2026-11-11 10:42' })]
    const panel = await openPanel(coachBridge({
      preview: params => (params.truncate
        ? preview({ overBudget: true, budget: { limit: 24000, estimated: 23800 }, truncated: dropped })
        : preview({ overBudget: true, budget: { limit: 24000, estimated: 30000 } })),
    }))
    fireEvent.click(within(panel).getByRole('button', { name: '截取' }))
    await settle()
    expect(within(panel).getByText('截取 1')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '展开想法' }))
    const cut = panel.querySelector('li[data-cut]')
    expect(cut?.textContent).toContain('不发送（截取）')
    expect(within(cut as HTMLElement).getByRole('checkbox').getAttribute('aria-checked')).toBe('true')
  })
})

describe('只用键盘操作面板（N-08、testing-plan 7.6）', () => {
  it('「全部恢复」后那一行消失：焦点留在面板里，Esc 仍能关闭面板', async () => {
    let remembered = 2
    const bridge = coachBridge({ preview: () => preview({ rememberedExclusions: remembered }) })
      .handle('materials.restoreExclusions', () => {
        remembered = 0
        return ok({})
      })
    const panel = await openPanel(bridge)
    const restore = within(panel).getByRole('button', { name: '全部恢复' })
    restore.focus()
    fireEvent.click(restore)
    await settle()
    expect(within(panel).queryByRole('button', { name: '全部恢复' })).toBeNull()
    expect(document.activeElement).toBe(panel)
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
  })

  it('切换发送目标后那一行换成「将发送到」：焦点留在面板里，Tab 回到面板里的第一个控件', async () => {
    const work = host({ id: 'host-work', profile: 'work' })
    let current = onlineStatus()
    const bridge = coachBridge()
      .handle('app.status', () => ok(current))
      .handle('app.selectHost', () => {
        current = onlineStatus({ hosts: [work], activeHostId: 'host-work', preferredProfile: 'work' })
        return ok({})
      })
    const { panel, refresh } = await openPanelWith(bridge)
    current = onlineStatus({ hosts: [work], activeHostId: null, preferredProfile: 'web' })
    await act(refresh)
    await settle()
    const switchButton = within(panel).getByRole('button', { name: '切换到 work（deepseek-v4）' })
    switchButton.focus()
    fireEvent.click(switchButton)
    await settle()
    expect(within(panel).getByText('将发送到：work · deepseek-v4')).toBeTruthy()
    expect(document.activeElement).toBe(panel)
    fireEvent.keyDown(panel, { key: 'Tab' })
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(panel)
  })

  it('焦点万一落到了面板外（body）：Esc 照样关闭最上面的面板，Tab 回到面板里', async () => {
    const panel = await openPanel(coachBridge())
    const active = document.activeElement
    if (active instanceof HTMLElement) active.blur()
    expect(document.activeElement).toBe(document.body)
    fireEvent.keyDown(document.body, { key: 'Tab' })
    expect(panel.contains(document.activeElement)).toBe(true)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
  })
})

describe('开对话与第一次使用说明（X-03、AT-41、design-spec 10.3、10.11）', () => {
  function startBridge(acknowledged: boolean): FakeBridge {
    let current = prefs({ aiNoticeAcknowledged: acknowledged })
    return coachBridge()
      .handle('prefs.get', () => ok(current))
      .handle('prefs.update', ({ patch }) => {
        current = { ...current, ...patch }
        return ok({ prefs: current, shortcuts: [], saved: true })
      })
      .handle('conversations.start', () => ok({ conversationId: CONVERSATION_ID, sessionId: 'session-42' }))
      .handle('conversations.openInDsh', () => ok({ opened: true, navigated: true }))
  }

  it('第一次使用 AI 功能先说明会发送到哪个模型，确认后记进偏好；之后不再出现', async () => {
    const bridge = startBridge(false)
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
    await askCoach(controller)
    const panel = screen.getByRole('dialog', { name: TITLE })
    fireEvent.change(within(panel).getByRole('textbox', { name: '开场问题（可选）' }), { target: { value: '  我总觉得推进不顺。 ' } })
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    // 说明是抽屉里的一屏（region），不是叠在上面的对话框
    const notice = within(panel).getByRole('region', { name: '第一次使用 AI 功能' })
    expect(within(notice).getByText('所选材料会发送到 dsh 配置的模型服务（web · deepseek-v4）。数据存在本机，不等于使用远程模型时数据不离开本机。')).toBeTruthy()
    // 「这一次会发送」清单写明范围、材料、问题、估算、发送到
    expect(notice.textContent).toContain('我总觉得推进不顺。')
    expect(notice.textContent).toContain('web · deepseek-v4')
    expect(bridge.callsTo('conversations.start')).toEqual([])
    fireEvent.click(within(panel).getByRole('button', { name: '知道了，继续' }))
    await settle()
    expect(bridge.callsTo('prefs.update')).toEqual([{ patch: { aiNoticeAcknowledged: true } }])
    expect(bridge.callsTo('conversations.start')).toEqual([{
      scope: { kind: 'task', taskId: TASK_ID },
      exclusions: [],
      excludeTypes: [],
      truncate: false,
      mode: 'materials',
      question: '我总觉得推进不顺。',
      hostId: 'host-web',
    }])
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
    expect(screen.getByText('已在 dsh 里打开对话')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '切到 dsh' }))
    await settle()
    expect(bridge.callsTo('conversations.openInDsh')).toEqual([{ id: CONVERSATION_ID }])

    // 第二次：直接发送，不再说明。
    await askCoach(controller)
    fireEvent.click(within(screen.getByRole('dialog', { name: TITLE })).getByRole('button', { name: '只附加范围' }))
    await settle()
    expect(screen.queryByRole('dialog', { name: '第一次使用 AI 功能' })).toBeNull()
    expect(bridge.callsTo('conversations.start').map(params => params.mode)).toEqual(['materials', 'scope-only'])
    expect(bridge.callsTo('prefs.update')).toHaveLength(1)
  })

  it('在说明里取消：不发送，不记进偏好，面板还在', async () => {
    const bridge = startBridge(false)
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByRole('region', { name: '第一次使用 AI 功能' })).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '取消' }))
    await settle()
    expect(bridge.callsTo('conversations.start')).toEqual([])
    expect(bridge.callsTo('prefs.update')).toEqual([])
    expect(screen.getByRole('dialog', { name: TITLE })).toBeTruthy()
    expect(within(panel).queryByRole('region', { name: '第一次使用 AI 功能' })).toBeNull()
    // 取消后回到材料一屏，焦点回到点过的那个发送按钮
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: '开始对话' }))
  })

  it('说明那一屏按 Esc 先回到材料，再按一次才关抽屉', async () => {
    const bridge = startBridge(false)
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '只附加范围' }))
    await settle()
    expect(within(panel).getByRole('region', { name: '第一次使用 AI 功能' })).toBeTruthy()
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(within(panel).queryByRole('region', { name: '第一次使用 AI 功能' })).toBeNull()
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: '只附加范围' }))
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
  })

  it('说明那一屏按 ⌘↩ 不改变用户选的方式：选了只附加范围，继续后发出的仍是 scope-only', async () => {
    const bridge = startBridge(false)
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '只附加范围' }))
    await settle()
    const notice = within(panel).getByRole('region', { name: '第一次使用 AI 功能' })
    const before = notice.textContent
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter', metaKey: true })
    await settle()
    expect(within(panel).getByRole('region', { name: '第一次使用 AI 功能' }).textContent).toBe(before)
    expect(bridge.callsTo('conversations.start')).toEqual([])
    fireEvent.click(within(panel).getByRole('button', { name: '知道了，继续' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.mode)).toEqual(['scope-only'])
  })

  /**
   * 开对话失败的假主进程：第 n 次请求按 outcomes[n] 处理，status 不为空时先留下这次的记录（默认已绑定会话，unbound 时没有；
   * 开始时间是 NOW，和总控记下的请求发出时刻相同），再给出错误；没有 outcome 的请求开成。任务的对话列表里列出留下的记录。
   */
  function failingBridge(outcomes: Array<{ code: string; status: ConversationSummary['status'] | null; unbound?: boolean }>): {
    bridge: FakeBridge
    kept: ConversationSummary[]
  } {
    const kept: ConversationSummary[] = []
    let attempt = 0
    const bridge = startBridge(true)
      .handle('tasks.detail', () => ok(taskDetail(TASK, { item: taskItem(TASK, { projectName: '方案验证' }), conversations: [...kept] })))
      .handle('conversations.start', (params) => {
        const outcome = outcomes[attempt]
        attempt += 1
        // 按原记录重试（retryOf）时主进程接着用那一条，返回的就是它
        if (outcome === undefined) return ok({ conversationId: params.retryOf ?? fid('cnv', 90), sessionId: 'session-90' })
        if (outcome.status !== null) {
          kept.push(conversationSummary({
            id: fid('cnv', 80 + attempt), status: outcome.status, startedAt: NOW, ...(outcome.unbound === true ? { dshSessionId: null } : {}),
          }))
        }
        return fail(outcome.code)
      })
      .handle('conversations.remove', () => ok({}))
    return { bridge, kept }
  }

  it('开对话失败、第一条消息没发出去：面板保留并写明原因和记录在哪；在面板里再试按那条记录重试（retryOf），不并排留下两条', async () => {
    const { bridge, kept } = failingBridge([{ code: 'daybook/coach/prompt-failed', status: 'starting' }])
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(screen.getByRole('dialog', { name: TITLE })).toBeTruthy()
    expect(within(panel).getByRole('alert').textContent).toContain('向 dsh 会话发送第一条消息失败')
    expect(within(panel).getByText(/这次没开成，对话记录保留在任务或项目页的相关对话里/)).toBeTruthy()
    // 任务页的相关对话里有这条「没开成」的记录（请求已经返回，不再是「正在开」）。
    expect(screen.getAllByText('没开成')).toHaveLength(1)
    expect(disabled(within(panel).getByRole('button', { name: '开始对话' }))).toBe(false)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
    expect(bridge.callsTo('conversations.start').map(params => params.retryOf)).toEqual([undefined, kept[0]?.id])
    expect(bridge.callsTo('conversations.remove')).toEqual([])
  })

  it('留下的记录还没绑定 dsh 会话：在面板里再试新开一段，开成后删掉那条', async () => {
    // 主进程留下的那条还没绑定会话：没法按它重试
    const { bridge, kept } = failingBridge([{ code: 'daybook/coach/prompt-failed', status: 'starting', unbound: true }])
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.start').map(params => params.retryOf)).toEqual([undefined, undefined])
    expect(bridge.callsTo('conversations.remove')).toEqual([{ id: kept[0]?.id, rejectPending: false }])
  })

  it('开对话失败、没有留下记录（还没绑定会话）：只写原因，不说记录已保留', async () => {
    const { bridge } = failingBridge([{ code: 'daybook/coach/create-failed', status: null }])
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByRole('alert')).toBeTruthy()
    expect(within(panel).queryByText(/对话记录/)).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.remove')).toEqual([])
  })

  it('结果不明：说明材料可能已经发出并提供在 dsh 中查看；之后开成也不删那条（它可能已经在 dsh 里开着）', async () => {
    const { bridge, kept } = failingBridge([{ code: 'daybook/channel/timeout', status: 'unknown' }])
    bridge.handle('conversations.openInDsh', () => ok({ opened: true, navigated: true }))
    const panel = await openPanel(bridge)
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByText(/结果不明，对话记录已保留：材料可能已经发出/)).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: '在 dsh 里查看' }))
    await settle()
    expect(bridge.callsTo('conversations.openInDsh')).toEqual([{ id: kept[0]?.id }])
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(bridge.callsTo('conversations.remove')).toEqual([])
  })

  it('查不到有没有留下记录（读任务失败）：超时这类错误按「如果建好了会话就会保留」说明', async () => {
    let detailFails = false
    const { bridge } = failingBridge([{ code: 'daybook/channel/closed', status: null }])
    bridge.handle('tasks.detail', () => (detailFails ? fail('daybook/db/unavailable') : ok(taskDetail(TASK, { item: taskItem(TASK) }))))
    const panel = await openPanel(bridge)
    detailFails = true
    fireEvent.click(within(panel).getByRole('button', { name: '开始对话' }))
    await settle()
    expect(within(panel).getByText(/如果 dsh 已经为这次对话建好了会话/)).toBeTruthy()
  })
})

describe('任务和项目头上的「商量一下」（V0.1.9）', () => {
  it('到「今天」开一段并指着这件事；dsh 没开也能点', async () => {
    const bridge = coachBridge({ status: status() })
    const { controller } = await mountMain(bridge, { name: 'task', id: TASK_ID })
    const button = screen.getByRole('button', { name: '商量一下' })
    expect(button.getAttribute('aria-disabled')).toBeNull()
    expect(screen.queryByRole('button', { name: '和教练聊' })).toBeNull()
    fireEvent.click(button)
    await settle(60)
    expect(controller.state.page.name).toBe('home')
    expect(controller.state.taskDialog).toBeNull()
    expect(document.querySelector('.db-ag-point')?.textContent).toBe('实现最小对照')
    expect(screen.queryByRole('dialog', { name: TITLE })).toBeNull()
  })
})
