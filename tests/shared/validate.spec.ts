import { describe, expect, it } from 'vitest'
import { checks, v, validate } from '../../src/shared/validate.ts'
import { idKind, isIdOf } from '../../src/shared/ids.ts'

describe('validate', () => {
  const shape = v.object({
    name: v.string({ min: 1, max: 10 }),
    count: v.optional(v.number({ integer: true, min: 0 })),
    tags: v.array(v.string(), { max: 2 }),
    target: v.union('kind', { inbox: v.object({ kind: v.literal('inbox') }), task: v.object({ kind: v.literal('task'), id: v.string() }) }),
  })

  it('通过时返回 null', () => {
    expect(validate(shape, { name: 'a', tags: [], target: { kind: 'inbox' } })).toBeNull()
    expect(validate(shape, { name: 'a', count: 3, tags: ['x'], target: { kind: 'task', id: 't' } })).toBeNull()
  })

  it('返回第一个出错的路径，不带值', () => {
    expect(validate(shape, { name: '', tags: [], target: { kind: 'inbox' } })).toBe('name')
    expect(validate(shape, { name: 'a', count: 1.5, tags: [], target: { kind: 'inbox' } })).toBe('count')
    expect(validate(shape, { name: 'a', tags: [1], target: { kind: 'inbox' } })).toBe('tags[0]')
    expect(validate(shape, { name: 'a', tags: [], target: { kind: 'nope' } })).toBe('target.kind')
    expect(validate(shape, { name: 'a', tags: [], target: { kind: 'inbox' }, extra: 1 })).toBe('extra')
    expect(validate(shape, null)).toBe('(root)')
  })

  it('ID 与日期', () => {
    expect(validate(checks.id, 'tsk_0123456789abcdef0123456789abcdef')).toBeNull()
    expect(validate(checks.id, 'tsk_123')).toBe('(root)')
    expect(validate(checks.localDate, '2026-11-09')).toBeNull()
    expect(idKind('ent_0123456789abcdef0123456789abcdef')).toBe('entry')
    expect(idKind('xyz_0123456789abcdef0123456789abcdef')).toBeNull()
    expect(isIdOf('task', 'tsk_0123456789abcdef0123456789abcdef')).toBe(true)
    expect(isIdOf('task', 'prj_0123456789abcdef0123456789abcdef')).toBe(false)
  })
})
