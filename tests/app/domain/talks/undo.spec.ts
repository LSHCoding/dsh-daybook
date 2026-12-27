// 撤回不能弄丢用户后来自己做的事（红线 1）：手改过、加过东西的先说，撤不了的单独留下，分几次写的照先后撤（V0.1.9 talk-spec 4）。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { expectError, MINUTE } from '../helpers.ts'
import type { TalkUndone } from '../../../../src/shared/talk.ts'
import { at, block, createTalkEnv, now, routine, slot, TODAY, type TalkEnv } from './helpers.ts'

const TOMORROW = '2026-12-24'
const RULE = { n: 1, kind: 'rule', file: 'AGENTS.md', edits: [{ find: '先确认再写入。', replace: '先问再写。' }] }
let env: TalkEnv

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

/** 说一段并写入，返回这一段的 ID。 */
function wrote(...items: Array<Record<string, unknown>>): string {
  const { id } = env.fresh('……', { items })
  env.talks.write({ talkId: id })
  return id
}

const objectOf = (id: string, n = 1): string => env.get(id).results.find(x => x.n === n)?.objectId ?? ''
const place = (taskId: string, from: string, to: string, date = TODAY, note = ''): string =>
  env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: at(from, date), endAt: at(to, date), note }, { acceptOverlap: true }).id
const reasons = (id: string, extra: { n?: number } = {}): string[] => env.talks.undo({ talkId: id, ...extra }).refused.map(x => x.reason)
/** 看过提醒，点「仍然撤回」。 */
const insist = (params: { talkId: string; n?: number; offerId?: string }): TalkUndone => {
  expect(env.talks.undo(params).refused).not.toEqual([])
  return env.talks.undo({ ...params, force: true })
}
const focus = (taskId: string, from: string, to: string): string => env.s.sessions.add({ taskId, startAt: at(from), endAt: at(to) }).id
const sessions = (): number => env.s.sessions.range({ from: at('00:00'), to: at('23:59') }).length

describe('写进去之后用户自己加的、改的：先说，不直接删', () => {
  it('删了写进去的那一块、又给同一个任务自己加了别的：任务和加的东西都还在', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'))
    const task = env.task('改图')?.id ?? ''
    env.s.blocks.remove({ id: objectOf(id) })
    const mine = place(task, '18:00', '19:00')
    expect(reasons(id)).toEqual(['has-more'])
    env.s.blocks.remove({ id: mine })
    env.s.sessions.add({ taskId: task, startAt: at('14:00'), endAt: at('15:00') })
    expect(reasons(id)).toEqual(['has-more'])
    expect(env.task('改图')).toBeDefined()
    env.talks.undo({ talkId: id, force: true })
    expect(env.task('改图')).toBeUndefined()
  })

  it('块删了，任务的说明是用户写的：也先说；只删了块、别的没动就直接撤', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'))
    env.s.blocks.remove({ id: objectOf(id) })
    env.s.tasks.update({ id: env.task('改图')?.id ?? '', description: '用户写的说明' })
    expect(reasons(id)).toEqual(['edited'])
    const other = wrote(block(1, '写稿', '18:00', '19:00'))
    env.s.blocks.remove({ id: objectOf(other) })
    expect(env.talks.undo({ talkId: other })).toMatchObject({ undone: [1], refused: [] })
    expect(env.task('写稿')).toBeUndefined()
  })

  it('同一个新任务写了两段，删一段、自己加一段：个数没变也看得出来', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'), slot(2, 'task_block', '', '18:00', '19:00', { sameTaskAs: 1 }))
    env.s.blocks.remove({ id: objectOf(id, 2) })
    place(env.task('改图')?.id ?? '', '21:00', '22:00')
    expect(reasons(id)).toEqual(['has-more'])
    expect(env.blocks()).toEqual(['16:00-17:00 改图', '21:00-22:00 改图'])
  })

  it('任务交给另一段管之后，加过东西的事不会忘', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'), slot(2, 'task_block', '', '18:00', '19:00', { sameTaskAs: 1 }))
    place(env.task('改图')?.id ?? '', '21:00', '22:00')
    insist({ talkId: id, n: 1 })
    expect(env.blocks()).toEqual(['18:00-19:00 改图', '21:00-22:00 改图'])
    expect(reasons(id, { n: 2 })).toEqual(['has-more'])
  })

  it('补记的专注改过起止、名字、项目，里面记了想法', () => {
    const changes: Array<[string, (id: string) => void]> = [
      ['edited', id => env.s.sessions.correct({ id, endAt: at('12:00') })],
      ['edited', id => env.s.sessions.rename({ id, title: '用户改的名字' })],
      ['edited', id => env.s.sessions.setProject({ id, projectId: env.project.life })],
      ['has-more', id => env.s.entries.create({ body: '专注里的想法', target: { kind: 'session', id } })],
    ]
    for (const [reason, change] of changes) {
      const id = wrote(slot(1, 'focus', '看论文', '09:00', '10:00'))
      change(objectOf(id))
      expect(reasons(id)).toEqual([reason])
      expect(env.talks.undo({ talkId: id, force: true }).undone).toEqual([1])
      expect(env.s.sessions.range({ from: at('00:00'), to: at('23:59') })).toEqual([])
    }
  })

  it('只撤了并回来的那次修改：另一条手改过的事不会忘', () => {
    const id = wrote(routine(1, '睡觉', '14:00', '15:00'), routine(2, '散步', '20:00', '21:00'))
    env.s.blocks.update(objectOf(id, 2), { note: '用户写的备注' }, { acceptOverlap: true })
    const child = env.fresh('睡觉到三点半', { items: [slot(1, 'move', '', '14:00', '15:30', { blockId: objectOf(id) })] })
    env.talks.write({ talkId: child.id })
    expect(env.get(id).changedCount).toBe(1)
    insist({ talkId: id })
    expect(env.blocks()).toEqual(['14:00-15:00 睡觉', '20:00-21:00 散步'])
    env.talks.drop({ talkId: child.id })
    expect(env.talks.undo({ talkId: id }).refused).toMatchObject([{ n: 2, reason: 'edited' }])
  })
})

