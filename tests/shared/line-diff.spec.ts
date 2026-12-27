import { describe, expect, it } from 'vitest'
import { diffLines } from '../../src/shared/line-diff.ts'

const brief = (before: string, after: string): string[] => diffLines(before, after).map(line => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`)

describe('逐行比对', () => {
  it('没改的行原样，改的行先去掉再加上', () => {
    expect(brief('a\nb\nc', 'a\nx\nc')).toEqual([' a', '-b', '+x', ' c'])
  })

  it('只加、只删、完全一样', () => {
    expect(brief('a\nc', 'a\nb\nc')).toEqual([' a', '+b', ' c'])
    expect(brief('a\nb\nc', 'a\nc')).toEqual([' a', '-b', ' c'])
    expect(brief('a\nb', 'a\nb')).toEqual([' a', ' b'])
  })

  it('中间部分太大时整段标成去掉、加上，头尾仍然保留', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `a${i}`)
    const after = Array.from({ length: 3000 }, (_, i) => `b${i}`)
    const lines = diffLines(['head', ...before, 'tail'].join('\n'), ['head', ...after, 'tail'].join('\n'))
    expect(lines).toHaveLength(6002)
    expect(lines[0]).toEqual({ type: 'same', text: 'head' })
    expect(lines.at(-1)).toEqual({ type: 'same', text: 'tail' })
    expect(lines.filter(line => line.type === 'del')).toHaveLength(3000)
  })
})
