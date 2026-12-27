// 对话里程序拼的句子（agent/words.ts）：主进程只给结构化的数据，中英文都在这里核对。中文的样子以 V0.1.9 原型为准。
import { describe, expect, it } from 'vitest'
import type { Talk, TalkItem, TalkPreview } from '../../../src/shared/talk.ts'
import {
  actWord, askedWord, between, buttonWord, countWord, dayTag, dayWord, differWord, dueLine, dueShown, dueWord,
  endDue, groupItems, headingWord,
  howWord, isWrapPhrase, itemAloud, labelWord, laterWord, messageWord, monthDay, nth, offerWord, oldHow, parseSpan, pendingWord, pileWord,
  pointWord, problemWord, refusedWord, summaryWord, warnWord, whenWord, wroteWord, type Env,
} from '../../../src/app/renderer/agent/words.ts'
import { TALK_STRINGS } from '../../../src/shared/i18n/talk.ts'
import { placeholders } from '../../../src/shared/i18n/index.ts'
import { at, NOW, TZ } from './fixtures.ts'

const TODAY = '2026-11-11' // 周三
const zh: Env = { locale: 'zh', tz: TZ, now: NOW }
const en: Env = { locale: 'en', tz: TZ, now: NOW }
const both = <T>(run: (env: Env) => T): [T, T] => [run(zh), run(en)]

const paper = { id: 'prj_1', name: '论文', color: 0 }
const item = (fields: Partial<TalkItem> & Pick<TalkItem, 'kind'>): TalkItem => ({ n: 1, title: '改图', project: null, ...fields })
const span = (from: string, to: string, date = TODAY): { startAt: number; endAt: number } => ({
  startAt: at(date, from), endAt: at(date, to),
})
const preview = (items: TalkItem[], fields: Partial<TalkPreview> = {}): TalkPreview => ({
  version: 1, items, removed: [], delta: null, overlaps: [], late: [], missing: [], remarks: [], ...fields,
})
const talk = (fields: Partial<Talk> = {}): Talk => ({
  id: 'tlk_1', kind: 'say', date: TODAY, startedAt: NOW, state: 'talking', messages: [{ id: 'm1', role: 'user', at: NOW, text: '虚构的一句话' }], previews: [],
  live: true, expired: false, busy: null, question: null, offers: [], results: [], notWritten: [], problem: null,
  fresh: false, context: null,
  ...fields,
})
const result = (fields: Partial<Talk['results'][number]> = {}): Talk['results'][number] => ({
  n: 1, kind: 'task_block', objectKind: 'block', objectId: 'blk_1', title: '改图', project: null, done: false, later: [], undone: false, ...fields,
})

describe('字典', () => {
  it('对话的字典两种语言的键和占位符一致', () => {
    const { zh: cn, en: us } = TALK_STRINGS
    expect(Object.keys(us).sort()).toEqual(Object.keys(cn).sort())
    for (const key of Object.keys(cn) as Array<keyof typeof cn>) {
      expect(cn[key], key).not.toBe('')
      expect(us[key], key).not.toBe('')
      expect(placeholders(us[key]), key).toEqual(placeholders(cn[key]))
    }
  })

  it('.one 单数键：基键存在，中文一样，占位符一样', () => {
    const { zh: cn, en: us } = TALK_STRINGS
    for (const key of Object.keys(cn).filter(name => name.endsWith('.one')) as Array<keyof typeof cn>) {
      const base = key.slice(0, -'.one'.length) as keyof typeof cn
      expect(cn[key], key).toBe(cn[base])
      expect(placeholders(us[key]), key).toEqual(placeholders(us[base]))
    }
  })
})

