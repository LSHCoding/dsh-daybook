import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { blockIssueError } from '../../../src/app/main/domain/blocks.ts'
import { MAX_EPOCH } from '../../../src/app/main/domain/params.ts'
import { exec } from '../../../src/app/main/domain/sql.ts'
import { ERROR_CODES } from '../../../src/shared/errors.ts'
import { localDateOf, startOfLocalDay } from '../../../src/shared/time.ts'
import type { BlockDraft, BlockIssueCode } from '../../../src/shared/types.ts'
import { advance, at, count, createEnv, expectError, HOUR, MINUTE, NEW_YORK, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

const DAY = '2026-11-12'

function taskDraft(taskId: string, start: string, end: string, date = DAY, tz = SHANGHAI): BlockDraft {
  return { kind: 'task', taskId, title: '', startAt: at(tz, date, start), endAt: at(tz, date, end), note: '' }
}

function busyDraft(title: string, start: string, end: string, date = DAY, tz = SHANGHAI): BlockDraft {
  return { kind: 'routine', taskId: null, title, startAt: at(tz, date, start), endAt: at(tz, date, end), note: '' }
}

describe('创建（C-03）', () => {
  it('任务块和忙碌块；记下创建时的时区和来源', () => {
    const task = env.s.tasks.create({ title: '实现最小对照' })
    const block = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    expect(block).toMatchObject({ kind: 'task', taskId: task.id, title: '', tz: SHANGHAI, source: 'user', proposalId: null })
    const busy = env.s.blocks.create(busyDraft('  周会  ', '10:00', '11:00'))
    expect(busy).toMatchObject({ kind: 'routine', taskId: null, title: '周会' })
    expect(env.emitted.at(-1)).toEqual(['blocks', 'tasks'])
    // 由建议创建的块带来源和建议 ID
    const proposalId = 'prp_0123456789abcdef0123456789abcdef'
    const ai = env.s.blocks.create(taskDraft(task.id, '15:00', '16:00'), { source: 'ai', proposalId })
    expect(ai).toMatchObject({ source: 'ai', proposalId })
  })

  it('表单从「任务」切到「忙碌」时残留的任务 ID 被去掉', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const busy = env.s.blocks.create({ ...busyDraft('会议', '09:00', '10:00'), taskId: task.id })
    expect(busy.taskId).toBeNull()
  })

  it('结束必须晚于开始；任务块要选任务；忙碌块要有标题', () => {
    const task = env.s.tasks.create({ title: 'T' })
    expectError(() => env.s.blocks.create(taskDraft(task.id, '10:00', '10:00')), 'daybook/block/invalid-range')
    expectError(() => env.s.blocks.create(taskDraft(task.id, '11:00', '10:00')), 'daybook/block/invalid-range')
    expectError(() => env.s.blocks.create({ ...taskDraft(task.id, '09:00', '10:00'), taskId: null }), 'daybook/block/task-required')
    expectError(() => env.s.blocks.create(busyDraft('   ', '09:00', '10:00')), 'daybook/block/title-required')
    expectError(() => env.s.blocks.create(taskDraft('tsk_00000000000000000000000000000009', '09:00', '10:00')), 'daybook/not-found', 'task')
    expectError(() => env.s.blocks.create({ ...busyDraft('x', '09:00', '10:00'), startAt: -1 }), 'daybook/invalid-params', 'startAt')
    expect(count(env.db, 'time_blocks')).toBe(0)
  })

  it('超出范围的时间点报 invalid-params（不让 Intl 的 RangeError 变成 internal）', () => {
    const huge = { ...busyDraft('x', '09:00', '10:00'), startAt: 1e20, endAt: 1e20 + HOUR }
    expectError(() => env.s.blocks.check(huge), 'daybook/invalid-params', 'startAt')
    expectError(() => env.h['blocks.check']({ draft: huge }), 'daybook/invalid-params', 'startAt')
    expectError(() => env.h['blocks.create']({ draft: { ...huge, startAt: 9e15, endAt: 9e15 + HOUR }, acceptOverlap: false }),
      'daybook/invalid-params', 'startAt')
    expectError(() => env.s.blocks.range({ from: 0, to: 1e20 }), 'daybook/invalid-params', 'to')
    expectError(() => env.s.blocks.check(busyDraft('x', '09:00', '10:00'), { now: MAX_EPOCH + 1 }), 'daybook/invalid-params', 'now')
    // 上限本身可以用：本地日期在任何时区都还是四位年份
    expect(env.s.blocks.range({ from: 0, to: MAX_EPOCH }).blocks).toEqual([])
    env.clock.tz = 'Pacific/Kiritimati'
    expect(env.s.blocks.check({ ...busyDraft('x', '09:00', '10:00'), startAt: MAX_EPOCH - HOUR, endAt: MAX_EPOCH }).errors).toEqual([])
    expect(count(env.db, 'time_blocks')).toBe(0)
  })

  it('每一种 BlockIssueCode 都对应一个已登记的错误码（新增问题类型时这里要跟着补）', () => {
    const codes: Record<BlockIssueCode, true> = {
      'invalid-range': true, 'crosses-midnight': true, 'task-required': true, 'title-required': true, 'task-archived': true,
      'task-missing': true, 'task-done': true, 'overlap': true, 'after-due-date': true, 'in-past': true, 'outside-window': true,
    }
    for (const code of Object.keys(codes) as BlockIssueCode[]) {
      const error = blockIssueError({ code, detail: 'blk_00000000000000000000000000000001' })
      expect(ERROR_CODES).toContain(error.code)
    }
    expect(blockIssueError({ code: 'task-done' })).toMatchObject({ code: 'daybook/invalid-params', detail: 'task-done' })
    expect(blockIssueError({ code: 'overlap', detail: 'blk_1' })).toMatchObject({ code: 'daybook/block/overlap', detail: 'blk_1' })
  })

  it('不跨本地午夜：23:00–24:00 可以，23:00–00:30 拒绝并提示拆分（D32）', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const ok = env.s.blocks.create({ ...taskDraft(task.id, '23:00', '23:00'), endAt: at(SHANGHAI, '2026-11-13', '00:00') })
    expect(ok.endAt - ok.startAt).toBe(HOUR)
    expectError(() => env.s.blocks.create({ ...taskDraft(task.id, '23:00', '23:00'), endAt: at(SHANGHAI, '2026-11-13', '00:30') }),
      'daybook/block/crosses-midnight')
  })

  it('与既有块重叠：列出重叠的块，要用户选「仍然保存」；首尾相接不算', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const first = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    const meeting = env.s.blocks.create(busyDraft('周会', '10:00', '11:00'))
    const check = env.s.blocks.check(taskDraft(task.id, '09:30', '10:30'))
    expect(check.errors).toEqual([])
    expect(check.warnings).toEqual([{ code: 'overlap', detail: `${first.id},${meeting.id}` }])
    expect(check.overlaps.map(b => b.block.id)).toEqual([first.id, meeting.id])
    expect(check.overlaps[1]?.block.title).toBe('周会')
    const error = expectError(() => env.s.blocks.create(taskDraft(task.id, '09:30', '10:30')), 'daybook/block/overlap')
    expect(error.detail?.split(',').sort()).toEqual([first.id, meeting.id].sort())
    const accepted = env.s.blocks.create(taskDraft(task.id, '09:30', '10:30'), { acceptOverlap: true })
    expect(accepted.id).toBeTruthy()
    // 同一任务可以排两次（C-01）
    expect(env.s.tasks.detail({ id: task.id }).blocks).toHaveLength(2)
    expect(env.s.blocks.check(busyDraft('午饭', '11:00', '12:00')).warnings).toEqual([])
  })

  it('超过截止日期只提醒、不阻止，也不改截止日期', () => {
    const task = env.s.tasks.create({ title: 'T', dueDate: '2026-11-11' })
    const check = env.s.blocks.check(taskDraft(task.id, '09:00', '10:00'))
    expect(check.errors).toEqual([])
    expect(check.warnings).toEqual([{ code: 'after-due-date', detail: '2026-11-11' }])
    env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    expect(env.s.tasks.find(task.id)?.dueDate).toBe('2026-11-11')
  })

  it('所属任务（或其项目）已归档：不能新排，已有的块仍显示带标记，可以移除', () => {
    const { project } = env.s.projects.create({ name: 'P' })
    const task = env.s.tasks.create({ title: 'T', projectId: project.id })
    const block = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    env.s.tasks.archive({ id: task.id })
    expectError(() => env.s.blocks.create(taskDraft(task.id, '14:00', '15:00')), 'daybook/task/archived')
    const range = env.s.blocks.range({ from: startOfLocalDay(DAY, SHANGHAI), to: startOfLocalDay('2026-11-13', SHANGHAI) })
    expect(range.blocks.map(b => [b.block.id, b.archived])).toEqual([[block.id, true]])
    env.s.tasks.unarchive({ id: task.id })
    env.s.projects.archive({ id: project.id })
    expect(env.s.blocks.check(taskDraft(task.id, '14:00', '15:00')).errors).toEqual([{ code: 'task-archived' }])
    env.s.blocks.remove({ id: block.id })
    expect(env.s.blocks.find(block.id)).toBeNull()
  })

  it('check 带 now 时标出过去的时段（建议、规划用）', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const past = taskDraft(task.id, '08:00', '08:30', '2026-11-11')
    expect(env.s.blocks.check(past).errors).toEqual([])
    expect(env.s.blocks.check(past, { now: env.clock.now }).errors).toEqual([{ code: 'in-past' }])
  })
})

