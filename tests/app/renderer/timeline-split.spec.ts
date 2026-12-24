// 项目时间线按「现在」划分的规则（project/timeline-split.ts）。测试里的「现在」是 2026-11-11（周三）10:00。
import { describe, expect, it } from 'vitest'
import {
  recentItems, splitChanges, splitTimeline, TIMELINE_FILTERS, viewTimeline, type TimelineFilter,
} from '../../../src/app/renderer/main/project/timeline-split.ts'
import type { TimelineItem } from '../../../src/shared/types.ts'
import { at, block, entry, entryView, NOW, session, task } from './fixtures.ts'

const TODAY = '2026-11-11'

type Session = Partial<Parameters<typeof session>[0]>

const focus = (id: string, startedAt: number, overrides: Session = {}): TimelineItem =>
  ({ kind: 'session', at: startedAt, session: session({ id, startedAt, ...overrides }), taskTitle: null })
const running = (id: string, startedAt: number, overrides: Session = {}): TimelineItem =>
  focus(id, startedAt, { status: 'running', endedAt: null, reconcilePending: false, intervals: [{ startAt: startedAt, endAt: null }], ...overrides })
const plan = (taskId: string, start: number, end: number): TimelineItem =>
  ({ kind: 'task', at: start, task: task({ id: taskId, title: taskId }), block: block({ id: `blk_${taskId}_${start}`, taskId, startAt: start, endAt: end }) })
const due = (taskId: string, date: string, time: string | null = null): TimelineItem =>
  ({ kind: 'task', at: time === null ? at(date, '23:59') + 59_999 : at(date, time), task: task({ id: taskId, title: taskId, dueDate: date, dueTime: time }), block: null })
const done = (taskId: string, completedAt: number): TimelineItem =>
  ({ kind: 'task', at: completedAt, task: task({ id: taskId, title: taskId, status: 'done' }), block: null })
const routine = (title: string, start: number, end: number): TimelineItem =>
  ({ kind: 'routine', at: start, block: block({ id: `blk_${title}`, kind: 'routine', title, startAt: start, endAt: end }) })
const note = (body: string, recordedAt: number): TimelineItem =>
  ({ kind: 'entry', at: recordedAt, entry: entryView(entry({ body, recordedAt })) })

function name(item: TimelineItem): string {
  switch (item.kind) {
    case 'session': return `专注 ${item.session.id}`
    case 'task': return `${item.block !== null ? '计划' : item.task.status === 'done' ? '完成' : '截止'} ${item.task.id}`
    case 'routine': return `日常 ${item.block.title}`
    case 'entry': return `想法 ${item.entry.entry.body}`
    case 'conversation': return '对话'
    case 'review': return '复盘'
  }
}

/** 主进程按 at 倒序给。 */
function view(items: TimelineItem[], filter: TimelineFilter = 'all', now = NOW, today = TODAY) {
  const { future, current, past, count } = viewTimeline(splitTimeline([...items].sort((a, b) => b.at - a.at), now, today), filter)
  return {
    future: future.map(name),
    current: current === null ? null : name(current.item),
    until: current?.until ?? null,
    past: past.map(name),
    count,
  }
}

