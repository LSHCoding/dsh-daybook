// 规划页的迷你周历（V0.1.2 spec 5.12）：两种用法。
// - input：铺可用时间。七根下沉面的纸条（没给的时间），可用时间是铺在上面的白纸，已有安排画成带标题的块；
//   日期头是按钮（点了加一段），一段可用时间是透明底的框按钮，空白处按下拖动铺一段（15 分钟吸附，今天现在以前的时段吸不到）；
// - draft：草案。可用时间是白纸底，已有安排是实线块，草案是虚线块（还没落地），确认以后变成实线左条 + AI 细线。
// 层次（从下往上）：列底 → 白纸 → 已有安排 → 已经过去的斜纹 → 可用时间的框 → 草案块 → 拖动中的一段。
// 同一时段重叠到三列以上的已有安排合成一块「N 项安排」；块里写几行字按高度算，不露半截。
// 草案周历是装饰：读屏和键盘走下面的建议列表，所以整块 aria-hidden；点块只是帮鼠标用户跳到对应的那一行。

import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { parseHhMm } from '../../../../shared/time.ts'
import type { CalendarBlock, LocalDate } from '../../../../shared/types.ts'
import { splitByDay, type DaySegment } from '../../calendar.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Icon } from '../../ui/icons.tsx'
import { dayLabel, minutesText, windowMinutes, type WindowRow } from './plan-model.ts'
import { useRoving } from './roving.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 一行字的高度（--db-lh-micro）。 */
const LINE = 14
const STEP = 15

const DRAFT_TIPS = {
  on: 'plan.dftTip.on',
  off: 'plan.dftTip.off',
  problem: 'plan.dftTip.problem',
  blocked: 'plan.dftTip.blocked',
  created: 'plan.dftTip.created',
} as const

/** 草案块在周历上的状态：on 勾选、off 没勾、problem 有问题没勾、blocked 要先改、created 已创建。 */
export type DraftState = 'on' | 'off' | 'problem' | 'blocked' | 'created'

export interface GridDraft {
  key: string
  date: LocalDate
  startMin: number
  endMin: number
  title: string
  pc: string
  state: DraftState
}

export interface GridWindow {
  date: LocalDate
  startMin: number
  endMin: number
}

interface GridBase {
  dates: readonly LocalDate[]
  /** 规划范围里已有的时间块（blocks.range）。 */
  existing: readonly CalendarBlock[]
  tz: string
  today: LocalDate
  /** 现在是今天的第几分钟。 */
  nowMin: number
  from: number
  to: number
  hourPx: number
}

export interface InputGridProps extends GridBase {
  mode: 'input'
  windows: Readonly<Record<LocalDate, readonly WindowRow[]>>
  selected: number | null
  onAdd: (date: LocalDate) => void
  /** viaKeyboard：回车、空格触发（焦点进开始时刻）；鼠标点的焦点留在这一段上。 */
  onSelect: (key: number, viaKeyboard: boolean) => void
  onRemove: (key: number) => void
  onDrag: (date: LocalDate, startMin: number, endMin: number) => void
}

export interface DraftGridProps extends GridBase {
  mode: 'draft'
  windows: readonly GridWindow[]
  drafts: readonly GridDraft[]
  /** 草案行悬停或聚焦时对应的那一块描一圈。 */
  hovered: string | null
  onPick: (key: string) => void
}

export type PlanWeekGridProps = InputGridProps | DraftGridProps

interface Placed {
  id: string
  startMin: number
  endMin: number
  col: number
  cols: number
}

/** 同一天里重叠的块并排：按时间重叠分簇，簇内依次放进第一个空出来的列，簇内等分宽度。 */
function layoutColumns(ranges: ReadonlyArray<{ id: string; startMin: number; endMin: number }>): Map<string, Placed> {
  const sorted = [...ranges].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin)
  const out = new Map<string, Placed>()
  let cluster: Placed[] = []
  let ends: number[] = []
  let clusterEnd = 0
  const close = (): void => {
    for (const item of cluster) item.cols = ends.length
    cluster = []
    ends = []
  }
  for (const range of sorted) {
    if (cluster.length > 0 && range.startMin >= clusterEnd) close()
    clusterEnd = cluster.length === 0 ? range.endMin : Math.max(clusterEnd, range.endMin)
    let col = ends.findIndex(end => end <= range.startMin)
    if (col === -1) {
      col = ends.length
      ends.push(range.endMin)
    } else {
      ends[col] = range.endMin
    }
    const placed: Placed = { id: range.id, startMin: range.startMin, endMin: range.endMin, col, cols: 1 }
    cluster.push(placed)
    out.set(range.id, placed)
  }
  close()
  return out
}

