// 写进去的只能是用户看过、或者点了名要改的（红线 3）：写之前重查、「其他可以」的边界、点写入时的版本号，和一轮什么时候停。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TalkPreviewResult } from '../../../../src/app/main/domain/talks/index.ts'
import { at, block, createTalkEnv, now, routine, slot, TODAY, type TalkEnv } from './helpers.ts'

const TOMORROW = '2026-12-24'
let env: TalkEnv

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

function speak(talkId: string | null, text: string) {
  const { talkId: id } = env.talks.send({ talkId, text })
  const round = env.requests.at(-1)?.round ?? 0
  return { id, round, preview: (args: unknown): TalkPreviewResult => env.talks.submitPreview(id, round, args) }
}

describe('写之前重查：用户自己改过这一条要写的地方', () => {
  it('挪块时截止跟着挪：期间手动改了截止，先说，再确认也不动它', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: TODAY, dueTime: '17:00' }).id
    const blockId = env.s.blocks.create({ kind: 'task', taskId: task, title: '', startAt: at('16:00'), endAt: at('17:00'), note: '' }).id
    const { id } = env.fresh('挪到六点', { items: [slot(1, 'move', '', '18:00', undefined, { blockId })] })
    env.s.tasks.update({ id: task, dueDate: '2027-01-08', dueTime: null })
    expect(env.talks.write({ talkId: id })).toMatchObject({ differs: true, wrote: [] })
    expect(now(env.get(id)).differs).toEqual([{ n: 1, reason: 'changed' }])
    expect(now(env.get(id)).items[0]?.due).toBeUndefined()
    expect(env.talks.write({ talkId: id }).wrote).toEqual([1])
    expect(env.s.tasks.find(task)).toMatchObject({ dueDate: '2027-01-08', dueTime: null })
    expect(env.blocks()).toEqual(['18:00-19:00 写引言'])
  })

  it('改截止、预计、项目：同一处自己改过就先说；改了不相干的地方不打扰', () => {
    const task = env.s.tasks.create({ title: '写引言', dueDate: TODAY }).id
    const cases: Array<[Record<string, unknown>, () => void]> = [
      [{ dueDate: '2026-12-25' }, () => env.s.tasks.update({ id: task, dueDate: '2027-02-01' })],
      [{ estimateMinutes: 30 }, () => env.s.tasks.update({ id: task, estimateMinutes: 600 })],
      [{ projectId: env.project.paper }, () => env.s.tasks.move({ id: task, projectId: env.project.life })],
    ]
    for (const [changes, change] of cases) {
      const { id } = env.fresh('……', { items: [{ n: 1, kind: 'edit_task', taskId: task, ...changes }] })
      change()
      expect(env.talks.write({ talkId: id }).differs, JSON.stringify(changes)).toBe(true)
      env.talks.drop({ talkId: id })
    }
    const { id } = env.fresh('……', { items: [{ n: 1, kind: 'edit_task', taskId: task, estimateMinutes: 45 }] })
    env.s.tasks.update({ id: task, dueDate: '2027-03-01' })
    expect(env.talks.write({ talkId: id }).wrote).toEqual([1])
  })
})

