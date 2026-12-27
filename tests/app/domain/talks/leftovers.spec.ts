// 真实模型试跑（Dev-Docs/V0.1.9/reference/model-trial.md 第 A 节）和之后的审查里翻出来的几类：
// 去不掉的截止、和现在一样的改动、写在说明里的问话、没写成的「只写 1」。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TalkPreviewResult } from '../../../../src/app/main/domain/talks/index.ts'
import { MINUTE } from '../helpers.ts'
import { at, block, createTalkEnv, now, rows, slot as slotOn, type TalkEnv } from './helpers.ts'

const TOMORROW = '2026-12-24'
let env: TalkEnv
const tomorrow = (n: number, title: string, start: string, end?: string, extra?: Record<string, unknown>) =>
  block(n, title, start, end, extra, TOMORROW)

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

/** 说一句，把模型交的参数直接交上去，拿回给模型的结果。 */
function submit(text: string, args: Record<string, unknown>): TalkPreviewResult {
  const { talkId } = env.talks.send({ talkId: env.current().id, text })
  const request = env.requests.at(-1)!
  const result = env.talks.submitPreview(talkId, request.round, args)
  env.talks.agentDone(talkId, request.round, '')
  return result
}

describe('截止说了不要改', () => {
  it('晚于原来的截止也不再问：第一句就说的、说过新截止又收回的、手填过的、正问着的时候', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    const slot = tomorrow(1, '', '15:00', '16:00', { taskId: id })
    expect(env.say('明天三点到四点画总图，截止不用动', { items: [{ ...slot, dueDate: null }] }).question).toBeNull()

    env.fresh('明天三点到四点画总图，截止周五', { items: [{ ...slot, dueDate: '2026-12-25' }] })
    expect(env.say('截止不要改了', { items: [{ ...slot, dueDate: null }] }).question).toBeNull()

    expect(env.fresh('明天三点到四点画总图', { items: [slot] }).question?.kind).toBe('late')
    let t = env.say('截止维持原样，备注写带草稿', { items: [{ ...slot, note: '带草稿', dueDate: null }] })
    expect(t.question).toBeNull()
    env.talks.edit({ talkId: t.id, n: 1, patch: { due: { date: '2026-12-30', time: null } } })
    env.clock.now += MINUTE
    t = env.say('截止不要改了', { items: [{ ...slot, dueDate: null }] })
    expect(t.question).toBeNull()
    env.say('确认')
    expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-23')
  })

  it('挪时间块会带着截止一起挪时：dueDate null 不跟着，另加一条写回原来的截止也行', () => {
    for (const extra of [{ dueDate: null }, null]) {
      const { id } = env.s.tasks.create({ title: '开选题会', dueDate: TOMORROW, dueTime: '15:00' })
      const blockId = env.s.blocks.create({ kind: 'task', taskId: id, title: '', startAt: at('14:00', TOMORROW), endAt: at('15:00', TOMORROW), note: '' }).id
      const move = { n: 1, kind: 'move', blockId, start: '2026-12-27T14:00', ...extra }
      const items = extra === null ? [move, { n: 2, kind: 'edit_task', taskId: id, dueDate: TOMORROW, dueTime: '15:00' }] : [move]
      const t = env.fresh('挪到周日下午两点，截止还是周四三点', { items })
      // 写回的就是现在的值：不用留一条，记住别跟着挪就行
      expect(now(t).items).toHaveLength(1)
      expect(t.question).toBeNull()
      env.say('写入')
      expect(env.s.tasks.find(id)).toMatchObject({ dueDate: TOMORROW, dueTime: '15:00' })
      expect(env.s.blocks.find(blockId)?.startAt).toBe(at('14:00', '2026-12-27'))
      env.s.blocks.remove({ id: blockId })
    }
  })

  it('手去掉的截止不会跟着编号跑到另一个任务上', () => {
    const a = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' }).id
    const b = env.s.tasks.create({ title: '跑对比实验', dueDate: '2026-12-30' }).id
    const t = env.say('明天三点到四点画总图', { items: [tomorrow(1, '', '15:00', '16:00', { taskId: a })] })
    env.talks.edit({ talkId: t.id, n: 1, patch: { due: null } })
    env.clock.now += MINUTE
    env.say('第 1 条换成跑对比实验', { items: [tomorrow(1, '', '15:00', '16:00', { taskId: b })] })
    env.say('确认')
    expect([env.s.tasks.find(a)?.dueDate, env.s.tasks.find(b)?.dueDate]).toEqual(['2026-12-26', '2026-12-30'])
  })

  it('同一个任务的两段分两次答应「一起改」：取最晚的，不会问个没完', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    const [first, second] = [tomorrow(1, '', '15:00', '16:00', { taskId: id }), tomorrow(2, '', '17:00', '18:00', { taskId: id })]
    env.say('明天三点到四点画总图', { items: [first] })
    env.say('可以')
    expect(env.say('再加五点到六点', { items: [{ ...first, dueDate: TOMORROW, dueTime: '16:00' }, second] }).question).toMatchObject({ kind: 'late', items: [2] })
    expect(env.say('可以').question).toBeNull()
    expect(env.say('可以').state).toBe('written')
    expect(env.s.tasks.find(id)).toMatchObject({ dueDate: TOMORROW, dueTime: '18:00' })
  })

  it('sameTaskAs 指着已有任务的一段：在这一段上手改的截止还在', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' })
    const items = [tomorrow(1, '', '15:00', '16:00', { taskId: id }), tomorrow(2, '', '17:00', '18:00', { sameTaskAs: 1 })]
    let t = env.say('明天三点到四点、五点到六点画总图', { items })
    env.talks.edit({ talkId: t.id, n: 2, patch: { due: { date: '2026-12-30', time: null } } })
    env.clock.now += MINUTE
    t = env.say('第 1 条备注带草稿', { items: [{ ...items[0], note: '带草稿' }, items[1]] })
    expect(now(t).items[1]?.due).toEqual({ date: '2026-12-30', time: null })
  })

  it('用户自己要改截止，其他可以：直接写，不当成日历在别处变了', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' })
    const items = [tomorrow(1, '', '15:00', '16:00', { taskId: id }), tomorrow(2, '写摘要', '16:00', '17:00')]
    env.say('明天三点到四点画总图；四点到五点写摘要', { items })
    expect(submit('第 1 条截止改到周五，其他可以', { items: [{ ...items[0], dueDate: '2026-12-25' }, items[1]], approved: true }).outcome).toBe('written')
    expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-25')
  })
})

