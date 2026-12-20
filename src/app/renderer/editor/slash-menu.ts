// 行首斜杠菜单：在行首输入 / 或 、（中文输入法下的斜杠键）弹出，插入一到三级标题、代码块、引用，可以接着打缩写筛选。
// 改编自 dsh-promptx 的 src/app/renderer/editor/slash-menu.ts（同一维护者，MIT），去掉了 promptx 的「自定义标签」（XML 标签）一项；
// 输入法组字的处理原样保留：组字中不弹出、不筛选、不插入，compositionend 之后只按正式上屏的文字更新。

import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Prec, StateEffect, StateField, Text, type EditorState, type Extension, type Transaction } from '@codemirror/state'
import { EditorView, ViewPlugin, keymap, showTooltip, type TooltipView, type ViewUpdate } from '@codemirror/view'
import type { Locale } from '../../../shared/i18n/index.ts'
import { tUi, type UiKey } from '../../../shared/i18n/ui.ts'
import { isComposing } from './keymap.ts'

const FENCE = '```'
// 16 × 16 线条图标的路径（笔画 1.3、圆头，照 promptx 工具栏的图标）。菜单直接用 DOM 搭建，路径单独放在这里。
const HEADING_ICON = 'M2.75 4v8M7.25 4v8M2.75 8h4.5'
const COMMANDS = [
  { alias: 'h1', label: 'slash.heading1', icon: HEADING_ICON + 'M10.25 5.75 12 4.25V12', before: '# ', after: '' },
  { alias: 'h2', label: 'slash.heading2', icon: HEADING_ICON + 'M10.1 5.6a1.75 1.75 0 0 1 3.5.35c0 .55-.25 1-.75 1.55L10 12h3.75', before: '## ', after: '' },
  { alias: 'h3', label: 'slash.heading3', icon: HEADING_ICON + 'M10.25 4.25h3.25L11.6 6.9c1.25-.1 2.15.75 2.15 2.3 0 1.6-1.05 2.8-2.4 2.8-.6 0-1.1-.2-1.5-.55', before: '### ', after: '' },
  { alias: 'code', label: 'slash.code', icon: 'M5.75 3.25c-1 0-1.6.5-1.6 1.4v1.7c0 .8-.45 1.4-1.4 1.65.95.25 1.4.85 1.4 1.65v1.7c0 .9.6 1.4 1.6 1.4M10.25 3.25c1 0 1.6.5 1.6 1.4v1.7c0 .8.45 1.4 1.4 1.65-.95.25-1.4.85-1.4 1.65v1.7c0 .9-.6 1.4-1.6 1.4', before: FENCE + '\n', after: '\n' + FENCE },
  { alias: 'quote', label: 'slash.quote', icon: 'M3.25 3.75v8.5M6.25 5.25h6.5M6.25 8h6.5M6.25 10.75h4.5', before: '> ', after: '' },
] as const
type SlashCommand = typeof COMMANDS[number]
const SVG_NS = 'http://www.w3.org/2000/svg'

interface Menu {
  from: number
  to: number
  matches: readonly SlashCommand[]
  selected: SlashCommand | null
}

const MAX_ALIAS_LENGTH = Math.max(...COMMANDS.map(command => command.alias.length))
const OPTION_ID = 'db-slash-option-'
const LIST_ID = 'db-slash-options'
const setMenu = StateEffect.define<Menu | null>()

function isTrigger(text: string): boolean {
  return text === '/' || text === '、'
}

function isEditable(state: EditorState): boolean {
  return !state.readOnly && state.facet(EditorView.editable)
}

function canStart(state: EditorState): boolean {
  const { main, ranges } = state.selection
  if (!main.empty || ranges.length !== 1 || main.from !== state.doc.lineAt(main.from).from || !isEditable(state)) return false
  // 用当前位置之前的节点判断未闭合围栏最后一行，也保留其后的普通行。
  const cursor = syntaxTree(state).cursorAt(main.from, -1)
  do {
    if (cursor.name === 'FencedCode' || cursor.name === 'CodeBlock') return false
  } while (cursor.parent())
  return true
}

function filterMenu(state: EditorState, from: number): Menu | null {
  const { main, ranges } = state.selection
  const to = main.head
  if (!main.empty || ranges.length !== 1 || to <= from || to - from > MAX_ALIAS_LENGTH + 1) return null
  const text = state.sliceDoc(from, to)
  if (!isTrigger(text.charAt(0))) return null
  const prefix = text.slice(1).toLowerCase()
  const matches = COMMANDS.filter(command => command.alias.startsWith(prefix))
  return matches.length === 0 ? null : { from, to, matches, selected: matches.length === 1 ? matches[0] ?? null : null }
}

