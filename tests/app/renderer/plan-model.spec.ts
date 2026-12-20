// 规划在界面上的判断（需求 P-01 至 P-04、AT-22、AT-23，design-spec 10.8）：可用窗口与请求、不能生成的原因、
// 草案里每条建议的校验结果与默认勾选（有问题的不勾，确认不了的不能勾）、确认清单（新任务在前、被引用的新任务一起带上、
// 重叠要逐条决定）、确认结果对回条目。

import { describe, expect, it } from 'vitest'
import {
  blockSelected, confirmEntries, confirmItems, copyToEmptyWeekdays, draftBlocks, draftNewTasks, groupByDay, horizonDates, initialPlanInputs,
  invalidWindowCount, matchOutcomes, mergeDay, newTaskSelected, newWindowAt, planBlocker, planRequest, planWindows, unionMinutes,
  windowMinutes,
  type PlanInputs,
} from '../../../src/app/renderer/main/plans/plan-model.ts'
import { at, task, taskItem, TZ } from './fixtures.ts'
import { MEETING_ID, PLAN_ID, planDetail, TASK_A, TASK_B } from './review-fixtures.ts'

const TODAY = '2026-11-11'

function inputs(overrides: Partial<PlanInputs> = {}): PlanInputs {
  return { ...initialPlanInputs(TODAY), ...overrides }
}

