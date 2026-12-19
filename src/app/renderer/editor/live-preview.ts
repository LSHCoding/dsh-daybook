// 编辑框的实时预览（V0.1.5 维护者要求，比 dsh-promptx 多的一步）：输入 Markdown 语法后直接显示成对应的格式，
// 保存的仍是 Markdown 原文。做法照 Obsidian 的实时预览：光标或选区所在的行显示原始符号，方便修改；
// 其余地方把语法符号藏起来——标题去掉「# 」、粗斜体和删除线去掉星号波浪线、行内代码去掉反引号、引用去掉「> 」、
// 链接只留文字、无序列表的 - * + 换成圆点、分隔线画成一条线。字号、颜色、整行底色这些「一直都有」的样式在 markdown-highlighting.ts。
//
// 哪些符号该藏写成纯函数 previewPieces（只读 EditorState，不碰 DOM），单测直接调它；ViewPlugin 只把结果换成装饰。

import { syntaxTree } from '@codemirror/language'
import type { EditorState, Extension, Range } from '@codemirror/state'
import { Decoration, ViewPlugin, WidgetType, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view'

// @lezer/common 不是直接依赖（pnpm 下 import 不到），节点类型从语法树上取。
type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

export type PreviewKind = 'hide' | 'bullet' | 'rule'

/** 预览时要换掉的一段原文：hide 直接藏起来，bullet 换成圆点，rule 换成一条线。 */
export interface PreviewPiece {
  from: number
  to: number
  kind: PreviewKind
}

/** 整行样式（标题按级别放大）。from 是行首位置。 */
export interface PreviewLine {
  from: number
  className: string
}

/** 显示原文的行：首行号到末行号（含），从 1 开始。 */
export interface LineSpan {
  first: number
  last: number
}

/** 选区涉及的行。编辑框没有焦点时一行都不算：光标看不见的时候整篇都显示成格式。 */
export function activeLines(state: EditorState, focused: boolean): LineSpan[] {
  if (!focused) return []
  return state.selection.ranges.map(range => ({
    first: state.doc.lineAt(range.from).number,
    last: state.doc.lineAt(range.to).number,
  }))
}

const HEADINGS: Readonly<Record<string, number>> = {
  ATXHeading1: 1, ATXHeading2: 2, ATXHeading3: 3, ATXHeading4: 4, ATXHeading5: 5, ATXHeading6: 6, SetextHeading1: 1, SetextHeading2: 2,
}
/** 成对的行内标记：整个节点所跨的行里有光标就都显示（粗体可以跨行，两头的 ** 一起出现）。 */
const INLINE_MARKS: Readonly<Record<string, string>> = { Emphasis: 'EmphasisMark', StrongEmphasis: 'EmphasisMark', Strikethrough: 'StrikethroughMark', InlineCode: 'CodeMark' }

/**
 * 预览要换掉的原文和要加的整行样式，只算 from 到 to 之间（渲染范围）。
 * 行首的标记（标题的 #、引用的 >、列表符号、分隔线）只看自己那一行；成对的行内标记和链接看整个节点所跨的行。
 */
export function previewPieces(
  state: EditorState,
  active: readonly LineSpan[],
  from = 0,
  to = state.doc.length,
): { pieces: PreviewPiece[]; lines: PreviewLine[] } {
  const { doc } = state
  const pieces: PreviewPiece[] = []
  const lines: PreviewLine[] = []
  const shown = (start: number, end: number): boolean => {
    const first = doc.lineAt(start).number
    const last = doc.lineAt(end).number
    return active.some(span => span.first <= last && span.last >= first)
  }
  const push = (start: number, end: number, kind: PreviewKind): void => {
    // 跨行的替换装饰不能由插件提供（CodeMirror 会报错），也说明语法写得不寻常，原样显示最稳妥。
    if (end > start && !doc.sliceString(start, end).includes('\n')) pieces.push({ from: start, to: end, kind })
  }
  /** 标记后面紧跟的一个空格一起藏：「# 标题」「> 引用」藏掉以后文字顶格。 */
  const withSpace = (end: number): number => (doc.sliceString(end, end + 1) === ' ' ? end + 1 : end)

  syntaxTree(state).iterate({
    from,
    to,
    enter(ref) {
      const { name } = ref
      const node = ref.node
      const level = HEADINGS[name]
      if (level !== undefined) {
        const line = doc.lineAt(node.from)
        lines.push({ from: line.from, className: `db-md-h${level}` })
        if (name.startsWith('ATX') && !shown(node.from, node.from)) hideHeaderMarks(node)
        return undefined
      }
      const mark = INLINE_MARKS[name]
      if (mark !== undefined) {
        if (!shown(node.from, node.to)) for (const child of children(node, mark)) push(child.from, child.to, 'hide')
        return name === 'InlineCode' ? false : undefined
      }
      switch (name) {
        case 'FencedCode':
        case 'CodeBlock':
        case 'HTMLBlock':
        case 'CommentBlock':
          // 代码块只有整块底色、围栏变淡，不藏任何东西；里面也不会再有别的语法。
          return false
        case 'QuoteMark':
          if (!shown(node.from, node.from)) push(node.from, withSpace(node.to), 'hide')
          return undefined
        case 'ListMark':
          if (node.parent?.parent?.name === 'BulletList' && !shown(node.from, node.from)) push(node.from, node.to, 'bullet')
          return undefined
        case 'HorizontalRule':
          if (!shown(node.from, node.from)) push(node.from, node.to, 'rule')
          return false
        case 'Link':
          hideLink(node)
          return undefined
        case 'Image':
          // 图片显示不出来（小程序不加载外部资源），原文留着。
          return false
        default:
          return undefined
      }
    },
  })

  function hideHeaderMarks(node: SyntaxNode): void {
    const marks = children(node, 'HeaderMark')
    const open = marks[0]
    if (open === undefined) return
    push(open.from, withSpace(open.to), 'hide')
    // 「## 标题 ##」结尾的那串 # 连同前面的空格一起藏。
    const close = marks.length > 1 ? marks.at(-1) : undefined
    if (close !== undefined) {
      let start = close.from
      while (start > open.to && doc.sliceString(start - 1, start) === ' ') start--
      push(start, close.to, 'hide')
    }
  }

  function hideLink(node: SyntaxNode): void {
    // 只处理带地址的行内链接 [文字](地址)。[文字] 这类引用式写法可能根本不是链接，藏了括号会让人以为是。
    const url = node.getChild('URL')
    if (url === null || shown(node.from, node.to)) return
    const marks = children(node, 'LinkMark')
    const open = marks[0]
    const close = marks[1]
    if (open === undefined || close === undefined || open.from !== node.from) return
    push(open.from, open.to, 'hide')
    push(close.from, node.to, 'hide')
  }

  return { pieces, lines }
}

function children(node: SyntaxNode, name: string): SyntaxNode[] {
  const found: SyntaxNode[] = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === name) found.push(child)
  }
  return found
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true
  }

  override toDOM(view: EditorView): HTMLElement {
    const dot = view.dom.ownerDocument.createElement('span')
    dot.className = 'db-md-bullet'
    dot.textContent = '•'
    return dot
  }
}

