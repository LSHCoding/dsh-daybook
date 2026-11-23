import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildSnippet, ftsPhrase, likePattern, searchTerms } from '../../../src/app/main/domain/search.ts'
import { tx } from '../../../src/app/main/store/db.ts'
import type { SearchQuery } from '../../../src/shared/types.ts'
import { at, count, createEnv, expectError, fakeId, HOUR, NEW_YORK, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv
let projectId: string
let taskId: string

beforeEach(() => {
  env = createEnv()
  projectId = env.s.projects.create({ name: '完成一个小规模方案验证', intent: '验证最小对照能否复现' }).project.id
  taskId = env.s.tasks.create({ title: '实现最小对照', projectId, description: '先写评价标准' }).id
})

afterEach(() => {
  env.close()
})

function query(text: string, over: Partial<SearchQuery> = {}): SearchQuery {
  return { text, includeInbox: true, includeArchived: false, limit: 50, offset: 0, ...over }
}

const ids = (text: string, over: Partial<SearchQuery> = {}): string[] => env.s.search.query(query(text, over)).hits.map(h => h.id)

function note(body: string, target: Parameters<TestEnv['s']['entries']['create']>[0]['target'] = { kind: 'inbox' }): string {
  env.clock.now += 1000
  return env.s.entries.create({ body, target }).id
}

describe('查询词处理', () => {
  it('切词规范化：全角转半角、转小写、去重', () => {
    expect(searchTerms('  ＡＢＣ　Baseline  abc  ')).toEqual(['abc', 'baseline'])
    expect(searchTerms('   ')).toEqual([])
  })

  it('FTS5 字符串：两侧双引号，词里的双引号写成两个', () => {
    expect(ftsPhrase('c++')).toBe('"c++"')
    expect(ftsPhrase('say"hi')).toBe('"say""hi"')
  })

  it('LIKE 模式：%、_、转义符先转义', () => {
    const backslash = String.fromCharCode(92)
    expect(likePattern('50%')).toBe(`%50${backslash}%%`)
    expect(likePattern('a_b')).toBe(`%a${backslash}_b%`)
    expect(likePattern(`a${backslash}b`)).toBe(`%a${backslash}${backslash}b%`)
    expect(likePattern('评价')).toBe('%评价%')
  })
})

describe('全文搜索（R-05、AT-12）', () => {
  it('中文两字词（LIKE）、三字以上（trigram）、英文大小写、全角半角', () => {
    const a = note('今天原本要实现，但发现评价标准还没有明确。', { kind: 'task', id: taskId })
    const b = note('Baseline 跑通了，下一步写 BENCHMARK。')
    const c = note('全角字母ＡＩ和数字２０２６也能搜')
    expect(ids('评价')).toEqual([a, taskId])
    expect(ids('评价标准')).toEqual([a, taskId])
    expect(ids('baseline')).toEqual([b])
    expect(ids('BaseLine')).toEqual([b])
    expect(ids('benchmark')).toEqual([b])
    expect(ids('ai')).toEqual([c])
    expect(ids('ＡＩ')).toEqual([c])
    expect(ids('2026')).toEqual([c])
    expect(ids('不存在的词')).toEqual([])
  })

  it('多个词取交集（长词与短词混合）', () => {
    const both = note('评价标准已写完，实现还没开始')
    note('只有评价')
    note('只有实现')
    // 任务「实现最小对照」的说明里有「评价标准」，两个词都命中
    expect(ids('评价 实现')).toEqual([both, taskId])
    expect(ids('评价标准 实现')).toEqual([both, taskId])
    expect(ids('评价标准 已写完')).toEqual([both])
  })

  it('c++、a-b、"、AND、NEAR(、* 作为检索词不报错且结果正确（审查 API I-5）', () => {
    const cpp = note('用 c++ 重写了解析器')
    const ab = note('做了一次 a-b test')
    const quoted = note('他说 "先别扩大范围"')
    const and = note('cats AND dogs')
    const near = note('调用 NEAR( 语法')
    const star = note('5 * 3 = 15')
    // 搜索是子串匹配：只要原文里没有这些字符序列就不该命中
    note('普通的记录 c plus b')
    expect(ids('c++')).toEqual([cpp])
    expect(ids('a-b')).toEqual([ab])
    expect(ids('"')).toEqual([quoted])
    expect(ids('"先别')).toEqual([quoted])
    expect(ids('AND')).toEqual([and])
    expect(ids('NEAR(')).toEqual([near])
    expect(ids('*')).toEqual([star])
    expect(ids('OR')).toEqual([])
  })

  it('控制字符（粘贴来的 U+0000 等）当分隔符：查询不报错；正文里 U+0000 之后的字也搜得到', () => {
    const nul = String.fromCharCode(0)
    const bell = String.fromCharCode(7)
    // 正文里的 U+0000：保存时去掉（node:sqlite 读回时会在它那里截断）；LIKE 也只比到它为止，两字词「之后」原本搜不到
    const withNul = note(`粘贴的${nul}二进制之后还有字`)
    const withBell = note(`响铃${bell}之前`)
    const pasted = note('pasted text from a pdf')
    expect(searchTerms(`pasted${nul}text`)).toEqual(['pasted', 'text'])
    expect(searchTerms(`ab${nul}`)).toEqual(['ab'])
    expect(searchTerms(`${bell}评价${String.fromCharCode(127)}`)).toEqual(['评价'])
    // 查询词里带 U+0000：原来 FTS5 报「unterminated string」（daybook/internal）
    expect(ids(`pasted${nul}text`)).toEqual([pasted])
    expect(ids(`text${nul}`)).toEqual([pasted])
    expect(ids(`之后${nul}`)).toEqual([withNul])
    expect(ids('之后')).toEqual([withNul])
    expect(ids('二进制之后')).toEqual([withNul])
    expect(ids(nul)).toEqual([])
    // 其他控制字符原样保存，索引里当空白
    expect(ids('之前')).toEqual([withBell])
    expect(ids(`响铃${bell}之前`)).toEqual([withBell])
    expect(env.s.search.query(query('之后')).hits[0]?.snippet).toBe('粘贴的二进制之后还有字')
  })

  it('% 和 _ 只匹配字面字符，不当通配符', () => {
    const percent = note('完成度 100%')
    const underscore = note('变量名 max_len')
    note('完成度 1000')
    note('变量名 maxlen')
    expect(ids('%')).toEqual([percent])
    expect(ids('_')).toEqual([underscore])
    expect(ids('0%')).toEqual([percent])
  })

  it('任务的标题与说明、项目的名称与意图都能搜到', () => {
    expect(ids('最小对照')).toEqual([taskId, projectId])
    expect(ids('复现')).toEqual([projectId])
    const hits = env.s.search.query(query('最小对照')).hits
    expect(hits[0]).toMatchObject({ kind: 'task', taskId, taskTitle: '实现最小对照', projectId, projectName: '完成一个小规模方案验证', sourceKind: null })
    expect(hits[1]).toMatchObject({ kind: 'project', taskId: null, projectId, projectName: '完成一个小规模方案验证' })
  })

  it('结果带归属与时间（AT-12）', () => {
    const session = env.s.sessions.start({ taskId })
    const id = note('会话里写的旧记录', { kind: 'session', id: session.id })
    const hit = env.s.search.query(query('旧记录')).hits[0]
    expect(hit).toMatchObject({ kind: 'entry', id, taskId, taskTitle: '实现最小对照', projectId, projectName: '完成一个小规模方案验证', sourceKind: 'user' })
    expect(hit?.at).toBe(env.clock.now)
  })

  it('空查询没有结果；参数不合格报 invalid-params', () => {
    note('随便')
    expect(env.s.search.query(query('   '))).toEqual({ hits: [], hasMore: false })
    expectError(() => env.s.search.query(query('x', { limit: 0 })), 'daybook/invalid-params', 'limit')
    expectError(() => env.s.search.query(query('x', { from: '2026-11-12', to: '2026-11-11' })), 'daybook/invalid-params', 'to')
    expectError(() => env.s.search.query(query('x', { from: '2026-02-30' })), 'daybook/invalid-params', 'from')
    expectError(() => env.s.search.query({ text: 'x' } as SearchQuery), 'daybook/invalid-params', 'includeInbox')
  })
})

describe('过滤条件', () => {
  it('项目、任务、来源类型、收件箱、已归档', () => {
    const other = env.s.projects.create({ name: '周会纪要' }).project.id
    const otherTask = env.s.tasks.create({ title: '整理纪要', projectId: other }).id
    const inTask = note('关键词 甲', { kind: 'task', id: taskId })
    const inProject = note('关键词 乙', { kind: 'project', id: projectId })
    const inOther = note('关键词 丙', { kind: 'task', id: otherTask })
    const inInbox = note('关键词 丁')
    const conversationId = fakeId('cnv', 1)
    env.clock.now += 1000
    const ai = env.s.entries.create({ body: '关键词 戊', target: { kind: 'task', id: taskId } }, { sourceKind: 'ai_conversation', sourceRef: conversationId }).id

    expect(ids('关键词').sort()).toEqual([inTask, inProject, inOther, inInbox, ai].sort())
    expect(ids('关键词', { projectId }).sort()).toEqual([inTask, inProject, ai].sort())
    expect(ids('关键词', { taskId }).sort()).toEqual([inTask, ai].sort())
    expect(ids('关键词', { sourceKinds: ['ai_conversation'] })).toEqual([ai])
    expect(ids('关键词', { sourceKinds: ['user'] }).sort()).toEqual([inTask, inProject, inOther, inInbox].sort())
    expect(ids('关键词', { includeInbox: false })).not.toContain(inInbox)

    env.s.projects.archive({ id: other })
    expect(ids('关键词')).not.toContain(inOther)
    expect(ids('关键词', { includeArchived: true })).toContain(inOther)
    expect(ids('纪要')).toEqual([])
    expect(ids('纪要', { includeArchived: true }).sort()).toEqual([otherTask, other].sort())
    env.s.tasks.archive({ id: taskId })
    expect(ids('关键词').sort()).toEqual([inProject, inInbox].sort())
  })

  it('来源类型选了部分时只搜记录，选全三种等于不过滤', () => {
    const entry = note('最小对照的记录')
    expect(ids('最小对照', { sourceKinds: ['user'] })).toEqual([entry])
    expect(ids('最小对照', { sourceKinds: ['user', 'ai_conversation', 'review_insight'] })).toEqual([entry, taskId, projectId])
  })

  it('日期范围按本机日历日，含首尾两天（C-05）', () => {
    env.clock.now = at(SHANGHAI, '2026-11-09', '23:30')
    const d9 = env.s.entries.create({ body: '日期 九号', target: { kind: 'inbox' } }).id
    env.clock.now = at(SHANGHAI, '2026-11-10', '00:10')
    const d10 = env.s.entries.create({ body: '日期 十号', target: { kind: 'inbox' } }).id
    env.clock.now = at(SHANGHAI, '2026-11-11', '23:59')
    const d11 = env.s.entries.create({ body: '日期 十一号', target: { kind: 'inbox' } }).id
    env.clock.now = at(SHANGHAI, '2026-11-12', '00:00')
    const d12 = env.s.entries.create({ body: '日期 十二号', target: { kind: 'inbox' } }).id
    expect(ids('日期', { from: '2026-11-10', to: '2026-11-11' }).sort()).toEqual([d10, d11].sort())
    expect(ids('日期', { from: '2026-11-11' }).sort()).toEqual([d11, d12].sort())
    expect(ids('日期', { to: '2026-11-09' })).toEqual([d9])
    // 同样的记录在纽约的日历日上分布不同：上海 11-10 00:10 是纽约 11-09 11:10
    env.clock.tz = NEW_YORK
    expect(ids('日期', { from: '2026-11-09', to: '2026-11-09' }).sort()).toEqual([d9, d10].sort())
    expect(ids('日期', { from: '2026-11-11', to: '2026-11-11' }).sort()).toEqual([d11, d12].sort())
  })
  it.each(['from', 'to', 'both'] as const)('允许日历上界 9999-12-31 作为日期过滤（%s）', (edge) => {
    env.clock.now = at(SHANGHAI, '9999-12-30', '23:59')
    const previous = note('末日 前一天')
    env.clock.now = at(SHANGHAI, '9999-12-31', '00:00')
    const latest = note('末日 当天')
    const maxDate = '9999-12-31'
    const dates = edge === 'both' ? { from: maxDate, to: maxDate } : { [edge]: maxDate }
    expect(ids('末日', dates)).toEqual(edge === 'to' ? [latest, previous] : [latest])
    expect(ids('末日', { ...dates, from: '1900-01-01' })).toEqual([latest, previous])
  })
})

describe('排序、分页与片段', () => {
  it('按时间倒序；limit / offset / hasMore', () => {
    const created = Array.from({ length: 7 }, (_, i) => note(`分页 第${i}条`))
    const first = env.s.search.query(query('分页', { limit: 3 }))
    expect(first.hits.map(h => h.id)).toEqual(created.slice(-3).reverse())
    expect(first.hasMore).toBe(true)
    const last = env.s.search.query(query('分页', { limit: 3, offset: 6 }))
    expect(last.hits.map(h => h.id)).toEqual([created[0]])
    expect(last.hasMore).toBe(false)
  })

  it('片段从原文截取，命中位置前后各约 40 个字，被截掉的一侧加省略号', () => {
    const before = '前'.repeat(60)
    const after = '后'.repeat(60)
    note(`${before}关键所在${after}`)
    const snippet = env.s.search.query(query('关键所在')).hits[0]?.snippet ?? ''
    expect(snippet).toBe(`…${'前'.repeat(40)}关键所在${'后'.repeat(40)}…`)
    // 原文的全角字符原样保留；换行压成空格
    note(`第一行${String.fromCharCode(10)}全角ＡＢＣ在这里`)
    expect(env.s.search.query(query('abc')).hits[0]?.snippet).toBe('第一行 全角ＡＢＣ在这里')
  })

  it('buildSnippet：找不到命中位置时取开头', () => {
    expect(buildSnippet('短文本', ['不在'])).toBe('短文本')
    expect(buildSnippet('甲'.repeat(100), ['不在'])).toBe(`${'甲'.repeat(80)}…`)
    expect(buildSnippet('ﬁle name', ['file'])).toBe('ﬁle name')
  })
})

describe('索引维护（7.5、审查 API G-17）', () => {
  it('改正文后旧文本搜不到；删除后搜不到；search_map 与索引行一一对应', () => {
    const id = note('旧的正文内容')
    env.s.entries.update({ id, body: '新的正文内容' })
    expect(ids('旧的正文')).toEqual([])
    expect(ids('新的正文')).toEqual([id])
    env.s.tasks.update({ id: taskId, title: '换了标题', description: '' })
    expect(ids('最小对照')).toEqual([projectId])
    expect(ids('换了标题')).toEqual([taskId])
    env.s.entries.remove({ id })
    expect(ids('正文内容')).toEqual([])
    expect(count(env.db, 'search_map')).toBe(count(env.db, 'search_index'))
    expect(count(env.db, 'search_map', "kind = 'entry'")).toBe(0)
    expect(count(env.db, 'search_map', "kind = 'task'")).toBe(1)
  })

  it('同一事务里维护索引：写入失败时索引也不留', () => {
    expectError(() => env.s.entries.create({ body: '不会留下', target: { kind: 'task', id: fakeId('tsk', 7) } }), 'daybook/entry/target-invalid')
    expect(ids('不会留下')).toEqual([])
    expect(count(env.db, 'search_map')).toBe(count(env.db, 'search_index'))
  })

  it('一千条记录里的两字词也在毫秒级返回首屏', () => {
    // 一个事务里写完（每条单独提交要逐次落盘，只会拖慢测试）
    tx(env.db, () => {
      for (let i = 0; i < 1000; i++) note(`第 ${i} 条 ${i % 10 === 0 ? '评价' : '其他'} 记录`)
    })
    const started = performance.now()
    const result = env.s.search.query(query('评价', { limit: 50 }))
    expect(performance.now() - started).toBeLessThan(500)
    expect(result.hits).toHaveLength(50)
    expect(result.hasMore).toBe(true)
    expect(env.clock.now - at(SHANGHAI, '2026-11-11', '09:00')).toBeLessThan(HOUR)
  })
})
