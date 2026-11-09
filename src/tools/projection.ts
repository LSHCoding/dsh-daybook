// 工具结果的投影（D36）：Host 按自己声明的结果 schema（schemas.ts）把小程序返回的结果重新拼一遍再交给 dsh。
//
// dsh 对每次成功的工具返回都按 output.schema 严格校验。新版小程序多返回一个字段、旧版 Host 的工具就会整个失败；
// 所以这里只保留声明过的字段，新字段、类型不对的可选字段、认不出的数组元素都去掉。必需字段缺失或不合格时
// 整个结果作废（ProjectionError），由工具给模型一句看得懂的说明。
//
// 投影由 schema 驱动，白名单只有一份：改结果形状只改 schemas.ts，这里和 dsh 的校验自动一致。

import type { ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ToolName } from '../shared/tools.ts'
import { TOOL_SCHEMAS } from './schemas.ts'

/** 结果根节点不合格。path 只是字段路径（如 value.items[0].id），不带任何值，可以写进日志。 */
export class ProjectionError extends Error {
  readonly path: string

  constructor(path: string) {
    super(`daybook tool result does not match the declared schema at ${path}`)
    this.name = 'ProjectionError'
    this.path = path
  }
}

type Projected = { ok: true; value: unknown } | { ok: false; path: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonScalar(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function scalar(ok: boolean, value: unknown, path: string): Projected {
  return ok ? { ok: true, value } : { ok: false, path }
}

function inList<T>(list: readonly T[] | undefined, value: T): boolean {
  return list === undefined || list.includes(value)
}

function projectObject(
  properties: ParameterSchemaSpec | undefined,
  open: boolean,
  value: unknown,
  path: string,
): Projected {
  if (!isRecord(value)) return { ok: false, path }
  const out: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(properties ?? {})) {
    const childPath = `${path}.${key}`
    const present = Object.hasOwn(value, key) && value[key] !== undefined
    if (!present) {
      if (spec.required === true) return { ok: false, path: childPath }
      continue
    }
    const child = projectNode(spec, value[key], childPath)
    if (child.ok) out[key] = child.value
    else if (spec.required === true) return child
    // 可选字段不合格：去掉，不让整个结果作废（新版小程序可能给了这个版本不认识的取值）。
  }
  if (open) {
    // 开放对象（只有材料的 fields）：没声明的键只保留标量值，Host 无法检查更深的结构。
    // 跳过 __proto__：给普通对象赋这个键会改原型而不是加字段。
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || Object.hasOwn(properties ?? {}, key)) continue
      if (isJsonScalar(item)) out[key] = item
    }
  }
  return { ok: true, value: out }
}

function projectNode(spec: ValueSchemaSpec, value: unknown, path: string): Projected {
  if ('oneOf' in spec) {
    // 分支靠 const 区分（attached: true / false、对象 / null），第一个投影成功的分支就是唯一合格的分支。
    // 都不合格时报「走得最深」的那个分支的出错位置（例如 attached 为 true 但 counts 不完整），日志里更好定位。
    let deepest = path
    for (const branch of spec.oneOf) {
      const result = projectNode(branch, value, path)
      if (result.ok) return result
      if (result.path.length > deepest.length) deepest = result.path
    }
    return { ok: false, path: deepest }
  }
  switch (spec.type) {
    case 'string':
      return scalar(typeof value === 'string' && inList(spec.enum, value) && (spec.const === undefined || spec.const === value), value, path)
    case 'number':
      return scalar(typeof value === 'number' && Number.isFinite(value) && inList(spec.enum, value)
        && (spec.const === undefined || spec.const === value), value, path)
    case 'integer':
      return scalar(typeof value === 'number' && Number.isSafeInteger(value) && inList(spec.enum, value)
        && (spec.const === undefined || spec.const === value), value, path)
    case 'boolean':
      return scalar(typeof value === 'boolean' && inList(spec.enum, value) && (spec.const === undefined || spec.const === value), value, path)
    case 'null':
      return scalar(value === null, value, path)
    case 'array': {
      if (!Array.isArray(value)) return { ok: false, path }
      const items = spec.items
      const out: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        const item: unknown = value[i]
        if (items === undefined) {
          if (isJsonScalar(item)) out.push(item)
          continue
        }
        const result = projectNode(items, item, `${path}[${i}]`)
        // 认不出的元素（例如新版小程序加的新材料类型）去掉，其余照常返回。
        if (result.ok) out.push(result.value)
      }
      return { ok: true, value: out }
    }
    case 'object':
      return projectObject(spec.properties, spec.additionalProperties, value, path)
    case 'json':
      // 本模块的 schema 不用 json 节点；为了完整，只接受标量，不把未声明的结构原样转出去。
      return scalar(isJsonScalar(value), value, path)
    default:
      return { ok: false, path }
  }
}

/**
 * 按 schema 投影一个值：只留下声明过的字段，返回新建的对象（不引用输入）。
 * 根节点不合格时抛 ProjectionError。
 */
export function projectBySchema(spec: ValueSchemaSpec, value: unknown): unknown {
  const result = projectNode(spec, value, 'value')
  if (!result.ok) throw new ProjectionError(result.path)
  return result.value
}

/** 按工具名取它的结果 schema 投影（测试和工具体共用）。 */
export function projectToolResult(name: ToolName, value: unknown): unknown {
  return projectBySchema(TOOL_SCHEMAS[name].output, value)
}
