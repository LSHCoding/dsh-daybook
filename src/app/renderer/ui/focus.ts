// 焦点兜底（需求 N-08 键盘可完成，testing-plan 7.6）：焦点所在的控件被拆掉（整条建议处理掉、提示和按钮随新数据消失）
// 或变为不可用（处理中）时，浏览器把焦点放到 body 上：键盘用户要从头找起，对话框里按 Esc 也不再生效
// （Modal 只处理从对话框里发出的按键）。这里记下容器里最后获得焦点的元素，容器里的 DOM 变化后它不在文档里或已不可用、
// 焦点也没有去别处时，把焦点交给 recover 选的元素。

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { isComposingKey } from '../appearance.ts'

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

/**
 * 菜单、浮层开着，焦点却不在里面（小窗收起再呼出时光标回到输入框、焦点掉到 body）：它自己收不到按键，Esc 由这里接，一次退一层。
 * 挂在 document 的冒泡阶段：焦点所在的地方先处理，处理过的（defaultPrevented）不管。
 */
export function useStrayEscape(open: boolean, onEscape: () => void): void {
  const handler = useRef(onEscape)
  useLayoutEffect(() => {
    handler.current = onEscape
  })
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return
      event.preventDefault()
      handler.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])
}

/** 窗口获得焦点后多久以内的第一次聚焦算系统的自动聚焦（实测就在同一毫秒里）。 */
const AUTO_FOCUS_MS = 100

/**
 * macOS：窗口隐藏后再显示时，系统会把焦点放到页面里第一个能聚焦的控件上，不管原来的焦点在哪。结果是用快捷键打开主窗口，
 * 侧栏第一个控件（以前是「跳到内容」，现在是搜索框，还会弹开搜索面板）自己被聚焦，正在输入的位置也丢了。
 * 这里在页面的处理函数看到之前拦下这一次，把焦点还给原来的元素；原来没有焦点就去掉。返回取消监听的函数。
 */
export function keepFocusOnShow(): () => void {
  let shown = false
  let previous: Element | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const disarm = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  const onVisibility = (): void => {
    if (document.visibilityState !== 'visible') return
    // 要在这时记：等到窗口的 focus 事件，activeElement 多半已经是被自动聚焦的那个了（实测）
    previous = document.activeElement
    shown = true
  }
  // focus 不冒泡，这里只收到窗口自己的，收不到控件的
  const onWindowFocus = (): void => {
    if (!shown) return
    shown = false
    disarm()
    timer = setTimeout(disarm, AUTO_FOCUS_MS)
  }
  const onFocusIn = (event: FocusEvent): void => {
    if (timer === null) return
    disarm()
    const { target } = event
    if (target === previous || !(target instanceof HTMLElement)) return
    // 窗口还没到前台时程序打开了对话框（例如待核对的专注），它自己聚焦的控件也走到这里，不能拦
    const layer = target.closest('[aria-modal="true"]')
    if (layer !== null && !layer.contains(previous)) return
    event.stopImmediatePropagation()
    // focusVisible: false：原来多半是鼠标点上去的，不加它按钮外面会多一圈焦点框；输入框的光标不受影响
    if (previous instanceof HTMLElement && previous !== document.body && previous.isConnected) {
      previous.focus({ preventScroll: true, focusVisible: false })
    } else {
      target.blur()
    }
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('focusin', onFocusIn, true)
  return () => {
    disarm()
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('focus', onWindowFocus)
    window.removeEventListener('focusin', onFocusIn, true)
  }
}
