#!/usr/bin/env node
// 生成性能测试数据（testing-plan 第 6 节、7.11「1 万条记录的数据，生成到一个临时 DSH_HOME」）。
// 经领域服务写入（含全文索引），生成逻辑和 tests/app/domain/perf.spec.ts 共用 tests/app/domain/generate.ts。
// Node 24 起默认去掉 TypeScript 类型后直接运行 .ts，所以这里可以直接 import 源码，不用先构建。
//
// 只往新文件里写：目标库已存在时拒绝（除非 --append），避免把合成数据混进真实的 daybook.db。
// 输出只有数量和耗时，不打印任何记录内容。

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const HELP = `Usage: node scripts/gen-data.mjs (--db <file> | --home <DSH_HOME>) [options]

Generates synthetic projects, tasks, time blocks, work sessions and notes for manual performance checks (N-01).

  --db <file>        write into this database file
  --home <dir>       write into <dir>/daybook/data/daybook.db (use a throwaway DSH_HOME, never ~/.dsh)
  --entries <N>      number of notes (default 10000)
  --tasks <M>        number of tasks (default 1000)
  --blocks <K>       number of time blocks (default 2000)
  --projects <P>     number of projects (default tasks / 50, at least 5)
  --sessions <S>     number of work sessions (default tasks / 2)
  --span-days <D>    days the data spreads over, ending now (default 120)
  --tz <zone>        IANA time zone (default: the system time zone)
  --seed <n>         random seed (default 20261111; same options give the same data)
  --append           write even if the database already exists (refused by default)
  --help             show this help

Requires Node 24 or later (runs the TypeScript sources directly).`

function fail(message) {
  console.error(`gen-data: ${message}`)
  console.error('run node scripts/gen-data.mjs --help for usage')
  process.exit(2)
}

function count(values, name, fallback) {
  const raw = values[name]
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) fail(`--${name} must be a non-negative integer`)
  return value
}

let parsed
try {
  parsed = parseArgs({
    options: {
      'db': { type: 'string' },
      'home': { type: 'string' },
      'entries': { type: 'string' },
      'tasks': { type: 'string' },
      'blocks': { type: 'string' },
      'projects': { type: 'string' },
      'sessions': { type: 'string' },
      'span-days': { type: 'string' },
      'tz': { type: 'string' },
      'seed': { type: 'string' },
      'append': { type: 'boolean', default: false },
      'help': { type: 'boolean', default: false },
    },
    strict: true,
  })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const { values } = parsed

if (values.help) {
  console.log(HELP)
  process.exit(0)
}

if ((values.db === undefined) === (values.home === undefined)) fail('pass exactly one of --db or --home')
const dbPath = values.db === undefined ? join(resolve(values.home), 'daybook', 'data', 'daybook.db') : resolve(values.db)
if (existsSync(dbPath) && !values.append) fail(`${dbPath} already exists; pass --append to add synthetic data to it`)

const tasks = count(values, 'tasks', 1000)
if (tasks === 0) fail('--tasks must be at least 1 (blocks, sessions and notes hang off tasks)')
const options = {
  entries: count(values, 'entries', 10_000),
  tasks,
  blocks: count(values, 'blocks', 2000),
  spanDays: count(values, 'span-days', 120),
  seed: count(values, 'seed', 20261111),
}
if (values.projects !== undefined) options.projects = count(values, 'projects', 0)
if (values.sessions !== undefined) options.sessions = count(values, 'sessions', 0)

// 说明打印完、参数检查过之后再加载源码：--help 在不支持去类型运行的 Node 上也能用
const { openDatabase } = await import('../src/app/main/store/db.ts')
const { createDomain } = await import('../src/app/main/domain/index.ts')
const { generateData } = await import('../tests/app/domain/generate.ts')
const { systemTimeZone, isValidTimeZone, addDays, startOfLocalDay, startOfWeek, localDateOf } = await import('../src/shared/time.ts')

const tz = values.tz ?? systemTimeZone()
if (!isValidTimeZone(tz)) fail(`unknown time zone: ${tz}`)

const clock = { now: Date.now(), tz }
const db = openDatabase(dbPath)
try {
  const silent = () => {}
  const { services } = createDomain({
    db,
    now: () => clock.now,
    tz: () => clock.tz,
    emit: silent,
    log: { info: silent, warn: silent, error: silent },
  })
  const summary = generateData({ db, services, clock }, options)
  console.log(`wrote ${dbPath}`)
  console.log(`${summary.projects} projects, ${summary.tasks} tasks, ${summary.blocks} blocks, ${summary.sessions} sessions, ${summary.entries} notes in ${summary.ms} ms`)

  // 顺手量一下 N-01 关心的几个操作（毫秒）
  const time = (fn) => {
    const started = performance.now()
    fn()
    return (performance.now() - started).toFixed(1)
  }
  const monday = startOfWeek(localDateOf(clock.now, tz), 1)
  console.log(`blocks.range (one week): ${time(() => services.blocks.range({ from: startOfLocalDay(monday, tz), to: startOfLocalDay(addDays(monday, 7), tz) }))} ms`)
  for (const text of ['评价', '评价标准', 'baseline']) {
    console.log(`search.query "${text}" (first page): ${time(() => services.search.query({ text, includeInbox: true, includeArchived: false, limit: 50, offset: 0 }))} ms`)
  }
} finally {
  db.close()
}
