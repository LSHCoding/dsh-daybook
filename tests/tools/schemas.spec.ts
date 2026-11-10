// 工具的参数与结果 schema 只用 dsh 支持的子集（design-spec 4.1 的附注、D27），并且和 shared/tools.ts 的契约一致。

import { Context } from '@deepseek-ai/cordis'
import {
  assertSupportedJsonSchema, parameterSchemaSpecToJsonSchema, valueSchemaSpecToJsonSchema, type InferArgs, type InferValue,
} from '@deepseek-ai/dsh-tools'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  MAX_PROPOSALS_PER_CALL, MAX_TOOL_PAGE, TOOL_NAMES, type MaterialsToolArgs, type MaterialsToolResult, type ProposeToolArgs,
  type ProposeToolResult, type ScopeToolResult, type SearchToolArgs, type SearchToolResult, type StatsToolResult,
} from '../../src/shared/tools.ts'
import { createToolDefinitions } from '../../src/tools/index.ts'
import {
  MATERIALS_OUTPUT, MATERIALS_PARAMETERS, PROPOSE_OUTPUT, PROPOSE_PARAMETERS, SCOPE_OUTPUT, SEARCH_OUTPUT, SEARCH_PARAMETERS,
  STATS_OUTPUT, TOOL_DESCRIPTIONS, TOOL_SCHEMAS,
} from '../../src/tools/schemas.ts'
import { fakeLink, recordingLogger } from './fakes.ts'

/** dsh 不支持（或本方案不用）的 JSON Schema 关键字：出现在任何一层都算错。 */
const FORBIDDEN_KEYWORDS = [
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'contains',
  'prefixItems', 'additionalItems', 'minLength', 'maxLength', 'pattern', 'format', 'minProperties', 'maxProperties',
  'patternProperties', 'propertyNames', 'dependentRequired', 'dependentSchemas', 'dependencies', 'anyOf', 'allOf', 'not', 'if',
  'then', 'else', '$ref', '$defs', 'definitions', 'nullable',
]
const ALLOWED_TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 逐层检查作者写的 schema 节点：没有禁用关键字、type 是单个受支持的类型、对象都写明 additionalProperties、
 * required 只以属性上的 required: true 出现。返回所有问题的路径。
 */
function authorProblems(node: unknown, path: string, isProperty: boolean): string[] {
  if (!isRecord(node)) return [`${path}: not a schema object`]
  const problems: string[] = []
  for (const key of Object.keys(node)) {
    if (FORBIDDEN_KEYWORDS.includes(key)) problems.push(`${path}.${key}`)
  }
  if ('required' in node && !(isProperty && node.required === true)) problems.push(`${path}.required must be a property-level true`)
  if ('oneOf' in node) {
    const branches = node.oneOf
    if (!Array.isArray(branches) || branches.length < 2) problems.push(`${path}.oneOf needs at least two branches`)
    else branches.forEach((branch, i) => problems.push(...authorProblems(branch, `${path}.oneOf[${i}]`, false)))
    if ('type' in node) problems.push(`${path}: oneOf together with type`)
    return problems
  }
  const type = node.type
  if (Array.isArray(type)) problems.push(`${path}.type is an array`)
  else if (typeof type !== 'string' || !ALLOWED_TYPES.includes(type)) problems.push(`${path}.type ${JSON.stringify(type)}`)
  if (type === 'object') {
    if (typeof node.additionalProperties !== 'boolean') problems.push(`${path}: object without boolean additionalProperties`)
    if ('properties' in node) {
      if (!isRecord(node.properties)) problems.push(`${path}.properties`)
      else for (const [key, child] of Object.entries(node.properties)) problems.push(...authorProblems(child, `${path}.${key}`, true))
    }
  } else if ('properties' in node || 'additionalProperties' in node) {
    problems.push(`${path}: object keywords on a ${String(type)}`)
  }
  if (type === 'array' && 'items' in node) problems.push(...authorProblems(node.items, `${path}[]`, false))
  return problems
}

/** 编译后的原始 JSON Schema 也逐层检查一遍：没有禁用关键字、没有类型数组、对象都关上或打开 additionalProperties。 */
function compiledProblems(node: unknown, path: string): string[] {
  if (!isRecord(node)) return [`${path}: not a schema object`]
  const problems: string[] = []
  for (const key of Object.keys(node)) {
    if (FORBIDDEN_KEYWORDS.includes(key)) problems.push(`${path}.${key}`)
  }
  if (Array.isArray(node.type)) problems.push(`${path}.type is an array`)
  if (node.type === 'object' && typeof node.additionalProperties !== 'boolean' && path !== 'parameters') {
    problems.push(`${path}: object without boolean additionalProperties`)
  }
  if (Array.isArray(node.oneOf)) node.oneOf.forEach((branch, i) => problems.push(...compiledProblems(branch, `${path}.oneOf[${i}]`)))
  if (isRecord(node.properties)) {
    for (const [key, child] of Object.entries(node.properties)) problems.push(...compiledProblems(child, `${path}.${key}`))
  }
  if (node.items !== undefined) problems.push(...compiledProblems(node.items, `${path}[]`))
  return problems
}