describe('提醒说全：手改过几样就列几样，会删掉用户东西的排在前面', () => {
  it('记了专注又勾完成、又挪了块：先说加过东西', () => {
    const cases: Array<[string[], (task: string, block: string) => void]> = [
      [['has-more', 'done'], (task) => {
        focus(task, '09:00', '11:00')
        env.s.tasks.setStatus({ id: task, status: 'done' })
      }],
      [['has-more', 'moved'], (task, id) => {
        env.s.blocks.update(id, { startAt: at('17:00'), endAt: at('18:00') }, {})
        focus(task, '09:00', '11:00')
      }],
      [['moved', 'done', 'edited'], (task, id) => {
        env.s.blocks.update(id, { startAt: at('17:00'), endAt: at('18:00') }, {})
        env.s.tasks.setStatus({ id: task, status: 'done' })
        env.s.tasks.update({ id: task, description: '用户写的说明' })
      }],
    ]
    for (const [expected, change] of cases) {
      const id = wrote(block(1, '写引言', '16:00', '17:00'))
      change(env.task('写引言')?.id ?? '', objectOf(id))
      expect(reasons(id)).toEqual(expected)
      insist({ talkId: id })
      expect(sessions()).toBe(0)
    }
  })

  it('几条里只有后一条加过东西：它排最前', () => {
    const id = wrote(routine(1, '午饭', '12:00', '13:00'), block(2, '写引言', '16:00', '17:00'))
    env.s.blocks.update(objectOf(id, 1), { startAt: at('12:30'), endAt: at('13:30') }, {})
    focus(env.task('写引言')?.id ?? '', '09:00', '11:00')
    expect(env.talks.undo({ talkId: id }).refused).toMatchObject([{ n: 2, reason: 'has-more' }, { n: 1, reason: 'moved' }])
  })

  it('并回来的修改挪的是同一个任务的另一块：之后又手动挪了它，也先说', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const [morning, afternoon] = [place(task, '10:00', '11:00', TOMORROW), place(task, '14:00', '15:00', TOMORROW)]
    const id = wrote(slot(1, 'move', '', '16:00', undefined, { blockId: afternoon }, TOMORROW))
    const child = env.fresh('上午那段挪到九点', { items: [slot(1, 'move', '', '09:00', undefined, { blockId: morning }, TOMORROW)] })
    env.talks.write({ talkId: child.id })
    expect(env.get(child.id).mergedInto).toBe(id)
    // 这一行说的是下午那块，「原来几点」也还是它的
    expect(env.get(id).results).toMatchObject([{ startAt: at('16:00', TOMORROW), editedFrom: { startAt: at('14:00', TOMORROW) } }])
    env.s.blocks.update(morning, { startAt: at('07:00', TOMORROW), endAt: at('08:00', TOMORROW) }, {})
    expect(env.talks.undo({ talkId: id }).refused).toEqual([{ n: 1, title: '写引言', reason: 'moved', startAt: at('07:00', TOMORROW), endAt: at('08:00', TOMORROW) }])
    expect(env.blocks(TOMORROW)).toEqual(['07:00-08:00 写引言', '16:00-17:00 写引言'])
  })
})

