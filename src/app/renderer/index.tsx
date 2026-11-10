// 小程序界面的入口：拿到预加载脚本暴露的桥，按窗口类型挂上主窗口或快速记录小窗的根组件。
// 浏览器代码：不 import node:* 和 electron，只经 window.daybook 的白名单接口和主进程通信（design-spec 8.2）。

import { createRoot } from 'react-dom/client'
import { tUi } from '../../shared/i18n/ui.ts'
import { systemLocale } from './appearance.ts'
import { getBridge } from './bridge.ts'
import { Root } from './root.tsx'

function main(): void {
  const container = document.getElementById('root')
  if (container === null) return
  const bridge = getBridge()
  if (bridge === null) {
    // 只有在小程序之外直接打开 index.html 时才会走到这里。
    container.textContent = tUi(systemLocale(), 'app.bridgeMissing')
    return
  }
  createRoot(container).render(<Root bridge={bridge} />)
}

main()