type ExistingItem =
  | { kind: 'block'; id: string; startMin: number; endMin: number; segment: DaySegment }
  | { kind: 'many'; id: string; startMin: number; endMin: number; segments: DaySegment[] }

/** 一天的已有安排：同时重叠到三列以上的那一簇合成一块「N 项安排」，其余照常并排。 */
function existingItems(segments: readonly DaySegment[]): ExistingItem[] {
  const placed = layoutColumns(segments.map(segment => ({ id: segment.key, startMin: segment.startMin, endMin: segment.endMin })))
  const byKey = new Map(segments.map(segment => [segment.key, segment]))
  const clusters: Array<{ start: number; end: number; keys: string[]; cols: number }> = []
  for (const item of [...placed.values()].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin)) {
    const last = clusters.at(-1)
    if (last !== undefined && item.startMin < last.end) {
      last.end = Math.max(last.end, item.endMin)
      last.keys.push(item.id)
      last.cols = Math.max(last.cols, item.cols)
    } else {
      clusters.push({ start: item.startMin, end: item.endMin, keys: [item.id], cols: item.cols })
    }
  }
  const out: ExistingItem[] = []
  for (const cluster of clusters) {
    const list = cluster.keys.flatMap((key) => {
      const segment = byKey.get(key)
      return segment === undefined ? [] : [segment]
    })
    if (cluster.cols >= 3) out.push({ kind: 'many', id: `many:${cluster.keys[0] ?? ''}`, startMin: cluster.start, endMin: cluster.end, segments: list })
    else for (const segment of list) out.push({ kind: 'block', id: segment.key, startMin: segment.startMin, endMin: segment.endMin, segment })
  }
  return out
}

function overlapping(segments: readonly DaySegment[], start: number, end: number): DaySegment[] {
  return segments.filter(segment => segment.startMin < end && segment.endMin > start)
}

/** 解析起止：结束 00:00 是当天结束；解析不了的返回 null。 */
function minuteOf(value: string, end: boolean): number | null {
  const minutes = parseHhMm(value)
  if (minutes === null) return null
  return end && minutes === 0 ? 24 * 60 : minutes
}

/** 一段输入窗口在周历上占的位置：写错的（结束不晚于开始、没填完整）也画出来，最少一小时，红底红框。 */
function windowSpan(row: WindowRow, hourMinutes: number): { start: number; end: number; bad: boolean } {
  const minutes = windowMinutes(row)
  if (typeof minutes === 'object') return { start: minutes.start, end: minutes.end, bad: false }
  const a = minuteOf(row.start, false)
  const b = minuteOf(row.end, true)
  if (a !== null && b !== null) {
    const start = Math.min(a, b)
    return { start, end: Math.max(start + hourMinutes, Math.max(a, b)), bad: true }
  }
  const start = a ?? b ?? 9 * 60
  return { start, end: Math.min(24 * 60, start + hourMinutes), bad: true }
}

