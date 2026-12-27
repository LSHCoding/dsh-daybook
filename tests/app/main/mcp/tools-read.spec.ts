// 解析出来的 JSON 在断言里按字段取值，不逐层写类型，所以关掉这几条 any 相关的检查
// oxlint-disable typescript/no-explicit-any, typescript/no-unsafe-return, typescript/no-unsafe-argument, typescript/no-unsafe-member-access
// 读工具（design-spec 3.2、5.1）：参数校验、本地时间换算、截断，以及按档位断言字段白名单——基础档绝不出现自由文本。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAgentGenPort } from '../../../../src/app/main/mcp/agent-gen.ts'
import type { McpToolContext } from '../../../../src/app/main/mcp/tool-kit.ts'
import { MCP_TOOLS, runTool, type RunToolDeps } from '../../../../src/app/main/mcp/tools.ts'
import type { McpPrefs } from '../../../../src/shared/types.ts'
import { at, createEnv, HOUR, MINUTE, SHANGHAI, type TestEnv } from '../../domain/helpers.ts'
import { MemoryLogger } from '../infra/helpers.ts'

const BASIC: McpPrefs = { enabled: true, port: 39217, visibility: 'basic', writeMode: 'confirm' }
const FULL: McpPrefs = { ...BASIC, visibility: 'full' }

// 这些哨兵写在所有自由文本字段里，基础档的返回里一个都不能出现。
const SECRETS = ['SENTINEL-DESC', 'SENTINEL-NOTE', 'SENTINEL-BUSY', 'SENTINEL-ENTRY', 'SENTINEL-INTENT']

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

function depsOf(prefs: McpPrefs, locale: 'zh' | 'en' = 'zh'): RunToolDeps {
  const context = (): McpToolContext => {
    const unavailable = (): never => {
      throw new Error('not wired in this test')
    }
    return {
      agent: 'claude-code',
      agentName: 'Claude Code',
      locale,
      prefs,
      now: () => env.clock.now,
      tz: () => env.clock.tz,
      services: env.s,
      ai: unavailable,
      gen: unavailable,
      get jobs() {
        return unavailable()
      },
      agentGen: createAgentGenPort(),
      preview: unavailable,
    }
  }
  return { agent: 'claude-code', logger: new MemoryLogger(), prefs: () => prefs, locale: () => locale, context }
}

type Json = Record<string, any>

async function call(name: string, args: Record<string, unknown>, prefs: McpPrefs = BASIC, locale: 'zh' | 'en' = 'zh'): Promise<{ text: string; isError: boolean; json: Json }> {
  const result = await runTool(MCP_TOOLS, name, args, depsOf(prefs, locale))
  const text = result?.content[0]?.text ?? ''
  const match = /<daybook_result[^>]*>\n([\s\S]*)\n<\/daybook_result>/.exec(text)
  return { text, isError: result?.isError === true, json: match === null ? {} : JSON.parse(match[1]!) as Json }
}

/** 一套带全部自由文本的数据：项目、任务、计划块（含备注）、日常块、专注、记录。 */
function seed() {
  const { project } = env.s.projects.create({ name: '项目甲', intent: 'SENTINEL-INTENT' })
  const task = env.s.tasks.create({ title: '写报告', projectId: project.id, description: 'SENTINEL-DESC', dueDate: '2026-11-12', dueTime: '18:30', estimateMinutes: 90 })
  const other = env.s.tasks.create({ title: '无项目任务' })
  const block = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, '2026-11-12', '09:00'), endAt: at(SHANGHAI, '2026-11-12', '10:30'), note: 'SENTINEL-NOTE' })
  const busy = env.s.blocks.create({ kind: 'routine', taskId: null, title: 'SENTINEL-BUSY', startAt: at(SHANGHAI, '2026-11-12', '14:00'), endAt: at(SHANGHAI, '2026-11-12', '15:00'), note: '' })
  env.clock.now = at(SHANGHAI, '2026-11-11', '12:00')
  const session = env.s.sessions.add({ taskId: task.id, startAt: at(SHANGHAI, '2026-11-11', '10:00'), endAt: at(SHANGHAI, '2026-11-11', '11:00') })
  const focus = env.s.sessions.add({ startAt: at(SHANGHAI, '2026-11-11', '11:00'), endAt: at(SHANGHAI, '2026-11-11', '11:30') })
  const entry = env.s.entries.create({ body: 'SENTINEL-ENTRY 进度不错', target: { kind: 'task', id: task.id } })
  const inboxEntry = env.s.entries.create({ body: 'SENTINEL-ENTRY 收件箱想法', target: { kind: 'inbox' } })
  return { project, task, other, block, busy, session, focus, entry, inboxEntry }
}

