// 搜索命中高亮（V0.1.2 spec/search.md）：输入原文和词，输出带 <mark> 的片段。词和原文用同一个规范化（shared/search-text.ts，和主进程一份），
// 逐字对回原文位置，全角、连字、大小写下标出来的仍然是用户看到的那几个字。

import { Fragment, type ReactElement } from 'react'
import { markedChars } from '../../../shared/search-text.ts'

export interface HighlightProps {
  text: string
  /** 搜索词；会按同一规则再规范化一次，已经规范化过的词不受影响。 */
  terms: readonly string[]
}

export function Highlight({ text, terms }: HighlightProps): ReactElement {
  const { chars, marked } = markedChars(text, terms)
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
