// 和内置 Agent 的一段段对话（V0.1.9 design-spec 2.1）：照原型自检 smoke.mjs 的断言改写，去掉「听懂中文」的部分，直接喂预览参数。
// 写入和撤回都到真实的临时库里核对。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readExportData, replaceAllData } from '../../../../src/app/main/domain/dataio.ts'
import { checkExportFile, makeExportFile } from '../../../../src/shared/export-format.ts'
import { createTalkHandlers, type TalkPreviewResult } from '../../../../src/app/main/domain/talks/index.ts'
import { at as atLocal, expectError, MINUTE, NEW_YORK } from '../helpers.ts'
import { at, block, createTalkEnv, hm, now, routine, rows, slot, TODAY, type TalkEnv } from './helpers.ts'

let env: TalkEnv
const TOMORROW = '2026-12-24'
const tomorrow = (n: number, title: string, start: string, end?: string, extra?: Record<string, unknown>) =>
  block(n, title, start, end, extra, TOMORROW)

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

/** 说一句交给模型，返回这一轮，由用例自己决定它什么时候、怎么答。 */
function speak(talkId: string | null, text: string) {
  const { talkId: id } = env.talks.send({ talkId, text })
  const request = env.requests.at(-1)
  if (request === undefined) throw new Error('没有交给模型')
  return { id, round: request.round, preview: (args: unknown): TalkPreviewResult => env.talks.submitPreview(id, request.round, args) }
}

function written(title: string) {
  return env.talks.origin({ objectId: env.task(title)?.id ?? '' })
}

describe('一段对话：预览、改、确认、写入', () => {
  it('记两件、改一处再写入：预览期间不写数据，改了什么标出来，写进去的就是看到的', () => {
    const before = env.everything()
    let t = env.say('13:00～14:30 优化插件的使用体验；14:00～15:00 睡觉', { items: [slot(1, 'focus', '优化插件的使用体验', '13:00', '14:30'), routine(2, '睡觉', '14:00', '15:00')] })
    expect(rows(t)).toEqual(['1 focus 13:00-14:30 优化插件的使用体验', '2 routine 14:00-15:00 睡觉'])
    expect(now(t).items[1]?.project?.id).toBe(env.project.life)
    expect(now(t).delta).toBeNull()
    t = env.say('第一个只是普通的任务，时间块即可', { items: [block(1, '优化插件的使用体验', '13:00', '14:30'), routine(2, '睡觉', '14:00', '15:00')] })
    expect(env.everything()).toBe(before)
    expect(now(t)).toMatchObject({ version: 2, delta: { changed: [1], added: [], removed: [] } })
    expect(now(t).items[0]).toMatchObject({ kind: 'task_block', done: true, changed: { kind: 'focus' } })
    // 没说截止就不设
    expect(now(t).items.map(x => x.due)).toEqual([undefined, undefined])
    expect(now(t).items[1]?.changed).toBeUndefined()
    // 重叠由程序算，写在编号大的那条下面，时段是真正重叠的那一段
    expect(now(t).overlaps).toEqual([{ n: 2, startAt: at('14:00'), endAt: at('14:30'), with: { n: 1 } }])
    // 旧的预览挂在引出它的那句话上
    expect(t.messages.map(m => m.previewVersion)).toEqual([1, 2])
    expect(t.messages.map(m => m.addedItems)).toEqual([true, undefined])

    // 手改后重叠消失，标「你改的」和旧值
    t = env.talks.edit({ talkId: t.id, n: 2, patch: { startAt: at('14:30'), endAt: at('15:30') } })
    expect(now(t).overlaps).toEqual([])
    expect(now(t).items[1]).toMatchObject({ byUser: ['startAt', 'endAt'], changed: { startAt: at('14:00'), endAt: at('15:00') } })
    env.talks.edit({ talkId: t.id, n: 2, patch: { startAt: at('14:00'), endAt: at('15:00') } })

    t = env.say('确认')
    expect(t).toMatchObject({ state: 'written', live: false, fresh: true })
    expect(t.results.map(r => r.done)).toEqual([true, false])
    expect(env.blocks()).toEqual(['13:00-14:30 优化插件的使用体验', '14:00-15:00 睡觉'])
    expect(env.task('优化插件的使用体验')).toMatchObject({ status: 'done', dueDate: null, source: 'ai' })
    expect(env.requests).toHaveLength(2)
    expect(env.talks.origin({ objectId: t.results[1]?.objectId ?? '' })).toMatchObject({ talkId: t.id, n: 2, date: TODAY })
    expect(env.talks.index()).toMatchObject({ days: [{ date: TODAY, count: 1 }] })
    expect(env.talks.index().objectIds).toEqual(expect.arrayContaining(t.results.map(r => r.objectId)))
  })

  it('写完马上又改：并回上一段；撤回只撤这一次修改，再撤才是整段', () => {
    const before = env.everything()
    const first = env.say('两点到三点睡觉', { items: [routine(1, '睡觉', '14:00', '15:00')] })
    env.say('确认')
    const blockId = env.current().results[0]?.objectId ?? ''
    const child = env.say('睡觉那条到三点半', { items: [{ n: 1, kind: 'move', blockId, start: `${TODAY}T14:00`, end: `${TODAY}T15:30` }] })
    expect(child.id).not.toBe(first.id)
    expect(now(child).items[0]).toMatchObject({ kind: 'move', was: { startAt: at('14:00'), endAt: at('15:00') } })
    // 上一段写进去的，模型看得到
    expect(env.requests.at(-1)?.talkId).toBe(child.id)
    env.say('可以')
    let t = env.get(first.id)
    expect(t).toMatchObject({ fresh: true, changedCount: 1 })
    expect(t.results).toHaveLength(1)
    expect(hm(t.results[0]?.endAt)).toBe('15:30')
    expect(t.messages).toHaveLength(4)
    expect(new Set(t.messages.map(m => m.id)).size).toBe(4)
    expect(env.talks.list({ date: TODAY }).map(x => x.id)).toEqual([first.id])
    expect(env.talks.index().days).toEqual([{ date: TODAY, count: 1 }])
    expect(env.talks.origin({ objectId: blockId })?.talkId).toBe(first.id)

    const { talkId } = env.talks.send({ talkId: null, text: '撤回' })
    expect(talkId).toBe(child.id)
    expect(env.get(child.id)).toMatchObject({ live: true, state: 'talking' })
    expect(env.blocks()).toEqual(['14:00-15:00 睡觉'])
    t = env.get(first.id)
    expect(t.messages).toHaveLength(2)
    env.talks.drop({ talkId: child.id })
    expect(env.talks.undo({ talkId: first.id })).toMatchObject({ undone: [1], refused: [], reopened: false })
    expect(env.everything()).toBe(before)
    expect(env.get(first.id).state).toBe('undone')
  })

  it('改一条、其他可以：改完直接写，旧标题标到下一次开口；刚写完撤回，回到写入前的预览', () => {
    const items = [tomorrow(1, '核对图表', '14:00', '15:00'), tomorrow(2, '改图', '15:00', '16:00'), tomorrow(3, '写摘要', '16:00', '17:00')]
    const before = env.everything()
    env.say('明天两点到三点核对图表；三点到四点改图；四点到五点写摘要', { items })
    let t = env.say('第 3 条标题改成 重写摘要，其他可以', { items: [items[0], items[1], { ...items[2], title: '重写摘要' }], approved: true })
    expect(t).toMatchObject({ state: 'written', fresh: true })
    expect(t.results.map(r => [r.title, r.editedFrom?.title])).toEqual([['核对图表', undefined], ['改图', undefined], ['重写摘要', '写摘要']])
    expect(env.blocks(TOMORROW)).toContain('16:00-17:00 重写摘要')
    env.talks.send({ talkId: null, text: '撤回' })
    t = env.current()
    expect(t).toMatchObject({ state: 'talking', live: true, results: [] })
    expect(rows(t)).toHaveLength(3)
    expect(env.everything()).toBe(before)

    // 只写其中几条，不经模型
    const asked = env.requests.length
    t = env.say('只写 1 和 3')
    expect(env.requests).toHaveLength(asked)
    expect(t).toMatchObject({ state: 'written', notWritten: [2] })
    expect(t.results.map(r => r.n)).toEqual([1, 3])
    expect(env.blocks(TOMORROW)).not.toContain('15:00-16:00 改图')
    // 没写的那条能重新提出来
    t = env.talks.reopen({ talkId: t.id, n: 2 })
    expect(rows(t)).toEqual(['2 task_block 15:00-16:00 改图'])
    t = env.say('写入')
    expect(t.state).toBe('written')
    expect(t.results).toHaveLength(3)

    // 之后任何时候能单条撤
    expect(env.talks.undo({ talkId: t.id, n: 2 }).undone).toEqual([2])
    expect(env.task('改图')).toBeUndefined()
    // 手改过的先列出来，带 force 才撤
    const moved = env.s.blocks.range({ from: at('00:00', TOMORROW), to: at('23:00', TOMORROW) }).blocks.find(b => b.taskTitle === '核对图表')?.block.id ?? ''
    env.s.blocks.update(moved, { startAt: at('08:00', '2026-12-25'), endAt: at('09:00', '2026-12-25') }, { acceptOverlap: true })
    expect(env.get(t.id).results[0]?.later).toEqual([{ what: 'moved', startAt: at('08:00', '2026-12-25'), endAt: at('09:00', '2026-12-25') }])
    const refused = env.talks.undo({ talkId: t.id })
    expect(refused).toMatchObject({ undone: [], refused: [{ n: 1, title: '核对图表', reason: 'moved', startAt: at('08:00', '2026-12-25') }] })
    expect(env.task('重写摘要')).toBeDefined()
    env.talks.undo({ talkId: t.id, force: true })
    expect(env.get(t.id).state).toBe('undone')
    expect(env.everything()).toBe(before)
    // 撤回的还能翻出来
    expect(env.talks.reopen({ talkId: t.id })).toMatchObject({ live: true, state: 'talking' })
  })

  it('没说多久：先放进预览并由程序问，缺着不能写；答半小时、点选项、直接填都算回答', () => {
    const items = [tomorrow(1, '和导师碰面', '15:00'), tomorrow(2, '改图', '17:00', '18:00')]
    let t = env.say('明天下午三点和导师碰一下，五点到六点改图', { items })
    expect(now(t).missing).toEqual([{ n: 1, what: 'duration' }])
    expect(now(t).items[0]?.endAt).toBeUndefined()
    expect(t.question).toEqual({ kind: 'duration', items: [1], options: [{ id: 'a', minutes: 30 }, { id: 'b', minutes: 60 }, { id: 'c', minutes: 90 }] })
    expectError(() => env.talks.write({ talkId: t.id }), 'daybook/talk/missing')
    // 说「确认」：没写，那句问题还在
    t = env.say('确认')
    expect(t.messages.at(-1)).toMatchObject({ role: 'agent', text: '', notice: { kind: 'missing' } })
    expect(t.question?.kind).toBe('duration')
    const asked = env.requests.length
    t = env.say('半小时')
    expect(env.requests).toHaveLength(asked)
    expect(rows(t)[0]).toBe('1 task_block 15:00-15:30 和导师碰面')
    expect(t.question).toBeNull()
    expect(env.say('写入').state).toBe('written')

    t = env.fresh('明天四点取快递', { items: [tomorrow(1, '取快递', '16:00')] })
    env.talks.choose({ talkId: t.id, optionId: 'b' })
    expect(rows(env.get(t.id))).toEqual(['1 task_block 16:00-17:00 取快递'])
    t = env.fresh('明天六点做饭', { items: [routine(1, '做饭', '18:00', undefined, {}, TOMORROW)] })
    t = env.talks.edit({ talkId: t.id, n: 1, patch: { endAt: at('18:20', TOMORROW) } })
    expect(t.question).toBeNull()
    expect(now(t).missing).toEqual([])
  })

  it('缺标题也由程序问，填上才能写', () => {
    let t = env.say('三点到四点', { items: [block(1, '', '15:00', '16:00')] })
    expect(t.question).toEqual({ kind: 'title', items: [1], options: [] })
    expectError(() => env.talks.write({ talkId: t.id }), 'daybook/talk/missing')
    t = env.say('看文献', { items: [block(1, '看文献', '15:00', '16:00')] })
    expect(t.question).toBeNull()
    expect(env.say('写入').results).toHaveLength(1)
  })
})

