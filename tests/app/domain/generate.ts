// 性能数据生成（testing-plan 第 6 节、N-01）：perf.spec.ts 和 scripts/gen-data.mjs 共用。
// 全部经领域服务写入（含全文索引维护），在一个事务里完成；随机数带种子，同样的参数生成同样的数据。
// 这些是合成测试数据，只写进临时库，不得出现在真实用户数据里。

import type { DatabaseSync } from 'node:sqlite'
import type { DomainServices } from '../../../src/app/main/domain/index.ts'
import { tx } from '../../../src/app/main/store/db.ts'
import { addDays, localDateMinutesToEpoch, localDateOf } from '../../../src/shared/time.ts'
import type { EntryTarget, Id } from '../../../src/shared/types.ts'

export interface GenerateTarget {
  db: DatabaseSync
  services: DomainServices
  /** 生成期间会拨动它（记录时间、会话起止由当前时间决定），结束后恢复原值。 */
  clock: { now: number; tz: string }
}

export interface GenerateOptions {
  entries: number
  tasks: number
  blocks: number
  projects?: number
  sessions?: number
  seed?: number
  /** 数据铺开的天数（截止到 clock.now）。 */
  spanDays?: number
}

export interface GenerateSummary {
  projects: number
  tasks: number
  blocks: number
  sessions: number
  entries: number
  ms: number
}

const MINUTE = 60_000

/** mulberry32：小而确定的伪随机数。 */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ZH_PHRASES = [
  '今天原本要实现，但发现评价标准还没有明确。', '先明确一个可验证的结果，不扩大实验范围。', '已写出评价标准；实现尚未开始。',
  '和同事讨论了接口设计，决定先做最小对照。', '整理结果时发现数据口径不一致。', '下午被会议打断，进度比预期慢。',
  '复现了上周的问题，定位到缓存失效。', '把实验脚本拆成两步，便于重跑。', '读完两篇相关论文，记下可借鉴的做法。',
  '周会纪要：下周重点是整理结果。', '准备演示材料，补充了对照组的说明。', '重新估算了剩余工作量。',
]
const EN_WORDS = [
  'baseline', 'benchmark', 'refactor', 'follow-up', 'c++ build', 'latency', 'review notes', 'deadline', 'prototype', 'metrics',
  'retrospective', 'experiment', 'design doc', 'a-b test', 'cache miss',
]
const TITLE_WORDS = ['明确评价标准', '实现最小对照', '整理结果', '周会纪要', '接口设计', '数据清洗', '撰写报告', '代码评审', '性能分析', '部署上线']

