// daybook_preview 参数 ↔ 内部条目（V0.1.9）：哪些不合格、哪些由程序改好，写回参数再读进来不变。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyEdits } from '../../../../src/app/main/domain/talks/preview-args.ts'
import { at, createTalkEnv, now, rows, TODAY, type TalkEnv } from './helpers.ts'

let env: TalkEnv
let task: string
let taskBlock: string
let routineBlock: string

beforeEach(() => {
  env = createTalkEnv()
  task = env.s.tasks.create({ title: '写引言', projectId: env.project.paper }).id
  taskBlock = env.s.blocks.create({ kind: 'task', taskId: task, title: '', startAt: at('09:00'), endAt: at('10:00'), note: '' }).id
  routineBlock = env.s.blocks.create({ kind: 'routine', taskId: null, title: '健身', startAt: at('18:30'), endAt: at('19:30'), note: '' }).id
})

afterEach(() => {
  env.close()
})

const errors = (item: Record<string, unknown>): string[] => env.talks.checkPreview({ items: [{ n: 1, ...item }] }).errors
const read = (item: Record<string, unknown>) => {
  const result = env.talks.checkPreview({ items: [{ n: 1, ...item }] })
  expect(result.errors).toEqual([])
  return result
}

describe('不合格的说清楚哪里', () => {
  it.each([
    ['标题', { kind: 'task' }, /title is required/],
    ['标题太长', { kind: 'task', title: 'x'.repeat(201) }, /longer than 200/],
    ['没有开始', { kind: 'task_block', title: '改图' }, /start is required/],
    ['带时区的时间', { kind: 'task_block', title: '改图', start: `${TODAY}T09:00+08:00` }, /start is required/],
    ['不存在的日子', { kind: 'routine', title: '睡觉', start: '2026-02-30T09:00' }, /start is required/],
    ['结束的写法', { kind: 'routine', title: '睡觉', start: `${TODAY}T09:00`, end: '10:00' }, /end must be written/],
    ['结束不晚于开始', { kind: 'routine', title: '睡觉', start: `${TODAY}T23:00`, end: `${TODAY}T00:30` }, /write the end on the next day/],
    ['超过一天', { kind: 'routine', title: '睡觉', start: `${TODAY}T09:00`, end: '2026-12-25T09:00' }, /longer than 24 hours/],
    ['不存在的任务', { kind: 'status', taskId: 'tsk_x', status: 'done' }, /taskId was not found/],
    ['没给任务', { kind: 'edit_task', title: '新标题' }, /needs taskId/],
    ['不存在的项目', { kind: 'task', title: '改图', projectId: 'prj_x' }, /projectId was not found/],
    ['不存在的块', { kind: 'move', blockId: 'blk_x', start: `${TODAY}T09:00` }, /move needs blockId/],
    ['截止的写法', { kind: 'task', title: '改图', dueDate: '周五' }, /dueDate must be/],
    ['有时刻没日期', { kind: 'task', title: '改图', dueTime: '18:00' }, /dueTime needs dueDate/],
    ['空的想法', { kind: 'note', body: '  ' }, /body is required/],
    ['想法的去处', { kind: 'note', body: '想法', target: { kind: 'task', id: 'tsk_x' } }, /target.id is not a known task/],
    ['没有这个规则文件', { kind: 'rule', file: '../prefs.json', edits: [{ find: 'a', replace: 'b' }] }, /no such file/],
    ['规则里没有这句', { kind: 'rule', file: 'AGENTS.md', edits: [{ find: '没有这句', replace: 'b' }] }, /does not occur/],
    ['规则里不止一处', { kind: 'rule', file: 'PRIORITIES.md', edits: [{ find: '. ', replace: 'b' }] }, /occurs 2 times/],
    ['时长不是整数', { kind: 'task', title: '改图', estimateMinutes: 1.5 }, /whole number/],
  ])('%s', (_name, item, message) => {
    expect(errors(item).join('\n')).toMatch(message)
  })

  it('任务块不能当日常块改；归档的任务只读；改了等于没改', () => {
    expect(errors({ kind: 'edit_routine', blockId: taskBlock, title: '新' })).toEqual([`Item 1: that block belongs to a task. Use edit_task with taskId ${task}.`])
    expect(errors({ kind: 'edit_routine', blockId: routineBlock })[0]).toMatch(/needs title or projectId/)
    expect(errors({ kind: 'edit_task', taskId: task })[0]).toMatch(/changes nothing/)
    env.s.tasks.archive({ id: task })
    expect(errors({ kind: 'task_block', taskId: task, start: `${TODAY}T09:00` })[0]).toMatch(/archived/)
    expect(errors({ kind: 'edit_task', taskId: task, archived: false })).toEqual([])
  })

  it('参数整个不对、条目太多、编号重了、only 指着没有的编号', () => {
    expect(env.talks.checkPreview('x').outcome).toBe('invalid')
    expect(env.talks.checkPreview({ items: 'x' }).errors).toEqual(['items must be an array of objects.'])
    expect(env.talks.checkPreview({ items: [1] }).outcome).toBe('invalid')
    expect(env.talks.checkPreview({ items: Array.from({ length: 51 }, (_, i) => ({ n: i + 1, kind: 'task', title: 'x' })) }).errors).toEqual(['At most 50 items.'])
    expect(env.talks.checkPreview({ items: [{ n: 1, kind: 'task', title: 'a' }, { n: 1, kind: 'task', title: 'b' }] }).errors[0]).toMatch(/used twice/)
    expect(env.talks.checkPreview({ items: [{ n: 1, kind: 'task', title: 'a' }], only: [2] }).errors[0]).toMatch(/only: use numbers/)
  })
})