describe('不能误写入', () => {
  const two = [tomorrow(1, '改图', '15:00', '16:00'), tomorrow(2, '写摘要', '16:00', '17:00')]

  it('模型说用户同意了，可用户这句话里没有同意的说法、有「先别写」、或者只是先应了一声：都不写', () => {
    env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    for (const text of ['第 1 条推迟半小时', '可以，第 1 条改到五点', '其他可以吗？第 1 条改到五点', '第 1 条改到五点，先别写']) {
      const t = env.say(text, { items: [tomorrow(1, '改图', '17:00', '18:00'), two[1]], approved: true })
      expect(t, text).toMatchObject({ state: 'talking', live: true, results: [] })
    }
    expect(env.blocks(TOMORROW)).toEqual([])
  })

  it('第一版还没看过，说了「写入」也不直接写', () => {
    const t = env.say('明天三点到四点改图，直接写入', { items: [two[0]], approved: true })
    expect(t).toMatchObject({ live: true, results: [] })
  })

  it('还缺时长、还有问题没答时，同意了也不写', () => {
    env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    let t = env.say('再加一条六点取快递，其他可以', { items: [...two, tomorrow(3, '取快递', '18:00')], approved: true })
    expect(t).toMatchObject({ live: true, results: [], question: { kind: 'duration' } })
    t = env.fresh('每周一九点组会', { items: [two[0]], question: { text: '要不要再建三次？', options: [{ label: '再建 3 次' }, { label: '只建这次' }] } })
    expect(t.question).toMatchObject({ kind: 'model', options: [{ id: 'a', label: '再建 3 次' }, { id: 'b', label: '只建这次' }] })
    // 「可以」答的是问题，不是确认
    t = env.say('可以', { items: two, approved: true })
    expect(t).toMatchObject({ live: true, results: [] })
    expect(env.say('可以').state).toBe('written')
  })

  it('它最后说的是别的回答时，「可以」不写，交给它；它转达同意也要再看一眼', () => {
    env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    let t = env.say('我现在该做什么', '先把对比实验的第三组跑完，到 16:00。')
    expect(t).toMatchObject({ live: true, busy: null })
    expect(t.previews).toHaveLength(1)
    t = env.say('可以', { approved: true })
    expect(t).toMatchObject({ live: true, results: [] })
    expect(t.previews).toHaveLength(1)
    // 这一回它最后给的就是这版预览
    expect(env.say('可以').state).toBe('written')
  })

  it('它把要问的写在说明里：「可以」答的是那句，不写；没有问的说明不影响', () => {
    const meeting = { n: 1, kind: 'task_block', title: '组会', start: '2026-12-28T09:00', end: '2026-12-28T10:00' }
    const next = { ...meeting, n: 2, start: '2027-01-04T09:00', end: '2027-01-04T10:00' }
    env.say('每周一九点组会，一小时', { items: [meeting], remarks: [{ text: '不能设重复，后面几周要不要也一起建好？', items: [1] }] })
    let t = env.say('可以', { items: [meeting, next], approved: true })
    expect(t).toMatchObject({ state: 'talking', live: true, results: [] })
    expect(now(t).items).toHaveLength(2)
    t = env.say('可以')
    expect(t.results.map(x => x.title)).toEqual(['组会', '组会'])
    env.fresh('明天三点到四点改图', { items: [two[0]], remarks: [{ text: '没填项目。', items: [1] }] })
    expect(env.say('可以').state).toBe('written')
  })

  it('它说用户同意了、程序没有照写：结果里说清楚还没写；真写了、没说同意的不带这句', () => {
    const { id } = env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    const submit = (text: string, args: Record<string, unknown>) => {
      const round = speak(id, text)
      const result = round.preview(args)
      env.talks.agentDone(id, round.round, '')
      return result
    }
    const later = [tomorrow(1, '改图', '17:00', '18:00'), two[1]]
    expect(submit('第 1 条改到五点', { items: later }).notes).toEqual([])
    const refused = submit('第 1 条再推迟半小时', { items: [tomorrow(1, '改图', '17:30', '18:30'), two[1]], approved: true })
    expect(refused).toMatchObject({ outcome: 'shown', notes: [expect.stringContaining('Not written')] })
    // 漏改了点名的那条：只说一句，不重复
    expect(submit('第 1 条改到七点，其他可以', { approved: true }).notes).toEqual([expect.stringContaining('Not written yet')])
    expect(submit('第 1 条标题改成 改流程图，其他可以', { items: [tomorrow(1, '改流程图', '17:30', '18:30'), two[1]], approved: true })).toMatchObject({ outcome: 'written', notes: [] })
  })

  it('话一发出预览就写不了；它回话之前「确认」跟着一起交给它', () => {
    env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    const { id } = env.current()
    speak(id, '第二条改成休息')
    expect(env.get(id).busy).toMatchObject({ step: 'thinking' })
    expectError(() => env.talks.write({ talkId: id }), 'daybook/talk/busy')
    const second = speak(id, '确认')
    expect(env.cancelled).toEqual([id])
    expect(env.requests.at(-1)?.text).toBe('第二条改成休息\n确认')
    // 前一轮迟到的预览不算数
    expect(env.talks.submitPreview(id, second.round - 1, { items: [two[0]] }).outcome).toBe('stale')
    // 换了种类，用户没看过：只显示，再确认一次
    expect(second.preview({ items: [two[0], routine(2, '休息', '16:00', '17:00', {}, TOMORROW)], approved: true }).outcome).toBe('shown')
    env.talks.agentDone(id, second.round, '')
    env.say('确认')
    expect(env.blocks(TOMORROW)).toEqual(['15:00-16:00 改图', '16:00-17:00 休息'])
  })

  it('没回应、dsh 没开：上一版还能写，可「确认」不算数（还有一句它没看）；点写入时那句交还给输入框', () => {
    env.say('明天三点到四点改图；四点到五点写摘要', { items: two })
    const { id } = env.current()
    const failed = speak(id, '第 2 条到五点半')
    env.talks.agentFailed(id, failed.round, { code: 'daybook/llm/network' })
    expect(env.get(id)).toMatchObject({ problem: { kind: 'failed', error: { code: 'daybook/llm/network' } }, busy: null, live: true })
    const again = speak(id, '确认')
    expect(env.get(id).state).toBe('talking')
    env.talks.agentFailed(id, again.round, { code: 'daybook/llm/network' })
    // 再试：两句一起看
    env.talks.retry({ talkId: id })
    const retried = env.requests.at(-1)
    expect(retried?.text).toBe('第 2 条到五点半\n确认')
    env.talks.submitPreview(id, retried?.round ?? 0, { items: [two[0], tomorrow(2, '写摘要', '16:00', '17:30')], approved: true })
    expect(env.get(id)).toMatchObject({ state: 'written', problem: null })
    expect(env.blocks(TOMORROW)).toContain('16:00-17:30 写摘要')

    const t = env.fresh('明天六点到七点改表', { items: [tomorrow(1, '改表', '18:00', '19:00')] })
    env.offline.value = true
    env.talks.send({ talkId: t.id, text: '第 1 条到八点' })
    expect(env.get(t.id).problem).toEqual({ kind: 'offline' })
    expect(env.talks.write({ talkId: t.id })).toMatchObject({ wrote: [1], unseen: '第 1 条到八点' })
    expect(env.get(t.id).messages.map(m => m.text)).toEqual(['明天六点到七点改表'])
    expect(env.blocks(TOMORROW)).toContain('18:00-19:00 改表')
  })

  it('写之前重查：时段过了、块被挪过、多了重叠，先标出来，再确认一次才写', () => {
    const existing = env.s.tasks.create({ title: '画方法总图' })
    const moving = env.s.blocks.create({ kind: 'task', taskId: existing.id, title: '', startAt: at('10:00', TOMORROW), endAt: at('11:30', TOMORROW), note: '' })
    const t = env.say('15:00～15:30 开评审会；画方法总图挪到明天下午两点；明天八点到九点跑步', {
      items: [block(1, '开评审会', '15:00', '15:30'), { n: 2, kind: 'move', blockId: moving.id, start: `${TOMORROW}T14:00` }, routine(3, '跑步', '20:00', '21:00', {}, TOMORROW)],
    })
    expect(rows(t)[1]).toBe('2 move 14:00-15:30 画方法总图')
    env.clock.now += 20 * MINUTE
    env.s.blocks.update(moving.id, { startAt: at('08:00', TOMORROW), endAt: at('09:30', TOMORROW) }, { acceptOverlap: true })
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '看剧', startAt: at('20:30', TOMORROW), endAt: at('21:30', TOMORROW), note: '' })
    expect(env.talks.write({ talkId: t.id })).toEqual({ wrote: [], left: [1, 2, 3], differs: true })
    expect(now(env.get(t.id)).differs).toEqual([
      { n: 1, reason: 'now-past' },
      { n: 2, reason: 'moved', startAt: at('08:00', TOMORROW), endAt: at('09:30', TOMORROW) },
      { n: 3, reason: 'overlap', startAt: at('20:30', TOMORROW), endAt: at('21:00', TOMORROW) },
    ])
    expect(env.task('开评审会')).toBeUndefined()
    expect(env.talks.write({ talkId: t.id })).toMatchObject({ wrote: [1, 2, 3], differs: false })
    expect(env.task('开评审会')?.status).toBe('done')
  })

  it('要改的任务被删了、归档了、已经做完了：同样先说', () => {
    const [a, b, c] = ['甲', '乙', '丙'].map(title => env.s.tasks.create({ title }))
    const t = env.say('都标成进行中', { items: [a, b, c].map((task, index) => ({ n: index + 1, kind: 'status', taskId: task?.id, status: 'doing' })) })
    env.s.tasks.remove({ id: a?.id ?? '' })
    env.s.tasks.archive({ id: b?.id ?? '' })
    env.s.tasks.setStatus({ id: c?.id ?? '', status: 'done' })
    env.talks.write({ talkId: t.id })
    expect(now(env.get(t.id)).differs?.map(x => x.reason)).toEqual(['removed', 'archived', 'done'])
  })

  it('同一份预览里说了做完了、又给它排以后的时间：以说的状态为准，编号倒过来也一样', () => {
    const items = (taskId: string): Array<Record<string, unknown>> => [
      { kind: 'status', taskId, status: 'done' }, { kind: 'task_block', taskId, start: `${TOMORROW}T10:00`, end: `${TOMORROW}T11:00` },
    ]
    for (const kinds of [['status', 'task_block'], ['task_block', 'status']]) {
      const task = env.s.tasks.create({ title: '写引言' }).id
      // 今天排过它，「做完了」那一条就带着今天的时段，编号在前；没排过的在后
      if (kinds[0] === 'status') env.s.blocks.create({ kind: 'task', taskId: task, title: '', startAt: at('10:00'), endAt: at('11:00'), note: '' })
      const t = env.fresh('写引言做完了，明天十点再检查一遍', { items: items(task).map((item, index) => ({ n: index + 1, ...item })) })
      expect(now(t).items.map(x => x.kind)).toEqual(kinds)
      expect(now(t).items.some(x => x.reopen === true)).toBe(false)
      expect(env.talks.write({ talkId: t.id }).wrote).toEqual([1, 2])
      expect(env.s.tasks.find(task)?.status).toBe('done')
      env.talks.undo({ talkId: t.id })
      expect(env.s.tasks.find(task)?.status).toBe('todo')
    }
    // 没说状态的，照旧改回未完成，预览上也写着
    const task = env.s.tasks.create({ title: '写引言' }).id
    env.s.tasks.setStatus({ id: task, status: 'done' })
    const t = env.fresh('明天十点再检查一遍', { items: [{ n: 1, ...items(task)[1] }] })
    expect(now(t).items[0]?.reopen).toBe(true)
    env.talks.write({ talkId: t.id })
    expect(env.s.tasks.find(task)?.status).toBe('todo')
  })

  it('部分失败：成功的写进去，剩下的留着写原因，再写一次', () => {
    const t = env.say('明天三点到四点改图；顺便给旧任务排一段', { items: two })
    const project = env.s.projects.create({ name: '临时' }).project.id
    env.talks.edit({ talkId: t.id, n: 2, patch: { projectId: project } })
    // 确认之前项目被归档：第 2 条写不进去
    env.s.projects.archive({ id: project })
    const out = env.talks.write({ talkId: t.id })
    expect(out).toMatchObject({ wrote: [1], left: [2] })
    const left = env.get(t.id)
    expect(left).toMatchObject({ state: 'talking', live: true })
    expect(now(left).items).toMatchObject([{ n: 2, failed: { code: 'daybook/proposal/target-changed' } }])
    // 没写成的那条没有留下半截：没有任务，也没有待确认的建议
    expect(env.task('写摘要')).toBeUndefined()
    expect(env.ai.proposals.pendingCount()).toBe(0)
    env.talks.edit({ talkId: t.id, n: 2, patch: { projectId: null } })
    expect(env.talks.write({ talkId: t.id })).toMatchObject({ wrote: [2], left: [] })
    expect(env.get(t.id)).toMatchObject({ state: 'written' })
    expect(env.get(t.id).results.map(r => r.n)).toEqual([1, 2])
  })
})

