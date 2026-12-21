// @vitest-environment jsdom
// Markdown 编辑框的行首插入菜单（/ 或 、）：筛选、方向键、Esc、撤销重做、组字。
// 改编自 dsh-promptx 的 tests/app/renderer/slash-menu.spec.tsx（同一维护者，MIT）：去掉了「自定义标签」一项，
// 挂在 daybook 的 MarkdownEditor 组件上测（Esc 先关菜单、再交给外层）。
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { redo, undo } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocaleContext } from '../../../../src/app/renderer/i18n.ts'
import { keepInWindow } from '../../../../src/app/renderer/editor/slash-menu.ts'
import { MarkdownEditor } from '../../../../src/app/renderer/ui/MarkdownEditor.tsx'
import { editorViewOf, typeChars } from '../editor-helpers.ts'
import { installDomStubs, trapUnhandled } from '../helpers.tsx'

let checkUnhandled: () => void

beforeAll(installDomStubs)

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  checkUnhandled()
})

function Host({ initial, onEscape }: { initial: string; onEscape: () => void }): ReactElement {
  const [value, setValue] = useState(initial)
  return (
    <LocaleContext.Provider value="zh">
      <MarkdownEditor
        value={value}
        onChange={setValue}
        ariaLabel="记录内容"
        platform="darwin"
        onKeyDown={(event) => {
          if (!event.defaultPrevented && event.key === 'Escape') onEscape()
        }}
      />
    </LocaleContext.Provider>
  )
}

function mount(text = '', selection?: { anchor: number; head: number }): { view: EditorView; text: () => string; selection: () => { anchor: number; head: number }; onEscape: ReturnType<typeof vi.fn> } {
  const onEscape = vi.fn()
  const { getByRole } = render(<Host initial={text} onEscape={onEscape} />)
  const view = editorViewOf(getByRole('textbox', { name: '记录内容' }))
  act(() => {
    if (selection !== undefined) view.dispatch({ selection })
    view.focus()
  })
  return {
    view,
    onEscape,
    text: () => view.state.doc.toString(),
    selection: () => ({ anchor: view.state.selection.main.anchor, head: view.state.selection.main.head }),
  }
}

function type(view: EditorView, text: string): void {
  typeChars(view, text)
}

function popup(): HTMLElement | null {
  return document.querySelector('.db-slash-menu')
}

function aliases(): Array<string | null> {
  return Array.from(popup()?.querySelectorAll('.db-slash-option .db-slash-alias') ?? [], option => option.textContent)
}