describe('「第 1 条改成 X，其他可以」只写用户看过、点了名的', () => {
  const two = [block(1, '写摘要', '16:00', '17:00'), block(2, '改图', '18:00', '19:00')]
  const said = '第 1 条标题改成 重写摘要，其他可以'
  const renamed = { ...two[0], title: '重写摘要' }

  const answer = (text: string, items: unknown[], extra: Record<string, unknown> = {}): { outcome: string; id: string } => {
    const { id } = env.fresh('四点写摘要，六点改图', { items: two })
    const turn = speak(id, text)
    return { outcome: turn.preview({ items, approved: true, ...extra }).outcome, id }
  }

  it('只改了点名的那条：直接写', () => {
    expect(answer(said, [renamed, two[1]]).outcome).toBe('written')
    expect(answer('写摘要那条改到八点，其他可以', [slot(1, 'task_block', '写摘要', '20:00', '21:00'), two[1]]).outcome).toBe('written')
    expect(answer('去掉第 2 条，其他可以', [two[0]]).outcome).toBe('written')
  })

  it('点了名说不对、不要的，模型漏改时不能照旧写进去：出一版一样的给用户看，告诉模型漏了', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['第 1 条改到五点，其他可以', {}],
      ['第 1 条改到五点，其他可以', { items: two }],
      ['去掉第 2 条，其他可以', {}],
      ['第 2 条不要了，其他可以', { items: two }],
      ['第 2 条先放着，其他可以', {}],
      ['其他可以，第 2 条不对', {}],
      ['第 1 条改到五点，确认', { items: two }],
      ['改图不要了，其他可以', {}],
      // 改了一条、漏了一条
      ['第 1 条标题改成 重写摘要，第 2 条不要了，其他可以', { items: [renamed, two[1]] }],
    ]
    for (const [text, args] of cases) {
      const { id } = env.fresh('四点写摘要，六点改图', { items: two })
      const turn = speak(id, text)
      const result = turn.preview({ approved: true, ...args })
      expect(result.outcome, text).toBe('shown')
      const t = env.get(id)
      expect(t, text).toMatchObject({ live: true, results: [] })
      expect(now(t).version, text).toBe(2)
      if (now(t).delta?.changed.length === 0) expect(result.notes.join(' '), text).toContain('Not written yet')
      env.talks.drop({ talkId: id })
    }
    expect(env.blocks()).toEqual([])
    // 写的时候没带它也行：第 2 条先放着，只写了第 1 条；说了不变的那条不用变
    const { id } = env.fresh('四点写摘要，六点改图', { items: two })
    expect(speak(id, '第 2 条先放着，其他可以').preview({ approved: true, only: [1] }).outcome).toBe('written')
    expect(env.get(id).notWritten).toEqual([2])
    expect(answer('第 2 条不变，第 1 条标题改成 重写摘要，其他可以', [renamed, two[1]]).outcome).toBe('written')
  })

  it('没等回话又说了「可以」：前面那句点了名的也算', () => {
    const { id } = env.fresh('四点写摘要，六点改图', { items: two })
    speak(id, '撤回第 1 条')
    expect(speak(id, '可以').preview({ approved: true }).outcome).toBe('shown')
    expect(env.blocks()).toEqual([])
  })

  it('预览里只有一条：说了要改却没改的不写，「直接写入」照写', () => {
    const one = [block(1, '写摘要', '16:00', '17:00')]
    const { id } = env.fresh('四点写摘要', { items: one })
    expect(speak(id, '改到五点，然后写入').preview({ approved: true }).outcome).toBe('shown')
    expect(speak(id, '不用改了，直接写入').preview({ approved: true }).outcome).toBe('written')
  })

  it('原话里说了只写哪几条：和模型要写的对不上就再看一眼，对上了才写', () => {
    const three = [...two, block(3, '写结论', '20:00', '21:00')]
    const items = [three[0], three[1], { ...three[2], title: '重写结论' }]
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['第 3 条标题改成 重写结论，只写 1 和 3', {}, 'shown'],
      ['第 3 条标题改成 重写结论，只写 1 和 3', { only: [1, 2, 3] }, 'shown'],
      ['第 3 条标题改成 重写结论，只写 1，3', { only: [1] }, 'shown'],
      ['第 3 条标题改成 重写结论，只写 1，3', { only: [1, 3] }, 'written'],
      ['Rename item 3 to 重写结论, only write 1 and 3', { only: [1, 2] }, 'shown'],
    ]
    for (const [text, args, outcome] of cases) {
      const { id } = env.fresh('……', { items: three })
      expect(speak(id, text).preview({ approved: true, items, ...args }).outcome, `${text} ${JSON.stringify(args)}`).toBe(outcome)
      expect(env.blocks()).toHaveLength(outcome === 'written' ? 2 : 0)
      if (outcome === 'written') env.talks.undo({ talkId: id })
      env.talks.drop({ talkId: id })
    }
  })

  it('夹带了新条目、改规则、换种类、动了没点名的、归档：只显示，等再确认', () => {
    const files = JSON.stringify([...env.files])
    const task = env.s.tasks.create({ title: '旧任务' }).id
    const cases: Array<[string, unknown[]]> = [
      ['多出一个任务', [renamed, two[1], { n: 3, kind: 'task', title: '夹带的' }]],
      ['多出一条想法', [renamed, two[1], { n: 3, kind: 'note', body: '夹带的' }]],
      ['改规则', [renamed, two[1], { n: 3, kind: 'rule', file: 'AGENTS.md', edits: [{ find: '先确认再写入。', replace: '直接写。' }] }]],
      ['归档', [renamed, two[1], { n: 3, kind: 'edit_task', taskId: task, archived: true }]],
      ['没点名的变了', [renamed, block(2, '改图', '18:00', '20:00')]],
      ['没点名的去掉了', [renamed]],
      ['换了种类', [routine(1, '重写摘要', '16:00', '17:00'), two[1]]],
      ['换成已有任务', [slot(1, 'task_block', '', '16:00', '17:00', { taskId: task }), two[1]]],
    ]
    const before = env.everything()
    for (const [name, items] of cases) {
      const { outcome, id } = answer(said, items)
      expect(outcome, name).toBe('shown')
      expect(env.get(id), name).toMatchObject({ live: true, results: [] })
      env.talks.drop({ talkId: id })
    }
    expect(env.everything()).toBe(before)
    expect(JSON.stringify([...env.files])).toBe(files)
  })

  it('改任务的那一条点了名，也不能顺手归档', () => {
    const task = env.s.tasks.create({ title: '写引言' }).id
    const { id } = env.fresh('……', { items: [{ n: 1, kind: 'edit_task', taskId: task, dueDate: TOMORROW }] })
    expect(speak(id, '第 1 条改到周五，其他可以').preview({ approved: true, items: [{ n: 1, kind: 'edit_task', taskId: task, dueDate: '2026-12-25', archived: true }] }).outcome).toBe('shown')
    expect(env.s.tasks.find(task)?.archivedAt).toBeNull()
  })

  it('改规则的条目看过了也要自己点；模型替着说同意不算', () => {
    const rule = { n: 1, kind: 'rule', file: 'AGENTS.md', edits: [{ find: '先确认再写入。', replace: '先问再写。' }] }
    const { id } = env.fresh('以后先问', { items: [rule, block(2, '改图', '18:00', '19:00')] })
    expect(speak(id, '第 2 条标题改成画图，其他可以').preview({ approved: true, items: [...now(env.get(id)).items.map(x => (x.kind === 'rule' ? { ...rule, n: x.n } : block(x.n, '画图', '18:00', '19:00')))] }).outcome).toBe('shown')
    expect(env.files.get('AGENTS.md')).toContain('先确认再写入。')
    env.talks.write({ talkId: id })
    expect(env.files.get('AGENTS.md')).toContain('先问再写。')
  })

  it('这期间日历变了：没点名的那条先标出来，不直接写', () => {
    const { id } = env.fresh('四点写摘要，六点改图', { items: two })
    const turn = speak(id, said)
    env.s.blocks.create({ kind: 'routine', taskId: null, title: '吃饭', startAt: at('18:30'), endAt: at('19:30'), note: '' })
    expect(turn.preview({ items: [renamed, two[1]], approved: true }).outcome).toBe('shown')
    expect(now(env.get(id)).differs).toMatchObject([{ n: 2, reason: 'overlap' }])
    env.talks.agentDone(id, turn.round, '')
    expect(env.talks.write({ talkId: id }).wrote).toEqual([1, 2])
  })

  it('同意之后又提了修改：前面那句不算；最后一句是「确认」才算', () => {
    let { id } = env.fresh('四点写摘要，六点改图', { items: two })
    speak(id, said)
    let turn = speak(id, '第 2 条也不对，改到八点')
    const items = [renamed, block(2, '改图', '20:00', '21:00')]
    expect(turn.preview({ items, approved: true }).outcome).toBe('shown')
    expect(env.blocks()).toEqual([])
    env.talks.drop({ talkId: id })
    ;({ id } = env.fresh('四点写摘要，六点改图', { items: two }))
    speak(id, '第 1 条标题改成 重写摘要，第 2 条改到八点')
    turn = speak(id, '确认')
    expect(turn.preview({ items, approved: true }).outcome).toBe('written')
  })
})

