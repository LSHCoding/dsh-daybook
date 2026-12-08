import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROJECT_COLOR_COUNT } from '../../../src/shared/types.ts'
import { advance, count, createEnv, expectError, HOUR, MINUTE, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

describe('项目文件夹和颜色', () => {
  it('在文件夹中新建项目并移动归属，重启后仍保留', async () => {
    const first = await env.h['projects.createFolder']({ name: '  学习  ' })
    const second = env.s.projects.createFolder({ name: '工作' })
    expect(first.name).toBe('学习')
    expect(first.id).toMatch(/^pfd_[0-9a-f]{32}$/)
    expect(await env.h['projects.listFolders']({})).toEqual([first, second])
    expect(env.emitted.at(-1)).toEqual(['projects'])

    const { project } = env.s.projects.create({ name: '读论文', folderId: first.id, color: 11 })
    const task = env.s.tasks.create({ title: '读一个章节', projectId: project.id })
    expect(project.folderId).toBe(first.id)
    expect(project.color).toBe(11)
    expect(env.s.projects.update({ id: project.id, folderId: second.id }).folderId).toBe(second.id)
    env.reopen()
    expect(env.s.projects.listFolders()).toEqual([first, second])
    expect(env.s.projects.get({ id: project.id }).project).toMatchObject({ folderId: second.id, color: 11 })
    expect(env.s.tasks.detail({ id: task.id }).project?.folderId).toBe(second.id)

    expect(env.s.projects.update({ id: project.id, folderId: null }).folderId ?? null).toBeNull()
    expect(env.s.tasks.find(task.id)?.projectId).toBe(project.id)

    const renamed = await env.h['projects.renameFolder']({ id: first.id, name: '  \0深度研究  ' })
    expect(renamed).toEqual({ id: first.id, name: '深度研究' })
    expect(env.emitted.at(-1)).toEqual(['projects'])
    env.reopen()
    expect(env.s.projects.listFolders()).toEqual([second, renamed])
  })

  it('给已有项目换色后，计划块、截止标记和专注区间读取同一个颜色', () => {
    const { project } = env.s.projects.create({ name: '阅读' })
    const task = env.s.tasks.create({ title: '读一个章节', projectId: project.id, dueDate: '2026-11-11' })
    const from = env.clock.now
    const to = from + HOUR
    const block = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: from, endAt: to, note: '' })
    const session = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    advance(env, MINUTE)
    env.s.sessions.end({ id: session.id })
    const folder = env.s.projects.createFolder({ name: '学习' })
    env.emitted.length = 0

    const updated = env.s.projects.update({ id: project.id, color: 9, folderId: folder.id })
    expect(updated.updatedAt).toBe(project.updatedAt)
    expect(env.emitted).toEqual([['projects']])
    const calendar = env.s.blocks.range({ from, to })
    expect(calendar.blocks).toMatchObject([{ projectColor: 9 }])
    expect(calendar.dueTasks).toMatchObject([{ projectColor: 9 }])
    expect(env.s.sessions.range({ from, to })).toMatchObject([{ projectColor: 9 }])
    expect(env.s.projects.update({ id: project.id, color: 0 }).color).toBe(0)
  })

  it('只删除选定文件夹，清除普通和归档项目的文件夹归属，保留项目及关联数据', async () => {
    const folder = env.s.projects.createFolder({ name: '学习' })
    const otherFolder = env.s.projects.createFolder({ name: '工作' })
    const { project } = env.s.projects.create({ name: '阅读', intent: '整理读书笔记', color: 9, folderId: folder.id })
    const { project: archived } = env.s.projects.create({ name: '归档项目', folderId: folder.id })
    const { project: other } = env.s.projects.create({ name: '其他项目', folderId: otherFolder.id })
    const task = env.s.tasks.create({ title: '读一个章节', projectId: project.id })
    env.s.tasks.create({ title: '归档项目的任务', projectId: archived.id })
    const from = env.clock.now
    const block = env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: from, endAt: from + HOUR, note: '' })
    const session = env.s.sessions.start({ taskId: task.id, blockId: block.id })
    env.s.entries.create({ body: '章节要点', target: { kind: 'session', id: session.id } })
    advance(env, MINUTE)
    env.s.sessions.end({ id: session.id })
    env.s.projects.archive({ id: archived.id })

    const expected = [project.id, archived.id].map((id) => {
      const detail = env.s.projects.get({ id })
      delete detail.project.folderId
      return detail
    })
    env.emitted.length = 0
    expect(await env.h['projects.deleteFolder']({ id: folder.id })).toEqual({})
    expect(await env.h['projects.deleteFolder']({ id: folder.id })).toEqual({})
    expect(env.emitted).toEqual([['projects']])

    env.reopen()
    expect(env.s.projects.listFolders()).toEqual([otherFolder])
    expect(env.s.projects.get({ id: project.id })).toEqual(expected[0])
    expect(env.s.projects.get({ id: archived.id })).toEqual(expected[1])
    expect(env.s.projects.get({ id: other.id }).project).toEqual(other)
    expect(env.s.tasks.detail({ id: task.id })).toMatchObject({
      item: { task: { projectId: project.id } },
      blocks: [{ block: { id: block.id, taskId: task.id } }],
      sessions: [{ id: session.id, taskId: task.id, blockId: block.id }],
      entries: [{ entry: { body: '章节要点', projectId: project.id, taskId: task.id, sessionId: session.id } }],
    })
  })

  it('拒绝空文件夹名、无效颜色和不存在的文件夹，保留原项目数据', () => {
    const { project } = env.s.projects.create({ name: '阅读' })
    const missing = 'pfd_00000000000000000000000000000000'
    expectError(() => env.s.projects.createFolder({ name: '  ' }), 'daybook/invalid-params', 'name')
    const folder = env.s.projects.createFolder({ name: '研究' })
    expectError(() => env.s.projects.renameFolder({ id: folder.id, name: ' \0 ' }), 'daybook/invalid-params', 'name')
    expectError(() => env.s.projects.renameFolder({ id: missing, name: '有效名' }), 'daybook/not-found', 'projectFolder')
    expectError(() => env.s.projects.renameFolder({ id: project.id, name: '有效名' }), 'daybook/invalid-params', 'id')
    expectError(() => env.s.projects.create({ name: '新项目', color: PROJECT_COLOR_COUNT }), 'daybook/invalid-params', 'color')
    expectError(() => env.s.projects.create({ name: '新项目', folderId: missing }), 'daybook/not-found', 'projectFolder')
    expectError(() => env.s.projects.update({ id: project.id, color: 1.5 }), 'daybook/invalid-params', 'color')
    expectError(() => env.s.projects.update({ id: project.id, folderId: project.id }), 'daybook/invalid-params', 'folderId')
    expectError(() => env.s.projects.update({ id: project.id, color: 9, folderId: missing }), 'daybook/not-found', 'projectFolder')
    expectError(() => env.s.projects.deleteFolder({ id: project.id }), 'daybook/invalid-params', 'id')
    expect(env.s.projects.get({ id: project.id }).project).toEqual(project)
    expect(count(env.db, 'projects')).toBe(1)
  })
})
