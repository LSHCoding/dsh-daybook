// Markdown 编辑框（V0.1.5）：CodeMirror 6，带实时预览（光标所在行显示原始符号，其余显示成格式）、#标签、行首斜杠菜单、
// 列表续行、Tab 缩进（只在列表项、跨行选区、代码块里；普通文字行上 Tab 照常移焦点）、⌘B 加粗，和中文输入法相关的处理（组字中不续行、不缩进、不弹菜单；·· → ``、¥¥ → $$）。
// 保存的永远是 Markdown 原文，这个组件只管编辑和显示；只读显示用 MarkdownView。
//
// 用法（受控）：value / onChange 和 textarea 一样。保存快捷键（⌘↩）、Esc 不在这里处理：编辑框不吃这两个键，
// 调用方在 onKeyDown（冒泡到外层 div 的 React 事件）或窗口级按键处理里按现有快捷键体系处理，处理前先看 event.defaultPrevented
// 和 isComposingKey（组字中的 Enter、Esc 交给输入法；斜杠菜单开着时 Esc 先关菜单，会 preventDefault）。
// 任务说明、笔记等以后的地方直接复用：placeholder、minLines / maxLines 控制大小，attributes 放 aria-invalid 之类的属性。

import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement, type Ref } from 'react'
import { ChangeSet, EditorSelection, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { createEditorController, type EditorController } from '../editor/controller.ts'
import { boldKeymap } from '../editor/keymap.ts'
import { livePreview } from '../editor/live-preview.ts'
import { markdownSourceHighlighting } from '../editor/markdown-highlighting.ts'
import { slashMenu, slashMenuOpen } from '../editor/slash-menu.ts'
import { useLocale } from '../i18n.ts'

export interface MarkdownEditorHandle {
  /** 聚焦，选区不变。 */
  focus(): void
  /** 聚焦并把光标放到末尾（呼出小窗、关掉选择器回到输入区时接着写）。 */
  focusEnd(): void
  /**
   * 内容实际占的高度（像素，含自动换行，不含编辑区上下的空白）：从第一行的顶到最后一行的底。
   * 量不出来（jsdom 没有排版、还没挂载）时是 0，调用方按换行符数估算。
   */
  contentHeight(): number
  /** 挂载后的 EditorView（测试、量尺寸用）；没挂载时为 null。 */
  readonly view: EditorView | null
}

export interface MarkdownEditorProps {
  value: string
  onChange: (value: string) => void
  /** 编辑区的无障碍名称。 */
  ariaLabel: string
  /** 空时的占位；不给时没有占位（调用方可以自己在外面画）。 */
  placeholder?: string
  /** 挂载时聚焦，光标在末尾。 */
  autoFocus?: boolean
  readOnly?: boolean
  onBlur?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
  /** 最少显示几行（按正文行高 22 算）；不给时按内容，或者由 className 给外框定高（编辑框会撑满外框）。 */
  minLines?: number
  /** 最多显示几行，超出在框里滚动；不给时随内容一直长高。 */
  maxLines?: number
  /** 加在最外层 div 上，调用方用它定外框（描边、内边距）。 */
  className?: string
  /** 编辑区（contenteditable）上的其他属性：aria-invalid、aria-describedby、aria-keyshortcuts、data-autofocus 等。 */
  attributes?: Readonly<Record<string, string>>
  /** 行首斜杠菜单开了或关了（快速记录小窗用它临时拉高窗口，给菜单腾地方）。 */
  onSlashMenuChange?: (open: boolean) => void
  /** 平台（darwin、win32、linux）：决定 ⌘B 还是 Ctrl+B、Windows / Linux 上的 Ctrl+Y 重做。只在创建时读一次。 */
  platform?: string
}

const NO_ATTRIBUTES: Readonly<Record<string, string>> = {}

function defaultPlatform(): string {
  return document.documentElement.getAttribute('data-platform') ?? ''
}

/** 组字中外面改过的 value，等组字结束再合进编辑框。 */
interface PendingExternal {
  /** 外面最新的值。 */
  value: string
  /** 第一次发现外面改了时编辑框里的原文：外面的改动按它算。 */
  base: string
  /** 从那以后编辑框里自己（组字）的改动。 */
  local: ChangeSet
}

/** from 到 to 的改动：去掉共同的开头和结尾，中间整段替换。 */
function diffChanges(from: string, to: string): ChangeSet {
  const max = Math.min(from.length, to.length)
  let start = 0
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++
  let end = 0
  while (end < max - start && from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)) end++
  return ChangeSet.of({ from: start, to: from.length - end, insert: to.slice(start, to.length - end) }, from.length)
}

