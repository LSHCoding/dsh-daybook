#!/usr/bin/env node
// 本机端到端测试（testing-plan 第 5 节）：在临时 DSH_HOME 里建 daybook-dev profile、装上本仓库、启动真实的 dsh，
// 经 dsh 的 /api/dsh-daybook/* 路由驱动常驻小程序，核对：运行时与安装副本就绪、小程序连上；路径 A 的九步；
// 其间没有模型请求；未登记范围的会话调用工具只拿到标题；和内置 Agent 说一句，出预览、写得进去（模型是这个脚本里的替身）；
// 换一个模型和推理强度再说一句，请求里用的就是选的，dsh 的默认没变；
// dsh 退出后小程序仍在、心跳继续；dsh 再启动时连上同一个实例。
// 不碰日常的 ~/.dsh：所有数据都在临时目录里，结束后删除（--keep 保留）。
//
// 用法：pnpm build && node scripts/e2e-local.mjs [--keep] [--with-model]
// 检查发布包：node scripts/e2e-local.mjs --package </绝对路径/dsh-daybook-<版本>.tgz | dsh-daybook@<版本>> [--dsh <dsh 版本>]
// --package：不装本仓库，改装这个安装包，或者从 npm 按包名安装。
// --dsh：换一个 dsh 版本，默认 latest，也就是新用户会装到的那个：dsh 换一版默认配置就可能让内置 Agent 用不了。发版前再用最早支持的 0.3.0-rc.1 跑一遍。
// --with-model：再用 dsh 配置的真实模型各跑一次复盘、规划和 Coaching（会产生模型调用和费用；dsh 没有可用模型时这些项记为跳过）。这时不起替身。
// 运行时缓存：<仓库>/.smoke-runtime/（和冒烟测试共用），有就复制进临时目录，没有就让插件自己下载。
// 改编自 dsh-promptx 的 scripts/e2e-local.mjs（启动 dsh、用带口令的地址换 cookie、按进程组收尾的做法）。

import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    'keep': { type: 'boolean', default: false },
    'with-model': { type: 'boolean', default: false },
    'package': { type: 'string' },
    'dsh': { type: 'string', default: 'latest' },
  },
})
const DSH = `@deepseek-ai/dsh@${values.dsh}`
const PROFILE = 'daybook-dev'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const keep = values.keep
const withModel = values['with-model']
// 安装源：默认是本仓库（符号链接）；.tgz 取绝对路径；其余原样当成 npm 的包名和版本。
const fromTarball = values.package?.endsWith('.tgz') === true
const pluginSource = values.package === undefined ? root : fromTarball ? resolve(values.package) : values.package
const results = []
let failed = false

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failed = true
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}

function skip(name, reason) {
  results.push({ name, ok: true, detail: `skipped: ${reason}`, skipped: true })
  console.log(`SKIP  ${name}  (${reason})`)
}

function npx(args, env) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  return execFileSync(bin, ['-y', DSH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 600_000 })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readDiscovery(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'daybook', 'run', 'companion.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 本机时区里「今天往后 days 天的 h:m」。 */
function at(days, hour, minute) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + days)
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