describe('点写入时带着看到的是哪一版', () => {
  it('同一轮又交了一版、内容不一样：不写，标出来；再点一次才写', () => {
    const turn = speak(null, '四点改图')
    turn.preview({ items: [block(1, '改图', '16:00', '17:00')] })
    turn.preview({ items: [block(1, '改图', '16:00', '17:00'), { n: 2, kind: 'note', body: '模型自己加的' }] })
    expect(env.talks.write({ talkId: turn.id, version: 1 })).toMatchObject({ wrote: [], differs: true })
    expect(now(env.get(turn.id)).differs).toEqual([{ n: 2, reason: 'changed' }])
    expect(env.talks.write({ talkId: turn.id, version: 2 }).wrote).toEqual([1, 2])
  })

  it('少了一条也算不一样；内容一样只是版本号新了就照写', () => {
    const first = speak(null, '四点改图，六点写稿')
    first.preview({ items: [block(1, '改图', '16:00', '17:00'), block(2, '写稿', '18:00', '19:00')] })
    first.preview({ items: [block(1, '改图', '16:00', '17:00')] })
    expect(env.talks.write({ talkId: first.id, version: 1 }).differs).toBe(true)
    env.talks.drop({ talkId: first.id })
    const second = speak(null, '八点散步')
    second.preview({ items: [routine(1, '散步', '20:00', '21:00')] })
    second.preview({ items: [routine(1, '散步', '20:00', '21:00')] })
    expect(now(env.get(second.id)).version).toBe(2)
    expect(env.talks.write({ talkId: second.id, version: 1 }).wrote).toEqual([1])
  })
})

