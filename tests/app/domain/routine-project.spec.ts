// V0.1.5 日常块与默认项目「生活」：一次性建项目、迁移来的日常块挂上去、日常块的项目进日历、旧备份里的 busy 块导入。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { replaceAllData, restoreMetaOf } from '../../../src/app/main/domain/dataio.ts'
import { readExportData } from '../../../src/app/main/domain/dataio/tables.ts'
import { checkExportFile, makeExportFile, type ExportFile } from '../../../src/shared/export-format.ts'
import type { BlockDraft } from '../../../src/shared/types.ts'
import { at, createEnv, expectError, SHANGHAI, type TestEnv } from './helpers.ts'

let env: TestEnv

beforeEach(() => {
  env = createEnv()
})

afterEach(() => {
  env.close()
})

const DAY = '2026-11-12'

function routine(title: string, start: string, end: string, projectId?: string | null): BlockDraft {
  return {
    kind: 'routine', taskId: null, title, startAt: at(SHANGHAI, DAY, start), endAt: at(SHANGHAI, DAY, end), note: '',
    ...(projectId === undefined ? {} : { projectId }),
  }
}

function routineKey(): string | undefined {
  const value = env.db.prepare("SELECT value FROM meta WHERE key = 'routine_project_id'").get()?.['value']
  return typeof value === 'string' ? value : undefined
}

function pendingFlag(): unknown {
  return env.db.prepare("SELECT value FROM meta WHERE key = 'routine_assign_pending'").get()?.['value']
}

function setPendingFlag(): void {
  env.db.prepare("INSERT INTO meta (key, value) VALUES ('routine_assign_pending', '1')").run()
}

/** 按当前库导出一份文件（经 JSON 来回一次，和写到磁盘上的一样），routineProjectId 取 meta 里的键。 */
function exportNow(): ExportFile {
  return JSON.parse(JSON.stringify(makeExportFile({
    data: readExportData(env.db), exportedAt: new Date(env.clock.now).toISOString(), timeZone: SHANGHAI, appVersion: '0.1.5',
    routineProjectId: routineKey() ?? null,
  }))) as ExportFile
}

/** 校验文件，再按恢复流程写进当前库（和 dataio.ts 的原位恢复同一个写入函数）。 */
function restore(file: unknown): void {
  const checked = checkExportFile(file)
  if (!checked.ok) throw new Error(`invalid export file: ${checked.detail}`)
  replaceAllData(env.db, checked.file.data, restoreMetaOf(checked.file))
}

function projectNames(): string[] {
  return env.s.projects.list({ includeArchived: true }).map(project => project.name).sort()
}

describe('默认项目「生活」', () => {
  it('键不在时按语言建一次，绿色；没有「待挂」标记时没挂项目的日常块不动（用户自己的选择，红线 1）', () => {
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00'))
    expect(loose.projectId).toBeNull()

    env.s.projects.ensureRoutineProject('zh')
    const id = routineKey()
    expect(id).toBeDefined()
    const life = env.s.projects.find(id!)
    expect(life?.name).toBe('生活')
    expect(life?.color).toBe(1)
    expect(env.s.blocks.find(loose.id)?.projectId).toBeNull()
    expect(env.s.projects.routineDefault()).toEqual({ projectId: id })
  })

  it('带「待挂」标记时：没挂项目的日常块挂到「生活」，已挂项目的不动，挂完删标记，之后新建的不再挂', () => {
    const other = env.s.projects.create({ name: '健身' }).project
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00'))
    const kept = env.s.blocks.create(routine('跑步', '18:00', '19:00', other.id))
    setPendingFlag()

    env.s.projects.ensureRoutineProject('zh')
    const id = routineKey()
    expect(env.s.blocks.find(loose.id)?.projectId).toBe(id)
    expect(env.s.blocks.find(kept.id)?.projectId).toBe(other.id)
    expect(pendingFlag()).toBeUndefined()

    const later = env.s.blocks.create(routine('发呆', '15:00', '15:30', null))
    env.s.projects.ensureRoutineProject('zh')
    expect(env.s.blocks.find(later.id)?.projectId).toBeNull()
  })

  it('英文界面叫 Life', () => {
    env.s.projects.ensureRoutineProject('en')
    expect(env.s.projects.find(routineKey()!)?.name).toBe('Life')
  })

  it('键在就不重建：改名、归档之后再跑也不新建项目；归档后默认值为空', () => {
    env.s.projects.ensureRoutineProject('zh')
    const id = routineKey()!
    env.s.projects.update({ id, name: '日子' })
    env.s.projects.ensureRoutineProject('zh')
    env.s.projects.archive({ id })
    env.reopen()
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).toBe(id)
    expect(env.s.projects.list({ includeArchived: true }).map(project => project.id)).toEqual([id])
    expect(env.s.projects.routineDefault()).toEqual({ projectId: null })
    // 已归档之后新建的日常块不会被自动挂上去
    const later = env.s.blocks.create(routine('发呆', '15:00', '15:30'))
    env.s.projects.ensureRoutineProject('zh')
    expect(env.s.blocks.find(later.id)?.projectId).toBeNull()
  })

  it('键指向的项目不在了：默认值为空；再跑一次就新建「生活」、改写键', () => {
    const gone = `prj_${'9'.repeat(32)}`
    env.db.prepare("INSERT INTO meta (key, value) VALUES ('routine_project_id', ?)").run(gone)
    expect(env.s.projects.routineDefault()).toEqual({ projectId: null })
    env.s.projects.ensureRoutineProject('zh')
    const id = routineKey()
    expect(id).not.toBe(gone)
    expect(env.s.projects.find(id!)?.name).toBe('生活')
    expect(env.s.projects.routineDefault()).toEqual({ projectId: id })
  })
})