describe('「仍然撤回」只对看过的那份算数', () => {
  it('打字问着的时候又记了专注、写了想法：选了仍然撤回也先不撤，把新的列出来；再选才撤', () => {
    const id = wrote(block(1, '写引言', '16:00', '17:00'))
    const task = env.task('写引言')?.id ?? ''
    env.s.blocks.update(objectOf(id), { startAt: at('17:00'), endAt: at('18:00') }, {})
    const { talkId } = env.talks.send({ talkId: null, text: '撤回' })
    expect(env.get(talkId).question).toMatchObject({ kind: 'undo', refused: [{ reason: 'moved' }] })
    focus(task, '09:00', '11:00')
    env.s.entries.create({ body: '一条想法', target: { kind: 'task', id: task } })
    // 隔了重启也一样
    env.restartTalks()
    env.talks.choose({ talkId, optionId: 'a' })
    expect(env.get(talkId).question).toMatchObject({ kind: 'undo', refused: [{ reason: 'has-more' }, { reason: 'moved' }] })
    expect(sessions()).toBe(1)
    expect(env.get(talkId).messages.filter(x => x.role === 'user')).toHaveLength(1)
    env.restartTalks()
    env.talks.choose({ talkId, optionId: 'a' })
    expect(env.get(talkId).question).toBeNull()
    expect(sessions()).toBe(0)
    expect(env.blocks()).toEqual([])
  })

  it('界面上的按钮：一段、其中一条、点过的按钮、收个尾都一样；加了第二段专注，原因没变也算变了', () => {
    const id = wrote(block(1, '写引言', '16:00', '17:00'))
    const task = env.task('写引言')?.id ?? ''
    for (const params of [{ talkId: id }, { talkId: id, n: 1 }]) {
      focus(task, '09:00', '10:00')
      expect(env.talks.undo(params).refused).toMatchObject([{ reason: 'has-more' }])
      focus(task, '10:00', '11:00')
      expect(env.talks.undo({ ...params, force: true })).toMatchObject({ undone: [], refused: [{ reason: 'has-more' }] })
    }
    expect(sessions()).toBe(4)
    expect(env.talks.undo({ talkId: id, n: 1, force: true }).undone).toEqual([1])

    const other = env.s.tasks.create({ title: '改图' }).id
    place(other, '10:00', '11:00')
    const wrap = { date: TODAY, itemId: `block:${other}` }
    env.talks.wrap({ ...wrap, action: 'done' })
    env.s.tasks.setStatus({ id: other, status: 'doing' })
    expect(env.talks.wrap({ ...wrap, action: 'undo' }).refused).toMatchObject([{ reason: 'status' }])
    env.s.tasks.update({ id: other, dueDate: TOMORROW })
    expect(env.talks.wrap({ ...wrap, action: 'undo', force: true }).refused).toMatchObject([{ reason: 'status' }, { reason: 'edited' }])
    expect(env.talks.wrap({ ...wrap, action: 'undo', force: true }).refused).toBeUndefined()

    const offered = env.fresh('开始改图', { offers: [{ do: 'start_focus', taskId: other }] })
    const key = { talkId: offered.id, offerId: offered.offers[0]?.id ?? '' }
    env.talks.offer(key)
    env.clock.now += 5 * MINUTE
    expect(env.talks.undo(key).refused).toMatchObject([{ reason: 'focused' }])
    env.s.entries.create({ body: '想法', target: { kind: 'session', id: env.s.sessions.current()?.session.id ?? '' } })
    expect(env.talks.undo({ ...key, force: true }).refused).toMatchObject([{ reason: 'focused' }, { reason: 'has-more' }])
    expect(env.talks.undo({ ...key, force: true }).refused).toEqual([])
  })
})