function triggerInput(transaction: Transaction): boolean {
  const from = transaction.startState.selection.main.from
  return transaction.newSelection.main.head === from + 1
    && transaction.newDoc.length === transaction.startState.doc.length + 1
    && isTrigger(transaction.newDoc.sliceString(from, from + 1))
    && canStart(transaction.startState)
    && transaction.newDoc.replace(from, from + 1, Text.empty).eq(transaction.startState.doc)
}

const menuState = StateField.define<Menu | null>({
  create: () => null,
  update(menu, transaction) {
    if (!isEditable(transaction.state)) return null
    for (const effect of transaction.effects) {
      if (effect.is(setMenu)) return effect.value
    }
    // 候选文字上屏前保持原菜单，compositionend 后只用正式提交的文本更新。
    if (transaction.isUserEvent('input.type.compose')) return menu
    if (!transaction.docChanged) {
      if (menu === null || !transaction.selection) return menu
      const selection = transaction.newSelection.main
      return selection.empty && selection.head === menu.to ? menu : null
    }
    if (menu === null) {
      return transaction.isUserEvent('input.type') && triggerInput(transaction)
        ? filterMenu(transaction.state, transaction.startState.selection.main.from)
        : null
    }
    if (!transaction.isUserEvent('input.type') && !transaction.isUserEvent('delete')) return null
    const affected: Array<{ from: number; to: number }> = []
    transaction.changes.iterChangedRanges((from, to) => {
      affected.push({ from, to })
    })
    return affected.every(range => range.from >= menu.from && range.to <= menu.to)
      ? filterMenu(transaction.state, menu.from)
      : null
  },
})

/** 菜单是否开着。快速记录小窗据此临时把窗口拉高，给菜单腾地方（capture/CaptureApp.tsx）。 */
export function slashMenuOpen(state: EditorState): boolean {
  return state.field(menuState, false) != null
}

/** 收起菜单（Esc、失去焦点）。内容修改交给明确的插入操作。 */
export function dismissSlashMenu(view: EditorView | null): boolean {
  if (view === null) return false
  const menu = view.state.field(menuState, false)
  if (menu == null) return false
  view.dispatch({ effects: setMenu.of(null) })
  return true
}

const compositionPlugin = ViewPlugin.fromClass(class {
  private startState: EditorState | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly view: EditorView) {
    view.dom.addEventListener('focusout', this.focusout)
  }

  start(): void {
    this.cancel()
    const { state } = this.view
    if (state.field(menuState) !== null || canStart(state)) this.startState = state
  }

  end(text: string): void {
    const start = this.startState
    if (start === null) return
    // 和文字转换一样，等 Chromium 把落字刷新进 EditorState，再读取正式文本和光标。
    this.timer = setTimeout(() => {
      this.cancel()
      const { state } = this.view
      if (this.view.compositionStarted || !isEditable(state)) return
      const menu = start.field(menuState)
      const at = start.selection.main.head
      const caret = state.selection.main
      const committed = caret.empty && caret.head === at + text.length
        && state.doc.eq(start.doc.replace(at, at, state.toText(text)))
      const from = menu?.from ?? at
      const next = committed && (menu !== null || isTrigger(text)) ? filterMenu(state, from) : null
      if (state.field(menuState) !== next) this.view.dispatch({ effects: setMenu.of(next) })
    }, 0)
  }

  update(update: ViewUpdate): void {
    if (this.startState !== null && update.transactions.some(transaction =>
      transaction.effects.some(effect => effect.is(setMenu))
      || (transaction.docChanged && !transaction.isUserEvent('input.type')))) this.cancel()
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.startState = null
  }

  private readonly focusout = (event: FocusEvent): void => {
    if (event.relatedTarget instanceof Node && this.view.dom.contains(event.relatedTarget)) return
    this.cancel()
    // 编辑器重新配置时也可能移除输入框，此时不能在 view.update 内再派发事务。
    queueMicrotask(() => {
      if (this.view.dom.isConnected && !this.view.dom.contains(this.view.root.activeElement)) dismissSlashMenu(this.view)
    })
  }

  destroy(): void {
    this.cancel()
    this.view.dom.removeEventListener('focusout', this.focusout)
  }
}, {
  eventObservers: {
    compositionstart() {
      this.start()
    },
    compositionend(event) {
      this.end(event.data)
    },
  },
})

