// 焦点兜底（需求 N-08 键盘可完成，testing-plan 7.6）：焦点所在的控件被拆掉（整条建议处理掉、提示和按钮随新数据消失）
// 或变为不可用（处理中）时，浏览器把焦点放到 body 上：键盘用户要从头找起，对话框里按 Esc 也不再生效
// （Modal 只处理从对话框里发出的按键）。这里记下容器里最后获得焦点的元素，容器里的 DOM 变化后它不在文档里或已不可用、
// 焦点也没有去别处时，把焦点交给 recover 选的元素。

import { useEffect, type RefObject } from 'react'

/**
 * anchor：元素获得焦点时记下它的位置（例如所在的那一条和序号），元素拆掉以后靠它找替代；返回 null 时不记
 * （例如嵌套对话框里的元素由对话框自己管）。recover：焦点丢了以后交给谁，返回 null 时不处理。两者要是稳定的函数。
 */
export function useFocusRecovery<A>(
  root: RefObject<HTMLElement | null>,
  anchor: (element: HTMLElement, root: HTMLElement) => A | null,
  recover: (anchor: A, root: HTMLElement) => HTMLElement | null,
): void {
  useEffect(() => {
    const container = root.current
    if (container === null) return undefined
    let last: { element: HTMLElement; anchor: A } | null = null
    const remember = (element: HTMLElement): void => {
      const value = anchor(element, container)
      if (value !== null) last = { element, anchor: value }
    }
    // 挂上之前焦点就已经在容器里（对话框打开时先把焦点放了进来）：从那个元素开始记。
    const active = document.activeElement
    if (active instanceof HTMLElement && container.contains(active)) remember(active)
    const onFocusIn = (event: FocusEvent): void => {
      if (event.target instanceof HTMLElement) remember(event.target)
    }
    const observer = new MutationObserver(() => {
      if (last === null) return
      const { element } = last
      if (element.isConnected && !element.matches(':disabled')) return
      // 焦点已经去了别处（用户点了别的控件、打开了别的对话框）时不抢；还停在变为不可用的那个元素上（Firefox、jsdom）时照样接手。
      const current = document.activeElement
      if (current !== null && current !== document.body && current !== element) return
      const target = recover(last.anchor, container)
      last = null
      target?.focus()
    })
    container.addEventListener('focusin', onFocusIn)
    observer.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'] })
    return () => {
      container.removeEventListener('focusin', onFocusIn)
      observer.disconnect()
    }
  }, [root, anchor, recover])
}