function localDate(days) {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const PREVIEW_TOOL = 'mcp__daybook__daybook_preview'
const SAID = '写方案（替身）'

/**
 * 模型的替身：只听 127.0.0.1，按 DeepSeek 的 Messages 接口流式回话。拿得到 daybook_preview 就交一条预览，交过了、没有工具（起标题）时回一句话。
 * tools 记下每次请求带的工具名：混进别的工具也要看得出来。requests 记下每次请求用的模型和思考参数（effort 为 null 是不思考）。
 */
async function startModel() {
  const tools = []
  const requests = []
  const server = createServer((req, res) => {
    const parts = []
    req.on('data', part => parts.push(part))
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'e2e' }] }))
        return
      }
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      const names = (body.tools ?? []).map(tool => tool.name)
      tools.push(...names)
      requests.push({ model: body.model, effort: body.thinking?.type === 'disabled' ? null : body.output_config?.effort ?? 'unset', chat: names.length > 0 })
      const last = body.messages?.at(-1)?.content
      const answered = Array.isArray(last) && last.some(part => part.type === 'tool_result')
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      const calls = names.includes(PREVIEW_TOOL) && !answered
      const item = { n: 1, kind: 'task_block', title: SAID, start: `${localDate(3)}T14:00`, end: `${localDate(3)}T15:00` }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      send('message_start', { message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
      send('content_block_start', { index: 0, content_block: calls ? { type: 'tool_use', id: `toolu_${tools.length}`, name: PREVIEW_TOOL, input: {} } : { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: calls ? { type: 'input_json_delta', partial_json: JSON.stringify({ items: [item] }) } : { type: 'text_delta', text: '好的。' } })
      send('content_block_stop', { index: 0 })
      send('message_delta', { delta: { stop_reason: calls ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
      send('message_stop', {})
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { tools, requests, url: `http://127.0.0.1:${server.address().port}/anthropic`, close: () => server.close() }
}

/** 反复读到满足条件为止；最多一分钟，到时把最后读到的交回去。 */
async function until(read, done) {
  const deadline = Date.now() + 60_000
  let value = await read()
  while (!done(value) && Date.now() < deadline) {
    await sleep(200)
    value = await read()
  }
  return value
}

/** 和内置 Agent 说一句：连上小程序的工具、出预览、点写入落库。 */
async function talkCheck(call, model) {
  const app = await until(() => call('app.status', {}), status => status.hosts[0]?.agentAvailable === true)
  check('built-in agent available', app.hosts[0]?.agentAvailable === true)
  const { talkId } = await call('talk.send', { talkId: null, text: '大后天下午两点到三点写方案' })
  const talk = await until(() => call('talk.get', { id: talkId }), value => value.busy === null)
  const shown = talk.previews.at(-1)?.items ?? []
  check('one sentence becomes a preview', talk.live && shown.length === 1 && shown[0].title === SAID, talk.problem?.error?.code ?? talk.problem?.kind ?? `${shown.length} items`)
  const others = [...new Set(model.tools.filter(name => !name.startsWith('mcp__daybook__')))]
  check('the agent only gets daybook tools', model.tools.length > 0 && others.length === 0, others.join(', '))
  if (!talk.live) return
  const { wrote } = await call('talk.write', { talkId })
  const tasks = await call('tasks.list', {})
  check('confirming the preview writes it', wrote.length === 1 && tasks.some(row => row.task.title === SAID), `${wrote.length} written`)
}

/** 另选一个模型和推理强度：请求里用的就是选的；换回来之后还是 dsh 原来的默认，没被改掉。 */
async function pickCheck(call, model) {
  const list = await until(() => call('models.list', {}), value => (value.options?.length ?? 0) > 1)
  const { fallback } = list
  const other = list.options?.find(option => option.provider === fallback?.provider && option.model !== fallback.model)
  check('the models set up in dsh are listed', other !== undefined, list.options?.map(option => option.model).join(', ') ?? 'not read')
  if (other === undefined) return
  const say = async (pick) => {
    await call('models.pick', { use: 'talk', pick })
    const from = model.requests.length
    const { talkId } = await call('talk.send', { talkId: null, text: '大后天下午两点到三点写方案' })
    await until(() => call('talk.get', { id: talkId }), value => value.busy === null)
    // 不带工具的是 dsh 自己起标题之类的请求，用什么模型由它定。
    return model.requests.slice(from).filter(request => request.chat)
  }
  const show = requests => requests.map(request => `${request.model} ${request.effort}`).join(', ')
  const picked = await say({ model: { provider: other.provider, model: other.model, name: other.name }, effort: 'low' })
  check('the picked model and effort are used', picked.length > 0 && picked.every(request => request.model === other.model && request.effort === 'low'), show(picked))
  const back = await say({ model: null, effort: null })
  const after = (await call('models.list', {})).fallback
  check('the default model in dsh is unchanged', after?.provider === fallback.provider && after.model === fallback.model
    && back.length > 0 && back.every(request => request.model === fallback.model), show(back))
}

/** 启动 dsh，等它打印带口令的地址，换成 cookie，返回调用路由的函数。 */
async function startDsh(env) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  // npx 只是包装：真正的 dsh 是它的子进程。放进单独的进程组，结束时对整个组发信号，才不会留下 dsh。
  const proc = spawn(bin, ['-y', DSH, '--profile', PROFILE, '--no-open', '--port', '0'], {
    env: { ...env, DSH_DAYBOOK_E2E: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  // 握手或换 cookie 失败也走 finally；在这两步之前就登记待结束的进程组。
  dsh = proc
  const spawnedAt = Date.now()
  const tokenUrl = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      fail(new Error('no dsh web address printed within 120 s'))
    }, 120_000)
    const cleanup = () => {
      clearTimeout(timer)
      proc.stdout.off('data', onData)
      proc.stderr.off('data', onData)
      proc.off('error', fail)
      proc.off('exit', onExit)
    }
    const fail = (error) => {
      cleanup()
      reject(error)
    }
    const onExit = (code, signal) => {
      fail(new Error(`dsh exited before printing a web address (${code ?? signal})`))
    }
    const onData = (chunk) => {
      buffer += chunk.toString()
      const match = /dsh web: (https?:\/\/\S+)/.exec(buffer)
      if (match) {
        cleanup()
        resolve(match[1])
      }
    }
    proc.once('error', fail)
    proc.once('exit', onExit)
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
  })
  const upAt = Date.now()
  console.log(`dsh up after ${upAt - spawnedAt} ms`)
  const origin = new URL(tokenUrl).origin
  const login = await fetch(tokenUrl, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const headers = { cookie, origin, 'content-type': 'application/json' }
  const api = async (path, body) => {
    const res = await fetch(`${origin}/api/dsh-daybook/${path}`, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`)
    return JSON.parse(text)
  }
  return { api, upAt }
}

async function stopDsh(proc) {
  if (proc?.pid === undefined) return
  const exited = proc.exitCode !== null || proc.signalCode !== null
    ? Promise.resolve()
    : new Promise(resolve => proc.once('exit', resolve))
  try {
    process.kill(-proc.pid, 'SIGTERM')
  } catch {
    return
  }
  await Promise.race([exited, sleep(20_000, undefined, { ref: false })])
  // npx 退出时，进程组中的 dsh 可能还在。只清理由这个脚本启动的进程组。
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch {
    // 整组已经退出。
  }
}

/** 等配置页状态满足条件（短间隔重读，避免长轮询把计时拉长）。 */
async function waitStatus(api, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let status = await api('status?since=0')
  while (!predicate(status) && Date.now() < deadline) {
    if (status.companion.state === 'failed' || status.runtime.state === 'failed') break
    await sleep(100)
    status = await api('status?since=0')
  }
  return status
}

/** 等一个生成任务结束（不再是 streaming），返回它的 GenerationJobView。 */
async function waitJob(call, jobId, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = (await call('gen.jobs', {})).find(j => j.jobId === jobId)
    if (job !== undefined && job.state !== 'streaming') return job
    if (Date.now() > deadline) return job ?? null
    await sleep(1000)
  }
}

async function modelChecks(api, call, { project, main }) {
  const host = await api('e2e', { command: { action: 'host.status' } })
  const model = host.data?.status?.model
  if (model?.available !== true) {
    for (const name of ['real-model review', 'real-model plan', 'real-model coaching']) skip(name, 'dsh has no available model')
    return
  }
  console.log(`INFO  model: ${model.name}`)

  // 复盘：项目范围，生成 → 解析 → 引用校验 → 存为草稿版本
  const reviewStart = Date.now()
  const review = await call('reviews.generate', { scope: { kind: 'project', projectId: project.id }, exclusions: [], excludeTypes: [], truncate: false })
  const reviewJob = await waitJob(call, review.jobId)
  check('real-model review generated and parsed', reviewJob?.state === 'done', `${reviewJob?.state ?? 'timeout'} ${reviewJob?.error?.code ?? ''} after ${Date.now() - reviewStart} ms`)
  if (reviewJob?.state === 'done' && reviewJob.target !== undefined) {
    const detail = await call('reviews.get', { id: reviewJob.target.id })
    const v = detail.version
    const invalid = Object.values(v.check.items).filter(item => item.invalidSources.length > 0).length
    check('review has facts with sources', v.output.facts.length > 0, `${v.output.facts.length} facts, ${v.output.nextSteps.length} next steps, ${invalid} items with invalid sources`)
    check('review usage recorded', v.usage !== null, JSON.stringify(v.usage))
  }

  // 规划：明天下午一段窗口，生成 → 解析 → 按当前日历校验
  const planStart = Date.now()
  const tasks = await call('tasks.list', { projectId: project.id })
  const plan = await call('plans.generate', {
    request: {
      horizon: 'day', startDate: localDate(1), windows: [{ date: localDate(1), start: '13:00', end: '17:00' }],
      taskIds: tasks.filter(item => item.task.status !== 'done').map(item => item.task.id), includeEntries: false, exclusions: [], truncate: false,
    },
  })
  const planJob = await waitJob(call, plan.jobId)
  check('real-model plan generated and parsed', planJob?.state === 'done', `${planJob?.state ?? 'timeout'} ${planJob?.error?.code ?? ''} after ${Date.now() - planStart} ms`)
  if (planJob?.state === 'done' && planJob.target !== undefined) {
    const detail = await call('plans.get', { id: planJob.target.id })
    const clean = detail.version.checks.filter(c => c.errors.length === 0).length
    check('plan has checked block suggestions', detail.version.output.blocks.length > 0 && detail.version.checks.length === detail.version.output.blocks.length,
      `${detail.version.output.blocks.length} blocks, ${clean} without errors, ${detail.version.output.newTasks.length} new tasks`)
  }

  // Coaching：从任务开对话；请教练用 daybook_propose 提一个下一步任务，建议回到小程序待确认，确认前不创建任务（红线 3）
  const before = (await call('tasks.list', { projectId: project.id })).length
  const conversation = await call('conversations.start', {
    scope: { kind: 'task', taskId: main.id }, exclusions: [], excludeTypes: [], truncate: false, mode: 'materials',
    question: '先看一下附加的范围，然后用 daybook_propose 给我提一个最该先做的下一步任务建议，理由写一句就行。',
  })
  check('real-model coaching session started', typeof conversation.sessionId === 'string' && conversation.sessionId !== '', conversation.sessionId)
  const deadline = Date.now() + 240_000
  let proposals = []
  while (Date.now() < deadline) {
    const detail = await call('conversations.get', { id: conversation.conversationId })
    proposals = detail.proposals
    if (proposals.length > 0) break
    await sleep(3000)
  }
  check('coach proposed through daybook_propose (pending, not created)', proposals.length > 0 && proposals.every(view => view.proposal.status === 'pending'),
    `${proposals.length} proposals, kinds ${proposals.map(view => view.proposal.kind).join(',')}`)
  const after = (await call('tasks.list', { projectId: project.id })).length
  check('no task created before confirmation', after === before, `${before} -> ${after}`)
  const firstTask = proposals.find(view => view.proposal.kind === 'create_task')
  if (firstTask !== undefined) {
    const outcomes = await call('proposals.confirm', { items: [{ id: firstTask.proposal.id, removeInvalidSources: true }] })
    const created = (await call('tasks.list', { projectId: project.id })).filter(item => item.task.source === 'ai')
    check('confirming creates the AI task once', created.length === 1, `${JSON.stringify(outcomes).slice(0, 120)}`)
  }
}

if (values.package === undefined && (!existsSync(join(root, 'lib', 'index.js')) || !existsSync(join(root, 'lib', 'app', 'main.cjs')))) {
  console.error('build output is missing; run pnpm build first')
  process.exit(2)
}
if (isAbsolute(pluginSource) && !existsSync(pluginSource)) {
  console.error(`plugin source does not exist: ${pluginSource}`)
  process.exit(2)
}

const home = mkdtempSync(join(tmpdir(), 'daybook-e2e-'))
const env = { ...process.env, DSH_HOME: home }
delete env.DSH_DAYBOOK_E2E
delete env.ELECTRON_RUN_AS_NODE
let dsh = null
let appPid = null
let model = null

try {
  console.log(`DSH_HOME=${home}`)
  if (!withModel) {
    model = await startModel()
    Object.assign(env, { DEEPSEEK_API_KEY: 'e2e-not-a-key', DEEPSEEK_BASE_URL: model.url })
  }
  npx(['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], env)
  npx(['plugin', '--profile', PROFILE, 'add', pluginSource], env)
  if (values.package !== undefined) {
    // 装的确实是一份独立的包，不是指回本仓库的链接
    const dir = realpathSync(join(home, 'profiles', PROFILE, 'node_modules', 'dsh-daybook'))
    const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    check('plugin installed from the package', dir !== realpathSync(root), `dsh-daybook ${installed.version}, dsh ${values.dsh}`)
  }

  // 复制缓存的运行时，避免每次都下载约 120 MB。
  const cache = join(root, '.smoke-runtime')
  if (existsSync(cache)) {
    for (const name of readdirSync(cache)) {
      if (!existsSync(join(cache, name, '.ready'))) continue
      const target = join(home, 'daybook', 'runtime', name)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      // macOS 上用 ditto 复制，保留 Electron Framework 里的符号链接。
      if (process.platform === 'darwin') execFileSync('/usr/bin/ditto', [join(cache, name), target])
      else cpSync(join(cache, name), target, { recursive: true, verbatimSymlinks: true })
      console.log(`copied cached runtime ${name}`)
    }
  }

  // 1. 运行时就绪、安装副本与引导目录、小程序连上
  const first = await startDsh(env)
  const api = first.api
  let status = await waitStatus(api, s => s.runtime.state === 'ready' && s.companion.state === 'connected', 15 * 60_000)
  const readyMs = Date.now() - first.upAt
  check('runtime ready', status.runtime.state === 'ready', status.runtime.error?.code ?? '')
  check('companion connected', status.companion.state === 'connected', status.companion.error?.code ?? status.companion.state)
  check('dsh up to companion connected <= 5000 ms (cached runtime)', readyMs <= 5000, `${readyMs} ms`)
  appPid = status.companion.pid ?? readDiscovery(home)?.pid ?? null
  const appRoot = join(home, 'daybook', 'app')
  const copies = existsSync(appRoot) ? readdirSync(appRoot).filter(name => name !== 'boot' && existsSync(join(appRoot, name, '.ready'))) : []
  check('install copy with .ready', copies.length === 1, copies.join(', '))
  check('boot directory', existsSync(join(appRoot, 'boot', 'main.cjs')) && existsSync(join(appRoot, 'boot', 'package.json')))
  check('launcher entry written', typeof status.launcherPath === 'string' && existsSync(status.launcherPath), String(status.launcherPath))

  const call = async (method, params) => {
    const r = await api('e2e', { command: { action: 'call', params: { method, params } } })
    if (r.ok !== true) throw new Error(`${method}: ${r.error?.code ?? 'failed'} ${r.error?.detail ?? ''}`)
    return r.data
  }

  // 2. 路径 A（需求 4.1）
  const { project } = await call('projects.create', { name: '完成一个小规模方案验证', intent: '两周内用真实数据比较两种方案的误差' })
  const main = await call('tasks.create', { projectId: project.id, title: '整理评价标准', dueDate: localDate(5), estimateMinutes: 120 })
  await call('tasks.create', { projectId: project.id, title: '准备对比数据' })
  await call('tasks.create', { projectId: project.id, title: '写验证小结' })
  const draft = { kind: 'task', taskId: main.id, title: '', startAt: at(1, 9, 0), endAt: at(1, 10, 30), note: '' }
  const block = await call('blocks.create', { draft, acceptOverlap: false })
  await call('blocks.create', { draft: { ...draft, startAt: at(2, 14, 0), endAt: at(2, 15, 0) }, acceptOverlap: false })
  await call('blocks.create', { draft: { kind: 'routine', taskId: null, title: '周会', startAt: at(1, 15, 0), endAt: at(1, 16, 0), note: '' }, acceptOverlap: false })
  const session = await call('sessions.start', { taskId: main.id, blockId: block.id })
  const running = await call('capture.state', {})
  const saveMs0 = Date.now()
  const firstEntry = await call('capture.save', { text: '评价标准先定成误差 < 5%，下周复核', target: null, clientRequestId: `e2e-${randomBytes(8).toString('hex')}` })
  const saveMs = Date.now() - saveMs0
  await call('sessions.pause', { id: session.id })
  const paused = await call('capture.state', {})
  const { project: minutes } = await call('projects.create', { name: '周会纪要' })
  const secondEntry = await call('capture.save', {
    text: '周会：误差的口径要和对方再确认一次', target: { kind: 'project', id: minutes.id }, clientRequestId: `e2e-${randomBytes(8).toString('hex')}`,
  })
  await call('sessions.resume', { id: session.id })
  await call('sessions.end', { id: session.id })
  const detail = await call('tasks.detail', { id: main.id })
  const minutesDetail = await call('projects.get', { id: minutes.id })
  const found = await call('search.query', { text: '误差', includeInbox: true, includeArchived: false, limit: 50, offset: 0 })
  check('capture defaults to the running session', running.target.rule === 'running-session' && firstEntry.entry.sessionId === session.id)
  check('paused session is not used as the default target', paused.target.rule === 'inbox' && secondEntry.entry.projectId === minutes.id)
  check('ending the session leaves the task open', detail.item.task.status !== 'done')
  check('task detail: 2 blocks, 1 session, 1 entry', detail.blocks.length === 2 && detail.sessions.length === 1 && detail.entries.length === 1,
    `${detail.blocks.length}/${detail.sessions.length}/${detail.entries.length}`)
  check('project timeline shows the meeting note', minutesDetail.timeline.some(item => item.kind === 'entry' && item.entry.entry.id === secondEntry.entry.id))
  check('search finds both notes', [firstEntry.entry.id, secondEntry.entry.id].every(id => found.hits.some(hit => hit.id === id)), `${found.hits.length} hits`)
  check('save a note through the Host route <= 1000 ms', saveMs <= 1000, `${saveMs} ms (includes the HTTP and socket hops)`)

  // 到这里没有模型请求（AT-05、N-03）
  const host = await api('e2e', { command: { action: 'host.counters' } })
  const counters = host.data ?? {}
  check('no coach.start or gen.start during path A', counters.coachStart === 0 && counters.genStart === 0 && (model?.tools.length ?? 0) === 0, JSON.stringify(counters))

  // 3. 未登记范围的会话调用工具：只拿到标题和 ID（AT-39、Q7）
  const scope = await api('e2e', { command: { action: 'host.tool', params: { name: 'daybook_scope', sessionId: 'e2e-unregistered-session', args: {} } } })
  const value = scope.data?.value
  const text = JSON.stringify(value ?? scope)
  check('daybook_scope without a scope: attached false with titles', scope.ok === true && value?.attached === false && text.includes('整理评价标准'), text.slice(0, 160))
  check('no note bodies in the unscoped result', scope.ok === true && !text.includes('评价标准先定成') && !text.includes('口径要和对方'))
  const materials = await api('e2e', { command: { action: 'host.tool', params: { name: 'daybook_materials', sessionId: 'e2e-unregistered-session', args: {} } } })
  const materialResult = materials.data?.value
  const mtext = JSON.stringify(materialResult ?? materials)
  check('daybook_materials without a scope returns no material',
    materials.ok === true && materialResult?.attached === false && Array.isArray(materialResult.items) && materialResult.items.length === 0,
    mtext.slice(0, 160))

  // 3a. 和内置 Agent 说一句（V0.1.9）
  if (model !== null) {
    await talkCheck(call, model)
    await pickCheck(call, model)
  }

  // 3b. 真实模型（--with-model）：复盘、规划、Coaching 各一次（路径 B、C、D；testing-plan 7.6–7.8 的自动化部分）
  if (withModel) await modelChecks(api, call, { project, main })

  // 4. 停止 dsh：小程序继续运行，心跳继续（AT-31）
  const before = readDiscovery(home)
  await stopDsh(dsh)
  dsh = null
  await sleep(3000)
  check('companion keeps running after dsh exits', appPid !== null && pidAlive(appPid), `pid ${appPid}`)
  await sleep(12_000)
  const after = readDiscovery(home)
  check('discovery heartbeat keeps refreshing', before !== null && after !== null && after.heartbeatAt > before.heartbeatAt,
    `${before?.heartbeatAt} -> ${after?.heartbeatAt}`)

  // 5. 再启动 dsh：连上原来的实例，没有第二个小程序（AT-32）
  const second = await startDsh(env)
  status = await waitStatus(second.api, s => s.companion.state === 'connected', 60_000)
  const reconnectMs = Date.now() - second.upAt
  check('second dsh connects to the running companion', status.companion.state === 'connected', status.companion.state)
  check('same companion process (no second instance)', status.companion.pid === appPid && readDiscovery(home)?.pid === appPid, `${appPid} -> ${status.companion.pid}`)
  console.log(`INFO  second dsh up to connected: ${reconnectMs} ms`)
} catch (error) {
  check('e2e run', false, error instanceof Error ? error.message : String(error))
} finally {
  // 6. 收尾：结束 dsh，再让小程序按「系统关机」流程退出（SIGTERM），最后删临时目录。
  await stopDsh(dsh)
  model?.close()
  // dsh 可能已经拉起小程序，脚本还没拿到状态接口的 PID。
  const discovered = readDiscovery(home)
  if (appPid === null && discovered?.dataDir === join(home, 'daybook') && Number.isSafeInteger(discovered.pid) && discovered.pid > 0) {
    appPid = discovered.pid
  }
  if (appPid !== null && pidAlive(appPid)) {
    try {
      process.kill(appPid, 'SIGTERM')
    } catch {
      // 已经退出。
    }
    const deadline = Date.now() + 10_000
    while (pidAlive(appPid) && Date.now() < deadline) await sleep(200)
    if (pidAlive(appPid)) {
      try {
        process.kill(appPid, 'SIGKILL')
      } catch {
        // 已经退出。
      }
    }
  }
  if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const skipped = results.filter(r => r.skipped).length
  console.log(`\n${results.filter(r => r.ok && !r.skipped).length}/${results.length - skipped} checks passed${skipped ? `, ${skipped} skipped` : ''}${keep ? `; kept ${home}` : ''}`)
  process.exitCode = failed ? 1 : 0
}