function insert(view: EditorView, menu: Menu, before: string, after: string): void {
  const line = view.state.doc.lineAt(menu.to)
  const suffix = after !== '' && menu.to < line.to ? '\n' : ''
  view.dispatch({
    changes: { from: menu.from, to: menu.to, insert: before + after + suffix },
    selection: { anchor: menu.from + before.length },
    effects: setMenu.of(null),
    annotations: isolateHistory.of('full'),
    userEvent: 'input',
    scrollIntoView: true,
  })
  // CodeMirror 默认重做把光标映射到替换末尾，显式记录选区让重做回到块内。
  view.dispatch({ selection: view.state.selection, userEvent: 'select' })
  view.focus()
}

function pick(view: EditorView, command: SlashCommand): void {
  const menu = view.state.field(menuState)
  // 键盘入口已检查当前按键。点击只看活动组字，避免上一个组字按键阻止菜单点击。
  if (menu === null || view.compositionStarted || !isEditable(view.state)) return
  insert(view, menu, command.before, command.after)
}

function move(view: EditorView, direction: number): boolean {
  const menu = view.state.field(menuState)
  if (menu === null || isComposing(view)) return false
  const current = menu.selected === null ? (direction > 0 ? -1 : 0) : menu.matches.indexOf(menu.selected)
  const selected = menu.matches[(current + direction + menu.matches.length) % menu.matches.length]
  view.dispatch({ effects: setMenu.of({ ...menu, selected: selected ?? null }) })
  return true
}

/** 悬停即选中：菜单里只有一种选中态，Enter 和点击都作用在它上面。 */
function hover(view: EditorView, command: SlashCommand): void {
  const menu = view.state.field(menuState)
  if (menu === null || menu.selected === command || view.compositionStarted) return
  view.dispatch({ effects: setMenu.of({ ...menu, selected: command }) })
}

function sameCommands(a: readonly SlashCommand[], b: readonly SlashCommand[]): boolean {
  return a.length === b.length && a.every((command, index) => command === b[index])
}

const menuKeymap = Prec.high(keymap.of([
  { key: 'ArrowDown', run: view => move(view, 1) },
  { key: 'ArrowUp', run: view => move(view, -1) },
  { key: 'Enter', run: (view) => {
    const menu = view.state.field(menuState)
    if (menu === null || isComposing(view)) return false
    if (menu.selected !== null) pick(view, menu.selected)
    return true
  } },
  { key: 'Escape', run: view => !isComposing(view) && dismissSlashMenu(view) },
]))

/** 菜单顶边在窗口以外（top < 0）时把它夹回 0：上沿和标题被裁掉比盖住一点当前行更糟。 */
export function keepInWindow(dom: HTMLElement): void {
  const { top } = dom.getBoundingClientRect()
  if (top < 0) dom.style.top = `${(Number.parseFloat(dom.style.top) || 0) - top}px`
}

