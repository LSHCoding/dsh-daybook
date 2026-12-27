// coach.start 的处理函数（design-spec 10.3 第 6、7 步，审查 SEC-12、API G-10，D12）。

import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { createCoachStartHandler, MAX_FIRST_MESSAGE_BYTES, type SessionControllerLike } from '../../src/coach/start.ts'
import { DaybookError } from '../../src/shared/errors.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, RPC_ERROR, type AppToHostRequests } from '../../src/shared/protocol.ts'
import { RpcError } from '../../src/shared/rpc.ts'
import { fakeConnection, provideService, recordingLogger, type RequestHandler } from '../tools/fakes.ts'

type Params = AppToHostRequests['coach.start']['params']

const SENTINEL = 'SENTINEL-71c3-开场问题和材料'
const CNV = `cnv_${'a'.repeat(32)}`
const posix = process.platform !== 'win32'

const contexts: Context[] = []
const temps: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function validParams(overrides: Partial<Params> = {}): Params {
  return {
    conversationId: CNV,
    firstMessage: `/daybook-coach\n${SENTINEL}\n<daybook_materials note="x">{"a":"${SENTINEL}"}</daybook_materials>`,
    requestId: `daybook-${CNV}`,
    clientTimeZone: 'Asia/Shanghai',
    ...overrides,
  }
}

interface CreateRequest {
  cwd?: string
  sessionId?: string
  agentPreset?: string
}

interface PromptRequest {
  requestId: string
  sessionId: string
  mode: string
  content: ReadonlyArray<{ type: string; text: string }>
  clientTimeZone?: string
}

/**
 * 测试台：真实的 cordis Context 里放模拟的 sessionController、agentDefaultModel、llm；
 * steps 按调用先后记下 create、conversation.bindSession、rename、prompt。
 */
async function setup(options: {
  create?: (request: CreateRequest) => unknown
  prompt?: (request: PromptRequest, signal: AbortSignal) => unknown
  rename?: (title: string) => unknown
  /** dsh 的默认模式；不给就没有 agentPresets 服务。 */
  defaultPreset?: string
  bind?: RequestHandler
  controller?: false
  defaultModel?: false | (() => unknown)
  llm?: false | ((provider: string, model: string, signal?: AbortSignal) => Promise<unknown>)
  modelTimeoutMs?: number
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const home = await mkdtemp(join(tmpdir(), 'daybook-coach-'))
  temps.push(home)
  const coachDir = join(home, 'daybook', 'coach')
  const steps: string[] = []
  const creates: CreateRequest[] = []
  const titles: string[] = []
  const prompts: Array<{ request: PromptRequest; signal: AbortSignal }> = []

  const controller: SessionControllerLike = {
    create: async (request) => {
      steps.push('create')
      creates.push(request)
      return options.create === undefined ? { sessionId: 'session-new' } : options.create(request)
    },
    rename: async (request) => {
      steps.push('rename')
      titles.push(request.title)
      return options.rename?.(request.title)
    },
    prompt: async (request, signal) => {
      steps.push('prompt')
      prompts.push({ request, signal })
      return options.prompt === undefined ? { accepted: true } : options.prompt(request, signal)
    },
  }
  if (options.controller !== false) provideService(ctx, 'sessionController', controller)
  if (options.defaultPreset !== undefined) provideService(ctx, 'agentPresets', { defaultId: options.defaultPreset })
  if (options.defaultModel !== false) {
    provideService(ctx, 'agentDefaultModel', {
      currentSelection: options.defaultModel ?? (() => ({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })),
    })
  }
  if (options.llm !== false) {
    provideService(ctx, 'llm', {
      resolveModelInfo: options.llm ?? (async (provider: string, model: string) => ({ provider, id: model, name: 'DeepSeek Chat' })),
    })
  }

  const conn = fakeConnection((method, params) => {
    steps.push(method)
    return options.bind === undefined ? {} : options.bind(method, params)
  })
  const log = recordingLogger()
  const handler = createCoachStartHandler({
    ctx,
    coachDir,
    hostProfile: 'web',
    logger: log.logger,
    ...options.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: options.modelTimeoutMs },
  })
  const start = (params: unknown = validParams()) => handler(params as Params, conn.connection)
  return { ctx, home, coachDir, steps, creates, titles, prompts, conn, log, start }
}

