// 别的页面按 ⌘J：底部居中浮出正在商量的那一段（原话只留一行），没有就是一个新的输入框，上面一行说还有几段没确认。
// 写入后浮窗收起，「已写入 2 条　撤回」用提示气泡说（MainApp 里接的 hooks.wrote）。
// 挂在 body 上：对话框会把 .db-app 里的兄弟节点设成 inert，挂在里面就点不到。位置和让出的高度由 float-room.ts 量。

import { useEffect, useLayoutEffect, useRef, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { pluralTalkKey } from '../../../shared/i18n/talk.ts'
import { run } from '../api.ts'
import { useTalkT } from '../i18n.ts'
import { useController, useMain, useToday } from '../main/hooks.ts'
import { agentStore, closeFloat, draftOf, NEW, openDay, resume, useAgent, useParked } from './client.ts'
import { Composer } from './Composer.tsx'
import { useEnv } from './env.ts'
import { lostFocus } from './next-focus.ts'
import { Segment } from './Segment.tsx'
import { labelWord } from './words.ts'

/** 读屏播报的那一句也放在这里：它一直在。 */
export function FloatHost(): ReactElement {
  const aloud = useAgent(s => s.aloud)
  const open = useAgent(s => s.floatOpen)
  const talkId = useAgent(s => s.openId)
  const page = useMain(s => s.page)
  const controller = useController()
  // 点预览里的日期：日历翻过去看那天；不在日历页上就不能点
  const look = page.name === 'week' || page.name === 'month' ? (date: string): void => { controller.navigate({ ...page, date }, { keepBack: true }) } : undefined
  // 换到首页：同一段不在两处同时展开
  useEffect(() => { if (page.name === 'home') closeFloat() }, [page])
  // 收起以后焦点还给呼出它之前的地方，不然掉到 body，键盘接不下去。呼出时光标要等下一拍才进输入框，这里拿到的还是原来的
  const from = useRef<Element | null>(null)
  useLayoutEffect(() => {
    if (open) { from.current = document.activeElement; return }
    const back = from.current
    from.current = null
    if (back instanceof HTMLElement && back.isConnected && lostFocus()) back.focus({ preventScroll: true })
  }, [open])
  useEffect(() => {
    if (!open) return undefined
    // 空着的新框，点外面就收起；写了字的、正在商量的留着
    const onDown = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('.db-tk-float, .db-popover') !== null) return
      if (agentStore.getState().openId === null && draftOf(NEW).trim() === '') closeFloat()
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [open])
  return createPortal(
    <>
      <div className="db-tk-aloud" role="status" aria-live="polite">{aloud}</div>
      {open ? <div className="db-tk-float" data-tk-scroll="">{talkId === null ? <><Waiting /><Composer talkId={null} variant="float" /></> : <Segment talkId={talkId} onDay={look} />}</div> : null}
    </>,
    document.body,
  )
}

/** 「还有 2 段没确认 ›」：一段就在这里接着商量，几段去「今天」里看。 */
function Waiting(): ReactElement | null {
  const { locale, tz } = useEnv(), t = useTalkT(), today = useToday()
  const parked = useParked()
  const first = parked[0]
  if (first === undefined) return null
  return (
    <button type="button" className="db-tk-parked" onClick={() => { if (parked.length === 1) run(resume(first.id)); else openDay(today) }}>
      <span className="db-ag-ask-dot" aria-hidden="true" />{parked.length === 1 ? <span className="db-truncate">{t('talk.home.parkedOne', { title: labelWord(locale, first, tz, today) })}</span> : t(pluralTalkKey(locale, 'talk.home.parked', parked.length), { count: parked.length })}
    </button>
  )
}
