// 快速记录小窗的主进程一侧（design-spec 7.6、9.6，需求 R-02、AT-06 至 AT-09，审查 SEC-06），用真实的临时库和 S3 的领域服务：
// 默认归属（运行中、暂停、待核对的会话，页面上下文只在呼出时主窗口在前台才用）、草稿落盘与恢复、保存的幂等、草稿与保存的竞态。
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CaptureService } from '../../../src/app/main/capture.ts'
import type { ErrorInfo } from '../../../src/shared/errors.ts'
import type { UiContext } from '../../../src/shared/types.ts'
import { advance, count, createEnv, expectError, MINUTE, type TestEnv } from '../domain/helpers.ts'
import { MemoryLogger, trapProcessErrors } from './infra/helpers.ts'

trapProcessErrors()

let env: TestEnv
let logger: MemoryLogger
let page: UiContext
let ids: number

function service(options: { services?: boolean; dataError?: ErrorInfo | null; hideAfterSave?: boolean } = {}): CaptureService {
  return new CaptureService({
    services: () => (options.services === false ? null : env.s),
    dataError: () => options.dataError ?? null,
    draftFile: join(env.dir, 'drafts', 'capture.json'),
    draftsDir: join(env.dir, 'drafts'),
    logger,
    now: () => env.clock.now,
    pageContext: () => page,
    hideAfterSave: () => options.hideAfterSave ?? true,
    newRequestId: () => `cap_${++ids}`,
  })
}

function draftOnDisk(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(env.dir, 'drafts', 'capture.json'), 'utf8')) as Record<string, unknown>
}

beforeEach(() => {
  env = createEnv()
  logger = new MemoryLogger()
  page = null
  ids = 0
})

afterEach(() => {
  env.close()
})

function seed() {
  const project = env.s.projects.create({ name: '论文实验' }).project
  const task = env.s.tasks.create({ title: '实现最小对照', projectId: project.id })
  const other = env.s.tasks.create({ title: '整理文献', projectId: project.id })
  return { project, task, other }
}

