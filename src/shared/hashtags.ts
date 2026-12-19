// 正文里的 #标签（V0.1.5 维护者要求）：编辑框和只读显示里都显示成带颜色的小标签，# 保留在文字里，不另存数据。
// 规则：# 在行首、空白或中文标点之后，后面跟 1 个以上的字母、数字、汉字、_、-、/（不含空格和 #）。
// 行首「# 」带空格的是标题；「C#」「a#b」「https://x/#a」里的 # 前面不是空白，都不算。
// 代码、链接地址里的 # 由调用方按语法树排除，这里只看文字。纯逻辑，Host、Client、小程序都可以用。

/** 可以出现在标签前面的中文标点（另加行首和任意空白）。 */
const LEADING_PUNCTUATION = '，。、；：？！…—～·（）【】《》〈〉「」『』〔〕“”‘’'

/** 标签名的字符：字母（含汉字）、组合符号、数字、_、-、/。 */
const TAG = new RegExp(`(?<=^|[\\s${LEADING_PUNCTUATION}])#([\\p{L}\\p{M}\\p{N}_\\-/]+)`, 'gmu')

export interface HashtagMatch {
  /** # 的位置（UTF-16 偏移）。 */
  from: number
  /** 标签名最后一个字符之后的位置。 */
  to: number
  /** 标签名，不带 #。 */
  name: string
}

/** text 里的全部 #标签，按出现顺序。 */
export function findHashtags(text: string): HashtagMatch[] {
  const found: HashtagMatch[] = []
  for (const match of text.matchAll(TAG)) {
    const name = match[1] ?? ''
    found.push({ from: match.index, to: match.index + match[0].length, name })
  }
  return found
}