describe('和现在一样的改动', () => {
  const nap = () => env.s.blocks.create({ kind: 'routine', taskId: null, title: '睡觉', startAt: at('14:00', TOMORROW), endAt: at('15:00', TOMORROW), note: '' }).id

  it('改回原来的样子：那一条从预览里去掉，别的照常；一条不剩就等于算了，不会还写进去', () => {
    const blockId = nap()
    const other = tomorrow(1, '改图', '16:00', '17:00')
    const rename = { n: 2, kind: 'edit_routine', blockId, title: '午休' }
    env.say('明天的睡觉改成午休，四点到五点改图', { items: [other, rename] })
    const result = submit('标题还是叫睡觉吧', { items: [other, { ...rename, title: '睡觉' }] })
    expect(result).toMatchObject({ outcome: 'shown', notes: ['Item 2 was left out: it changes nothing.'] })
    expect(rows(env.current())).toEqual(['1 task_block 16:00-17:00 改图'])
    expect(now(env.current()).removed).toMatchObject([{ n: 2 }])
    // 又要回来：还是第 2 条
    env.clock.now += MINUTE
    env.say('第 2 条还是叫午休', { items: [other, rename] })
    expect(now(env.current()).items.map(x => [x.n, x.title])).toEqual([[1, '改图'], [2, '午休']])

    env.fresh('明天的睡觉改成午休', { items: [rename] })
    submit('标题还是叫睡觉吧', { items: [{ ...rename, title: '睡觉' }] })
    expect(env.current()).toMatchObject({ live: false, state: 'dropped' })
    expect(env.s.blocks.find(blockId)?.title).toBe('睡觉')
  })

  it('第一版就全和现在一样：不出预览，让它直接说；混着别的就只去掉那一条', () => {
    const blockId = nap()
    const same = { n: 1, kind: 'edit_routine', blockId, title: '睡觉' }
    const request = env.talks.send({ talkId: null, text: '把睡觉改名叫睡觉' })
    expect(env.talks.submitPreview(request.talkId, env.requests.at(-1)!.round, { items: [same] })).toMatchObject({ outcome: 'invalid', errors: [expect.stringContaining('tell the user')] })
    env.talks.agentDone(request.talkId, env.requests.at(-1)!.round, '它现在就叫睡觉。')
    expect(env.get(request.talkId).messages.at(-1)?.text).toBe('它现在就叫睡觉。')
    expect(rows(env.fresh('睡觉还叫睡觉，四点到五点改图', { items: [same, tomorrow(2, '改图', '16:00', '17:00')] }))).toEqual(['1 task_block 16:00-17:00 改图'])
  })

  it('等它回话时用户手改过这一条：留着用户改的', () => {
    const { id } = env.s.tasks.create({ title: '交表', dueDate: '2026-12-25' })
    const edit = { n: 1, kind: 'edit_task', taskId: id, dueDate: '2026-12-30' }
    env.say('交表截止改到 30 号', { items: [edit] })
    const { talkId } = env.talks.send({ talkId: env.current().id, text: '还是 25 号' })
    env.clock.now += MINUTE
    env.talks.edit({ talkId, n: 1, patch: { due: { date: '2026-12-28', time: null } } })
    const { round } = env.requests.at(-1)!
    expect(env.talks.submitPreview(talkId, round, { items: [{ ...edit, dueDate: '2026-12-25' }] }).outcome).toBe('shown')
    env.talks.agentDone(talkId, round, '')
    env.say('写入')
    expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-28')
  })
})

