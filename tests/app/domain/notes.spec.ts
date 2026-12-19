// 项目笔记（V0.1.5）：增删改查、校验、归档项目只读、排序、dataChanged、重启后数据还在。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DaybookError } from '../../../src/shared/errors.ts'
import { createEnv, expectError, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

function project(name = '论文') {
  return env.s.projects.create({ name }).project
}

describe('notes.create / get', () => {
  it('建笔记：标题去首尾空白，正文保留原样，记下时间；正文默认为空', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '  实验记录  ', body: '## 第一轮\n\n- 跑完\n' })
    expect(note).toMatchObject({ projectId: p.id, title: '实验记录', body: '## 第一轮\n\n- 跑完\n', createdAt: env.clock.now, updatedAt: env.clock.now })
    expect(note.id).toMatch(/^nte_[0-9a-f]{32}$/)
    expect(env.s.notes.get({ id: note.id })).toEqual(note)
    expect(env.s.notes.create({ projectId: p.id, title: '空正文' }).body).toBe('')
  })

  it('去掉标题和正文里的 U+0000（node:sqlite 读到它会截断）', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: 'a\u0000b', body: 'x\u0000y' })
    expect(note.title).toBe('ab')
    expect(note.body).toBe('xy')
  })

  it('标题为空、全是空白或只有 U+0000：daybook/note/title-required', () => {
    const p = project()
    for (const title of ['', '   ', '\n\t', '\u0000']) {
      expectError(() => env.s.notes.create({ projectId: p.id, title }), 'daybook/note/title-required')
    }
    expect(env.s.notes.list({ projectId: p.id })).toEqual([])
  })

  it('项目不存在：not-found；项目已归档：daybook/project/archived；参数不合格：invalid-params', () => {
    const p = project()
    expectError(() => env.s.notes.create({ projectId: `prj_${'0'.repeat(32)}`, title: '笔记' }), 'daybook/not-found')
    env.s.projects.archive({ id: p.id })
    expectError(() => env.s.notes.create({ projectId: p.id, title: '笔记' }), 'daybook/project/archived')
    expectError(() => env.s.notes.create({ projectId: 'nope', title: '笔记' }), 'daybook/invalid-params')
    expectError(() => env.s.notes.create({ projectId: p.id, title: 'x'.repeat(201) }), 'daybook/invalid-params')
    expectError(() => env.s.notes.create({ projectId: p.id, title: '笔记', body: 5 as unknown as string }), 'daybook/invalid-params')
    expectError(() => env.s.notes.get({ id: `nte_${'0'.repeat(32)}` }), 'daybook/not-found')
    expectError(() => env.s.notes.get({ id: p.id }), 'daybook/invalid-params')
  })
})

describe('notes.list', () => {
  it('只列这个项目的笔记，按更新时间倒序；同一时刻的按创建顺序倒序', () => {
    const a = project('A')
    const b = project('B')
    const first = env.s.notes.create({ projectId: a.id, title: '一' })
    env.clock.now += 1000
    const second = env.s.notes.create({ projectId: a.id, title: '二' })
    env.s.notes.create({ projectId: b.id, title: '别的项目' })
    env.clock.now += 1000
    expect(env.s.notes.list({ projectId: a.id }).map(note => note.title)).toEqual(['二', '一'])
    // 改了第一条：更新时间最新，排到最前
    env.s.notes.update({ id: first.id, body: '补充' })
    expect(env.s.notes.list({ projectId: a.id }).map(note => note.id)).toEqual([first.id, second.id])
    expect(env.s.notes.list({ projectId: b.id })).toHaveLength(1)
  })

  it('归档项目的笔记照样能列、能读', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '留着' })
    env.s.projects.archive({ id: p.id })
    expect(env.s.notes.list({ projectId: p.id })).toEqual([note])
    expect(env.s.notes.get({ id: note.id })).toEqual(note)
  })
})