describe('划分：线的上方、线上、线的下方', () => {
  it('上方远的在前，下方近的在前；六类按有没有发生分开', () => {
    expect(view([
      plan('明天', at('2026-11-12', '10:00'), at('2026-11-12', '11:00')),
      routine('下午茶', at(TODAY, '15:00'), at(TODAY, '15:30')),
      done('写完了', at(TODAY, '09:30')),
      note('一条', at(TODAY, '09:00')),
      focus('早上', at(TODAY, '08:00')),
      routine('早饭', at(TODAY, '07:30'), at(TODAY, '08:00')),
    ])).toEqual({
      future: ['计划 明天', '日常 下午茶'], current: null, until: null,
      past: ['完成 写完了', '想法 一条', '专注 早上', '日常 早饭'], count: 6,
    })
  })

  it('计划块算 [开始, 结束)：开始那一刻压在线上，结束那一刻离开；任务的消失，日常的落到下方', () => {
    const items = [plan('甲', at(TODAY, '10:00'), at(TODAY, '11:00')), routine('午饭', at(TODAY, '11:00'), at(TODAY, '12:00'))]
    expect(view(items, 'all', at(TODAY, '10:00') - 1)).toMatchObject({ future: ['日常 午饭', '计划 甲'], current: null })
    expect(view(items, 'all', at(TODAY, '10:00'))).toMatchObject({ future: ['日常 午饭'], current: '计划 甲', until: at(TODAY, '11:00'), count: 2 })
    expect(view(items, 'all', at(TODAY, '11:00'))).toMatchObject({ future: [], current: '日常 午饭', until: at(TODAY, '12:00'), count: 1 })
    expect(view(items, 'all', at(TODAY, '12:00'))).toMatchObject({ future: [], current: null, past: ['日常 午饭'], count: 1 })
  })

  it('截止：有没结束的计划块就不再单列，计划块结束后换成截止；今天的时刻过了仍在上方，过了那天消失', () => {
    const items = [plan('甲', at(TODAY, '09:00'), at(TODAY, '10:30')), due('甲', TODAY, '09:30')]
    expect(view(items)).toMatchObject({ future: [], current: '计划 甲', count: 1 })
    expect(view(items, 'all', at(TODAY, '10:30'))).toMatchObject({ future: ['截止 甲'], current: null, past: [], count: 1 })
    expect(view(items, 'all', at('2026-11-12', '00:00'), '2026-11-12')).toMatchObject({ future: [], past: [], count: 0 })
  })

  it('没写时刻的截止排在那一天最上面', () => {
    expect(view([
      due('没写时刻', '2026-11-12'), due('五点', '2026-11-12', '17:00'), plan('晚上', at('2026-11-12', '20:00'), at('2026-11-12', '21:00')),
      plan('后天', at('2026-11-13', '09:00'), at('2026-11-13', '10:00')),
    ]).future).toEqual(['计划 后天', '截止 没写时刻', '计划 晚上', '截止 五点'])
  })

  it('已经发生的事不会因为系统时钟往回调过跑到线的上方', () => {
    const later = at(TODAY, '18:00')
    expect(view([done('甲', later), note('一条', later - 1), focus('乙', later - 2)])).toMatchObject({ future: [], past: ['完成 甲', '想法 一条', '专注 乙'] })
  })
})

describe('正在进行的事', () => {
  const START = at(TODAY, '09:30')

  it('正在计时的专注优先压在线上；同一个任务正在进行的计划块并进去，不再单独出现', () => {
    const items = [
      running('计时', START, { taskId: '甲' }), plan('甲', at(TODAY, '09:00'), at(TODAY, '12:00')), plan('甲', at(TODAY, '15:00'), at(TODAY, '16:00')),
      due('甲', TODAY), plan('乙', at(TODAY, '09:45'), at(TODAY, '11:00')), routine('值班', at(TODAY, '09:50'), at(TODAY, '18:00')),
    ]
    // 其余正在进行的紧挨在线的上方
    expect(view(items)).toEqual({ future: ['计划 甲', '日常 值班', '计划 乙'], current: '专注 计时', until: at(TODAY, '12:00'), past: [], count: 4 })
  })

  it('其余正在进行的在「今天截止、时刻已过」的下面，挨着线', () => {
    expect(view([
      plan('甲', at(TODAY, '09:45'), at(TODAY, '11:00')), due('乙', TODAY, '09:40'), routine('值班', at(TODAY, '09:00'), at(TODAY, '18:00')),
    ])).toMatchObject({ future: ['截止 乙', '日常 值班'], current: '计划 甲' })
  })

  it('暂停的也压在线上；任务这时没有安排就没有「计划到」', () => {
    expect(view([running('暂停', START, { taskId: '甲', status: 'paused' })])).toMatchObject({ current: '专注 暂停', until: null, past: [] })
  })

  it('待核对的按过去的专注放，任务的计划块照常压在线上', () => {
    expect(view([running('待核对', START, { taskId: '甲', reconcilePending: true }), plan('甲', at(TODAY, '09:00'), at(TODAY, '12:00'))]))
      .toMatchObject({ current: '计划 甲', past: ['专注 待核对'], count: 2 })
  })

  it('没有计时时任务的计划块先于日常块', () => {
    expect(view([routine('值班', at(TODAY, '09:50'), at(TODAY, '18:00')), plan('甲', at(TODAY, '09:00'), at(TODAY, '12:00'))]))
      .toMatchObject({ future: ['日常 值班'], current: '计划 甲' })
  })
})

