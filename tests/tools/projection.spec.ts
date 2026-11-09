// Host 按自己声明的结果 schema 投影小程序返回的结果（D36）：声明过的字段保留，没声明的去掉，
// 投影后的值一定能通过 dsh 对工具输出的严格校验。

import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import type {
  MaterialsToolResult, ProposeToolResult, ScopeToolResult, SearchToolResult, StatsToolResult, ToolName,
} from '../../src/shared/tools.ts'
import { ProjectionError, projectBySchema, projectToolResult } from '../../src/tools/projection.ts'
import { TOOL_SCHEMAS } from '../../src/tools/schemas.ts'

const PRJ = `prj_${'a'.repeat(32)}`
const TSK = `tsk_${'b'.repeat(32)}`
const ENT = `ent_${'c'.repeat(32)}`
const CNV = `cnv_${'d'.repeat(32)}`
const PRP = `prp_${'e'.repeat(32)}`

const STATS = {
  tasks: { total: 3, todo: 1, doing: 1, done: 1 },
  blocks: { count: 2, plannedMinutes: 180 },
  sessions: { count: 1, actualMinutes: 108 },
  entries: { total: 4, user: 3, aiConversation: 1, reviewInsight: 0 },
  range: { from: '2026-11-10', to: '2026-11-16' },
}

const SCOPE_ATTACHED: ScopeToolResult = {
  attached: true,
  conversationId: CNV,
  scopeKind: 'task',
  scopeLabel: '任务「实现最小对照」',
  projectTitle: '完成一个小规模方案验证',
  taskTitle: '实现最小对照',
  range: { from: '2026-11-10', to: '2026-11-16' },
  counts: { projects: 1, tasks: 1, blocks: 2, sessions: 1, entries: 4, entriesUser: 3, entriesAi: 1, entriesInsight: 0 },
  excludedCount: 1,
  truncatedCount: 0,
  mode: 'materials',
  note: '已附加范围',
}

const SCOPE_DETACHED: ScopeToolResult = {
  attached: false,
  note: '本会话没有附加范围',
  projects: [{ id: PRJ, title: '完成一个小规模方案验证' }],
  tasks: [{ id: TSK, title: '实现最小对照', projectId: PRJ }, { id: `tsk_${'f'.repeat(32)}`, title: '收件箱任务' }],
}

const MATERIALS: MaterialsToolResult = {
  attached: true,
  items: [
    { type: 'project', id: PRJ, updatedAt: 1, fields: { name: '完成一个小规模方案验证', intent: '验证方案可行' } },
    {
      type: 'entry',
      id: ENT,
      updatedAt: 1_762_830_000_000,
      projectId: PRJ,
      projectTitle: '完成一个小规模方案验证',
      taskId: TSK,
      taskTitle: '实现最小对照',
      time: '2026-11-11 10:42',
      fields: { body: '评价标准还没有明确', source: 'user' },
    },
  ],
  nextCursor: '',
  note: '',
}

const SEARCH: SearchToolResult = {
  attached: true,
  hits: [{ type: 'entry', id: ENT, snippet: '评价标准', time: '2026-11-11 10:42', taskTitle: '实现最小对照', projectTitle: '方案验证' }],
  note: '',
}

const STATS_RESULT: StatsToolResult = { attached: true, stats: STATS, note: '' }

const PROPOSE: ProposeToolResult = {
  results: [{ index: 0, id: PRP, status: 'pending', sourceCheck: 'invalid', invalidSourceIds: [`ent_${'9'.repeat(32)}`], problems: ['标题太长'] }],
  message: '尚未创建任何任务、时间块或记录，需要用户在 daybook 小程序的「待确认」页确认',
}

const SAMPLES: Array<[ToolName, unknown]> = [
  ['daybook_scope', SCOPE_ATTACHED],
  ['daybook_scope', SCOPE_DETACHED],
  ['daybook_materials', MATERIALS],
  ['daybook_search', SEARCH],
  ['daybook_stats', STATS_RESULT],
  ['daybook_stats', { attached: false, note: '没有范围' }],
  ['daybook_propose', PROPOSE],
]

/** 深拷贝一份并在每个对象上加一个没声明的字段（模拟更新版小程序多返回的字段）。开放的 fields 对象除外。 */
function withExtras(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map(item => withExtras(item))
  if (typeof value !== 'object' || value === null) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = withExtras(v, k)
  if (key !== 'fields') {
    out.futureField = { secret: 'from a newer app' }
    out.futureFlag = true
  }
  return out
}

function compiledOutput(name: ToolName) {
  return valueSchemaSpecToJsonSchema(TOOL_SCHEMAS[name].output)
}

