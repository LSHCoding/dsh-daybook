// @vitest-environment jsdom
// 生成任务的进度与完成提示（design-spec 10.7「完成时用户不在复盘页，就给一条非打断提示」、A-03、需求覆盖审查 11）：
// 页面重新打开时据 gen.jobs 恢复显示；取消后不保存、不能原样重试的写明原因；用户在别处时完成、失败给一条几秒后消失的提示，
// 点开到对应的页面；主窗口隐藏时结束的等再显示时补上；用户就在对应页面上、或自己取消的不另弹提示。
// 卡片的状态区是一直挂着的实时区域（读屏读得到结果，字数不在里面）；在眼前完成、卡片随即不显示的只给读屏一句。
// 看过的任务从表里去掉（小程序常驻，表不能随每次生成一直变长），之后的 gen.jobs、晚到的重复事件都不把它放回来。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { GenerationProgress } from '../../../src/shared/app-api.ts'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, prefs, settle, trapUnhandled, type FakeBridge } from './helpers.tsx'
import { onlineStatus, preview } from './ai-fixtures.ts'
import { jobView, PLAN_ID, planDetail, PLAN_VERSION_1, REVIEW_ID, REVIEW_VERSION_1, reviewDetail } from './review-fixtures.ts'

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

function jobBridge(jobs = [] as ReturnType<typeof jobView>[]): FakeBridge {
  return mainBridge()
    .handle('app.status', () => ok(onlineStatus()))
    .handle('gen.jobs', () => ok(jobs))
    .handle('gen.markSeen', () => ok({}))
    .handle('reviews.list', () => ok([]))
    .handle('reviews.get', () => ok(reviewDetail()))
    .handle('reviews.cancel', () => ok({}))
    .handle('plans.get', () => ok(planDetail()))
}

/** 能在复盘页上发起重新生成的假桥（看过使用说明、有预览）。 */
function regenerateBridge(): FakeBridge {
  return jobBridge()
    .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
    .handle('materials.preview', () => ok(preview()))
    .handle('reviews.generate', () => ok({ jobId: 'job-6' }))
}

/** 在复盘页上从面板发起重新生成，再关掉面板（任务的来历是这份复盘，卡片显示在复盘页上）。 */
async function regenerateFromReviewPage(): Promise<void> {
  fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
  await settle()
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '生成复盘' }))
  await settle()
  fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' }).at(-1) as HTMLElement)
  await settle()
}

function toast(text: string): HTMLElement {
  const element = screen.getByText(text).closest<HTMLElement>('.db-toast')
  if (element === null) throw new Error(`no toast ${text}`)
  return element
}

describe('复盘页上重新生成中（spec 5.6）', () => {
  it('元信息行换成进度行（字数、停止），正文换成骨架；失败后换回正文和失败的卡片', async () => {
    const bridge = regenerateBridge()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    await regenerateFromReviewPage()
    const row = screen.getByRole('region', { name: '正在生成复盘…' })
    expect(within(row).getByText('AI 正在生成')).toBeTruthy()
    expect(within(row).getByRole('button', { name: '停止' })).toBeTruthy()
    expect(document.querySelector('[data-key]')).toBeNull()
    expect(document.querySelectorAll('.db-review-skel').length).toBeGreaterThan(0)
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
    expect(screen.getByRole('region', { name: '复盘没有生成' })).toBeTruthy()
    expect(document.querySelector('[data-key]')).not.toBeNull()
  })
})

describe('侧栏「复盘」旁的点', () => {
  const dot = (): HTMLElement | null => within(screen.getByRole('navigation', { name: '导航' })).queryByRole('img', { name: /复盘生成结果还没看/ })

  it('有没看过的结果时画点，读屏名写几个、几个没生成；看过后消失', async () => {
    const bridge = jobBridge([
      jobView({ jobId: 'job-1', state: 'error', error: { code: 'daybook/llm/timeout' } }),
      jobView({ jobId: 'job-2', state: 'cancelled' }),
    ])
    const { controller } = await mountMain(bridge, { name: 'week' })
    expect(dot()?.getAttribute('aria-label')).toBe('有 1 个复盘生成结果还没看，其中 1 个没有生成')
    act(() => {
      controller.markJobSeen('job-1')
    })
    await settle()
    expect(dot()).toBeNull()
  })

  it('只有生成好的结果时读屏名不写没生成', async () => {
    await mountMain(jobBridge([jobView({ jobId: 'job-1', state: 'done', target: { id: REVIEW_ID, versionId: REVIEW_VERSION_1 } })]), { name: 'week' })
    expect(dot()?.getAttribute('aria-label')).toBe('有 1 个复盘生成结果还没看')
  })
})

