// 日历上的聚光和闪一下（V0.1.9）：回看一段话时，它写入的块保持原色，其余的变淡；从记录点过去的块闪一下。
// 按对象 ID 生成几条样式，不经过日历的数据：周、3 天、月视图和「今天」页都有效，日历也不用为它重画。
// 眼前这几天没有要聚光的块时不变淡；有但滚在外面时滚到它。专注按会话的 ID 认（data-session）：一段专注暂停过就有几个区间。

import { useEffect, type ReactElement } from 'react'
import { useMain } from '../main/hooks.ts'
import { useAgent } from './client.ts'

/** ID 是程序生成的字母、数字和下划线；写进样式之前再滤一遍，免得哪天变了拼出坏样式。 */
const safe = (id: string): string => id.replace(/[^\w-]/g, '')
const selectorsOf = (ids: readonly string[]): string => ids.flatMap(id => [`[data-block="${safe(id)}"]`, `[data-session="${safe(id)}"]`]).join()

export function CalendarMarks(): ReactElement | null {
  const spotlight = useAgent(state => state.spotlight)
  const flashing = useAgent(state => state.flash)
  const page = useMain(state => state.page)
  const lit = selectorsOf(spotlight?.ids ?? [])
  const flashes = selectorsOf(Object.keys(flashing))
  useEffect(() => {
    if (lit === '') return undefined
    // 换到周历时块要重新读，等它画好、自己滚完
    const timer = setTimeout(() => {
      const found = [...document.querySelectorAll<HTMLElement>(lit)]
      const box = found[0]?.closest('.db-week-grid')?.getBoundingClientRect()
      // 日期头、截止行占着上面一截
      const seen = (rect: DOMRect): boolean => box === undefined || (rect.bottom > box.top + 130 && rect.top < box.bottom - 20)
      if (found.length > 0 && !found.some(element => seen(element.getBoundingClientRect()))) found[0]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 400)
    return () => {
      clearTimeout(timer)
    }
  }, [lit, page])
  const css = [
    lit === '' ? '' : `.db-app:has(:is(${lit})) :is(.db-block, .db-month-item, .db-trace, .db-trace-pause, .db-ag-ghost):not(${lit}) { opacity: 0.3; }`,
    flashes === '' ? '' : `:is(${flashes}) { animation: db-ag-flash 2.4s var(--db-ease); }`,
  ].join('')
  return css === '' ? null : <style>{css}</style>
}