describe('筛选与数量', () => {
  const items = [
    running('计时', at(TODAY, '09:30'), { taskId: '甲' }), plan('甲', at(TODAY, '09:00'), at(TODAY, '12:00')), plan('乙', at(TODAY, '14:00'), at(TODAY, '15:00')),
    routine('值班', at(TODAY, '09:00'), at(TODAY, '18:00')), done('丙', at(TODAY, '08:00')), focus('早上', at(TODAY, '07:00')), note('一条', at(TODAY, '07:30')),
  ]
  const counts = (list: TimelineItem[]): Record<string, number> =>
    Object.fromEntries(TIMELINE_FILTERS.map(filter => [filter, view(list, filter).count]))

  it('正在计时的任务在「专注」「任务」里都算，「全部」只算一次；数量等于列出来的条数', () => {
    expect(counts(items)).toEqual({ all: 6, session: 2, task: 3, routine: 1, entry: 1, conversation: 0, review: 0 })
    for (const filter of TIMELINE_FILTERS) {
      const { future, current, past, count } = view(items, filter)
      expect(future.length + past.length + (current === null ? 0 : 1), filter).toBe(count)
    }
  })

  it('筛「专注」「任务」都压在线上；筛「日常」时正在进行的日常压在线上', () => {
    expect(view(items, 'session')).toMatchObject({ current: '专注 计时', until: at(TODAY, '12:00'), future: [], past: ['专注 早上'] })
    expect(view(items, 'task')).toMatchObject({ current: '专注 计时', future: ['计划 乙'], past: ['完成 丙'] })
    expect(view(items, 'routine')).toMatchObject({ current: '日常 值班', future: [], past: [] })
    expect(view(items, 'entry')).toMatchObject({ current: null, past: ['想法 一条'] })
  })

  it('独立专注不算任务', () => {
    expect(counts([running('独立', at(TODAY, '09:30'), { taskId: null })])).toMatchObject({ all: 1, session: 1, task: 0 })
  })
})

describe('「最近」和重新划分的时机', () => {
  it('过去的加上正在计时的专注（放最前），未来和进行中的计划不算', () => {
    const split = splitTimeline([
      plan('乙', at(TODAY, '14:00'), at(TODAY, '15:00')), note('一条', at(TODAY, '09:40')), running('计时', at(TODAY, '09:30')),
      routine('值班', at(TODAY, '09:00'), at(TODAY, '18:00')), done('丙', at(TODAY, '08:00')),
    ], NOW, TODAY)
    expect(recentItems(split).map(name)).toEqual(['专注 计时', '想法 一条', '完成 丙'])
  })

  it('只有块开始或结束时才要重新划分，时钟往回调也算', () => {
    const items = [plan('甲', at(TODAY, '10:30'), at(TODAY, '11:00')), note('一条', at(TODAY, '10:10')), due('乙', TODAY, '10:15')]
    expect(splitChanges(items, NOW, at(TODAY, '10:29'))).toBe(false)
    expect(splitChanges(items, NOW, at(TODAY, '10:30'))).toBe(true)
    expect(splitChanges(items, at(TODAY, '10:30'), at(TODAY, '10:59'))).toBe(false)
    expect(splitChanges(items, at(TODAY, '10:59'), at(TODAY, '11:00'))).toBe(true)
    expect(splitChanges(items, at(TODAY, '11:30'), at(TODAY, '10:45'))).toBe(true)
  })
})
