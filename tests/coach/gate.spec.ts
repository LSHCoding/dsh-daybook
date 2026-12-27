// 教练会话的工具审批闸门（design-spec 10.3、D35；testing-plan 3.2 tests/host/plugin.spec.ts 补充行的闸门部分）。

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RUN_CODE_NAME, type PreToolDecision, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyCoachGate, COACH_TOOL_WHITELIST, coachDirOf, coachGateDecision, isWithinDir,
} from '../../src/coach/gate.ts'
import { TOOL_NAMES } from '../../src/shared/tools.ts'
import { FakeTools, settle } from '../tools/fakes.ts'

const HOME = '/Users/someone/.dsh/daybook'
const COACH = `${HOME}/coach`
const DISPLAY_ZH = '这是从 daybook 开出的教练会话，这个工具可能读取附加范围以外的数据'
const DISPLAY_EN = 'This is a coaching session opened from daybook; this tool may read data outside the attached scope'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  FakeTools.reset()
})

function call(name: string, cwd?: string) {
  return { name, agent: { session: { header: cwd === undefined ? {} : { cwd } } } }
}

function execution(name: string, cwd: string | undefined, withAgent = true): ToolExecution {
  return {
    callId: 'call-1',
    rootCallId: 'call-1',
    name,
    arguments: {},
    signal: new AbortController().signal,
    ...withAgent ? { agent: { id: 'session-a', session: { header: cwd === undefined ? {} : { cwd } } } } : {},
  } as unknown as ToolExecution
}

const allow = (): Promise<PreToolDecision> => Promise.resolve({ kind: 'allow' })