describe('打字说「撤回」', () => {
  it('撤的是最后写进去的那一段：放着后来才写的也算；重启之后一样', () => {
    const early = env.fresh('四点改图', { items: [block(1, '改图', '16:00', '17:00')] })
    env.clock.now += MINUTE
    const late = env.beside('六点散步', { items: [routine(1, '散步', '18:00', '19:00')] })
    env.talks.write({ talkId: late.id })
    env.clock.now += MINUTE
    env.talks.write({ talkId: early.id })
    env.restartTalks()
    env.fresh('今天还有什么', '没有了')
    env.talks.send({ talkId: null, text: '撤回' })
    expect(env.blocks()).toEqual(['18:00-19:00 散步'])
    env.fresh('换个话题', '嗯')
    env.talks.send({ talkId: null, text: '撤回' })
    expect(env.blocks()).toEqual([])
  })

  it('正问着时长、模型问着别的：答完还要不要撤，原来那句接着问；这期间手填好了就不问', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'))
    env.s.blocks.update(objectOf(id), { note: '手写' }, {})
    const t = env.fresh('六点散步', { items: [routine(1, '散步', '18:00')] })
    // 换个说法又说一次，收着的还是时长那句
    env.talks.send({ talkId: t.id, text: '撤回' })
    env.talks.send({ talkId: t.id, text: '撤掉改图那条' })
    expect(env.get(t.id).question?.kind).toBe('undo')
    env.talks.choose({ talkId: t.id, optionId: 'b' })
    expect(env.get(t.id).question).toMatchObject({ kind: 'duration', items: [1] })
    env.talks.send({ talkId: t.id, text: '撤回' })
    env.talks.edit({ talkId: t.id, n: 1, patch: { minutes: 30 } })
    env.talks.choose({ talkId: t.id, optionId: 'b' })
    expect(env.get(t.id).question).toBeNull()
    expect(now(env.get(t.id)).missing).toEqual([])
    env.talks.drop({ talkId: t.id })

    const question = { text: '是哪一个？', options: [{ label: '开周会' }, { label: '开组会' }] }
    const asking = env.fresh('会开完了', { question })
    env.talks.send({ talkId: asking.id, text: '撤回' })
    // 刚算了的那段先放回去，再说一次才轮到改图
    if (env.get(asking.id).question?.kind !== 'undo') env.talks.send({ talkId: asking.id, text: '撤回' })
    env.talks.choose({ talkId: asking.id, optionId: 'a' })
    expect(env.blocks()).toEqual([])
    expect(env.get(asking.id).question).toMatchObject({ kind: 'model', text: question.text })
  })
})

describe('打字答「还是要撤回吗」', () => {
  it('再说一次「撤回」就是答应，「算了」是留着；正放着的预览都不动', () => {
    const id = wrote(block(1, '改图', '16:00', '17:00'))
    env.s.blocks.update(objectOf(id), { startAt: at('17:00'), endAt: at('18:00') }, {})
    const t = env.fresh('六点散步', { items: [routine(1, '散步', '18:00', '19:00')] })
    env.talks.send({ talkId: t.id, text: '撤回' })
    env.talks.send({ talkId: t.id, text: '算了' })
    expect(env.get(t.id)).toMatchObject({ live: true, question: null })
    expect(env.blocks()).toEqual(['17:00-18:00 改图'])
    env.talks.send({ talkId: t.id, text: '撤回' })
    env.talks.send({ talkId: t.id, text: '撤回' })
    expect(env.get(t.id)).toMatchObject({ live: true, question: null })
    expect(env.blocks()).toEqual([])
    // 都没有交给模型
    expect(env.requests).toHaveLength(2)
  })
})

