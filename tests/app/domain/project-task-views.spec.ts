import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Id, ProjectTaskView } from '../../../src/shared/types.ts'
import { at, createEnv, expectError, NEW_YORK, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

function plan(taskId: Id, date: string, start: string = '10:00', end: string = '11:00'): void {
  env.s.blocks.create({
    kind: 'task', taskId, title: '', startAt: at(env.clock.tz, date, start), endAt: at(env.clock.tz, date, end), note: '',
  }, { acceptOverlap: true })
}

function dates(view: ProjectTaskView): Array<[string, string | null]> {
  return env.s.tasks.forProjectView({ view }).map(({ item, date }) => [item.task.title, date])
}

describe('项目导航里的任务视图', () => {
  it('今天与接下来七天匹配截止或计划，每个任务只出现一次并按最早匹配日归组', () => {
    const { project } = env.s.projects.create({ name: '调研' })
    env.s.tasks.create({ title: '今天截止', projectId: project.id, dueDate: '2026-11-11' })
    const scheduled = env.s.tasks.create({ title: '今天有安排' })
    plan(scheduled.id, '2026-11-11')
    const both = env.s.tasks.create({ title: '同一天截止并安排', projectId: project.id, dueDate: '2026-11-11' })
    plan(both.id, '2026-11-11', '11:30', '12:00')
    env.s.tasks.setStatus({ id: both.id, status: 'done' })

    const archivedTask = env.s.tasks.create({ title: '已归档的任务', dueDate: '2026-11-11' })
    env.s.tasks.archive({ id: archivedTask.id })
    const archived = env.s.projects.create({ name: '已归档的项目' }).project
    env.s.tasks.create({ title: '已归档项目中的任务', projectId: archived.id, dueDate: '2026-11-11' })
    env.s.projects.archive({ id: archived.id })
    env.s.tasks.create({ title: '过期但今天无安排', dueDate: '2026-11-10' })
    env.s.tasks.create({ title: '无截止或安排' })

    const upcoming = env.s.tasks.create({ title: '多日安排', projectId: project.id, dueDate: '2026-11-16' })
    plan(upcoming.id, '2026-11-15')
    plan(upcoming.id, '2026-11-12')
    const planAfterDue = env.s.tasks.create({ title: '先截止再安排', dueDate: '2026-11-13' })
    plan(planAfterDue.id, '2026-11-18')
    env.s.tasks.create({ title: '第七天截止', dueDate: '2026-11-18' })
    env.s.tasks.create({ title: '第八天截止', dueDate: '2026-11-19' })
    const startsAtUpperBound = env.s.tasks.create({ title: '第八天零点开始' })
    plan(startsAtUpperBound.id, '2026-11-19', '00:00', '00:15')

    expect(dates('today')).toEqual([
      ['今天截止', '2026-11-11'], ['今天有安排', '2026-11-11'], ['同一天截止并安排', '2026-11-11'],
    ])
    expect(dates('next7')).toEqual([
      ['多日安排', '2026-11-12'], ['先截止再安排', '2026-11-13'], ['第七天截止', '2026-11-18'],
    ])
  })

  it('任务收件箱可找到从日历创建的无项目任务与已完成任务', () => {
    env.s.tasks.create({
      title: '日历拖选新建且无项目', schedule: {
        startAt: at(SHANGHAI, '2026-11-18', '13:00'), endAt: at(SHANGHAI, '2026-11-18', '14:00'), acceptOverlap: false,
      },
    })
    const old = env.s.tasks.create({ title: '以前的无项目任务', dueDate: '2025-09-01' })
    env.s.tasks.setStatus({ id: old.id, status: 'done' })
    const archived = env.s.tasks.create({ title: '已归档无项目任务' })
    env.s.tasks.archive({ id: archived.id })
    const { project } = env.s.projects.create({ name: '有项目' })
    env.s.tasks.create({ title: '有项目任务', projectId: project.id })

    expect(dates('inbox')).toEqual([['日历拖选新建且无项目', null], ['以前的无项目任务', null]])
    expectError(() => env.s.tasks.forProjectView({ view: 'other' } as never), 'daybook/invalid-params', 'view')
  })

  it('接下来的七个当地日历日遇到夏令时变化时按零点截取', () => {
    env.clock.tz = NEW_YORK
    env.clock.now = at(NEW_YORK, '2026-03-07', '16:00')
    const endsAtLowerBound = env.s.tasks.create({ title: '首日零点结束' })
    plan(endsAtLowerBound.id, '2026-03-07', '23:30', '24:00')
    const last = env.s.tasks.create({ title: '第七天最后半小时' })
    plan(last.id, '2026-03-14', '23:30', '24:00')
    const after = env.s.tasks.create({ title: '第八天零点开始' })
    plan(after.id, '2026-03-15', '00:00', '00:30')

    expect(dates('next7')).toEqual([['第七天最后半小时', '2026-03-14']])
  })

  it('换时区后，跨过当地零点的安排归到与视图重叠的第一天', () => {
    const task = env.s.tasks.create({ title: '换时区后跨日的安排' })
    plan(task.id, '2026-11-12', '07:30', '09:30')
    env.clock.tz = 'UTC'
    env.clock.now = at('UTC', '2026-11-12', '00:15')
    expect(dates('today')).toEqual([['换时区后跨日的安排', '2026-11-12']])
  })
})
