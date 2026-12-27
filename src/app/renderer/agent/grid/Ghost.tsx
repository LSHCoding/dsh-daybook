// 日历上还没确认的一块。正展开的那一段：带编号，和预览清单互相描边，拖动、拉长、× 都是在改预览。放着的：只有虚线边，点它展开所属的那段。
// 拖动的手势在 DayGrid。

import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactElement } from 'react'
import type { TalkItem } from '../../../../shared/talk.ts'
import { formatLocalTime } from '../../../../shared/time.ts'
import type { Id } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { minuteLabel } from '../../calendar.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useTalkT } from '../../i18n.ts'
import { useMain, useToday } from '../../main/hooks.ts'
import { Icon } from '../../ui/icons.tsx'
import { remove, setHot, showTalk, useAgent } from '../client.ts'
import { itemAloud, nth, whenWord } from '../words.ts'
import type { Ghost } from './open-ops.ts'

export interface GhostChipProps {
  ghost: Ghost
  /** 专注画在右边的轨道上，其余是计划块。 */
  rail?: boolean
  startMin: number
  /** 高度（px），决定字怎么排。 */
  height: number
  tiny: boolean
  full: boolean
  cols: number
  style: CSSProperties
  dragging: boolean
  suppressClick: { current: boolean }
  onDown: (event: ReactPointerEvent<HTMLElement>) => void
}

/** 点虚线块：展开着的就到清单里那一行，放着的展开那一段。 */
export function pick(ghost: Pick<Ghost, 'talkId' | 'open' | 'item'>): void {
  if (!ghost.open) {
    showTalk(ghost.talkId)
    return
  }
  setHot(ghost.talkId, ghost.item.n)
  document.querySelector<HTMLElement>(`.db-tk-seg[data-talk="${ghost.talkId}"] .db-tk-preview[data-live] .db-tk-item[data-n="${ghost.item.n}"]`)?.focus()
}

export function GhostChip({
  ghost, rail = false, startMin, height, tiny, full, cols, style, dragging, suppressClick, onDown,
}: GhostChipProps): ReactElement {
  const talkT = useTalkT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { item, talkId, open } = ghost
  const hot = useAgent(state => state.hot?.talkId === talkId && state.hot.n === item.n)
  const rough = item.endAt === undefined
  const when = rough ? talkT('talk.aloud.open', { start: formatLocalTime(ghost.startAt, tz) }) : whenWord(locale, ghost.startAt, ghost.endAt, tz, today)
  const color = item.project?.color ?? null
  const removeIt = (): void => {
    run(remove(talkId, item.n))
  }
  return (
    <div
      className={`${rail ? 'db-trace' : 'db-block'} db-ag-ghost ${item.kind === 'routine' && color === null ? 'db-ag-ghost-routine' : colorClass(color)}`}
      data-ghost={ghost.id}
      data-n={open ? item.n : undefined}
      data-open={open ? '' : undefined}
      data-stale={open && ghost.stale ? '' : undefined}
      data-rough={rough ? '' : undefined}
      data-hot={hot ? '' : undefined}
      data-size={height < 30 ? 'xs' : height < 44 ? 's' : 'm'}
      data-tiny={tiny ? '' : undefined}
      data-full={full ? '' : undefined}
      data-cols={!rail && cols > 1 ? '' : undefined}
      data-lanes={rail && cols > 1 ? '' : undefined}
      data-dragging={dragging ? '' : undefined}
      style={style}
      title={`${when} · ${item.title}\n${talkT(open ? 'talk.grid.dragTip' : 'talk.grid.openTip')}`}
      onPointerDown={onDown}
      onMouseEnter={open
        ? () => {
          setHot(talkId, item.n)
        }
        : undefined}
      onMouseLeave={open
        ? () => {
          setHot(null)
        }
        : undefined}
    >
      <button
        type="button"
        className="db-ag-ghost-hit"
        aria-label={talkT('talk.grid.pendingAria', { what: open ? itemAloud(locale, item, tz) : `${item.title} · ${when}` })}
        onKeyDown={(event) => {
          if (event.key !== 'Backspace' && event.key !== 'Delete') return
          event.preventDefault()
          removeIt()
        }}
        onClick={(event) => {
          event.stopPropagation()
          // ⌘点（别的系统是 Ctrl 点）是多选已有的块，虚线块不参加
          if (!suppressClick.current && !event.metaKey && !event.ctrlKey) pick(ghost)
        }}
      />
      <span className={rail ? 'db-trace-title' : 'db-block-title'}>
        {open ? <b className="db-tk-num">{item.n}</b> : null}
        <span className="db-block-name">{item.done === true ? <TickedTitle title={item.title} /> : item.title}</span>
        {tiny ? null : <>{' '}<span className="db-block-time">{minuteLabel(startMin)}</span></>}
        {rough && !tiny ? <>{' '}<b className="db-tk-gap">{talkT('talk.preview.howLong')}</b></> : null}
      </span>
      {open
        ? (
          <button
            type="button"
            className="db-ag-ghost-x"
            tabIndex={-1}
            aria-label={talkT('talk.grid.removeItem', { item: nth(locale, [item.n]) })}
            title={talkT('talk.grid.remove')}
            onPointerDown={(event) => {
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              removeIt()
            }}
          >
            <Icon name="close" className="db-icon-12" />
          </button>
        )
        : null}
      <span className="db-block-resize" aria-hidden="true" />
    </div>
  )
}

/** 写入后会标为完成的：勾和标题最后一个字绑在一起，不然标题刚好占满一行时，勾会自己掉到下一行。 */
function TickedTitle({ title }: { title: string }): ReactElement {
  // 按看得见的字切，表情、带音调的字不会被切开
  const chars = Array.from(new Intl.Segmenter().segment(title), part => part.segment)
  return (
    <>
      {chars.slice(0, -1).join('')}
      <span className="db-tk-ticked">{chars.at(-1)}<Icon name="check" className="db-tk-tick" /></span>
    </>
  )
}

/** 截止栏里还没确认的一条。 */
export function DueGhost({ talkId, item }: { talkId: Id; item: TalkItem }): ReactElement {
  const talkT = useTalkT()
  const open = useAgent(state => state.openId === talkId)
  const hot = useAgent(state => state.hot?.talkId === talkId && state.hot.n === item.n)
  return (
    <button
      type="button"
      className={`db-due db-tk-due ${colorClass(item.project?.color ?? null)}`}
      data-hot={hot ? '' : undefined}
      title={talkT('talk.grid.duePending', { title: item.title })}
      onMouseEnter={open
        ? () => {
          setHot(talkId, item.n)
        }
        : undefined}
      onMouseLeave={open
        ? () => {
          setHot(null)
        }
        : undefined}
      onClick={() => {
        pick({ talkId, open, item })
      }}
    >
      {open ? <b className="db-tk-num">{item.n}</b> : null}<span className="db-truncate">{item.title}</span>
    </button>
  )
}
