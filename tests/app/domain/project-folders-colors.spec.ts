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

  it('拒绝空文件夹名、无效颜色和不存在的文件夹，保留原项目数据', () => {
    const { project } = env.s.projects.create({ name: '阅读' })
    const missing = 'pfd_00000000000000000000000000000000'
    expectError(() => env.s.projects.createFolder({ name: '  ' }), 'daybook/invalid-params', 'name')
    expectError(() => env.s.projects.create({ name: '新项目', color: PROJECT_COLOR_COUNT }), 'daybook/invalid-params', 'color')
    expectError(() => env.s.projects.create({ name: '新项目', folderId: missing }), 'daybook/not-found', 'projectFolder')
    expectError(() => env.s.projects.update({ id: project.id, color: 1.5 }), 'daybook/invalid-params', 'color')
    expectError(() => env.s.projects.update({ id: project.id, folderId: project.id }), 'daybook/invalid-params', 'folderId')
    expectError(() => env.s.projects.update({ id: project.id, color: 9, folderId: missing }), 'daybook/not-found', 'projectFolder')
    expect(env.s.projects.get({ id: project.id }).project).toEqual(project)
    expect(count(env.db, 'projects')).toBe(1)
  })
})
