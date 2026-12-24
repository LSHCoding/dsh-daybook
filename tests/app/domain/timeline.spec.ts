import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { snapshotMentions } from '../../../src/app/main/domain/timeline.ts'
import { newId } from '../../../src/app/main/store/ids.ts'
import { ID_PREFIX, type IdKind } from '../../../src/shared/ids.ts'
import { addDays, localDateOf, startOfLocalDay } from '../../../src/shared/time.ts'
import type { TimelineItem } from '../../../src/shared/types.ts'
import { ID_PATTERN } from '../../../src/shared/validate.ts'
import { advance, at, createEnv, expectError, fakeId, HOUR, insertConversation, insertReview, MINUTE, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv
let projectA: string
let projectB: string
let taskA: string

beforeEach(() => {
  env = createEnv()
  projectA = env.s.projects.create({ name: '完成一个小规模方案验证' }).project.id
  projectB = env.s.projects.create({ name: '周会纪要' }).project.id
  taskA = env.s.tasks.create({ title: '实现最小对照', projectId: projectA }).id
})

afterEach(() => {
  env.close()
})

function describeItem(item: TimelineItem): string {
  switch (item.kind) {
    case 'entry': return `entry:${item.entry.entry.body}`
    case 'session': return `session:${item.taskTitle}`
    case 'conversation': return `conversation:${item.conversation.id}`
    case 'review': return `review:${item.review.id}`
    case 'routine': return `routine:${item.block.title}`
    case 'task': return `${item.block !== null ? 'plan' : item.task.status === 'done' ? 'done' : 'due'}:${item.task.title}`
  }
}

describe('项目时间线（T-01、10.1）', () => {
  it('会话、记录（含直接挂项目的）、对话、复盘按时间倒序；别的项目的不进来', () => {
    const session = env.s.sessions.start({ taskId: taskA })
    advance(env, 10 * MINUTE)
    env.s.entries.create({ body: '会话里的记录', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })
    env.clock.now += HOUR
    env.s.entries.create({ body: '直接挂项目', target: { kind: 'project', id: projectA } })
    env.s.entries.create({ body: '别的项目', target: { kind: 'project', id: projectB } })
    env.s.entries.create({ body: '收件箱', target: { kind: 'inbox' } })
    env.clock.now += HOUR
    // 任务范围的对话只写了 task_id，也归到任务所在的项目
    insertConversation(env.db, { id: fakeId('cnv', 1), taskId: taskA, startedAt: env.clock.now, snapshot: { scopeLabel: '任务：实现最小对照' } })
    insertConversation(env.db, { id: fakeId('cnv', 2), projectId: projectB, startedAt: env.clock.now })
    env.clock.now += HOUR
    insertReview(env.db, {
      id: fakeId('rev', 1),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 1), snapshot: { scopeLabel: '项目：完成一个小规模方案验证', items: [] }, generatedAt: env.clock.now }],
    })

    const timeline = env.s.projects.get({ id: projectA }).timeline
    expect(timeline.map(describeItem)).toEqual([
      `review:${fakeId('rev', 1)}`,
      `conversation:${fakeId('cnv', 1)}`,
      'entry:直接挂项目',
      'entry:会话里的记录',
      'session:实现最小对照',
    ])
    expect(env.s.timeline.project({ id: projectA })).toEqual(timeline)
    const conversation = timeline.find(i => i.kind === 'conversation')
    expect(conversation?.kind === 'conversation' && conversation.conversation).toMatchObject({
      scopeLabel: '任务：实现最小对照', taskId: taskA, mode: 'materials', sharing: true, includeNewMaterial: false, status: 'active', hostProfile: 'web',
    })
    const review = timeline[0]
    expect(review?.kind === 'review' && review.review).toMatchObject({
      scopeLabel: '项目：完成一个小规模方案验证', projectId: projectA, status: 'draft', versionCount: 1,
    })
  })

  it('挂在本项目上的日常块进时间线（含未来的），挂别的项目或没挂项目的不进，和其他条目一起按时间倒序', () => {
    const routine = (title: string, day: string, start: string, end: string, projectId: string | null) => env.s.blocks.create({
      kind: 'routine', taskId: null, title, startAt: at(SHANGHAI, day, start), endAt: at(SHANGHAI, day, end), note: '', projectId,
    })
    routine('午饭', '2026-11-12', '12:00', '13:00', projectA)
    routine('明年的体检', '2027-03-01', '09:00', '10:00', projectA)
    routine('别的项目', '2026-11-12', '15:00', '16:00', projectB)
    routine('没挂项目', '2026-11-12', '17:00', '18:00', null)
    env.s.blocks.create({ kind: 'task', taskId: taskA, title: '', startAt: at(SHANGHAI, '2026-11-12', '09:00'), endAt: at(SHANGHAI, '2026-11-12', '10:00'), note: '' })
    env.s.entries.create({ body: '一条记录', target: { kind: 'project', id: projectA } })

    const timeline = env.s.projects.get({ id: projectA }).timeline
    const routines = timeline.filter(item => item.kind === 'routine')
    expect(routines.map(describeItem)).toEqual(['routine:明年的体检', 'routine:午饭'])
    const lunch = routines[1]
    expect(lunch?.kind === 'routine' && lunch.block).toMatchObject({ kind: 'routine', projectId: projectA, startAt: lunch?.at })
    expect(timeline.map(item => item.at)).toEqual([...timeline.map(item => item.at)].sort((a, b) => b - a))
    expect(env.s.timeline.project({ id: projectA })).toEqual(timeline)
    // 日常块不属于任务，任务时间线里没有
    expect(env.s.timeline.task({ id: taskA }).some(item => item.kind === 'routine')).toBe(false)
  })

  it('任务进项目时间线：完成的按完成时刻（归档的也算），没完成的给还没结束的计划块和还没过的截止', () => {
    // 现在是 env.clock.now 那一天；计划块、截止都相对它写
    const today = localDateOf(env.clock.now, SHANGHAI)
    const tomorrow = addDays(today, 1)
    const yesterday = addDays(today, -1)
    const make = (title: string, extra: { dueDate?: string; dueTime?: string } = {}): string =>
      env.s.tasks.create({ title, projectId: projectA, ...extra }).id
    const plan = (taskId: string, startAt: number, endAt: number) => env.s.blocks.create({ kind: 'task', taskId, title: '', startAt, endAt, note: '' })

    // taskA：正在进行的块、明天的块，再加今天的截止（计划块结束后界面要用）；过去没做完的块不给
    env.s.tasks.update({ id: taskA, dueDate: today })
    plan(taskA, at(SHANGHAI, yesterday, '09:00'), at(SHANGHAI, yesterday, '10:00'))
    plan(taskA, env.clock.now - 30 * MINUTE, env.clock.now + 30 * MINUTE)
    plan(taskA, at(SHANGHAI, tomorrow, '09:00'), at(SHANGHAI, tomorrow, '10:00'))
    make('明天五点截止', { dueDate: tomorrow, dueTime: '17:00' })
    make('明天截止', { dueDate: tomorrow })
    make('已过期', { dueDate: yesterday })
    make('没有安排也没有截止')
    const shelved = make('归档没做完', { dueDate: tomorrow })
    plan(shelved, at(SHANGHAI, tomorrow, '11:00'), at(SHANGHAI, tomorrow, '12:00'))
    env.s.tasks.archive({ id: shelved })
    const finished = make('做完又归档', { dueDate: tomorrow })
    plan(finished, at(SHANGHAI, tomorrow, '13:00'), at(SHANGHAI, tomorrow, '14:00'))
    env.s.tasks.setStatus({ id: finished, status: 'done' })
    env.s.tasks.archive({ id: finished })
    env.s.tasks.create({ title: '别的项目', projectId: projectB, dueDate: tomorrow })

    const timeline = env.s.projects.get({ id: projectA }).timeline
    expect(timeline.map(describeItem)).toEqual([
      'due:明天截止', 'due:明天五点截止', 'plan:实现最小对照', 'due:实现最小对照', 'done:做完又归档', 'plan:实现最小对照',
    ])
    expect(timeline.map(item => item.at)).toEqual([
      startOfLocalDay(addDays(tomorrow, 1), SHANGHAI) - 1, at(SHANGHAI, tomorrow, '17:00'), at(SHANGHAI, tomorrow, '09:00'),
      startOfLocalDay(tomorrow, SHANGHAI) - 1, env.clock.now, env.clock.now - 30 * MINUTE,
    ])
    // 不把任务说明带进时间线
    expect(timeline.every(item => item.kind !== 'task' || !('description' in item.task))).toBe(true)
    // 任务时间线没有这一类
    expect(env.s.timeline.task({ id: taskA }).some(item => item.kind === 'task')).toBe(false)
  })

  it('日期范围复盘出现在每个所选项目的时间线上', () => {
    insertReview(env.db, {
      id: fakeId('rev', 2),
      scope: { kind: 'range', from: '2026-11-09', to: '2026-11-15', projectIds: [projectA, projectB], includeInbox: true },
      projectIds: [projectA, projectB],
      versions: [
        { id: fakeId('rvv', 2), snapshot: { scopeLabel: '本周' }, generatedAt: env.clock.now },
        { id: fakeId('rvv', 3), snapshot: { scopeLabel: '本周（重新生成）' }, generatedAt: env.clock.now + MINUTE },
      ],
    })
    for (const projectId of [projectA, projectB]) {
      const reviews = env.s.projects.get({ id: projectId }).timeline.filter(i => i.kind === 'review')
      expect(reviews).toHaveLength(1)
      expect(reviews[0]?.kind === 'review' && reviews[0].review).toMatchObject({
        scopeLabel: '本周（重新生成）', projectId: null, versionCount: 2, generatedAt: env.clock.now + MINUTE,
      })
    }
    const third = env.s.projects.create({ name: '无关项目' }).project.id
    expect(env.s.projects.get({ id: third }).timeline).toEqual([])
  })

  it('归档的项目时间线照常可读（AT-27）', () => {
    env.s.entries.create({ body: '历史记录', target: { kind: 'task', id: taskA } })
    env.s.projects.archive({ id: projectA })
    expect(env.s.timeline.project({ id: projectA }).map(describeItem)).toEqual(['entry:历史记录'])
  })

  it('不存在的对象报 not-found；快照 JSON 坏了也不出错', () => {
    expectError(() => env.s.timeline.project({ id: fakeId('prj', 9) }), 'daybook/not-found', 'project')
    expectError(() => env.s.timeline.task({ id: fakeId('tsk', 9) }), 'daybook/not-found', 'task')
    insertConversation(env.db, { id: fakeId('cnv', 3), projectId: projectA, startedAt: env.clock.now, model: { provider: 'deepseek', model: 'x', name: 'X' } })
    env.db.prepare("UPDATE conversations SET snapshot_json = '{broken' WHERE id = ?").run(fakeId('cnv', 3))
    insertReview(env.db, {
      id: fakeId('rev', 3),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 4), snapshot: 'not json', generatedAt: env.clock.now }],
    })
    env.db.prepare("UPDATE reviews SET scope_json = 'oops' WHERE id = ?").run(fakeId('rev', 3))
    const timeline = env.s.timeline.project({ id: projectA })
    const conversation = timeline.find(i => i.kind === 'conversation')
    expect(conversation?.kind === 'conversation' && conversation.conversation).toMatchObject({
      scopeLabel: '', model: { provider: 'deepseek', model: 'x', name: 'X' },
    })
    const review = timeline.find(i => i.kind === 'review')
    expect(review?.kind === 'review' && review.review).toMatchObject({ scopeLabel: '', projectId: null })
  })
})