describe('日子', () => {
  it('夹在汉字中间：数字开头的一边空一格', () => {
    expect(both(({ locale }) => between(locale, dayTag(locale, '2026-12-28', TODAY)))).toEqual([' 12-28 周一', '12-28 Mon'])
    expect(between('zh', '周五')).toBe('周五')
  })

  it('近的叫今天明天，同一周叫星期几，再远写日期', () => {
    const say = (date: string): [string, string] => both(({ locale }) => dayWord(locale, date, TODAY))
    expect(say(TODAY)).toEqual(['今天', 'today'])
    expect(say('2026-11-13')).toEqual(['后天', 'Fri'])
    expect(say('2026-11-15')).toEqual(['周日', 'Sun'])
    expect(say('2026-11-17')).toEqual(['下周二', 'next Tue'])
    expect(say('2026-11-05')).toEqual(['上周四', 'last Thu'])
    expect(say('2026-12-30')).toEqual(['12 月 30 日', 'Dec 30'])
    expect(both(({ locale }) => monthDay(locale, '2026-11-01'))).toEqual(['11 月 1 日', 'Nov 1'])
  })

  it('记录里别的日子写星期几，不在同一周写全', () => {
    expect(both(({ locale }) => dayTag(locale, '2026-11-13', TODAY))).toEqual(['周五', 'Fri'])
    expect(both(({ locale }) => dayTag(locale, '2026-11-18', TODAY))).toEqual(['11-18 周三', '11-18 Wed'])
  })

  it('时段：这天的页里不写日子；指着的标签放在行首，英文大写', () => {
    const { startAt, endAt } = span('09:00', '10:30')
    expect(both(({ locale }) => whenWord(locale, startAt, endAt, TZ, TODAY))).toEqual(['今天 09:00–10:30', 'today 09:00–10:30'])
    expect(whenWord('zh', startAt, endAt, TZ, TODAY, TODAY)).toBe('09:00–10:30')
    expect(both(env => pointWord(env, { kind: 'range', startAt, endAt }))).toEqual(['今天 09:00–10:30', 'Today 09:00–10:30'])
    expect(both(env => pointWord(env, { kind: 'day', date: '2026-11-10' }))).toEqual(['昨天', 'Yesterday'])
    expect(pointWord(en, { kind: 'task', id: 'tsk_1', label: '写引言' })).toBe('写引言')
  })

  it('截止不叫今天明天；24:00 结束的当成那一天', () => {
    expect(both(({ locale }) => dueWord(locale, { date: '2026-11-12', time: '18:00' }, TODAY))).toEqual(['周四 18:00', 'Thu 18:00'])
    expect(endDue(at('2026-11-12', '00:00'), TZ)).toEqual({ date: TODAY, time: null })
    expect(endDue(at(TODAY, '16:00'), TZ)).toEqual({ date: TODAY, time: '16:00' })
  })
})

