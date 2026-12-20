// 没通过鉴权的请求、连接的日志限流（审查 #168、#187）。
// 这类事件的发起方不用口令就能制造：本机任意进程、其他系统用户、浏览器里的网页都可以循环地发。
// 日志器用 appendFileSync 在主进程里同步写盘，又按大小轮换（1 MiB × 3 份），每个被拒请求记一行，
// 几万次请求就能把启动、连接、错误这些诊断记录全部轮换掉。所以按事件类别限流：
// 每个类别一个窗口里只记第一条，窗口内后面的只计数，下一次记的时候带上 suppressed=<次数>。

/** 限流的窗口：每种事件每分钟最多记一条。 */
export const LOG_LIMIT_WINDOW_MS = 60_000

/**
 * 返回一个函数：传入事件类别，该记时返回「窗口内被压掉的条数」（第一条是 0），不该记时返回 null。
 * 类别要是有限集合（原因、事件名），不能带请求里的内容，否则表会无限长。
 */
export function createLogLimiter(
  now: () => number = () => Date.now(),
  windowMs: number = LOG_LIMIT_WINDOW_MS,
): (key: string) => number | null {
  const state = new Map<string, { loggedAt: number; suppressed: number }>()
  return (key) => {
    const at = now()
    const entry = state.get(key)
    if (entry === undefined || at - entry.loggedAt >= windowMs || at < entry.loggedAt) {
      const suppressed = entry?.suppressed ?? 0
      state.set(key, { loggedAt: at, suppressed: 0 })
      return suppressed
    }
    entry.suppressed += 1
    return null
  }
}