describe('等回话的时候说「撤回」，要撤的又手改过', () => {
  const LATER = { items: [routine(1, '散步', '18:00')] }

  /** 写进去一条、手动挪过；另一段正等着回话时说「撤回」。 */
  function waiting(): { talkId: string; round: number } {
    const id = wrote(block(1, '改图', '16:00', '17:00'))
    env.s.blocks.update(objectOf(id), { startAt: at('17:00'), endAt: at('18:00') }, {})
    const { talkId } = env.talks.send({ talkId: null, text: '六点散步' })
    const round = env.requests.at(-1)?.round ?? 0
    env.talks.send({ talkId, text: '撤回' })
    return { talkId, round }
  }

  it('回了话、交了预览、没有结果、按了停：都还问要不要撤，选了就撤', () => {
    const ends: Array<(talkId: string, round: number) => void> = [
      (talkId, round) => { env.talks.agentDone(talkId, round, '好的。') },
      (talkId, round) => { env.talks.submitPreview(talkId, round, LATER) },
      (talkId, round) => { env.talks.agentFailed(talkId, round, { code: 'daybook/talk/no-response' }) },
      (talkId) => { env.talks.stop({ talkId }) },
    ]
    for (const end of ends) {
      const { talkId, round } = waiting()
      end(talkId, round)
      expect(env.get(talkId)).toMatchObject({ busy: null, question: { kind: 'undo', refused: [{ reason: 'moved' }] } })
      env.talks.send({ talkId, text: '撤' })
      expect(env.blocks()).toEqual([])
    }
  })

  it('它自己要问的收着，答完接着问；没答之前不写', () => {
    const { talkId, round } = waiting()
    env.talks.submitPreview(talkId, round, LATER)
    env.talks.choose({ talkId, optionId: 'b' })
    expect(env.get(talkId).question).toMatchObject({ kind: 'duration', items: [1] })
    expect(env.blocks()).toEqual(['17:00-18:00 改图'])

    env.talks.edit({ talkId, n: 1, patch: { minutes: 30 } })
    env.talks.send({ talkId, text: '第 1 条改到七点，其他可以' })
    const next = env.requests.at(-1)?.round ?? 0
    env.talks.send({ talkId, text: '撤回' })
    expect(env.talks.submitPreview(talkId, next, { approved: true, items: [routine(1, '散步', '19:00', '19:30')] }).outcome).toBe('shown')
    expect(env.get(talkId).question?.kind).toBe('undo')
    expect(env.blocks()).toEqual(['17:00-18:00 改图'])
  })
})

describe('按钮和收个尾的撤回也先比一遍', () => {
  it('开始专注：刚点就撤直接撤；记了一段、停过、结束了就先说', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const started = (): { talkId: string; offerId: string } => {
      const t = env.fresh('开始写引言', { offers: [{ do: 'start_focus', taskId: task }] })
      const key = { talkId: t.id, offerId: t.offers[0]?.id ?? '' }
      env.talks.offer(key)
      return key
    }
    expect(env.talks.undo(started()).refused).toEqual([])
    expect(env.s.sessions.current()).toBeNull()

    const key = started()
    env.clock.now += 5 * MINUTE
    env.s.sessions.heartbeat()
    expect(env.talks.undo(key).refused).toEqual([{ n: 0, title: '写引言', reason: 'focused' }])
    const id = env.s.sessions.current()?.session.id ?? ''
    env.s.sessions.end({ id })
    expect(env.talks.undo(key).refused).toMatchObject([{ reason: 'focused' }])
    expect(env.s.sessions.range({ from: at('00:00'), to: at('23:59') })).toHaveLength(1)
    // 打字说「撤回」走同一条路
    const { talkId } = env.talks.send({ talkId: null, text: '撤回' })
    expect(env.get(talkId).question).toMatchObject({ kind: 'undo', refused: [{ reason: 'focused' }] })
    env.talks.undo({ ...key, force: true })
    expect(env.s.sessions.range({ from: at('00:00'), to: at('23:59') })).toEqual([])
    expect(env.get(key.talkId).offers[0]?.done).toBe(false)
  })

  it('明天再排、完成了：后来改过的先说，截止也不会被旧值盖掉', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: TODAY, dueTime: '11:00' }).id
    place(task, '10:00', '11:00')
    const itemId = `block:${task}`
    env.talks.wrap({ date: TODAY, itemId, action: 'tomorrow' })
    expect(env.s.tasks.find(task)).toMatchObject({ dueDate: TOMORROW, dueTime: '11:00' })
    const made = env.s.blocks.range({ from: at('00:00', TOMORROW), to: at('23:59', TOMORROW) }).blocks[0]?.block.id ?? ''
    env.s.blocks.update(made, { startAt: at('14:00', TOMORROW), endAt: at('17:00', TOMORROW), note: '用户写的备注' }, {})
    const day = env.talks.wrap({ date: TODAY, itemId, action: 'undo' })
    expect(day.refused).toEqual([
      { n: 0, title: '写引言', reason: 'moved', startAt: at('14:00', TOMORROW), endAt: at('17:00', TOMORROW) }, { n: 0, title: '写引言', reason: 'edited' },
    ])
    expect(day.wrap.done).toHaveLength(1)
    // 块自己删了，截止是后来改的：还是先说
    env.s.blocks.remove({ id: made })
    env.s.tasks.update({ id: task, dueDate: '2027-01-08', dueTime: null })
    expect(env.talks.wrap({ date: TODAY, itemId, action: 'undo' }).refused).toMatchObject([{ reason: 'edited' }])
    expect(env.talks.wrap({ date: TODAY, itemId, action: 'undo', force: true }).refused).toBeUndefined()
    expect(env.s.tasks.find(task)).toMatchObject({ dueDate: TODAY, dueTime: '11:00' })

    env.talks.wrap({ date: TODAY, itemId, action: 'done' })
    env.s.tasks.setStatus({ id: task, status: 'doing' })
    expect(env.talks.wrap({ date: TODAY, itemId, action: 'undo' }).refused).toMatchObject([{ reason: 'status' }])
  })
})

