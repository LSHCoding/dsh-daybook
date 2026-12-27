// 键盘按了一行里的［完成了］［删掉］［撤回］这类按钮，这一行换了样子，按钮没了，焦点会掉到 body：
// 做完了移到下一行的第一个按钮，没有下一行就回输入框；撤回的，回到这一行重新露出来的第一个按钮。
// 用鼠标点的不管；焦点已经去了别处也不抢。

import { useEffect, useRef, type MouseEvent } from 'react'
import { focusComposer } from './client.ts'

/** 拿着焦点的那个没了，焦点掉到了 body。 */
export const lostFocus = (): boolean => document.activeElement === null || document.activeElement === document.body

/** rows 是还没处理的那些行，每行带 data-row；done 是这一行处理完了没有。返回的函数在按下时调。 */
export function useNextFocus(rows: string, done: (id: string) => boolean): (event: MouseEvent<HTMLElement>, id: string) => void {
  const pressed = useRef<{ id: string; was: boolean; list: Element | null; after: HTMLElement[] } | null>(null)
  // 等结果画出来再移：这时按钮已经没了
  useEffect(() => {
    if (pressed.current === null || done(pressed.current.id) === pressed.current.was) return
    const { id, was, list, after } = pressed.current
    pressed.current = null
    if (!lostFocus()) return
    const back = (): HTMLElement | null | undefined => [...list?.querySelectorAll<HTMLElement>('[data-row]') ?? []].find(row => row.dataset['row'] === id)?.querySelector<HTMLElement>('button')
    const next = was ? back() : after.find(button => button.isConnected)
    if (next == null) focusComposer()
    else next.focus()
  })
  return (event, id) => {
    // 键盘按出来的 click，detail 是 0
    const list = event.detail === 0 ? event.currentTarget.closest('ul') : null
    const all = [...list?.querySelectorAll<HTMLElement>(rows) ?? []]
    const at = all.findIndex(row => row.contains(event.currentTarget))
    pressed.current = list === null ? null : { id, was: done(id), list, after: all.slice(at + 1).flatMap(one => one.querySelector<HTMLElement>('button') ?? []) }
  }
}

/**
 * 折起的记录里的［写入 2 条］［不要了］［撤回］：按完按钮就没了。键盘按的到它后面第一个 next（选择器），没有就回输入框；
 * 这几个用鼠标点也会把焦点带走，一样回输入框。返回的函数在按下时调；用它的组件要在按钮没了以后还在。
 */
export function useGoneFocus(): (event: MouseEvent<HTMLElement>, next?: string) => void {
  const pressed = useRef<{ button: HTMLElement; after: HTMLElement[] } | null>(null)
  useEffect(() => {
    if (pressed.current === null || pressed.current.button.isConnected) return
    const { after } = pressed.current
    pressed.current = null
    if (!lostFocus()) return
    const to = after.find(button => button.isConnected)
    if (to === undefined) focusComposer()
    else to.focus()
  })
  return (event, next) => {
    const button = event.currentTarget
    const all = event.detail !== 0 || next === undefined ? [] : [...document.querySelectorAll<HTMLElement>(next)]
    pressed.current = { button, after: all.filter(one => (button.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) }
  }
}