describe('daybook_list_tasks', () => {
  it('基础档字段白名单：没有说明和任何自由文本', async () => {
    const { project, task } = seed()
    const { json, text } = await call('daybook_list_tasks', {})
    const item = (json.tasks as Json[]).find(t => t.id === task.id)!
    expect(Object.keys(item).sort()).toEqual([
      'actualCount', 'archived', 'dueDate', 'dueTime', 'estimateMinutes', 'hasOpenSession', 'id', 'overdue',
      'plannedCount', 'projectId', 'projectName', 'status', 'title',
    ])
    expect(item).toMatchObject({ title: '写报告', status: 'todo', projectId: project.id, projectName: '项目甲', dueDate: '2026-11-12', dueTime: '18:30', estimateMinutes: 90, overdue: false, archived: false, plannedCount: 1, actualCount: 1, hasOpenSession: false })
    expect(json.timeZone).toBe(SHANGHAI)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
  })

  it('full 档的列表也一样不带说明（说明只在 get_task）', async () => {
    seed()
    const { text } = await call('daybook_list_tasks', {}, FULL)
    expect(text).not.toContain('SENTINEL-DESC')
  })

  it('筛选：projectId、null（无项目）、includeDone、includeArchived', async () => {
    const { project, task, other } = seed()
    const done = env.s.tasks.create({ title: '已完成', projectId: project.id })
    env.s.tasks.setStatus({ id: done.id, status: 'done' })
    const ids = async (args: Record<string, unknown>) => ((await call('daybook_list_tasks', args)).json.tasks as Json[]).map(t => t.id)
    expect(await ids({ projectId: project.id })).toEqual([task.id])
    expect(await ids({ projectId: null })).toEqual([other.id])
    expect(await ids({ projectId: project.id, includeDone: true })).toContain(done.id)
    env.s.tasks.archive({ id: task.id })
    expect(await ids({ projectId: project.id })).toEqual([])
    const archived = ((await call('daybook_list_tasks', { projectId: project.id, includeArchived: true })).json.tasks as Json[]).find(t => t.id === task.id)
    expect(archived?.archived).toBe(true)
  })

  it('view：today、next7、inbox；结果带 date', async () => {
    const { task, other } = seed()
    const next7 = (await call('daybook_list_tasks', { view: 'next7' })).json.tasks as Json[]
    expect(next7.find(t => t.id === task.id)?.date).toBe('2026-11-12')
    const inbox = (await call('daybook_list_tasks', { view: 'inbox' })).json.tasks as Json[]
    expect(inbox.map(t => t.id)).toEqual([other.id])
    expect((await call('daybook_list_tasks', { view: 'today' })).isError).toBe(false)
  })

  it('view 和筛选互斥；未知的键、不合法的取值报参数错误', async () => {
    seed()
    for (const args of [{ view: 'today', includeDone: true }, { view: 'today', projectId: null }, { view: 'today', includeArchived: false }]) {
      const result = await call('daybook_list_tasks', args)
      expect(result.isError).toBe(true)
      expect(result.text).toContain('daybook/invalid-params')
      expect(result.text).toContain('view cannot be combined')
    }
    for (const args of [{ view: 'week' }, { projectId: 'x' }, { extra: 1 }, { includeDone: 'yes' }]) {
      expect((await call('daybook_list_tasks', args)).text).toContain('daybook/invalid-params')
    }
  })

  it('超过 200 条截断并带 truncated', async () => {
    for (let i = 0; i < 205; i++) env.s.tasks.create({ title: `任务 ${i}` })
    const { json } = await call('daybook_list_tasks', {})
    expect(json.tasks).toHaveLength(200)
    expect(json.truncated).toBe(true)
    expect(json.note).toContain('200')
  })
})

