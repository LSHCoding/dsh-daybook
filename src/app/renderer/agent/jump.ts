// 点一件事跳到它：块和专注在日历上滚到、闪一下；任务开详情；想法到它所在的列表里高亮。
// 在「今天」页点一件别的日子的事，翻到那天的页，不离开首页；窄窗口里先把日程打开。

import { tTalk } from '../../../shared/i18n/talk.ts'
import { addDays, localDateOf } from '../../../shared/time.ts'
import { errorInfoOf } from '../api.ts'
import type { MainController } from '../main/controller.ts'
import { landOn } from '../main/search-model.ts'
import { homeOf, showGrid } from '../main/home-state.ts'
import { call, flash, spanOf } from './client.ts'
import type { ObjectKind } from './types.ts'

export interface Target { kind: ObjectKind; id: string; label?: string; startAt?: number | undefined }

/** 等元素出现（换周之后块要重新读），等不到返回 null。 */
async function appear(selector: string, ms = 1500): Promise<HTMLElement | null> {
  for (let waited = 0; waited <= ms; waited += 50) {
    const element = document.querySelector<HTMLElement>(selector)
    if (element !== null) return element
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return null
}

function reveal(element: HTMLElement, id: string): void {
  element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  flash(id)
}

/** 日历上已经看得到就滚过去，看不到就翻到那一天。 */
async function onCalendar(controller: MainController, selector: string, id: string, at: number): Promise<boolean> {
  if (controller.state.page.name === 'home') showGrid(true)
  const here = document.querySelector<HTMLElement>(selector)
  if (here !== null) { reveal(here, id); return true }
  const { page, tz } = controller.state
  const date = localDateOf(at, tz)
  if (page.name === 'home') {
    // 右边画着这天和后一天，都看不到才翻
    const shown = page.date ?? controller.state.today
    if (date !== shown && date !== addDays(shown, 1)) controller.navigate(homeOf(date, controller.state.today), { keepBack: true })
  } else if (page.name === 'week' || page.name === 'month') controller.navigate({ ...page, date }, { keepBack: true })
  else controller.jump({ name: 'week', date }, tTalk(controller.state.locale, 'talk.backLabel'))
  const element = await appear(selector)
  if (element === null) return false
  // 日历打开时自己会滚一次，等它滚完
  await new Promise(resolve => setTimeout(resolve, 80))
  reveal(element, id)
  return true
}

/** 专注在日历上按区间画，区间号要查出来。 */
async function intervalOf(sessionId: string, date: string): Promise<{ intervalId: number; startAt: number } | null> {
  const list = await call('sessions.range', spanOf(date, date))
  return list.find(item => item.sessionId === sessionId) ?? null
}

export async function openTarget(controller: MainController, { kind, id, label = '', startAt }: Target): Promise<void> {
  const back = tTalk(controller.state.locale, 'talk.backLabel')
  try {
    if (kind === 'task') { controller.openTaskDetails(id, label); return }
    if (kind === 'block') {
      const at = startAt ?? (await call('blocks.get', { id })).block.block.startAt
      if (!await onCalendar(controller, `[data-block="${id}"]`, id, at)) controller.openBlockDetail(id)
      return
    }
    if (kind === 'session') {
      const at = startAt ?? (await call('sessions.detail', { id })).session.startedAt
      const interval = await intervalOf(id, localDateOf(at, controller.state.tz))
      if (interval === null || !await onCalendar(controller, `[data-focus="${interval.intervalId}"]`, id, at)) controller.openSessionRecord(id, label)
      return
    }
    const { entry } = await call('entries.get', { id })
    if (entry.taskId !== null) landOn(controller, { name: 'task', id: entry.taskId }, id, null)
    else if (entry.projectId !== null) landOn(controller, { name: 'project', id: entry.projectId }, id, back)
    else landOn(controller, { name: 'inbox' }, id, back)
  } catch (error: unknown) {
    controller.toast(tTalk(controller.state.locale, errorInfoOf(error).code === 'daybook/not-found' ? 'talk.gone' : 'talk.notOpened'))
  }
}