export function generateData(target: GenerateTarget, options: GenerateOptions): GenerateSummary {
  const started = performance.now()
  const random = rng(options.seed ?? 20261111)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const { services, clock } = target
  const endNow = clock.now
  const tz = clock.tz
  const spanDays = options.spanDays ?? 120
  const startNow = endNow - spanDays * 24 * 60 * MINUTE
  const projectCount = options.projects ?? Math.max(5, Math.ceil(options.tasks / 50))
  const sessionCount = options.sessions ?? Math.ceil(options.tasks / 2)
  const randomTime = (): number => startNow + Math.floor(random() * (endNow - startNow))

  const summary = tx(target.db, () => {
    const projectIds: Id[] = []
    for (let i = 0; i < projectCount; i++) {
      clock.now = startNow + i * MINUTE
      const { project } = services.projects.create({ name: `测试项目 ${i + 1} ${pick(TITLE_WORDS)}`, intent: `${pick(ZH_PHRASES)} ${pick(EN_WORDS)}` })
      projectIds.push(project.id)
    }

    const taskIds: Id[] = []
    for (let i = 0; i < options.tasks; i++) {
      clock.now = startNow + (projectCount + i) * MINUTE
      const withProject = random() > 0.1
      const due = random() < 0.4 ? addDays(localDateOf(endNow, tz), Math.floor(random() * 120) - 60) : null
      const task = services.tasks.create({
        title: `${pick(TITLE_WORDS)} ${i + 1} ${pick(EN_WORDS)}`,
        projectId: withProject ? pick(projectIds) : null,
        description: random() < 0.5 ? `${pick(ZH_PHRASES)} ${pick(EN_WORDS)}` : '',
        dueDate: due,
        estimateMinutes: random() < 0.5 ? 30 + Math.floor(random() * 8) * 15 : null,
      })
      taskIds.push(task.id)
    }

    // 时间块：铺在 [开始, 结束 + 14 天]，7:00–20:00 开始，30–120 分钟，不跨本地午夜；85% 是任务块
    clock.now = endNow
    const firstDate = localDateOf(startNow, tz)
    const dayCount = spanDays + 14
    for (let i = 0; i < options.blocks; i++) {
      const date = addDays(firstDate, Math.floor(random() * dayCount))
      const startMinutes = 7 * 60 + Math.floor(random() * 26) * 30
      const duration = 30 + Math.floor(random() * 4) * 30
      const isTask = random() < 0.85
      services.blocks.create({
        kind: isTask ? 'task' : 'routine',
        taskId: isTask ? pick(taskIds) : null,
        title: isTask ? '' : `会议 ${i + 1}`,
        startAt: localDateMinutesToEpoch(date, startMinutes, tz),
        endAt: localDateMinutesToEpoch(date, Math.min(startMinutes + duration, 24 * 60), tz),
        note: '',
      }, { acceptOverlap: true })
    }

    // 工作会话：按时间先后依次开始、每 5 分钟心跳、结束（同一时间只有一个未结束的会话）
    const sessionIds: Id[] = []
    const sessionStep = Math.floor((endNow - startNow) / Math.max(1, sessionCount))
    for (let i = 0; i < sessionCount; i++) {
      clock.now = startNow + i * sessionStep
      const session = services.sessions.start({ taskId: pick(taskIds) })
      const minutes = 20 + Math.floor(random() * 70)
      for (let m = 5; m <= minutes; m += 5) {
        clock.now += 5 * MINUTE
        services.sessions.heartbeat(clock.now)
      }
      services.sessions.end({ id: session.id })
      sessionIds.push(session.id)
    }

    // 记录：60% 挂任务、15% 挂项目、15% 收件箱、10% 挂会话；正文中英混排
    for (let i = 0; i < options.entries; i++) {
      clock.now = randomTime()
      const roll = random()
      let entryTarget: EntryTarget
      if (roll < 0.6) entryTarget = { kind: 'task', id: pick(taskIds) }
      else if (roll < 0.75) entryTarget = { kind: 'project', id: pick(projectIds) }
      else if (roll < 0.9 || sessionIds.length === 0) entryTarget = { kind: 'inbox' }
      else entryTarget = { kind: 'session', id: pick(sessionIds) }
      const body = random() < 0.5 ? `${pick(ZH_PHRASES)} ${pick(EN_WORDS)}` : `${pick(EN_WORDS)}: ${pick(ZH_PHRASES)}${pick(ZH_PHRASES)}`
      services.entries.create({ body, target: entryTarget })
    }

    // 少量完成和归档，让过滤条件有东西可过滤（放在最后：归档的任务不能再排块、记记录）
    clock.now = endNow
    for (let i = 0; i < taskIds.length; i += 7) services.tasks.setStatus({ id: taskIds[i]!, status: 'done' })
    for (let i = 3; i < taskIds.length; i += 31) services.tasks.archive({ id: taskIds[i]! })

    return {
      projects: projectIds.length,
      tasks: taskIds.length,
      blocks: options.blocks,
      sessions: sessionIds.length,
      entries: options.entries,
    }
  })
  clock.now = endNow
  return { ...summary, ms: Math.round(performance.now() - started) }
}