describe('写入方式', () => {
  it.each<[Partial<TalkItem> & Pick<TalkItem, 'kind'>, string, string]>([
    [{ kind: 'task' }, '新建任务', 'New task'],
    [{ kind: 'task_block' }, '时间块（新建任务）', 'Time block (new task)'],
    [{ kind: 'task_block', done: true }, '时间块（新建任务并标为完成）', 'Time block (new task, marked done)'],
    [{ kind: 'task_block', taskId: 'tsk_1' }, '时间块（已有任务）', 'Time block (existing task)'],
    [{ kind: 'task_block', taskId: 'tsk_1', reopen: true }, '时间块（重开已完成任务）', 'Time block (reopens a finished task)'],
    [{ kind: 'task_block', sameAs: 2 }, '时间块（同第 2 条任务）', 'Time block (same task as item 2)'],
    [{ kind: 'routine' }, '日常块', 'Routine block'],
    [{ kind: 'focus' }, '专注记录（无任务）', 'Focus record (no task)'],
    [{ kind: 'focus', project: paper }, '专注记录（补建任务并标为完成）', 'Focus record (adds a task, marked done)'],
    [{ kind: 'move' }, '改时间', 'Change time'],
    [{ kind: 'status', status: 'doing' }, '改状态为进行中', 'Mark as in progress'],
    [{ kind: 'edit_task', archived: true }, '归档任务，可以恢复', 'Archive the task (can be restored)'],
    [{ kind: 'edit_task', was: { title: '旧', due: null } }, '改标题、截止', 'Change title, due date'],
    [{ kind: 'edit_task', due: null, was: { due: { date: TODAY, time: null } } }, '去掉截止', 'Remove due date'],
    [{ kind: 'edit_task', estimateMinutes: 45 }, '改预计', 'Change estimate'],
    [{ kind: 'edit_routine', was: { title: '睡觉' } }, '改标题', 'Change title'],
    [{ kind: 'note' }, '记在 收件箱', 'Goes in Inbox'],
    [{ kind: 'note', target: { kind: 'task', id: 'tsk_1', title: '写引言' } }, '记在 写引言', 'Goes in 写引言'],
    [{ kind: 'rule', file: 'AGENTS.md' }, '改规则', 'Change rules'],
  ])('%o', (fields, inZh, inEn) => {
    expect(both(({ locale }) => howWord(locale, item(fields)))).toEqual([inZh, inEn])
  })

  it('和上一版比：从专注改成时间块，旧的写法拼得出来；没变是 null', () => {
    const now = item({ kind: 'task_block', project: paper, changed: { kind: 'focus' } })
    expect(both(({ locale }) => oldHow(locale, now))).toEqual(['专注记录（补建任务并标为完成）', 'Focus record (adds a task, marked done)'])
    expect(oldHow('zh', item({ kind: 'task_block', changed: { done: true } }))).toBe('时间块（新建任务并标为完成）')
    expect(oldHow('zh', item({ kind: 'task_block', changed: { title: '旧' } }))).toBeNull()
  })

  it('时段那一格写动作：放不下的改几处合成一个词', () => {
    expect(both(({ locale }) => actWord(locale, item({ kind: 'status', status: 'done' })))).toEqual(['标为完成', 'Mark done'])
    const many = item({ kind: 'edit_task', was: { title: '旧', due: null, project: null } })
    expect(both(({ locale }) => actWord(locale, many))).toEqual(['改几处', 'Edit'])
    expect(actWord('zh', item({ kind: 'task_block' }))).toBeNull()
  })

  it('截止：跟着时段一起挪的写清楚，同一个任务的第二段不重复写', () => {
    const due = { date: TODAY, time: '16:00' }
    const moved = item({ kind: 'move', ...span('15:00', '16:00'), due, dueFollows: true })
    expect(both(env => dueLine(env, moved, due))).toEqual(['截止一起改到 16:00', 'Due date moves to 16:00'])
    expect(both(env => dueLine(env, item({ kind: 'task', due }), due))).toEqual(['截止 周三 16:00', 'Due Wed 16:00'])
    const items = [item({ kind: 'task_block', due }), item({ n: 2, kind: 'task_block', sameAs: 1, due })]
    expect(items.map(one => dueShown(one, items))).toEqual([due, null])
  })
})

describe('预览的头、改动、条数', () => {
  const two = [item({ kind: 'task_block', ...span('13:00', '14:30') }), item({ n: 2, kind: 'routine', title: '睡觉', ...span('14:00', '15:00') })]

  it('一天、两天、几天、都没有时段', () => {
    const head = (items: TalkItem[]): [string, string] => both(({ locale }) => headingWord(locale, preview(items), TZ))
    expect(head(two)).toEqual(['11-11 周三 · 2 条', '11-11 Wed · 2 items'])
    expect(head([...two, item({ n: 3, kind: 'routine', ...span('09:00', '10:00', '2026-11-12') })])).toEqual(['11-11 周三、11-12 周四 · 3 条', '11-11 Wed, 11-12 Thu · 3 items'])
    const days = ['2026-11-11', '2026-11-12', '2026-11-13'].map((date, i) => item({ n: i + 1, kind: 'routine', ...span('09:00', '10:00', date) }))
    expect(head(days)).toEqual(['11-11 周三 等 3 天 · 3 条', '3 days from 11-11 Wed · 3 items'])
    expect(head([item({ kind: 'task' })])).toEqual(['1 条', '1 item'])
  })

  it('改了什么', () => {
    const say = (delta: TalkPreview['delta']): [string, string] => both(({ locale }) => summaryWord(locale, preview(two, { delta })))
    expect(say(null)).toEqual(['', ''])
    expect(say({ changed: [], added: [], removed: [] })).toEqual(['和刚才一样', 'No changes'])
    expect(say({ changed: [1, 2], added: [3], removed: [] })).toEqual(['改了第 1、2 条，加了第 3 条', 'Changed items 1 and 2, added item 3'])
  })

  it('条数里想法另算', () => {
    expect(both(({ locale }) => countWord(locale, preview([...two, item({ n: 3, kind: 'note' })])))).toEqual(['2 条和 1 条想法', '2 items and 1 note'])
    expect(both(({ locale }) => nth(locale, [1, 3, 4]))).toEqual(['第 1、3、4 条', 'items 1, 3 and 4'])
  })
})

