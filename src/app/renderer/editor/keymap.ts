// 编辑框的按键绑定：Enter 续行、Shift+Enter 普通换行、Tab / Shift+Tab 缩进、⌘B 加粗，撤销重做，以及 CodeMirror 的默认编辑键。
// 规则本身在 commands.ts，这里只负责把结果作为一个事务派发。
// 改编自 dsh-promptx 的 src/app/renderer/editor/keymap.ts（同一维护者，MIT），输入法组字的处理原样保留。

import { EditorSelection, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, type Command, type KeyBinding } from '@codemirror/view'
import { defaultKeymap, isolateHistory, redo, undo } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { isComposingKey } from '../appearance.ts'
import { continueList, indent, outdent, tabIndents, type EditResult } from './commands.ts'

/**
 * 最近一次 keydown 是不是输入法组字中的按键。CodeMirror 只在组字已经产生改动后才忽略按键，
 * 组字刚开始的那一下（Chromium 报 keyCode 229）和 Safari 先报 compositionend 再报 Enter 的情况还会跑到按键绑定里，
 * 所以由事件观察者先记下来，命令里再判断一次。
 */
const composingKey = new WeakMap<EditorView, boolean>()

const composingObserver = EditorView.domEventObservers({
  keydown(event, view) {
    composingKey.set(view, isComposingKey(event))
  },
})

/** 组字期间所有自动行为（续行、缩进、加粗、斜杠菜单）都不触发，按键交还给输入法。 */
export function isComposing(view: EditorView): boolean {
  return view.composing || view.compositionStarted || composingKey.get(view) === true
}

function dispatchEdit(view: EditorView, result: EditResult): void {
  view.dispatch({
    changes: result.changes,
    selection: EditorSelection.single(result.selection.anchor, result.selection.head),
    userEvent: 'input',
    scrollIntoView: true,
    // 和前后连续打的字都分开：按一次撤销正好回到按键之前，之后打的字也不会和这一步合并。
    annotations: isolateHistory.of('full'),
  })
}

function mainSelection(view: EditorView): { from: number; to: number } {
  const { anchor, head } = view.state.selection.main
  return { from: anchor, to: head }
}

/** 普通换行：只插入一个换行，不带缩进和列表符号。 */
export const insertPlainNewline: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  view.dispatch(view.state.replaceSelection('\n'), {
    userEvent: 'input',
    scrollIntoView: true,
    annotations: isolateHistory.of('full'),
  })
  return true
}

/** Enter：在列表项行尾续行或结束列表，其余情况普通换行。任何情况下都不保存、不提交（保存是 ⌘↩，由调用方处理）。 */
export const enterCommand: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  const result = continueList(view.state.doc.toString(), mainSelection(view))
  if (result === null) return insertPlainNewline(view)
  dispatchEdit(view, result)
  return true
}

/** ⌘]：缩进，任何行都缩。 */
export const indentCommand: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  dispatchEdit(view, indent(view.state.doc.toString(), mainSelection(view)))
  return true
}

/** ⌘[：反缩进。没有可去的缩进时什么都不改。 */
export const outdentCommand: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  const result = outdent(view.state.doc.toString(), mainSelection(view))
  if (result !== null) dispatchEdit(view, result)
  return true
}

/** 光标（选区起点）在围栏代码块或缩进代码块里：写代码时 Tab 照常缩进。 */
function inCode(view: EditorView): boolean {
  const node = syntaxTree(view.state).resolveInner(view.state.selection.main.from, -1)
  for (let at: typeof node | null = node; at !== null; at = at.parent) {
    if (at.name === 'FencedCode' || at.name === 'CodeBlock') return true
  }
  return false
}

/**
 * Tab：列表项、跨行选区、代码块里缩进；普通文字行上不处理，焦点照常移到下一个控件（commands.ts 的 tabIndents 写了为什么）。
 * 只读时也不处理：promptx 只读时吞掉 Tab 是为了焦点不离开整窗的编辑框，daybook 里反而要让键盘用户能移出去。
 */
export const tabCommand: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  if (!tabIndents(view.state.doc.toString(), mainSelection(view)) && !inCode(view)) return false
  return indentCommand(view)
}

/** Shift+Tab：有可去的缩进时反缩进，没有时不处理，焦点移到上一个控件。 */
export const shiftTabCommand: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false
  const result = outdent(view.state.doc.toString(), mainSelection(view))
  if (result === null) return false
  dispatchEdit(view, result)
  return true
}

