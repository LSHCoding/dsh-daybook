// 从别处跳到设置页的某一组并把焦点交给其中一个控件（提示条的「去设置」「去恢复」、连接浮层的「在设置里更改」）。
// 页面还没挂载时先记下目标，挂载后取走；已经在设置页上时发一个事件让它立刻处理。

import type { MainController } from '../controller.ts'

export type SettingsFocusTarget = 'restore' | 'target' | 'rules'

const EVENT = 'daybook:settings-focus'

let pending: SettingsFocusTarget | null = null

export function requestSettingsFocus(controller: MainController, target: SettingsFocusTarget): void {
  pending = target
  if (controller.state.page.name === 'settings') window.dispatchEvent(new Event(EVENT))
  else controller.navigate({ name: 'settings' })
}

export function takeSettingsFocus(): SettingsFocusTarget | null {
  const target = pending
  pending = null
  return target
}

export function onSettingsFocusRequest(handler: () => void): () => void {
  window.addEventListener(EVENT, handler)
  return () => {
    window.removeEventListener(EVENT, handler)
  }
}