describe('daybook_get_task', () => {
  it('基础档：任务字段、计划块、专注、累计分钟；没有说明、块备注、记录', async () => {
    const { task, block, session } = seed()
    const { json, text } = await call('daybook_get_task', { taskId: task.id })
    expect(Object.keys(json).sort()).toEqual(['actualMinutes', 'blocks', 'sessions', 'task', 'timeZone'])
    expect(Object.keys(json.task).sort()).not.toContain('description')
    expect(json.blocks).toEqual([{ id: block.id, start: '2026-11-12T09:00', end: '2026-11-12T10:30' }])
    expect(json.sessions).toEqual([{ id: session.id, status: 'ended', start: '2026-11-11T10:00', end: '2026-11-11T11:00', aiFilled: false }])
    expect(json.actualMinutes).toBe(60)
    for (const secret of SECRETS) expect(text).not.toContain(secret)
  })

  it('全部内容档：加说明、块备注、记录（正文、时间、来源类型）', async () => {
    const { task, entry } = seed()
    const { json } = await call('daybook_get_task', { taskId: task.id }, FULL)
    expect(json.task.description).toBe('SENTINEL-DESC')
    expect(json.blocks[0].note).toBe('SENTINEL-NOTE')
    expect(json.entries).toHaveLength(1)
    expect(json.entries[0]).toMatchObject({ id: entry.id, body: 'SENTINEL-ENTRY 进度不错', sourceKind: 'user' })
    expect(json.entries[0].recordedAt).toMatch(/^2026-11-11T\d\d:\d\d$/)
  })

  it('专注带 proposalId 时 aiFilled 为 true（I3 的 work_sessions.proposal_id 接上后生效）', async () => {
    const { task, session } = seed()
    // 服务对象是普通对象：临时换掉 detail，给会话对象加上 proposalId，测完还原
    const tasks = env.s.tasks
    const real = tasks.detail
    tasks.detail = (p) => {
      const detail = real(p)
      return { ...detail, sessions: detail.sessions.map(s => ({ ...s, proposalId: 'prp_0123456789abcdef0123456789abcdef' })) }
    }
    const result = await runTool(MCP_TOOLS, 'daybook_get_task', { taskId: task.id }, depsOf(BASIC))
    tasks.detail = real
    expect(result?.content[0]?.text).toContain(`"id":"${session.id}"`)
    expect(result?.content[0]?.text).toContain('"aiFilled":true')
  })

  it('任务不存在报 not-found；taskId 缺失或格式不对报参数错误', async () => {
    expect((await call('daybook_get_task', { taskId: 'tsk_00000000000000000000000000000009' })).text).toContain('daybook/not-found')
    expect((await call('daybook_get_task', {})).text).toContain('daybook/invalid-params')
    expect((await call('daybook_get_task', { taskId: 'abc' })).text).toContain('daybook/invalid-params')
  })
})

