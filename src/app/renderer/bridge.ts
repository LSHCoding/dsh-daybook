// 渲染进程只通过这里拿预加载脚本暴露的 window.daybook（shared/app-api.ts 的 DaybookBridge）。
// 测试直接构造假的桥传给根组件，不经过这里。

import type { DaybookBridge } from '../../shared/app-api.ts'

function looksLikeBridge(value: unknown): value is DaybookBridge {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Record<keyof DaybookBridge, unknown>>
  return typeof candidate.call === 'function'
    && typeof candidate.on === 'function'
    && typeof candidate.window === 'object'
    && (candidate.view === 'main' || candidate.view === 'capture')
}

/** 没有预加载脚本（例如直接用浏览器打开了 index.html）时返回 null。 */
export function getBridge(): DaybookBridge | null {
  const value: unknown = Reflect.get(window, 'daybook')
  return looksLikeBridge(value) ? value : null
}