describe('只撤一条', () => {
  it('改已有任务的那一条：同一个任务还排着别的块，也真的还原', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: TOMORROW }).id
    const id = wrote({ n: 1, kind: 'edit_task', taskId: task, dueDate: '2026-12-25' }, slot(2, 'task_block', '', '10:00', '11:00', { taskId: task }, TOMORROW))
    const n = env.get(id).results.find(x => x.kind === 'edit_task')?.n ?? 0
    expect(env.talks.undo({ talkId: id, n }).undone).toEqual([n])
    expect(env.s.tasks.find(task)?.dueDate).toBe(TOMORROW)
    expect(env.blocks(TOMORROW)).toEqual(['10:00-11:00 写引言'])
  })

  it('改状态的那一条：同一段里还挪了它的块，也真的还原', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const id = wrote({ n: 1, kind: 'status', taskId: task, status: 'done' }, slot(2, 'move', '', '10:00', undefined, { blockId: place(task, '16:00', '17:00') }, TOMORROW))
    const n = env.get(id).results.find(x => x.kind === 'status')?.n ?? 0
    env.talks.undo({ talkId: id, n })
    expect(env.s.tasks.find(task)?.status).toBe('todo')
  })

  it('撤早写的那条，后写的那条改的值还在；再撤后一条，回到最早的值', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: '2026-12-31' }).id
    const { id } = env.fresh('……', { items: [slot(1, 'task_block', '', '16:00', '17:00', { taskId: task, dueDate: TOMORROW }), { n: 2, kind: 'edit_task', taskId: task, dueDate: '2026-12-25' }] })
    env.talks.write({ talkId: id, only: [2] })
    env.talks.reopen({ talkId: id, n: 1 })
    env.talks.write({ talkId: id })
    env.talks.undo({ talkId: id, n: 2 })
    expect(env.s.tasks.find(task)?.dueDate).toBe(TOMORROW)
    env.talks.undo({ talkId: id, n: 1 })
    expect(env.s.tasks.find(task)?.dueDate).toBe('2026-12-31')
  })

  it('任务因为排了两段而重开，撤其中一段：另一段还排着，任务还是没完成', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    env.s.tasks.setStatus({ id: task, status: 'done' })
    const id = wrote(slot(1, 'task_block', '', '16:00', '17:00', { taskId: task }), slot(2, 'task_block', '', '18:00', '19:00', { taskId: task }))
    env.talks.undo({ talkId: id, n: 1 })
    expect(env.s.tasks.find(task)?.status).toBe('todo')
    env.talks.undo({ talkId: id, n: 2 })
    expect(env.s.tasks.find(task)?.status).toBe('done')
  })
})