describe('Markdown 编辑框的行首插入菜单', () => {
  it('菜单顶边被推到窗口上沿以外（top < 0）时夹回 0，没出界的不动', () => {
    const menu = document.createElement('div')
    menu.style.top = '-4px'
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({ top: -4 } as DOMRect)
    keepInWindow(menu)
    expect(menu.style.top).toBe('0px')
    menu.style.top = '30px'
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({ top: 30 } as DOMRect)
    keepInWindow(menu)
    expect(menu.style.top).toBe('30px')
  })

  it.each(['/', '、'])('行首输入 %s 后用唯一缩写选择代码块，一次撤销复原命令', (trigger) => {
    const { view, text, selection } = mount('任务\n')
    type(view, trigger)
    expect(aliases()).toEqual(['h1', 'h2', 'h3', 'code', 'quote'])

    type(view, 'co')
    expect(aliases()).toEqual(['code'])
    expect(text()).toBe(`任务\n${trigger}co`)
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('任务\n```\n\n```')
    expect(selection()).toEqual({ anchor: 7, head: 7 })
    expect(popup()).toBeNull()

    act(() => { expect(undo(view)).toBe(true) })
    expect(text()).toBe(`任务\n${trigger}co`)
    expect(popup()).toBeNull()
    act(() => { expect(redo(view)).toBe(true) })
    expect(text()).toBe('任务\n```\n\n```')
    expect(selection()).toEqual({ anchor: 7, head: 7 })
    expect(popup()).toBeNull()
  })

  it.each([
    { initial: '前文', selection: { anchor: 2, head: 2 }, result: '前文/' },
    { initial: ' ', selection: { anchor: 1, head: 1 }, result: ' /' },
    { initial: '原文', selection: { anchor: 0, head: 2 }, result: '/' },
  ])('普通输入按原规则处理（$initial，选区 $selection）', ({ initial, selection, result }) => {
    const { view, text } = mount(initial, selection)
    type(view, '/')
    expect(text()).toBe(result)
    expect(popup()).toBeNull()
  })

  it('载入的内容、粘贴和无法匹配的路径都保留原文', () => {
    const { view, text } = mount('/code\n')
    expect(popup()).toBeNull()
    fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => '/quote\n' } })
    expect(text()).toBe('/code\n/quote\n')
    expect(popup()).toBeNull()

    type(view, '/Users')
    expect(text()).toBe('/code\n/quote\n/Users')
    expect(popup()).toBeNull()
  })

  it('在已有文字的行首插入语法块时保留光标后的正文', () => {
    const { view, text, selection } = mount('原来的正文\n下一行', { anchor: 0, head: 0 })
    type(view, '/co')
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toMatch(/^```\n\n```\n+原来的正文\n下一行$/)
    expect(selection()).toEqual({ anchor: 4, head: 4 })
  })

  it.each([1, 2, 3])('输入 h%s 插入对应级别的标题并将光标放在空格后', (level) => {
    const { view, text, selection } = mount()
    type(view, `/h${level}`)
    expect(aliases()).toEqual([`h${level}`])
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('#'.repeat(level) + ' ')
    expect(selection()).toEqual({ anchor: level + 1, head: level + 1 })
    expect(popup()).toBeNull()
  })

  it('标题前缀匹配多项时保留命令，方向键可按菜单顺序选择', () => {
    const { view, text } = mount()
    type(view, '/h')
    expect(aliases()).toEqual(['h1', 'h2', 'h3'])
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('/h')

    fireEvent.keyDown(view.contentDOM, { key: 'ArrowDown' })
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('# ')

    act(() => { view.dispatch({ changes: { from: 0, to: view.state.doc.length }, selection: { anchor: 0 } }) })
    type(view, '/')
    fireEvent.keyDown(view.contentDOM, { key: 'ArrowUp' })
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('> ')
  })

  it('依次用 Esc 关闭插入菜单、再交给外层（放弃编辑、隐藏小窗），原命令保留', () => {
    const { view, text, onEscape } = mount()
    type(view, '/co')
    expect(popup()).not.toBeNull()
    fireEvent.keyDown(view.contentDOM, { key: 'Escape' })
    expect(popup()).toBeNull()
    expect(text()).toBe('/co')
    expect(onEscape).not.toHaveBeenCalled()

    fireEvent.keyDown(view.contentDOM, { key: 'Escape' })
    expect(onEscape).toHaveBeenCalledOnce()
  })

  it('每项显示图标、名称和缩写，底部用键帽提示按键；没有「自定义标签」', () => {
    const { view } = mount()
    type(view, '/')
    const options = Array.from(popup()?.querySelectorAll('.db-slash-option') ?? [])
    expect(options.map(option => option.querySelector('.db-slash-label')?.textContent)).toEqual(['一级标题', '二级标题', '三级标题', '代码块', '引用'])
    expect(options.every(option => option.querySelector('.db-slash-icon[aria-hidden="true"] svg path') !== null)).toBe(true)
    expect(Array.from(popup()?.querySelectorAll('.db-slash-keys .db-slash-key') ?? [], key => key.textContent)).toEqual(['↑', '↓', '↵', 'esc'])
  })

  it('指针移动到菜单项上就选中它，键盘和悬停共用一个选中项', () => {
    const { view, text } = mount()
    type(view, '/')
    const option = (alias: string) => popup()?.querySelector(`#db-slash-option-${alias}`)
    const quote = option('quote')
    if (quote === null || quote === undefined) throw new Error('quote option is not mounted')

    // 菜单弹在静止的指针下面时第一次 mousemove 只记录位置，不替用户预选。
    fireEvent.mouseMove(quote, { clientX: 40, clientY: 200 })
    expect(quote.getAttribute('aria-selected')).toBe('false')
    fireEvent.mouseMove(quote, { clientX: 42, clientY: 200 })
    expect(quote.getAttribute('aria-selected')).toBe('true')
    expect(view.contentDOM.getAttribute('aria-activedescendant')).toBe('db-slash-option-quote')

    // 只换选中项时原地更新，按钮不重建。
    fireEvent.keyDown(view.contentDOM, { key: 'ArrowUp' })
    expect(option('quote')).toBe(quote)
    expect(option('code')?.getAttribute('aria-selected')).toBe('true')
    expect(quote.getAttribute('aria-selected')).toBe('false')
    fireEvent.mouseMove(quote, { clientX: 42, clientY: 200 })
    expect(option('code')?.getAttribute('aria-selected')).toBe('true')

    fireEvent.mouseMove(quote, { clientX: 44, clientY: 201 })
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })
    expect(text()).toBe('> ')
  })

  it('只在打开菜单时播放出现动画，筛选后重建的浮层不再播放', () => {
    const { view } = mount()
    type(view, '/')
    expect(popup()?.classList.contains('db-slash-enter')).toBe(true)
    type(view, 'c')
    expect(aliases()).toEqual(['code'])
    expect(popup()?.classList.contains('db-slash-enter')).toBe(false)

    fireEvent.keyDown(view.contentDOM, { key: 'Escape' })
    expect(popup()).toBeNull()
    type(view, '\n/')
    expect(popup()?.classList.contains('db-slash-enter')).toBe(true)
  })

  it('顿号完成组字后打开菜单，组字回车不会确认命令', async () => {
    const { view, text } = mount()
    act(() => { fireEvent.compositionStart(view.contentDOM) })
    type(view, '、')
    fireEvent.keyDown(view.contentDOM, { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(popup()).toBeNull()
    expect(text()).toBe('、')
    await act(async () => {
      fireEvent.compositionEnd(view.contentDOM, { data: '、' })
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    expect(aliases()).toHaveLength(5)
  })
})
