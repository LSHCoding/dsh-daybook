// N-01 性能（testing-plan 第 6 节）：1 万条记录、1 千个任务、2 千个时间块下，
// 保存一条记录 ≤ 100 ms、全文搜索首屏 ≤ 500 ms、切周（blocks.range）≤ 200 ms。
// 阈值直接用需求里的数字，不放宽；每项取 5 次的中位数，避开 CI 机器上偶发的调度抖动。
// 测得的数字打印出来，供 change-log 记录实测值。

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addDays, startOfLocalDay, startOfWeek } from '../../../src/shared/time.ts'
import { at, createEnv, SHANGHAI, type TestEnv } from './helpers.ts'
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

  it('任务列表与项目页在这个规模下也不卡（记录实测值）', () => {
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
})
