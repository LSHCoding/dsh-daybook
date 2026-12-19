import { describe, expect, it } from 'vitest'
import { findHashtags } from '../../src/shared/hashtags.ts'

function names(text: string): string[] {
  return findHashtags(text).map(tag => tag.name)
}

describe('findHashtags：正文里的 #标签', () => {
  it('行首、空白、中文标点之后的 # 加名字是标签，# 留在匹配范围里', () => {
    expect(findHashtags('#读书 笔记')).toEqual([{ from: 0, to: 3, name: '读书' }])
    expect(names('今天 #工作 和\t#生活\n#Rust')).toEqual(['工作', '生活', 'Rust'])
    expect(names('读完了，#读书。（#复盘）「#想法」')).toEqual(['读书', '复盘', '想法'])
    expect(names('全角空格　#标签')).toEqual(['标签'])
  })

  it('名字可以有字母、数字、汉字、_、-、/，遇到空格、# 和其他标点就结束', () => {
    expect(names('#工作/周报 #a_b-c #v2 #日本語 #café')).toEqual(['工作/周报', 'a_b-c', 'v2', '日本語', 'café'])
    expect(names('#读书，好')).toEqual(['读书'])
    expect(names('#读书#写作')).toEqual(['读书'])
    expect(names('#a.b')).toEqual(['a'])
  })

  it('标题（「# 」带空格）、单独的 #、前面不是空白或中文标点的 # 都不算', () => {
    expect(names('# 标题')).toEqual([])
    expect(names('## 二级 ##')).toEqual([])
    expect(names('# ')).toEqual([])
    expect(names('C# 和 a#b')).toEqual([])
    expect(names('https://x.com/#锚点 [链接](#片段)')).toEqual([])
    expect(names('##双井号 \\#转义')).toEqual([])
  })

  it('位置按 UTF-16 偏移，emoji 之后的标签位置也对', () => {
    const text = '😀 #表情'
    const [tag] = findHashtags(text)
    expect(tag).toEqual({ from: 3, to: 6, name: '表情' })
    expect(text.slice(tag?.from, tag?.to)).toBe('#表情')
  })
})
