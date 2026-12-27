// 一天一个对话（V0.1.9 design/day-talk.md，维护者 2026-12-27 定）：当天说的话都进同一个 dsh 会话，模型记得今天聊过的；零点之后第一句换新的，
// 也可以手动点「新对话」。和页面上的一段一段无关：那是按「写入、算了」分的，只管怎么显示。
//
// 记在 meta 里（TALK_CHAT_KEY），重启后接着用；不进导出，恢复、清除数据时清掉。
// id 是我们自己的编号（dsh 的会话 ID 要等它建好才有，会话没了还会另建），内置 MCP 的地址也按它分，所以长得和对话 ID 一样。
// back 是刚点「新对话」之前的那个：说下一句之前还能接回去。

import type { DatabaseSync } from 'node:sqlite'
import type { TalkChat } from '../../../../shared/talk.ts'
import type { Id, LocalDate } from '../../../../shared/types.ts'
import { v, validate } from '../../../../shared/validate.ts'
import { newId } from '../../store/ids.ts'
import { TALK_CHAT_KEY } from '../../store/schema.ts'
import { exec, one } from '../sql.ts'

interface Line {
  id: Id
  /** 还没说过话是 null。 */
  sessionId: string | null
}

interface Mark extends Line {
  date: LocalDate
  back: Line | null
}

const LINE = { id: v.string({ min: 1 }), sessionId: v.nullable(v.string({ min: 1 })) }
const MARK = v.object({ ...LINE, date: v.string(), back: v.nullable(v.object(LINE)) })

export interface DayChat {
  /** 现在的对话：给模型的这一轮用它。 */
  current(): Line
  view(): TalkChat
  /** 话已经交给 dsh：不能再接回刚才的了。 */
  spoke(): void
  /** dsh 会话建好了，或者换了一个。id 是这一轮发出去时的对话；期间换过新的就不算。 */
  started(id: Id, sessionId: string): void
  /** 开一个新的；这个还没说过话时什么都不做。 */
  renew(): void
  /** 接回刚才的那个。 */
  restore(): boolean
  /** 从头开始，也不能接回去：能看到的内容收窄了，前面读到过的正文不能再跟着每句话发出去。 */
  forget(): void
}

export function createDayChat(db: DatabaseSync, today: () => LocalDate): DayChat {
  function save(mark: Mark): Mark {
    exec(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', TALK_CHAT_KEY, JSON.stringify(mark))
    return mark
  }

  /** 每次现读：恢复数据会把它清掉。读坏了、过了零点都换新的。 */
  function read(): Mark {
    const value = one(db, 'SELECT value FROM meta WHERE key = ?', TALK_CHAT_KEY)?.['value']
    let saved: unknown = null
    try {
      saved = typeof value === 'string' ? JSON.parse(value) : null
    } catch {
      // 当成没有
    }
    if (validate(MARK, saved) === null && (saved as Mark).date === today()) return saved as Mark
    return save({ id: newId('talk'), sessionId: null, date: today(), back: null })
  }

  return {
    current: () => {
      const { id, sessionId } = read()
      return { id, sessionId }
    },
    view: () => {
      const { sessionId, back } = read()
      return { started: sessionId !== null, back: back !== null }
    },
    spoke: () => {
      const mark = read()
      if (mark.back !== null) save({ ...mark, back: null })
    },
    started: (id, sessionId) => {
      const mark = read()
      if (mark.id === id && mark.sessionId !== sessionId) save({ ...mark, sessionId })
    },
    renew: () => {
      const { id, sessionId, date } = read()
      if (sessionId !== null) save({ id: newId('talk'), sessionId: null, date, back: { id, sessionId } })
    },
    restore: () => {
      const { back, date } = read()
      if (back === null) return false
      save({ ...back, date, back: null })
      return true
    },
    forget: () => {
      save({ id: newId('talk'), sessionId: null, date: today(), back: null })
    },
  }
}