describe('规划的输入（P-01）', () => {
  it('一天或从今天起的七天', () => {
    expect(horizonDates('day', '2026-11-12')).toEqual(['2026-11-12'])
    expect(horizonDates('next7', TODAY)).toEqual(['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17'])
  })

  it('窗口：不完整、结束不晚于开始都算有问题；结束 00:00 表示到当天结束', () => {
    expect(windowMinutes({ start: '', end: '12:00' })).toBe('incomplete')
    expect(windowMinutes({ start: '14:00', end: '09:00' })).toBe('invalid-range')
    expect(windowMinutes({ start: '20:00', end: '00:00' })).toEqual({ start: 1200, end: 1440 })
    expect(windowMinutes({ start: '00:00', end: '00:00' })).toEqual({ start: 0, end: 1440 })
  })

  it('默认全部未完成、未归档的任务；取消勾选的不发；窗口只取规划范围内合法的', () => {
    const a = taskItem(task({ id: TASK_A }))
    const b = taskItem(task({ id: TASK_B }))
    const done = taskItem(task({ status: 'done' }))
    const archivedProject = taskItem(task(), { projectArchived: true })
    const value = inputs({
      windows: {
        '2026-11-12': [{ key: 1, start: '09:30', end: '12:00' }, { key: 2, start: '20:00', end: '00:00' }],
        '2026-11-20': [{ key: 3, start: '09:00', end: '10:00' }],
      },
      uncheckedTasks: [TASK_B],
    })
    expect(planRequest(value, [a, b, done, archivedProject], TODAY)).toEqual({
      horizon: 'next7',
      startDate: TODAY,
      windows: [{ date: '2026-11-12', start: '09:30', end: '12:00' }, { date: '2026-11-12', start: '20:00', end: '24:00' }],
      taskIds: [TASK_A],
      includeEntries: false,
      exclusions: [],
      truncate: false,
    })
  })

  it('同一天重叠的窗口按并集发出，相接的不动', () => {
    const value = inputs({
      windows: {
        '2026-11-12': [
          { key: 1, start: '12:00', end: '14:00' }, { key: 2, start: '09:00', end: '11:00' }, { key: 3, start: '10:00', end: '12:30' },
          { key: 4, start: '15:00', end: '16:00' }, { key: 5, start: '16:00', end: '17:00' },
        ],
      },
    })
    expect(planWindows(value, TODAY)).toEqual([
      { date: '2026-11-12', start: '09:00', end: '14:00' },
      { date: '2026-11-12', start: '15:00', end: '16:00' },
      { date: '2026-11-12', start: '16:00', end: '17:00' },
    ])
  })

  it('不能生成的原因：没有窗口（P-01 验收）、窗口有问题、没有任务', () => {
    const tasks = [taskItem(task({ id: TASK_A }))]
    expect(planBlocker(planRequest(inputs(), tasks, TODAY), 0)).toBe('no-windows')
    const broken = inputs({ windows: { '2026-11-12': [{ key: 1, start: '09:00', end: '' }] } })
    expect(planBlocker(planRequest(broken, tasks, TODAY), invalidWindowCount(broken, TODAY))).toBe('invalid-windows')
    const ok = inputs({ windows: { '2026-11-12': [{ key: 1, start: '09:00', end: '10:00' }] } })
    expect(planBlocker(planRequest(ok, [], TODAY), 0)).toBe('no-tasks')
    expect(planBlocker(planRequest(ok, tasks, TODAY), 0)).toBeNull()
  })

  it('复制到其余空着的工作日：周末留空，已经填了的不动', () => {
    let key = 10
    const value = inputs({
      windows: {
        '2026-11-11': [{ key: 1, start: '09:30', end: '12:00' }],
        '2026-11-13': [{ key: 2, start: '13:00', end: '14:00' }],
      },
    })
    const next = copyToEmptyWeekdays(value, '2026-11-11', horizonDates('next7', TODAY), () => ++key)
    // 11-14、11-15 是周六、周日。
    expect(Object.keys(next.windows).sort()).toEqual(['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17'])
    expect(next.windows['2026-11-13']).toEqual([{ key: 2, start: '13:00', end: '14:00' }])
    expect(next.windows['2026-11-12']).toEqual([{ key: 11, start: '09:30', end: '12:00' }])
  })

  it('周历上拖出来的一段和已有的段搭上（相接也算）就并成一段，沿用拖出来那段的键；写错的段不参与、留在最后', () => {
    const rows = [
      { key: 1, start: '09:00', end: '10:30' },
      { key: 2, start: '14:00', end: '15:00' },
      { key: 3, start: '10:30', end: '12:00' },
      { key: 4, start: '18:00', end: '17:00' },
    ]
    expect(mergeDay(rows, 3)).toEqual([
      { key: 3, start: '09:00', end: '12:00' },
      { key: 2, start: '14:00', end: '15:00' },
      { key: 4, start: '18:00', end: '17:00' },
    ])
    // 没搭上的段原样保留；到当天结束存 00:00。
    expect(mergeDay([{ key: 1, start: '09:00', end: '10:00' }, { key: 2, start: '20:00', end: '00:00' }], 2)).toEqual([
      { key: 1, start: '09:00', end: '10:00' }, { key: 2, start: '20:00', end: '00:00' },
    ])
  })

  it('点日期头新加的一段：空着的一天 09:00–12:00，今天从现在以后的一小时，已有段时接在最后一段后一小时', () => {
    expect(newWindowAt([], false, 600, 7)).toEqual({ key: 7, start: '09:00', end: '12:00' })
    expect(newWindowAt([], true, 14 * 60 + 5, 7)).toEqual({ key: 7, start: '14:15', end: '15:15' })
    expect(newWindowAt([{ key: 1, start: '09:00', end: '12:00' }], false, 600, 8)).toEqual({ key: 8, start: '13:00', end: '14:00' })
    // 夜里：不越过 24:00，也不排到现在以前（23:30 以后新窗口从现在取整以后开始）。
    expect(newWindowAt([], true, 23 * 60 + 5, 9)).toEqual({ key: 9, start: '23:15', end: '00:00' })
  })

  it('点日期头没地方排了：23:00 以后的今天、已排满的一天返回 null，不再堆出重叠的窗口；有空档就用空档', () => {
    // 今天 23:26：取整到 23:30，之后还有半小时，不是 23:00 起点（那在过去）
    expect(newWindowAt([], true, 23 * 60 + 26, 7)).toEqual({ key: 7, start: '23:30', end: '00:00' })
    // 今天 23:50 取整到 24:00，没有可排的时间
    expect(newWindowAt([], true, 23 * 60 + 50, 7)).toBeNull()
    // 最后一段到 24:00：从空档里找（9 点之前的 00:00–09:00 给 1 小时）
    const rows = [{ key: 1, start: '09:00', end: '00:00' }]
    expect(newWindowAt(rows, false, 600, 8)).toEqual({ key: 8, start: '00:00', end: '01:00' })
    // 整天排满
    expect(newWindowAt([{ key: 1, start: '00:00', end: '00:00' }], false, 600, 8)).toBeNull()
    // 连点：排到再也排不下为止，所有窗口两两不重叠
    let day: Array<{ key: number; start: string; end: string }> = []
    for (let key = 1; key <= 40; key += 1) {
      const next = newWindowAt(day, false, 600, key)
      if (next === null) break
      day = [...day, next]
    }
    expect(day.length).toBeLessThan(40)
    const merged = unionMinutes(day)
    expect(merged.reduce((sum, item) => sum + item.end - item.start, 0)).toBe(
      day.reduce((sum, row) => {
        const m = windowMinutes(row)
        return typeof m === 'object' ? sum + m.end - m.start : sum
      }, 0),
    )
  })
})

