// @vitest-environment jsdom
// Markdown 编辑框的实时预览：光标所在的行显示原始符号，其余地方藏起符号、显示成格式；正文（保存的原文）不变。
import { act, cleanup, render, screen } from '@testing-library/react'
import { EditorState } from '@codemirror/state'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { activeLines, previewPieces, type LineSpan } from '../../../../src/app/renderer/editor/live-preview.ts'
import { markdownSourceHighlighting } from '../../../../src/app/renderer/editor/markdown-highlighting.ts'
import { LocaleContext } from '../../../../src/app/renderer/i18n.ts'
import { MarkdownEditor } from '../../../../src/app/renderer/ui/MarkdownEditor.tsx'
import { editorViewOf } from '../editor-helpers.ts'
import { installDomStubs } from '../helpers.tsx'

beforeAll(installDomStubs)

afterEach(() => {
  cleanup()
})

function stateOf(source: string): EditorState {
  return EditorState.create({ doc: source, extensions: markdownSourceHighlighting })
}

/** 预览换掉的原文片段：「hide:**」这样写，按位置排序。 */
function pieces(source: string, active: LineSpan[] = []): string[] {
  return previewPieces(stateOf(source), active).pieces
    .sort((a, b) => a.from - b.from)
    .map(piece => `${piece.kind}:${source.slice(piece.from, piece.to)}`)
}

function line(number: number): LineSpan[] {
  return [{ first: number, last: number }]
}

describe('previewPieces：哪些符号要藏', () => {
  it('标题藏掉「# 」和结尾的 #，整行按级别加样式；光标在标题行时都显示，行样式不变（挪光标文字不跳）', () => {
    expect(pieces('# 标题')).toEqual(['hide:# '])
    expect(pieces('## 标题 ##')).toEqual(['hide:## ', 'hide: ##'])
    expect(pieces('# 标题', line(1))).toEqual([])
    expect(previewPieces(stateOf('正文\n### 三级'), []).lines).toEqual([{ from: 3, className: 'db-md-h3' }])
    expect(previewPieces(stateOf('正文\n### 三级'), line(2)).lines).toEqual([{ from: 3, className: 'db-md-h3' }])
  })

  it('粗体、斜体、删除线、行内代码藏掉两头的标记', () => {
    expect(pieces('**粗** *斜* ~~删~~ `码`')).toEqual(['hide:**', 'hide:**', 'hide:*', 'hide:*', 'hide:~~', 'hide:~~', 'hide:`', 'hide:`'])
    expect(pieces('**粗** *斜*', line(1))).toEqual([])
  })

  it('跨行的粗体看它所跨的行：光标在任一行，两头的 ** 一起显示', () => {
    const source = '**跨\n行**\n\n别处'
    expect(pieces(source, line(2))).toEqual([])
    expect(pieces(source, line(1))).toEqual([])
    expect(pieces(source, line(4))).toEqual(['hide:**', 'hide:**'])
  })

  it('引用逐行藏掉「> 」：光标所在的那一行照样显示', () => {
    expect(pieces('> 一\n> 二')).toEqual(['hide:> ', 'hide:> '])
    expect(pieces('> 一\n> 二', line(1))).toEqual(['hide:> '])
    expect(previewPieces(stateOf('> 一\n> 二'), line(1)).pieces[0]?.from).toBe(4)
  })

  it('无序列表的 - * + 换成圆点，有序列表的编号不动；光标所在行显示原符号', () => {
    expect(pieces('- 甲\n* 乙\n+ 丙\n\n1. 一')).toEqual(['bullet:-', 'bullet:*', 'bullet:+'])
    expect(pieces('- 甲\n- 乙', line(2))).toEqual(['bullet:-'])
  })

  it('链接只留文字；[文字] 这类没有地址的写法不藏', () => {
    expect(pieces('看 [文字](http://a "t") 吧')).toEqual(['hide:[', 'hide:](http://a "t")'])
    expect(pieces('看 [文字](http://a) 吧', line(1))).toEqual([])
    expect(pieces('[只有括号]')).toEqual([])
  })

  it('分隔线画成线；代码块里的符号一个都不藏', () => {
    expect(pieces('上\n\n---\n\n下')).toEqual(['rule:---'])
    expect(pieces('```\n# 不是标题\n**也不是粗体**\n```')).toEqual([])
    expect(pieces('    缩进代码 **原样**')).toEqual([])
  })

  it('选区涉及的行都显示原文；编辑框没有焦点时一行都不算', () => {
    const state = EditorState.create({ doc: '一\n二\n三', selection: { anchor: 0, head: 3 } })
    expect(activeLines(state, true)).toEqual([{ first: 1, last: 2 }])
    expect(activeLines(state, false)).toEqual([])
  })
})

function Host({ initial }: { initial: string }): ReactElement {
  const [value, setValue] = useState(initial)
  return (
    <LocaleContext.Provider value="zh">
      <MarkdownEditor value={value} onChange={setValue} ariaLabel="记录内容" platform="darwin" />
      <output data-testid="saved">{value}</output>
    </LocaleContext.Provider>
  )
}

describe('编辑框里的实时预览', () => {
  it('没聚焦时整篇显示成格式；光标放进某一行，那一行显示原始符号；保存的始终是原文', () => {
    const source = '# 周会\n\n**结论**：先做 #读书 计划\n\n- 第一条'
    render(<Host initial={source} />)
    const content = screen.getByRole('textbox', { name: '记录内容' })
    const view = editorViewOf(content)
    const lines = (): Array<string | null> => Array.from(content.querySelectorAll('.cm-line'), node => node.textContent)

    expect(lines()).toEqual(['周会', '', '结论：先做 #读书 计划', '', '• 第一条'])
    expect(content.querySelector('.cm-line.db-md-h1')?.textContent).toBe('周会')
    expect(content.querySelector('.db-tag')?.textContent).toBe('#读书')

    act(() => {
      view.focus()
      view.dispatch({ selection: { anchor: 9 } })
    })
    expect(view.hasFocus).toBe(true)
    expect(lines()).toEqual(['周会', '', '**结论**：先做 #读书 计划', '', '• 第一条'])

    act(() => {
      view.dispatch({ selection: { anchor: 1 } })
    })
    expect(lines()).toEqual(['# 周会', '', '结论：先做 #读书 计划', '', '• 第一条'])
    expect(view.state.doc.toString()).toBe(source)
    expect(screen.getByTestId('saved').textContent).toBe(source)
  })

  it('输入法组字期间不收起、不展开任何符号（只跟着改动挪位置），组字结束后的下一次更新再补上', () => {
    render(<Host initial={'**甲**\n**乙**'} />)
    const content = screen.getByRole('textbox', { name: '记录内容' })
    const view = editorViewOf(content)
    const lines = (): Array<string | null> => Array.from(content.querySelectorAll('.cm-line'), node => node.textContent)
    act(() => {
      view.focus()
      view.dispatch({ selection: { anchor: 2 } })
    })
    expect(lines()).toEqual(['**甲**', '乙'])
    // jsdom 里没有真的输入法：直接让 view.composing 为真，模拟组字中的一次更新（候选上屏、光标挪到别的行）。
    Object.defineProperty(view, 'composing', { configurable: true, get: () => true })
    act(() => {
      view.dispatch({ changes: { from: 3, insert: '丙' }, selection: { anchor: 10 } })
    })
    expect(lines()).toEqual(['**甲丙**', '乙'])
    Reflect.deleteProperty(view, 'composing')
    act(() => {
      view.dispatch({ selection: { anchor: 10 } })
    })
    expect(lines()).toEqual(['甲丙', '**乙**'])
  })
})