describe('规则文件的换行', () => {
  it('CRLF 的文件：跨行的 find 用 \n 也对得上，换上去的还是 CRLF；撤回时倒着换也对得上', () => {
    const text = '# a\r\n- 甲\r\n- 乙\r\n'
    const edits = [{ find: '- 甲\n- 乙', replace: '- 甲\n- 丙\n- 乙' }]
    const next = '# a\r\n- 甲\r\n- 丙\r\n- 乙\r\n'
    expect(applyEdits(text, edits)).toBe(next)
    expect(applyEdits(text, [{ find: '- 甲', replace: '- 甲\n- 丙' }])).toBe(next)
    expect(applyEdits(next, [{ find: edits[0]!.replace, replace: edits[0]!.find }])).toBe(text)
    // 多出来的行照样数得清，正则里有意思的字按原样比
    expect(applyEdits('甲 (1)\r\n甲 (1)\r\n', [{ find: '甲 (1)', replace: '$&' }])).toEqual({ find: '甲 (1)', count: 2 })
    expect(applyEdits('a.b\r\naxb', [{ find: 'a.b', replace: '$& $1' }])).toBe('$& $1\r\naxb')
    // LF 的文件不会被带进 CRLF
    expect(applyEdits('甲\n乙\n', [{ find: '甲\r\n乙', replace: '甲\r\n丙' }])).toBe('甲\n丙\n')
  })
})

