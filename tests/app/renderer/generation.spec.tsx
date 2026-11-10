// @vitest-environment jsdom
// 生成任务的进度与完成提示（design-spec 10.7「完成时用户不在复盘页，就给一条非打断提示」、A-03、需求覆盖审查 11）：
// 页面重新打开时据 gen.jobs 恢复显示；取消后不保存、不能原样重试的写明原因；用户在别处时完成、失败给一条几秒后消失的提示，
// 点开到对应的页面；主窗口隐藏时结束的等再显示时补上；用户就在对应页面上、或自己取消的不另弹提示。

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { disposeControllers, installDomStubs, mainBridge, mountMain, ok, settle, trapUnhandled, type FakeBridge } from './helpers.tsx'
import { onlineStatus } from './ai-fixtures.ts'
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

function toast(text: string): HTMLElement {
  const element = screen.getByText(text).closest<HTMLElement>('.db-toast')
  if (element === null) throw new Error(`no toast ${text}`)
  return element
}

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

  it('解析失败的原文从 gen.jobs 恢复，保留到用户看过为止', async () => {
    await mountMain(jobBridge([jobView({ jobId: 'job-1', state: 'parse-failed', chars: 6, raw: 'broken' })]), { name: 'reviews' })
    const card = screen.getByRole('region', { name: '未能解析为结构化复盘' })
    expect(within(card).getByLabelText('模型的原始输出').textContent).toBe('broken')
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

  it('用户就在那份复盘上（重新生成）：直接显示新版本，记为看过，不另弹提示', async () => {
    const bridge = jobBridge()
    const { controller } = await mountMain(bridge, { name: 'review', id: REVIEW_ID })
    act(() => {
      bridge.emit('gen.progress', { jobId: 'job-6', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: REVIEW_VERSION_1 })
    })
    await settle()
    expect(document.querySelector('.db-toast')).toBeNull()
    expect(bridge.callsTo('gen.markSeen')).toEqual([{ jobId: 'job-6' }])
    expect(controller.state.page).toEqual({ name: 'review', id: REVIEW_ID })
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