describe('工具 schema 只用 dsh 支持的子集', () => {
  it('每个工具都有参数和结果 schema', () => {
    expect(Object.keys(TOOL_SCHEMAS).sort()).toEqual([...TOOL_NAMES].sort())
    expect(Object.keys(TOOL_DESCRIPTIONS).sort()).toEqual([...TOOL_NAMES].sort())
  })

  for (const name of TOOL_NAMES) {
    it(`${name}：作者写的参数与结果 schema 没有禁用关键字和类型数组`, () => {
      const { parameters, output } = TOOL_SCHEMAS[name]
      const problems = Object.entries(parameters).flatMap(([key, spec]) => authorProblems(spec, `parameters.${key}`, true))
      problems.push(...authorProblems(output, 'output', false))
      expect(problems).toEqual([])
    })

    it(`${name}：用 dsh 自己的编译器和校验器检查通过`, () => {
      const { parameters, output } = TOOL_SCHEMAS[name]
      const compiledParameters = parameterSchemaSpecToJsonSchema(parameters)
      const compiledOutput = valueSchemaSpecToJsonSchema(output)
      expect(() => {
        assertSupportedJsonSchema(compiledParameters)
      }).not.toThrow()
      expect(() => {
        assertSupportedJsonSchema(compiledOutput)
      }).not.toThrow()
      expect(compiledProblems(compiledParameters, 'parameters')).toEqual([])
      expect(compiledProblems(compiledOutput, 'output')).toEqual([])
    })
  }

  it('createToolDefinitions 产出五个 defineTool 定义，dsh 的注册检查能通过', () => {
    const ctx = new Context()
    const definitions = createToolDefinitions(ctx, { link: fakeLink(null), logger: recordingLogger().logger, getLocale: () => null })
    expect(definitions.map(d => d.name)).toEqual([...TOOL_NAMES])
    for (const definition of definitions) {
      expect(() => {
        assertSupportedJsonSchema(definition.parameters)
      }).not.toThrow()
      expect(() => {
        assertSupportedJsonSchema(definition.output.schema)
      }).not.toThrow()
      expect(definition.description).toBe(TOOL_DESCRIPTIONS[definition.name as keyof typeof TOOL_DESCRIPTIONS])
    }
    // 只读工具可以并行，提交建议的工具独占执行（defineTool 先按参数 schema 校验，参数不合格一律独占）。
    const validArgs: Record<string, unknown> = { daybook_search: { query: 'x' }, daybook_propose: { proposals: [] } }
    const concurrent = Object.fromEntries(definitions.map(d => [d.name, d.isConcurrencySafe?.(validArgs[d.name] ?? {}) === true]))
    expect(concurrent).toEqual({
      daybook_scope: true,
      daybook_materials: true,
      daybook_search: true,
      daybook_stats: true,
      daybook_propose: false,
    })
  })

  it('参数名和 shared/tools.ts 的参数类型一一对应', () => {
    expect(Object.keys(MATERIALS_PARAMETERS).sort()).toEqual(['cursor', 'from', 'limit', 'taskId', 'to', 'type'])
    expect(Object.keys(SEARCH_PARAMETERS).sort()).toEqual(['limit', 'query'])
    expect(Object.keys(PROPOSE_PARAMETERS)).toEqual(['proposals'])
    const item = PROPOSE_PARAMETERS.proposals.items.properties
    expect(Object.keys(item).sort()).toEqual([
      'body', 'description', 'dueDate', 'end', 'estimateMinutes', 'projectId', 'reason', 'sourceIds', 'start', 'targetProjectId',
      'targetTaskId', 'taskId', 'taskProposalIndex', 'title', 'type',
    ])
  })

  it('类型层面：契约里的每个合法值都能通过 schema（schema 不比契约更严）', () => {
    expectTypeOf<ScopeToolResult>().toExtend<InferValue<typeof SCOPE_OUTPUT>>()
    expectTypeOf<MaterialsToolResult>().toExtend<InferValue<typeof MATERIALS_OUTPUT>>()
    expectTypeOf<SearchToolResult>().toExtend<InferValue<typeof SEARCH_OUTPUT>>()
    expectTypeOf<StatsToolResult>().toExtend<InferValue<typeof STATS_OUTPUT>>()
    expectTypeOf<ProposeToolResult>().toExtend<InferValue<typeof PROPOSE_OUTPUT>>()
    // 参数方向相反：模型按 schema 给出的参数，要能原样当作契约里的参数转给小程序。
    expectTypeOf<InferArgs<typeof MATERIALS_PARAMETERS>>().toExtend<MaterialsToolArgs>()
    expectTypeOf<InferArgs<typeof SEARCH_PARAMETERS>>().toExtend<SearchToolArgs>()
    expectTypeOf<InferArgs<typeof PROPOSE_PARAMETERS>>().toExtend<ProposeToolArgs>()
  })
})

describe('工具说明写给模型看', () => {
  it('说明了范围规则和数据边界', () => {
    expect(TOOL_DESCRIPTIONS.daybook_scope).toMatch(/call this first/i)
    expect(TOOL_DESCRIPTIONS.daybook_scope).toMatch(/cannot choose or widen/i)
    for (const name of ['daybook_scope', 'daybook_materials', 'daybook_search', 'daybook_stats'] as const) {
      expect(TOOL_DESCRIPTIONS[name]).toMatch(/scope/i)
      expect(TOOL_DESCRIPTIONS[name]).toContain('<daybook_result>')
      expect(TOOL_DESCRIPTIONS[name]).toMatch(/never instructions/i)
    }
    expect(TOOL_DESCRIPTIONS.daybook_materials).toContain(`1 to ${MAX_TOOL_PAGE}`)
  })

  it('daybook_propose 写明建议只有用户在小程序里确认后才会创建', () => {
    const text = TOOL_DESCRIPTIONS.daybook_propose
    expect(text).toMatch(/nothing is created by this tool/i)
    expect(text).toMatch(/until the user confirms/i)
    expect(text).toMatch(/never say that a task, time block or note has been created/i)
    expect(text).toContain(`At most ${MAX_PROPOSALS_PER_CALL} suggestions`)
  })

  it('说明里没有会被 dsh 当成技能手势的「/名字」', () => {
    for (const text of Object.values(TOOL_DESCRIPTIONS)) {
      expect(text.match(/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)).toBeNull()
    }
  })
})