describe('写在说明里的问话', () => {
  const two = [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00', '17:00')]
  const asking = [{ text: '第 2 条没填项目，要不要放到综述论文？', items: [2] }]
  const titles = () => env.s.blocks.range({ from: at('00:00', TOMORROW), to: at('24:00', TOMORROW) }).blocks.map(x => x.taskTitle)

  it('「写入」「确认」「只写 1」说的只能是预览，照办；「可以」交给它', () => {
    env.say('……', { items: two, remarks: asking })
    expect(env.say('只写 1').notWritten).toEqual([2])
    expect(titles()).toEqual(['改图'])
    for (const text of ['写入', '确认', '写入 2 条', '就这样吧']) expect(env.fresh('……', { items: two, remarks: asking }) && env.say(text).state, text).toBe('written')
    for (const text of ['可以', '好的', '行', 'ok']) {
      env.fresh('……', { items: two, remarks: asking })
      expect(env.say(text, { approved: true }), text).toMatchObject({ live: true, results: [] })
      // 它没再问别的，这时的「可以」就是确认
      expect(env.say(text).state, text).toBe('written')
    }
  })

  it('中间答过程序的问题、反悔过、它把同一句照抄回来：没答的那句仍算问着，答过的不算', () => {
    const meeting = { n: 1, kind: 'task_block', title: '组会', start: '2026-12-28T09:00' }
    const remarks = [{ text: '不能设重复，后面几周要不要也一起建好？', items: [1] }]
    env.say('每周一九点组会', { items: [meeting], remarks })
    env.say('一小时')
    const whole = { ...meeting, end: '2026-12-28T10:00' }
    expect(env.say('可以', { items: [whole], remarks, approved: true })).toMatchObject({ live: true, results: [] })
    expect(env.say('可以').state).toBe('written')

    env.fresh('……', { items: two, remarks: asking })
    env.say('算了')
    env.talks.reopen({ talkId: env.current().id })
    const asked = env.requests.length
    env.say('可以', { approved: true })
    expect(env.requests).toHaveLength(asked + 1)
    expect(titles()).toEqual([])
  })

  it('说到的那条手改过、那句收起来了，网址和引用的标题里有问号：都不算问着', () => {
    env.say('……', { items: two, remarks: asking })
    env.talks.edit({ talkId: env.current().id, n: 2, patch: { projectId: env.project.paper } })
    expect(env.say('可以').state).toBe('written')
    for (const text of ['链接 https://a.com/p?id=3 写进了说明。', '「为什么要写综述？」没有合适的项目，没填。', '没填项目。']) {
      env.fresh('……', { items: two, remarks: [{ text }] })
      expect(env.say('可以').state, text).toBe('written')
    }
  })

  it('它用 question 问着时：明说写入的照办；「只写 1」它转达了同意也只留第 1 条', () => {
    const question = { text: '放到哪个项目？', options: [{ label: '综述论文' }, { label: '标注工具' }] }
    env.say('……', { items: two, question })
    expect(env.say('只写第 1 条')).toMatchObject({ notWritten: [2] })
    env.fresh('……', { items: two, question })
    expect(env.say('写入').state).toBe('written')
    // 连着别的话一起说，程序听不全，交给它；没写成的话，没选的收起来
    env.fresh('……', { items: two, question })
    const result = submit('第 1 条改到五点，只写第 1 条', { items: [tomorrow(1, '改图', '17:00', '18:00'), two[1]], approved: true, only: [1] })
    expect(result).toMatchObject({ outcome: 'shown', items: [{ n: 1 }], notes: [expect.stringContaining('Not written')] })
    expect(now(env.current()).removed).toMatchObject([{ n: 2 }])
    const before = titles().length
    env.say('可以')
    expect(titles()).toHaveLength(before + 1)
  })
})

describe('只写哪几条', () => {
  const two = [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00', '17:00')]
  const titles = () => env.s.blocks.range({ from: at('00:00', TOMORROW), to: at('24:00', TOMORROW) }).blocks.map(x => x.taskTitle ?? x.block.title)

  it('没写成时没选的先收起来：日历变了、触发截止提问、改后缺时长；写完还能重新提出来', () => {
    env.say('……', { items: two })
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '吃饭', startAt: at('15:30', TOMORROW), endAt: at('15:45', TOMORROW), note: '' })
    let t = env.say('只写第 1 条')
    expect(t).toMatchObject({ live: true, results: [] })
    expect(now(t)).toMatchObject({ items: [{ n: 1 }], removed: [{ n: 2 }], differs: [{ n: 1, reason: 'overlap' }] })
    t = env.say('可以')
    expect(t.notWritten).toEqual([2])
    expect(titles()).toEqual(['改图', '吃饭'])
    expect(now(env.talks.reopen({ talkId: t.id, n: 2 })).items).toMatchObject([{ n: 2, title: '写摘要' }])

    env.fresh('……', { items: [tomorrow(1, '画流程图', '19:00', '20:00'), tomorrow(2, '回邮件', '21:00', '22:00')] })
    submit('第 1 条改到八点，只写第 1 条', { items: [tomorrow(1, '画流程图', '20:00'), tomorrow(2, '回邮件', '21:00', '22:00')], approved: true, only: [1] })
    expect(env.current().question).toMatchObject({ kind: 'duration', items: [1] })
    env.say('半小时')
    env.say('可以')
    expect(titles()).toEqual(['改图', '吃饭', '画流程图'])
  })

  it('没选的那条缺时长、有问题：不拦着选了的那条', () => {
    env.say('……', { items: two })
    const items = [tomorrow(1, '改流程图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00')]
    expect(submit('第 1 条标题改成改流程图，只写第 1 条', { items, approved: true, only: [1] }).outcome).toBe('written')
    expect(env.current().notWritten).toEqual([2])
    expect(titles()).toEqual(['改流程图'])
  })

  it('后来补的一句作废前面的「只写」；模型漏改了点名的那条，照样提醒它', () => {
    env.say('……', { items: two })
    const { id } = env.current()
    env.talks.send({ talkId: id, text: '第 1 条标题改成画图，只写第 1 条' })
    env.talks.send({ talkId: id, text: '第 2 条也写' })
    const { round } = env.requests.at(-1)!
    env.talks.submitPreview(id, round, { items: [tomorrow(1, '画图', '15:00', '16:00'), two[1]], approved: true })
    env.talks.agentDone(id, round, '')
    expect(now(env.current()).items).toHaveLength(2)

    env.fresh('……', { items: two })
    expect(submit('第 1 条改到五点，只写第 1 条', { approved: true, only: [1] })).toMatchObject({ outcome: 'shown', again: true, notes: [expect.stringContaining('Not written yet')] })
  })

  it('换个说法排除的（「第 2 条先不写」），它也说只写第 1 条：收起点过名的', () => {
    env.say('……', { items: two })
    submit('第 1 条改到五点，第 2 条先不写', { items: [tomorrow(1, '改图', '17:00', '18:00'), two[1]], approved: true, only: [1] })
    env.say('可以')
    expect(titles()).toEqual(['改图'])
  })
})