describe('notes.update', () => {
  it('改标题、改正文；没传的字段不动；更新时间变、创建时间不变', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '旧标题', body: '旧正文' })
    env.clock.now += 5000
    const renamed = env.s.notes.update({ id: note.id, title: ' 新标题 ' })
    expect(renamed).toMatchObject({ title: '新标题', body: '旧正文', createdAt: note.createdAt, updatedAt: env.clock.now })
    env.clock.now += 5000
    const edited = env.s.notes.update({ id: note.id, body: '' })
    expect(edited).toMatchObject({ title: '新标题', body: '', updatedAt: env.clock.now })
  })

  it('内容没变就什么也不写：更新时间不动，也不通知界面', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '标题', body: '正文' })
    env.clock.now += 5000
    env.emitted.length = 0
    expect(env.s.notes.update({ id: note.id, title: '标题', body: '正文' })).toEqual(note)
    expect(env.s.notes.update({ id: note.id })).toEqual(note)
    expect(env.emitted).toEqual([])
  })

  it('标题改成空：daybook/note/title-required，原笔记不变', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '标题', body: '正文' })
    expectError(() => env.s.notes.update({ id: note.id, title: '  ' }), 'daybook/note/title-required')
    expect(env.s.notes.get({ id: note.id })).toEqual(note)
  })

  it('所在项目已归档：拒绝修改，取消归档后可以改', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '标题', body: '正文' })
    env.s.projects.archive({ id: p.id })
    expectError(() => env.s.notes.update({ id: note.id, body: '新正文' }), 'daybook/project/archived')
    expect(env.s.notes.get({ id: note.id }).body).toBe('正文')
    env.s.projects.unarchive({ id: p.id })
    expect(env.s.notes.update({ id: note.id, body: '新正文' }).body).toBe('新正文')
  })

  it('不存在的笔记：not-found', () => {
    expectError(() => env.s.notes.update({ id: `nte_${'0'.repeat(32)}`, title: 'x' }), 'daybook/not-found')
  })
})

describe('notes.remove', () => {
  it('删除只删这一条；删除不存在的笔记是空操作', () => {
    const p = project()
    const keep = env.s.notes.create({ projectId: p.id, title: '留' })
    const drop = env.s.notes.create({ projectId: p.id, title: '删' })
    env.emitted.length = 0
    expect(env.s.notes.remove({ id: drop.id })).toEqual({})
    expect(env.s.notes.list({ projectId: p.id })).toEqual([keep])
    expect(env.emitted).toEqual([['notes']])
    env.emitted.length = 0
    expect(env.s.notes.remove({ id: drop.id })).toEqual({})
    expect(env.emitted).toEqual([])
    expect(() => env.s.notes.remove({ id: 'bad' })).toThrow(DaybookError)
  })

  it('所在项目已归档：拒绝删除，笔记还在；取消归档后可以删', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: '标题' })
    env.s.projects.archive({ id: p.id })
    env.emitted.length = 0
    expectError(() => env.s.notes.remove({ id: note.id }), 'daybook/project/archived')
    expect(env.emitted).toEqual([])
    expect(env.s.notes.get({ id: note.id })).toEqual(note)
    env.s.projects.unarchive({ id: p.id })
    expect(env.s.notes.remove({ id: note.id })).toEqual({})
    expect(env.s.notes.list({ projectId: p.id })).toEqual([])
  })
})

describe('dataChanged 与重启', () => {
  it('新建、修改、删除各发一次 notes 通知', () => {
    const p = project()
    env.emitted.length = 0
    const note = env.s.notes.create({ projectId: p.id, title: '标题' })
    env.s.notes.update({ id: note.id, body: '正文' })
    env.s.notes.remove({ id: note.id })
    expect(env.emitted).toEqual([['notes'], ['notes'], ['notes']])
  })

  it('失败的写入不通知', () => {
    const p = project()
    env.emitted.length = 0
    expectError(() => env.s.notes.create({ projectId: p.id, title: '' }), 'daybook/note/title-required')
    expect(env.emitted).toEqual([])
  })

  it('经 handlers 调用（界面走的路径）；重新打开数据库后笔记还在', async () => {
    const p = project()
    const note = await env.h['notes.create']({ projectId: p.id, title: '标题', body: '正文' })
    expect(await env.h['notes.list']({ projectId: p.id })).toEqual([note])
    env.reopen()
    expect(env.s.notes.get({ id: note.id })).toEqual(note)
    await env.h['notes.update']({ id: note.id, title: '改名' })
    expect((await env.h['notes.get']({ id: note.id })).title).toBe('改名')
    await env.h['notes.remove']({ id: note.id })
    expect(await env.h['notes.list']({ projectId: p.id })).toEqual([])
  })

  it('日志里没有标题和正文', () => {
    const p = project()
    const note = env.s.notes.create({ projectId: p.id, title: 'SENTINEL-标题', body: 'SENTINEL-正文' })
    env.s.notes.update({ id: note.id, body: 'SENTINEL-新正文' })
    env.s.notes.remove({ id: note.id })
    expect(JSON.stringify(env.logs)).not.toContain('SENTINEL')
  })
})
