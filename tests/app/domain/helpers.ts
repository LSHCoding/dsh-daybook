// 领域服务单测的公共环境：临时目录里的真实 SQLite 库（node:sqlite）、可拨动的假时钟和可切换的时区。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { expect } from 'vitest'
import { createDomain, type Domain } from '../../../src/app/main/domain/index.ts'
import { openDatabase } from '../../../src/app/main/store/db.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { zonedToEpoch } from '../../../src/shared/time.ts'
import type { DataKind, ReconcileInfo } from '../../../src/shared/types.ts'

export const SHANGHAI = 'Asia/Shanghai'
export const NEW_YORK = 'America/New_York'
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE

export interface TestEnv {
  dir: string
  dbPath: string
  db: DatabaseSync
  clock: { now: number; tz: string }
  emitted: DataKind[][]
  reconcileEvents: ReconcileInfo[]
  logs: Array<{ level: string; message: string; fields: unknown }>
  domain: Domain
  s: Domain['services']
  h: Domain['handlers']
  /** 关闭再打开同一个库（「重启后状态一致」），换一套服务实例。 */
  reopen(): void
  close(): void
}

/** 某时区的本地时间 → 时间点。 */
export function at(tz: string, date: string, time = '00:00'): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return zonedToEpoch({ year: year!, month: month!, day: day!, hour: hour!, minute: minute! }, tz)
}

export function createEnv(options: { tz?: string; now?: number } = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), 'daybook-domain-'))
  const dbPath = join(dir, 'data', 'daybook.db')
  const clock = { tz: options.tz ?? SHANGHAI, now: options.now ?? at(options.tz ?? SHANGHAI, '2026-11-11', '09:00') }
  const emitted: DataKind[][] = []
  const reconcileEvents: ReconcileInfo[] = []
  const logs: TestEnv['logs'] = []
  const build = (db: DatabaseSync): Domain => createDomain({
    db,
    now: () => clock.now,
    tz: () => clock.tz,
    emit: (kinds) => {
      emitted.push(kinds)
    },
    log: {
      info: (message, fields) => logs.push({ level: 'info', message, fields }),
      warn: (message, fields) => logs.push({ level: 'warn', message, fields }),
      error: (message, fields) => logs.push({ level: 'error', message, fields }),
    },
    reconcileNeeded: (info) => {
      reconcileEvents.push(info)
    },
  })
  const env: TestEnv = {
    dir,
    dbPath,
    db: openDatabase(dbPath),
    clock,
    emitted,
    reconcileEvents,
    logs,
    domain: undefined as unknown as Domain,
    s: undefined as unknown as Domain['services'],
    h: undefined as unknown as Domain['handlers'],
    reopen() {
      env.db.close()
      env.db = openDatabase(dbPath)
      env.domain = build(env.db)
      env.s = env.domain.services
      env.h = env.domain.handlers
    },
    close() {
      if (env.db.isOpen) env.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  env.domain = build(env.db)
  env.s = env.domain.services
  env.h = env.domain.handlers
  return env
}

/** 拨动时钟；heartbeat 为 true 时每 5 分钟跳一次心跳（模拟小程序一直在运行）。 */
export function advance(env: TestEnv, ms: number, options: { heartbeat?: boolean } = {}): void {
  const step = 5 * MINUTE
  let remaining = ms
  while (remaining > 0) {
    const delta = Math.min(step, remaining)
    env.clock.now += delta
    remaining -= delta
    if (options.heartbeat !== false) env.s.sessions.heartbeat(env.clock.now)
  }
}

/** 断言抛出指定错误码的 DaybookError（可选核对 detail）。 */
export function expectError(fn: () => unknown, code: string, detail?: string): DaybookError {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(DaybookError)
  const error = caught as DaybookError
  expect(error.code).toBe(code)
  if (detail !== undefined) expect(error.detail).toBe(detail)
  return error
}

/** 表的行数。 */
export function count(db: DatabaseSync, table: string, where = '1 = 1', ...params: Array<string | number | null>): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params)
  return Number(row?.['n'] ?? 0)
}

/** 直接写一条对话记录（M1 阶段对话服务还没有，时间线与引用计数的测试用）。 */
export function insertConversation(db: DatabaseSync, row: {
  id: string
  projectId?: string | null
  taskId?: string | null
  snapshot?: unknown
  startedAt: number
  mode?: 'materials' | 'scope-only' | 'unscoped'
  model?: unknown
}): void {
  db.prepare(`INSERT INTO conversations (id, status, mode, scope_json, scope_key, snapshot_json, sharing, include_new, project_id, task_id,
    opening_question, dsh_session_id, host_profile, model_json, started_at, created_at, updated_at)
    VALUES (?, 'active', ?, NULL, NULL, ?, 1, 0, ?, ?, '', NULL, 'web', ?, ?, ?, ?)`).run(
    row.id, row.mode ?? 'materials', row.snapshot === undefined ? null : JSON.stringify(row.snapshot), row.projectId ?? null, row.taskId ?? null,
    row.model === undefined ? null : JSON.stringify(row.model), row.startedAt, row.startedAt, row.startedAt,
  )
}

/** 直接写一份复盘和它的版本。 */
export function insertReview(db: DatabaseSync, row: {
  id: string
  scope: unknown
  projectIds: string[]
  versions: Array<{ id: string; snapshot: unknown; generatedAt: number; parsed?: unknown }>
  status?: 'draft' | 'saved'
}): void {
  const created = row.versions[0]?.generatedAt ?? 0
  const current = row.versions[row.versions.length - 1]?.id ?? null
  db.prepare(`INSERT INTO reviews (id, scope_json, scope_key, project_ids_json, status, current_version_id, created_at, updated_at)
    VALUES (?, ?, 'k', ?, ?, ?, ?, ?)`).run(row.id, JSON.stringify(row.scope), JSON.stringify(row.projectIds), row.status ?? 'draft', current,
    created, created)
  row.versions.forEach((version, index) => {
    db.prepare(`INSERT INTO review_versions (id, review_id, version_no, snapshot_json, raw_text, parsed_json, check_json, generated_at)
      VALUES (?, ?, ?, ?, '', ?, '{}', ?)`).run(version.id, row.id, index + 1,
      typeof version.snapshot === 'string' ? version.snapshot : JSON.stringify(version.snapshot),
      JSON.stringify(version.parsed ?? {}), version.generatedAt)
  })
}

/** 只为测试造一个格式合法的 ID。 */
export function fakeId(prefix: string, n: number): string {
  return `${prefix}_${n.toString(16).padStart(32, '0')}`
}