describe('程序替它理好的', () => {
  it('多余的字段丢掉并说一声；已有任务用它现在的标题和项目；日常块默认进「生活」', () => {
    const result = read({ kind: 'routine', title: '午饭', start: `${TODAY}T12:00`, end: `${TODAY}T13:00`, dueDate: TODAY, done: false })
    expect(result.notes).toEqual(['Item 1: dueDate is not used for routine and was ignored.'])
    expect(result.items[0]).toMatchObject({ projectId: env.project.life })
    const known = read({ kind: 'task_block', taskId: task, title: '写引言第二段', start: `${TODAY}T20:00`, end: `${TODAY}T24:00` })
    expect(known.items[0]).toMatchObject({ taskId: task, title: '写引言', start: `${TODAY}T20:00`, end: `${TODAY}T24:00`, how: 'time block of an existing task' })
    // 专注没有放备注的地方
    expect(read({ kind: 'focus', taskId: task, start: `${TODAY}T10:00`, end: `${TODAY}T11:00`, note: '写得很顺' }).notes[0]).toMatch(/no place for a note/)
  })

  it('改任务、改日常块时照抄的原值不算改', () => {
    const planned = env.s.tasks.create({ title: '交表', projectId: env.project.paper, dueDate: '2026-12-25', dueTime: '18:00', estimateMinutes: 30 }).id
    const same = { title: '交表', projectId: env.project.paper, estimateMinutes: 30, archived: false }
    const was = (more: Record<string, unknown>): unknown => now(env.fresh('改一下', { items: [{ n: 1, kind: 'edit_task', taskId: planned, ...same, ...more }] })).items[0]?.was
    expect(was({ dueDate: null, dueTime: null })).toEqual({ due: { date: '2026-12-25', time: '18:00' } })
    // 只给日期、没给时刻：时刻要去掉，算改
    expect(was({ dueDate: '2026-12-25' })).toEqual({ due: { date: '2026-12-25', time: '18:00' } })
    expect(was({ dueDate: '2026-12-25', dueTime: '18:00', archived: true })).toBeUndefined()
    // 外部 Agent 核对时照旧，不说「和现在一样」：那等于让它猜日常块的标题
    expect(read({ kind: 'edit_routine', blockId: routineBlock, title: '健身' })).toMatchObject({ notes: [], items: [{ title: '健身' }] })
  })

  it('已有任务的一段带 dueDate null：说清任务自己的截止还在', () => {
    const planned = env.s.tasks.create({ title: '交表', dueDate: '2026-12-25' }).id
    const slot = { kind: 'task_block', start: `${TODAY}T20:00`, end: `${TODAY}T21:00`, dueDate: null }
    expect(read({ ...slot, taskId: planned }).notes[0]).toMatch(/keeps its own due date 2026-12-25/)
    expect(read({ ...slot, taskId: task }).notes).toEqual([])
    expect(read({ ...slot, title: '改图' }).notes).toEqual([])
  })

  it('挪动只给新的开始时长短不变；不能挪成跨零点', () => {
    expect(read({ kind: 'move', blockId: routineBlock, start: `${TODAY}T20:00` }).items[0]).toMatchObject({ start: `${TODAY}T20:00`, end: `${TODAY}T21:00` })
    expect(read({ kind: 'move', blockId: routineBlock, start: `${TODAY}T23:00` }).items[0]).toMatchObject({ end: `${TODAY}T24:00` })
    expect(errors({ kind: 'move', blockId: routineBlock, start: `${TODAY}T23:30` })[0]).toMatch(/cannot run past midnight/)
  })

  it('没给编号就补上；sameTaskAs 指着已有任务的一段，也算那个任务的；指自己不算', () => {
    const result = env.talks.checkPreview({
      items: [
        { kind: 'task_block', taskId: task, start: `${TODAY}T20:00`, end: `${TODAY}T21:00`, n: 1 },
        { n: 2, kind: 'task_block', sameTaskAs: 1, start: `${TODAY}T21:00`, end: `${TODAY}T22:00` },
        { kind: 'task_block', title: '改图', start: `${TODAY}T22:00`, end: `${TODAY}T23:00` },
      ],
    })
    expect(result.errors).toEqual([])
    expect(result.items.map(x => [x.n, x.taskId, x.title])).toEqual([[1, task, '写引言'], [2, task, '写引言'], [3, undefined, '改图']])
    expect(read({ kind: 'task_block', title: '改图', sameTaskAs: 1, start: `${TODAY}T22:00`, end: `${TODAY}T23:00` }).items[0]?.sameTaskAs).toBeUndefined()
    expect(errors({ kind: 'task_block', title: '改图', sameTaskAs: 7, start: `${TODAY}T22:00` })[0]).toMatch(/sameTaskAs must be the number/)
  })

  it('打头的那段去掉之后，后一段接着，标题和截止都还在', () => {
    const items = [
      { n: 1, kind: 'task_block', title: '写综述', start: `${TODAY}T16:00`, end: `${TODAY}T17:00`, dueDate: '2026-12-25' },
      { n: 2, kind: 'task_block', sameTaskAs: 1, start: `${TODAY}T20:00`, end: `${TODAY}T21:00` },
    ]
    const t = env.say('……', { items })
    env.talks.remove({ talkId: t.id, n: 1 })
    expect(now(env.get(t.id)).items).toMatchObject([{ n: 2, title: '写综述', due: { date: '2026-12-25', time: null } }])
    const state = env.talks.promptState(t.id)
    expect(state.preview?.items).toEqual([{ n: 2, kind: 'task_block', title: '写综述', start: `${TODAY}T20:00`, end: `${TODAY}T21:00`, dueDate: '2026-12-25' }])
    expect(state.preview?.removed).toMatchObject([{ n: 1, title: '写综述' }])
    env.talks.restore({ talkId: t.id, n: 1 })
    env.talks.write({ talkId: t.id })
    expect(env.s.tasks.list({}).filter(x => x.task.title === '写综述')).toHaveLength(1)
  })

  it('空清单当没给，预览留着', () => {
    env.say('四点到五点改图', { items: [{ n: 1, kind: 'task_block', title: '改图', start: `${TODAY}T16:00`, end: `${TODAY}T17:00` }] })
    const t = env.say('这个要多久来着', { items: [], question: { text: '说的是哪一件？' } })
    expect(rows(t)).toEqual(['1 task_block 16:00-17:00 改图'])
    expect(t.previews).toHaveLength(1)
    expect(t.question).toMatchObject({ kind: 'model', text: '说的是哪一件？', options: [] })
  })

  it('备注：新任务进任务说明，已有任务进时间块备注，日常块进自己的备注', () => {
    const at20 = { start: `${TODAY}T20:00`, end: `${TODAY}T20:30` }
    env.say('……', {
      items: [
        { n: 1, kind: 'task_block', title: '取快递', note: '东门', ...at20 }, { n: 2, kind: 'task_block', taskId: task, note: '只改第二段', ...at20 },
        { n: 3, kind: 'routine', title: '吃饭', note: '和同事', ...at20 },
      ],
    })
    const { results } = env.say('写入')
    expect(env.task('取快递')?.description).toBe('东门')
    expect(env.task('写引言')?.description).toBe('')
    expect(results.map(r => env.s.blocks.find(r.objectId ?? '')?.note)).toEqual(['', '只改第二段', '和同事'])
  })
})