describe('同意说的是哪一句', () => {
  const one = [tomorrow(1, '改图', '15:00', '16:00')]
  const asking = [{ text: '后面几天要不要也排上？', items: [1] }]

  it('「好的，可以」和「可以」一样，答的是说明里的问话', () => {
    for (const text of ['好的，可以', '是的，可以', '可以，没问题', '要，好的']) {
      env.fresh('……', { items: one, remarks: asking })
      expect(submit(text, { approved: true }).outcome, text).toBe('shown')
    }
  })

  it('问着截止时说「写入」：照眼前的写，截止不动；「可以」才是答应', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    expect(env.say('明天三点到四点画总图', { items: [tomorrow(1, '', '15:00', '16:00', { taskId: id })] }).question?.kind).toBe('late')
    expect(env.say('确认写入').state).toBe('written')
    expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-23')
  })

  it('只问了一句、收尾时又问：「写入」照写；只问「要写入吗」的，「可以」就是确认', () => {
    env.say('……', { items: one })
    env.say('放哪个项目好', { question: { text: '放到哪个项目？' } })
    expect(env.say('写入').state).toBe('written')
    const finish = (tail: string) => {
      env.fresh('……', { items: one })
      const { talkId } = env.talks.send({ talkId: env.current().id, text: '推迟半小时' })
      const { round } = env.requests.at(-1)!
      env.talks.submitPreview(talkId, round, { items: [tomorrow(1, '改图', '15:30', '16:30')] })
      env.talks.agentDone(talkId, round, tail)
    }
    finish('改好了，要写入吗？')
    expect(env.say('可以').state).toBe('written')
    finish('改好了，后面几天也这样吗？')
    expect(env.say('可以', { approved: true })).toMatchObject({ live: true, results: [] })
  })

  it('用户说了别的、它把没答的那句照抄回来：还算问着', () => {
    env.say('……', { items: one, remarks: asking })
    env.say('第 1 条改到五点', { items: [tomorrow(1, '改图', '17:00', '18:00')], remarks: asking })
    expect(env.say('可以', { approved: true })).toMatchObject({ live: true, results: [] })
  })
})