describe('页面重新打开时恢复进度（gen.jobs）', () => {
  it('进行中的任务在复盘列表上显示字数，可以取消；前面没收到的正文写明没有显示', async () => {
    const bridge = jobBridge([jobView({ jobId: 'job-1', chars: 120 })])
    await mountMain(bridge, { name: 'reviews' })
    const card = screen.getByRole('region', { name: '正在生成复盘…' })
    expect(within(card).getByText('已收到 120 字')).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: '查看原始输出' }))
    expect(within(card).getByText('前面的 120 字在打开这一页之前收到，这里没有显示。')).toBeTruthy()
    fireEvent.click(within(card).getByRole('button', { name: '取消生成' }))
    await settle()
    expect(bridge.callsTo('reviews.cancel')).toEqual([{ jobId: 'job-1' }])
  })

  it('取消后写明没有保存；窗口重新载入前发起的不能原样重试；关掉这条记为看过', async () => {
    const bridge = jobBridge([jobView({ jobId: 'job-1', chars: 120 })])
    const { controller } = await mountMain(bridge, { name: 'reviews' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'cancelled' })
    })
    await settle()
    const card = screen.getByRole('region', { name: '已取消复盘生成' })
    expect(within(card).getByText('取消后没有保存任何结果。')).toBeTruthy()
    expect(within(card).getByText('这次生成是窗口重新载入之前发起的，这里没有它原来的请求，不能原样重试，请重新发起。')).toBeTruthy()
    expect(within(card).queryByRole('button', { name: '重新生成' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: '关闭这条' }))
    await settle()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-1' }])
    expect(controller.state.jobs).toEqual([])
    expect(screen.queryByRole('region', { name: '已取消复盘生成' })).toBeNull()
  })

  it('卡片的状态区一直是同一个实时区域：失败时写着标题和原因；不断变化的字数不在实时区域里', async () => {
    const bridge = jobBridge([jobView({ jobId: 'job-1', chars: 120 })])
    await mountMain(bridge, { name: 'reviews' })
    const card = screen.getByRole('region', { name: '正在生成复盘…' })
    const state = within(card).getByRole('status')
    expect(state.textContent).toBe('正在生成复盘…')
    expect(within(card).getByText('已收到 120 字').closest('[role="status"], [aria-live]')).toBeNull()
    expect(card.getAttribute('aria-busy')).toBeNull()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'streaming', chars: 130, text: 'x' })
    })
    await settle()
    expect(state.textContent).toBe('正在生成复盘…')
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
    expect(screen.getByRole('region', { name: '复盘没有生成' })).toBe(card)
    expect(within(card).getByRole('status')).toBe(state)
    expect(state.textContent).toBe('复盘没有生成模型响应超时')
  })

  it('解析失败的原文从 gen.jobs 恢复，保留到用户看过为止', async () => {
    await mountMain(jobBridge([jobView({ jobId: 'job-1', state: 'parse-failed', chars: 6, raw: 'broken' })]), { name: 'reviews' })
    const card = screen.getByRole('region', { name: '未能解析为结构化复盘' })
    expect(within(card).getByLabelText('模型的原始输出').textContent).toBe('broken')
  })
})

