// @vitest-environment jsdom
// MarkdownEditor 组件的受控同步：输入法组字期间外面改了 value（快速记录小窗合并晚到的草稿）时两边的字都不丢（红线 1）；
// 只读结束后焦点回到编辑框。
import { act, cleanup, render } from '@testing-library/react'
import type { EditorView } from '@codemirror/view'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { LocaleContext } from '../../../src/app/renderer/i18n.ts'
import { MarkdownEditor } from '../../../src/app/renderer/ui/MarkdownEditor.tsx'
import { editorViewOf } from './editor-helpers.ts'
import { installDomStubs, trapUnhandled } from './helpers.tsx'

let checkUnhandled: () => void

beforeAll(installDomStubs)

beforeEach(() => {
  checkUnhandled = trapUnhandled()
})

afterEach(() => {
  cleanup()
  checkUnhandled()
})

interface Harness {
  view: EditorView
  /** 外面（父组件）的 value。 */
  value: () => string
  /** 父组件收到的每一次 onChange。 */
  reported: string[]
  /** 外面把 value 改成 next（不经过编辑框，像合并晚到的草稿）。 */
  setExternal: (next: string) => void
  /** 让 view.composing 变成 composing（jsdom 里没有真的输入法）。 */
  setComposing: (composing: boolean) => void
}

function mount(initial: string): Harness {
  const reported: string[] = []
  let current = initial
  let setOutside: (next: string) => void = () => {}
  function Host(): ReactElement {
    const [value, setValue] = useState(initial)
    current = value
    setOutside = setValue
    return (
      <LocaleContext.Provider value="zh">
        <MarkdownEditor
          value={value}
          onChange={(next) => {
            reported.push(next)
            setValue(next)
          }}
          ariaLabel="想法内容"
          platform="darwin"
        />
      </LocaleContext.Provider>
    )
  }
  const { getByRole } = render(<Host />)
  const view = editorViewOf(getByRole('textbox', { name: '想法内容' }))
  let composing = false
  Object.defineProperty(view, 'composing', { get: () => composing, configurable: true })
  return {
    view,
    reported,
    value: () => current,
    setExternal(next) {
      act(() => {
        setOutside(next)
      })
    },
    setComposing(next) {
      composing = next
    },
  }
}

/** 等合并用的 setTimeout(0) 跑完（compositionend 时 Chromium 还没把落字刷进状态，合并推迟到下一个任务）。 */
async function nextTask(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** 组字中的一次改动（输入法把拼音换成候选字等）。 */
function compose(view: EditorView, from: number, to: number, insert: string): void {
  act(() => {
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.type.compose' })
  })
}

describe('组字期间外面改了 value', () => {
  it('不整篇替换、不回报；组字结束后外面的改动和组字的字合在一起，草稿在前', async () => {
    const h = mount('')
    h.setComposing(true)
    compose(h.view, 0, 0, 'ni')
    expect(h.value()).toBe('ni')
    // 晚到的草稿合并在正在输入的内容前面（capture/controller.ts 的 mergeLateDraft）。
    h.setExternal('草稿\nni')
    expect(h.view.state.doc.toString()).toBe('ni')
    const before = h.reported.length
    compose(h.view, 0, 2, '你')
    compose(h.view, 1, 1, 'hao')
    // 组字中不回报：编辑框的旧内容不会盖掉外面刚合并好的草稿。
    expect(h.reported.length).toBe(before)
    expect(h.value()).toBe('草稿\nni')
    compose(h.view, 1, 4, '好')
    h.setComposing(false)
    act(() => {
      h.view.contentDOM.dispatchEvent(new Event('compositionend'))
    })
    await nextTask()
    expect(h.view.state.doc.toString()).toBe('草稿\n你好')
    expect(h.value()).toBe('草稿\n你好')
  })

  it('没收到 compositionend 时，组字结束后的下一次改动也会触发合并', async () => {
    const h = mount('开头')
    h.setComposing(true)
    compose(h.view, 2, 2, 'a')
    h.setExternal('草稿\n开头a')
    compose(h.view, 2, 3, '啊')
    h.setComposing(false)
    act(() => {
      h.view.dispatch({ changes: { from: 3, insert: '！' }, selection: { anchor: 4 }, userEvent: 'input.type' })
    })
    await nextTask()
    expect(h.view.state.doc.toString()).toBe('草稿\n开头啊！')
    expect(h.value()).toBe('草稿\n开头啊！')
  })

  it('不在组字时外面改了 value：照旧整篇换掉', () => {
    const h = mount('旧的')
    h.setExternal('新的')
    expect(h.view.state.doc.toString()).toBe('新的')
  })

  it('组字中编辑框比 value 新（外面还没跟上）不算外面改了，不会把新打的字撤掉', () => {
    const h = mount('')
    h.setComposing(true)
    compose(h.view, 0, 0, 'a')
    compose(h.view, 1, 1, 'b')
    h.setComposing(false)
    expect(h.view.state.doc.toString()).toBe('ab')
    expect(h.value()).toBe('ab')
  })
})
