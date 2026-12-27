// daybook_preview（V0.1.9 design-spec 2.4）：内置的进对话的预览，外部的只核对；结果按可见范围去掉日常块的标题；不合格走 isError，过期的不算错。
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TOOL_PREFIX } from '../../../../src/agent/dsh.ts'
import type { TalkPreviewResult } from '../../../../src/app/main/domain/talks/ports.ts'
import { createAgentGenPort } from '../../../../src/app/main/mcp/agent-gen.ts'
import { externalAgent, READ_ANNOTATIONS, type McpToolContext } from '../../../../src/app/main/mcp/tool-kit.ts'
import { checkPreviewTool, PREVIEW_TOOL, talkPreviewTool } from '../../../../src/app/main/mcp/tools-preview.ts'
import { BUILTIN_TOOLS, MCP_TOOLS, runTool } from '../../../../src/app/main/mcp/tools.ts'
import type { McpCaller } from '../../../../src/shared/mcp.ts'
import type { McpPrefs } from '../../../../src/shared/types.ts'
import { createEnv, type TestEnv } from '../../domain/helpers.ts'
import { MemoryLogger } from '../infra/helpers.ts'

const RESULT: TalkPreviewResult = {
  outcome: 'shown',
  errors: [],
  notes: [],
  items: [
    { n: 1, kind: 'task_block', title: '写方案', start: '2026-11-11T14:00', how: 'new task with a time block' },
    { n: 2, kind: 'move', title: 'SECRET 看病', blockId: 'blk_1', start: '2026-11-11T15:00', end: '2026-11-11T16:00', how: 'moves the block' },
  ],
  overlaps: [
    { n: 2, with: 1, start: '2026-11-11T15:00', end: '2026-11-11T15:30' },
    { n: 2, with: 'SECRET 复查', start: '2026-11-11T15:30', end: '2026-11-11T16:00' },
  ],
  laterThanDue: [],
  missing: [{ n: 1, what: 'duration' }],
}

let env: TestEnv
let logger: MemoryLogger
let given: unknown[]
let result: TalkPreviewResult

beforeEach(() => {
  env = createEnv()
  logger = new MemoryLogger()
  given = []
  result = RESULT
})

afterEach(() => {
  env.close()
})

async function call(agent: McpCaller, args: Record<string, unknown>, visibility: McpPrefs['visibility'] = 'full') {
  const unavailable = (): never => {
    throw new Error('not wired in this test')
  }
  const prefs: McpPrefs = { enabled: true, port: 39217, visibility, writeMode: 'confirm' }
  const reply = await runTool(agent === 'dsh' ? BUILTIN_TOOLS : MCP_TOOLS, PREVIEW_TOOL, args, {
    agent,
    logger,
    prefs: () => prefs,
    locale: () => 'zh',
    context: (): McpToolContext => ({
      agent, agentName: agent, locale: 'zh', prefs, now: () => env.clock.now, tz: () => env.clock.tz, services: env.s,
      ai: unavailable,
      gen: unavailable,
      get jobs() {
        return unavailable()
      },
      agentGen: createAgentGenPort(),
      preview: (input) => {
        given.push(input)
        return result
      },
    }),
  })
  const text = reply?.content[0]?.text ?? ''
  const match = /<daybook_result[^>]*>\n([\s\S]*)\n<\/daybook_result>/.exec(text)
  return { text, isError: reply?.isError === true, json: match === null ? null : JSON.parse(match[1]!) as Record<string, unknown> }
}