describe('恢复或清除后的生成任务（AT-30）', () => {
  it.each(['清除', '恢复'])('%s后旧卡片、模型原文和查看提示都消失，新任务仍可显示', async (operation) => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    const parseFailed = { jobId: 'old-failed', kind: 'review', state: 'parse-failed', raw: '旧的模型原文' } as const
    const streaming = { jobId: 'old-streaming', kind: 'review', state: 'streaming', chars: 4, text: '正在输出' } as const
    act(() => {
      controller.toast('另一条提示')
      bridge.emit('gen.progress', parseFailed)
      bridge.emit('gen.progress', streaming)
      bridge.emit('gen.progress', { jobId: 'old-finished', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(within(toast('复盘已生成')).getByRole('button', { name: '查看' })).toBeTruthy()
    act(() => {
      controller.navigate({ name: 'reviews' })
    })
    await settle()
    expect(screen.getByLabelText('模型的原始输出').textContent).toBe(parseFailed.raw)

    act(() => {
      // 恢复已有库时，先通知数据更新，然后旧库的进行中任务取消，重开后再次通知。
      if (operation === '恢复') bridge.emit('data.changed', { kinds: ['all'] })
      bridge.emit('gen.progress', { jobId: streaming.jobId, kind: streaming.kind, state: 'cancelled' })
      bridge.emit('data.changed', { kinds: ['all'] })
    })
    await settle()
    expect(controller.state.jobs).toEqual([])
    expect(screen.queryByLabelText('模型的原始输出')).toBeNull()
    expect(screen.queryByRole('button', { name: '查看' })).toBeNull()
    expect(toast('另一条提示')).toBeTruthy()

    act(() => {
      bridge.emit('gen.progress', parseFailed)
      bridge.emit('gen.progress', { jobId: 'new-job', kind: 'review', state: 'streaming', chars: 3, text: '新输入' })
    })
    await settle()
    expect(controller.state.jobs.map(job => job.jobId)).toEqual(['new-job'])
    expect(screen.getByRole('region', { name: '正在生成复盘…' })).toBeTruthy()
  })

  it('数据换掉前读的 gen.jobs 回得再晚，也不会把旧原文加回新任务列表', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    let reply: ((jobs: ReturnType<typeof jobView>[]) => void) | undefined
    bridge.handle('gen.jobs', () => new Promise((resolve) => {
      reply = (jobs) => {
        resolve(ok(jobs))
      }
    }))
    const reading = controller.refreshJobs()
    act(() => {
      bridge.emit('data.changed', { kinds: ['all'] })
      bridge.emit('gen.progress', { jobId: 'new-job', kind: 'review', state: 'streaming', chars: 3, text: '新输入' })
    })
    await act(async () => {
      if (reply === undefined) throw new Error('gen.jobs 尚未发出')
      reply([jobView({ jobId: 'old-failed', state: 'parse-failed', chars: 6, raw: '旧的模型原文' })])
      await reading
    })
    expect(controller.state.jobs.map(job => job.jobId)).toEqual(['new-job'])
  })
})

describe('结束事件比 generate 的回复先到（审查 #188）', () => {
  /** 面板里点「生成复盘」，Host 立刻报错、结束事件先于 reviews.generate 的回复到达。 */
  async function startWithEarlyEnd(final: GenerationProgress): Promise<{ bridge: FakeBridge; controller: Awaited<ReturnType<typeof mountMain>>['controller'] }> {
    let replyGenerate: (value: { jobId: string }) => void = () => {}
    const bridge = jobBridge()
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('materials.preview', () => ok(preview()))
      .handle('reviews.generate', () => new Promise((resolve) => {
        replyGenerate = (value) => {
          resolve(ok(value))
        }
      }))
    const mounted = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    fireEvent.click(screen.getAllByRole('button', { name: '重新生成' })[0]!)
    await settle()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '生成复盘' }))
    await settle()
    act(() => {
      bridge.emit('gen.progress', final)
    })
    await settle()
    // 回复还没到：任务没有登记来历，不能按「不在眼前」弹提示
    expect(mounted.controller.state.toasts.filter(item => item.generation === true)).toEqual([])
    replyGenerate({ jobId: 'job-early' })
    await settle()
    return { bridge, controller: mounted.controller }
  }

  it('面板发起、Host 立刻报错：只在面板里显示失败，不另弹右下角提示', async () => {
    const { controller } = await startWithEarlyEnd({ jobId: 'job-early', kind: 'review', state: 'error', error: { code: 'daybook/llm/failed' } })
    expect(controller.state.reviewComposer?.jobId).toBe('job-early')
    expect(controller.state.jobs.find(job => job.jobId === 'job-early')).toMatchObject({ state: 'error' })
    expect(controller.state.toasts.filter(item => item.generation === true)).toEqual([])
  })

  it('面板发起、很快完成：面板跳到那份复盘，不另弹「复盘已生成」', async () => {
    const { controller, bridge } = await startWithEarlyEnd({ jobId: 'job-early', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
    expect(controller.state.toasts.filter(item => item.generation === true)).toEqual([])
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-early' }])
  })

  it('有请求在途时别处发起的任务结束：等请求收尾后照常提示，不丢', async () => {
    let replyGenerate: (value: { jobId: string }) => void = () => {}
    const bridge = jobBridge()
      .handle('prefs.get', () => ok(prefs({ aiNoticeAcknowledged: true })))
      .handle('materials.preview', () => ok(preview()))
      .handle('reviews.generate', () => new Promise((resolve) => {
        replyGenerate = (value) => {
          resolve(ok(value))
        }
      }))
    const { controller } = await mountMain(bridge, { name: 'week' })
    const sent = controller.generateReview({ request: { scope: { kind: 'project', projectId: 'prj_x' }, exclusions: [], excludeTypes: [], truncate: false }, reviewId: null, label: 'x', hostId: 'host-1' })
    await settle()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-other', kind: 'review', state: 'error', error: { code: 'daybook/llm/failed' } })
    })
    await settle()
    expect(controller.state.toasts.filter(item => item.generation === true)).toEqual([])
    replyGenerate({ jobId: 'job-mine' })
    await sent
    await settle()
    expect(controller.state.toasts.filter(item => item.generation === true)).toHaveLength(1)
  })
})