/** 假的 dsh 页面：开、关时通知闸门。 */
function fakePages(online = false) {
  const listeners = new Set<() => void>()
  return {
    listeners,
    set(value: boolean): void {
      online = value
      for (const listener of [...listeners]) listener()
    },
    canAsk: () => online,
    onPagesChange: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

async function gatedContext(coachDir = COACH, pages = fakePages(true), pageWaitMs = 10): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(FakeTools)
  applyCoachGate(ctx, { coachDir, canAsk: pages.canAsk, onPagesChange: pages.onPagesChange, pageWaitMs })
  await settle()
  return ctx
}

describe('isWithinDir', () => {
  it('等于目录本身或在它下面；按整段目录名比较，前缀相同的兄弟目录不算', () => {
    expect(isWithinDir(COACH, COACH, 'linux')).toBe(true)
    expect(isWithinDir(`${COACH}/`, COACH, 'linux')).toBe(true)
    expect(isWithinDir(COACH, `${COACH}/`, 'linux')).toBe(true)
    expect(isWithinDir(`${COACH}/notes/deeper`, COACH, 'linux')).toBe(true)
    expect(isWithinDir(`${HOME}/coach-evil`, COACH, 'linux')).toBe(false)
    expect(isWithinDir(`${HOME}/coachx/inner`, COACH, 'linux')).toBe(false)
    expect(isWithinDir(HOME, COACH, 'linux')).toBe(false)
    expect(isWithinDir(`${HOME}/data`, COACH, 'linux')).toBe(false)
  })

  it('先规范化 . 与 ..，绕回目录里的也算、绕出去的不算', () => {
    expect(isWithinDir(`${HOME}/coach-evil/../coach/x`, COACH, 'linux')).toBe(true)
    expect(isWithinDir(`${COACH}/../data`, COACH, 'linux')).toBe(false)
    expect(isWithinDir(`${COACH}/./sub//x`, COACH, 'linux')).toBe(true)
  })

  it('相对路径一律不算', () => {
    expect(isWithinDir('daybook/coach', COACH, 'linux')).toBe(false)
    expect(isWithinDir('.', COACH, 'linux')).toBe(false)
    expect(isWithinDir(COACH, 'daybook/coach', 'linux')).toBe(false)
  })

  it('macOS 与 Windows 不区分大小写，Linux 区分', () => {
    const upper = '/USERS/SOMEONE/.DSH/DAYBOOK/COACH/sub'
    expect(isWithinDir(upper, COACH, 'darwin')).toBe(true)
    expect(isWithinDir(upper, COACH, 'linux')).toBe(false)
  })

  it('macOS 上分解形式与组合形式的路径视为同一个', () => {
    const composed = '/Users/zoé/.dsh/daybook/coach'
    const decomposed = composed.normalize('NFD')
    expect(decomposed).not.toBe(composed)
    expect(isWithinDir(`${decomposed}/x`, composed, 'darwin')).toBe(true)
  })

  it('Windows：混用分隔符、盘符大小写、UNC 路径；盘符相对路径不算', () => {
    const coach = 'C:\\Users\\Someone\\.dsh\\daybook\\coach'
    expect(isWithinDir('c:/users/someone/.dsh/daybook/coach/sub', coach, 'win32')).toBe(true)
    expect(isWithinDir('C:\\Users\\Someone\\.dsh\\daybook\\coach-evil', coach, 'win32')).toBe(false)
    expect(isWithinDir('C:coach', coach, 'win32')).toBe(false)
    expect(isWithinDir('D:\\Users\\Someone\\.dsh\\daybook\\coach', coach, 'win32')).toBe(false)
    const unc = '\\\\server\\share\\dsh\\daybook\\coach'
    expect(isWithinDir(`${unc}\\x`, unc, 'win32')).toBe(true)
  })
})

describe('coachGateDecision', () => {
  it('教练目录里（含子目录）的非白名单工具要审批，文字照 design-spec 10.3', () => {
    for (const name of ['bash', 'read_file', 'grep', 'web_fetch', 'subagent_start']) {
      for (const cwd of [COACH, `${COACH}/sub`]) {
        expect(coachGateDecision(call(name, cwd), COACH, 'linux')).toEqual({
          kind: 'ask',
          reason: `This is a coaching session opened from daybook; "${name}" is not a daybook tool and may read data outside the attached scope`,
          displayReason: { en: DISPLAY_EN, zh: DISPLAY_ZH },
        })
      }
    }
  })

  it('白名单：五个 daybook 工具、skill、ask_user_question、todo_write', () => {
    expect([...COACH_TOOL_WHITELIST].sort()).toEqual([...TOOL_NAMES, 'skill', 'ask_user_question', 'todo_write'].sort())
    for (const name of COACH_TOOL_WHITELIST) expect(coachGateDecision(call(name, COACH), COACH, 'linux')).toBeNull()
  })

  it('run_code 不在白名单：PTC 程序能直接用 node:fs 读数据库，不经过工具注册表', () => {
    expect(RUN_CODE_NAME).toBe('run_code')
    expect(COACH_TOOL_WHITELIST.has(RUN_CODE_NAME)).toBe(false)
    expect(coachGateDecision(call(RUN_CODE_NAME, COACH), COACH, 'linux')).toMatchObject({
      kind: 'ask',
      reason: 'This is a coaching session opened from daybook; "run_code" is not a daybook tool and may read data outside the attached scope',
    })
    expect(coachGateDecision(call(RUN_CODE_NAME, '/Users/someone/projects/app'), COACH, 'linux')).toBeNull()
  })

  it('教练目录以外、前缀相同的兄弟目录、没有工作目录、没有 Agent：都不归闸门管', () => {
    expect(coachGateDecision(call('bash', '/Users/someone/projects/app'), COACH, 'linux')).toBeNull()
    expect(coachGateDecision(call('bash', `${HOME}/coach-evil`), COACH, 'linux')).toBeNull()
    expect(coachGateDecision(call('bash', HOME), COACH, 'linux')).toBeNull()
    expect(coachGateDecision(call('bash'), COACH, 'linux')).toBeNull()
    expect(coachGateDecision({ name: 'bash' }, COACH, 'linux')).toBeNull()
    expect(coachGateDecision({ name: 'bash', agent: {} }, COACH, 'linux')).toBeNull()
  })

  it('coachDirOf 拼出 <dsh>/daybook/coach', () => {
    expect(coachDirOf(join('/tmp', 'dsh', 'daybook'))).toBe(join('/tmp', 'dsh', 'daybook', 'coach'))
  })
})

describe('applyCoachGate（真实 cordis 瀑布）', () => {
  it('教练会话里的 bash、read_file 得到 ask；白名单工具和其他会话照常 allow', async () => {
    const ctx = await gatedContext()
    const ask = await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)
    expect(ask).toMatchObject({ kind: 'ask', displayReason: { zh: DISPLAY_ZH, en: DISPLAY_EN } })
    expect(await ctx.waterfall('tools/pre-execute', execution('read_file', `${COACH}/nested`), allow)).toMatchObject({ kind: 'ask' })
    expect(await ctx.waterfall('tools/pre-execute', execution('daybook_scope', COACH), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', execution('run_code', COACH), allow)).toMatchObject({ kind: 'ask' })
    expect(await ctx.waterfall('tools/pre-execute', execution('run_code', '/Users/someone/projects/app'), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', '/Users/someone/projects/app'), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', `${HOME}/coach-evil`), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', undefined, false), allow)).toEqual({ kind: 'allow' })
  })

  // Windows 上建符号链接要管理员权限或开发者模式（同 tests/app/main/paths.spec.ts）。
  it.skipIf(process.platform === 'win32')('教练目录经符号链接给出、会话头记的是 realpath（dsh 0.3）时仍然要审批', async () => {
    // 用 native 版：和闸门（fs/promises 的 realpath）、dsh 的规范化一致，会展开 8.3 短名。
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'daybook-gate-')))
    try {
      const real = join(base, 'real', 'coach')
      mkdirSync(real, { recursive: true })
      const link = join(base, 'link')
      symlinkSync(join(base, 'real'), link)
      const ctx = await gatedContext(join(link, 'coach'))
      expect(await ctx.waterfall('tools/pre-execute', execution('bash', real), allow)).toMatchObject({ kind: 'ask' })
      expect(await ctx.waterfall('tools/pre-execute', execution('bash', join(real, 'sub')), allow)).toMatchObject({ kind: 'ask' })
      expect(await ctx.waterfall('tools/pre-execute', execution('daybook_scope', real), allow)).toEqual({ kind: 'allow' })
      expect(await ctx.waterfall('tools/pre-execute', execution('bash', join(base, 'real', 'coach-evil')), allow)).toEqual({ kind: 'allow' })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('PTC：run_code 本身要审批；程序里经绑定发出的子调用照样逐个过闸门', async () => {
    const ctx = await gatedContext()
    expect(await ctx.waterfall('tools/pre-execute', execution(RUN_CODE_NAME, COACH), allow)).toMatchObject({ kind: 'ask' })
    // dsh-tool-executor-ptc 的子调用带着发起 run_code 的同一个 exec.agent，callId 形如 <父>:ptc:<n>。
    const subCall = (name: string): ToolExecution => ({ ...execution(name, COACH), callId: 'call-1:ptc:1' }) as unknown as ToolExecution
    expect(await ctx.waterfall('tools/pre-execute', subCall('daybook_materials'), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', subCall('read_file'), allow)).toMatchObject({ kind: 'ask' })
  })

  it('不归闸门管的调用原样走 next()，后面的策略说了算', async () => {
    const ctx = await gatedContext()
    ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'deny', reason: 'plan mode' }))
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', '/elsewhere'), allow)).toEqual({ kind: 'deny', reason: 'plan mode' })
    expect(await ctx.waterfall('tools/pre-execute', execution('daybook_search', COACH), allow)).toEqual({ kind: 'deny', reason: 'plan mode' })
  })

  it('别的策略已经拒绝、取消或要询问时原样保留，只把 allow 升级成 ask', async () => {
    const ctx = await gatedContext()
    let downstream: PreToolDecision = { kind: 'deny', reason: 'plan mode' }
    ctx.on('tools/pre-execute', () => Promise.resolve(downstream))
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'deny', reason: 'plan mode' })
    downstream = { kind: 'cancel' }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'cancel' })
    downstream = { kind: 'ask', reason: 'permission preset' }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'ask', reason: 'permission preset' })
    // 宽松的权限预设明确给了 allow（不调用 next）：闸门在最外层，照样升级成 ask。
    downstream = { kind: 'allow' }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toMatchObject({ kind: 'ask' })
  })

  it('没有 dsh 页面在线、等不到页面时拒绝；别的策略要询问的也一样，已经拒绝的原样保留', async () => {
    const pages = fakePages()
    const ctx = await gatedContext(COACH, pages)
    let downstream: PreToolDecision = { kind: 'allow' }
    ctx.on('tools/pre-execute', () => Promise.resolve(downstream))
    const refused = { kind: 'deny', reason: expect.stringContaining('no dsh page is open') as string }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual(refused)
    downstream = { kind: 'ask', reason: 'permission preset' }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual(refused)
    downstream = { kind: 'deny', reason: 'plan mode' }
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'deny', reason: 'plan mode' })
    // 白名单工具和别的会话不受影响。
    downstream = { kind: 'allow' }
    expect(await ctx.waterfall('tools/pre-execute', execution('daybook_scope', COACH), allow)).toEqual({ kind: 'allow' })
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', '/elsewhere'), allow)).toEqual({ kind: 'allow' })
    expect(pages.listeners.size).toBe(0)
    // 每次调用现看：页面打开之后照常询问。
    pages.set(true)
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toMatchObject({ kind: 'ask' })
  })

  it('刚从小程序开出的对话，模型调工具时 dsh 页面还没打开：等页面上线，照常询问', async () => {
    const pages = fakePages()
    const ctx = await gatedContext(COACH, pages, 60_000)
    let decided = false
    const decision = ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow).finally(() => {
      decided = true
    })
    await settle()
    // 有页面的动静、但还没有在线的：接着等。
    pages.set(false)
    await settle()
    expect(decided).toBe(false)
    pages.set(true)
    expect(await decision).toMatchObject({ kind: 'ask' })
    expect(pages.listeners.size).toBe(0)
  })

  it('同一个会话等过一次没等到，之后不再让每次调用都等一遍；另一个会话照样等', async () => {
    const pages = fakePages()
    const ctx = await gatedContext(COACH, pages, 200)
    const first = execution('bash', COACH)
    expect(await ctx.waterfall('tools/pre-execute', first, allow)).toMatchObject({ kind: 'deny' })
    const started = performance.now()
    expect(await ctx.waterfall('tools/pre-execute', { ...first, callId: 'call-2' } as ToolExecution, allow)).toMatchObject({ kind: 'deny' })
    expect(performance.now() - started).toBeLessThan(150)
    const other = ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)
    await settle()
    pages.set(true)
    expect(await other).toMatchObject({ kind: 'ask' })
  })

  it('等页面的时候这一轮被停掉、插件被卸载：马上放手，不等到时间', async () => {
    const pages = fakePages()
    const ctx = await gatedContext(COACH, pages, 60_000)
    const controller = new AbortController()
    const stopped = ctx.waterfall('tools/pre-execute', { ...execution('bash', COACH), signal: controller.signal } as ToolExecution, allow)
    await settle()
    controller.abort()
    expect(await stopped).toEqual({ kind: 'cancel' })
    const unloaded = ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)
    await settle()
    await ctx.fiber.dispose()
    expect(await unloaded).toMatchObject({ kind: 'deny' })
    expect(pages.listeners.size).toBe(0)
  })

  it('tools 服务消失或插件卸载时闸门一起注销', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const tools = await ctx.plugin(FakeTools)
    const plugin = await ctx.plugin((child: Context) => {
      applyCoachGate(child, { coachDir: COACH, ...fakePages(true) })
    })
    await settle()
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toMatchObject({ kind: 'ask' })
    await tools.dispose()
    await settle()
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'allow' })
    await ctx.plugin(FakeTools)
    await settle()
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toMatchObject({ kind: 'ask' })
    await plugin.dispose()
    await settle()
    expect(await ctx.waterfall('tools/pre-execute', execution('bash', COACH), allow)).toEqual({ kind: 'allow' })
  })

  it('coachDir 不是绝对路径时立即报错（否则闸门会悄悄失效）', () => {
    const ctx = new Context()
    contexts.push(ctx)
    expect(() => {
      applyCoachGate(ctx, { coachDir: 'daybook/coach', ...fakePages(true) })
    }).toThrow(TypeError)
  })
})
