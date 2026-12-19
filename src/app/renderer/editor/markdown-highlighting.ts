// 编辑框的 Markdown 语法高亮和整行样式：语法符号、标题、粗体、链接等着色，代码块整块浅底、引用左侧竖线、行内代码底色、#标签小标签。
// 改编自 dsh-promptx 的 src/app/renderer/editor/markdown-highlighting.ts（同一维护者，MIT）：
// 去掉了 promptx 的 XML 自定义标签块，加上 GFM 的删除线、任务列表和 daybook 的 #标签。
// 光标离开以后隐藏语法符号的实时预览在 live-preview.ts，这里只管「一直都有」的样式。

import { defineLanguageFacet, HighlightStyle, Language, languageDataProp, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import type { EditorState, Extension, Range } from '@codemirror/state'
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view'
import { styleTags, Tag, tags } from '@lezer/highlight'
import { parser, Strikethrough, TaskList } from '@lezer/markdown'
import { findHashtags } from '../../../shared/hashtags.ts'
import { tagColorIndex } from '../../../shared/tag-colors.ts'

const listMark = Tag.define()
const linkSyntax = Tag.define()
const codeFence = Tag.define()
const codeText = Tag.define()

/** 编辑框和只读显示（MarkdownView）共用的解析器：CommonMark 加 GFM 的删除线和任务列表。 */
export const markdownParser = parser.configure([Strikethrough, TaskList])

const languageData = defineLanguageFacet()
const markdown = new Language(languageData, markdownParser.configure({
  props: [
    languageDataProp.add({ Document: languageData }),
    // 用语法树区分同一个符号的用途，例如行内反引号与代码块围栏。
    // 标题的 #、强调的星号、引用的 >、行内代码的反引号沿用默认的 processingInstruction，统一按语法符号着色。
    styleTags({
      ListMark: listMark,
      'Link/LinkMark Link/URL Link/LinkTitle Link/LinkLabel Image/LinkMark Image/URL Image/LinkTitle Image/LinkLabel': linkSyntax,
      'FencedCode/CodeMark FencedCode/CodeInfo': codeFence,
      'FencedCode/CodeText CodeBlock/CodeText': codeText,
    }),
  ],
}), [], 'markdown')

/** 这些节点里的 # 属于代码或链接地址，不算标签。 */
export const RAW_NODES = new Set(['InlineCode', 'FencedCode', 'CodeBlock', 'URL', 'Autolink', 'HTMLTag', 'HTMLBlock', 'Comment', 'CommentBlock'])

const codeSpan = Decoration.mark({ class: 'db-md-code-span' })
const quoteLine = Decoration.line({ class: 'db-md-quote-line' })
const codeLine = Decoration.line({ class: 'db-md-code-line' })
const codeStart = Decoration.line({ class: 'db-md-code-line db-md-code-start' })
const codeEnd = Decoration.line({ class: 'db-md-code-line db-md-code-end' })
const codeOnly = Decoration.line({ class: 'db-md-code-line db-md-code-start db-md-code-end' })
const tagMarks = new Map<number, Decoration>()

function tagMark(color: number): Decoration {
  let mark = tagMarks.get(color)
  if (mark === undefined) {
    mark = Decoration.mark({ class: 'db-tag', attributes: { 'data-color': String(color) } })
    tagMarks.set(color, mark)
  }
  return mark
}

/**
 * from 到 to 之间不在代码、链接地址里的 #标签（文档里的绝对位置）。编辑框和测试共用。
 * 只看给定范围：长文只算渲染出来的那一段。
 */
export function hashtagRanges(state: EditorState, from: number, to: number): Array<{ from: number; to: number; name: string }> {
  const raw: Array<{ from: number; to: number }> = []
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (!RAW_NODES.has(node.name)) return undefined
      raw.push({ from: node.from, to: node.to })
      return false
    },
  })
  // 从行首开始找：标签要看 # 前面是不是行首或空白，从范围中间切开会误判。
  const start = state.doc.lineAt(from).from
  const end = state.doc.lineAt(to).to
  return findHashtags(state.sliceDoc(start, end))
    .map(tag => ({ from: start + tag.from, to: start + tag.to, name: tag.name }))
    .filter(tag => !raw.some(range => range.from < tag.to && range.to > tag.from))
}

/** 代码块和引用的整行样式、行内代码的底色、#标签。只算当前渲染范围。 */
function blockDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state
  const ranges: Array<Range<Decoration>> = []
  for (const { from, to } of view.visibleRanges) {
    const firstVisible = doc.lineAt(from).number
    const lastVisible = doc.lineAt(to).number
    // 嵌套引用的内层和外层覆盖同一批行，每行只加一次。
    let quotedThrough = 0
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
          const first = doc.lineAt(node.from).number
          const last = doc.lineAt(node.to).number
          for (let number = Math.max(first, firstVisible); number <= Math.min(last, lastVisible); number++) {
            const decoration = number === first ? (number === last ? codeOnly : codeStart) : number === last ? codeEnd : codeLine
            ranges.push(decoration.range(doc.line(number).from))
          }
          return false
        }
        if (node.name === 'Blockquote') {
          const first = Math.max(doc.lineAt(node.from).number, quotedThrough + 1, firstVisible)
          const last = doc.lineAt(node.to).number
          for (let number = first; number <= Math.min(last, lastVisible); number++) ranges.push(quoteLine.range(doc.line(number).from))
          quotedThrough = Math.max(quotedThrough, last)
        } else if (node.name === 'InlineCode') {
          ranges.push(codeSpan.range(node.from, node.to))
          return false
        }
        return undefined
      },
    })
    for (const tag of hashtagRanges(view.state, from, to)) ranges.push(tagMark(tagColorIndex(tag.name)).range(tag.from, tag.to))
  }
  return Decoration.set(ranges, true)
}

// 语法高亮插件用的是 Prec.high，优先级高的标记嵌在里层。这个插件保持默认优先级，
// 行内代码底色和标签各是一个包在高亮分段外面的元素，圆角不会被拆成几段。
const markdownBlocks = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  /** 组字期间跳过了重算，下一次更新要补上。 */
  stale = false

  constructor(view: EditorView) {
    this.decorations = blockDecorations(view)
  }

  update(update: ViewUpdate): void {
    // 组字期间不重算：新包上的标签元素会打断输入法正在管理的那段 DOM（候选词消失、光标跳走）。组字结束后的下一次更新再补上。
    if (update.view.composing) {
      this.decorations = this.decorations.map(update.changes)
      this.stale = true
      return
    }
    if (this.stale || update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.stale = false
      this.decorations = blockDecorations(update.view)
    }
  }
}, { decorations: plugin => plugin.decorations })

export const markdownSourceHighlighting: Extension = [
  markdown,
  markdownBlocks,
  syntaxHighlighting(HighlightStyle.define([
    { tag: tags.quote, class: 'db-md-quote' },
    { tag: tags.heading, class: 'db-md-heading' },
    { tag: tags.strong, class: 'db-md-strong' },
    { tag: tags.emphasis, class: 'db-md-emphasis' },
    { tag: tags.strikethrough, class: 'db-md-strike' },
    { tag: listMark, class: 'db-md-list' },
    { tag: tags.link, class: 'db-md-link' },
    { tag: linkSyntax, class: 'db-md-link-syntax' },
    { tag: tags.monospace, class: 'db-md-code' },
    { tag: codeFence, class: 'db-md-code-fence' },
    { tag: codeText, class: 'db-md-code-block' },
    { tag: [tags.processingInstruction, tags.contentSeparator], class: 'db-md-mark' },
  ], { scope: markdown })),
]
