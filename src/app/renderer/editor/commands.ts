// 编辑框的文本变换：列表续行、缩进与反缩进。
// 改编自 dsh-promptx 的 src/app/renderer/editor/commands.ts（同一维护者，MIT），去掉了插入库条目（daybook 没有库）。
// 规则写成不依赖 CodeMirror 的纯函数，CodeMirror 命令只负责读出文档和主选区、把结果放进一个事务派发，
// 所以每个操作都是一步撤销。
//
// 约定：位置是 UTF-16 偏移（和 CodeMirror 一致），文档只含 LF 换行。返回的 changes 按原文档的位置写，
// 从前往后排、互不重叠，可以直接作为一个事务的 changes；selection 是修改之后的文档里的位置。

/** 文本选区：anchor 是起点，head 是光标所在的一端。 */
export interface TextSelection {
  anchor: number
  head: number
}

function isBlank(text: string): boolean {
  return !/\S/.test(text)
}

export interface TextChange {
  from: number
  to: number
  insert: string
}

export interface EditResult {
  changes: TextChange[]
  selection: TextSelection
}

/** 主选区。from 可以大于 to，按两端处理。 */
export interface SelectionRange {
  from: number
  to: number
}

/** 一级缩进固定是 4 个空格，不跟随制表符宽度，也不做制表符和空格的互转。 */
export const INDENT = '    '

/**
 * 列表行：缩进、列表符号（`-` `*` `+`，或 `1.` `1)`），然后至少一个空格或制表符，再是内容；符号加空白、没有内容的是空项。
 * 符号后面必须有空白：只有 `-`、`2.`、`2024.` 的行不是列表项，
 * 否则 Enter 会把这一行清掉而不换行，Tab 会缩进整行，Enter 就不再是「只换行」了。
 * 编号最多 9 位，和 CommonMark 一致，更长的数字后面跟点不算列表。
 */
const LIST_LINE = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(.*)$/

interface ListItem {
  indent: string
  /** 原样的列表符号，例如 `-`、`3.`、`10)`。 */
  marker: string
  /** 有序列表的编号和分隔符；无序列表时为 undefined。 */
  ordered: { number: string; delimiter: string } | undefined
  /** 符号后面的空白（至少一个空格或制表符），续行时原样带上。 */
  spacing: string
  content: string
}

function parseListLine(line: string): ListItem | null {
  const match = LIST_LINE.exec(line)
  if (match === null) return null
  const [, leading = '', marker = '', number, delimiter, spacing = '', content = ''] = match
  return {
    indent: leading,
    marker,
    ordered: number !== undefined && delimiter !== undefined ? { number, delimiter } : undefined,
    spacing,
    content,
  }
}

function nextMarker(item: ListItem): string {
  if (item.ordered === undefined) return item.marker
  const { number, delimiter } = item.ordered
  const next = String(Number(number) + 1)
  // `01.` 这样带前导零的编号保持原来的位数。
  return (number.startsWith('0') ? next.padStart(number.length, '0') : next) + delimiter
}

function lineStartAt(doc: string, pos: number): number {
  // pos 为 0 时 lastIndexOf 的起点会被当成 0，文档以换行开头时会找错行，单独处理。
  return pos === 0 ? 0 : doc.lastIndexOf('\n', pos - 1) + 1
}

function lineEndAt(doc: string, pos: number): number {
  const end = doc.indexOf('\n', pos)
  return end === -1 ? doc.length : end
}

function normalize(doc: string, sel: SelectionRange): { from: number; to: number } {
  const a = Math.min(Math.max(sel.from, 0), doc.length)
  const b = Math.min(Math.max(sel.to, 0), doc.length)
  return { from: Math.min(a, b), to: Math.max(a, b) }
}

function cursor(pos: number): TextSelection {
  return { anchor: pos, head: pos }
}

/**
 * 选区涉及的各行的行首位置。选区非空且结束点正好在某一行行首时，那一行不算。
 * 空选区就是光标所在的那一行。
 */
function touchedLineStarts(doc: string, from: number, to: number): number[] {
  const last = to > from && doc[to - 1] === '\n' ? to - 1 : to
  const starts = [lineStartAt(doc, from)]
  for (let newline = doc.indexOf('\n', from); newline !== -1 && newline < last; newline = doc.indexOf('\n', newline + 1)) {
    starts.push(newline + 1)
  }
  return starts
}

