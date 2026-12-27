// 一天一个对话（V0.1.9 design/day-talk.md）：几段共用一个 dsh 会话，零点换新的，也能手动换；没确认的预览只有一份。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { replaceAllData, readExportData } from '../../../../src/app/main/domain/dataio.ts'
import { expectError, MINUTE } from '../helpers.ts'
import { block, createTalkEnv, now, rows, type TalkEnv } from './helpers.ts'

const DAY = 24 * 60 * MINUTE
const TOMORROW = '2026-12-24'
let env: TalkEnv
const one = [block(1, '改图', '15:00', '16:00', {}, TOMORROW)]

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

const last = () => env.requests.at(-1)!
/** dsh 把会话建好了。 */
const started = (sessionId: string): void => {
  const { talkId, round, chatId } = last()
  env.talks.agentStarted(talkId, round, chatId, sessionId)
}

describe('当天的对话', () => {
  it('写完、算了、问完再说的，都进同一个 dsh 会话；重启之后也是', () => {
    expect(env.talks.chat({})).toEqual({ started: false, back: false })
    env.say('明天三点到四点改图', { items: one })
    expect(last().sessionId).toBeNull()
    const { chatId } = last()
    started('ses-1')
    expect(env.talks.chat({})).toEqual({ started: true, back: false })
    env.say('写入')
    const second = env.fresh('我现在该做什么', '先改图。')
    expect(last()).toMatchObject({ chatId, sessionId: 'ses-1', talkId: second.id })
    env.fresh('五点回邮件', { items: [block(1, '回邮件', '17:00', '18:00', {}, TOMORROW)] })
    env.restartTalks()
    env.fresh('六点散步', { items: one })
    expect(last()).toMatchObject({ chatId, sessionId: 'ses-1' })
    // 会话没了，dsh 那边另建了一个
    started('ses-2')
    env.say('再看看', '好')
    expect(last().sessionId).toBe('ses-2')
  })

  it('零点之后说的第一句是新的一天的对话；昨天没确认的也不带过来', () => {
    env.say('明天三点到四点改图', { items: one })
    started('ses-1')
    const { chatId } = last()
    env.clock.now += DAY
    expect(env.talks.chat({})).toEqual({ started: false, back: false })
    env.fresh('早上好', '早')
    expect(last().sessionId).toBeNull()
    expect(last().chatId).not.toBe(chatId)
  })

  it('「新对话」：下一句进新的会话，没确认的预览还在、还带给它；说下一句之前能接回去', () => {
    const t = env.say('明天三点到四点改图', { items: one })
    started('ses-1')
    const { chatId } = last()
    env.events.length = 0
    expect(env.talks.chat({ action: 'new' })).toEqual({ started: false, back: true })
    expect(env.events).toEqual([{ chat: { started: false, back: true } }])
    expect(env.get(t.id)).toMatchObject({ live: true, state: 'talking' })
    // 再点一次还是能回到有话的那个，不会回到空的
    env.talks.chat({ action: 'new' })
    expect(env.talks.chat({ action: 'back' })).toEqual({ started: true, back: false })
    env.talks.chat({ action: 'new' })
    env.say('推迟半小时', { items: [block(1, '改图', '15:30', '16:30', {}, TOMORROW)] })
    expect(last()).toMatchObject({ sessionId: null, talkId: t.id })
    expect(last().chatId).not.toBe(chatId)
    expect(env.talks.promptState(t.id).preview?.items).toHaveLength(1)
    // 说过话就接不回去了
    expect(env.talks.chat({ action: 'back' })).toEqual({ started: false, back: false })
    started('ses-2')
    // 前一个对话迟到的回复不算在新的上
    env.talks.agentStarted(t.id, 1, chatId, 'ses-1')
    expect(env.talks.chat({})).toEqual({ started: true, back: false })
    env.say('好了吗', '好了')
    expect(last().sessionId).toBe('ses-2')
  })

  it('它正回着话时不能换；预览到了、话还没说完的可以', () => {
    const { talkId } = env.talks.send({ talkId: null, text: '明天三点到四点改图' })
    started('ses-1')
    expectError(() => env.talks.chat({ action: 'new' }), 'daybook/talk/busy')
    env.talks.submitPreview(talkId, last().round, { items: one })
    env.talks.chat({ action: 'new' })
    expect(env.cancelled).toEqual([talkId])
  })

  it('不进导出；恢复数据之后从头开始', () => {
    env.say('明天三点到四点改图', { items: one })
    started('ses-1')
    const data = readExportData(env.db)
    expect(JSON.stringify(data)).not.toContain('talk_chat')
    replaceAllData(env.db, data)
    expect(env.talks.chat({})).toEqual({ started: false, back: false })
  })
})

