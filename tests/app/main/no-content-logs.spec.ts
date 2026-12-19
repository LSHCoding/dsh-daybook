// 日志里没有用户内容（design-spec 14，需求 N-02、N-03，审查 SEC-11）：哨兵字符串走一遍路径 A（项目、任务、时间块、会话、
// 小窗草稿与保存、记录、搜索、归属选择器、偏好）、写坏的草稿文件、被拒绝的调用，主进程的日志里都找不到它。
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { wireAi } from '../../../src/app/main/ai-wiring.ts'
import { wireGen } from '../../../src/app/main/gen-wiring.ts'
import { wireMcp } from '../../../src/app/main/mcp-wiring.ts'
import { companionPaths } from '../../../src/app/main/paths.ts'
import type { CaptureState, McpInfo } from '../../../src/shared/app-api.ts'
import type { Note, Project, Task, WorkSession } from '../../../src/shared/types.ts'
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
      draft: { kind: 'routine', taskId: null, title: SENTINEL, startAt: START_TIME + 3_600_000, endAt: START_TIME + 7_200_000, note: SENTINEL },
      acceptOverlap: false,
    })
    // 项目笔记：新建、修改、被拒绝的修改（标题为空）都不把标题和正文写进日志
    const note = await harness.ok<Note>('notes.create', { projectId: project.id, title: `${SENTINEL} 笔记`, body: SENTINEL })
    await harness.ok('notes.update', { id: note.id, body: `${SENTINEL} 新正文` })
    await harness.call('notes.update', { id: note.id, title: '  ' })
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

  it('MCP：生成的口令、单词查询、项目内容走完整请求（含被拒绝和未知工具的）之后，日志里一个都没有', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => {
      probe.listen(0, '127.0.0.1', resolve)
    })
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve) => {
      probe.close(() => {
        resolve()
      })
    })
    const home = join(tempDir(), 'daybook')
    const harness = await startCompanion(home, {
      wire: (companion) => {
        const mcp = wireMcp(companion, { tokenFile: companionPaths(home).mcpTokenFile })
        wireAi(companion, { onReady: mcp.onAiReady })
        wireGen(companion, { app: { getPath: () => home }, dialog: { showSaveDialog: () => Promise.resolve({ canceled: true, filePath: '' }) } }, {
          agentPort: mcp.agentPort,
          onReady: mcp.onGenReady,
        })
      },
    })
    running.push(harness)
    await harness.ok('prefs.update', { patch: { mcp: { enabled: true, port, visibility: 'full', writeMode: 'confirm' } } })
    const { token } = await harness.ok<McpInfo>('mcp.info')
    await harness.ok('projects.create', { name: 'salary', intent: `${SENTINEL} salary` })
    const post = async (body: unknown, auth = `Bearer ${token}`): Promise<string> => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp/claude-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify(body),
      })
      return await response.text()
    }
    const call = (name: string, args: unknown): Promise<string> => post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    // 能读到内容（说明请求真的走完了）
    expect(await call('daybook_list_projects', {})).toContain(SENTINEL)
    await call('daybook_list_projects', { includeArchived: 'salary' })
    await call('daybook_search', { query: 'salary' })
    await call('salary', { query: 'salary' })
    await post('salary')
    await post({ jsonrpc: '2.0', id: 2, method: 'salary' })
    await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'Bearer salary-wrong-token')
    await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, `Bearer ${token}x`)
    await harness.ok('mcp.rotateToken')
    const dump = harness.logger.dump()
    for (const secret of [token, 'salary', SENTINEL]) expect(dump).not.toContain(secret)
    expect(harness.logger.events()).toContain('mcp.call')
    expect(harness.logger.events()).toContain('mcp.auth-failed')
  })
})