describe('写库出错', () => {
  it('整段没写成：任务没留下，已经改了的规则文件也放回去，预览还在、还能写', () => {
    const before = env.everything()
    const t = env.say('……', {
      items: [tomorrow(1, '改图', '15:00', '16:00'), { n: 2, kind: 'rule', file: 'AGENTS.md', edits: [{ find: '先确认再写入。', replace: '先确认，再写入。' }] }],
    })
    env.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON talks BEGIN SELECT RAISE(ABORT, 'disk'); END")
    expect(() => env.talks.write({ talkId: t.id })).toThrow()
    expect(env.everything()).toBe(before)
    env.db.exec('DROP TRIGGER broken')
    expect(env.get(t.id)).toMatchObject({ live: true, state: 'talking', results: [] })
    expect(env.talks.write({ talkId: t.id }).wrote).toEqual([1, 2])
    expect(env.files.get('AGENTS.md')).toContain('先确认，再写入。')
  })

  it('有一条撤不回去：它单独留下，别的照撤；只剩它时报错，什么都不动', () => {
    const task = env.s.tasks.create({ title: '写引言' })
    const t = env.say('……', { items: [{ n: 1, kind: 'status', taskId: task.id, status: 'done' }, tomorrow(2, '改图', '15:00', '16:00')] })
    env.say('写入')
    const project = env.s.projects.create({ name: '旧项目' }).project.id
    env.s.tasks.move({ id: task.id, projectId: project })
    // 归档的项目里的任务只读：第 1 条撤不回去
    env.s.projects.archive({ id: project })
    const n = env.get(t.id).results.find(r => r.kind === 'status')?.n
    expect(env.talks.undo({ talkId: t.id }).refused).toMatchObject([{ n, reason: 'edited' }])
    expect(env.talks.undo({ talkId: t.id, force: true }).failed).toMatchObject([{ n, error: { code: 'daybook/project/archived' } }])
    expect(env.blocks(TOMORROW)).toEqual([])
    const before = env.everything()
    env.talks.undo({ talkId: t.id })
    expectError(() => env.talks.undo({ talkId: t.id, force: true }), 'daybook/project/archived')
    expect(env.everything()).toBe(before)
    expect(env.get(t.id).results.filter(r => !r.undone).map(r => r.n)).toEqual([n])
  })
})

describe('talk.* 的参数', () => {
  it('界面传来的先核对形状', () => {
    const handlers = createTalkHandlers(() => env.talks)
    expectError(() => handlers['talk.send']({ talkId: 'x', text: '你好' }), 'daybook/invalid-params', 'talkId')
    expectError(() => handlers['talk.send']({ talkId: null, text: ' ' }), 'daybook/invalid-params', 'text')
    expectError(() => handlers['talk.day']({ date: '今天' }), 'daybook/invalid-params', 'date')
    expectError(() => handlers['talk.edit']({ talkId: `tlk_${'1'.repeat(32)}`, n: 0, patch: {} }), 'daybook/invalid-params', 'n')
    const { talkId } = handlers['talk.note']({ text: '评价标准没写清楚', context: { projectId: env.project.paper } }) as { talkId: string }
    expect(handlers['talk.get']({ id: talkId })).toMatchObject({ kind: 'note', results: [{ target: { kind: 'project', title: '综述论文' } }] })
    expect(handlers['talk.list']({})).toHaveLength(1)
  })
})