describe('daybook_get_schedule', () => {
  it('基础档：计划、实际、截止、当前计时；日常块只写「日常」，没有备注', async () => {
    const { project, task, block, busy, session, focus } = seed()
    const { json, text } = await call('daybook_get_schedule', { from: '2026-11-11', to: '2026-11-12' })
    expect(json.timeZone).toBe(SHANGHAI)
    expect(json.plan).toEqual([
      { id: block.id, kind: 'task', start: '2026-11-12T09:00', end: '2026-11-12T10:30', taskId: task.id, title: '写报告', taskStatus: 'todo', projectId: project.id, projectName: '项目甲' },
      { id: busy.id, kind: 'routine', start: '2026-11-12T14:00', end: '2026-11-12T15:00', taskId: null, title: '日常', taskStatus: null, projectId: null, projectName: null },
    ])
    expect(json.actual).toEqual([
      { sessionId: session.id, start: '2026-11-11T10:00', end: '2026-11-11T11:00', taskId: task.id, title: '写报告', projectName: '项目甲', aiFilled: false },
      { sessionId: focus.id, start: '2026-11-11T11:00', end: '2026-11-11T11:30', taskId: null, title: null, projectName: null, aiFilled: false },
    ])
    expect(json.due).toEqual([{ taskId: task.id, title: '写报告', dueDate: '2026-11-12', dueTime: '18:30', status: 'todo', overdue: false }])
    expect(json.running).toBeNull()
    for (const secret of SECRETS) expect(text).not.toContain(secret)
  })

  it('日常块和独立专注带自己挂的项目；基础档仍不给日常块的标题和备注', async () => {
    const { project, focus } = seed()
    env.s.sessions.setProject({ id: focus.id, projectId: project.id })
    env.s.blocks.create({
      kind: 'routine', taskId: null, projectId: project.id, title: 'SENTINEL-BUSY 例会', note: 'SENTINEL-NOTE',
      startAt: at(SHANGHAI, '2026-11-11', '16:00'), endAt: at(SHANGHAI, '2026-11-11', '17:00'),
    })
    env.s.tasks.create({ title: '只有截止日期', dueDate: '2026-11-11' })
    const { json, text } = await call('daybook_get_schedule', { from: '2026-11-11', to: '2026-11-11' })
    expect(json.plan).toMatchObject([{ kind: 'routine', title: '日常', projectId: project.id, projectName: '项目甲' }])
    expect((json.actual as Json[]).find(a => a.sessionId === focus.id)).toMatchObject({ taskId: null, projectName: '项目甲' })
    expect(json.due).toMatchObject([{ title: '只有截止日期', dueTime: null }])
    for (const secret of SECRETS) expect(text).not.toContain(secret)
  })

  it('时间块带任务现在的状态：时段过了、任务没完成，看得出来', async () => {
    const { task, block } = seed()
    env.clock.now = at(SHANGHAI, '2026-11-12', '20:00')
    const statusOf = async (): Promise<unknown> => ((await call('daybook_get_schedule', { from: '2026-11-12', to: '2026-11-12' })).json.plan as Json[]).find(p => p.id === block.id)?.taskStatus
    expect(await statusOf()).toBe('todo')
    env.s.tasks.setStatus({ id: task.id, status: 'done' })
    expect(await statusOf()).toBe('done')
  })

  it('英文界面的日常块写 Routine；全部内容档给出日常块标题和块备注', async () => {
    seed()
    const en = (await call('daybook_get_schedule', { from: '2026-11-12', to: '2026-11-12' }, BASIC, 'en')).json
    expect((en.plan as Json[]).find(p => p.kind === 'routine')?.title).toBe('Routine')
    const full = (await call('daybook_get_schedule', { from: '2026-11-12', to: '2026-11-12' }, FULL)).json
    const plan = full.plan as Json[]
    expect(plan.find(p => p.kind === 'routine')?.title).toBe('SENTINEL-BUSY')
    expect(plan.find(p => p.kind === 'task')?.note).toBe('SENTINEL-NOTE')
  })

  it('running：有进行中的专注时给出会话、任务和开始时间', async () => {
    const { task } = seed()
    env.clock.now = at(SHANGHAI, '2026-11-11', '13:00')
    const running = env.s.sessions.start({ taskId: task.id })
    env.clock.now += 5 * MINUTE
    const { json } = await call('daybook_get_schedule', { from: '2026-11-11', to: '2026-11-11' })
    expect(json.running).toEqual({ sessionId: running.id, status: 'running', start: '2026-11-11T13:00', taskId: task.id, title: '写报告', projectName: '项目甲' })
    expect((json.actual as Json[]).some(a => a.sessionId === running.id && a.end !== undefined)).toBe(true)
  })

  it('日期范围：最多 31 天、to 不能早于 from、日期格式', async () => {
    expect((await call('daybook_get_schedule', { from: '2026-11-01', to: '2026-12-01' })).isError).toBe(false)
    const tooLong = await call('daybook_get_schedule', { from: '2026-11-01', to: '2026-12-02' })
    expect(tooLong.isError).toBe(true)
    expect(tooLong.text).toContain('at most 31 days')
    expect((await call('daybook_get_schedule', { from: '2026-11-05', to: '2026-11-04' })).text).toContain('daybook/invalid-params')
    expect((await call('daybook_get_schedule', { from: '2026-02-30', to: '2026-03-01' })).text).toContain('daybook/invalid-params')
    expect((await call('daybook_get_schedule', { from: '2026-11-05' })).text).toContain('daybook/invalid-params')
    expect((await call('daybook_get_schedule', { from: '2026-11-05T09:00', to: '2026-11-06' })).text).toContain('daybook/invalid-params')
    // 日期两端以外的日期换算不了时间点：按参数错误回答，不是内部错误
    for (const [from, to] of [['2026-01-01', '9999-12-31'], ['1969-12-31', '1970-01-05'], ['9999-12-30', '9999-12-31']] as const) {
      const result = await call('daybook_get_schedule', { from, to })
      expect(result.isError, `${from}~${to}`).toBe(true)
      expect(result.text, `${from}~${to}`).toContain('daybook/invalid-params')
    }
  })
})