describe('建任务的那一条单独撤：任务还有别的条目在用', () => {
  it('记在它上面的专注是同一段里写的：任务交给那一条，专注还在；再撤那一条才删任务', () => {
    const id = wrote(block(1, '写引言', '14:00', '15:00'), slot(2, 'focus', '写引言', '15:00', '16:00'))
    const task = env.task('写引言')?.id ?? ''
    env.say('第 2 条记在写引言这个任务上', { items: [slot(2, 'focus', '', '15:00', '16:00', { taskId: task })] })
    env.clock.now = at('16:10')
    env.talks.write({ talkId: id })
    env.fresh('换个话题', '嗯')
    expect(env.talks.undo({ talkId: id, n: 1 })).toMatchObject({ undone: [1], refused: [] })
    expect(env.blocks()).toEqual([])
    expect(sessions()).toBe(1)
    expect(env.get(id).results[1]).toMatchObject({ n: 2, undone: false, later: [] })
    expect(env.talks.undo({ talkId: id, n: 2 })).toMatchObject({ undone: [2], refused: [] })
    expect(env.task('写引言')).toBeUndefined()
    expect(sessions()).toBe(0)
  })

  it('另一段的块已经被用户删了：没人接手，任务一起撤掉，不会空挂着', () => {
    const id = wrote(block(1, '写引言', '17:00', '18:00'), slot(2, 'task_block', '', '19:00', '20:00', { sameTaskAs: 1 }))
    env.fresh('换个话题', '嗯')
    env.s.blocks.remove({ id: objectOf(id, 2) })
    expect(env.talks.undo({ talkId: id, n: 1 })).toMatchObject({ undone: [1], refused: [] })
    expect(env.task('写引言')).toBeUndefined()
  })
})

describe('日常块只还原改过的那一样', () => {
  const made = (title: string): string =>
    env.s.blocks.create({ kind: 'routine', taskId: null, projectId: env.project.life, title, startAt: at('18:00', TOMORROW), endAt: at('19:00', TOMORROW), note: '' }).id
  const edit = (blockId: string, changes: Record<string, unknown>, n = 1): Record<string, unknown> => ({ n, kind: 'edit_routine', blockId, ...changes })

  it('对话只换了项目，标题是用户后来改的：仍然撤回也只还原项目', () => {
    const id = made('午饭')
    const talkId = wrote(edit(id, { projectId: env.project.paper }))
    env.s.blocks.update(id, { title: '和同事吃午饭，聊选题' }, {})
    expect(insist({ talkId }).undone).toEqual([1])
    expect(env.s.blocks.find(id)).toMatchObject({ title: '和同事吃午饭，聊选题', projectId: env.project.life })
  })

  it('同一段里两条各改一样：只撤换项目那条，项目真的还原，标题不动', () => {
    const id = made('晚饭')
    const talkId = wrote(edit(id, { projectId: env.project.paper }), edit(id, { title: '聚餐' }, 2))
    expect(env.talks.undo({ talkId, n: 1 }).undone).toEqual([1])
    expect(env.s.blocks.find(id)).toMatchObject({ title: '聚餐', projectId: env.project.life })
  })

  it('换项目、手动改名、对话里再改名并回来，整段撤：标题回到用户改的那个', () => {
    const id = made('晚饭')
    const talkId = wrote(edit(id, { projectId: env.project.paper }))
    env.s.blocks.update(id, { title: '和同事吃晚饭' }, {})
    const child = env.fresh('改成聚餐', { items: [edit(id, { title: '聚餐' })] })
    env.talks.write({ talkId: child.id })
    expect(env.get(child.id).mergedInto).toBe(talkId)
    env.fresh('换个话题', '嗯')
    insist({ talkId })
    expect(env.s.blocks.find(id)).toMatchObject({ title: '和同事吃晚饭', projectId: env.project.life })
  })
})

describe('分几次写的，照写的先后倒着撤', () => {
  it('先写第 2 条、再写第 1 条，都改同一个截止：整段撤回回到最早的值', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: '2026-12-31' }).id
    const before = env.everything()
    const { id } = env.fresh('……', { items: [slot(1, 'task_block', '', '16:00', '17:00', { taskId: task, dueDate: TOMORROW }), { n: 2, kind: 'edit_task', taskId: task, dueDate: '2026-12-25' }] })
    env.talks.write({ talkId: id, only: [2] })
    env.talks.reopen({ talkId: id, n: 1 })
    env.talks.write({ talkId: id })
    env.talks.undo({ talkId: id })
    expect(env.everything()).toBe(before)
  })

  it('并回来的修改又改了同一个截止：整段撤回也回到最早的值', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: TODAY, dueTime: '17:00' }).id
    const blockId = place(task, '16:00', '17:00')
    const before = env.everything()
    const id = wrote(slot(1, 'move', '', '18:00', undefined, { blockId }), { n: 2, kind: 'edit_task', taskId: task, dueDate: TODAY, dueTime: '20:00' })
    const child = env.fresh('再往后挪', { items: [slot(1, 'move', '', '19:00', undefined, { blockId })] })
    env.talks.write({ talkId: child.id })
    expect(env.get(id).changedCount).toBe(1)
    env.fresh('换个话题', '嗯')
    env.talks.undo({ talkId: id })
    expect(env.everything()).toBe(before)
  })
})