describe('和手改交错', () => {
  const items = [block(1, '改图', '13:00', '14:30'), block(2, '写摘要', '15:00', '16:00')]

  it('话发出之后动手改的以手改为准，逐字段合并；之前改过、它又改了的按它的', () => {
    const { id } = env.say('13:00～14:30 改图；15:00～16:00 写摘要', { items })
    env.talks.edit({ talkId: id, n: 2, patch: { minutes: 30 } })
    env.clock.now += 1000
    const turn = speak(id, '再加一条四点取快递，十分钟；第 2 条改到五点')
    env.clock.now += 1000
    env.talks.edit({ talkId: id, n: 1, patch: { startAt: at('13:30') } })
    env.talks.edit({ talkId: id, n: 2, patch: { title: '写结论' } })
    turn.preview({ items: [items[0], block(2, '写摘要', '17:00', '18:00'), block(3, '取快递', '16:00', '16:10')] })
    const t = env.get(id)
    expect(rows(t)).toEqual(['1 task_block 13:30-15:00 改图', '2 task_block 17:00-18:00 写结论', '3 task_block 16:00-16:10 取快递'])
    expect(now(t).items.map(x => x.byUser)).toEqual([['startAt', 'endAt'], ['title'], undefined])
  })

  it('这期间去掉的还是去掉，恢复的还在；它没带上来的手改不丢', () => {
    const { id } = env.say('13:00～14:30 改图；15:00～16:00 写摘要', { items: [...items, block(3, '回邮件', '16:00', '16:30')] })
    env.talks.remove({ talkId: id, n: 3 })
    env.talks.edit({ talkId: id, n: 1, patch: { projectId: env.project.paper } })
    env.clock.now += 1000
    const turn = speak(id, '第 1 条改叫重画图三')
    env.clock.now += 1000
    env.talks.remove({ talkId: id, n: 2 })
    env.talks.restore({ talkId: id, n: 3 })
    turn.preview({ items: [block(1, '重画图三', '13:00', '14:30'), items[1]] })
    const t = env.get(id)
    expect(rows(t)).toEqual(['1 task_block 13:00-14:30 重画图三', '3 task_block 16:00-16:30 回邮件'])
    // 它忘了带项目：用户选的还在
    expect(now(t).items[0]?.project?.id).toBe(env.project.paper)
    expect(now(t).removed).toEqual([{ n: 2, title: '写摘要' }])
  })

  it('没定时间的任务，这期间用户给它定了时间', () => {
    const { id } = env.say('加个待办：买电池', { items: [{ n: 1, kind: 'task', title: '买电池' }] })
    const turn = speak(id, '改成买五号电池')
    env.clock.now += 1000
    env.talks.edit({ talkId: id, n: 1, patch: { startAt: at('16:00'), endAt: at('17:00') } })
    turn.preview({ items: [{ n: 1, kind: 'task', title: '买五号电池' }] })
    expect(rows(env.get(id))).toEqual(['1 task_block 16:00-17:00 买五号电池'])
    env.talks.write({ talkId: id })
    expect(env.blocks()).toEqual(['16:00-17:00 买五号电池'])
  })

  it('去掉的能恢复，出了下一版就不留；全去掉等于算了，还能反悔', () => {
    let t = env.say('13:00～14:30 改图；15:00～16:00 写摘要', { items })
    t = env.talks.remove({ talkId: t.id, n: 1 })
    expect(now(t).removed).toEqual([{ n: 1, title: '改图' }])
    t = env.talks.restore({ talkId: t.id, n: 1 })
    expect(now(t).items.map(x => x.n)).toEqual([1, 2])
    env.talks.remove({ talkId: t.id, n: 1 })
    t = env.say('第 2 条到四点半', { items: [block(2, '写摘要', '15:00', '16:30')] })
    expect(now(t).removed).toEqual([])
    t = env.talks.remove({ talkId: t.id, n: 2 })
    expect(t).toMatchObject({ state: 'dropped', live: false })
    expect(env.talks.undo({ talkId: t.id })).toMatchObject({ reopened: true })
    expect(rows(env.get(t.id))).toEqual(['2 task_block 15:00-16:30 写摘要'])
  })
})

describe('编号', () => {
  it('第一版照钟点从上往下排，没时段的在后；去掉的空着，新加的往后排，模型重排了也认得回来', () => {
    let t = env.say('……', { items: [{ n: 1, kind: 'task', title: '买电池' }, block(2, '写引言', '16:00', '17:00'), block(3, '回邮件', '09:30', '10:00')] })
    expect(rows(t)).toEqual(['1 task_block 09:30-10:00 回邮件', '2 task_block 16:00-17:00 写引言', '3 task 未安排 买电池'])
    t = env.say('去掉第二条', { items: [block(1, '回邮件', '09:30', '10:00'), { n: 2, kind: 'task', title: '买电池' }] })
    expect(rows(t)).toEqual(['1 task_block 09:30-10:00 回邮件', '3 task 未安排 买电池'])
    expect(now(t).delta).toEqual({ changed: [], added: [], removed: [2] })
    t = env.say('再加一条', { items: [block(1, '回邮件', '09:30', '10:00'), { n: 3, kind: 'task', title: '买电池' }, block(2, '跑步', '18:00', '19:00')] })
    expect(rows(t).at(-1)).toBe('4 task_block 18:00-19:00 跑步')
  })
})

