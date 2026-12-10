// 搜索命中高亮（V0.1.2 spec/search.md）：输入原文和词，输出带 <mark> 的片段。词和原文用同一个规范化（NFKC、小写、控制字符当空格）
// 逐字对回原文位置，全角、连字、大小写下标出来的仍然是用户看到的那几个字。
// 主进程的规范化函数 normalizeText 要挪进 src/shared/search-text.ts 共用，挪过去以后这里的 normalize 换成 import。

import { Fragment, type ReactElement } from 'react'

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\p{Cc}/gu, ' ')
}

export interface HighlightProps {
  text: string
  /** 搜索词；会按同一规则再规范化一次，已经规范化过的词不受影响。 */
  terms: readonly string[]
}

export function Highlight({ text, terms }: HighlightProps): ReactElement {
  const chars = Array.from(text)
  let normalized = ''
  const origin: number[] = []
  chars.forEach((char, index) => {
    const piece = normalize(char)
    for (let k = 0; k < piece.length; k++) origin.push(index)
    normalized += piece
  })
  const marked = new Array<boolean>(chars.length).fill(false)
  for (const raw of terms) {
    const term = normalize(raw).trim()
    if (term === '') continue
    for (let at = normalized.indexOf(term); at !== -1; at = normalized.indexOf(term, at + term.length)) {
      for (let k = at; k < at + term.length; k++) {
        const index = origin[k]
        if (index !== undefined) marked[index] = true
      }
    }
  }
  const parts: { text: string; mark: boolean }[] = []
  chars.forEach((char, index) => {
    const mark = marked[index] === true
    const last = parts.at(-1)
    if (last !== undefined && last.mark === mark) last.text += char
    else parts.push({ text: char, mark })
  })
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>{part.mark ? <mark className="db-search-mark">{part.text}</mark> : part.text}</Fragment>
      ))}
    </>
  )
}