describe('编号和分组', () => {
  it('第一版按时间重排之后，组名不会撞上：两个任务还是两个', () => {
    env.say('写摘要（周六截止），还有明天三点到四点改图', { items: [{ n: 1, kind: 'task', title: '写摘要', dueDate: '2026-12-26' }, tomorrow(2, '改图', '15:00', '16:00')] })
    env.say('写摘要放到四点到五点', { items: [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00', '17:00', { dueDate: '2026-12-26' })] })
    expect(now(env.current()).items[1]?.sameAs).toBeUndefined()
    env.say('写入')
    expect(env.blocks(TOMORROW)).toEqual(['15:00-16:00 改图', '16:00-17:00 写摘要'])
    expect(env.task('写摘要')?.dueDate).toBe('2026-12-26')
  })

  it('它按时间重排了编号：没变的拿回原来的号，手选的项目不会跑到别的条目上', () => {
    env.say('……', { items: [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00', '17:00')] })
    env.talks.edit({ talkId: env.current().id, n: 1, patch: { projectId: env.project.paper } })
    env.clock.now += MINUTE
    const t = env.say('第 1 条挪到五点', { items: [tomorrow(1, '写摘要', '16:00', '17:00'), tomorrow(2, '改图', '17:00', '18:00', { projectId: env.project.paper })] })
    expect(now(t).items.map(x => [x.n, x.title, x.project?.id ?? null])).toEqual([[1, '改图', env.project.paper], [2, '写摘要', null]])
  })

  it('同一个新任务去掉一段又说要回来：还是一个任务', () => {
    env.say('……', { items: [tomorrow(1, '写综述', '16:00', '17:00'), tomorrow(2, '', '20:00', '21:00', { sameTaskAs: 1 })] })
    env.talks.remove({ talkId: env.current().id, n: 1 })
    env.say('第 1 条还是要', { items: [tomorrow(1, '写综述', '16:00', '17:00'), tomorrow(2, '写综述', '20:00', '21:00')] })
    env.say('写入')
    expect(env.s.tasks.list({}).filter(x => x.task.title === '写综述')).toHaveLength(1)
  })
})

describe('截止：只说了这一句，和同一份预览里别的条目', () => {
  it('正问着时只说「截止不用动」：记住，不再问，写入不改', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    const slot = tomorrow(1, '', '15:00', '16:00', { taskId: id })
    env.say('明天三点到四点画总图', { items: [slot] })
    expect(env.say('截止不用动', { items: [{ ...slot, dueDate: null }] }).question).toBeNull()
    env.say('可以')
    expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-23')
  })

  it('另一条明说了截止：不拿旧的来问，挪动也不再带着走；那条没了就照原来的', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: TOMORROW, dueTime: '15:00' })
    const blockId = env.s.blocks.create({ kind: 'task', taskId: id, title: '', startAt: at('14:00', TOMORROW), endAt: at('15:00', TOMORROW), note: '' }).id
    const due = { n: 1, kind: 'edit_task', taskId: id, dueDate: '2026-12-30' }
    const move = { n: 2, kind: 'move', blockId, start: '2026-12-27T14:00' }
    env.say('截止改到 30 号', { items: [due] })
    const t = env.say('挪到周日下午两点', { items: [due, move] })
    expect(t.question).toBeNull()
    expect(now(t).late).toEqual([])
    expect(now(env.say('截止还是不改了', { items: [move] })).items[0]?.due).toEqual({ date: '2026-12-27', time: '15:00' })
    env.clock.now += MINUTE
    env.say('截止还是改到 30 号', { items: [due, move] })
    env.say('写入')
    expect(env.s.tasks.find(id)).toMatchObject({ dueDate: '2026-12-30', dueTime: null })
  })
})

describe('它说的话不能没了', () => {
  it('改回原样、预览空了：按钮、说明、问题、收尾的话都留下', () => {
    const blockId = env.s.blocks.create({ kind: 'routine', taskId: null, title: '睡觉', startAt: at('14:00', TOMORROW), endAt: at('15:00', TOMORROW), note: '' }).id
    const rename = { n: 1, kind: 'edit_routine', blockId, title: '午休' }
    const back = [{ ...rename, title: '睡觉' }]
    env.say('睡觉改成午休', { items: [rename] })
    expect(submit('还是叫睡觉，把这块删了', { items: back, offers: [{ do: 'remove_block', blockId }] })).toMatchObject({ outcome: 'shown', items: [] })
    expect(env.current()).toMatchObject({ live: false, offers: [{ action: 'remove-block' }] })

    env.fresh('睡觉改成午休', { items: [rename] })
    const { talkId } = env.talks.send({ talkId: env.current().id, text: '还是叫睡觉，提醒我喝水' })
    const { round } = env.requests.at(-1)!
    env.talks.submitPreview(talkId, round, { items: back, remarks: [{ text: '做不到提醒。', items: [1] }] })
    env.talks.agentDone(talkId, round, '标题没动。')
    expect(env.current().messages.slice(-2).map(x => x.text)).toEqual(['做不到提醒。', '标题没动。'])

    env.fresh('睡觉改成午休', { items: [rename] })
    submit('还是叫睡觉，组会挪到五点', { items: back, question: { text: '哪个组会？' } })
    expect(env.current().question).toMatchObject({ kind: 'model', text: '哪个组会？' })
  })

  it('手改之后才说的那句看得见；手选过的项目说不要就不要', () => {
    const one = tomorrow(1, '改图', '15:00', '16:00')
    env.say('……', { items: [one] })
    env.talks.edit({ talkId: env.current().id, n: 1, patch: { projectId: env.project.paper } })
    env.clock.now += MINUTE
    const t = env.say('放到写论文那个项目', { items: [{ ...one, projectId: env.project.paper }], remarks: [{ text: '没有叫写论文的项目。', items: [1] }] })
    expect(now(t).remarks).toEqual([{ text: '没有叫写论文的项目。', items: [1] }])
    env.clock.now += MINUTE
    expect(now(env.say('备注写上带草稿', { items: [{ ...one, note: '带草稿' }] })).items[0]?.project?.id).toBe(env.project.paper)
    env.clock.now += MINUTE
    expect(now(env.say('这条不要项目', { items: [{ ...one, projectId: null }] })).items[0]?.project).toBeNull()
  })
})

describe('第三轮审查', () => {
  const two = [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '组会', '16:00', '17:00')]
  const titles = () => env.s.blocks.range({ from: at('00:00', TOMORROW), to: at('24:00', TOMORROW) }).blocks.map(x => x.taskTitle ?? x.block.title)
  const tick = () => {
    env.clock.now += MINUTE
  }

  it('它问着的时候：「只要第一个」「不要了」是回答，不当成只写、算了；没人问时「不要了」照旧是算了', () => {
    const question = { text: '组会后面几周建哪几次？', options: [{ label: '1 月 4 日' }, { label: '1 月 11 日' }] }
    for (const text of ['只要第一个', '先写第一个', '不要了']) {
      env.fresh('……', { items: two, question })
      expect(env.say(text, { items: two }), text).toMatchObject({ live: true, state: 'talking', results: [] })
    }
    env.fresh('……', { items: two, remarks: [{ text: '后面几周要不要也建好？' }] })
    expect(env.say('不要了', { items: two })).toMatchObject({ live: true, state: 'talking' })
    env.fresh('……', { items: two })
    expect(env.say('不要了').state).toBe('dropped')

    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    expect(env.fresh('明天画总图', { items: [tomorrow(1, '', '15:00', '16:00', { taskId: id })] }).question?.kind).toBe('late')
    expect(env.say('不要了')).toMatchObject({ live: true, question: null })
  })

  it('问着第 2 条多久时「只写第 1 条」：照写，不会卡住；经模型转达的也一样', () => {
    const items = [two[0], tomorrow(2, '回邮件', '17:00')]
    expect(env.say('……', { items }).question).toMatchObject({ kind: 'duration', items: [2] })
    expect(env.say('只写第 1 条')).toMatchObject({ notWritten: [2] })
    env.fresh('……', { items: [tomorrow(1, '画图', '19:00', '20:00'), tomorrow(2, '回邮件', '21:00')] })
    expect(submit('第 2 条先别管，只写第 1 条', { approved: true, only: [1] }).outcome).toBe('written')
    expect(titles()).toEqual(['改图', '画图'])
  })

  it('点名是要改、不是要排除：改好的那条留着', () => {
    env.say('……', { items: two })
    submit('第 1 条可以写了，第 2 条改到五点', { items: [two[0], tomorrow(2, '组会', '17:00', '18:00')], approved: true, only: [1] })
    expect(now(env.current()).items).toHaveLength(2)
  })

  it('写过一部分又算了、点了名还没到点的专注：都还能重新提出来', () => {
    env.say('……', { items: two })
    const { id } = env.say('只写第 1 条')
    env.talks.reopen({ talkId: id, n: 2 })
    expect(env.say('算了')).toMatchObject({ state: 'written', notWritten: [2] })
    expect(now(env.talks.reopen({ talkId: id, n: 2 })).items).toMatchObject([{ n: 2, title: '组会' }])

    const focus = [slotOn(1, 'focus', '回审稿意见', '09:53', '10:23'), slotOn(2, 'focus', '写引言', '14:40', '16:00'), tomorrow(3, '画图', '19:00', '20:00')]
    env.fresh('……', { items: focus })
    const t = env.say('只写 1 和 2')
    expect(t).toMatchObject({ live: true, results: [{ n: 1 }], notWritten: [3] })
    expect(now(t).items).toMatchObject([{ n: 2 }])
  })

  it('同一个任务的几段：一段带着截止走、或说了新截止，不再拿旧截止问别的段', () => {
    const { id } = env.s.tasks.create({ title: '画总图', dueDate: TOMORROW, dueTime: '15:00' })
    const blocks = ['10:00', '14:00'].map(start => env.s.blocks.create({
      kind: 'task', taskId: id, title: '', startAt: at(start, TOMORROW), endAt: at(start, TOMORROW) + 60 * MINUTE, note: '',
    }).id)
    const t = env.say('两段都挪到周日', { items: blocks.map((blockId, i) => ({ n: i + 1, kind: 'move', blockId, start: `2026-12-27T${i === 0 ? '10:00' : '14:00'}` })) })
    expect(t.question).toBeNull()
    env.say('可以')
    expect(env.s.tasks.find(id)).toMatchObject({ dueDate: '2026-12-27', dueTime: '15:00' })

    const other = env.s.tasks.create({ title: '写方法', dueDate: '2026-12-23' }).id
    const first = tomorrow(1, '', '15:00', '16:00', { taskId: other, dueDate: '2026-12-25' })
    env.fresh('明天三点到四点写方法，截止改到周五', { items: [first] })
    expect(env.say('再加五点到六点', { items: [first, tomorrow(2, '', '17:00', '18:00', { taskId: other })] }).question).toBeNull()
    env.say('可以')
    expect(env.s.tasks.find(other)?.dueDate).toBe('2026-12-25')
  })

  it('在界面上去掉、改了「改截止」那一条：时间段跟着重算', () => {
    const { id } = env.s.tasks.create({ title: '画总图', dueDate: TOMORROW, dueTime: '15:00' })
    const blockId = env.s.blocks.create({ kind: 'task', taskId: id, title: '', startAt: at('14:00', TOMORROW), endAt: at('15:00', TOMORROW), note: '' }).id
    const items = [{ n: 1, kind: 'move', blockId, start: '2026-12-27T14:00' }, { n: 2, kind: 'edit_task', taskId: id, dueDate: '2026-12-25' }]
    let t = env.say('……', { items })
    expect(now(t).late).toMatchObject([{ n: 1, due: { date: '2026-12-25' } }])
    t = env.talks.edit({ talkId: t.id, n: 2, patch: { due: { date: '2026-12-30', time: null } } })
    expect(now(t).late).toEqual([])
    t = env.talks.remove({ talkId: t.id, n: 2 })
    expect(now(t).items[0]?.due).toEqual({ date: '2026-12-27', time: '15:00' })
  })

  it('要回来的一段跟着还在的那段：手改的项目、标题不丢', () => {
    const items = [tomorrow(1, '写综述', '16:00', '17:00'), tomorrow(2, '', '20:00', '21:00', { sameTaskAs: 1 })]
    for (const back of ['界面', '说']) {
      const { id } = env.fresh('……', { items })
      env.talks.remove({ talkId: id, n: 1 })
      tick()
      env.talks.edit({ talkId: id, n: 2, patch: { projectId: env.project.paper } })
      tick()
      if (back === '界面') env.talks.restore({ talkId: id, n: 1 })
      else env.say('第 1 条还是要', { items: [items[0], tomorrow(2, '写综述', '20:00', '21:00', { projectId: env.project.paper })] })
      env.say('写入')
      expect(env.s.tasks.list({}).filter(x => x.task.title === '写综述').at(-1)?.task.projectId, back).toBe(env.project.paper)
    }
    expect(env.s.tasks.list({}).filter(x => x.task.title === '写综述')).toHaveLength(2)
  })

  it('几段首尾相接、整体推迟：编号不变；日常说了不要项目就没有项目', () => {
    const at3 = (from: number) => [0, 1, 2].map(i => tomorrow(i + 1, i === 0 ? '写综述' : '', `${from + i}:00`, `${from + i + 1}:00`, i === 0 ? {} : { sameTaskAs: 1 }))
    env.say('……', { items: at3(15) })
    const t = env.say('都往后推一小时', { items: at3(16) })
    expect(now(t)).toMatchObject({ items: [{ n: 1 }, { n: 2 }, { n: 3 }], removed: [] })

    const sleep = slotOn(1, 'routine', '睡觉', '22:00', '23:00')
    env.fresh('……', { items: [sleep] })
    expect(now(env.say('这条不要放项目', { items: [{ ...sleep, projectId: null }] })).items[0]?.project).toBeNull()
    env.say('写入')
    expect(env.s.blocks.range({ from: at('22:00'), to: at('23:00') }).blocks[0]?.projectId ?? null).toBeNull()
  })
})