describe('写成什么', () => {
  it('一件事几段只建一个任务；撤第一段，任务和别的段还在；跨零点拆两条', () => {
    let t = env.say('综述明天上午 9 到 11 点、下午 2 到 4 点写', { items: [tomorrow(1, '写综述', '09:00', '11:00'), tomorrow(2, '', '14:00', '16:00', { sameTaskAs: 1 })] })
    expect(now(t).items.map(x => [x.title, x.sameAs])).toEqual([['写综述', undefined], ['写综述', 1]])
    t = env.say('写入')
    expect(env.s.tasks.list({ includeDone: true }).filter(x => x.task.title === '写综述')).toHaveLength(1)
    env.talks.undo({ talkId: t.id, n: 1 })
    expect(env.blocks(TOMORROW)).toEqual(['14:00-16:00 写综述'])
    env.talks.undo({ talkId: t.id, n: 2 })
    expect(env.task('写综述')).toBeUndefined()
    expect(env.get(t.id).state).toBe('undone')

    t = env.fresh('昨晚 23:00～0:30 刷视频', { items: [{ n: 1, kind: 'routine', title: '刷视频', start: '2026-12-22T23:00', end: '2026-12-23T00:30' }] })
    expect(rows(t)).toEqual(['1 routine 23:00-00:00 刷视频', '2 routine 00:00-00:30 刷视频'])
    env.say('确认')
    // 昨天那页有补记
    const yesterday = env.talks.day({ date: '2026-12-22' })
    expect(yesterday.late).toMatchObject([{ saidOn: TODAY, results: [{ title: '刷视频', startAt: at('23:00', '2026-12-22') }] }])
    expect(yesterday.manual).toEqual([])
  })

  it('几段里先写一段：剩下的接着用同一个任务，过去的那段标完成、将来的再改回未完成', () => {
    const items = [block(1, '改图', '13:00', '14:00'), tomorrow(2, '', '14:00', '15:00', { sameTaskAs: 1 })]
    let t = env.say('……', { items })
    expect(now(t).items[0]?.done).toBeUndefined()
    t = env.say('只写第 1 条')
    expect(env.task('改图')?.status).toBe('done')
    t = env.talks.reopen({ talkId: t.id, n: 2 })
    expect(now(t).items[0]).toMatchObject({ taskId: env.task('改图')?.id, reopen: true })
    env.say('写入')
    expect(env.s.tasks.list({ includeDone: true }).filter(x => x.task.title === '改图')).toHaveLength(1)
    expect(env.task('改图')?.status).toBe('todo')
    // 两次写入一起撤，任务也不留
    env.talks.undo({ talkId: t.id })
    expect(env.task('改图')).toBeUndefined()
    expect(rows(env.get(t.id))).toHaveLength(2)
    expect(env.say('写入').results.map(r => r.n)).toEqual([1, 2])
    expect(env.s.tasks.list({ includeDone: true }).filter(x => x.task.title === '改图')).toHaveLength(1)
  })

  it('专注没结束的先留着，到点才能写', () => {
    let t = env.say('记录一次专注：14:40～16:00 写引言，再记 9:53～10:23 回审稿意见', {
      items: [slot(1, 'focus', '写引言', '14:40', '16:00'), slot(2, 'focus', '回审稿意见', '09:53', '10:23', { projectId: env.project.paper })],
    })
    expect(now(t).items.map(x => x.waitUntil)).toEqual([undefined, at('16:00')])
    t = env.say('确认')
    expect(t).toMatchObject({ state: 'talking', live: true })
    expect(t.results).toHaveLength(1)
    // 归在项目里的专注补建任务并标完成
    expect(env.task('回审稿意见')).toMatchObject({ status: 'done', projectId: env.project.paper })
    expectError(() => env.talks.write({ talkId: t.id }), 'daybook/talk/not-yet')
    env.clock.now += 45 * MINUTE
    env.talks.tick()
    expect(now(env.get(t.id)).items[0]?.waitUntil).toBeUndefined()
    expect(env.talks.write({ talkId: t.id }).wrote).toEqual([2])
    expect(env.s.sessions.range({ from: at('14:00'), to: at('17:00') }).map(x => x.focusTitle)).toEqual(['写引言'])
  })

  it('想法是用户的原话：来源记「用户」，写到换过的位置', () => {
    const task = env.s.tasks.create({ title: '跑对比实验' })
    let t = env.say('记个想法：消融那节可以按数据集分。', { items: [{ n: 1, kind: 'note', body: '消融那节可以按数据集分。' }] })
    expect(now(t).items[0]).toMatchObject({ body: '消融那节可以按数据集分。', target: { kind: 'inbox' }, project: null })
    env.talks.edit({ talkId: t.id, n: 1, patch: { target: { kind: 'task', id: task.id } } })
    t = env.say('确认')
    const entry = env.s.entries.get({ id: t.results[0]?.objectId ?? '' })
    expect(entry).toMatchObject({ taskTitle: '跑对比实验', entry: { body: '消融那节可以按数据集分。', sourceKind: 'user', sourceRef: null } })
    expect(t.results[0]?.target).toEqual({ kind: 'task', id: task.id, title: '跑对比实验' })
  })

  it('改规则文件：点之前不改，写进去、撤回都到文件里；别处改过的先说', () => {
    const before = env.files.get('PRIORITIES.md')
    const edits = [{ find: '1. 标注工具\n2. 综述论文', replace: '1. 综述论文\n2. 标注工具' }]
    let t = env.say('综述现在最重要', { items: [{ n: 1, kind: 'rule', file: 'PRIORITIES.md', edits }] })
    expect(now(t).items[0]).toMatchObject({ file: 'PRIORITIES.md', project: null })
    expect(now(t).items[0]?.lines?.filter(line => line.type === 'add').map(line => line.text)).toEqual(['1. 综述论文', '2. 标注工具'])
    expect(env.files.get('PRIORITIES.md')).toBe(before)
    t = env.say('确认')
    expect(env.files.get('PRIORITIES.md')).toContain('1. 综述论文\n2. 标注工具')
    env.talks.send({ talkId: null, text: '撤销' })
    expect(env.files.get('PRIORITIES.md')).toBe(before)

    // 撤回之后预览又展开了；这时文件在别处加了一行
    env.files.set('PRIORITIES.md', `${before ?? ''}3. 组里的事\n`)
    expect(env.talks.write({ talkId: t.id }).differs).toBe(true)
    expect(now(env.get(t.id)).differs).toEqual([{ n: 1, reason: 'rule-changed' }])
    env.talks.write({ talkId: t.id })
    expect(env.files.get('PRIORITIES.md')).toContain('1. 综述论文\n2. 标注工具\n3. 组里的事')
    env.files.set('PRIORITIES.md', '全改了')
    expect(env.talks.undo({ talkId: t.id }).refused).toMatchObject([{ reason: 'rule-changed' }])
  })

  it('日常块改标题、换项目：确认后写入，并回上一段，能撤', () => {
    const first = env.say('两点到三点睡觉', { items: [routine(1, '睡觉', '14:00', '15:00')] }).id
    env.say('写入')
    const blockId = env.get(first).results[0]?.objectId ?? ''
    let t = env.say('睡觉那条改成午休，放进综述论文', { items: [{ n: 1, kind: 'edit_routine', blockId, title: '午休', projectId: env.project.paper }] })
    expect(now(t).items[0]).toMatchObject({ title: '午休', project: { id: env.project.paper }, was: { title: '睡觉', project: { id: env.project.life } } })
    env.say('可以')
    expect(env.s.blocks.find(blockId)).toMatchObject({ title: '午休', projectId: env.project.paper })
    t = env.get(first)
    expect(t.results).toMatchObject([{ title: '午休', project: { id: env.project.paper }, editedFrom: { title: '睡觉' } }])
    env.talks.send({ talkId: null, text: '撤回' })
    expect(env.s.blocks.find(blockId)).toMatchObject({ title: '睡觉', projectId: env.project.life })
  })

  it('改任务、归档、改状态：带着原来的值，撤回时完成时间也还原', () => {
    const task = env.s.tasks.create({ title: '写更新说明', dueDate: '2026-12-25', dueTime: '18:00' })
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    const completedAt = env.clock.now
    env.clock.now += 10 * MINUTE
    const before = env.everything()
    let t = env.say('重开更新说明，截止改到周四', {
      items: [{ n: 1, kind: 'status', taskId: task.id, status: 'todo' }, { n: 2, kind: 'edit_task', taskId: task.id, dueDate: TOMORROW }],
    })
    expect(now(t).items).toMatchObject([
      { status: 'todo', was: { status: 'done' } },
      { due: { date: TOMORROW, time: null }, was: { due: { date: '2026-12-25', time: '18:00' } } },
    ])
    t = env.say('写入')
    expect(env.s.tasks.find(task.id)).toMatchObject({ status: 'todo', completedAt: null, dueDate: TOMORROW, dueTime: null })
    env.talks.undo({ talkId: t.id })
    expect(env.s.tasks.find(task.id)).toMatchObject({ status: 'done', completedAt })
    expect(env.everything()).toBe(before)

    t = env.fresh('更新说明不写了', { items: [{ n: 1, kind: 'edit_task', taskId: task.id, archived: true }] })
    t = env.say('好的')
    expect(t.results[0]?.later).toEqual([])
    expect(env.s.tasks.find(task.id)?.archivedAt).not.toBeNull()
    env.talks.send({ talkId: null, text: '撤回' })
    expect(env.everything()).toBe(before)
  })
})

describe('截止', () => {
  it('挪时间块：截止正好是那一段的结束就一起挪，否则不动', () => {
    const with_ = env.s.tasks.create({ title: '开选题会', dueDate: TOMORROW, dueTime: '15:00' })
    const without = env.s.tasks.create({ title: '开例会' })
    const place = (taskId: string, from: string, to: string): string =>
      env.s.blocks.create({ kind: 'task', taskId, title: '', startAt: at(from, TOMORROW), endAt: at(to, TOMORROW), note: '' }, { acceptOverlap: true }).id
    const a = place(with_.id, '14:00', '15:00')
    const b = place(without.id, '17:00', '18:00')
    const t = env.say('都往后挪', { items: [{ n: 1, kind: 'move', blockId: a, start: `${TOMORROW}T15:00` }, { n: 2, kind: 'move', blockId: b, start: `${TOMORROW}T19:00` }] })
    expect(now(t).items[0]).toMatchObject({ due: { date: TOMORROW, time: '16:00' }, dueFollows: true })
    expect(now(t).items[1]?.due).toBeUndefined()
    expect(now(t).late).toEqual([])
    env.say('可以')
    expect(env.task('开选题会')).toMatchObject({ dueDate: TOMORROW, dueTime: '16:00' })
    expect(env.task('开例会')?.dueDate).toBeNull()
  })

  it('晚于截止由程序问；「可以」是改截止，再说一次才写；时段又变了重新算', () => {
    const task = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' })
    const id = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at('10:00', TOMORROW), endAt: at('11:30', TOMORROW), note: '' }).id
    const sunday = { n: 1, kind: 'move', blockId: id, start: '2026-12-27T10:00', end: '2026-12-27T11:30' }
    let t = env.say('画方法总图挪到周日上午', { items: [sunday] })
    expect(now(t).late).toEqual([{ n: 1, due: { date: '2026-12-26', time: null } }])
    expect(t.question).toEqual({ kind: 'late', items: [1], options: [{ id: 'a', move: true }, { id: 'b', move: false }] })
    t = env.say('可以')
    expect(t).toMatchObject({ live: true, question: null })
    expect(now(t).items[0]?.due).toEqual({ date: '2026-12-27', time: '11:30' })
    expect(now(t).late).toEqual([])
    // 模型原样交回来：答应过的截止还在
    t = env.say('嗯，就这样排，其他没有了', { items: [sunday] })
    expect(now(t).items[0]?.due).toEqual({ date: '2026-12-27', time: '11:30' })
    // 又挪到截止以内：截止回到原来的
    t = env.say('还是周四上午吧', { items: [{ n: 1, kind: 'move', blockId: id, start: `${TOMORROW}T10:00`, end: `${TOMORROW}T11:30` }] })
    expect(now(t).items[0]?.due).toBeUndefined()
    expect(t.question).toBeNull()
    t = env.say('还是周日下午', { items: [{ ...sunday, start: '2026-12-27T13:00', end: '2026-12-27T14:30' }] })
    expect(t.question?.kind).toBe('late')
    // 不改：照现在的样子写，截止不动
    t = env.say('不改')
    expect(t.question).toBeNull()
    env.say('写入')
    expect(env.task('画方法总图')?.dueDate).toBe('2026-12-26')
  })

  it('已有任务说了截止又说不要：任务原来的截止不动，null 和不带都一样', () => {
    for (const back of [{ dueDate: null }, {}]) {
      const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' })
      const slot = tomorrow(1, '', '15:00', '16:00', { taskId: id })
      let t = env.fresh('明天三点到四点画总图，截止周五', { items: [{ ...slot, dueDate: '2026-12-25' }] })
      expect(now(t).items[0]).toMatchObject({ due: { date: '2026-12-25', time: null }, was: { due: { date: '2026-12-26', time: null } } })
      t = env.say('不要截止', { items: [{ ...slot, ...back }] })
      expect(now(t).items[0]?.due).toBeUndefined()
      env.say('确认')
      expect(env.s.tasks.find(id)?.dueDate).toBe('2026-12-26')
    }
  })

  it('自己填的截止：模型没提就留着，明说去掉才去掉；自己去掉的，它照抄 null 不会还原', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-26' })
    const slot = tomorrow(1, '', '15:00', '16:00', { taskId: id })
    let t = env.say('明天三点到四点画总图', { items: [slot] })
    env.talks.edit({ talkId: t.id, n: 1, patch: { due: { date: '2026-12-30', time: null } } })
    env.clock.now += MINUTE
    t = env.say('第 1 条到四点半', { items: [{ ...slot, end: `${TOMORROW}T16:30` }] })
    expect(now(t).items[0]?.due).toEqual({ date: '2026-12-30', time: null })
    env.clock.now += MINUTE
    t = env.say('截止不要改了', { items: [{ ...slot, end: `${TOMORROW}T16:30`, dueDate: null }] })
    expect(now(t).items[0]?.due).toBeUndefined()
    env.talks.edit({ talkId: t.id, n: 1, patch: { due: null } })
    env.clock.now += MINUTE
    t = env.say('第 1 条到四点', { items: [{ ...slot, dueDate: null }] })
    expect(now(t).items[0]?.due).toBeNull()
    env.say('确认')
    expect(env.s.tasks.find(id)?.dueDate).toBeNull()
  })

  it('答应过「截止一起改」的一段：模型没照抄也还在；说不要了就去掉，不再问一遍', () => {
    const { id } = env.s.tasks.create({ title: '画方法总图', dueDate: '2026-12-23' })
    const slot = tomorrow(1, '', '15:00', '16:00', { taskId: id })
    expect(env.say('明天三点到四点画总图', { items: [slot] }).question?.kind).toBe('late')
    let t = env.say('可以')
    expect(now(t).items[0]?.due).toEqual({ date: TOMORROW, time: '16:00' })
    t = env.say('备注写上带草稿', { items: [{ ...slot, note: '带草稿' }] })
    expect(now(t).items[0]?.due).toEqual({ date: TOMORROW, time: '16:00' })
    t = env.say('截止还是别动', { items: [{ ...slot, note: '带草稿', dueDate: null }] })
    expect(now(t).items[0]?.due).toBeUndefined()
    expect(t.question).toBeNull()
  })

  it('新任务说了才设截止；同一个任务的几段只在第一段上写；手动去掉', () => {
    let t = env.say('……', { items: [tomorrow(1, '改图', '15:00', '16:00', { dueDate: '2026-12-25' }), tomorrow(2, '', '17:00', '18:00', { sameTaskAs: 1 })] })
    expect(now(t).items.map(x => x.due)).toEqual([{ date: '2026-12-25', time: null }, undefined])
    t = env.talks.edit({ talkId: t.id, n: 1, patch: { due: null } })
    expect(now(t).items.map(x => x.due)).toEqual([undefined, undefined])
    env.talks.write({ talkId: t.id })
    expect(env.task('改图')?.dueDate).toBeNull()
  })
})