describe('修改与移除（C-03、AT-03）', () => {
  it('改时间写变更记录（来源用户 / AI）；只改备注不记；会话和记录的时间不变', () => {
    const task = env.s.tasks.create({ title: 'T' })
    // 先有一次实际会话和一条记录
    const session = env.s.sessions.start({ taskId: task.id })
    advance(env, 30 * MINUTE)
    const entry = env.s.entries.create({ body: '做了一半', target: { kind: 'session', id: session.id } })
    const ended = env.s.sessions.end({ id: session.id })

    const block = env.s.blocks.create(taskDraft(task.id, '14:00', '15:00'))
    env.clock.now += MINUTE
    env.s.blocks.update(block.id, taskDraft(task.id, '16:00', '17:00'))
    env.clock.now += MINUTE
    const proposalId = 'prp_0123456789abcdef0123456789abcdef'
    env.s.blocks.update(block.id, taskDraft(task.id, '16:30', '17:30'), { source: 'ai', proposalId })
    env.s.blocks.update(block.id, { ...taskDraft(task.id, '16:30', '17:30'), note: '带上资料' })

    const detail = env.s.blocks.get({ id: block.id })
    expect(detail.block.block.note).toBe('带上资料')
    expect(detail.block.block.tz).toBe(SHANGHAI)
    expect(detail.changes.map(c => [c.oldStart, c.newStart, c.source, c.proposalId])).toEqual([
      [at(SHANGHAI, DAY, '14:00'), at(SHANGHAI, DAY, '16:00'), 'user', null],
      [at(SHANGHAI, DAY, '16:00'), at(SHANGHAI, DAY, '16:30'), 'ai', proposalId],
    ])
    expect(detail.changes[0]?.changedAt).toBeLessThan(detail.changes[1]?.changedAt ?? 0)
    // 已发生的会话和记录不受影响（AT-03）
    expect(env.s.sessions.detail({ id: session.id }).session).toEqual(ended)
    expect(env.s.entries.get({ id: entry.id }).entry).toEqual(entry)
  })

  it('按规整后的字段判断是否改动，即使相同也先核对重叠', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const draft = busyDraft('会议', '14:00', '15:00')
    const block = env.s.blocks.create(draft)
    const overlapping = env.s.blocks.create(busyDraft('评审', '14:30', '15:30'), { acceptOverlap: true })
    const equivalent = { ...draft, taskId: task.id, title: ' 会议 ' + String.fromCharCode(0) }
    env.clock.now += MINUTE
    expectError(() => env.s.blocks.update(block.id, equivalent), 'daybook/block/overlap', overlapping.id)
    expect(env.s.blocks.update(block.id, equivalent, { acceptOverlap: true })).toEqual(block)
  })

  it('修改时不和自己比较重叠；和别的块重叠仍要确认', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const block = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    const other = env.s.blocks.create(busyDraft('会议', '11:00', '12:00'))
    expect(env.s.blocks.update(block.id, taskDraft(task.id, '09:30', '10:30')).startAt).toBe(at(SHANGHAI, DAY, '09:30'))
    expectError(() => env.s.blocks.update(block.id, taskDraft(task.id, '10:30', '11:30')), 'daybook/block/overlap', other.id)
    expect(env.s.blocks.update(block.id, taskDraft(task.id, '10:30', '11:30'), { acceptOverlap: true }).endAt).toBe(at(SHANGHAI, DAY, '11:30'))
    expect(env.s.blocks.check(taskDraft(task.id, '10:30', '11:30'), { ignoreBlockId: block.id }).overlaps.map(b => b.block.id)).toEqual([other.id])
    expectError(() => env.s.blocks.update('blk_00000000000000000000000000000009', taskDraft(task.id, '13:00', '14:00')), 'daybook/not-found', 'block')
  })

  it('只带要改的字段：没带的沿用块现在的值，不把别处刚写入的标题、备注、时间改回去', () => {
    const block = env.s.blocks.create({ ...busyDraft('健身', '18:00', '19:00'), note: '' })
    // 拖动只写起止；之后别处改了标题和备注
    env.s.blocks.update(block.id, { startAt: at(SHANGHAI, DAY, '19:00'), endAt: at(SHANGHAI, DAY, '20:00') })
    env.s.blocks.update(block.id, { title: '健身房', note: '带上毛巾' })
    // 撤销移动只改回起止
    const undone = env.s.blocks.update(block.id, { startAt: at(SHANGHAI, DAY, '18:00'), endAt: at(SHANGHAI, DAY, '19:00') }, {
      expectedTimes: { startAt: at(SHANGHAI, DAY, '19:00'), endAt: at(SHANGHAI, DAY, '20:00') },
    })
    expect(undone).toMatchObject({ kind: 'routine', title: '健身房', note: '带上毛巾', startAt: at(SHANGHAI, DAY, '18:00'), endAt: at(SHANGHAI, DAY, '19:00') })
    // 只改备注时起止不动
    const task = env.s.tasks.create({ title: 'T' })
    const taskBlock = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    expect(env.s.blocks.update(taskBlock.id, { note: '资料' })).toMatchObject({ taskId: task.id, startAt: taskBlock.startAt, endAt: taskBlock.endAt, note: '资料' })
    // 带了的字段照常校验
    expectError(() => env.s.blocks.update(taskBlock.id, { endAt: taskBlock.startAt }), 'daybook/block/invalid-range')
    expectError(() => env.s.blocks.update(taskBlock.id, { kind: 'routine' }), 'daybook/block/title-required')
  })

  it('expectedTimes 和块现在的起止对不上时报 daybook/block/changed，什么都不改', () => {
    const block = env.s.blocks.create(busyDraft('健身', '18:00', '19:00'))
    env.s.blocks.update(block.id, { startAt: at(SHANGHAI, DAY, '19:00'), endAt: at(SHANGHAI, DAY, '20:00') })
    // 移动之后又被挪到 21:00
    env.s.blocks.update(block.id, { startAt: at(SHANGHAI, DAY, '21:00'), endAt: at(SHANGHAI, DAY, '22:00') })
    const changes = count(env.db, 'time_block_changes')
    expectError(() => env.s.blocks.update(block.id, { startAt: at(SHANGHAI, DAY, '18:00'), endAt: at(SHANGHAI, DAY, '19:00') }, {
      expectedTimes: { startAt: at(SHANGHAI, DAY, '19:00'), endAt: at(SHANGHAI, DAY, '20:00') },
    }), 'daybook/block/changed')
    expect(env.s.blocks.find(block.id)).toMatchObject({ startAt: at(SHANGHAI, DAY, '21:00'), endAt: at(SHANGHAI, DAY, '22:00') })
    expect(count(env.db, 'time_block_changes')).toBe(changes)
  })

  it('从块开始过专注后不能改任务或类型（会话和块不能属于不同任务）；改时间、备注照常，没开始过专注的块可以改（审查 #139）', () => {
    const a = env.s.tasks.create({ title: 'A' })
    const b = env.s.tasks.create({ title: 'B' })
    const used = env.s.blocks.create(taskDraft(a.id, '09:00', '10:00'))
    const session = env.s.sessions.start({ taskId: a.id, blockId: used.id })
    env.s.sessions.end({ id: session.id })
    expectError(() => env.s.blocks.update(used.id, { taskId: b.id }), 'daybook/block/has-sessions')
    expectError(() => env.s.blocks.update(used.id, { kind: 'routine', taskId: null, title: '会议' }), 'daybook/block/has-sessions')
    expect(env.s.blocks.find(used.id)).toMatchObject({ kind: 'task', taskId: a.id })
    expect(env.s.sessions.detail({ id: session.id }).session).toMatchObject({ taskId: a.id, blockId: used.id })
    // 起止、备注照常改；任务没变（带着同一个任务）也不拦
    expect(env.s.blocks.update(used.id, { taskId: a.id, note: '备注', startAt: at(SHANGHAI, DAY, '09:30'), endAt: at(SHANGHAI, DAY, '10:30') }))
      .toMatchObject({ taskId: a.id, note: '备注' })
    // 没从它开始过专注的块可以改挂到别的任务
    const fresh = env.s.blocks.create(taskDraft(a.id, '14:00', '15:00'))
    expect(env.s.blocks.update(fresh.id, { taskId: b.id })).toMatchObject({ taskId: b.id })
  })

  it('blocks.get 带回从这个块开始的会话：按 block_id 直查，不经任务（审查 #139）', () => {
    const a = env.s.tasks.create({ title: 'A' })
    const used = env.s.blocks.create(taskDraft(a.id, '09:00', '10:00'))
    const other = env.s.blocks.create(taskDraft(a.id, '14:00', '15:00'))
    expect(env.s.blocks.get({ id: used.id }).sessions).toEqual([])
    const first = env.s.sessions.start({ taskId: a.id, blockId: used.id })
    env.s.sessions.end({ id: first.id })
    const second = env.s.sessions.start({ taskId: a.id, blockId: used.id })
    env.s.sessions.end({ id: second.id })
    expect(env.s.blocks.get({ id: used.id }).sessions.map(item => item.id).sort()).toEqual([first.id, second.id].sort())
    // 改动前遗留的错位数据（会话的任务和块的任务不同）也能查到：直接改库模拟
    const b = env.s.tasks.create({ title: 'B' })
    exec(env.db, 'UPDATE work_sessions SET task_id = ? WHERE id = ?', b.id, second.id)
    expect(env.s.blocks.get({ id: used.id }).sessions.map(item => item.id)).toContain(second.id)
    expect(env.s.blocks.get({ id: other.id }).sessions).toEqual([])
  })

  it('移除时间块不删任务、会话、记录；从它开始的会话解除关联；变更记录一起删除', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const block = env.s.blocks.create(taskDraft(task.id, '09:00', '10:00'))
    env.s.blocks.update(block.id, taskDraft(task.id, '09:30', '10:30'))
    const session = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    expect(session.blockId).toBe(block.id)
    env.s.entries.create({ body: 'x', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })
    env.s.blocks.remove({ id: block.id })
    expect(env.s.blocks.find(block.id)).toBeNull()
    expect(count(env.db, 'time_block_changes')).toBe(0)
    expect(env.s.tasks.find(task.id)).not.toBeNull()
    expect(env.s.sessions.detail({ id: session.id }).session.blockId).toBeNull()
    expect(count(env.db, 'entries', 'session_id = ?', session.id)).toBe(1)
    expectError(() => env.s.blocks.remove({ id: block.id }), 'daybook/not-found', 'block')
  })
})

