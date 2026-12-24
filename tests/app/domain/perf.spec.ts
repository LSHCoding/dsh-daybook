// N-01 性能（testing-plan 第 6 节）：1 万条记录、1 千个任务、2 千个时间块下，
// 保存一条记录 ≤ 100 ms、全文搜索首屏 ≤ 500 ms、切周（blocks.range）≤ 200 ms。
// 阈值直接用需求里的数字，不放宽；每项取 5 次的中位数，避开 CI 机器上偶发的调度抖动。
// 测得的数字打印出来，供 change-log 记录实测值。

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { readExportData, replaceAllData } from '../../../src/app/main/domain/dataio.ts'
import { openDatabase, schemaMatchesMigrations, tx } from '../../../src/app/main/store/db.ts'
import { addDays, startOfLocalDay, startOfWeek } from '../../../src/shared/time.ts'
import { at, createEnv, fakeId, insertReview, SHANGHAI, type TestEnv } from './helpers.ts'
import { generateData } from './generate.ts'

const SCALE = { entries: 10_000, tasks: 1_000, blocks: 2_000 }
const RUNS = 5

let env: TestEnv

function median(fn: () => void): number {
  const samples: number[] = []
  for (let i = 0; i < RUNS; i++) {
    const started = performance.now()
    fn()
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(RUNS / 2)] ?? Number.POSITIVE_INFINITY
}

function report(label: string, ms: number): void {
  console.info(`[perf] ${label}: ${ms.toFixed(1)} ms`)
}

describe('性能（N-01）', () => {
  beforeAll(() => {
    env = createEnv({ now: at(SHANGHAI, '2026-11-11', '18:00') })
    const summary = generateData({ db: env.db, services: env.s, clock: env.clock }, SCALE)
    console.info(`[perf] generated ${summary.entries} entries, ${summary.tasks} tasks, ${summary.blocks} blocks, ${summary.sessions} sessions `
      + `in ${summary.ms} ms`)
  }, 300_000)

  afterAll(() => {
    env.close()
  })

  it('生成的数据量符合 N-01 的规模', () => {
    const n = (table: string): number => Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.['n'])
    expect(n('entries')).toBe(SCALE.entries)
    expect(n('tasks')).toBe(SCALE.tasks)
    expect(n('time_blocks')).toBe(SCALE.blocks)
    expect(n('search_map')).toBe(n('search_index'))
  })

  it('保存一条记录（含索引维护和落盘）≤ 100 ms', () => {
    const task = env.s.tasks.list({})[0]!.task
    let i = 0
    const ms = median(() => {
      env.clock.now += 1000
      env.s.entries.create({ body: `性能测试记录 ${i++} baseline`, target: { kind: 'task', id: task.id } }, { clientRequestId: `perf-${i}` })
    })
    report('entries.create', ms)
    expect(ms).toBeLessThanOrEqual(100)
  })

  it('全文搜索首屏 ≤ 500 ms：中文两字词、三字以上的词、英文词', () => {
    for (const text of ['评价', '评价标准', 'baseline', '实现 结果']) {
      let hits = 0
      const ms = median(() => {
        hits = env.s.search.query({ text, includeInbox: true, includeArchived: false, limit: 50, offset: 0 }).hits.length
      })
      report(`search.query "${text}"`, ms)
      expect(hits).toBeGreaterThan(0)
      expect(ms).toBeLessThanOrEqual(500)
    }
  })

  it('切周：一周的时间块和截止日期 ≤ 200 ms', () => {
    const monday = startOfWeek('2026-11-11', 1)
    let blocks = 0
    const ms = median(() => {
      const data = env.s.blocks.range({ from: startOfLocalDay(monday, SHANGHAI), to: startOfLocalDay(addDays(monday, 7), SHANGHAI) })
      blocks = data.blocks.length
    })
    report('blocks.range (week)', ms)
    expect(blocks).toBeGreaterThan(0)
    expect(ms).toBeLessThanOrEqual(200)
    const monthMs = median(() => {
      env.s.blocks.range({ from: startOfLocalDay('2026-10-26', SHANGHAI), to: startOfLocalDay('2026-12-07', SHANGHAI) })
    })
    report('blocks.range (month grid)', monthMs)
    expect(monthMs).toBeLessThanOrEqual(200)
  })

  it('专注页月视图：一个月的专注、完成的任务和想法 ≤ 50 ms，按索引取会话、区间和想法', () => {
    env.db.exec("UPDATE tasks SET status = 'done', completed_at = created_at WHERE rowid % 2 = 0")
    let days = 0
    const ms = median(() => {
      days = env.s.focus.month({ month: '2026-10' }).length
    })
    report('focus.month', ms)
    expect(days).toBe(31)
    expect(ms).toBeLessThanOrEqual(50)
  })

  it('任务列表与项目页在这个规模下也不卡（记录实测值）', () => {
    // 这两项 N-01 没有给数字；500 ms 和搜索首屏同一档，只为发现量级上的退化
    const listMs = median(() => {
      env.s.tasks.list({ includeDone: true })
    })
    report('tasks.list (all)', listMs)
    const projectId = env.s.projects.list({})[0]!.id
    const projectMs = median(() => {
      env.s.projects.get({ id: projectId })
    })
    report('projects.get', projectMs)
    expect(listMs).toBeLessThanOrEqual(500)
    expect(projectMs).toBeLessThanOrEqual(500)
  })

  // 放在最后：整体替换会换掉这个库里的数据
  it('原位恢复（库能打开时整体替换）和换新库同一量级；全文索引的结构和 secure-delete 不变，搜索照常（审查 #30）', () => {
    const data = readExportData(env.db)
    const fresh = openDatabase(join(env.dir, 'restore-fresh.db'))
    let started = performance.now()
    replaceAllData(fresh, data)
    const freshMs = performance.now() - started
    fresh.close()
    started = performance.now()
    replaceAllData(env.db, data)
    const inPlaceMs = performance.now() - started
    report('replaceAllData (fresh database)', freshMs)
    report('replaceAllData (in place)', inPlaceMs)
    // 修之前 DELETE FROM search_index 之后第一次写索引在这个规模下要 5 秒以上；整表重建后和新库差不多
    expect(inPlaceMs).toBeLessThanOrEqual(Math.max(1_000, freshMs * 3))
    expect(schemaMatchesMigrations(env.db)).toBe(true)
    expect(env.db.prepare("SELECT v FROM search_index_config WHERE k = 'secure-delete'").get()?.['v']).toBe(1)
    const n = (table: string): number => Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.['n'])
    expect(n('search_map')).toBe(n('search_index'))
    expect(env.s.search.query({ text: 'baseline', includeInbox: true, includeArchived: false, limit: 50, offset: 0 }).hits.length).toBeGreaterThan(0)
  }, 120_000)
})