class RuleWidget extends WidgetType {
  override eq(): boolean {
    return true
  }

  override toDOM(view: EditorView): HTMLElement {
    const rule = view.dom.ownerDocument.createElement('span')
    rule.className = 'db-md-rule'
    rule.setAttribute('aria-hidden', 'true')
    return rule
  }
}

const hidden = Decoration.replace({})
const bullet = Decoration.replace({ widget: new BulletWidget() })
const rule = Decoration.replace({ widget: new RuleWidget() })
const lineClasses = new Map<string, Decoration>()

function lineClass(className: string): Decoration {
  let decoration = lineClasses.get(className)
  if (decoration === undefined) {
    decoration = Decoration.line({ class: className })
    lineClasses.set(className, decoration)
  }
  return decoration
}

function decorations(view: EditorView): DecorationSet {
  const active = activeLines(view.state, view.hasFocus)
  const ranges: Array<Range<Decoration>> = []
  for (const { from, to } of view.visibleRanges) {
    const { pieces, lines } = previewPieces(view.state, active, from, to)
    for (const line of lines) ranges.push(lineClass(line.className).range(line.from))
    for (const piece of pieces) {
      const decoration = piece.kind === 'hide' ? hidden : piece.kind === 'bullet' ? bullet : rule
      ranges.push(decoration.range(piece.from, piece.to))
    }
  }
  return Decoration.set(ranges, true)
}

const livePreviewPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  /** 组字期间跳过了重算，下一次更新要补上。 */
  stale = false

  constructor(view: EditorView) {
    this.decorations = decorations(view)
  }

  update(update: ViewUpdate): void {
    // 组字期间只把已有的装饰跟着改动挪位置，不重算：组字一定在光标那一行，那一行本来就显示原文；
    // 别的行此时收起或展开符号会让输入法正在管理的那段文字在屏幕上挪动，候选窗跟着跳，有的输入法还会丢掉组字。
    if (update.view.composing) {
      this.decorations = this.decorations.map(update.changes)
      this.stale = true
      return
    }
    if (this.stale || update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged ||
      syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.stale = false
      this.decorations = decorations(update.view)
    }
  }
}, { decorations: plugin => plugin.decorations })

export const livePreview: Extension = livePreviewPlugin
