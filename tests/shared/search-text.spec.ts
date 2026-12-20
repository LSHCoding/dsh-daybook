import { describe, expect, it } from 'vitest'
import { buildSnippet, markedChars, normalizeText, searchTerms, tidySnippet } from '../../src/shared/search-text.ts'

describe('search-text', () => {
  it('规范化：全角转半角、转小写、控制字符换成空格且长度不变', () => {
    expect(normalizeText('ＡＢＣ１２３')).toBe('abc123')
    expect(normalizeText('a\u0000b')).toBe('a b')
  })

  it('切词：按空白切、规范化、去重', () => {
    expect(searchTerms('  评价  Ａｐｐ app ')).toEqual(['评价', 'app'])
  })

  it('高亮位置对回原文：全角、连字、大小写', () => {
    const full = markedChars('评价ＡＰＰ 标准', ['app'])
    expect(full.chars.filter((_, index) => full.marked[index]).join('')).toBe('ＡＰＰ')
    // 连字 ﬁ 规范化后是两个字符 fi，仍然只标出原文里的那一个字。
    const ligature = markedChars('ﬁle 和 file', ['fi'])
    expect(ligature.chars.filter((_, index) => ligature.marked[index]).join('')).toBe('ﬁfi')
  })

  it('高亮对回词尾 Σ 和分解形式的重音（审查 #103）', () => {
    const marked = (text: string, term: string): string => {
      const result = markedChars(text, searchTerms(term))
      return result.chars.filter((_, index) => result.marked[index]).join('')
    }
    expect(marked('ΟΔΟΣ 希腊文', 'ΟΔΟΣ')).toBe('ΟΔΟΣ')
    expect(marked('οδός ΟΔΟΣ', 'οδοσ')).toBe('ΟΔΟΣ')
    // e + U+0301（分解形式）整段规范化成 é，查询词是合成形式。
    expect(marked('分解形式 cafe\u0301 的写法', 'café')).toBe('cafe\u0301')
    expect(buildSnippet(`${'前'.repeat(60)}ΟΔΟΣ`, searchTerms('ΟΔΟΣ'), 5, 5)).toBe('…前前前前前ΟΔΟΣ')
  })

  it('片段：命中处前后各取指定的字数，截开处加省略号', () => {
    const text = `${'前'.repeat(60)}目标${'后'.repeat(60)}`
    const snippet = buildSnippet(text, ['目标'])
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet).toBe(`…${'前'.repeat(40)}目标${'后'.repeat(40)}…`)
    expect(buildSnippet(text, ['目标'], 10, 20)).toBe(`…${'前'.repeat(10)}目标${'后'.repeat(20)}…`)
    expect(buildSnippet('短文本', ['短'])).toBe('短文本')
  })

  it('整理片段：省略号后面紧跟的标点、前面挂着的逗号去掉', () => {
    expect(tidySnippet('…，下面放访谈原话')).toBe('…下面放访谈原话')
    expect(tidySnippet('访谈原话，…')).toBe('访谈原话…')
    expect(tidySnippet('没有截断，照旧')).toBe('没有截断，照旧')
  })
})