describe('daybook_preview', () => {
  it('同一个名字两份说明：内置的说用户会看到、不用再写；外部的说只核对不写入，也不收改规则和对话里的东西', () => {
    expect(talkPreviewTool.name).toBe(checkPreviewTool.name)
    expect(talkPreviewTool.description).toContain('the user confirms in the app')
    expect(checkPreviewTool.description).toContain('writes nothing')
    expect(checkPreviewTool.description).toContain('daybook_create_time_blocks')
    expect(checkPreviewTool.annotations).toEqual(READ_ANNOTATIONS)
    expect(Object.keys(talkPreviewTool.inputSchema.properties)).toEqual(['items', 'question', 'remarks', 'offers', 'approved', 'only'])
    expect(Object.keys(checkPreviewTool.inputSchema.properties)).toEqual(['items'])
    type ItemsSchema = { items: { properties: { kind: { enum: string[] } } } }
    const kinds = (tool: typeof talkPreviewTool): string[] => (tool.inputSchema.properties.items as ItemsSchema).items.properties.kind.enum
    expect(kinds(talkPreviewTool)).toEqual([...kinds(checkPreviewTool), 'rule'])
    expect(JSON.stringify(checkPreviewTool)).not.toMatch(/rule:|rules folder|"edits"/)
  })

  it('预设里放行的名单就是内置 Agent 的全部工具：少一个它用不了，多一个别人登记的就混进来', () => {
    const patch = readFileSync(new URL('../../../../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).toContain("name: '@deepseek-ai/dsh-tool-registry-native'")
    const allowed = [...patch.matchAll(/^\s*- (mcp__\w+)$/gm)].map(match => match[1])
    expect(allowed).toEqual(BUILTIN_TOOLS.map(tool => `${TOOL_PREFIX}${tool.name}`))
  })

  it('内置：参数原样交给对话，回话写明用户已经看到；空的部分不带', async () => {
    const args = { items: [{ n: 1, kind: 'task', title: 'x' }], approved: true }
    const { json, isError } = await call('dsh', args)
    expect(isError).toBe(false)
    expect(given).toEqual([args])
    expect(json).toEqual({
      outcome: 'shown', next: expect.stringContaining('End the turn') as string, items: RESULT.items, overlaps: RESULT.overlaps, missing: RESULT.missing,
    })
    result = { ...RESULT, outcome: 'written' }
    expect((await call('dsh', args)).json).toMatchObject({ outcome: 'written', next: expect.stringContaining('has written it') as string })
    // 只问了一句、只给了按钮：没有预览，不能说用户看到了预览
    result = { ...RESULT, items: [], overlaps: [], missing: [] }
    expect((await call('dsh', { question: { text: '哪一个？' } })).json).toEqual({
      outcome: 'shown', next: expect.stringContaining('There is no preview') as string, items: [],
    })
  })

  it('「标题与日程」档：撞上的已有安排、要挪的块都不写名字，自己交的标题照回', async () => {
    const { text, json } = await call('codex', { items: [{ n: 1, kind: 'task', title: 'x' }] }, 'basic')
    expect(text).not.toContain('SECRET')
    expect(json?.items).toMatchObject([{ title: '写方案' }, { kind: 'move', blockId: 'blk_1' }])
    expect(json?.overlaps).toMatchObject([{ with: 1 }, { with: 'something already on the calendar' }])
  })

  it('不合格走 isError，把每一条毛病说给模型；这一轮已经不算数的不算错，让它收尾', async () => {
    result = { ...RESULT, outcome: 'invalid', items: [], errors: ['Item 1: start is required.', 'Item 2: unknown kind.'] }
    const bad = await call('dsh', { items: [] })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('Item 1: start is required. Item 2: unknown kind.')
    // 毛病里可能带着用户的字，日志只有错误码
    expect(logger.find('mcp.call')?.fields).toMatchObject({ agent: 'dsh', ok: false, code: 'daybook/invalid-params' })
    expect(logger.dump()).not.toContain('start is required')
    result = { ...RESULT, outcome: 'stale' }
    const stale = await call('dsh', {})
    expect(stale.isError).toBe(false)
    expect(stale.json).toEqual({ outcome: 'stale', next: expect.stringContaining('End the turn now') as string })
  })

  it('外部：只收 items；改规则的条目、问题和同意都不收，不往下传', async () => {
    const item = { n: 1, kind: 'task', title: 'x' }
    for (const args of [{}, { items: [] }, { items: [item], approved: true }, { items: [item], question: { text: '?' } }, { items: [item, { n: 2, kind: 'rule', file: 'AGENTS.md', edits: [] }] }]) {
      expect((await call('claude-code', args)).isError, JSON.stringify(args)).toBe(true)
    }
    expect(given).toEqual([])
    expect((await call('claude-code', { items: [item] })).json?.next).toContain('Nothing was written')
    expect(given).toEqual([{ items: [item] }])
  })

  it('内置 Agent 就算拿到写工具的环境也写不了', () => {
    expect(() => externalAgent({ agent: 'dsh' })).toThrow('daybook/internal')
    expect(externalAgent({ agent: 'kimi' })).toBe('kimi')
  })
})