describe('不经模型的整句', () => {
  const one = [tomorrow(1, '改图', '15:00', '16:00')]

  it('算了、先别写、照着按钮念、撤写进去的某一条', () => {
    let t = env.say('明天三点到四点改图', { items: one })
    const asked = env.requests.length
    t = env.say('先别写入')
    expect(t.messages.at(-1)?.notice).toEqual({ kind: 'held' })
    expect(t).toMatchObject({ live: true })
    t = env.say('算了')
    expect(t).toMatchObject({ state: 'dropped', live: false, fresh: true })
    expect(now(t).items).toHaveLength(1)
    expect(env.requests).toHaveLength(asked)
    expect(env.talks.undo({ talkId: t.id }).reopened).toBe(true)
    t = env.say('写入 1 条')
    expect(t.state).toBe('written')

    t = env.fresh('明晚八点到九点看剧；九点到十点散步', { items: [routine(1, '看剧', '20:00', '21:00', {}, TOMORROW), routine(2, '散步', '21:00', '22:00', {}, TOMORROW)] })
    env.say('写入')
    const { talkId } = env.talks.send({ talkId: null, text: '撤掉刚才看剧那条' })
    expect(talkId).toBe(t.id)
    expect(env.blocks(TOMORROW)).toEqual(['15:00-16:00 改图', '21:00-22:00 散步'])
  })

  it('撤回时手改过：先问，答了才撤', () => {
    env.say('明天三点到四点改图', { items: one })
    const id = env.say('写入').results[0]?.objectId ?? ''
    env.s.blocks.update(id, { startAt: at('19:00', TOMORROW), endAt: at('20:00', TOMORROW) }, { acceptOverlap: true })
    const { talkId } = env.talks.send({ talkId: null, text: '撤回' })
    const asking = env.get(talkId)
    expect(asking.question).toMatchObject({ kind: 'undo', refused: [{ reason: 'moved', title: '改图' }], options: [{ id: 'a', force: true }, { id: 'b', force: false }] })
    expect(env.blocks(TOMORROW)).toEqual(['19:00-20:00 改图'])
    env.talks.choose({ talkId, optionId: 'a' })
    expect(env.blocks(TOMORROW)).toEqual([])
    expect(env.get(talkId).question).toBeNull()
  })

  it('在新框里说「确认」：只有一段放着就展开它，不直接写；几段就列出来', () => {
    const first = env.say('明天三点到四点改图', { items: one })
    expect(env.talks.send({ talkId: null, text: '确认' }).talkId).toBe(first.id)
    expect(env.blocks(TOMORROW)).toEqual([])
    const second = env.beside('加个待办：买电池', { items: [{ n: 1, kind: 'task', title: '买电池' }] })
    const { talkId } = env.talks.send({ talkId: null, text: '好的' })
    expect(env.get(talkId).question).toMatchObject({ kind: 'which-talk', options: [{ id: 'a', talkId: first.id, label: '改图' }, { id: 'b', talkId: second.id, label: '买电池' }] })
    expect(env.talks.choose({ talkId, optionId: 'b' }).talkId).toBe(second.id)
    expect(env.talks.list({ date: TODAY }).map(x => x.id)).toEqual([first.id, second.id])
    // 新框里说「第 1 条……」：上一段还没确认，就是在说它
    expect(speak(null, '第 1 条标题改成 买五号电池').id).toBe(second.id)
    env.talks.drop({ talkId: second.id })
    env.talks.drop({ talkId: first.id })
    expect(env.get(env.talks.send({ talkId: null, text: '确认' }).talkId).messages.at(-1)?.notice).toEqual({ kind: 'nothing-pending' })
    expect(env.get(env.talks.send({ talkId: null, text: '撤回' }).talkId).state).toBe('talking')
  })

  it('选项：点了、说「第二个」「下午那个」都当一句话交给模型，带着选的是哪个', () => {
    const options = [{ label: '开周会', detail: '12-23 10:00–11:00' }, { label: '开周会', detail: '12-23 14:00–15:00' }]
    const t = env.say('周会开完了', { question: { text: '是哪一个？', options } })
    expect(t).toMatchObject({ live: false, question: { kind: 'model' } })
    const turn = speak(t.id, '下午那个')
    expect(env.talks.promptState(t.id)).toMatchObject({ chosen: options[1], question: { kind: 'model' } })
    env.talks.agentFailed(t.id, turn.round, { code: 'daybook/llm/network' })
    // 没回应：问题还在
    expect(env.get(t.id).question).toMatchObject({ kind: 'model' })
    env.talks.stop({ talkId: t.id })
    env.talks.choose({ talkId: t.id, optionId: 'a' })
    expect(env.requests.at(-1)?.text).toContain('开周会')
    expect(env.talks.promptState(t.id).chosen).toEqual(options[0])
  })
})