describe('完成提示（A-03、V-02）', () => {
  it('用户在别处时完成：右下角提示「复盘已生成」，点开跳到这份复盘并记为看过', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-2', kind: 'review', state: 'streaming', chars: 3, text: 'abc' })
      bridge.emit('gen.progress', { jobId: 'job-2', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    fireEvent.click(within(toast('复盘已生成')).getByRole('button', { name: '查看' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-2' }])
  })

  it('规划完成同样提示，点开到那份规划', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-p', kind: 'plan', state: 'done', planId: PLAN_ID, versionId: PLAN_VERSION_1 })
    })
    await settle()
    fireEvent.click(within(toast('规划已生成')).getByRole('button', { name: '查看' }))
    expect(controller.state.page).toEqual({ name: 'plan', id: PLAN_ID })
  })

  it('失败时也提示可读的原因，点开到发起的地方', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-3', kind: 'review', state: 'error', error: { code: 'daybook/llm/auth' } })
    })
    await settle()
    const item = toast('复盘没有生成：模型服务鉴权失败，请检查 dsh 里的模型配置')
    expect(item.getAttribute('role')).toBe('alert')
    fireEvent.click(within(item).getByRole('button', { name: '查看' }))
    expect(controller.state.page).toEqual({ name: 'reviews' })
  })

  it('主窗口隐藏时结束的不当场提示（几秒后消失没人看得到），窗口再显示时补上', async () => {
    let visible = false
    const bridge = jobBridge()
    await mountMain(bridge, { name: 'week' }, { visible: () => visible })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-4', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(screen.queryByText('复盘已生成')).toBeNull()
    visible = true
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(toast('复盘已生成')).toBeTruthy()
  })

  it('用户就在复盘列表上：不另弹提示，卡片上可以打开', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'reviews' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-5', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(document.querySelector('.db-toast')).toBeNull()
    const card = screen.getByRole('region', { name: '复盘已生成' })
    fireEvent.click(within(card).getByRole('button', { name: '查看' }))
    await settle()
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-5' }])
  })

  it('用户就在那份复盘上（重新生成）：直接显示新版本，记为看过，不另弹提示，只给读屏一句', async () => {
    const bridge = regenerateBridge()
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    await regenerateFromReviewPage()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'streaming', chars: 3, text: 'abc' })
    })
    await settle()
    expect(screen.getByRole('region', { name: '正在生成复盘…' })).toBeTruthy()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(document.querySelector('.db-toast')).toBeNull()
    expect(screen.queryByRole('region', { name: '正在生成复盘…' })).toBeNull()
    expect(screen.queryByRole('region', { name: '复盘已生成' })).toBeNull()
    const quiet = document.querySelector('[data-quiet="true"]')
    expect(quiet?.textContent).toBe('复盘已生成')
    expect(quiet?.closest('[aria-live="polite"]')).not.toBeNull()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-6' }])
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
  })

  it('规划页上新建的规划完成：跳到那份规划，只给读屏一句', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'plan' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-p2', kind: 'plan', state: 'done', planId: PLAN_ID, versionId: PLAN_VERSION_1 })
    })
    await settle()
    expect(controller.state.page).toEqual({ name: 'plan', id: PLAN_ID })
    expect(document.querySelector('.db-toast')).toBeNull()
    expect(document.querySelector('[data-quiet="true"]')?.textContent).toBe('规划已生成')
  })

  it('失败、取消时卡片留在眼前（状态区读得出来），不再另加读屏的提示', async () => {
    const bridge = regenerateBridge()
    await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    await regenerateFromReviewPage()
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'streaming', chars: 1, text: 'a' })
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'error', error: { code: 'daybook/llm/auth' } })
    })
    await settle()
    expect(screen.getByRole('region', { name: '复盘没有生成' })).toBeTruthy()
    expect(document.querySelector('[data-quiet="true"]')).toBeNull()
    expect(document.querySelector('.db-toast')).toBeNull()
  })

  it('用户自己取消的不另行提示', async () => {
    const bridge = jobBridge()
    await mountMain(bridge, { name: 'week' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-7', kind: 'review', state: 'streaming', chars: 1, text: 'a' })
      bridge.emit('gen.progress', { jobId: 'job-7', kind: 'review', state: 'cancelled' })
    })
    await settle()
    expect(document.querySelector('.db-toast')).toBeNull()
  })
})

