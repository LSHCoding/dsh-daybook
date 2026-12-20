import { describe, expect, it } from 'vitest'
import { encodeReconcileRecord, parseReconcileRecord } from '../../src/shared/reconcile-record.ts'

describe('会话核对记录的编解码', () => {
  it('选项名原样写，手动结束时间写成 end-at:<毫秒>，能原样解回来', () => {
    expect(encodeReconcileRecord('continue')).toBe('continue')
    expect(encodeReconcileRecord('end-at', 1794356400000)).toBe('end-at:1794356400000')
    expect(parseReconcileRecord('discard-gap')).toEqual({ option: 'discard-gap', endAt: null })
    expect(parseReconcileRecord('end-at:1794356400000')).toEqual({ option: 'end-at', endAt: 1794356400000 })
  })

  it('认不出的值返回 null，交给调用方原样显示', () => {
    expect(parseReconcileRecord('end-at:abc')).toBeNull()
    expect(parseReconcileRecord('whatever')).toBeNull()
    expect(parseReconcileRecord('')).toBeNull()
  })
})