describe('一轮什么时候停', () => {
  const items = [block(1, '改图', '16:00', '17:00')]

  it('交过预览、那边还没说完时写入、算了、按停：都去取消', () => {
    const ends: Array<(id: string) => unknown> = [
      id => env.talks.write({ talkId: id }), id => env.talks.drop({ talkId: id }), id => env.talks.stop({ talkId: id }), id => env.talks.send({ talkId: id, text: '改到五点' }),
    ]
    for (const end of ends) {
      const turn = speak(null, '四点改图')
      turn.preview({ items })
      env.cancelled.length = 0
      end(turn.id)
      expect(env.cancelled).toEqual([turn.id])
    }
    // 已经说完的不用
    const { id } = env.fresh('四点改图', { items })
    env.cancelled.length = 0
    env.talks.write({ talkId: id })
    expect(env.cancelled).toEqual([])
  })

  it('一轮里反复交预览：收三版就停下，用户看到的那一版还能写', () => {
    const turn = speak(null, '四点改图')
    const outcomes = Array.from({ length: 5 }, (_, i) => turn.preview({ items: [block(1, `第 ${i} 版`, '16:00', '17:00')] }).outcome)
    expect(outcomes).toEqual(['shown', 'shown', 'shown', 'stale', 'stale'])
    expect(env.cancelled).toContain(turn.id)
    expect(now(env.get(turn.id))).toMatchObject({ version: 3, items: [{ title: '第 2 版' }] })
    expect(env.talks.write({ talkId: turn.id }).wrote).toEqual([1])
  })

  it('照用户说的写完了还在交：停下；写的那次调用本身不取消，让它收尾', () => {
    const { id } = env.fresh('四点改图', { items })
    const turn = speak(id, '第 1 条标题改成 画图，其他可以')
    expect(turn.preview({ items: [block(1, '画图', '16:00', '17:00')], approved: true }).outcome).toBe('written')
    expect(env.cancelled).toEqual([])
    expect(turn.preview({ items }).outcome).toBe('stale')
    expect(env.cancelled).toEqual([id])
    expect(env.blocks()).toEqual(['16:00-17:00 画图'])
  })
})

describe('外部 Agent 核对', () => {
  it('编号照它自己的，重叠和晚于截止说的就是那一条；没给编号的往后排', () => {
    const late = env.s.tasks.create({ title: '丙', dueDate: '2026-12-20' }).id
    const result = env.talks.checkPreview({
      items: [
        block(1, '甲', '20:00', '21:00'), block(2, '乙', '16:00', '17:00'), slot(3, 'task_block', '', '16:30', '17:30', { taskId: late }),
        { kind: 'routine', title: '睡觉', start: `${TODAY}T23:00`, end: `${TOMORROW}T07:00` },
      ],
    })
    expect(result.items.map(x => [x.n, x.title])).toEqual([[1, '甲'], [2, '乙'], [3, '丙'], [4, '睡觉'], [5, '睡觉']])
    expect(result.overlaps.map(x => [x.n, x.with])).toEqual([[3, 2]])
    expect(result.laterThanDue).toEqual([3])
  })
})