describe('一轮的动静', () => {
  it('没有预览的一轮，结束时正文当回答；长回答一段一段出，先说半句再去查的不算', () => {
    const { id, round } = speak(null, '这周论文花了多少时间')
    env.talks.agentStarted(id, round, env.requests.at(-1)!.chatId, 'ses_1')
    env.talks.agentText(id, round, '我先看看日程。\n\n')
    expect(env.get(id).messages.at(-1)?.text).toBe('我先看看日程。')
    env.talks.agentStep(id, round, 'reading-schedule')
    expect(env.get(id)).toMatchObject({ busy: { step: 'reading-schedule' }, messages: [{ role: 'user' }] })
    env.talks.agentText(id, round, '第一段。\n\n第二')
    expect(env.get(id).messages.at(-1)?.text).toBe('第一段。')
    env.talks.agentDone(id, round, '第一段。\n\n第二段。')
    expect(env.get(id)).toMatchObject({ busy: null, live: false, state: 'talking' })
    expect(env.get(id).messages.map(m => m.text)).toEqual(['这周论文花了多少时间', '第一段。\n\n第二段。'])
    // 同一段接着用同一个 dsh 会话
    speak(id, '那上周呢')
    expect(env.requests.at(-1)?.sessionId).toBe('ses_1')
    // 过期的动静一律忽略
    env.talks.agentDone(id, round, '迟到的')
    env.talks.agentFailed(id, round, { code: 'daybook/llm/network' })
    expect(env.get(id).busy).not.toBeNull()
    expect(env.get(id).messages).toHaveLength(3)
  })

  it('预览一到就不用等了；它顺带说的话短才留，问了一句的话「可以」就不是确认', () => {
    const turn = speak(null, '明天三点到四点改图')
    turn.preview({ items: [tomorrow(1, '改图', '15:00', '16:00')], remarks: [{ text: '没说项目。', items: [1] }] })
    expect(env.get(turn.id)).toMatchObject({ busy: null, live: true })
    expect(now(env.get(turn.id)).remarks).toEqual([{ text: '没说项目。', items: [1] }])
    env.talks.agentDone(turn.id, turn.round, '好'.repeat(201))
    expect(env.get(turn.id).messages).toHaveLength(1)
    const next = speak(turn.id, '到五点')
    next.preview({ items: [tomorrow(1, '改图', '15:00', '17:00')] })
    env.talks.agentDone(next.id, next.round, '要不要把晚饭也排上？')
    const asked = env.requests.length
    env.talks.send({ talkId: turn.id, text: '可以' })
    expect(env.requests).toHaveLength(asked + 1)
    expect(env.get(turn.id).results).toEqual([])
    // 说到的那条被手改过，那句就收起
    env.talks.stop({ talkId: turn.id })
  })

  it('停：第一句就停，话退回输入框，这一段不留；后面的停了，上一版还能写', () => {
    const { id, round } = speak(null, '明天两点到三点改图')
    expect(env.talks.stop({ talkId: id })).toEqual({ text: '明天两点到三点改图' })
    expect(env.events.at(-1)).toEqual({ gone: id })
    expectError(() => env.get(id), 'daybook/not-found')
    env.talks.agentDone(id, round, '迟到的')
    const t = env.say('明天三点到四点改图', { items: [tomorrow(1, '改图', '15:00', '16:00')] })
    speak(t.id, '改到五点')
    env.talks.stop({ talkId: t.id })
    expect(env.get(t.id)).toMatchObject({ problem: { kind: 'stopped' }, busy: null })
    expect(env.get(t.id).messages).toHaveLength(1)
    expect(env.say('确认').state).toBe('written')
  })

  it('dsh 没开：新的话直接存成想法；段里的话留着，打开后再试', () => {
    env.offline.value = true
    const saved = env.fresh('离线记一句')
    expect(saved).toMatchObject({ kind: 'note', state: 'written', results: [{ kind: 'note', body: '离线记一句' }] })
    expect(env.s.entries.inbox().map(x => x.entry.body)).toEqual(['离线记一句'])
    env.offline.value = false
    const t = env.fresh('明天三点到四点改图', { items: [tomorrow(1, '改图', '15:00', '16:00')] })
    env.offline.value = true
    env.talks.send({ talkId: t.id, text: '再加一条买电池' })
    expect(env.get(t.id)).toMatchObject({ problem: { kind: 'offline' }, live: true })
    env.offline.value = false
    env.talks.retry({ talkId: t.id })
    expect(env.requests.at(-1)?.text).toBe('再加一条买电池')
  })

  it('正在等回话时退出：下次打开写没有回应，话还在，可以再试', () => {
    const { id } = speak(null, '明天三点到四点改图')
    env.restartTalks()
    expect(env.get(id)).toMatchObject({ busy: null, problem: { kind: 'failed', error: { code: 'daybook/talk/no-response' } }, messages: [{ text: '明天三点到四点改图' }] })
    env.talks.retry({ talkId: id })
    expect(env.requests.at(-1)).toMatchObject({ talkId: id, text: '明天三点到四点改图' })
    // 轮次接着往后数，上次那一轮迟到的事件对不上
    expect(env.requests.at(-1)?.round).toBe(2)
  })

  it('不合格的参数不显示，说清楚哪一条；什么都没给也不行', () => {
    const turn = speak(null, '……')
    const result = turn.preview({ items: [{ n: 1, kind: 'task_block', taskId: `tsk_${'0'.repeat(32)}`, start: `${TODAY}T16:00`, end: `${TODAY}T15:00` }, { n: 1, kind: 'x' }] })
    expect(result).toMatchObject({ outcome: 'invalid', items: [] })
    expect(result.errors).toHaveLength(2)
    expect(turn.preview({}).errors[0]).toMatch(/^Nothing to show/)
    expect(env.get(turn.id)).toMatchObject({ live: false, previews: [], busy: { step: 'thinking' } })
    expect(turn.preview({ items: [block(1, '改图', '16:00', '17:00')] })).toMatchObject({
      outcome: 'shown', items: [{ n: 1, kind: 'task_block', title: '改图', start: `${TODAY}T16:00`, end: `${TODAY}T17:00`, how: 'new task with a time block' }],
    })
  })

  it('没有预览时只交了说明：当它回的一句话，不能没了', () => {
    const t = env.say('咕噜咕噜哒', { remarks: [{ text: '没看懂：咕噜咕噜哒' }] })
    expect(t).toMatchObject({ live: false, previews: [], state: 'talking' })
    expect(t.messages.at(-1)).toMatchObject({ role: 'agent', text: '没看懂：咕噜咕噜哒' })
  })

  it('外部 Agent 只核对：返回规范化的条目、重叠、缺什么，不留状态', () => {
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '吃晚饭', startAt: at('18:00'), endAt: at('19:00'), note: '' })
    const result = env.talks.checkPreview({ items: [block(1, '改图', '18:30', '19:30'), block(2, '取快递', '20:00')] })
    expect(result).toMatchObject({ outcome: 'checked', overlaps: [{ n: 1, with: '吃晚饭', start: `${TODAY}T18:30`, end: `${TODAY}T19:00` }], missing: [{ n: 2, what: 'duration' }] })
    expect(env.talks.list({})).toEqual([])
  })

  it('外部 Agent 核对时不算「今天」里还没确认的；内置 Agent 另一段里照样算', () => {
    env.say('明天三点到四点改图', { items: [tomorrow(1, '改图', '15:00', '16:00')] })
    const args = { items: [tomorrow(1, '开会', '15:30', '16:30')] }
    expect(env.talks.checkPreview(args).overlaps).toEqual([])
    const { id } = env.beside('五点回邮件', { items: [tomorrow(1, '回邮件', '17:00', '18:00')] })
    expect(speak(id, '……').preview(args).overlaps).toMatchObject([{ n: 1, with: '改图' }])
  })
})

describe('按钮：删掉一个块、开始专注', () => {
  it('点了才删；撤回放回原来的块，ID、改期记录、当天那一行都在', () => {
    const task = env.s.tasks.create({ title: '补导出的测试' })
    const made = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at('16:00'), endAt: at('16:40'), note: '备注' })
    env.s.blocks.update(made.id, { startAt: at('19:00'), endAt: at('19:40') })
    const before = env.everything()
    const row = env.talks.day({ date: TODAY }).manual.find(x => x.objectId === made.id)
    expect(row).toMatchObject({ kind: 'block', startAt: at('16:00'), endAt: at('16:40'), later: [{ what: 'moved', startAt: at('19:00') }] })
    const t = env.say('把补导出的测试删掉', { offers: [{ do: 'remove_block', blockId: made.id }] })
    expect(t).toMatchObject({ live: false, offers: [{ action: 'remove-block', title: '补导出的测试', startAt: at('19:00'), done: false }] })
    expect(env.s.blocks.find(made.id)).not.toBeNull()
    env.talks.offer({ talkId: t.id, offerId: t.offers[0]?.id ?? '' })
    expect(env.s.blocks.find(made.id)).toBeNull()
    // 手动排的那一行留着，写后来删了
    expect(env.talks.day({ date: TODAY }).manual.find(x => x.objectId === made.id)).toMatchObject({ at: row?.at, startAt: at('16:00'), later: [{ what: 'removed' }] })
    env.talks.undo({ talkId: t.id, offerId: t.offers[0]?.id ?? '' })
    expect(env.everything()).toBe(before)
    expect(env.s.blocks.find(made.id)).toMatchObject({ id: made.id, note: '备注', createdAt: made.createdAt })
    expect(env.talks.day({ date: TODAY }).manual.find(x => x.objectId === made.id)).toEqual(row)
  })

  it('开始专注要用户点；已经在计时就报错', () => {
    const t = env.say('开始专注：写引言', { offers: [{ do: 'start_focus', title: '写引言' }] })
    expect(env.s.sessions.current()).toBeNull()
    env.talks.offer({ talkId: t.id, offerId: t.offers[0]?.id ?? '' })
    expect(env.s.sessions.current()?.session.focusTitle).toBe('写引言')
    const again = env.say('再开一个', { offers: [{ do: 'start_focus' }] })
    expectError(() => env.talks.offer({ talkId: again.id, offerId: again.offers.at(-1)?.id ?? '' }), 'daybook/session/already-open')
  })
})

describe('给模型的状态', () => {
  it('现在的预览写回参数的样子、手改过哪些、上一段写了什么、别的没确认的、指着什么、在看哪天', () => {
    const task = env.s.tasks.create({ title: '写引言' })
    env.say('两点到三点睡觉', { items: [routine(1, '睡觉', '14:00', '15:00')] })
    env.say('写入')
    env.fresh('明晚八点到九点看剧', { items: [routine(1, '看剧', '20:00', '21:00', {}, TOMORROW)] })
    const items = [tomorrow(1, '写综述', '09:00', '11:00', { dueDate: '2026-12-25' }), tomorrow(2, '', '14:00', '24:00', { sameTaskAs: 1 })]
    const t = env.beside('……', { items }, { taskId: task.id, date: '2026-12-22' })
    env.talks.edit({ talkId: t.id, n: 1, patch: { title: '写综述第二节' } })
    speak(t.id, '再看看')
    const state = env.talks.promptState(t.id)
    expect(state).toMatchObject({
      today: TODAY,
      viewing: '2026-12-22',
      pointing: { task: { id: task.id, title: '写引言' }, blocks: [], range: null },
      preview: {
        items: [
          { n: 1, kind: 'task_block', title: '写综述第二节', start: `${TOMORROW}T09:00`, end: `${TOMORROW}T11:00`, dueDate: '2026-12-25' },
          { n: 2, kind: 'task_block', sameTaskAs: 1, start: `${TOMORROW}T14:00`, end: `${TOMORROW}T24:00` },
        ],
        byUser: [{ n: 1, fields: ['title'] }, { n: 2, fields: ['title'] }],
      },
      others: [{ title: '看剧' }],
    })
    // 原样交回来等于没改
    const round = env.requests.at(-1)?.round ?? 0
    env.talks.submitPreview(t.id, round, { items: state.preview?.items })
    expect(now(env.get(t.id))).toMatchObject({ version: 2, delta: { changed: [], added: [], removed: [] } })
    // 新的一段看得到上一段写进去的
    env.talks.write({ talkId: t.id })
    for (const other of env.talks.list({}).filter(talk => talk.live)) env.talks.drop({ talkId: other.id })
    const next = speak(null, '第 2 条改到三点')
    expect(env.talks.promptState(next.id).previous.map(x => [x.n, x.title])).toEqual([[1, '写综述第二节'], [2, '写综述第二节']])
  })
})

