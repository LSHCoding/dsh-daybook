// AT-05（需求 R-01、N-03，design-spec 第 19 节冲突 5）：开始计时、保存记录、结束计时、改日历的全过程没有模型请求。
// 一个认证过的模拟 Host 连着，路径 A 的每一步都经渲染进程的方法表（同样的白名单、校验和领域服务）完成，
// 断言 Host 没有收到任何 coach.start、gen.start（也没有收到小程序发来的任何请求）；dsh 不在线时同样一步不差（N-05）。
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CaptureState } from '../../../src/shared/app-api.ts'
import type { Entry, Project, SearchResult, Task, TaskDetail, WorkSession } from '../../../src/shared/types.ts'
import { startCompanion, START_TIME, type Harness } from './infra/companion-harness.ts'
import type { FakeHost } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('no-ai-calls')
const running: Harness[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
})

const HOUR = 3_600_000

/** 走一遍路径 A：项目、任务、两个时间块和一个忙碌块、开始会话、小窗记一条（归会话）、暂停后再记一条（收件箱）、结束、搜索。 */
async function pathA(harness: Harness): Promise<{ task: Task; session: WorkSession; entries: Entry[] }> {
  const { project } = await harness.ok<{ project: Project }>('projects.create', { name: '论文实验', intent: '验证最小对照' })
  const task = await harness.ok<Task>('tasks.create', { title: '实现最小对照', projectId: project.id })
  const base = START_TIME + HOUR
  await harness.ok('blocks.create', { draft: { kind: 'task', taskId: task.id, title: '', startAt: base, endAt: base + HOUR, note: '' }, acceptOverlap: false })
  await harness.ok('blocks.create', { draft: { kind: 'task', taskId: task.id, title: '', startAt: base + 2 * HOUR, endAt: base + 3 * HOUR, note: '' }, acceptOverlap: false })
  await harness.ok('blocks.create', { draft: { kind: 'routine', taskId: null, title: '组会', startAt: base + 4 * HOUR, endAt: base + 5 * HOUR, note: '' }, acceptOverlap: false })
  const session = await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
  const entries: Entry[] = []
  for (const text of ['试了 batch=8 不收敛', '暂停时想到的']) {
    const state = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    const saved = await harness.ok<{ entry: Entry }>('capture.save', { text, target: null, clientRequestId: state.draft.clientRequestId }, 'capture')
    entries.push(saved.entry)
    if (entries.length === 1) await harness.ok('sessions.pause', { id: session.id })
  }
  await harness.ok('sessions.end', { id: session.id })
  entries.push(await harness.ok<Entry>('entries.create', { body: '结束后补一条', target: { kind: 'task', id: task.id } }))
  return { task, session, entries }
}

function aiRequests(host: FakeHost, calls: string[]): string[] {
  return [...calls, ...host.notifications.map(item => item.method).filter(method => method !== 'app.state')]
}

describe('AT-05：路径 A 不调用模型', () => {
  it('Host 在线：开始计时、记录、结束、改日历的全过程，Host 没有收到 coach.start、gen.start 或任何请求', async () => {
    const harness = await startCompanion(join(tempDir(), 'daybook'))
    running.push(harness)
    const host = await harness.connect({ profile: 'web' })
    const calls: string[] = []
    host.handle('coach.start', () => {
      calls.push('coach.start')
      return { sessionId: 's', model: null }
    })
    host.handle('gen.start', () => {
      calls.push('gen.start')
      return { accepted: true, model: null }
    })
    host.handle('gen.cancel', () => {
      calls.push('gen.cancel')
      return {}
    })
    host.handle('dsh.open', () => {
      calls.push('dsh.open')
      return { open: null, navigated: false }
    })
    const { task, session, entries } = await pathA(harness)
    expect(entries.map(entry => [entry.sessionId, entry.taskId])).toEqual([[session.id, task.id], [null, null], [null, task.id]])
    const detail = await harness.ok<TaskDetail>('tasks.detail', { id: task.id })
    // AT-04：结束会话不勾选任务。
    expect(detail.item.task.status).not.toBe('done')
    expect(detail.sessions.map(item => item.status)).toEqual(['ended'])
    const found = await harness.ok<SearchResult>('search.query', {
      text: '收敛', includeInbox: true, includeArchived: false, limit: 50, offset: 0,
    })
    expect(found.hits.length).toBeGreaterThan(0)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30)
    })
    expect(aiRequests(host, calls)).toEqual([])
    expect(host.closed).toBe(false)
  })

  it('dsh 不在线时同样完成（N-05：保存记录和任务编辑从不等待模型）', async () => {
    const harness = await startCompanion(join(tempDir(), 'daybook'))
    running.push(harness)
    const { entries } = await pathA(harness)
    expect(entries).toHaveLength(3)
    expect(harness.logger.events('error')).toEqual([])
  })
})