describe('没确认的预览只有一份', () => {
  it('从新的框里说，接在没确认的那一段里；它还在回话时也是', () => {
    const t = env.say('明天三点到四点改图', { items: one })
    const { talkId } = env.talks.send({ talkId: null, text: '还有五点回邮件' })
    expect(talkId).toBe(t.id)
    expect(env.talks.promptState(t.id).preview?.items).toHaveLength(1)
    // 没等它回话又从别处说了一句：两句一起交给它
    expect(env.talks.send({ talkId: null, text: '六点散步' }).talkId).toBe(t.id)
    expect(last().text).toBe('还有五点回邮件\n六点散步')
    env.talks.submitPreview(t.id, last().round, { items: [...one, block(2, '回邮件', '17:00', '18:00', {}, TOMORROW)] })
    expect(rows(env.get(t.id))).toHaveLength(2)
  })

  it('「第 2 条也写」：写进去以后，前一段不再写着「第 2 条没写」', () => {
    const two = [...one, block(2, '写摘要', '16:00', '17:00', {}, TOMORROW)]
    env.say('明天三点到四点改图，四点到五点写摘要', { items: two })
    const first = env.say('只写第 1 条')
    expect(first.notWritten).toEqual([2])
    env.say('第 2 条也写', { items: [block(1, '写摘要', '16:00', '17:00', {}, TOMORROW)] })
    expect(env.get(first.id).notWritten).toEqual([2])
    env.say('可以')
    expect(env.get(first.id).notWritten).toEqual([])
    expect(env.blocks(TOMORROW)).toEqual(['15:00-16:00 改图', '16:00-17:00 写摘要'])
  })

  it('问答不算没确认的：问完再说是新的一段；写完也是', () => {
    const asked = env.say('我现在该做什么', '先改图。')
    expect(env.talks.send({ talkId: null, text: '明天三点到四点改图' }).talkId).not.toBe(asked.id)
  })

  it('翻出早先的一段接着说：别的段还在等的那句不等了，能再试；同时只有一轮', () => {
    const early = env.say('明天三点到四点改图', { items: one })
    env.say('写入')
    env.clock.now += MINUTE
    const { talkId } = env.talks.send({ talkId: null, text: '我现在该做什么' })
    env.talks.undo({ talkId: early.id })
    env.talks.reopen({ talkId: early.id })
    env.talks.send({ talkId: early.id, text: '推迟半小时' })
    expect(env.cancelled).toContain(talkId)
    expect(env.get(talkId)).toMatchObject({ busy: null, problem: { kind: 'failed', error: { code: 'daybook/llm/cancelled' } } })
    env.talks.submitPreview(early.id, last().round, { items: one })
    env.talks.agentDone(early.id, last().round, '')
    env.talks.retry({ talkId })
    expect(last()).toMatchObject({ talkId, text: '我现在该做什么' })
    expect(now(env.get(early.id)).items).toHaveLength(1)
  })

  it('从新的框里说的，不带那一段早先看着的日子、指着的东西；在那一段里接着说，指着的还在', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const t = env.say('这天三点到四点改图', { items: one }, { date: TOMORROW, taskId: task })
    env.talks.send({ talkId: t.id, text: '推迟半小时', context: {} })
    expect(env.talks.promptState(t.id)).toMatchObject({ viewing: null, pointing: { task: { id: task } } })
    env.talks.send({ talkId: null, text: '五点到六点回邮件', context: {} })
    expect(env.talks.promptState(t.id)).toMatchObject({ viewing: null, pointing: null })
  })

  it('dsh 没开时在新的框里说：存成想法，没确认的那份原样不动', () => {
    const t = env.say('明天三点到四点改图', { items: one })
    env.offline.value = true
    const before = env.s.entries.inboxCount()
    const { talkId } = env.talks.send({ talkId: null, text: '记得买牛奶' })
    expect(env.get(talkId)).toMatchObject({ kind: 'note' })
    expect(env.s.entries.inboxCount()).toBe(before + 1)
    expect(env.get(t.id)).toEqual({ ...t, fresh: false })
    // 在那一段的框里说的，还是留着等它看
    env.talks.send({ talkId: t.id, text: '推迟半小时' })
    expect(env.get(t.id).problem).toEqual({ kind: 'offline' })
  })

  it('同名的几条：写进去哪天的，只去掉那一条「没写」', () => {
    const days = [TOMORROW, '2026-12-25', '2026-12-26']
    env.say('三天都九点到十点读论文', { items: days.map((day, i) => block(i + 1, '读论文', '09:00', '10:00', {}, day)) })
    const first = env.say('只写第 1 条')
    env.say('第 2 条也写', { items: [block(1, '读论文', '09:00', '10:00', {}, days[1])] })
    env.say('可以')
    expect(env.get(first.id).notWritten).toEqual([3])
  })
})

describe('换了对话之后', () => {
  it('它问着、还没有预览，过了零点才答：用户当初那几句一起带上；有预览的不带', () => {
    env.say('把改图挪到明天下午三点', { question: { text: '哪一个改图？', options: [{ label: '周二的' }, { label: '周四的' }] } })
    started('ses-1')
    env.clock.now += 9 * 60 * MINUTE
    env.talks.choose({ talkId: env.current().id, optionId: 'a' })
    expect(last()).toMatchObject({ sessionId: null, text: '把改图挪到明天下午三点\n周二的' })
  })

  it('能看到的内容收窄：从头开始，也接不回去', () => {
    env.say('我记过哪些想法', '三条。')
    started('ses-1')
    env.talks.forgetChat()
    expect(env.talks.chat({})).toEqual({ started: false, back: false })
    env.say('明天有什么安排', '没有。')
    expect(last().sessionId).toBeNull()
  })
})