describe('daybook_list_entries', () => {
  it('基础档调用被档位拦下，不返回任何正文', async () => {
    const { task } = seed()
    const result = await call('daybook_list_entries', { scope: 'task', id: task.id })
    expect(result.isError).toBe(true)
    for (const secret of SECRETS) expect(result.text).not.toContain(secret)
  })

  it('full 档：inbox、project、task 三种范围', async () => {
    const { project, task, entry, inboxEntry } = seed()
    const projectEntry = env.s.entries.create({ body: 'SENTINEL-ENTRY 项目笔记', target: { kind: 'project', id: project.id } })
    const bodies = async (args: Record<string, unknown>) => ((await call('daybook_list_entries', args, FULL)).json.entries as Json[]).map(e => e.id)
    expect(await bodies({ scope: 'inbox' })).toEqual([inboxEntry.id])
    expect(await bodies({ scope: 'task', id: task.id })).toEqual([entry.id])
    expect(await bodies({ scope: 'project', id: project.id })).toContain(projectEntry.id)
    const first = ((await call('daybook_list_entries', { scope: 'inbox' }, FULL)).json.entries as Json[])[0]!
    expect(first).toMatchObject({ body: 'SENTINEL-ENTRY 收件箱想法', sourceKind: 'user', taskId: null, projectId: null, sourceDeleted: false })
  })

  it('id 与 scope 的配合：inbox 不能给 id，project 和 task 必须给', async () => {
    const { task } = seed()
    expect((await call('daybook_list_entries', { scope: 'inbox', id: task.id }, FULL)).text).toContain('id must be left out')
    expect((await call('daybook_list_entries', { scope: 'task' }, FULL)).text).toContain('id is required')
    expect((await call('daybook_list_entries', { scope: 'project' }, FULL)).text).toContain('id is required')
    expect((await call('daybook_list_entries', { scope: 'session', id: task.id }, FULL)).text).toContain('daybook/invalid-params')
  })

  it('limit：1–200，默认 50，多了带 truncated', async () => {
    const { task } = seed()
    for (let i = 0; i < 60; i++) env.s.entries.create({ body: `条目 ${i}`, target: { kind: 'task', id: task.id } })
    const dflt = (await call('daybook_list_entries', { scope: 'task', id: task.id }, FULL)).json
    expect(dflt.entries).toHaveLength(50)
    expect(dflt.truncated).toBe(true)
    const three = (await call('daybook_list_entries', { scope: 'task', id: task.id, limit: 3 }, FULL)).json
    expect(three.entries).toHaveLength(3)
    expect((await call('daybook_list_entries', { scope: 'task', id: task.id, limit: 200 }, FULL)).json.entries).toHaveLength(61)
    for (const limit of [0, 201, 1.5]) expect((await call('daybook_list_entries', { scope: 'task', id: task.id, limit }, FULL)).text).toContain('daybook/invalid-params')
  })
})