describe('撤不了的单独留下，其余照撤', () => {
  it('规则文件又加过一行：只改回写进去的那处，加的那行还在', () => {
    const before = env.files.get('AGENTS.md') ?? ''
    const id = wrote(RULE, block(2, '改图', '16:00', '17:00'))
    env.files.set('AGENTS.md', `${env.files.get('AGENTS.md') ?? ''}\n自己加一行\n`)
    expect(reasons(id)).toEqual(['rule-changed'])
    const out = env.talks.undo({ talkId: id, force: true })
    expect(out).toMatchObject({ reopened: true })
    expect(out.undone.toSorted()).toEqual([1, 2])
    expect(env.files.get('AGENTS.md')).toBe(`${before}\n自己加一行\n`)
    expect(env.blocks()).toEqual([])
  })

  it('写进去的那处也被改掉了：文件不动、说明撤不了，别的照撤', () => {
    const id = wrote(RULE, block(2, '改图', '16:00', '17:00'))
    const n = env.get(id).results.find(x => x.kind === 'rule')?.n ?? 0
    env.files.set('AGENTS.md', '全改了')
    const out = insist({ talkId: id })
    expect(out).toMatchObject({ reopened: false, failed: [{ n, title: 'AGENTS.md', error: { code: 'daybook/rules/changed' } }] })
    expect(out.undone).toHaveLength(1)
    expect(env.files.get('AGENTS.md')).toBe('全改了')
    expect(env.blocks()).toEqual([])
    expect(env.get(id)).toMatchObject({ state: 'written' })
    expect(env.get(id).results.map(x => [x.kind, x.undone]).sort()).toEqual([['rule', false], ['task_block', true]])
    // 只剩这一条：直接报错
    expectError(() => insist({ talkId: id }), 'daybook/rules/changed')
  })

  it('任务换了项目之后有了想法、换不回去：别的条目照撤；打字撤回时说一声', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const id = wrote({ n: 1, kind: 'edit_task', taskId: task, projectId: env.project.paper }, slot(2, 'task_block', '收衣服', '20:00', '21:00'))
    env.s.entries.create({ body: '一条想法', target: { kind: 'task', id: task } })
    const { talkId } = env.talks.send({ talkId: null, text: '撤回' })
    expect(env.get(talkId).messages.at(-1)?.notice).toEqual({ kind: 'undo-left' })
    expect(env.blocks()).toEqual([])
    expect(env.s.tasks.find(task)?.projectId).toBe(env.project.paper)
    expect(env.get(id).results.map(x => x.undone).sort()).toEqual([false, true])
  })

  it('规则文件没了、换了文件夹：下一段照样写，上一段别的条目照样撤', () => {
    const id = wrote(RULE, block(2, '改图', '16:00', '17:00'))
    env.files.delete('AGENTS.md')
    wrote(routine(1, '洗衣服', '17:00', '18:00'))
    expect(env.blocks()).toEqual(['16:00-17:00 改图', '17:00-18:00 洗衣服'])
    expect(reasons(id)).toEqual(['rule-changed'])
    expect(env.talks.undo({ talkId: id, force: true }).failed).toMatchObject([{ title: 'AGENTS.md' }])
    expect(env.blocks()).toEqual(['17:00-18:00 洗衣服'])
  })

  it('撤完存不下来：已经改回去的规则文件放回原样', () => {
    const id = wrote(RULE)
    const after = env.files.get('AGENTS.md')
    env.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON talks BEGIN SELECT RAISE(ABORT, 'disk'); END")
    expect(() => env.talks.undo({ talkId: id })).toThrow()
    env.db.exec('DROP TRIGGER broken')
    expect(env.files.get('AGENTS.md')).toBe(after)
    expect(env.get(id).results[0]?.undone).toBe(false)
  })
})