describe('任务详情的相关复盘：记录多、复盘版本多时不随两者的乘积变慢', () => {
  // 一个任务 200 条记录；100 个复盘版本，每个快照约 35 KB、400 个引用。
  // 旧写法对每个版本、每条记录各做一次 instr，任务详情要算 1 秒左右；而它在主进程里同步执行，快速记录的保存会跟着排队。
  // 这里用 200 ms（和切周同一档）：比旧写法低一个量级，又给慢的 CI 机器留了余量。
  const ENTRIES = 200
  const VERSIONS = 100
  const REFS = 400
  let big: TestEnv
  let taskId: string
  let expected: string[]

  beforeAll(() => {
    big = createEnv({ now: at(SHANGHAI, '2026-11-11', '18:00') })
    const projectId = big.s.projects.create({ name: '复盘很多的项目' }).project.id
    taskId = big.s.tasks.create({ title: '记录很多的任务', projectId }).id
    const entryIds: string[] = []
    tx(big.db, () => {
      for (let i = 0; i < ENTRIES; i++) {
        big.clock.now += 1000
        entryIds.push(big.s.entries.create({ body: `第 ${i} 条记录`, target: { kind: 'task', id: taskId } }).id)
      }
      expected = []
      for (let r = 0; r < VERSIONS / 2; r++) {
        const versions = [0, 1].map((k) => {
          const n = r * 2 + k
          const items = Array.from({ length: REFS }, (_, i) => ({ type: 'entry', id: fakeId('ent', 1_000_000 + n * REFS + i), updatedAt: 1 }))
          // 每 10 份复盘里有一份的第二个版本引用了这个任务的最后一条记录（最坏情况：要扫到最后才命中）
          if (k === 1 && r % 10 === 0) items.push({ type: 'entry', id: entryIds[ENTRIES - 1] ?? '', updatedAt: 1 })
          return { id: fakeId('rvv', n + 1), snapshot: { version: 1, scopeLabel: `第 ${r} 份`, items }, generatedAt: big.clock.now + n }
        })
        const reviewId = fakeId('rev', r + 1)
        if (r % 10 === 0) expected.push(reviewId)
        insertReview(big.db, { id: reviewId, scope: { kind: 'project', projectId }, projectIds: [projectId], versions })
      }
    })
  }, 120_000)

  afterAll(() => {
    big.close()
  })

  it('tasks.detail ≤ 200 ms，相关复盘的结果正确', () => {
    let reviews: string[] = []
    const ms = median(() => {
      reviews = big.s.tasks.detail({ id: taskId }).reviews.map(r => r.id)
    })
    report(`tasks.detail (${ENTRIES} entries, ${VERSIONS} review versions)`, ms)
    expect(reviews.sort()).toEqual([...expected].sort())
    expect(ms).toBeLessThanOrEqual(200)
  })
})