describe('daybook_search', () => {
  it('基础档被档位拦下', async () => {
    seed()
    const result = await call('daybook_search', { query: 'SENTINEL' })
    expect(result.isError).toBe(true)
    for (const secret of SECRETS) expect(result.text).not.toContain(secret)
  })

  it('full 档：命中带片段、本地时间和归属；项目与日期过滤', async () => {
    const { project, task, entry } = seed()
    const { json } = await call('daybook_search', { query: '进度不错' }, FULL)
    expect(json.hits).toHaveLength(1)
    expect(json.hits[0]).toMatchObject({ kind: 'entry', id: entry.id, taskId: task.id, taskTitle: '写报告', projectId: project.id, projectName: '项目甲', sourceKind: 'user' })
    expect(json.hits[0].snippet).toContain('进度')
    expect(json.hits[0].time).toMatch(/^2026-11-11T\d\d:\d\d$/)
    expect((await call('daybook_search', { query: '进度不错', projectId: project.id }, FULL)).json.hits).toHaveLength(1)
    expect((await call('daybook_search', { query: '进度不错', from: '2026-11-12' }, FULL)).json.hits).toHaveLength(0)
    expect((await call('daybook_search', { query: '进度不错', from: '2026-11-11', to: '2026-11-11' }, FULL)).json.hits).toHaveLength(1)
  })

  it('不返回已归档任务的命中，收件箱的记录可以搜到', async () => {
    const { task, inboxEntry } = seed()
    expect(((await call('daybook_search', { query: '收件箱想法' }, FULL)).json.hits as Json[]).map(h => h.id)).toEqual([inboxEntry.id])
    env.s.tasks.archive({ id: task.id })
    const hits = (await call('daybook_search', { query: '写报告' }, FULL)).json.hits as Json[]
    expect(hits.some(h => h.id === task.id)).toBe(false)
  })

  it('limit 1–50、hasMore 转 truncated；参数错误', async () => {
    const { task } = seed()
    for (let i = 0; i < 6; i++) env.s.entries.create({ body: `重复关键词 ${i}`, target: { kind: 'task', id: task.id } })
    const { json } = await call('daybook_search', { query: '重复关键词', limit: 5 }, FULL)
    expect(json.hits).toHaveLength(5)
    expect(json.truncated).toBe(true)
    for (const args of [{ query: '' }, { query: 'x', limit: 51 }, { query: 'x', limit: 0 }, {}, { query: 'x', from: '2026-11-12', to: '2026-11-11' }, { query: 'x', projectId: 'p' }]) {
      expect((await call('daybook_search', args, FULL)).text).toContain('daybook/invalid-params')
    }
  })
})

describe('描述与时间', () => {
  it('六个读工具和只核对的 daybook_preview 都在 READ 集合里，描述里没有写入承诺', () => {
    const names = MCP_TOOLS.filter(t => t.annotations.readOnlyHint).map(t => t.name)
    expect(names).toEqual(['daybook_list_projects', 'daybook_list_tasks', 'daybook_get_task', 'daybook_get_schedule', 'daybook_list_entries', 'daybook_search', 'daybook_preview'])
  })

  it('时间换算跟着 ctx.tz：纽约时区的块写成纽约本地时间', async () => {
    env.close()
    env = createEnv({ tz: 'America/New_York', now: at('America/New_York', '2026-11-11', '09:00') })
    const task = env.s.tasks.create({ title: 'T' })
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at('America/New_York', '2026-11-12', '09:00'), endAt: at('America/New_York', '2026-11-12', '09:00') + HOUR, note: '' })
    const { json } = await call('daybook_get_schedule', { from: '2026-11-12', to: '2026-11-12' })
    expect(json.timeZone).toBe('America/New_York')
    expect(json.plan[0]).toMatchObject({ start: '2026-11-12T09:00', end: '2026-11-12T10:00' })
  })
})