/**
 * 组字结束后把外面的新值合进编辑框：外面的改动映射过编辑框自己的改动，同一位置外面插入的放在前面
 * （晚到的草稿合并在用户输入的前面）。不进撤销记录：撤销不该把合并进来的草稿撤掉。合完由 onUpdate 回报全文。
 */
function settleExternal(editor: EditorController, pending: { current: PendingExternal | null }): void {
  const waiting = pending.current
  if (waiting === null || editor.view?.composing === true) return
  pending.current = null
  const changes = diffChanges(waiting.base, waiting.value).map(waiting.local, true)
  editor.dispatch({ changes, annotations: Transaction.addToHistory.of(false) })
}

export const MarkdownEditor = forwardRef(function MarkdownEditor(props: MarkdownEditorProps, ref: Ref<MarkdownEditorHandle>): ReactElement {
  const { value, ariaLabel, placeholder = '', autoFocus = false, readOnly = false, minLines, maxLines, className, attributes = NO_ATTRIBUTES } = props
  const locale = useLocale()
  const host = useRef<HTMLDivElement>(null)
  // 回调和语言放进 ref：编辑框只建一次，里面的监听读最新的值，不用随渲染重建。
  const latest = useRef({ props, locale })
  useLayoutEffect(() => {
    latest.current = { props, locale }
  })
  // 组字中外面改了 value（见下面「外面改了 value」那段）：先记下来，组字结束后再合进编辑框。
  const pending = useRef<PendingExternal | null>(null)
  // 组字结束后把 pending 合进编辑框；挂载后才有内容，在挂载的 effect 里设。
  const settleSoon = useRef<() => void>(() => {})
  const [editor] = useState<EditorController>(() => {
    const platform = props.platform ?? defaultPlatform()
    let menuOpen = false
    const created = createEditorController({
      platform,
      placeholder,
      ariaLabel,
      extensions: [
        markdownSourceHighlighting,
        livePreview,
        slashMenu(() => latest.current.locale),
        boldKeymap(platform),
        EditorView.updateListener.of((update) => {
          const open = slashMenuOpen(update.state)
          if (open !== menuOpen) {
            menuOpen = open
            latest.current.props.onSlashMenuChange?.(open)
          }
          const waiting = pending.current
          if (waiting === null || !update.docChanged) return
          // 记下外面改了以后编辑框自己的改动，合并时把外面的改动映射过来。长度对不上（不该发生）就只保留外面的值。
          waiting.local = waiting.local.newLength === update.changes.length
            ? waiting.local.compose(update.changes)
            : ChangeSet.empty(waiting.base.length)
          if (!update.view.composing) settleSoon.current()
        }),
        EditorView.domEventObservers({
          compositionend() {
            settleSoon.current()
          },
        }),
      ],
    })
    created.load(value, null)
    return created
  })

  useLayoutEffect(() => {
    const element = host.current
    if (element === null) return undefined
    editor.mount(element)
    const stop = editor.onUpdate((update) => {
      if (!update.docChanged) return
      // 外面的新值还没合进来：先不回报，否则组字中的每一次改动都会用编辑框的旧内容盖掉外面刚合并好的草稿（红线 1）。
      if (pending.current !== null) return
      const text = editor.getText()
      // 外面刚用 load 换进来的内容不再回报：value 本来就是它。
      if (text !== latest.current.props.value) latest.current.props.onChange(text)
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    settleSoon.current = () => {
      // compositionend 时 view.composing 可能还是 true，等 Chromium 把落字刷进 EditorState 再合（和斜杠菜单一样）。
      // 在 updateListener 里也不能直接派发事务。
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        settleExternal(editor, pending)
      }, 0)
    }
    return () => {
      if (timer !== null) clearTimeout(timer)
      settleSoon.current = () => {}
      stop()
      editor.unmount()
    }
  }, [editor])

  // 外面改了 value（保存后清空、恢复草稿、合并晚到的草稿）：整篇换掉，光标放末尾。
  // 组字中不换：输入法正管着那段文字，换掉会丢字。这时记下外面的新值（pending），组字期间不再回报 onChange，
  // 组字结束后把「外面相对组字前原文的改动」映射过组字产生的改动，一起合进编辑框，两边的字都不丢
  // （快速记录小窗：呼出后晚到的草稿合并在用户正在组字的内容前面，见 capture/controller.ts 的 mergeLateDraft）。
  // 上一次渲染时的 value：组字中只有 value 真的变了才算外面改了（编辑框比 value 新只是外面还没跟上，不能当成外面的改动）。
  const seenValue = useRef(value)
  useLayoutEffect(() => {
    const changed = value !== seenValue.current
    seenValue.current = value
    const text = editor.getText()
    const waiting = pending.current
    if (editor.view?.composing === true) {
      // 组字中外面又改了一次：新值是在上一次外面的值上改的（这期间没有回报 onChange），仍然按最初的原文算改动。
      if (waiting !== null) waiting.value = value
      else if (changed && value !== text) pending.current = { value, base: text, local: ChangeSet.empty(text.length) }
      return
    }
    if (waiting !== null) {
      waiting.value = value
      // 合并后经 onChange 回报合好的全文，外面下一次渲染就对齐了，不再整篇换掉。
      settleExternal(editor, pending)
      return
    }
    if (value === text) return
    editor.load(value, null)
  })

  // 只读期间焦点在不在编辑框里：只读结束时，焦点要是掉到了 body（没被用户挪去别的控件），放回编辑框。
  // 编辑区只读时带 tabindex="-1"（editor/controller.ts），Chromium 照理不会再把焦点挪走；这里兜底，
  // 保证快速记录小窗保存失败、退出只读后用户能直接接着改（原来的 textarea 只读时一直留着焦点）。
  const focusedWhileReadOnly = useRef(false)
  useLayoutEffect(() => {
    if (readOnly) {
      focusedWhileReadOnly.current = editor.hasFocus()
      editor.setEditable(false)
      return
    }
    editor.setEditable(true)
    if (!focusedWhileReadOnly.current) return
    focusedWhileReadOnly.current = false
    const active = document.activeElement
    if (active === null || active === document.body) editor.focus()
  }, [editor, readOnly])

  useLayoutEffect(() => {
    editor.setLabels({ placeholder, ariaLabel })
  }, [editor, placeholder, ariaLabel])

  useLayoutEffect(() => {
    editor.setAttributes(attributes)
  }, [editor, attributes])

  // 只在挂载时聚焦一次（之后 autoFocus 变了也不抢焦点）。
  const initialFocus = useRef(autoFocus)
  useLayoutEffect(() => {
    if (initialFocus.current) editor.focus()
  }, [editor])

  useImperativeHandle(ref, () => ({
    focus() {
      editor.focus()
    },
    focusEnd() {
      const end = editor.getText().length
      editor.dispatch({ selection: EditorSelection.single(end), scrollIntoView: true })
      editor.focus()
    },
    contentHeight() {
      const content = editor.view?.contentDOM
      const first = content?.firstElementChild
      const last = content?.lastElementChild
      if (first == null || last == null) return 0
      return Math.max(0, last.getBoundingClientRect().bottom - first.getBoundingClientRect().top)
    },
    get view() {
      return editor.view
    },
  }), [editor])

  // 行数交给 CSS 变量（styles/editor.css 按正文行高换算），字号、行高改了不用动这里。
  const style: Record<string, string | number> = {}
  if (minLines !== undefined) style['--db-mde-min-lines'] = minLines
  if (maxLines !== undefined) style['--db-mde-max-lines'] = maxLines

  return (
    <div
      ref={host}
      className={className === undefined ? 'db-mde' : `db-mde ${className}`}
      data-min-lines={minLines === undefined ? undefined : ''}
      data-max-lines={maxLines === undefined ? undefined : ''}
      style={style}
      onKeyDown={(event) => {
        latest.current.props.onKeyDown?.(event)
      }}
      onBlur={(event: FocusEvent<HTMLDivElement>) => {
        // 焦点还在编辑框里（例如点了斜杠菜单）不算离开。
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        latest.current.props.onBlur?.()
      }}
    />
  )
})
