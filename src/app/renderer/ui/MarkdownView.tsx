// Markdown 的只读显示（V0.1.5）：记录正文等用户写的 Markdown 原文，按语法显示成格式，#标签显示成带颜色的小标签。
// 用 @lezer/markdown（和编辑框同一个解析器，含 GFM 删除线、任务列表）解析后直接生成 React 元素，不经过 HTML 字符串：
// 不用 dangerouslySetInnerHTML，原文里的 HTML 标签、注释照原样当文字显示。
// 链接只显示成带下划线的文字（鼠标悬停看地址），不可点：主窗口是 Electron 窗口，点 <a> 会把整个界面导航走，仓库里也没有打开外链的通道。
// 用户写记录习惯单换行分段，段落里的单个换行显示成换行（CommonMark 默认当空格）。
// 一行摘要（时间线预览、搜索结果、小窗「已保存」）仍是纯文本，不用这个组件。

import { useMemo, type ReactElement, type ReactNode } from 'react'
import { findHashtags, type HashtagMatch } from '../../../shared/hashtags.ts'
import { tagColorIndex } from '../../../shared/tag-colors.ts'
import { markdownParser, RAW_NODES } from '../editor/markdown-highlighting.ts'

// @lezer/common 不是直接依赖（pnpm 下 import 不到），类型从解析结果上取。
type Tree = ReturnType<typeof markdownParser.parse>
type SyntaxNode = Tree['topNode']

export interface MarkdownViewProps {
  /** Markdown 原文。 */
  text: string
  /** 加在最外层 div 上。 */
  className?: string
}

/** 这些标记节点本身不显示：它们是语法，不是内容。 */
const MARKS = new Set(['EmphasisMark', 'CodeMark', 'StrikethroughMark', 'LinkMark', 'HeaderMark', 'QuoteMark', 'ListMark', 'TaskMarker', 'CodeInfo'])

interface Context {
  src: string
  tags: HashtagMatch[]
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const list: SyntaxNode[] = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) list.push(child)
  return list
}

/** 一段纯文字：换行显示成 <br>，#标签换成小标签。位置是原文里的绝对位置，用来找落在这段里的标签。 */
function textRun(ctx: Context, from: number, to: number): ReactNode[] {
  const out: ReactNode[] = []
  let pos = from
  const plain = (end: number): void => {
    const lines = ctx.src.slice(pos, end).split('\n')
    lines.forEach((line, index) => {
      if (index > 0) out.push(<br key={`br${pos}-${index}`} />)
      if (line !== '') out.push(line)
    })
    pos = end
  }
  for (const tag of ctx.tags) {
    if (tag.from < from || tag.to > to) continue
    plain(tag.from)
    out.push(<span key={`t${tag.from}`} className="db-tag" data-color={tagColorIndex(tag.name)}>{ctx.src.slice(tag.from, tag.to)}</span>)
    pos = tag.to
  }
  plain(to)
  return out
}

/** 节点的原文，当纯文字显示（不认识的语法、HTML、图片）。 */
function rawText(ctx: Context, node: SyntaxNode): ReactNode[] {
  return textRun({ src: ctx.src, tags: [] }, node.from, node.to)
}

/** parent 里 from 到 to 之间的行内内容：子节点之间的空隙是文字，子节点按语法换成元素，标记本身跳过。 */
function inline(ctx: Context, parent: SyntaxNode, from: number, to: number): ReactNode[] {
  const out: ReactNode[] = []
  let pos = from
  for (const child of childrenOf(parent)) {
    if (child.to <= from || child.from >= to) continue
    if (child.from > pos) out.push(...textRun(ctx, pos, child.from))
    out.push(...inlineNode(ctx, child))
    pos = Math.max(pos, child.to)
  }
  if (pos < to) out.push(...textRun(ctx, pos, to))
  return out
}

/** 两个标记之间的内容（粗体、斜体、删除线、行内代码的两头各一个标记）。 */
function between(node: SyntaxNode, mark: string): { from: number; to: number } {
  const marks = childrenOf(node).filter(child => child.name === mark)
  const open = marks[0]
  const close = marks.length > 1 ? marks.at(-1) : undefined
  return { from: open?.to ?? node.from, to: close?.from ?? node.to }
}