describe('写入的按钮', () => {
  const say = (items: TalkItem[], fields: Partial<TalkPreview> = {}, more: Partial<Talk> = {}): [string, string] =>
    both(env => buttonWord(env, talk(more), preview(items, fields)))
  const today = item({ kind: 'task_block', ...span('13:00', '14:30') })

  it('数全内容，别的日子的说出来', () => {
    expect(say([today])).toEqual(['写入 1 条', 'Save 1 item'])
    expect(say([today, item({ n: 2, kind: 'note' }), item({ n: 3, kind: 'rule' })])).toEqual(['写入 1 条和 1 条想法，改规则', 'Save 2 + rules'])
    expect(say([today, item({ n: 2, kind: 'routine', ...span('09:00', '10:00', '2026-11-13') })])).toEqual(['写入 2 条，含周五', 'Save 2, incl. Fri'])
    const far = ['2026-11-12', '2026-11-13', '2026-12-30'].map((date, i) => item({ n: i + 1, kind: 'routine', ...span('09:00', '10:00', date) }))
    expect(say(far)).toEqual(['写入 3 条，含别的日子', 'Save 3, incl. other days'])
    expect(say([item({ kind: 'routine', ...span('09:00', '10:00', '2026-12-30') })])[0]).toBe('写入 1 条，含别的日子')
  })

  it('缺东西时写还差什么；没结束的专注写几点以后', () => {
    expect(say([today], { missing: [{ n: 1, what: 'duration' }, { n: 2, what: 'title' }] })).toEqual(['还差第 2 条的标题、第 1 条的时长', 'Needs a title for item 2, a length for item 1'])
    expect(say([item({ kind: 'focus', waitUntil: at(TODAY, '16:00') })])).toEqual(['16:00 结束后才能写', 'Can be saved after 16:00'])
  })

  it('全是同一种动作时写那个动作，只有规则时写改规则，没写成的写再写', () => {
    expect(say([item({ kind: 'edit_task', archived: true })])).toEqual(['归档', 'Archive'])
    expect(say([1, 2].map(n => item({ n, kind: 'status', status: 'done' })))).toEqual(['标为完成 2 条', 'Mark done: 2 items'])
    expect(say([item({ kind: 'rule' })])).toEqual(['改规则', 'Change rules'])
    expect(say([{ ...today, failed: { code: 'daybook/db/write-failed' } }])).toEqual(['再写 1 条', 'Retry 1 item'])
  })

  it('还问着截止时写入：说清楚截止不动', () => {
    expect(say([today], {}, { question: { kind: 'late', items: [1], options: [] } })).toEqual(['写入 1 条，截止不改', 'Save 1, keep due date'])
  })
})