describe('工具结果投影', () => {
  for (const [name, sample] of SAMPLES) {
    it(`${name}：声明的字段原样保留，投影结果能通过 dsh 的输出校验`, () => {
      const projected = projectToolResult(name, sample)
      expect(projected).toEqual(sample)
      expect(validateJsonSchemaValue(compiledOutput(name), projected, 'value')).toEqual([])
    })

    it(`${name}：没声明的字段在每一层都去掉`, () => {
      const raw = withExtras(sample)
      // 不投影时 dsh 会拒绝整个结果：这正是投影要解决的版本错位（D36）。
      expect(validateJsonSchemaValue(compiledOutput(name), raw, 'value')).not.toEqual([])
      const projected = projectToolResult(name, raw)
      expect(projected).toEqual(sample)
      expect(JSON.stringify(projected)).not.toContain('futureField')
      expect(validateJsonSchemaValue(compiledOutput(name), projected, 'value')).toEqual([])
    })
  }

  it('投影出来的是新对象，之后改动输入不影响结果', () => {
    const raw = structuredClone(MATERIALS)
    const projected = projectToolResult('daybook_materials', raw) as MaterialsToolResult
    raw.items[1]!.fields.body = 'changed'
    raw.items.push({ type: 'task', id: TSK, updatedAt: 2, fields: {} })
    expect(projected.items).toHaveLength(2)
    expect(projected.items[1]!.fields.body).toBe('评价标准还没有明确')
  })

  it('认不出的数组元素（新的材料类型、命中类型）去掉，其余照常返回', () => {
    const raw = {
      ...MATERIALS,
      items: [...MATERIALS.items, { type: 'review', id: `rev_${'1'.repeat(32)}`, updatedAt: 3, fields: { title: '复盘' } }, 'garbage'],
    }
    expect(projectToolResult('daybook_materials', raw)).toEqual(MATERIALS)
    const search = { ...SEARCH, hits: [...SEARCH.hits, { type: 'plan', id: 'pln_x', snippet: 's', time: 't' }] }
    expect(projectToolResult('daybook_search', search)).toEqual(SEARCH)
  })

  it('类型不对的可选字段去掉，不让整个结果作废', () => {
    const raw = {
      ...SCOPE_ATTACHED,
      projectTitle: 42,
      range: null,
      taskTitle: ['x'],
    }
    const projected = projectToolResult('daybook_scope', raw) as Record<string, unknown>
    expect(projected).not.toHaveProperty('projectTitle')
    expect(projected).not.toHaveProperty('range')
    expect(projected).not.toHaveProperty('taskTitle')
    expect(validateJsonSchemaValue(compiledOutput('daybook_scope'), projected, 'value')).toEqual([])
  })

  it('开放的 fields 只保留标量：嵌套结构、非有限数去掉，__proto__ 不会改原型', () => {
    const fields = JSON.parse('{"body":"正文","minutes":30,"flag":true,"nested":{"a":1},"list":[1],"inf":null,"__proto__":{"polluted":true}}') as Record<string, unknown>
    fields.big = Number.POSITIVE_INFINITY
    const raw = { ...MATERIALS, items: [{ type: 'entry', id: ENT, updatedAt: 1, fields }] }
    const projected = projectToolResult('daybook_materials', raw) as MaterialsToolResult
    const out = projected.items[0]!.fields
    expect(out).toEqual({ body: '正文', minutes: 30, flag: true, inf: null })
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('必需字段缺失或不合格时整个结果作废，错误只带字段路径不带值', () => {
    const missing = { ...STATS_RESULT } as Record<string, unknown>
    delete missing.note
    expect(() => projectToolResult('daybook_stats', missing)).toThrow(ProjectionError)
    try {
      projectToolResult('daybook_scope', { ...SCOPE_ATTACHED, counts: { ...SCOPE_ATTACHED.counts, tasks: 'SENTINEL-秘密' } })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectionError)
      // oneOf 的两个分支都不合格时，报走得最深的分支的位置。
      expect((error as ProjectionError).path).toBe('value.counts.tasks')
      expect((error as Error).message).not.toContain('SENTINEL')
    }
    // 统计是可选的，但给了就必须完整；不完整的可选对象只去掉它自己。
    const partial = projectToolResult('daybook_stats', { ...STATS_RESULT, stats: { tasks: STATS.tasks } }) as Record<string, unknown>
    expect(partial).toEqual({ attached: true, note: '' })
  })

  it('attached 的两种形状靠 const 区分，认不出时报错', () => {
    expect(() => projectToolResult('daybook_scope', { ...SCOPE_DETACHED, attached: 'yes' })).toThrow(ProjectionError)
    expect(() => projectToolResult('daybook_scope', { attached: true, note: 'x' })).toThrow(ProjectionError)
    expect(() => projectToolResult('daybook_scope', null)).toThrow(ProjectionError)
    expect(() => projectToolResult('daybook_propose', [])).toThrow(ProjectionError)
  })

  it('整数字段不接受小数和非有限数', () => {
    expect(() => projectToolResult('daybook_stats', { ...STATS_RESULT, stats: { ...STATS, blocks: { count: 1.5, plannedMinutes: 1 } } }))
      .not.toThrow()
    const dropped = projectToolResult('daybook_stats', { ...STATS_RESULT, stats: { ...STATS, blocks: { count: 1.5, plannedMinutes: 1 } } })
    expect(dropped).toEqual({ attached: true, note: '' })
    expect(() => projectToolResult('daybook_propose', { ...PROPOSE, results: [{ ...PROPOSE.results[0], index: Number.NaN }] }))
      .not.toThrow()
    expect(projectToolResult('daybook_propose', { ...PROPOSE, results: [{ ...PROPOSE.results[0], index: Number.NaN }] }))
      .toEqual({ results: [], message: PROPOSE.message })
  })

  it('projectBySchema 对 json 节点只放行标量', () => {
    expect(projectBySchema({ type: 'json' }, 'x')).toBe('x')
    expect(() => projectBySchema({ type: 'json' }, { a: 1 })).toThrow(ProjectionError)
  })
})