/**
 * Enter 的列表续行。只在空选区、光标在列表行的行尾时生效：
 * - 有内容的项：换行，新行带上同样的缩进和列表符号（有序列表编号加 1，分隔符不变）。
 * - 空项（列表符号加空白，没有内容）：去掉这一行的缩进和符号，结束列表，不换行。
 * 光标在列表项中间、有选区或不是列表行（包括符号后面没有空白的 `-`、`2.`）时返回 null，由调用方做普通换行。
 */
export function continueList(doc: string, sel: SelectionRange): EditResult | null {
  const { from, to } = normalize(doc, sel)
  if (from !== to) return null
  const lineEnd = lineEndAt(doc, from)
  if (from !== lineEnd) return null
  const lineStart = lineStartAt(doc, from)
  const item = parseListLine(doc.slice(lineStart, lineEnd))
  if (item === null) return null
  if (isBlank(item.content)) {
    return { changes: [{ from: lineStart, to: lineEnd, insert: '' }], selection: cursor(lineStart) }
  }
  const insert = `\n${item.indent}${nextMarker(item)}${item.spacing}`
  return { changes: [{ from, to: from, insert }], selection: cursor(from + insert.length) }
}

/**
 * Tab 缩进：
 * - 空选区、光标所在行是列表项：整行行首加 4 个空格，光标随之后移。
 * - 空选区、其他行：在光标处插入 4 个空格。
 * - 单行内的非空选区：用 4 个空格替换选区。
 * - 跨行的选区：涉及的每一行行首加 4 个空格，选区跟着扩展，仍然选中原来的内容。
 */
export function indent(doc: string, sel: SelectionRange): EditResult {
  const { from, to } = normalize(doc, sel)
  const newline = doc.indexOf('\n', from)
  if (newline === -1 || newline >= to) {
    if (from === to) {
      const lineStart = lineStartAt(doc, from)
      if (parseListLine(doc.slice(lineStart, lineEndAt(doc, from))) !== null) {
        return { changes: [{ from: lineStart, to: lineStart, insert: INDENT }], selection: cursor(from + INDENT.length) }
      }
    }
    return { changes: [{ from, to, insert: INDENT }], selection: cursor(from + INDENT.length) }
  }

  const starts = touchedLineStarts(doc, from, to)
  return {
    changes: starts.map(start => ({ from: start, to: start, insert: INDENT })),
    // 第一行的行首在选区起点之前（或正好在起点），起点跟着后移；其余各行的行首都在选区里面。
    selection: { anchor: from + INDENT.length, head: to + INDENT.length * starts.length },
  }
}

/**
 * Tab 该不该缩进（daybook 加的，promptx 没有）：选区跨行，或者选区所在的行是列表项时才缩进；普通文字行上返回 false，
 * 按键交还浏览器，焦点移到下一个控件。promptx 的编辑框占满整个窗口，Tab 一直缩进没问题；daybook 的编辑框嵌在
 * 「记一条」对话框、行内编辑和快速记录小窗里，一直吞 Tab 会把键盘用户困在框里，够不着保存、取消按钮（WCAG 2.1.2）。
 * 代码块里的行由调用方按语法树另外判断（这里只看文本）。
 */
export function tabIndents(doc: string, sel: SelectionRange): boolean {
  const { from, to } = normalize(doc, sel)
  const starts = touchedLineStarts(doc, from, to)
  if (starts.length > 1) return true
  const start = starts[0] ?? 0
  return parseListLine(doc.slice(start, lineEndAt(doc, start))) !== null
}

/**
 * Shift+Tab 反缩进：涉及的每一行（空选区时是光标所在行）去掉行首最多 4 个空格或 1 个制表符。
 * 没有可去的缩进时返回 null；daybook 里调用方这时把按键交还浏览器（Shift+Tab 移到上一个控件，见 tabIndents）。
 * 选区端点落在被删掉的缩进里时移到行首。
 */
export function outdent(doc: string, sel: SelectionRange): EditResult | null {
  const { from, to } = normalize(doc, sel)
  const changes: TextChange[] = []
  for (const start of touchedLineStarts(doc, from, to)) {
    let width = 0
    if (doc[start] === '\t') {
      width = 1
    } else {
      while (width < INDENT.length && doc[start + width] === ' ') width++
    }
    if (width > 0) changes.push({ from: start, to: start + width, insert: '' })
  }
  if (changes.length === 0) return null

  const map = (pos: number): number => {
    let removed = 0
    for (const change of changes) {
      if (pos <= change.from) break
      if (pos < change.to) return change.from - removed
      removed += change.to - change.from
    }
    return pos - removed
  }
  return { changes, selection: { anchor: map(from), head: map(to) } }
}