describe('重叠、晚于截止、重查', () => {
  const clash = (n: number, from: string, to: string, other: TalkPreview['overlaps'][number]['with']): TalkPreview['overlaps'][number] => ({ n, ...span(from, to), with: other })

  it('写在那一条下面，几处合成一行', () => {
    const data = preview([], {
      overlaps: [clash(2, '14:00', '14:30', { n: 1 }), clash(2, '14:40', '15:00', { title: '周会', pending: false }), clash(3, '16:00', '17:00', { title: '改图', pending: true })],
      late: [{ n: 2, due: { date: '2026-11-09', time: null } }],
    })
    expect(both(env => warnWord(env, data, 2))).toEqual([
      '14:00–14:30 和第 1 条、14:40–15:00 和「周会」重叠；晚于截止（周一）',
      'Overlaps item 1 (14:00–14:30), “周会” (14:40–15:00); ends after the due date (Mon)',
    ])
    expect(both(env => warnWord(env, data, 3))).toEqual(['16:00–17:00 和还没确认的「改图」重叠', 'Overlaps unconfirmed “改图” (16:00–17:00)'])
    expect(warnWord(zh, data, 1)).toBeNull()
    expect(both(({ locale }) => pileWord(locale, data))).toEqual(['2 条有重叠或晚于截止', '2 items overlap or end after the due date'])
  })

  it('超过三处的写共几处', () => {
    const many = preview([], { overlaps: ['a', 'b', 'c', 'd'].map(title => clash(1, '14:00', '15:00', { title, pending: false })) })
    expect(warnWord(zh, many, 1)).toBe('14:00–15:00 和「a」、14:00–15:00 和「b」、14:00–15:00 和「c」等 4 处重叠')
  })

  it('写之前重查：每种原因都有话', () => {
    expect(both(({ locale }) => differWord(locale, { n: 1, reason: 'moved', ...span('09:00', '10:00') }, TZ))).toEqual(['这一块刚才被挪过，现在是 09:00–10:00', 'this block has just been moved to 09:00–10:00'])
    for (const reason of ['moved', 'removed', 'archived', 'done', 'changed', 'now-past', 'overlap', 'rule-changed'] as const) {
      for (const text of both(({ locale }) => differWord(locale, { n: 1, reason }, TZ))) expect(text).not.toContain('talk.')
    }
  })
})

describe('问题和它要你点的', () => {
  const open = talk({ previews: [preview([item({ title: '和导师碰面', kind: 'task_block', startAt: at('2026-11-12', '15:00'), endAt: at('2026-11-12', '16:00') })])] })

  it('问多久、问标题、问截止要不要一起改', () => {
    const duration = both(env => askedWord(env, open, { kind: 'duration', items: [1], options: [{ id: 'a', minutes: 30 }, { id: 'b', minutes: 45 }] }))
    expect(duration.map(one => [one.text, ...one.options.map(option => option.label)])).toEqual([
      ['「和导师碰面」大概多久？', '半小时', '45 分钟'], ['About how long is “和导师碰面”?', 'Half an hour', '45 min'],
    ])
    // 找不到标题时说第几条，不加引号
    expect(both(env => askedWord(env, open, { kind: 'duration', items: [2], options: [] }).text)).toEqual(['第 2 条大概多久？', 'About how long is item 2?'])
    expect(both(env => askedWord(env, open, { kind: 'title', items: [2], options: [] }).text)).toEqual(['第 2 条是什么事？', 'What is item 2?'])
    const options = [{ id: 'a', move: true }, { id: 'b', move: false }]
    const late = both(env => askedWord(env, open, { kind: 'late', items: [1], options }))
    expect(late.map(one => [one.text, ...one.options.map(option => option.label)])).toEqual([
      ['第 1 条晚于截止，截止一起改到周四 16:00 吗？', '一起改到周四 16:00', '不改'],
      ['This is after the due date (item 1). Move the due date to Thu 16:00 too?', 'Move it to Thu 16:00', 'Keep it'],
    ])
    expect(askedWord(zh, open, { kind: 'late', items: [1, 2], options }).text).toBe('第 1、2 条晚于截止，截止一起改到各自结束的时间吗？')
  })

  it('模型问的原样；撤不了的列出来再问', () => {
    expect(askedWord(en, open, { kind: 'model', text: '是哪一个？', options: [{ id: 'a', label: '甲' }] })).toEqual({ text: '是哪一个？', items: [], options: [{ id: 'a', label: '甲' }] })
    const asked = both(env => askedWord(env, open, { kind: 'undo', refused: [{ n: 1, title: '改图', reason: 'done' }], options: [{ id: 'a', force: true }] }))
    expect(asked.map(one => [one.text, one.options[0]?.label])).toEqual([
      ['「改图」你后来勾了完成。还是要撤回吗？', '仍然撤回'], ['You have since marked “改图” done. Undo anyway?', 'Undo anyway'],
    ])
  })

  it('删掉、开始专注的那一行', () => {
    const offer = { id: 'o1', action: 'remove-block' as const, title: '睡觉', done: false }
    expect(both(env => offerWord(env, { ...offer, ...span('14:00', '15:00') }))).toEqual(['14:00–15:00　睡觉', '14:00–15:00　睡觉'])
    expect(both(env => offerWord(env, { ...offer, ...span('14:00', '15:00', '2026-11-12') }))).toEqual(['明天 14:00–15:00　睡觉', 'Tomorrow 14:00–15:00　睡觉'])
    expect(offerWord(zh, offer)).toBe('睡觉')
  })
})