describe('移除之后原样放回（V0.1.9，对话里点「删掉」之后撤回）', () => {
  it('ID、创建时间、备注、改期记录、从它开始的专注都和原来一样；任务已经删掉时放不回去', () => {
    const task = env.s.tasks.create({ title: '写周报' })
    const block = env.s.blocks.create({ ...taskDraft(task.id, '10:00', '11:00'), note: '备注' })
    env.s.blocks.update(block.id, taskDraft(task.id, '14:00', '15:00'))
    const session = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    advance(env, 10 * MINUTE)
    env.s.sessions.end({ id: session.id })
    const before = env.s.blocks.get({ id: block.id })
    const removed = env.s.blocks.take(block.id)
    expect(env.s.blocks.find(block.id)).toBeNull()
    expect(env.s.sessions.detail({ id: session.id }).session.blockId).toBeNull()
    env.s.blocks.restore(removed)
    const after = env.s.blocks.get({ id: block.id })
    // 更新时间是放回去的那一刻，改期记录的行号是新的，别的都不变
    expect({ ...after.block.block, updatedAt: 0 }).toEqual({ ...before.block.block, updatedAt: 0 })
    expect(after.changes.map(({ id: _id, ...change }) => change)).toEqual(before.changes.map(({ id: _id, ...change }) => change))
    expect(after.sessions.map(x => x.id)).toEqual([session.id])

    const again = env.s.blocks.take(block.id)
    env.s.tasks.remove({ id: task.id })
    expectError(() => env.s.blocks.restore(again), 'daybook/not-found', 'task')
  })
})