export function PlanWeekGrid(props: PlanWeekGridProps): ReactElement {
  const { dates, existing, tz, today, nowMin, from, to, hourPx } = props
  const t = useT()
  const locale = useLocale()
  const root = useRef<HTMLDivElement>(null)
  const roving = useRoving(root)
  const input = props.mode === 'input'
  const hovered = props.mode === 'draft' ? props.hovered : null
  const onPick = props.mode === 'draft' ? props.onPick : undefined
  const total = ((to - from) / 60) * hourPx
  const y = (minutes: number): number => ((Math.max(from, Math.min(to, minutes)) - from) / 60) * hourPx
  const segments = splitByDay(existing, dates, tz)
  const [drag, setDrag] = useState<{ date: LocalDate; from: number; to: number } | null>(null)
  // 拖动的起点、地板和最新的终点放在 ref 里：松手时不依赖那一刻的渲染。
  const dragRef = useRef<{ date: LocalDate; start: number; end: number; floor: number } | null>(null)

  const titleOf = (segment: DaySegment): string => {
    const { block } = segment.item
    if (block.kind === 'routine') return block.title === '' ? t('calendar.routine') : block.title
    return segment.item.taskTitle ?? t('common.untitled')
  }
  const tipOf = (segment: DaySegment): string => {
    const text = t('plan.cal.blockTip', { time: `${minutesText(segment.startMin)}–${minutesText(segment.endMin)}`, title: titleOf(segment) })
    return segment.item.block.kind === 'routine' ? `${text} · ${t('plan.routine')}` : text
  }

  // 草案周历：一整天既没有块也没有可用时间的列收窄，宽度让给有块的列。
  const busyDay = (date: LocalDate): boolean => {
    if (props.mode !== 'draft') return true
    return (segments.get(date) ?? []).some(segment => segment.endMin > from && segment.startMin < to)
      || props.drafts.some(draft => draft.date === date) || props.windows.some(window => window.date === date)
  }
  const narrow = (date: LocalDate): boolean => props.mode === 'draft' && dates.length > 1 && !busyDay(date)
  const columns = `var(--plan-gutter, 44px) ${dates.map(date => (narrow(date) ? 'minmax(0, 0.45fr)' : 'minmax(0, 1fr)')).join(' ')}`
  const gridStyle: CSSProperties = { gridTemplateColumns: columns }

  const hours: ReactElement[] = []
  for (let hour = Math.ceil(from / 60); hour * 60 <= to; hour += 1) {
    if (hour * 60 > from && hour * 60 < to) {
      hours.push(<span key={hour} className="db-plan-cal-hour" style={{ top: y(hour * 60) }}>{`${String(hour).padStart(2, '0')}:00`}</span>)
    }
  }

  const pointerDown = (date: LocalDate) => (event: PointerEvent<HTMLDivElement>): void => {
    if (props.mode !== 'input' || event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('.db-plan-win') !== null) return
    const col = event.currentTarget
    const rect = col.getBoundingClientRect()
    // 今天已经过去的时段不能铺可用时间：起点、终点都吸到现在以后。
    const floor = date === today ? Math.max(from, Math.ceil(nowMin / STEP) * STEP) : date < today ? to : from
    const at = (clientY: number): number => {
      const minutes = Math.round((from + ((clientY - rect.top) / hourPx) * 60) / STEP) * STEP
      return Math.max(floor, Math.min(to, minutes))
    }
    const start = at(event.clientY)
    dragRef.current = { date, start, end: start, floor }
    event.preventDefault()
    try {
      col.setPointerCapture(event.pointerId)
    } catch {
      // 隐藏窗口里的合成事件可能没有可捕获的指针。
    }
    setDrag({ date, from: start, to: start })
  }
  const pointerMove = (date: LocalDate) => (event: PointerEvent<HTMLDivElement>): void => {
    const origin = dragRef.current
    if (origin === null) return
    const rect = event.currentTarget.getBoundingClientRect()
    origin.end = Math.max(origin.floor, Math.min(to, Math.round((from + ((event.clientY - rect.top) / hourPx) * 60) / STEP) * STEP))
    setDrag({ date, from: origin.start, to: origin.end })
  }
  const pointerUp = (date: LocalDate) => (): void => {
    const origin = dragRef.current
    dragRef.current = null
    setDrag(null)
    if (origin === null || props.mode !== 'input') return
    const start = Math.min(origin.start, origin.end)
    const end = Math.max(origin.start, origin.end)
    // 只是点了一下：不新建（新建要拖动，或点日期头）。
    if (end - start < STEP) return
    props.onDrag(date, start, end)
  }

  const onWindowKeyDown = (key: number) => (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (props.mode !== 'input') return
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault()
      props.onRemove(key)
    }
  }

  const head = dates.map((date) => {
    const isToday = date === today
    const day = Number(date.slice(8))
    const weekday = dayLabel(locale, date).slice(6)
    const inner = (
      <>
        <span className="db-plan-cal-wd">{weekday}</span>
        <span className="db-plan-cal-date">{day}</span>
      </>
    )
    if (props.mode === 'input') {
      const add = t('plan.addWindowFor', { day: dayLabel(locale, date) })
      const count = (segments.get(date) ?? []).length
      return (
        <button
          key={date}
          type="button"
          className="db-plan-cal-day"
          data-today={isToday ? '' : undefined}
          aria-current={isToday ? 'date' : undefined}
          data-roving="plan-days"
          data-fk={`planDay:${date}`}
          tabIndex={-1}
          aria-label={count > 0 ? t(pluralUiKey(locale, 'plan.dayAria', count), { label: add, n: count }) : add}
          title={[add, ...(segments.get(date) ?? []).map(tipOf)].join('\n')}
          onClick={() => {
            props.onAdd(date)
          }}
        >
          {inner}
          <Icon name="plus" className="db-icon-12 db-plan-cal-plus" />
        </button>
      )
    }
    const isNarrow = narrow(date)
    return (
      <div key={date} className="db-plan-cal-day" data-today={isToday ? '' : undefined} data-narrow={isNarrow ? '' : undefined} title={isNarrow ? weekday : undefined}>
        {inner}
      </div>
    )
  })

  const cols = dates.map((date) => {
    const daySegments = segments.get(date) ?? []
    const parts: ReactElement[] = []
    // 可用时间的白纸。
    const spans: Array<{ key: string | number; start: number; end: number; bad: boolean; row: WindowRow | null }> = []
    if (props.mode === 'input') {
      for (const row of props.windows[date] ?? []) {
        const span = windowSpan(row, 60)
        spans.push({ key: row.key, start: span.start, end: span.end, bad: span.bad, row })
      }
    } else {
      props.windows.filter(window => window.date === date).forEach((window, index) => {
        spans.push({ key: `w${index}`, start: window.startMin, end: window.endMin, bad: false, row: null })
      })
    }
    const labelAt: Array<[number, number]> = []
    const badAt: Array<[number, number]> = []
    for (const span of spans) {
      parts.push(
        <div
          key={`paper-${span.key}`}
          className="db-plan-paper"
          data-invalid={span.bad ? '' : undefined}
          style={{ top: y(span.start), height: Math.max(4, y(span.end) - y(span.start)) }}
        />,
      )
      if (props.mode === 'input') {
        if (span.bad) badAt.push([span.start, Math.max(span.end, span.start + 60)])
        else labelAt.push([span.start, span.start + 35])
      }
    }
    // 已有安排。
    const items = existingItems(daySegments)
    const drafts = props.mode === 'draft' ? props.drafts.filter(draft => draft.date === date) : []
    const layout = layoutColumns([
      ...items.map(item => ({ id: item.id, startMin: item.startMin, endMin: item.endMin })),
      ...drafts.map(draft => ({ id: `dft:${draft.key}`, startMin: draft.startMin, endMin: draft.endMin })),
    ])
    const position = (id: string): CSSProperties => {
      const placed = layout.get(id)
      return placed === undefined || placed.cols <= 1
        ? {}
        : { left: `calc(2px + (100% - 4px) * ${placed.col} / ${placed.cols})`, width: `calc((100% - 4px) / ${placed.cols} - 2px)` }
    }
    for (const item of items) {
      if (item.endMin <= from || item.startMin >= to) continue
      const top = y(item.startMin)
      const height = Math.max(3, y(item.endMin) - top)
      const under = input && labelAt.some(([a, z]) => item.startMin >= a && item.startMin < z)
      let title: string
      let cls: string
      let tip: string
      let time = ''
      if (item.kind === 'many') {
        title = t('plan.cal.many', { n: item.segments.length })
        // 日常块挂了项目就用项目色，没挂项目才用绿色斜纹（V0.1.5）
        cls = item.segments.every(segment => segment.item.block.kind === 'routine' && segment.item.projectColor === null) ? 'db-plan-blk-routine' : 'db-pc-none'
        tip = item.segments.map(tipOf).join('\n')
        time = `${minutesText(item.startMin)}–${minutesText(item.endMin)}`
      } else {
        const { block, projectColor } = item.segment.item
        title = titleOf(item.segment)
        cls = block.kind === 'routine' && projectColor === null ? 'db-plan-blk-routine' : colorClass(projectColor)
        tip = tipOf(item.segment)
      }
      // 半小时的块写不下 14 的一行：紧排成 12 的一行；再矮就不写字。被时段标签压住的让出一行。
      const tight = !under && height >= 12 && height < LINE + 2
      const room = tight ? 1 : Math.floor((height - 2) / LINE) - (under ? 1 : 0)
      const lines = Math.max(0, Math.min(3, room - (time !== '' && room >= 2 ? 1 : 0)))
      const covered = badAt.some(([a, z]) => item.startMin < z && item.endMin > a)
      parts.push(
        <div
          key={item.id}
          className={`db-plan-blk ${cls}`}
          data-many={item.kind === 'many' ? '' : undefined}
          data-under={under ? '' : undefined}
          data-tight={tight ? '' : undefined}
          aria-hidden="true"
          title={tip}
          style={{ top, height, ...position(item.id) }}
        >
          {lines >= 1 && !covered
            ? (
              <>
                <span className="db-plan-blk-title" style={{ WebkitLineClamp: lines }}>{title}</span>
                {time !== '' && room >= 2 ? <span className="db-plan-blk-time">{time}</span> : null}
              </>
            )
            : null}
        </div>,
      )
    }
    // 整段在周历可见范围以前的窗口（比如 05:00–06:00）画不出来位置：只剩列顶一条细线会被看成 07:00 左右的一小段，
    // 在列顶写明「07:00 前有 N 段」（窗口本身照样计入合计、发给模型）
    if (props.mode === 'input') {
      const early = spans.filter(span => span.end <= from).length
      if (early > 0) {
        parts.push(<div key="early" className="db-plan-early" aria-hidden="true">{t('plan.cal.early', { time: minutesText(from), n: early })}</div>)
      }
    }
    // 已经过去的时段：今天现在以前、更早的日子整列，盖一层浅斜纹。
    if (date < today) parts.push(<div key="past" className="db-plan-past" style={{ height: total }} aria-hidden="true" />)
    else if (date === today && nowMin > from) parts.push(<div key="past" className="db-plan-past" style={{ height: y(nowMin) }} aria-hidden="true" />)
    // 可用时间的框（输入周历里是按钮）。
    if (props.mode === 'input') {
      for (const span of spans) {
        const { row } = span
        if (row === null) continue
        const top = y(span.start)
        const height = Math.max(4, y(span.end) - top)
        const label = `${dayLabel(locale, date)} ${row.start}–${row.end}`
        const past = date < today || (date === today && span.end <= nowMin)
        const overlaps = span.bad ? [] : overlapping(daySegments, span.start, span.end)
        const names = overlaps.slice(0, 3).map(segment => `「${titleOf(segment)}」${minutesText(segment.startMin)}–${minutesText(segment.endMin)}`).join(t('plan.listSep'))
          + (overlaps.length > 3 ? t('plan.andMore', { n: overlaps.length }) : '')
        const aria = t('plan.winAria', { label }) + (span.bad ? t('plan.winAriaBad') : '') + (past ? t('plan.winAriaPast') : '')
          + (overlaps.length > 0 ? t(pluralUiKey(locale, 'plan.winAriaOverlap', overlaps.length), { n: overlaps.length, list: names }) : '')
        const tip = [label + (span.bad ? t('plan.winAriaBad') : ''), ...(overlaps.length > 0 ? [t(pluralUiKey(locale, 'plan.winTipOverlap', overlaps.length), { n: overlaps.length }), ...overlaps.map(tipOf)] : [])].join('\n')
        parts.push(
          <button
            key={`win-${row.key}`}
            type="button"
            className="db-plan-win"
            aria-pressed={props.selected === row.key}
            data-invalid={span.bad ? '' : undefined}
            data-past={past ? '' : undefined}
            data-roving="plan-wins"
            data-fk={`planWin:${row.key}`}
            tabIndex={-1}
            aria-label={aria}
            aria-keyshortcuts="Enter Backspace"
            title={tip}
            style={{ top, height }}
            onClick={(event) => {
              props.onSelect(row.key, event.detail === 0)
            }}
            onKeyDown={onWindowKeyDown(row.key)}
          >
            {height >= 13 ? <span className="db-plan-win-time">{span.bad ? t('plan.winBadShort') : `${row.start}–${row.end}`}</span> : null}
          </button>,
        )
      }
    }
    // 草案块。
    for (const draft of drafts) {
      if (draft.endMin <= from || draft.startMin >= to) continue
      const top = y(draft.startMin)
      const height = Math.max(6, y(draft.endMin) - top)
      const placed = layout.get(`dft:${draft.key}`)
      const small = (placed !== undefined && placed.cols > 1) || draft.endMin - draft.startMin < 60
      const warn = draft.state === 'problem' || draft.state === 'blocked'
      const tight = height >= 12 && height < LINE + 2
      const room = tight ? 1 : Math.floor((height - 2) / LINE)
      const showTime = room >= 3
      const lines = Math.min(3, room - (showTime ? 1 : 0))
      const time = `${minutesText(draft.startMin)}–${minutesText(draft.endMin)}`
      let flag: ReactElement
      if (small) flag = <span className="db-plan-dft-dot" data-warn={warn ? '' : undefined} aria-hidden="true" />
      else if (warn) flag = <span className="db-plan-dft-flag" aria-hidden="true"><Icon name="warning" className="db-icon-12" /></span>
      else flag = <span className="db-plan-dft-ai" aria-hidden="true"><Sparkle /></span>
      parts.push(
        <div
          key={`dft-${draft.key}`}
          className={`db-plan-dft ${draft.pc}`}
          data-state={draft.state}
          data-small={small ? '' : undefined}
          data-tight={tight ? '' : undefined}
          data-hover={hovered === draft.key ? '' : undefined}
          data-key={draft.key}
          title={`${t(DRAFT_TIPS[draft.state])} · ${time} · ${draft.title}`}
          style={{ top, height, ...position(`dft:${draft.key}`) }}
          onClick={() => {
            onPick?.(draft.key)
          }}
        >
          {flag}
          {lines >= 1 ? <span className="db-plan-dft-title" style={{ WebkitLineClamp: lines }}>{draft.title}</span> : null}
          {showTime ? <span className="db-plan-dft-time">{time}</span> : null}
        </div>,
      )
    }
    if (props.mode === 'input' && drag !== null && drag.date === date) {
      const start = Math.min(drag.from, drag.to)
      const end = Math.max(drag.from, drag.to)
      parts.push(
        <div key="ghost" className="db-plan-ghost" style={{ top: y(start), height: Math.max(4, y(end) - y(start)) }}>
          <span>{end > start ? `${minutesText(start)}–${minutesText(end)}` : ''}</span>
        </div>,
      )
    }
    if (date === today && nowMin > from && nowMin < to) parts.push(<div key="now" className="db-plan-now" style={{ top: y(nowMin) }} aria-hidden="true" />)
    return (
      <div
        key={date}
        className="db-plan-cal-col"
        data-day={date}
        data-input={input ? '' : undefined}
        data-today={date === today ? '' : undefined}
        style={{ backgroundSize: `100% ${hourPx}px` }}
        {...(input
          ? {
            onPointerDown: pointerDown(date),
            onPointerMove: pointerMove(date),
            onPointerUp: pointerUp(date),
            onPointerCancel: pointerUp(date),
          }
          : {})}
      >
        {parts}
      </div>
    )
  })

  let tag: ReactElement | null = null
  if (props.mode === 'input' && drag !== null) {
    const index = dates.indexOf(drag.date)
    if (index >= 0) {
      const start = Math.min(drag.from, drag.to)
      const end = Math.max(drag.from, drag.to)
      const style = { '--i': index, '--n': dates.length, top: y(drag.to) } as CSSProperties
      tag = <span className="db-plan-dragtag" data-left={index === dates.length - 1 ? '' : undefined} style={style}>{end > start ? `${minutesText(start)}–${minutesText(end)}` : minutesText(start)}</span>
    }
  }
  const empty = props.mode === 'input' && drag === null && dates.every(date => (props.windows[date] ?? []).length === 0)

  return (
    <div
      ref={root}
      className="db-plan-cal"
      data-mode={props.mode}
      data-single={dates.length === 1 ? '' : undefined}
      {...(props.mode === 'draft' ? { 'aria-hidden': true } : { role: 'group', 'aria-label': t('plan.cal.label') })}
      onFocus={roving.onFocus}
      onKeyDown={roving.onKeyDown}
    >
      <div className="db-plan-cal-head" style={gridStyle}>
        <span />
        {head}
      </div>
      <div className="db-plan-cal-body" style={{ ...gridStyle, height: total }}>
        <div className="db-plan-cal-hours">{hours}</div>
        {cols}
        {tag}
        {empty
          ? (
            <div className="db-plan-cal-empty" aria-hidden="true">
              <span>
                <Icon name="plus" className="db-icon-12" />
                {t('plan.cal.emptyHint')}
              </span>
            </div>
          )
          : null}
      </div>
    </div>
  )
}