describe('过夜、别的段、坏数据', () => {
  it('过夜没确认：不算占用，今天页首列出来，翻出来算今天的，永远不自动写', () => {
    const t = env.say('周四看牙', { items: [tomorrow(1, '看牙', '10:00', '11:00')] })
    env.clock.now += 24 * 60 * MINUTE
    env.restartTalks()
    expect(env.get(t.id)).toMatchObject({ expired: true, live: true })
    expect(env.talks.day({ date: TOMORROW }).stale).toEqual([{ talkId: t.id, date: TODAY, title: '看牙', count: 1 }])
    expect(env.talks.list({}).map(x => x.id)).toEqual([t.id])
    const other = env.fresh('十点到十一点开会', { items: [tomorrow(1, '开会', '10:00', '11:00')] })
    expect(now(other).overlaps).toEqual([])
    expect(env.blocks(TOMORROW)).toEqual([])
    const back = env.talks.reopen({ talkId: t.id })
    expect(back).toMatchObject({ expired: false, live: true, date: TOMORROW })
    // 翻出来之后别的段就算上它了
    expect(now(env.get(other.id)).overlaps).toEqual([{ n: 1, startAt: at('10:00', TOMORROW), endAt: at('11:00', TOMORROW), with: { title: '看牙', pending: true } }])
  })

  it('导出再恢复到同一个库：没确认的还在、还能写，写进去的还能撤，来处还在', () => {
    const before = env.everything()
    const first = env.say('两点到三点睡觉', { items: [routine(1, '睡觉', '14:00', '15:00')] })
    env.say('写入')
    const second = env.fresh('明天三点到四点改图', { items: [tomorrow(1, '改图', '15:00', '16:00')] })
    const file = JSON.parse(JSON.stringify(makeExportFile({
      data: readExportData(env.db), exportedAt: '', timeZone: '', appVersion: '0.1.9', routineProjectId: env.project.life,
    }))) as unknown
    const checked = checkExportFile(file)
    if (!checked.ok) throw new Error(checked.detail)
    env.talks.drop({ talkId: second.id })
    replaceAllData(env.db, checked.file.data, { routineProjectId: env.project.life, routineAssignPending: false })
    expect(env.talks.list({}).map(x => [x.id, x.live])).toEqual([[first.id, false], [second.id, true]])
    expect(env.talks.write({ talkId: second.id }).wrote).toEqual([1])
    expect(env.talks.origin({ objectId: env.get(first.id).results[0]?.objectId ?? '' })?.talkId).toBe(first.id)
    env.talks.undo({ talkId: first.id })
    env.talks.undo({ talkId: second.id })
    expect(env.everything()).toBe(before)
  })

  it('data_json 坏了的那一段打不开，别的照常；坏的不会被盖掉', () => {
    const good = env.say('两点到三点睡觉', { items: [routine(1, '睡觉', '14:00', '15:00')] })
    const insert = env.db.prepare('INSERT INTO talks (id, date, started_at, kind, state, live, data_json, updated_at) VALUES (?, ?, 1, \'say\', \'talking\', 1, ?, 1)')
    insert.run(`tlk_${'1'.repeat(32)}`, TODAY, '{')
    insert.run(`tlk_${'2'.repeat(32)}`, TODAY, '{"v":1,"messages":"x"}')
    insert.run(`tlk_${'3'.repeat(32)}`, TODAY, '{"v":2}')
    expect(env.talks.list({}).map(x => x.id)).toEqual([good.id])
    expect(env.talks.list({ date: TODAY }).map(x => x.id)).toEqual([good.id])
    expect(env.talks.day({ date: TODAY }).manual).toEqual([])
    expectError(() => env.get(`tlk_${'1'.repeat(32)}`), 'daybook/not-found')
    expect(env.say('确认').state).toBe('written')
    expect(env.db.prepare('SELECT data_json FROM talks WHERE id = ?').get(`tlk_${'1'.repeat(32)}`)?.['data_json']).toBe('{')
    expect(JSON.stringify(env.logs)).not.toContain('睡觉')
  })
})

describe('那天的页和收个尾', () => {
  it('手动排的、勾完成的、专注、想法各占一行；商量出来的不算手动的', () => {
    const typed = env.s.tasks.create({ title: '整理书架' })
    const placed = env.s.tasks.create({ title: '补测试', schedule: { startAt: at('10:00'), endAt: at('11:00'), acceptOverlap: false } })
    const old = env.s.tasks.create({ title: '修乱码' })
    env.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(at('10:00', '2026-12-20'), old.id)
    env.s.tasks.setStatus({ id: old.id, status: 'done' })
    env.s.sessions.add({ startAt: at('09:00'), endAt: at('09:30') }, { title: '看文献' })
    env.s.entries.create({ body: '评价标准没写清楚', target: { kind: 'task', id: typed.id } })
    env.say('两点到三点改图', { items: [block(1, '改图', '14:00', '15:00')] })
    env.say('写入')
    const { manual } = env.talks.day({ date: TODAY })
    expect(manual.map(x => `${x.kind} ${x.title}`).sort()).toEqual(['block 补测试', 'done 修乱码', 'focus 看文献', 'note 评价标准没写清楚', 'task 整理书架'])
    expect(manual.find(x => x.kind === 'note')?.target).toEqual({ kind: 'task', id: typed.id, title: '整理书架' })
    expect(placed.id).toBeDefined()
    expect(written('改图')?.n).toBe(1)
  })

  it('夏令时切换那天：明天再排还在同一个钟点，占着就从 8 点找；空白也从 8 点算起', () => {
    // 纽约 2027-03-14 凌晨两点跳到三点
    env.clock.tz = NEW_YORK
    const local = (date: string, time: string): number => atLocal(NEW_YORK, date, time)
    const [eve, day] = ['2027-03-13', '2027-03-14']
    env.clock.now = local(eve, '21:30')
    const [a, b] = ['写方案', '改图'].map(title =>
      env.s.tasks.create({ title, schedule: { startAt: local(eve, '15:00'), endAt: local(eve, '16:00'), acceptOverlap: true } }).id)
    env.talks.wrap({ date: eve, itemId: `block:${a}`, action: 'tomorrow' })
    env.talks.wrap({ date: eve, itemId: `block:${b}`, action: 'tomorrow' })
    const starts = (): number[] => env.s.blocks.range({ from: local(day, '00:00'), to: local('2027-03-15', '00:00') }).blocks.map(x => x.block.startAt)
    expect(starts()).toEqual([local(day, '08:00'), local(day, '15:00')])
    env.clock.now = local(day, '23:00')
    const gaps = env.talks.day({ date: day }).wrap.items.filter(x => x.kind === 'gap')
    expect(gaps.map(x => [x.startAt, x.endAt])).toEqual([[local(day, '09:00'), local(day, '15:00')], [local(day, '16:00'), local(day, '22:00')]])
  })

  it('写入时来源记成「今天」，不受外部 Agent 积了多少待确认影响', () => {
    for (let i = 0; i < 4; i++) {
      env.ai.tools.proposeFromAgent({
        agent: 'other',
        drafts: Array.from({ length: 50 }, (_, index) => ({
          index, data: { kind: 'save_entry' as const, fields: { body: `${i}-${index}`, target: { kind: 'inbox' as const } } }, dependsOnIndex: null, reason: '',
        })),
      })
    }
    env.say('明天三点到四点改图', { items: [tomorrow(1, '改图', '15:00', '16:00')] })
    expect(env.say('写入').state).toBe('written')
    const labels = env.ai.proposals.list({ tab: 'processed' }).map(x => x.originLabel)
    expect(labels.length).toBeGreaterThan(0)
    for (const label of labels) expect(label).toBe('在「今天」说的 · 2026-12-23')
  })

  it('收个尾：块、空白、到期各一项；明天再排不动原来的块；做了什么都能撤，重启后还记得', () => {
    env.clock.now = at('21:30')
    const place = (title: string, from: string, to: string): string =>
      env.s.tasks.create({ title, schedule: { startAt: at(from), endAt: at(to), acceptOverlap: true } }).id
    const a = place('写更新说明', '17:00', '18:00')
    env.s.tasks.setStatus({ id: place('改图', '08:00', '16:00'), status: 'done' })
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '健身', startAt: at('18:30'), endAt: at('19:30'), note: '' })
    const due = env.s.tasks.create({ title: '订讨论室', dueDate: TODAY }).id
    let day = env.talks.day({ date: TODAY })
    expect(day.wrap.ready).toBe(true)
    expect(day.wrap.items.map(x => x.id)).toEqual([`block:${a}`, `gap:${at('16:00')}`, `gap:${at('19:30')}`, `due:${due}`])
    const before = env.everything()
    day = env.talks.wrap({ date: TODAY, itemId: `block:${a}`, action: 'tomorrow' })
    expect(env.blocks(TOMORROW)).toEqual(['17:00-18:00 写更新说明'])
    expect(env.blocks()).toContain('17:00-18:00 写更新说明')
    expect(day.wrap.done).toEqual([{ itemId: `block:${a}`, action: 'tomorrow', title: '写更新说明' }])
    // 收尾新建的块不算手动排的
    expect(day.manual.filter(x => x.title === '写更新说明')).toHaveLength(1)
    env.restartTalks()
    day = env.talks.wrap({ date: TODAY, itemId: `block:${a}`, action: 'undo' })
    expect(day.wrap.items.map(x => x.id)).toContain(`block:${a}`)
    expect(env.everything()).toBe(before)
    env.talks.wrap({ date: TODAY, itemId: `due:${due}`, action: 'tomorrow' })
    expect(env.s.tasks.find(due)?.dueDate).toBe(TOMORROW)
    day = env.talks.wrap({ date: TODAY, itemId: `block:${a}`, action: 'done' })
    expect(env.s.tasks.find(a)?.status).toBe('done')
    expectError(() => env.talks.wrap({ date: TODAY, itemId: `gap:${at('16:00')}`, action: 'done' }), 'daybook/not-found')
  })
})
