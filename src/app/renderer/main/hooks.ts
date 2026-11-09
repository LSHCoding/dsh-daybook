// 主窗口组件读状态、读数据、取当前时间用的 hook。

import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import type { AppMethod, AppParams, AppResult } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { localDateOf } from '../../../shared/time.ts'
import type { LocalDate } from '../../../shared/types.ts'
import { errorInfoOf } from '../api.ts'
import type { MainController, MainState, VersionKind } from './controller.ts'

export const MainContext = createContext<MainController | null>(null)

export function useController(): MainController {
  const controller = useContext(MainContext)
  if (controller === null) throw new Error('MainContext is missing')
  return controller
}

/** 选取状态的一部分。选择函数要返回状态里已有的对象或原始值，不能每次新建对象，否则会反复渲染。 */
export function useMain<T>(select: (state: MainState) => T): T {
  const { store } = useController()
  return useSyncExternalStore(store.subscribe, () => select(store.getState()))
}

export interface Query<T> {
  data: T | null
  error: ErrorInfo | null
  loading: boolean
  reload: () => void
}

interface QueryState<T> {
  key: string | null
  data: T | null
  error: ErrorInfo | null
  loading: boolean
}

/**
 * 读一个方法的结果。params 为 null 时不读；kinds 里任一种数据变化（版本号加一）时重新读，
 * 重新读期间保留上一次的结果，避免页面闪烁；参数变了时不显示上一组参数的结果。
 */
export function useQuery<M extends AppMethod>(method: M, params: AppParams<M> | null, kinds: readonly VersionKind[]): Query<AppResult<M>> {
  const controller = useController()
  const version = useMain(state => kinds.reduce((sum, kind) => sum + state.versions[kind], 0))
  const key = params === null ? null : JSON.stringify(params)
  const [token, setToken] = useState(0)
  const [state, setState] = useState<QueryState<AppResult<M>>>({ key: null, data: null, error: null, loading: params !== null })

  useEffect(() => {
    if (key === null || params === null) return undefined
    let cancelled = false
    setState(prev => (prev.loading && prev.key === key ? prev : { ...prev, loading: true }))
    controller.api.call(method, params).then(
      (data) => {
        if (!cancelled) setState({ key, data, error: null, loading: false })
      },
      (error: unknown) => {
        if (!cancelled) setState(prev => ({ key, data: prev.key === key ? prev.data : null, error: errorInfoOf(error), loading: false }))
      },
    )
    return () => {
      cancelled = true
    }
    // params 由 key 代表：同样内容的新对象不重新读。
  }, [controller, method, key, version, token])

  const reload = useCallback(() => {
    setToken(value => value + 1)
  }, [])
  const current = state.key === key
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: key !== null && (!current || state.loading),
    reload,
  }
}

/** 当前时间，按给定间隔刷新；间隔为 null 时不刷新。 */
export function useNow(intervalMs: number | null): number {
  const controller = useController()
  const [now, setNow] = useState(() => controller.now())
  useEffect(() => {
    setNow(controller.now())
    if (intervalMs === null) return undefined
    const timer = setInterval(() => {
      setNow(controller.now())
    }, intervalMs)
    return () => {
      clearInterval(timer)
    }
  }, [controller, intervalMs])
  return now
}

/** 按当前时区算的今天（每分钟核对一次，跨过午夜后自动换天）。 */
export function useToday(): LocalDate {
  const tz = useMain(state => state.tz)
  const now = useNow(60_000)
  return localDateOf(now, tz)
}