function inlineNode(ctx: Context, node: SyntaxNode): ReactNode[] {
  const key = `${node.name}${node.from}`
  switch (node.name) {
    case 'Emphasis':
    case 'StrongEmphasis':
    case 'Strikethrough': {
      const range = between(node, node.name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark')
      const content = inline(ctx, node, range.from, range.to)
      if (node.name === 'Emphasis') return [<em key={key}>{content}</em>]
      if (node.name === 'StrongEmphasis') return [<strong key={key}>{content}</strong>]
      return [<del key={key}>{content}</del>]
    }
    case 'InlineCode': {
      const range = between(node, 'CodeMark')
      return [<code key={key} className="db-md-code-span">{ctx.src.slice(range.from, range.to).replace(/\n/g, ' ')}</code>]
    }
    case 'Link': {
      const url = node.getChild('URL')
      const marks = childrenOf(node).filter(child => child.name === 'LinkMark')
      const open = marks[0]
      const close = marks[1]
      // 只有带地址的 [文字](地址) 显示成链接；[文字] 这类引用式写法照原文。
      if (url === null || open === undefined || close === undefined) return rawText(ctx, node)
      return [<span key={key} className="db-md-link" title={ctx.src.slice(url.from, url.to)}>{inline(ctx, node, open.to, close.from)}</span>]
    }
    case 'Autolink': {
      const url = node.getChild('URL')
      if (url === null) return rawText(ctx, node)
      const address = ctx.src.slice(url.from, url.to)
      return [<span key={key} className="db-md-link" title={address}>{address}</span>]
    }
    case 'Escape':
      return [ctx.src.slice(node.from + 1, node.to)]
    case 'HardBreak':
      return [<br key={key} />]
    case 'QuoteMark':
    case 'EmphasisMark':
    case 'CodeMark':
    case 'StrikethroughMark':
    case 'LinkMark':
    case 'HeaderMark':
    case 'ListMark':
    case 'TaskMarker':
      return []
    default:
      // HTMLTag、Comment、Entity、Image 等：原样显示。
      return rawText(ctx, node)
  }
}

function blocks(ctx: Context, parent: SyntaxNode): ReactNode[] {
  return childrenOf(parent).filter(child => !MARKS.has(child.name)).map(child => block(ctx, child))
}

/** 跳过标记后面的空白（「# 标题」「[x] 完成」），返回内容的起点。 */
function skipSpace(src: string, pos: number, end: number): number {
  let at = pos
  while (at < end && (src[at] === ' ' || src[at] === '\t')) at++
  return at
}

function codeText(ctx: Context, node: SyntaxNode): string {
  return childrenOf(node).filter(child => child.name === 'CodeText').map(child => ctx.src.slice(child.from, child.to)).join('')
}

function block(ctx: Context, node: SyntaxNode): ReactNode {
  const key = `${node.name}${node.from}`
  const { name } = node
  if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
    const level = Number(name.at(-1))
    const marks = childrenOf(node).filter(child => child.name === 'HeaderMark')
    let from = node.from
    let to = node.to
    if (name.startsWith('ATX')) {
      const open = marks[0]
      if (open !== undefined) from = skipSpace(ctx.src, open.to, node.to)
      const close = marks.length > 1 ? marks.at(-1) : undefined
      if (close !== undefined) to = Math.max(from, ctx.src.slice(0, close.from).trimEnd().length)
    } else {
      // Setext 标题的下划线（=== 或 ---）在最后一行。到下划线为止的那段末尾还带着下划线前的换行（和行尾空白），
      // 不去掉的话 textRun 会把它变成一个多余的 <br>，「总结\n---」下面平白多一行空白。
      const underline = marks.at(-1)
      if (underline !== undefined) to = Math.max(from, ctx.src.slice(0, underline.from).trimEnd().length)
    }
    const content = inline(ctx, node, from, to)
    const className = `db-md-h db-md-h${level}`
    if (level === 1) return <h1 key={key} className={className}>{content}</h1>
    if (level === 2) return <h2 key={key} className={className}>{content}</h2>
    if (level === 3) return <h3 key={key} className={className}>{content}</h3>
    if (level === 4) return <h4 key={key} className={className}>{content}</h4>
    if (level === 5) return <h5 key={key} className={className}>{content}</h5>
    return <h6 key={key} className={className}>{content}</h6>
  }
  switch (name) {
    case 'Paragraph':
      return <p key={key}>{inline(ctx, node, node.from, node.to)}</p>
    case 'Blockquote':
      return <blockquote key={key}>{blocks(ctx, node)}</blockquote>
    case 'BulletList':
      return <ul key={key}>{blocks(ctx, node)}</ul>
    case 'OrderedList': {
      const mark = node.firstChild?.getChild('ListMark')
      const start = mark == null ? 1 : Number.parseInt(ctx.src.slice(mark.from, mark.to), 10)
      return <ol key={key} start={Number.isFinite(start) ? start : 1}>{blocks(ctx, node)}</ol>
    }
    case 'ListItem': {
      const task = node.getChild('Task')
      return <li key={key} className={task === null ? undefined : 'db-md-task-item'}>{blocks(ctx, node)}</li>
    }
    case 'Task': {
      const marker = node.getChild('TaskMarker')
      const done = marker !== null && /\[[xX]\]/.test(ctx.src.slice(marker.from, marker.to))
      const from = marker === null ? node.from : skipSpace(ctx.src, marker.to, node.to)
      return (
        <p key={key} className="db-md-task">
          <input type="checkbox" className="db-md-check" checked={done} disabled readOnly />
          {inline(ctx, node, from, node.to)}
        </p>
      )
    }
    case 'FencedCode':
    case 'CodeBlock':
      return <pre key={key} className="db-md-pre"><code>{codeText(ctx, node)}</code></pre>
    case 'HorizontalRule':
      return <hr key={key} />
    default:
      // HTML 块、注释、链接定义等：原文当文字显示，不丢内容。
      return <p key={key}>{rawText(ctx, node)}</p>
  }
}

/** 正文里不在代码、链接地址、HTML 里的 #标签。 */
function visibleTags(src: string, tree: Tree): HashtagMatch[] {
  const raw: Array<{ from: number; to: number }> = []
  tree.iterate({
    enter(ref) {
      if (!RAW_NODES.has(ref.name)) return undefined
      raw.push({ from: ref.from, to: ref.to })
      return false
    },
  })
  return findHashtags(src).filter(tag => !raw.some(range => range.from < tag.to && range.to > tag.from))
}

export function MarkdownView({ text, className }: MarkdownViewProps): ReactElement {
  const content = useMemo(() => {
    const tree = markdownParser.parse(text)
    return blocks({ src: text, tags: visibleTags(text, tree) }, tree.topNode)
  }, [text])
  return <div className={className === undefined ? 'db-md' : `db-md ${className}`}>{content}</div>
}