function menuTooltip(view: EditorView, t: (key: UiKey) => string): TooltipView {
  const document = view.dom.ownerDocument
  const dom = document.createElement('div')
  // 筛选时 CodeMirror 先建好新浮层、再移除旧的。编辑框里已经有菜单就是重建，不再播放打开动画。
  dom.className = view.dom.querySelector('.db-slash-menu') === null ? 'db-slash-menu db-slash-enter' : 'db-slash-menu'

  function text<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, content: string): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag)
    element.className = className
    element.textContent = content
    return element
  }

  function icon(path: string): HTMLSpanElement {
    const tile = text('span', 'db-slash-icon', '')
    tile.setAttribute('aria-hidden', 'true')
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', 'db-slash-svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('width', '16')
    svg.setAttribute('height', '16')
    svg.setAttribute('focusable', 'false')
    const shape = document.createElementNS(SVG_NS, 'path')
    shape.setAttribute('d', path)
    shape.setAttribute('fill', 'none')
    shape.setAttribute('stroke', 'currentColor')
    shape.setAttribute('stroke-width', '1.3')
    shape.setAttribute('stroke-linecap', 'round')
    shape.setAttribute('stroke-linejoin', 'round')
    svg.append(shape)
    tile.append(svg)
    return tile
  }

  function hint(keys: readonly string[], label: string): HTMLSpanElement {
    const element = document.createElement('span')
    for (const key of keys) element.append(text('kbd', 'db-slash-key', key))
    element.append(label)
    return element
  }

  let options = new Map<SlashCommand, HTMLButtonElement>()
  // 指针真的移动过才跟随悬停：菜单刚好弹在静止的指针下面时，不替用户预选，免得 Enter 插入没选过的命令。
  let pointer: { x: number; y: number } | null = null

  function renderList(menu: Menu): void {
    const list = document.createElement('div')
    list.className = 'db-slash-options'
    list.id = LIST_ID
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', t('slash.title'))
    options = new Map()
    for (const command of menu.matches) {
      const option = document.createElement('button')
      option.type = 'button'
      option.tabIndex = -1
      option.className = 'db-slash-option'
      option.id = OPTION_ID + command.alias
      option.setAttribute('role', 'option')
      option.setAttribute('aria-selected', String(menu.selected === command))
      option.append(icon(command.icon), text('span', 'db-slash-label', t(command.label)), text('kbd', 'db-slash-alias', command.alias))
      option.addEventListener('mousedown', (event) => { event.preventDefault() })
      option.addEventListener('mousemove', (event) => {
        const moved = pointer !== null && (pointer.x !== event.clientX || pointer.y !== event.clientY)
        pointer = { x: event.clientX, y: event.clientY }
        if (moved) hover(view, command)
      })
      option.addEventListener('click', () => { pick(view, command) })
      options.set(command, option)
      list.append(option)
    }
    const keys = document.createElement('div')
    keys.className = 'db-slash-keys'
    keys.append(hint(['↑', '↓'], t('slash.navigate')), hint(['↵'], t('slash.insert')), hint(['esc'], t('slash.close')))
    dom.replaceChildren(text('div', 'db-slash-header', t('slash.title')), list, keys)
  }

  let shown: Menu | null = null
  function render(menu: Menu | null): void {
    if (shown === menu || menu === null) return
    if (shown !== null && sameCommands(shown.matches, menu.matches)) {
      // 只换了选中项：原地改 aria-selected，不重建按钮，指针下面不会冒出新元素再触发悬停。
      for (const [command, option] of options) option.setAttribute('aria-selected', String(menu.selected === command))
    } else {
      renderList(menu)
    }
    shown = menu
  }
  render(view.state.field(menuState))
  return {
    dom,
    // 和当前行留一点间距，菜单不贴着正在输入的那一行。
    offset: { x: 0, y: 4 },
    update: (update) => { render(update.state.field(menuState)) },
    positioned() {
      // 小窗里内容多到输入区限高、光标行下面放不下时 CodeMirror 把菜单改放到上方，再按 offset 往上推，
      // 顶边可能到窗口外（top < 0，上沿和标题被裁掉）：夹回 0，宁可盖住一点当前行。
      keepInWindow(dom)
      // CodeMirror 会根据光标两边的空间限制浮层高度。方向键只滚动菜单本身。
      if (dom.scrollHeight <= dom.clientHeight) return
      const active = dom.querySelector('[aria-selected="true"]')
      if (active === null) return
      const top = dom.getBoundingClientRect().top + dom.clientTop
      const bottom = top + dom.clientHeight
      const row = active.getBoundingClientRect()
      if (row.top < top) dom.scrollTop += row.top - top
      else if (row.bottom > bottom) dom.scrollTop += row.bottom - bottom
    },
  }
}

/** 斜杠菜单。getLocale 每次打开菜单时取当前界面语言。 */
export function slashMenu(getLocale: () => Locale): Extension {
  // CodeMirror 会缓存同一 TooltipView 的完整高度。筛选改变行数时重新测量，方向键移动时复用。
  const createByRowCount = Array.from({ length: COMMANDS.length + 1 }, () =>
    (view: EditorView) => menuTooltip(view, key => tUi(getLocale(), key)))
  return [
    menuState,
    compositionPlugin,
    menuKeymap,
    // promptx 把浮层限制在编辑区里；daybook 的编辑框只有几行高（快速记录小窗 4 行起），限制在里面菜单就挤成一两行了，
    // 所以用 CodeMirror 默认的整个窗口。
    showTooltip.compute([menuState], (state) => {
      const menu = state.field(menuState)
      if (menu === null) return null
      const create = createByRowCount[menu.matches.length]
      return create === undefined ? null : { pos: menu.from, create }
    }),
    EditorView.contentAttributes.compute([menuState], (state) => {
      const menu = state.field(menuState)
      if (menu === null) return {}
      return menu.selected === null
        ? { 'aria-controls': LIST_ID }
        : { 'aria-controls': LIST_ID, 'aria-activedescendant': OPTION_ID + menu.selected.alias }
    }),
  ]
}
