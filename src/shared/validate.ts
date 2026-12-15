// 小型运行时校验器：IPC 参数、协议参数、导出文件、模型输出都在边界上按它检查（design-spec 8.2）。
// 不引入 zod（红线 9）。每个检查函数返回 null（通过）或第一个出错位置的路径，错误里只带路径，不带值。

export type Check = (value: unknown, path: string) => string | null

interface StringOptions {
  min?: number
  max?: number
  pattern?: RegExp
}

interface NumberOptions {
  min?: number
  max?: number
  integer?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const v = {
  string(options: StringOptions = {}): Check {
    return (value, path) => {
      if (typeof value !== 'string') return path
      if (options.min !== undefined && value.length < options.min) return path
      if (options.max !== undefined && value.length > options.max) return path
      if (options.pattern !== undefined && !options.pattern.test(value)) return path
      return null
    }
  },
  number(options: NumberOptions = {}): Check {
    return (value, path) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return path
      if (options.integer === true && !Number.isInteger(value)) return path
      if (options.min !== undefined && value < options.min) return path
      if (options.max !== undefined && value > options.max) return path
      return null
    }
  },
  boolean(): Check {
    return (value, path) => (typeof value === 'boolean' ? null : path)
  },
  literal(...allowed: ReadonlyArray<string | number | boolean | null>): Check {
    return (value, path) => (allowed.includes(value as string | number | boolean | null) ? null : path)
  },
  optional(check: Check): Check {
    return (value, path) => (value === undefined ? null : check(value, path))
  },
  nullable(check: Check): Check {
    return (value, path) => (value === null ? null : check(value, path))
  },
  array(item: Check, options: { min?: number; max?: number } = {}): Check {
    return (value, path) => {
      if (!Array.isArray(value)) return path
      if (options.min !== undefined && value.length < options.min) return path
      if (options.max !== undefined && value.length > options.max) return path
      for (let i = 0; i < value.length; i++) {
        const bad = item(value[i], `${path}[${i}]`)
        if (bad !== null) return bad
      }
      return null
    }
  },
  /** 对象：只允许列出的键（exact 为 true 时多出的键也算错），缺少的必需键算错。 */
  object(shape: Record<string, Check>, options: { exact?: boolean } = {}): Check {
    return (value, path) => {
      if (!isRecord(value)) return path
      for (const [key, check] of Object.entries(shape)) {
        const bad = check(value[key], path === '' ? key : `${path}.${key}`)
        if (bad !== null) return bad
      }
      if (options.exact !== false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(shape, key)) return path === '' ? key : `${path}.${key}`
        }
      }
      return null
    }
  },
  /** 判别联合：按 key 字段的值选分支。 */
  union(key: string, branches: Record<string, Check>): Check {
    return (value, path) => {
      if (!isRecord(value)) return path
      const tag = value[key]
      if (typeof tag !== 'string' || !Object.hasOwn(branches, tag)) return path === '' ? key : `${path}.${key}`
      const branch = branches[tag]
      return branch === undefined ? path : branch(value, path)
    }
  },
  /** 自定义谓词。 */
  test(predicate: (value: unknown) => boolean): Check {
    return (value, path) => (predicate(value) ? null : path)
  },
  any(): Check {
    return () => null
  },
}

/** ID：前缀 + 下划线 + 32 位十六进制（D：ID 规则见 design-spec 7.2）。 */
export const ID_PATTERN = /^[a-z]{3}_[0-9a-f]{32}$/

/** 时间点的上限：9999-12-31T00:00:00Z。 */
export const MAX_EPOCH_MS = Date.UTC(9999, 11, 31)

export const checks = {
  id: v.string({ pattern: ID_PATTERN }),
  localDate: v.string({ pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  localClock: v.string({ pattern: /^([01]\d|2[0-3]):[0-5]\d$/ }),
  /** UTC 毫秒。上限是 9999-12-31：更大的整数在 Date、Intl 里会抛 RangeError（S3 审查）。 */
  epoch: v.number({ integer: true, min: 0, max: MAX_EPOCH_MS }),
}

/** 执行校验：通过返回 null，否则返回出错路径（根本身出错时为 '(root)'）。 */
export function validate(check: Check, value: unknown): string | null {
  const bad = check(value, '')
  if (bad === null) return null
  return bad === '' ? '(root)' : bad
}