describe('capture.state：默认归属（R-02 的优先级）', () => {
  it('没有会话、没有页面上下文：收件箱（AT-08）；草稿是空的、带一个幂等键', () => {
    const state = service().state({})
    expect(state).toEqual({
      draft: { text: '', target: null, clientRequestId: 'cap_1' },
      target: { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' },
      hideAfterSave: true,
    })
  })

  it('运行中的会话：归到会话及其任务（AT-07）', () => {
    const { task } = seed()
    const session = env.s.sessions.start({ taskId: task.id })
    expect(service().state({}).target).toEqual({
      target: { kind: 'session', id: session.id }, title: '实现最小对照', projectName: '论文实验', rule: 'running-session',
    })
  })

  it('暂停的会话不作为自动归属（AT-09）：有页面上下文时用它，否则收件箱', () => {
    const { task, other } = seed()
    const session = env.s.sessions.start({ taskId: task.id })
    env.s.sessions.pause({ id: session.id })
    expect(service().state({}).target.rule).toBe('inbox')
    page = { kind: 'task', id: other.id }
    expect(service().state({}).target).toEqual({ target: { kind: 'task', id: other.id }, title: '整理文献', projectName: '论文实验', rule: 'page-context' })
  })

  it('待核对的会话、超过 10 分钟没有活动的会话按暂停处理（9.7）', () => {
    const { task } = seed()
    env.s.sessions.start({ taskId: task.id })
    // 电脑睡了 20 分钟、心跳还没来得及置标记：同样不归到它。
    advance(env, 20 * MINUTE, { heartbeat: false })
    expect(service().state({}).target.rule).toBe('inbox')
    env.s.sessions.heartbeat(env.clock.now)
    expect(env.s.sessions.pendingReconcile()).not.toBeNull()
    expect(service().state({}).target.rule).toBe('inbox')
  })

  it('页面上下文是呼出那一刻的快照：主进程传 null（主窗口当时不在前台）就不用；运行中的会话优先于页面', () => {
    const { project, task } = seed()
    page = null
    expect(service().state({}).target.rule).toBe('inbox')
    page = { kind: 'project', id: project.id }
    expect(service().state({}).target).toMatchObject({ target: { kind: 'project', id: project.id }, rule: 'page-context' })
    env.s.sessions.start({ taskId: task.id })
    expect(service().state({}).target.rule).toBe('running-session')
  })

  it('草稿里明确选过的目标优先；目标被归档后不再算明确选择（界面据此提示重新选择）', () => {
    const { other } = seed()
    const capture = service()
    capture.saveDraft({ text: '想法', target: { kind: 'task', id: other.id } })
    expect(capture.state({}).target).toMatchObject({ target: { kind: 'task', id: other.id }, rule: 'explicit' })
    env.s.tasks.archive({ id: other.id })
    const state = capture.state({})
    expect(state.target.rule).toBe('inbox')
    expect(state.draft.target).toEqual({ kind: 'task', id: other.id })
  })

  it('参数不对时报 invalid-params', () => {
    expectError(() => service().state({ extra: 1 } as never), 'daybook/invalid-params')
  })
})

describe('草稿', () => {
  it('原子写入 0600，重启后恢复（R-02「最多丢失约 1 秒」）；U+0000 去掉', () => {
    const capture = service()
    capture.saveDraft({ text: `第一行${String.fromCharCode(0)}\n第二行`, target: { kind: 'inbox' } })
    const file = join(env.dir, 'drafts', 'capture.json')
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(draftOnDisk()).toMatchObject({ version: 1, text: '第一行\n第二行', target: { kind: 'inbox' }, clientRequestId: 'cap_1' })
    const restarted = service()
    restarted.load()
    expect(restarted.state({}).draft).toEqual({ text: '第一行\n第二行', target: { kind: 'inbox' }, clientRequestId: 'cap_1' })
  })

  it('草稿文件写坏了：从空草稿开始，日志里只有类别和偏移量', () => {
    const capture = service()
    capture.saveDraft({ text: '秘密的草稿内容', target: null })
    writeFileSync(join(env.dir, 'drafts', 'capture.json'), '{"version":1,"text":"秘密的草稿内容",')
    const restarted = service()
    restarted.load()
    expect(restarted.state({}).draft.text).toBe('')
    expect(logger.dump()).not.toContain('秘密')
    writeFileSync(join(env.dir, 'drafts', 'capture.json'), JSON.stringify({ version: 1, text: 'x', target: { kind: 'task', id: 'bad' }, clientRequestId: 'k', updatedAt: 0 }))
    const again = service()
    again.load()
    expect(again.state({}).draft.text).toBe('')
  })

  it('数据库打不开时草稿照常读写，保存报数据库的错误', () => {
    const capture = service({ services: false, dataError: { code: 'daybook/db/too-new', detail: 'schema 2' } })
    capture.saveDraft({ text: '离线也要能写', target: null })
    expect(capture.state({}).draft.text).toBe('离线也要能写')
    expectError(() => capture.save({ text: '离线也要能写', target: null, clientRequestId: 'cap_1' }), 'daybook/db/too-new', 'schema 2')
    expectError(() => capture.targets({ query: '' }), 'daybook/db/too-new')
  })
})

describe('capture.save', () => {
  it('按默认归属保存，清空草稿、换新的幂等键；返回「已保存到」的标签', () => {
    const { task } = seed()
    const session = env.s.sessions.start({ taskId: task.id })
    const capture = service()
    capture.saveDraft({ text: '试了 batch=8 不收敛', target: null })
    const { draft } = capture.state({})
    const result = capture.save({ text: '试了 batch=8 不收敛', target: null, clientRequestId: draft.clientRequestId })
    expect(result.entry).toMatchObject({ body: '试了 batch=8 不收敛', sessionId: session.id, taskId: task.id, sourceKind: 'user' })
    expect(result.label).toMatchObject({ target: { kind: 'session', id: session.id }, rule: 'running-session' })
    expect(capture.state({}).draft).toEqual({ text: '', target: null, clientRequestId: 'cap_2' })
    expect(draftOnDisk()).toMatchObject({ text: '', clientRequestId: 'cap_2' })
  })

  it('明确选的目标；同一个幂等键重试只得到同一条记录（R-02「重复按保存不产生重复记录」）', () => {
    const { other } = seed()
    const capture = service()
    const params = { text: '记一条', target: { kind: 'task' as const, id: other.id }, clientRequestId: 'cap_1' }
    const first = capture.save(params)
    const second = capture.save(params)
    expect(second.entry.id).toBe(first.entry.id)
    expect(first.label).toMatchObject({ title: '整理文献', rule: 'explicit' })
    expect(count(env.db, 'entries')).toBe(1)
  })

  it('目标在输入期间被归档：报 target-invalid，不落到收件箱，草稿保留', () => {
    const { other } = seed()
    const capture = service()
    capture.saveDraft({ text: '还没保存', target: { kind: 'task', id: other.id } })
    env.s.tasks.archive({ id: other.id })
    expectError(() => capture.save({ text: '还没保存', target: { kind: 'task', id: other.id }, clientRequestId: 'cap_1' }), 'daybook/entry/target-invalid')
    expect(count(env.db, 'entries')).toBe(0)
    expect(capture.state({}).draft.text).toBe('还没保存')
  })

  it('同一个幂等键带着不同内容再来：request-reused，原记录不变；用掉的是主进程自己的键时换一个新键', () => {
    const capture = service()
    const first = capture.save({ text: '第一次', target: null, clientRequestId: 'cap_1' })
    // 界面还拿着用过的键又存了不同的内容：领域服务拒绝，原记录不变。
    expectError(() => capture.save({ text: '第二次', target: null, clientRequestId: 'cap_1' }), 'daybook/entry/request-reused')
    expect(env.s.entries.get({ id: first.entry.id }).entry.body).toBe('第一次')
    // 主进程草稿里的键（保存后换的 cap_2）被别的路径用掉了：拒绝之后换一个新键，界面重新读状态就拿到它（7.6）。
    env.s.entries.create({ body: '别处保存', target: { kind: 'inbox' }, clientRequestId: 'cap_2' })
    expectError(() => capture.save({ text: '第三次', target: null, clientRequestId: 'cap_2' }), 'daybook/entry/request-reused')
    expect(capture.state({}).draft.clientRequestId).toBe('cap_3')
  })

  it('内容为空：entry/empty（R-02「内容为空」）', () => {
    expectError(() => service().save({ text: '  \n ', target: null, clientRequestId: 'cap_1' }), 'daybook/entry/empty')
  })
})

describe('草稿与保存的竞态（7.6、审查 SEC-06）', () => {
  it('保存成功、清草稿之前进程退出：重启后这份草稿作废，保存过的正文不会复活', () => {
    const capture = service()
    capture.saveDraft({ text: '已经保存的内容', target: null })
    env.s.entries.create({ body: '已经保存的内容', target: { kind: 'inbox' }, clientRequestId: 'cap_1' })
    expect(existsSync(join(env.dir, 'drafts', 'capture.json'))).toBe(true)
    const restarted = service()
    restarted.load()
    const { draft } = restarted.state({})
    expect(draft).toMatchObject({ text: '', target: null })
    expect(draft.clientRequestId).not.toBe('cap_1')
    expect(draftOnDisk()).toMatchObject({ text: '', clientRequestId: draft.clientRequestId })
  })

  it('幂等键已经出现在 entries 里时拒绝写草稿（保存之后晚到的草稿）', () => {
    const capture = service()
    capture.saveDraft({ text: '已经保存的内容', target: null })
    // 另一条路径（例如界面拿主进程的键直接保存）已经用掉了这个键。
    env.s.entries.create({ body: '已经保存的内容', target: { kind: 'inbox' }, clientRequestId: 'cap_1' })
    expectError(() => capture.saveDraft({ text: '已经保存的内容', target: null }), 'daybook/entry/request-reused')
    expect(draftOnDisk()).toMatchObject({ text: '', clientRequestId: 'cap_2' })
    capture.saveDraft({ text: '新的一条', target: null })
    expect(capture.state({}).draft).toMatchObject({ text: '新的一条', clientRequestId: 'cap_2' })
  })
})

describe('capture.targets', () => {
  it('未归档的任务、项目，收件箱在最后', () => {
    seed()
    const options = service().targets({ query: '' })
    expect(options.slice(0, 2).map(option => option.title).sort()).toEqual(['实现最小对照', '整理文献'])
    expect(options.slice(2).map(option => option.title)).toEqual(['论文实验', ''])
    expect(options.at(-1)?.target).toEqual({ kind: 'inbox' })
    expect(service().targets({ query: '文献' }).map(option => option.title)).toEqual(['整理文献', ''])
  })
})