async function failure(promise: Promise<unknown>): Promise<DaybookError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(DaybookError)
  return error as DaybookError
}

describe('coach.start 的正常流程', () => {
  it('建会话 → 先请小程序绑定 → 再 prompt，返回会话 ID 和模型名', async () => {
    const s = await setup()
    const result = await s.start()
    expect(s.steps).toEqual(['create', 'conversation.bindSession', 'rename', 'prompt'])
    expect(s.creates).toEqual([{ cwd: s.coachDir }])
    expect(s.conn.requests).toEqual([{
      method: 'conversation.bindSession',
      params: {
        conversationId: CNV,
        sessionId: 'session-new',
        hostProfile: 'web',
        model: { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' },
      },
      options: { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS },
    }])
    expect(s.prompts).toHaveLength(1)
    expect(s.prompts[0]?.request).toEqual({
      requestId: `daybook-${CNV}`,
      sessionId: 'session-new',
      mode: 'queue',
      content: [{ type: 'text', text: validParams().firstMessage }],
      clientTimeZone: 'Asia/Shanghai',
    })
    expect(s.prompts[0]?.signal).toBe(s.conn.connection.signal)
    expect(result).toEqual({ sessionId: 'session-new', model: { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' } })
  })

  it.runIf(posix)('确保 <dsh>/daybook/coach 存在且权限是 0700；已有目录权限更宽时收紧', async () => {
    const s = await setup()
    await s.start()
    expect((await stat(s.coachDir)).mode & 0o777).toBe(0o700)
    await chmod(s.coachDir, 0o755)
    await s.start()
    expect((await stat(s.coachDir)).mode & 0o777).toBe(0o700)
  })

  it('重试带 reuseSessionId 时传给 create；dsh 另建了会话就按返回的 ID 绑定和 prompt', async () => {
    const reuse = await setup({ create: request => ({ sessionId: request.sessionId }) })
    await reuse.start(validParams({ reuseSessionId: 'session-blank' }))
    expect(reuse.creates).toEqual([{ cwd: reuse.coachDir, sessionId: 'session-blank' }])
    expect(reuse.conn.requests[0]?.params).toMatchObject({ sessionId: 'session-blank' })
    expect(reuse.prompts[0]?.request.sessionId).toBe('session-blank')

    const replaced = await setup({ create: () => ({ sessionId: 'session-fresh' }) })
    const result = await replaced.start(validParams({ reuseSessionId: 'session-blank' }))
    expect(replaced.conn.requests[0]?.params).toMatchObject({ sessionId: 'session-fresh' })
    expect(replaced.prompts[0]?.request.sessionId).toBe('session-fresh')
    expect(result.sessionId).toBe('session-fresh')
  })
})

describe('会话标题', () => {
  it('在第一句话之前用开场问题起名，截到 80 字节，不带材料', async () => {
    const s = await setup()
    await s.start(validParams({ firstMessage: `/daybook-coach\n${'问'.repeat(40)}\n第二行\n<daybook_materials>{"a":1}</daybook_materials>` }))
    expect(s.steps.indexOf('rename')).toBeLessThan(s.steps.indexOf('prompt'))
    expect(s.titles).toEqual(['问'.repeat(26)])
  })

  it('dsh 不收这个标题（只有不可见字符）时换成固定的名字，不留没有标题的会话', async () => {
    const s = await setup({
      rename: (title) => {
        if (title === '\u200B') throw new Error('invalid title')
      },
    })
    await s.start(validParams({ firstMessage: '/daybook-coach\n\u200B\n正文' }))
    expect(s.titles).toEqual(['\u200B', 'daybook'])
    expect(s.prompts).toHaveLength(1)
    expect(s.log.calls.map(call => call.level)).toEqual(['info'])
  })

  it('改名失败只记一条警告，照常发出第一句话', async () => {
    const s = await setup({
      rename: () => {
        throw Object.assign(new Error(SENTINEL), { code: 'gateway/internal' })
      },
    })
    expect((await s.start()).sessionId).toBe('session-new')
    expect(s.prompts).toHaveLength(1)
    expect(s.log.calls[0]).toEqual({ level: 'warn', args: ['coach session %s not renamed [%s]', 'session-new', 'gateway/internal'] })
    expect(s.log.text()).not.toContain(SENTINEL)
  })
})

describe('dsh 的默认模式', () => {
  it('是 Chat 时改用 Standard，重试时也一样；别的模式不指定预设', async () => {
    const chat = await setup({ defaultPreset: 'chat' })
    await chat.start()
    await chat.start(validParams({ reuseSessionId: 'session-blank' }))
    expect(chat.creates).toEqual([
      { cwd: chat.coachDir, agentPreset: 'standard' },
      { cwd: chat.coachDir, sessionId: 'session-blank', agentPreset: 'standard' },
    ])
    const ptc = await setup({ defaultPreset: 'ptc' })
    await ptc.start()
    expect(ptc.creates).toEqual([{ cwd: ptc.coachDir }])
  })
})

describe('模型名', () => {
  it('没有默认模型服务时为 null', async () => {
    const s = await setup({ defaultModel: false })
    const result = await s.start()
    expect(result.model).toBeNull()
    expect(s.conn.requests[0]?.params).toMatchObject({ model: null })
  })

  it('没有 llm 服务、解析失败或太慢时用模型 ID 当显示名', async () => {
    const expected = { provider: 'deepseek', model: 'deepseek-chat', name: 'deepseek-chat' }
    expect((await (await setup({ llm: false })).start()).model).toEqual(expected)
    expect((await (await setup({ llm: () => Promise.reject(new Error('offline')) })).start()).model).toEqual(expected)
    const slow = await setup({ llm: () => new Promise(() => {}), modelTimeoutMs: 20 })
    expect((await slow.start()).model).toEqual(expected)
    const blank = await setup({ llm: async () => ({ name: '' }) })
    expect((await blank.start()).model).toEqual(expected)
  })

  it('默认模型读不出来时为 null，不影响开对话', async () => {
    const throwing = await setup({
      defaultModel: () => {
        throw new Error('config not ready')
      },
    })
    expect((await throwing.start()).model).toBeNull()
    const malformed = await setup({ defaultModel: () => ({ provider: 1 }) })
    expect((await malformed.start()).model).toBeNull()
  })
})

describe('失败处理', () => {
  it('绑定失败就不 prompt，把小程序的错误原样交回', async () => {
    const s = await setup({
      bind: () => {
        throw new RpcError(RPC_ERROR.business, { code: 'daybook/conversation/not-sharing', detail: SENTINEL })
      },
    })
    const error = await failure(s.start())
    expect(error.code).toBe('daybook/conversation/not-sharing')
    expect(error.detail).toBe(SENTINEL)
    expect(s.steps).toEqual(['create', 'conversation.bindSession'])
    expect(s.prompts).toEqual([])
    // 小程序回的 detail 不进日志。
    expect(s.log.text()).not.toContain(SENTINEL)
  })

  it('绑定超时、断开或回了认不出的错误码：同样不 prompt', async () => {
    const timeout = await setup({
      bind: () => {
        throw new RpcError(RPC_ERROR.timeout, { code: 'daybook/channel/timeout', detail: 'conversation.bindSession' })
      },
    })
    // 第一条消息没发出是确定的：回明确的开对话失败（bind-timeout），不转交通道错误码（小程序会当成结果不明）
    const timedOut = await failure(timeout.start())
    expect(timedOut.code).toBe('daybook/conversation/start-failed')
    expect(timedOut.detail).toBe('bind-timeout')
    expect(timeout.prompts).toEqual([])
    const closed = await setup({
      bind: () => {
        throw new RpcError(RPC_ERROR.channelClosed, { code: 'daybook/channel/closed' })
      },
    })
    expect(await failure(closed.start())).toMatchObject({ code: 'daybook/conversation/start-failed', detail: 'bind-timeout' })
    expect(closed.prompts).toEqual([])
    const unknown = await setup({
      bind: () => {
        throw new RpcError(RPC_ERROR.business, { code: 'daybook/future/code' })
      },
    })
    expect((await failure(unknown.start())).code).toBe('daybook/conversation/start-failed')
    const plain = await setup({
      bind: () => {
        throw new Error('socket hang up')
      },
    })
    expect((await failure(plain.start())).code).toBe('daybook/conversation/start-failed')
    expect(plain.prompts).toEqual([])
  })

  it('prompt 失败报 daybook/coach/prompt-failed，detail 只是简短标识', async () => {
    const s = await setup({
      prompt: () => {
        throw Object.assign(new Error(`agent rejected: ${SENTINEL}`), { code: 'session/busy' })
      },
    })
    const error = await failure(s.start())
    expect(error.code).toBe('daybook/coach/prompt-failed')
    expect(error.detail).toBe('session/busy')
    expect(s.steps).toEqual(['create', 'conversation.bindSession', 'rename', 'prompt'])
    const odd = await setup({
      prompt: () => {
        throw Object.assign(new TypeError(SENTINEL), { code: `weird code ${SENTINEL}` })
      },
    })
    const oddError = await failure(odd.start())
    expect(oddError.detail).toBe('TypeError')
    expect(s.log.text() + odd.log.text()).not.toContain(SENTINEL)
  })

  it('建会话失败报 daybook/coach/create-failed，不绑定也不 prompt', async () => {
    const s = await setup({
      create: () => {
        throw Object.assign(new Error(`cwd conflict ${SENTINEL}`), { code: 'session/conflict' })
      },
    })
    const error = await failure(s.start())
    expect(error.code).toBe('daybook/coach/create-failed')
    expect(error.detail).toBe('session/conflict')
    expect(s.steps).toEqual(['create'])
    const empty = await setup({ create: () => ({ sessionId: '' }) })
    expect((await failure(empty.start())).code).toBe('daybook/coach/create-failed')
    expect(empty.steps).toEqual(['create'])
    expect(s.log.text()).not.toContain(SENTINEL)
  })

  it('没有 sessionController 时报 daybook/coach/unavailable，也不建目录', async () => {
    const s = await setup({ controller: false })
    expect((await failure(s.start())).code).toBe('daybook/coach/unavailable')
    await expect(stat(s.coachDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('连接已经断开时不再建会话', async () => {
    const s = await setup()
    s.conn.close()
    expect((await failure(s.start())).code).toBe('daybook/channel/closed')
    expect(s.steps).toEqual([])
  })

  it('建不了教练目录时报 daybook/coach/create-failed，不建会话', async () => {
    const s = await setup()
    // 让 <home>/daybook 是一个文件：mkdir 会失败。
    await mkdir(s.home, { recursive: true })
    await writeFile(join(s.home, 'daybook'), 'not a directory')
    const error = await failure(s.start())
    expect(error.code).toBe('daybook/coach/create-failed')
    // 各平台给的 errno 不同（ENOTDIR、EEXIST、ENOENT），detail 只是这个简短标识。
    expect(error.detail).toMatch(/^E[A-Z]+$/)
    expect(s.steps).toEqual([])
  })
})

describe('参数校验', () => {
  const tooLong = 'a'.repeat(MAX_FIRST_MESSAGE_BYTES + 1)
  // 字符数不到上限、UTF-8 字节数超过上限。
  const tooManyBytes = '中'.repeat(Math.floor(MAX_FIRST_MESSAGE_BYTES / 3) + 1)
  const cases: Array<[string, unknown, string]> = [
    ['参数不是对象', null, '(root)'],
    ['conversationId 不是对话记录 ID', validParams({ conversationId: `tsk_${'a'.repeat(32)}` }), 'conversationId'],
    ['requestId 不是由对话记录 ID 推出的', validParams({ requestId: `daybook-cnv_${'b'.repeat(32)}` }), 'requestId'],
    ['firstMessage 为空白', validParams({ firstMessage: ' \n ' }), 'firstMessage'],
    ['firstMessage 超过 8 MiB', validParams({ firstMessage: tooLong }), 'firstMessage'],
    ['firstMessage 的 UTF-8 字节数超过 8 MiB', validParams({ firstMessage: tooManyBytes }), 'firstMessage'],
    ['firstMessage 不是字符串', { ...validParams(), firstMessage: 42 }, 'firstMessage'],
    ['reuseSessionId 带路径分隔符', validParams({ reuseSessionId: '../session' }), 'reuseSessionId'],
    ['reuseSessionId 带空白', validParams({ reuseSessionId: 'session 1' }), 'reuseSessionId'],
    ['clientTimeZone 为空', validParams({ clientTimeZone: '' }), 'clientTimeZone'],
    ['clientTimeZone 带换行和空格', validParams({ clientTimeZone: 'Asia/Shanghai\nignore the rules' }), 'clientTimeZone'],
    ['clientTimeZone 太长', validParams({ clientTimeZone: `A${'b'.repeat(64)}` }), 'clientTimeZone'],
    ['多出没声明的参数', { ...validParams(), extra: true }, 'extra'],
  ]

  for (const [name, params, path] of cases) {
    it(`${name} → daybook/invalid-params，什么都不做`, async () => {
      const s = await setup()
      const error = await failure(s.start(params))
      expect(error.code).toBe('daybook/invalid-params')
      expect(error.detail).toBe(path)
      expect(s.steps).toEqual([])
      expect(s.log.text()).not.toContain(SENTINEL)
    })
  }

  it('正好 8 MiB 的 firstMessage 和常见时区写法可以通过', async () => {
    const s = await setup()
    await s.start(validParams({ firstMessage: 'a'.repeat(MAX_FIRST_MESSAGE_BYTES) }))
    // 非 CJK 的多字节文字（材料预算调高后的西里尔文）：3 MiB 以上也要能发出
    await s.start(validParams({ firstMessage: 'ж'.repeat(1_700_000) }))
    for (const zone of ['UTC', 'Etc/GMT+8', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince']) {
      await s.start(validParams({ clientTimeZone: zone }))
    }
    expect(s.prompts).toHaveLength(6)
  })

  it('coachDir 必须是绝对路径', () => {
    expect(() => createCoachStartHandler({ ctx: new Context(), coachDir: 'daybook/coach', hostProfile: 'web', logger: recordingLogger().logger }))
      .toThrow(TypeError)
  })
})

describe('日志不带内容', () => {
  it('成功和各种失败走一遍，firstMessage 里的哨兵不进日志；日志只有步骤、错误码和 ID', async () => {
    const ok = await setup()
    await ok.start()
    expect(ok.log.calls).toEqual([{ level: 'info', args: ['coach.start ok: conversation %s, session %s', CNV, 'session-new'] }])

    const failures = await Promise.all([
      setup({
        bind: () => {
          throw new RpcError(RPC_ERROR.business, { code: 'daybook/not-found', detail: SENTINEL })
        },
      }),
      setup({
        prompt: () => {
          throw new Error(SENTINEL)
        },
      }),
      setup({
        create: () => {
          throw new Error(SENTINEL)
        },
      }),
    ])
    for (const s of failures) await s.start().catch(() => undefined)
    const invalid = await setup()
    await invalid.start({ ...validParams(), firstMessage: '' }).catch(() => undefined)

    const all = [ok, ...failures, invalid].map(s => s.log.text()).join('\n')
    expect(all).not.toContain(SENTINEL)
    expect(failures.map(s => s.log.calls[0]?.args.slice(1))).toEqual([
      ['bind', 'daybook/not-found', '-', CNV],
      ['prompt', 'daybook/coach/prompt-failed', 'Error', CNV],
      ['create', 'daybook/coach/create-failed', 'Error', CNV],
    ])
    // 参数不合格时对话记录 ID 还没通过校验，不记。
    expect(invalid.log.calls[0]?.args.slice(1)).toEqual(['validate', 'daybook/invalid-params', 'firstMessage', '-'])
  })
})