describe('程序自己的回话', () => {
  it('正文是空的，字由界面按语言拼；模型的话原样', () => {
    const say = (notice: NonNullable<Talk['messages'][number]['notice']>) => both(env => messageWord(env.locale, { id: 'm', role: 'agent', at: NOW, text: '', notice }))
    expect(say({ kind: 'held' })).toEqual(['好，先不写。', 'OK, nothing is written yet.'])
    expect(say({ kind: 'undone', title: '改图' })).toEqual(['撤回了「改图」。', 'Undid “改图”.'])
    for (const kind of ['nothing-pending', 'nothing-to-undo', 'missing'] as const) for (const text of say({ kind })) expect(text).not.toBe('')
    expect(messageWord('zh', { id: 'm', role: 'agent', at: NOW, text: '先做论文' })).toBe('先做论文')
  })
})

describe('写入以后', () => {
  it('写了几条', () => {
    expect(both(({ locale }) => wroteWord(locale, talk({ results: [result(), result({ n: 2, undone: true })] })))).toEqual(['已写入 1 条', 'Saved 1 item'])
    expect(both(({ locale }) => wroteWord(locale, talk({ changedCount: 2 })))).toEqual(['改了 2 条', 'Changed 2 items'])
    expect(both(({ locale }) => wroteWord(locale, talk({ results: [result({ kind: 'rule', objectKind: 'rule' })] })))).toEqual(['规则改好了', 'Rules updated'])
  })

  it('后来的变化：换了天写哪天几点，同一天写新的时段', () => {
    const row = { startAt: at(TODAY, '17:00') }
    const later = (one: Talk['results'][number]['later'][number]): [string | null, string | null] => both(env => laterWord(env, { ...row, later: [one] }))
    expect(later({ what: 'moved', ...span('10:00', '11:00', '2026-11-12') })).toEqual(['后来挪到周四 10:00', 'later moved to Thu 10:00'])
    expect(later({ what: 'moved', ...span('19:00', '20:00') })).toEqual(['后来挪到 19:00–20:00', 'later moved to 19:00–20:00'])
    expect(later({ what: 'moved', ...span('17:00', '19:00') })).toEqual(['后来改到 17:00–19:00', 'later changed to 17:00–19:00'])
    expect(later({ what: 'removed' })).toEqual(['后来删了', 'later deleted'])
    expect(laterWord(zh, { ...row, later: [] })).toBeNull()
  })

  it('撤不了的原因', () => {
    expect(both(env => refusedWord(env, [{ n: 1, title: '改图', reason: 'moved', ...span('19:00', '20:00') }]))).toEqual(['「改图」你后来挪到了今天 19:00–20:00', 'You have since moved “改图” to today 19:00–20:00'])
    for (const reason of ['moved', 'done', 'status', 'edited', 'has-more', 'rule-changed'] as const) {
      for (const text of both(env => refusedWord(env, [{ n: 1, title: '改图', reason }]))) expect(text).toContain('改图')
    }
  })

  it('没说完的一段现在怎么样了、叫什么', () => {
    const live = talk({ previews: [preview([item({ kind: 'task_block', title: '审稿', ...span('10:00', '11:00', '2026-11-13') })])] })
    expect(both(({ locale }) => pendingWord(locale, live))).toEqual(['1 条还没确认', '1 item not confirmed'])
    expect(both(({ locale }) => pendingWord(locale, { ...live, busy: { since: NOW, step: 'reading-tasks' } }))).toEqual(['在看任务', 'Looking at your tasks'])
    expect(pendingWord('zh', { ...live, expired: true })).toBeNull()
    expect(both(({ locale }) => labelWord(locale, live, TZ, TODAY))).toEqual(['周五 审稿', 'Fri 审稿'])
    expect(labelWord('zh', talk({ live: false }), TZ, TODAY)).toBe('虚构的一句话')
  })

  it('没有回应、dsh 没开、出错的原因', () => {
    expect(both(({ locale }) => problemWord(locale, { kind: 'failed', error: { code: 'daybook/llm/timeout' } }, null))).toEqual(['没有回应', 'No response'])
    expect(problemWord('zh', { kind: 'failed', error: { code: 'daybook/llm/no-model' } }, null)).not.toBe('没有回应')
    expect(both(({ locale }) => problemWord(locale, { kind: 'offline' }, null))).toEqual(['dsh 没开，这句还没看', 'dsh isn’t running, so this hasn’t been read'])
    expect(problemWord('zh', { kind: 'offline' }, 'no-agent')).toBe('dsh 的 Agent 用不了，这句还没看')
  })
})

