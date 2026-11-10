// 日志里没有用户内容（design-spec 14，需求 N-02、N-03，审查 SEC-11）：哨兵字符串走一遍路径 A（项目、任务、时间块、会话、
// 小窗草稿与保存、记录、搜索、归属选择器、偏好）、写坏的草稿文件、被拒绝的调用，主进程的日志里都找不到它。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CaptureState } from '../../../src/shared/app-api.ts'
import type { Project, Task, WorkSession } from '../../../src/shared/types.ts'
import { startCompanion, START_TIME, type Harness } from './infra/companion-harness.ts'
import { trapProcessErrors, useTempDir } from './infra/helpers.ts'

trapProcessErrors()
const tempDir = useTempDir('no-content-logs')
const running: Harness[] = []

afterEach(async () => {
  for (const harness of running.splice(0)) await harness.close()
})

const SENTINEL = 'SENTINEL-7f3a9c'

describe('日志里没有用户内容', () => {
  it('路径 A 全程、写坏的草稿、被拒绝的调用之后，日志里没有哨兵', async () => {
    const harness = await startCompanion(join(tempDir(), 'daybook'))
    running.push(harness)
    await harness.connect({ profile: 'web' })
    const { project } = await harness.ok<{ project: Project }>('projects.create', { name: `${SENTINEL} 项目`, intent: SENTINEL })
    const task = await harness.ok<Task>('tasks.create', { title: `${SENTINEL} 任务`, projectId: project.id, description: SENTINEL })
    await harness.ok('blocks.create', {
      draft: { kind: 'busy', taskId: null, title: SENTINEL, startAt: START_TIME + 3_600_000, endAt: START_TIME + 7_200_000, note: SENTINEL },
      acceptOverlap: false,
    })
    const session = await harness.ok<WorkSession>('sessions.start', { taskId: task.id })
    const state = await harness.ok<CaptureState>('capture.state', {}, 'capture')
    await harness.ok('capture.saveDraft', { text: `${SENTINEL} 草稿`, target: null, clientRequestId: state.draft.clientRequestId }, 'capture')
    await harness.ok('capture.save', { text: `${SENTINEL} 记录`, target: null, clientRequestId: state.draft.clientRequestId }, 'capture')
    // 保存之后晚到的草稿（带着用掉的键）被拒绝：拒绝的日志里同样没有内容。
    await harness.call('capture.saveDraft', { text: `${SENTINEL} 晚到`, target: null, clientRequestId: state.draft.clientRequestId }, 'capture')
    await harness.ok('capture.targets', { query: SENTINEL }, 'capture')
    await harness.ok('search.query', { text: SENTINEL, includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
    await harness.ok('sessions.end', { id: session.id })
    await harness.call('entries.create', { body: '   ', target: { kind: 'task', id: task.id } })
    await harness.call(`${SENTINEL}.method`, {})
    await harness.call('projects.create', { name: SENTINEL, extra: SENTINEL })
    await harness.ok('ui.context', { context: { kind: 'task', id: task.id }, page: { name: 'search', query: SENTINEL } })
    // 草稿文件写坏了（内容里有哨兵）：重启时只记类别和偏移量。
    writeFileSync(harness.paths.captureDraftFile, `{"version":1,"text":"${SENTINEL}`)
    await harness.close()
    running.splice(0)
    // 内容确实流过了主进程（上次页面的搜索词记进了偏好），只是没进日志。
    expect(readFileSync(harness.paths.prefsFile, 'utf8')).toContain(SENTINEL)
    const again = await startCompanion(harness.home)
    running.push(again)
    expect(harness.logger.dump()).not.toContain(SENTINEL)
    expect(again.logger.dump()).not.toContain(SENTINEL)
    expect(again.logger.events('warn')).toContain('capture.draft-invalid-json')
  })
})
