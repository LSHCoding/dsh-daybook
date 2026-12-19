// Markdown 编辑框（CodeMirror）在 jsdom 里的测试工具：取编辑框、读正文、模拟用户输入。
// jsdom 不执行浏览器的原生文本输入，输入走 CodeMirror 给 DOM 输入提供的处理器和默认事务（照 dsh-promptx 的测试写法）。

import { act } from '@testing-library/react'
import { EditorSelection, type Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/** 编辑框的编辑区（role="textbox" 的 .cm-content）所属的 EditorView。 */
export function editorViewOf(element: Element): EditorView {
  const view = EditorView.findFromDOM(element as HTMLElement)
  if (view === null) throw new Error('not a Markdown editor')
  return view
}

/** 编辑框里的正文。 */
export function editorText(element: Element): string {
  return editorViewOf(element).state.doc.toString()
}

/** 编辑框是否只读（浏览器里这时 contenteditable 是 false，打不进字）。 */
export function editorReadOnly(element: Element): boolean {
  return editorViewOf(element).state.readOnly
}

/**
 * 用户把正文整个换成 text（相当于 textarea 上的 fireEvent.change）。只读时什么都不做：浏览器里只读的编辑区收不到输入。
 */
export function replaceEditorText(element: Element, text: string): void {
  const view = editorViewOf(element)
  if (view.state.readOnly) return
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: EditorSelection.single(text.length),
      userEvent: 'input.type',
    })
  })
}

/** 在光标处逐字输入，经过输入处理器（中文输入转换、斜杠菜单都在这里接管）。 */
export function typeChars(view: EditorView, text: string): void {
  act(() => {
    for (const char of text) {
      const { from, to } = view.state.selection.main
      let transaction: Transaction | undefined
      const insert = (): Transaction => {
        transaction ??= view.state.update({
          changes: { from, to, insert: char },
          selection: EditorSelection.single(from + char.length),
          userEvent: view.compositionStarted ? 'input.type.compose' : 'input.type',
        })
        return transaction
      }
      if (!view.state.facet(EditorView.inputHandler).some(handler => handler(view, from, to, char, insert))) {
        view.dispatch(insert())
      }
    }
  })
}
