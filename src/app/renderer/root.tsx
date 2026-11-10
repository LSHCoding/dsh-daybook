// 按预加载桥的 view 选根组件：主窗口和快速记录小窗共用一个产物（tsdown 的 app-renderer 条目）。
// 总控在组件里创建、挂载后启动、卸载时释放；测试直接用假桥渲染这里。

import { useEffect, useState, type ReactElement } from 'react'
import type { DaybookBridge } from '../../shared/app-api.ts'
import type { Locale } from '../../shared/i18n/index.ts'
import { createApi, run } from './api.ts'
import { CaptureApp } from './capture/CaptureApp.tsx'
import { CaptureController } from './capture/controller.ts'
import { MainApp } from './main/MainApp.tsx'
import { MainController } from './main/controller.ts'

export interface RootOptions {
  /** 测试用：固定语言、时区和当前时间。 */
  locale?: Locale
  tz?: string
  now?: () => number
}

export function Root({ bridge, options = {} }: { bridge: DaybookBridge; options?: RootOptions }): ReactElement {
  return bridge.view === 'capture' ? <CaptureRoot bridge={bridge} options={options} /> : <MainRoot bridge={bridge} options={options} />
}

function MainRoot({ bridge, options }: { bridge: DaybookBridge; options: RootOptions }): ReactElement {
  const [controller] = useState(() => new MainController(createApi(bridge), options))
  useEffect(() => {
    run(controller.start())
    return () => {
      controller.dispose()
    }
  }, [controller])
  return <MainApp controller={controller} />
}

function CaptureRoot({ bridge, options }: { bridge: DaybookBridge; options: RootOptions }): ReactElement {
  const [controller] = useState(() => {
    const api = createApi(bridge)
    return new CaptureController(api, options.locale === undefined ? {} : { locale: options.locale })
  })
  useEffect(() => {
    run(controller.start())
    return () => {
      controller.dispose()
    }
  }, [controller])
  return <CaptureApp controller={controller} />
}