describe('任务时间线与相关对话、复盘（T-03、10.1）', () => {
  it('相关复盘按版本快照判断：快照里有这个任务或它的记录', () => {
    const entry = env.s.entries.create({ body: '已写出评价标准；实现尚未开始。', target: { kind: 'task', id: taskA } })
    const otherTask = env.s.tasks.create({ title: '整理结果', projectId: projectA }).id
    insertReview(env.db, {
      id: fakeId('rev', 1),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 1), snapshot: { items: [{ type: 'task', id: taskA }] }, generatedAt: env.clock.now }],
    })
    insertReview(env.db, {
      id: fakeId('rev', 2),
      scope: { kind: 'range', from: '2026-11-01', to: '2026-11-11', projectIds: [projectA], includeInbox: false },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 2), snapshot: { items: [{ type: 'entry', id: entry.id }] }, generatedAt: env.clock.now + MINUTE }],
    })
    insertReview(env.db, {
      id: fakeId('rev', 3),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 3), snapshot: { items: [{ type: 'task', id: otherTask }] }, generatedAt: env.clock.now + 2 * MINUTE }],
    })
    const detail = env.s.tasks.detail({ id: taskA })
    expect(detail.reviews.map(r => r.id)).toEqual([fakeId('rev', 2), fakeId('rev', 1)])
    expect(env.s.tasks.detail({ id: otherTask }).reviews.map(r => r.id)).toEqual([fakeId('rev', 3)])
  })

  it('相关复盘：多个版本里只要有一个提到就算；ID 作为键、坏掉的 JSON 里也按带引号的 ID 认；更长的串、别的 ID 不算', () => {
    const entry = env.s.entries.create({ body: '记录', target: { kind: 'task', id: taskA } })
    const other = env.s.entries.create({ body: '别的任务的记录', target: { kind: 'project', id: projectA } })
    insertReview(env.db, {
      id: fakeId('rev', 4),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [
        { id: fakeId('rvv', 4), snapshot: { items: [{ type: 'entry', id: other.id }] }, generatedAt: env.clock.now },
        { id: fakeId('rvv', 5), snapshot: { sources: { [entry.id]: { status: 'ok' } } }, generatedAt: env.clock.now + MINUTE },
      ],
    })
    insertReview(env.db, {
      id: fakeId('rev', 5),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 6), snapshot: `{"items":[{"id":"${taskA}"`, generatedAt: env.clock.now + 2 * MINUTE }],
    })
    insertReview(env.db, {
      id: fakeId('rev', 6),
      scope: { kind: 'project', projectId: projectA },
      projectIds: [projectA],
      versions: [{ id: fakeId('rvv', 7), snapshot: { note: `${entry.id}0`, other: other.id }, generatedAt: env.clock.now + 3 * MINUTE }],
    })
    expect(env.s.tasks.detail({ id: taskA }).reviews.map(r => r.id)).toEqual([fakeId('rev', 5), fakeId('rev', 4)])
    expect(env.s.timeline.task({ id: taskA }).filter(i => i.kind === 'review').map(describeItem)).toEqual([
      `review:${fakeId('rev', 5)}`,
      `review:${fakeId('rev', 4)}`,
    ])
  })

  it('snapshotMentions 认得每一类对象的 ID（和 newId、shared 的 ID 格式一致）', () => {
    expect(ID_PATTERN.source).toBe('^[a-z]{3}_[0-9a-f]{32}$')
    for (const kind of Object.keys(ID_PREFIX) as IdKind[]) {
      const id = newId(kind)
      expect(snapshotMentions(JSON.stringify({ items: [{ id }] }), new Set([id]))).toBe(true)
      expect(snapshotMentions(JSON.stringify({ [id]: 1 }), new Set([id]))).toBe(true)
      expect(snapshotMentions(JSON.stringify({ items: [{ id: `${id}0` }, { id: `x${id}` }] }), new Set([id]))).toBe(false)
    }
    expect(snapshotMentions('', new Set([fakeId('ent', 1)]))).toBe(false)
  })

  it('引用了任务的对话：归属于它，或快照里有它', () => {
    insertConversation(env.db, { id: fakeId('cnv', 1), taskId: taskA, startedAt: env.clock.now })
    insertConversation(env.db, { id: fakeId('cnv', 2), projectId: projectA, startedAt: env.clock.now + MINUTE, snapshot: { items: [{ type: 'task', id: taskA }] } })
    insertConversation(env.db, { id: fakeId('cnv', 3), projectId: projectA, startedAt: env.clock.now + 2 * MINUTE, snapshot: { items: [] } })
    expect(env.s.tasks.detail({ id: taskA }).conversations.map(c => c.id)).toEqual([fakeId('cnv', 2), fakeId('cnv', 1)])
  })

  it('任务时间线合并会话、记录、对话、复盘', () => {
    const session = env.s.sessions.start({ taskId: taskA })
    advance(env, 10 * MINUTE)
    env.s.entries.create({ body: '记一条', target: { kind: 'session', id: session.id } })
    env.s.sessions.end({ id: session.id })
    env.clock.now += MINUTE
    insertConversation(env.db, { id: fakeId('cnv', 1), taskId: taskA, startedAt: env.clock.now })
    expect(env.s.timeline.task({ id: taskA }).map(describeItem)).toEqual([`conversation:${fakeId('cnv', 1)}`, 'entry:记一条', 'session:实现最小对照'])
  })
})