describe('清单', () => {
  it('按天分组，没有时段的放最后，念出来带上时段', () => {
    const items = [item({ kind: 'task' }), item({ n: 2, kind: 'routine', ...span('09:00', '10:00', '2026-11-12') }), item({ n: 3, kind: 'routine', startAt: at(TODAY, '09:00') })]
    expect(groupItems(items, TZ).map(group => [group.date, group.items.map(one => one.n)])).toEqual([[TODAY, [3]], ['2026-11-12', [2]], [null, [1]]])
    expect(both(({ locale }) => itemAloud(locale, items[1]!, TZ))).toEqual(['第 2 条，改图，09:00 到 10:00', 'Item 2, 改图, 09:00 to 10:00'])
    expect(both(({ locale }) => itemAloud(locale, items[2]!, TZ))).toEqual(['第 3 条，改图，09:00 开始，还不知道多久', 'Item 3, 改图, starts 09:00, length unknown'])
  })

  it('说「收个尾」是打开页面上的入口', () => {
    expect(['收个尾', '收尾吧。', 'Wrap up', 'wrap things up'].map(isWrapPhrase)).toEqual([true, true, true, true])
    expect(['收尾工作两点到三点', 'wrap up the paper at 3'].map(isWrapPhrase)).toEqual([false, false])
  })
})

describe('键入的时段', () => {
  const now = span('14:00', '15:00')
  const read = (text: string, target: { startAt: number; endAt?: number } = now): string | null => {
    const out = parseSpan(text, target, TZ)
    const clock = (ms: number | undefined): string => (ms === undefined ? '' : new Date(ms + 8 * 3_600_000).toISOString().slice(11, 16))
    return out === null ? null : `${clock(out.startAt)}-${clock(out.endAt)}`
  }

  it('只改开始时长度不变；写了两头照写的来；只写多久改结束', () => {
    expect(read('13:30')).toBe('13:30-14:30')
    expect(read('13：30–15：00')).toBe('13:30-15:00')
    expect(read('1330-15')).toBe('13:30-15:00')
    expect(read('–16:00')).toBe('14:00-16:00')
    for (const text of ['一个半小时', '1.5小时', '90 分钟', '1h 30m', '1.5 h', '90 min']) expect(read(text), text).toBe('-15:30')
  })

  it('还没说多久时单写一个时刻是结束；看不懂、结束早于开始不收', () => {
    expect(read('16点', { startAt: now.startAt })).toBe('-16:00')
    expect(read('13:00', { startAt: now.startAt })).toBeNull()
    expect(['晚点', '15:00-14:00', '25:00'].map(text => read(text))).toEqual([null, null, null])
  })
})