describe('草案的校验结果与默认勾选（P-02、P-04、AT-22）', () => {
  const detail = planDetail()
  const blocks = draftBlocks(detail, TZ)
  const newTasks = draftNewTasks(detail)

  it('问题来自主进程的校验：重叠的已有块和其他建议分开；确认不了的标出来', () => {
    expect(blocks.map(block => [block.index, block.problem, block.blocked])).toEqual([
      [0, false, false],
      [1, true, false],
      [2, false, false],
      [3, true, true],
    ])
    expect(blocks[1]?.overlapIds).toEqual([MEETING_ID])
    expect(blocks[2]).toMatchObject({ taskId: null, newTaskIndex: 0, date: '2026-11-13' })
  })

  it('有问题的默认不勾选，确认不了的不能勾；用户勾过的按用户的', () => {
    const none = new Set<string>()
    expect(blocks.map(block => blockSelected(block, {}, none))).toEqual([true, false, true, false])
    expect(blockSelected(blocks[1]!, { 'block.1': true }, none)).toBe(true)
    expect(blockSelected(blocks[3]!, { 'block.3': true }, none)).toBe(false)
    expect(blockSelected(blocks[0]!, {}, new Set(['block.0']))).toBe(false)
    expect(newTaskSelected(newTasks[0]!, {}, none)).toBe(true)
  })

  it('编辑过的起止和任务生效（edits），改后显示「已修改」', () => {
    const edited = planDetail({
      version: {
        ...detail.version,
        edits: { 'block.2': { taskId: TASK_B, startAt: at('2026-11-13', '10:00'), endAt: at('2026-11-13', '11:00') }, 'newTask.0': { newTaskTitle: '跑对照' } },
        checks: detail.version.checks.map(check => (check.index === 2 ? { ...check, startAt: at('2026-11-13', '10:00'), endAt: at('2026-11-13', '11:00') } : check)),
      },
    })
    const block = draftBlocks(edited, TZ)[2]
    expect(block).toMatchObject({ taskId: TASK_B, newTaskIndex: -1, startAt: at('2026-11-13', '10:00'), edited: true })
    expect(draftNewTasks(edited)[0]).toMatchObject({ title: '跑对照', edited: true })
  })

  it('按天分组，组内按开始时间', () => {
    expect(groupByDay(blocks).map(group => [group.date, group.blocks.map(block => block.index)])).toEqual([
      ['2026-11-11', [3]],
      ['2026-11-12', [0, 1]],
      ['2026-11-13', [2]],
    ])
  })
})

describe('确认清单（P-03、10.9）', () => {
  const detail = planDetail()
  const blocks = draftBlocks(detail, TZ)
  const newTasks = draftNewTasks(detail)
  const none = new Set<string>()

  it('新任务在前，时间块按开始时间；没勾的新任务被勾选的块引用时一起带上并标出来', () => {
    const entries = confirmEntries(blocks, newTasks, { 'newTask.0': false }, none)
    expect(entries.map(entry => [entry.key, entry.kind === 'newTask' ? entry.pulledIn : entry.needsDecision])).toEqual([
      ['newTask.0', true],
      ['block.0', false],
      ['block.2', false],
    ])
  })

  it('重叠的块要逐条决定：和已有安排重叠，或和这一批里的另一条重叠；上一次确认报了需要决定的也要再问', () => {
    const withOverlap = confirmEntries(blocks, newTasks, { 'block.1': true }, none)
    expect(withOverlap.find(entry => entry.key === 'block.1')).toMatchObject({ needsDecision: true })
    const clashing = blocks.map(block => (block.index === 0 ? { ...block, clashes: [2] } : block))
    expect(confirmEntries(clashing, newTasks, {}, none).find(entry => entry.key === 'block.0')).toMatchObject({ needsDecision: true })
    expect(confirmEntries(blocks, newTasks, {}, none, new Set(['block.0'])).find(entry => entry.key === 'block.0')).toMatchObject({ needsDecision: true })
  })

  it('已经创建的不再列出；选了「仍然创建」的才带 acceptOverlap', () => {
    const entries = confirmEntries(blocks, newTasks, { 'block.1': true }, new Set(['newTask.0']))
    expect(entries.map(entry => entry.key)).toEqual(['block.0', 'block.1', 'block.2'])
    expect(confirmItems(entries, new Set(['block.1', 'block.0']))).toEqual([
      { kind: 'block', index: 0 },
      { kind: 'block', index: 1, acceptOverlap: true },
      { kind: 'block', index: 2 },
    ])
  })

  it('确认结果按请求的顺序对回条目；条数对不上时不猜', () => {
    const entries = confirmEntries(blocks, newTasks, {}, none)
    const outcomes = entries.map((_entry, i) => (i === 1
      ? { id: `prp_${i}`, ok: false as const, error: { code: 'daybook/proposal/needs-decision' } }
      : { id: `prp_${i}`, ok: true as const, result: [{ type: 'task' as const, id: PLAN_ID }], alreadyDone: false }))
    expect(matchOutcomes(entries, outcomes)?.map(item => [item.entry.key, item.outcome.ok])).toEqual([
      ['newTask.0', true],
      ['block.0', false],
      ['block.2', true],
    ])
    expect(matchOutcomes(entries, outcomes.slice(1))).toBeNull()
  })
})