describe('看过的任务（常驻时表不能一直变长）', () => {
  it('看过就从表里去掉；主进程还没处理时再读 gen.jobs、晚到的重复事件都不把它放回来，也不再提示', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'week' })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-9', kind: 'review', state: 'streaming', chars: 5, text: 'hello' })
      bridge.emit('gen.progress', { jobId: 'job-9', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    fireEvent.click(within(toast('复盘已生成')).getByRole('button', { name: '查看' }))
    await settle()
    expect(controller.state.jobs).toEqual([])
    // 主进程的列表里它还没标看过。
    bridge.handle('gen.jobs', () => ok([jobView({ jobId: 'job-9', state: 'done', chars: 5, target: { id: REVIEW_ID, versionId: REVIEW_VERSION_1 } })]))
    await act(async () => {
      await controller.refreshJobs()
    })
    expect(controller.state.jobs).toEqual([])
    act(() => {
      controller.navigate({ name: 'week' })
      bridge.emit('gen.progress', { jobId: 'job-9', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(controller.state.jobs).toEqual([])
    expect(document.querySelector('.db-toast')).toBeNull()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-9' }])
  })

  it('主进程说已经看过、结束了的任务不放进表里；进行中的照常显示', async () => {
    const bridge = jobBridge([
      jobView({ jobId: 'old', state: 'done', seen: true, target: { id: REVIEW_ID, versionId: REVIEW_VERSION_1 } }),
      jobView({ jobId: 'live', chars: 10 }),
    ])
    const { controller } = await mountMain(bridge, { name: 'reviews' })
    expect(controller.state.jobs.map(job => job.jobId)).toEqual(['live'])
  })

  it('关掉失败的那条同样从表里去掉，之后的事件不把它放回来', async () => {
    const bridge = jobBridge([jobView({ jobId: 'job-10', state: 'error', error: { code: 'daybook/llm/timeout' } })])
    const { controller } = await mountMain(bridge, { name: 'reviews' })
    fireEvent.click(within(screen.getByRole('region', { name: '复盘没有生成' })).getByRole('button', { name: '关闭这条' }))
    await settle()
    expect(controller.state.jobs).toEqual([])
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-10', kind: 'review', state: 'error', error: { code: 'daybook/llm/timeout' } })
    })
    await settle()
    expect(controller.state.jobs).toEqual([])
    expect(screen.queryByRole('region', { name: '复盘没有生成' })).toBeNull()
  })
})