/** 让下一个建出来的项目比 project 晚（created_at 相同时按 id 排，这里不依赖随机 id 的顺序）。 */
function advanceAfter(_project: { id: string }): void {
  env.clock.now += 1000
  env.s.projects.create({ name: '生活' })
}

describe('库里已有同名项目', () => {
  it('没有待挂标记：复用未归档的同名项目，不再建第二个「生活」，meta 记下它的 ID', () => {
    const mine = env.s.projects.create({ name: '生活' }).project
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).toBe(mine.id)
    expect(projectNames()).toEqual(['生活'])
  })

  it('有待挂标记：旧日常块挂到用户自己的同名项目上；同名有几个时取最早建的', () => {
    const first = env.s.projects.create({ name: '生活' }).project
    advanceAfter(first)
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00'))
    setPendingFlag()
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).toBe(first.id)
    expect(env.s.blocks.find(loose.id)?.projectId).toBe(first.id)
    expect(pendingFlag()).toBeUndefined()
    // 之后建的那个同名项目还在，没有再多出第三个
    expect(projectNames()).toEqual(['生活', '生活'])
  })

  it('同名项目已归档：不复用，照旧新建', () => {
    const old = env.s.projects.create({ name: '生活' }).project
    env.s.projects.archive({ id: old.id })
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).not.toBe(old.id)
    expect(projectNames()).toEqual(['生活', '生活'])
  })
})

describe('日常块的项目', () => {
  it('日历：日常块取自己的项目，任务块取任务的项目；日常块的项目归档后标已归档', () => {
    const life = env.s.projects.create({ name: '生活', color: 1 }).project
    const work = env.s.projects.create({ name: '工作', color: 3 }).project
    const task = env.s.tasks.create({ title: '写周报', projectId: work.id })
    env.s.blocks.create(routine('午饭', '12:00', '13:00', life.id))
    env.s.blocks.create({ kind: 'task', taskId: task.id, projectId: life.id, title: '', startAt: at(SHANGHAI, DAY, '14:00'), endAt: at(SHANGHAI, DAY, '15:00'), note: '' })
    env.s.blocks.create(routine('发呆', '16:00', '16:30', null))
    const range = { from: at(SHANGHAI, DAY), to: at(SHANGHAI, '2026-11-13') }
    const [lunch, write, idle] = env.s.blocks.range(range).blocks
    expect([lunch?.projectId, lunch?.projectName, lunch?.projectColor, lunch?.archived]).toEqual([life.id, '生活', 1, false])
    // 任务块的项目跟着任务走，草稿里带的项目不存
    expect(write?.block.projectId).toBeNull()
    expect([write?.projectId, write?.projectColor]).toEqual([work.id, 3])
    expect([idle?.projectId, idle?.projectColor, idle?.archived]).toEqual([null, null, false])

    env.s.projects.archive({ id: life.id })
    expect(env.s.blocks.range(range).blocks[0]?.archived).toBe(true)
  })

  it('新建和修改：项目要存在且未归档；不带 projectId 的修改保留原项目，显式 null 取消', () => {
    const life = env.s.projects.create({ name: '生活' }).project
    const gone = env.s.projects.create({ name: '旧' }).project
    env.s.projects.archive({ id: gone.id })
    expectError(() => env.s.blocks.create(routine('午饭', '12:00', '13:00', gone.id)), 'daybook/project/archived')
    expectError(() => env.s.blocks.create(routine('午饭', '12:00', '13:00', `prj_${'8'.repeat(32)}`)), 'daybook/not-found', 'project')

    const block = env.s.blocks.create(routine('午饭', '12:00', '13:00', life.id))
    const moved = env.s.blocks.update(block.id, routine('午饭', '12:30', '13:30'))
    expect(moved.projectId).toBe(life.id)
    const cleared = env.s.blocks.update(block.id, routine('午饭', '12:30', '13:30', null))
    expect(cleared.projectId).toBeNull()
  })
})

