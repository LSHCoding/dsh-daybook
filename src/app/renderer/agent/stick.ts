// 上面一块贴底：记录和正在商量的那段从输入框往上排，内容变高变矮、输入框长高，都停在最后一行。
// 你自己往上翻过就不拉回来；发出一句、展开一段、点「有新预览 ↓」（client.ts 的 stick 加一）或滚回底部，重新贴。
// 要去看早先的一段（client.ts 的 seekTalk：日历上的「看这段」、补记的来处、「还有 1 段没确认」）也在这里滚：那一段展开时内容跟着变高，
// 不先松开贴底，刚滚过去又会被拉回最底下。
// 顺手把这一块的高度写在 --db-home-top-h 上，预览清单按它定最高多高：这里不能用 container，浮层是 position: fixed，会错位。

import { useLayoutEffect, useRef, useState } from 'react'
import { sought, useAgent } from './client.ts'

/** 差这么几个像素也算在底部。 */
const NEAR = 6

/** on 为假时（收个尾）从头看，不贴底。ready 是这天的记录画出来了。page 是哪天的页，换了就从最底下重新看。返回的是下面还有没看见的。 */
export function useStick(
  scroll: { current: HTMLElement | null }, column: { current: HTMLElement | null }, on: boolean, ready: boolean, page: string,
): boolean {
  const [away, setAway] = useState(false)
  const again = useAgent(s => s.stick)
  const seek = useAgent(s => s.seek)
  // 很早以前那天的段是翻过去才读的：读到了再滚
  const found = useAgent(s => s.seek !== null && s.talks.some(talk => talk.id === s.seek?.talkId))
  const follow = useRef(true)
  useLayoutEffect(() => {
    const box = scroll.current, inner = column.current
    if (box === null || inner === null) return undefined
    let high = 0, tall = 0
    const left = (): number => box.scrollHeight - box.scrollTop - box.clientHeight
    const settle = (): void => {
      box.style.setProperty('--db-home-top-h', `${box.clientHeight}px`)
      if (on && follow.current) box.scrollTop = box.scrollHeight
      high = box.scrollHeight
      tall = box.clientHeight
      setAway(left() > NEAR)
    }
    const onScroll = (): void => {
      // 尺寸刚变、还没补过来时浏览器自己也会挪一下，那不是你翻的：等下面的 ResizeObserver
      if (follow.current && (box.scrollHeight !== high || box.clientHeight !== tall)) return
      follow.current = left() <= NEAR
      setAway(!follow.current)
    }
    follow.current = true
    if (!on) box.scrollTop = 0
    settle()
    // 测试环境没有 ResizeObserver
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(settle)
    sizes?.observe(box)
    sizes?.observe(inner)
    box.addEventListener('scroll', onScroll, { passive: true })
    return () => { sizes?.disconnect(); box.removeEventListener('scroll', onScroll) }
  }, [on, page])
  useLayoutEffect(() => {
    const box = scroll.current
    if (box === null || !on) return
    follow.current = true
    box.scrollTop = box.scrollHeight
    setAway(false)
  }, [again])
  // 排在贴底的两个后面：刚换到那天的页时它们先跑
  useLayoutEffect(() => {
    const box = scroll.current
    const row = seek === null || box === null ? null : box.querySelector<HTMLElement>(`[data-talk="${seek.talkId}"]`)
    if (box === null || row === null) return
    follow.current = false
    // 不用平滑滚动：滚动中途会被当成还在底部
    row.scrollIntoView({ block: row.clientHeight < box.clientHeight ? 'center' : 'start' })
    follow.current = box.scrollHeight - box.scrollTop - box.clientHeight <= NEAR
    setAway(!follow.current)
    sought()
  }, [seek, found, ready, on, page])
  return away
}