const BOLD_MARK = '**'

function selectedBold(state: EditorState, from: number, to: number): { from: number; to: number } | null {
  const width = BOLD_MARK.length
  if (from === to) {
    // 空标记对还不是 Markdown 粗体，但再次按键可以把它收回。
    return from >= width && state.sliceDoc(from - width, to + width) === BOLD_MARK.repeat(2)
      ? { from: from - width, to: to + width }
      : null
  }

  // 用语法树确认是同一对标记，避免误拆相邻的两段粗体。
  const node = syntaxTree(state).cursorAt(from, 1)
  do {
    const whole = node.from === from && node.to === to
    const body = node.from + width === from && node.to - width === to
    if (node.name === 'StrongEmphasis' && (whole || body)) return { from: node.from, to: node.to }
  } while (node.parent())
  return null
}

const toggleBold: Command = (view) => {
  if (isComposing(view) || view.state.readOnly) return false

  const range = view.state.selection.main
  let { from, to } = range
  if (!range.empty) {
    // 首尾空白放在标记外，否则 Markdown 可能不把标记识别成粗体。
    const text = view.state.sliceDoc(from, to)
    const trimmedStart = text.trimStart()
    from += text.length - trimmedStart.length
    to = from + trimmedStart.trimEnd().length
    if (from === to) return true
  }

  const width = BOLD_MARK.length
  const bold = selectedBold(view.state, from, to)
  const changes = bold !== null
    ? [{ from: bold.from, to: bold.from + width, insert: '' }, { from: bold.to - width, to: bold.to, insert: '' }]
    : [{ from, to: from, insert: BOLD_MARK }, { from: to, to, insert: BOLD_MARK }]
  const start = bold === null ? from + width : bold.from
  const end = bold === null ? to + width : bold.to - 2 * width
  const selection = range.anchor <= range.head ? { anchor: start, head: end } : { anchor: end, head: start }
  dispatchEdit(view, { changes, selection })
  return true
}

export function boldKeymap(platform: string): Extension {
  return keymap.of([{ key: platform === 'darwin' ? 'Cmd-b' : 'Ctrl-b', run: toggleBold }])
}

/**
 * 不用 CodeMirror 默认按键表里的这些键：Enter 由上面的命令处理（默认的 Enter 会带上缩进）；
 * Mod-Enter 是保存（快速记录小窗、「记一条」、行内编辑都在外层处理），Escape 是隐藏小窗、关对话框或放弃编辑，
 * 编辑框吃掉它们（preventDefault）外层就收不到了；Mod-[ / Mod-] 默认按 2 个空格缩进，换成和 Tab 相同。
 */
const OVERRIDDEN_KEYS = new Set(['Enter', 'Mod-Enter', 'Escape', 'Mod-[', 'Mod-]'])

export function editorKeymap(platform: string): Extension {
  const own: KeyBinding[] = [
    { key: 'Enter', run: enterCommand },
    { key: 'Shift-Enter', run: insertPlainNewline },
    { key: 'Tab', run: tabCommand, shift: shiftTabCommand },
    // ⌘] / ⌘[ 和 Tab、Shift+Tab 相同。主窗口日历的 ⌘[ ⌘] 翻页在焦点在文本里时本来就不响应。
    { key: 'Mod-]', run: indentCommand },
    { key: 'Mod-[', run: outdentCommand },
    { key: 'Mod-z', run: undo, preventDefault: true },
    { key: 'Mod-Shift-z', run: redo, preventDefault: true },
  ]
  // Windows、Linux 上另支持 Ctrl+Y 重做；macOS 上 ⌃Y 不是重做。
  if (platform !== 'darwin') own.push({ key: 'Ctrl-y', run: redo, preventDefault: true })
  const defaults = defaultKeymap.filter(binding => binding.key === undefined || !OVERRIDDEN_KEYS.has(binding.key))
  return [composingObserver, keymap.of([...own, ...defaults])]
}

/**
 * 粘贴只取纯文本。CodeMirror 自己也读 text/plain，这里显式接管是为了只读时（例如保存中）连粘贴一起拦下，
 * 以及剪贴板里只有图片或 HTML 时什么都不插入。
 */
export const plainTextPaste = EditorView.domEventHandlers({
  paste(event, view) {
    if (view.state.readOnly) return true
    const text = event.clipboardData?.getData('text/plain') ?? ''
    if (text !== '') {
      view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.paste', scrollIntoView: true })
    }
    return true
  },
})