describe('导入旧备份', () => {
  it('结构版本 7 的文件：busy 块按日常导入、项目为空，恢复时打「待挂」标记；之后建「生活」，只挂这些块', () => {
    const work = env.s.projects.create({ name: '工作' }).project
    const task = env.s.tasks.create({ title: '写周报', projectId: work.id })
    env.s.blocks.create(routine('午饭', '12:00', '13:00'))
    env.s.blocks.create(routine('晚饭', '18:00', '19:00'))
    env.s.blocks.create({ kind: 'task', taskId: task.id, title: '', startAt: at(SHANGHAI, DAY, '14:00'), endAt: at(SHANGHAI, DAY, '15:00'), note: '' })
    const current = exportNow()
    // 做成版本 7 的样子：没有 projectId 和 routineProjectId，日常块的类型叫 busy
    const { routineProjectId: _routineProjectId, ...head } = current
    const legacy = JSON.parse(JSON.stringify({
      ...head,
      schemaVersion: 7,
      data: {
        ...current.data,
        timeBlocks: current.data.timeBlocks.map(({ projectId: _projectId, ...row }) => (row.kind === 'routine' ? { ...row, kind: 'busy' } : row)),
      },
    })) as unknown
    const checked = checkExportFile(legacy)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.file.data.timeBlocks.map(row => [row.kind, row.projectId])).toEqual([['routine', null], ['routine', null], ['task', null]])
    expect(restoreMetaOf(checked.file)).toEqual({ routineProjectId: null, routineAssignPending: true })

    // 恢复之前库里另有一个「生活」：键指向它，恢复后它不在了，键也要删掉
    env.s.projects.ensureRoutineProject('zh')
    restore(legacy)
    expect(routineKey()).toBeUndefined()
    expect(pendingFlag()).toBe('1')
    const range = { from: at(SHANGHAI, DAY), to: at(SHANGHAI, '2026-11-13') }
    expect(env.s.blocks.range(range).blocks.map(item => item.block.projectId)).toEqual([null, null, null])

    env.s.projects.ensureRoutineProject('zh')
    const life = routineKey()
    expect(projectNames()).toEqual(['工作', '生活'])
    expect(env.s.blocks.range(range).blocks.map(item => [item.block.kind, item.block.projectId])).toEqual([
      ['routine', life], ['task', null], ['routine', life],
    ])
    expect(pendingFlag()).toBeUndefined()
  })

  it('结构版本 7 的文件里没有忙碌块：不打标记', () => {
    env.s.projects.create({ name: '工作' })
    const { routineProjectId: _routineProjectId, ...head } = exportNow()
    const checked = checkExportFile({ ...head, schemaVersion: 7 })
    expect(checked.ok && restoreMetaOf(checked.file)).toEqual({ routineProjectId: null, routineAssignPending: false })
    restore({ ...head, schemaVersion: 7 })
    expect(pendingFlag()).toBeUndefined()
  })

  it('原位恢复版本 8 的文件：沿用文件里的默认项目，不再多建「生活」；文件里没挂项目的日常块不动', () => {
    env.s.projects.ensureRoutineProject('zh')
    const fileLife = routineKey()!
    env.s.projects.update({ id: fileLife, name: '日子' })
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00', null))
    const file = exportNow()
    expect(file.routineProjectId).toBe(fileLife)

    // 导出之后库里的数据换过一轮：清掉再建一个新的「生活」，键指向新的
    restore({ ...file, routineProjectId: null })
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).not.toBe(fileLife)

    restore(file)
    expect(routineKey()).toBe(fileLife)
    env.s.projects.ensureRoutineProject('zh')
    expect(routineKey()).toBe(fileLife)
    expect(projectNames()).toEqual(['日子'])
    expect(env.s.blocks.find(loose.id)?.projectId).toBeNull()
    expect(env.s.projects.routineDefault()).toEqual({ projectId: fileLife })
  })

  it('恢复到新建的库（meta 为空）：版本 8 文件里没挂项目的日常块不动，「生活」只有文件里那一个', () => {
    env.s.projects.ensureRoutineProject('zh')
    const life = routineKey()!
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00', null))
    const kept = env.s.blocks.create(routine('跑步', '18:00', '19:00'))
    expect(kept.projectId).toBeNull()
    env.s.blocks.update(kept.id, routine('跑步', '18:00', '19:00', life))
    const file = exportNow()

    const fresh = createEnv()
    try {
      const checked = checkExportFile(file)
      if (!checked.ok) throw new Error(checked.detail)
      replaceAllData(fresh.db, checked.file.data, restoreMetaOf(checked.file))
      fresh.s.projects.ensureRoutineProject('zh')
      expect(fresh.db.prepare("SELECT value FROM meta WHERE key = 'routine_project_id'").get()?.['value']).toBe(life)
      expect(fresh.s.projects.list({ includeArchived: true }).map(project => project.id)).toEqual([life])
      expect(fresh.s.blocks.find(loose.id)?.projectId).toBeNull()
      expect(fresh.s.blocks.find(kept.id)?.projectId).toBe(life)
    } finally {
      fresh.close()
    }
  })

  it('原位恢复时带着上一次的「待挂」标记：按文件改写，版本 8 的文件不留标记', () => {
    env.s.projects.ensureRoutineProject('zh')
    const loose = env.s.blocks.create(routine('午饭', '12:00', '13:00', null))
    const file = exportNow()
    setPendingFlag()
    restore(file)
    expect(pendingFlag()).toBeUndefined()
    env.s.projects.ensureRoutineProject('zh')
    expect(env.s.blocks.find(loose.id)?.projectId).toBeNull()
  })

  it('文件里的 routineProjectId 指向文件里没有的项目：不写回，按没有处理', () => {
    const file = exportNow()
    const checked = checkExportFile({ ...file, routineProjectId: `prj_${'6'.repeat(32)}` })
    expect(checked.ok).toBe(true)
    restore({ ...file, routineProjectId: `prj_${'6'.repeat(32)}` })
    expect(routineKey()).toBeUndefined()
    // 不是项目 ID 的值算文件损坏
    const bad = checkExportFile({ ...file, routineProjectId: 'tsk_x' })
    expect(bad.ok ? null : bad.detail).toBe('routineProjectId')
  })

  it('版本 8 的文件导出导入一圈，日常块的项目保留；任务块带项目视为损坏', () => {
    const life = env.s.projects.create({ name: '生活' }).project
    env.s.blocks.create(routine('午饭', '12:00', '13:00', life.id))
    const file = JSON.parse(JSON.stringify(makeExportFile({
      data: readExportData(env.db), exportedAt: new Date(env.clock.now).toISOString(), timeZone: SHANGHAI, appVersion: '0.1.5',
    }))) as ReturnType<typeof makeExportFile>
    const checked = checkExportFile(file)
    expect(checked.ok && checked.file.data.timeBlocks[0]?.projectId).toBe(life.id)

    const task = env.s.tasks.create({ title: '写周报' })
    const broken = JSON.parse(JSON.stringify(makeExportFile({
      data: readExportData(env.db), exportedAt: new Date(env.clock.now).toISOString(), timeZone: SHANGHAI, appVersion: '0.1.5',
    }))) as ReturnType<typeof makeExportFile>
    broken.data.timeBlocks.push({ ...broken.data.timeBlocks[0]!, id: `blk_${'7'.repeat(32)}`, kind: 'task', taskId: task.id })
    broken.counts.timeBlocks += 1
    const result = checkExportFile(broken)
    expect(result.ok ? null : result.detail).toBe('timeBlocks[1].projectId')
  })
})
