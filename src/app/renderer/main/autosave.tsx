// 自动保存（V0.1.5）：任务说明、笔记正文这类随时可改的长文本。停止输入 800ms 后保存，失焦、切换、关闭（卸载）时立即补存。
// 保存中、已保存、失败用一行小字说明；失败时内容留在编辑框里，可以重试，接着输入也会再试。
// 卸载时还没存上的内容照样发出去；那时已经没有地方显示状态，失败就弹一条带「重试」的气泡，不让用户的字悄悄丢掉（红线 1）。

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { errorInfoOf, isErrorCode } from '../api.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { Button } from '../ui/Button.tsx'
import { useController } from './hooks.ts'

export const AUTOSAVE_DELAY = 800

export type AutosaveStatus =
  | { state: 'idle' | 'saving' | 'saved' }
  | { state: 'failed'; error: ErrorInfo }

export interface Autosave {
  /** 编辑框里的内容（受控）。 */
  text: string
  status: AutosaveStatus
  /** 编辑框的 onChange：改内容并重新计时。 */
  change: (text: string) => void
  /** 立即保存还没存上的内容（失焦、重试）；没有改动时什么都不做。 */
  flush: () => void
  /** 放在编辑框外层元素上：输入法组字期间不保存（见下面 persist 的注释）。 */
  compositionProps: {
    onCompositionStart: () => void
    onCompositionEnd: () => void
  }
}

/**
 * saved 是数据里现在的值，save 把一段内容写进去（调用方负责 bump）。
 * 数据里的值变了（别处改的、主进程规整过的），而这里没有没存上的改动时，编辑框跟着换成新值；有改动时以用户正在写的为准。
 */
export function useAutosave(saved: string, save: (text: string) => Promise<unknown>): Autosave {
  const controller = useController()
  const t = useT()
  const [text, setText] = useState(saved)
  const [status, setStatus] = useState<AutosaveStatus>({ state: 'idle' })
  // 计时器回调、卸载时都要读最新的内容，放进 ref；保存中的那一次没结束前不再发第二次，结束后有新改动再接着存。
  const box = useRef({
    text: saved, saved, timer: null as ReturnType<typeof setTimeout> | null, running: false, mounted: true,
    // composing：输入法正在组字；pending：组字期间到点或失焦，等组字结束再存。
    composing: false, pending: false,
  })
  const latest = useRef({ save, controller, t })
  useLayoutEffect(() => {
    latest.current = { save, controller, t }
  })

  const persist = (): void => {
    const s = box.current
    if (s.timer !== null) {
      clearTimeout(s.timer)
      s.timer = null
    }
    // MarkdownEditor 在组字期间也会回报 onChange（内容里带着拼音）。选候选词时停顿超过 800ms 就会把半截拼音写进数据库，
    // 还会 bump 让整页重读一次。组字期间只记下要存，compositionend 后再计时。卸载时不等：编辑框没了，有什么存什么，不丢字。
    if (s.composing && s.mounted) {
      s.pending = true
      return
    }
    if (s.running || s.text === s.saved) return
    const value = s.text
    const { save: write } = latest.current
    s.running = true
    if (s.mounted) setStatus({ state: 'saving' })
    write(value).then(
      () => {
        s.running = false
        s.saved = value
        // 保存的这段时间里又改了、而计时器已经错过（它在保存中到点，被上面挡回去了）：马上接着存。
        if (s.text !== s.saved && s.timer === null) {
          persist()
          return
        }
        if (s.mounted) setStatus({ state: 'saved' })
      },
      (error: unknown) => {
        s.running = false
        if (s.mounted) {
          setStatus({ state: 'failed', error: errorInfoOf(error) })
          return
        }
        lost(error)
      },
    )
  }

  /**
   * 卸载后才失败：编辑框已经不在了，气泡说明原因并给「重试」。对象已被删除（用户确认删掉的）时不再提示。
   * 重试存的是最新内容 s.text，不是失败的那一份：保存途中又打了字、随即关栏时，卸载那次补存被 running 挡回，后打的字只在 s.text 里。
   */
  const lost = (error: unknown): void => {
    if (isErrorCode(error, 'daybook/not-found')) return
    const { save: write, controller: main, t: translate } = latest.current
    const reason = describeError(main.state.locale, errorInfoOf(error))
    main.toast(translate('autosave.lost', { reason }), 'error', {
      label: translate('autosave.retry'),
      run: () => {
        const s = box.current
        const value = s.text
        write(value).then(
          () => {
            s.saved = value
          },
          (again: unknown) => {
            lost(again)
          },
        )
      },
    })
  }

  useEffect(() => {
    const s = box.current
    s.mounted = true
    return () => {
      // 切换任务、关闭详情栏或 Sheet：立刻把没存上的发出去。
      s.mounted = false
      persist()
    }
    // 只在挂载、卸载时：persist 读的都是 ref。
  }, [])

  useEffect(() => {
    const s = box.current
    if (saved === s.saved || s.running || s.timer !== null || s.text !== s.saved) return
    s.text = saved
    s.saved = saved
    setText(saved)
  }, [saved])

  return {
    text,
    status,
    change: (next) => {
      const s = box.current
      s.text = next
      setText(next)
      if (s.timer !== null) clearTimeout(s.timer)
      s.timer = setTimeout(persist, AUTOSAVE_DELAY)
    },
    flush: persist,
    compositionProps: {
      onCompositionStart: () => {
        box.current.composing = true
      },
      onCompositionEnd: () => {
        const s = box.current
        s.composing = false
        if (!s.pending) return
        s.pending = false
        // 组字结束算一次输入：照常计时，等 CodeMirror 把上屏的字回报完再存（马上存可能存到上屏前的那一份）。
        if (s.timer !== null) clearTimeout(s.timer)
        s.timer = setTimeout(persist, AUTOSAVE_DELAY)
      },
    },
  }
}

/** 编辑框下的一行小字：正在保存 / 已保存 / 没有保存上（带「重试」）。没有改动过时不占地方。 */
export function SaveStatus({ status, onRetry }: { status: AutosaveStatus; onRetry: () => void }): ReactElement {
  const t = useT()
  const locale = useLocale()
  return (
    <div className="db-save-status" aria-live="polite" data-state={status.state}>
      {status.state === 'saving' ? t('autosave.saving') : null}
      {status.state === 'saved' ? t('autosave.saved') : null}
      {status.state === 'failed'
        ? (
          <>
            <span role="alert">{t('autosave.failed', { reason: describeError(locale, status.error) })}</span>
            <Button size="sm" variant="quiet" label={t('autosave.retry')} onClick={onRetry} />
          </>
        )
        : null}
    </div>
  )
}
