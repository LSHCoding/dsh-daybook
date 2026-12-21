// 搜索文本的纯函数（V0.1.2 spec/search.md 4.4）：主进程建索引、切词、截片段，渲染进程高亮、整理片段，用的是同一份规范化，
// 全角、连字、大小写下两边对回的原文位置才一致。只放纯逻辑：不 import node:*、DOM、React、Electron。

// 控制字符（Unicode 类别 Cc：U+0000–U+001F、U+007F–U+009F）
const CONTROL_CHARS = /\p{Cc}/gu

/** 命中位置前后各取多少个字。 */
export const SNIPPET_CONTEXT = 40
const ELLIPSIS = '…'

/**
 * 搜索用的规范化：全角半角统一（NFKC），转小写，控制字符换成空格（一个换一个，长度不变，片段定位依赖这一点）。
 * 换掉控制字符是为了绕开 SQLite 的坑：U+0000 进了 FTS5 的 MATCH 会报「unterminated string」，进了 LIKE 则只比到它为止。
 * 查询词（粘贴来的文本里可能带着）和索引文本用同一个规范化，两边一致。
 */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(CONTROL_CHARS, ' ')
}

/** 切词并规范化；去掉重复的词。控制字符在规范化里已换成空格，所以也是分隔符。 */
export function searchTerms(text: string): string[] {
  return [...new Set(normalizeText(text).split(/\s+/).filter(term => term !== ''))]
}

export interface NormalizedMap {
  /** 原文按字素簇切开（e + 组合重音是一个）。 */
  chars: string[]
  /** 逐个字素簇规范化后连起来的文本；词尾 Σ 的 ς 已折成 σ（见 foldSigma）。 */
  normalized: string
  /** normalized 的第 i 个字符来自 chars 的第几个字素簇。 */
  origin: number[]
}

/**
 * 希腊文小写的 Σ 在词尾是 ς、其余位置是 σ。整段 toLowerCase 看得到上下文，逐段（逐个字素簇）转小写看不到，
 * 所以对比前把两边的 ς 都折成 σ（一个换一个，长度不变）。
 */
function foldSigma(text: string): string {
  return text.replaceAll('ς', 'σ')
}

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * 规范化可能改变长度（全角转半角、连字展开、e + 组合重音合成 é），所以逐个字素簇规范化并记下它在原文里的位置。
 * 不能按码点切：组合重音单独规范化时合不成 é，和整段规范化出来的查询词对不上，命中能搜到却不高亮。
 */
export function mapNormalized(original: string): NormalizedMap {
  const chars = Array.from(SEGMENTER.segment(original), item => item.segment)
  let normalized = ''
  const origin: number[] = []
  chars.forEach((ch, index) => {
    const piece = foldSigma(normalizeText(ch))
    for (let k = 0; k < piece.length; k++) origin.push(index)
    normalized += piece
  })
  return { chars, normalized, origin }
}

/**
 * 从原文截取片段：在原文里找第一个命中的词，前后各取约 40 个字；找不到时取开头。
 * before、after 默认都是 SNIPPET_CONTEXT。
 */
export function buildSnippet(original: string, terms: readonly string[], before = SNIPPET_CONTEXT, after = SNIPPET_CONTEXT): string {
  const { chars, normalized, origin } = mapNormalized(original)
  let start = 0
  let end = Math.min(chars.length, before + after)
  for (const term of terms) {
    const pos = normalized.indexOf(foldSigma(term))
    if (pos === -1) continue
    const hitStart = origin[pos] ?? 0
    const hitEnd = (origin[pos + term.length - 1] ?? hitStart) + 1
    start = Math.max(0, hitStart - before)
    end = Math.min(chars.length, hitEnd + after)
    break
  }
  const body = chars.slice(start, end).join('').replace(/\s+/g, ' ').trim()
  return `${start > 0 ? ELLIPSIS : ''}${body}${end < chars.length ? ELLIPSIS : ''}`
}

/** 渲染用：截开处的省略号后面紧跟的标点（「…，下面」）和前面挂着的逗号、顿号去掉。 */
export function tidySnippet(snippet: string): string {
  return snippet
    .replace(/^…[，。、；：,.;:！？!?）)」』”’\s]+/u, '…')
    .replace(/[，、；：,;:（(「『“‘\s]+…$/u, '…')
}

/** 每个词在原文里的每一处，按原文的码点标出来。 */
export function markedChars(text: string, terms: readonly string[]): { chars: string[]; marked: boolean[] } {
  const { chars, normalized, origin } = mapNormalized(text)
  const marked = new Array<boolean>(chars.length).fill(false)
  for (const raw of terms) {
    const term = foldSigma(normalizeText(raw).trim())
    if (term === '') continue
    for (let at = normalized.indexOf(term); at !== -1; at = normalized.indexOf(term, at + term.length)) {
      for (let k = at; k < at + term.length; k++) {
        const index = origin[k]
        if (index !== undefined) marked[index] = true
      }
    }
  }
  return { chars, marked }
}
