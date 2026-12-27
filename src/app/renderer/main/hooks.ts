// 主窗口组件读状态、读数据、取当前时间用的 hook。

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AppMethod, AppParams, AppResult } from '../../../shared/app-api.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import type { LocalDate } from '../../../shared/types.ts'
import { errorInfoOf } from '../api.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../shortcuts.ts'
import type { PageHeadBack } from '../ui/PageHead.tsx'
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

export interface RetainedQuery<M extends AppMethod> extends Query<AppResult<M>> {
  /**
   * data 是按哪组参数读出来的。保留上一次结果期间（新参数还在读，或者读失败了）是上一组参数：这时显示的不是这次要的，
   * 调用方据此判断状态（预览：不能发送；复盘、规划：下拉框里选的版本还没显示出来）。
   */
  dataParams: AppParams<M> | null
}

/**
 * 读一个方法的结果，换参数时保留上一次的结果和它的参数，新结果到了再换。useQuery 换参数时先清空结果，页面会整个闪一下：
 * 预览每次勾选都会换参数；复盘、规划换版本时整页换成「正在加载…」会卸掉版本下拉框，键盘焦点丢到 body 上。
 * 只在同一个 retainKey 里保留：换了范围（例如从项目改为只看一个任务）就不保留，免得显示另一个范围的材料。
 */
export function useRetainedQuery<M extends AppMethod>(
  method: M,
  params: AppParams<M> | null,
  kinds: readonly VersionKind[],
  retainKey: string,
): RetainedQuery<M> {
  const query = useQuery(method, params, kinds)
  const [last, setLast] = useState<{ key: string; data: AppResult<M>; params: AppParams<M> } | null>(null)
  useEffect(() => {
    // useQuery 只在结果属于当前参数时给出 data，所以和它同一次渲染的 params 就是这份结果的参数。
    if (query.data !== null && params !== null) setLast({ key: retainKey, data: query.data, params })
    // params 每次渲染都是新对象，只在结果换了时记一次。
  }, [query.data, retainKey])
  if (query.data !== null) return { ...query, dataParams: params }
  const retained = last !== null && last.key === retainKey ? last : null
  return { ...query, data: retained?.data ?? null, dataParams: retained?.params ?? null }
}

/** 正在计时的时长跟着走：active 时每 30 秒、窗口重新获得焦点时重新读一次（专注页的统计和月视图）；窗口藏着时不读。 */
export function useLiveReload(active: boolean, reload: () => void): void {
  useEffect(() => {
    if (!active) return undefined
    const refresh = (): void => {
      if (document.visibilityState !== 'hidden') reload()
    }
    const timer = setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [active, reload])
}

/**
 * 当前时间，按给定间隔刷新；间隔为 null 时不刷新。
 * 定时刷新的同时，窗口获得焦点、重新显示时也取一次：电脑睡眠、窗口在后台时计时器被推迟，只等下一次回调的话，
 * 呼出窗口后顶栏（每秒）已经是新的，时间线、任务页（每 30 秒）还停在旧值。
 * changes 说明从上一次到现在有没有影响显示的变化：给了而没有变化时保留旧值，整页不跟着重渲染（N-01）。
 */
export function useNow(intervalMs: number | null, changes?: (from: number, to: number) => boolean): number {
  const controller = useController()
  const [now, setNow] = useState(() => controller.now())
  const check = useRef(changes)
  check.current = changes
  useEffect(() => {
    const refresh = (): void => {
      const next = controller.now()
      setNow(prev => (check.current === undefined || check.current(prev, next) ? next : prev))
    }
    refresh()
    if (intervalMs === null) return undefined
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden') refresh()
    }
    const timer = setInterval(refresh, intervalMs)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [controller, intervalMs])
  return now
}

interface MinuteClock { now: number; subscribe: (listener: () => void) => () => void }
const clocks = new WeakMap<MainController, MinuteClock>()

function minuteClock(controller: MainController): MinuteClock {
  const found = clocks.get(controller)
  if (found !== undefined) return found
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = (): void => {
    clock.now = controller.now()
    clearTimeout(timer)
    // 走到下一个整分；早醒了几毫秒的话，接着再等那几毫秒
    timer = setTimeout(refresh, 60_000 - clock.now % 60_000)
    controller.checkToday()
    for (const listener of listeners) listener()
  }
  const onVisibility = (): void => {
    if (document.visibilityState !== 'hidden') refresh()
  }
  const clock: MinuteClock = {
    now: controller.now(),
    subscribe: (listener) => {
      listeners.add(listener)
      if (listeners.size === 1) {
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', onVisibility)
      }
      refresh()
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        clearTimeout(timer)
        window.removeEventListener('focus', refresh)
        document.removeEventListener('visibilitychange', onVisibility)
      }
    },
  }
  clocks.set(controller, clock)
  return clock
}

/**
 * 当前时间，整分走一次。整个窗口共用一个计时器、一个值：输入框左边的时刻和日历的蓝线在同一页上，
 * 各走各的会差出一分钟。窗口获得焦点、重新显示时也取一次（同 useNow）。
 */
export function useMinute(): number {
  const clock = minuteClock(useController())
  return useSyncExternalStore(clock.subscribe, () => clock.now)
}

/**
 * 按当前时区算的今天。读总控里的 state.today（总控每分钟核对一次，跨过午夜、换时区后自动换天）：
 * 列表的每一行都要它，不能每行各开一个计时器（记录多时每分钟一次的重渲染和计时器回调会拖慢主线程，N-01）。
 */
export function useToday(): LocalDate {
  return useMain(state => state.today)
}

/**
 * 页头「‹ 返回」（V0.1.2 spec 4.11）：返回栈不空时给 PageHead 的 back，悬停写回到哪里和 ⌘⌥←；栈空时 undefined。
 * 每个页面渲染自己的 PageHead 时传 back={useBack()}。
 */
export function useBack(): PageHeadBack | undefined {
  const controller = useController()
  const entry = useMain(state => state.back.at(-1))
  const platform = useMain(state => state.platform)
  if (entry === undefined) return undefined
  return {
    to: entry.label,
    onBack: () => {
      controller.goBack()
    },
    keys: formatShortcut(MAIN_SHORTCUTS.back, platform),
  }
}