describe('日历数据与时区（C-01、C-02、C-04、AT-28）', () => {
  it('range 返回与区间有交集的块和区间内的截止日期；过期未完成的块有标记', () => {
    const { project } = env.s.projects.create({ name: 'P' })
    const overdue = env.s.tasks.create({ title: '过期的', projectId: project.id, dueDate: '2026-11-10' })
    const dueThisWeek = env.s.tasks.create({ title: '本周截止', dueDate: '2026-11-15', dueTime: '17:00' })
    const archived = env.s.tasks.create({ title: '已归档', dueDate: '2026-11-14' })
    env.s.tasks.archive({ id: archived.id })
    env.s.tasks.create({ title: '下周截止', dueDate: '2026-11-17' })
    const inWeek = env.s.blocks.create(taskDraft(overdue.id, '09:00', '10:00'))
    env.s.blocks.create(taskDraft(dueThisWeek.id, '09:00', '10:00', '2026-11-20'), { acceptOverlap: true })
    // 周一 2026-11-09 到周日 2026-11-15
    const week = { from: startOfLocalDay('2026-11-09', SHANGHAI), to: startOfLocalDay('2026-11-16', SHANGHAI) }
    const data = env.s.blocks.range(week)
    expect(data.blocks.map(b => b.block.id)).toEqual([inWeek.id])
    expect(data.blocks[0]).toMatchObject({ taskTitle: '过期的', projectName: 'P', projectColor: 0, overdue: true, archived: false, taskStatus: 'todo' })
    expect(data.dueTasks.map(d => [d.title, d.dueDate, d.overdue])).toEqual([['过期的', '2026-11-10', true], ['本周截止', '2026-11-15', false]])
    expect(data.dueTasks[0]).not.toHaveProperty('dueTime')
    expect(data.dueTasks[1]?.dueTime).toBe('17:00')
    expectError(() => env.s.blocks.range({ from: week.to, to: week.from }), 'daybook/invalid-params', 'to')
  })

  it('换时区后块按时间点显示，不错移一天；上海 12:30–13:30 在纽约是前一天 23:30 起、跨日（7.4）', () => {
    const task = env.s.tasks.create({ title: 'T', dueDate: '2026-11-11' })
    const block = env.s.blocks.create(taskDraft(task.id, '12:30', '13:30', '2026-11-11'))
    env.clock.tz = NEW_YORK
    expect(localDateOf(block.startAt, NEW_YORK)).toBe('2026-11-10')
    expect(localDateOf(block.endAt - 1, NEW_YORK)).toBe('2026-11-11')
    const nyDay = env.s.blocks.range({ from: startOfLocalDay('2026-11-10', NEW_YORK), to: startOfLocalDay('2026-11-11', NEW_YORK) })
    expect(nyDay.blocks.map(b => b.block.id)).toEqual([block.id])
    expect(nyDay.blocks[0]?.block.tz).toBe(SHANGHAI)
    // 截止日期是日历日，不随时区移动：只在纽约的 11 日出现
    expect(nyDay.dueTasks).toEqual([])
    const nyNext = env.s.blocks.range({ from: startOfLocalDay('2026-11-11', NEW_YORK), to: startOfLocalDay('2026-11-12', NEW_YORK) })
    expect(nyNext.blocks.map(b => b.block.id)).toEqual([block.id])
    expect(nyNext.dueTasks.map(d => d.dueDate)).toEqual(['2026-11-11'])
    // 在纽约打开编辑：按当前时区判定，跨日，要先拆成两段
    const check = env.s.blocks.check({ kind: 'task', taskId: task.id, title: '', startAt: block.startAt, endAt: block.endAt, note: '' })
    expect(check.errors).toEqual([{ code: 'crosses-midnight' }])
    // 同样的时刻按上海判定不跨
    expect(env.s.blocks.check({ kind: 'task', taskId: task.id, title: '', startAt: block.startAt, endAt: block.endAt, note: '' }, { tz: SHANGHAI })
      .errors).toEqual([])
  })

  it('纽约夏令时切换日：按当地日历切天，块不跨午夜的规则照常', () => {
    env.clock.tz = NEW_YORK
    env.clock.now = at(NEW_YORK, '2026-11-01', '08:00')
    const task = env.s.tasks.create({ title: 'T', dueDate: '2026-11-01' })
    // 11 月 1 日 01:00 发生两次（夏令时结束）：01:30 取较早的那一次，01:00–03:00 实际是 3 小时
    const early = env.s.blocks.create(taskDraft(task.id, '01:00', '03:00', '2026-11-01', NEW_YORK))
    expect(early.endAt - early.startAt).toBe(3 * HOUR)
    // 23:00 到次日 0:00 不算跨午夜
    const late = env.s.blocks.create({ ...taskDraft(task.id, '23:00', '23:00', '2026-11-01', NEW_YORK), endAt: at(NEW_YORK, '2026-11-02', '00:00') })
    expect(late.endAt - late.startAt).toBe(HOUR)
    expectError(() => env.s.blocks.create({ ...taskDraft(task.id, '23:30', '23:30', '2026-11-01', NEW_YORK),
      endAt: at(NEW_YORK, '2026-11-02', '00:30') }), 'daybook/block/crosses-midnight')
    // 这一天有 25 个小时
    const day = { from: startOfLocalDay('2026-11-01', NEW_YORK), to: startOfLocalDay('2026-11-02', NEW_YORK) }
    expect(day.to - day.from).toBe(25 * HOUR)
    const data = env.s.blocks.range(day)
    expect(data.blocks).toHaveLength(2)
    expect(data.dueTasks.map(d => d.taskId)).toEqual([task.id])
    // 3 月 8 日 02:00–03:00 不存在（夏令时开始）：01:00–04:00 实际是 2 小时，也不跨午夜
    const spring = env.s.blocks.create(taskDraft(task.id, '01:00', '04:00', '2026-03-08', NEW_YORK))
    expect(spring.endAt - spring.startAt).toBe(2 * HOUR)
    expect(localDateOf(spring.startAt, NEW_YORK)).toBe('2026-03-08')
  })

  it('周起始按上海的周一到周日，周日晚上的块属于这一周', () => {
    const task = env.s.tasks.create({ title: 'T' })
    const sunday = env.s.blocks.create(taskDraft(task.id, '22:00', '23:59', '2026-11-15'))
    const monday = env.s.blocks.create(taskDraft(task.id, '00:00', '01:00', '2026-11-16'))
    const week = env.s.blocks.range({ from: startOfLocalDay('2026-11-09', SHANGHAI), to: startOfLocalDay('2026-11-16', SHANGHAI) })
    expect(week.blocks.map(b => b.block.id)).toEqual([sunday.id])
    const next = env.s.blocks.range({ from: startOfLocalDay('2026-11-16', SHANGHAI), to: startOfLocalDay('2026-11-23', SHANGHAI) })
    expect(next.blocks.map(b => b.block.id)).toEqual([monday.id])
  })
})
