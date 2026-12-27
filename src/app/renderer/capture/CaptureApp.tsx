// 快速记录小窗的界面（需求 5.6；V0.1.9 talk-spec 8）：没在商量时是一个空框（上面一行「上一段」），说完就地换成那一段：
// 你的话留一行、预览、按钮、接着说。和主窗口用同一个输入框、同一个段（agent/Composer.tsx、Segment.tsx）。
// 框下面一行提示或错误；保存后留在原地时写「已保存到 …　查看」。窗口高度跟着内容走，超过 MAX 在里面滚；里面的菜单比窗口高时临时撑高。

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from 'react'
import { tCommon } from '../../../shared/i18n/common.ts'
import { tTalk } from '../../../shared/i18n/talk.ts'
import { Composer } from '../agent/Composer.tsx'
import { startAgent, useAgent } from '../agent/client.ts'
import { Segment } from '../agent/Segment.tsx'
import { firstSayWord } from '../agent/words.ts'
import { chosenName } from '../ai.ts'
import { targetText } from '../format.ts'
import { describeError, LocaleContext, useLocale, useT } from '../i18n.ts'
import { AiNotice } from '../main/ai/AiNotice.tsx'
import { MainContext } from '../main/hooks.ts'
import { CAPTURE_SHORTCUTS, formatShortcut } from '../shortcuts.ts'
import { Button } from '../ui/Button.tsx'
import { ErrorBoundary } from '../ui/ErrorBoundary.tsx'
import { Icon } from '../ui/icons.tsx'
import { TargetPicker } from '../ui/TargetPicker.tsx'
import { labelText, pageForEntry, type CaptureController, type CaptureViewState } from './controller.ts'
import { LastTurn } from './LastTurn.tsx'

/** 小窗最高这么高，再长在里面滚。 */
const MAX_HEIGHT = 560
/** 菜单（浮层）最高按这么算，下面留一点边：选模型的菜单有两家、五六个模型时正好放得下。 */
const MENU_HEIGHT = 360
const MENU_MARGIN = 18
/** 离底这么几个像素以内算停在最后一行：框里最后一行下面本来就有一点零头。 */
const AT_END = 6

function useCapture<T>(controller: CaptureController, select: (state: CaptureViewState) => T): T {
  return useSyncExternalStore(controller.store.subscribe, () => select(controller.store.getState()))
}

export function CaptureApp({ controller }: { controller: CaptureController }): ReactElement {
  const locale = useCapture(controller, state => state.locale)
  const focusSeq = useCapture(controller, state => state.focusSeq)
  useEffect(() => startAgent(controller.api, controller.hooks), [controller])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      controller.handleKeydown(event)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [controller])
  return (
    <MainContext.Provider value={controller.lite}>
      <LocaleContext.Provider value={locale}>
        {/* 渲染出错时不能整窗空白：写过的内容在总控里，留一句说明和「重试」；Esc 的监听在边界外，照常能隐藏。每次呼出也再试一次。 */}
        <ErrorBoundary name="capture" resetKey={focusSeq} fallback={reset => <CaptureFailed onRetry={reset} />}>
          <CaptureView controller={controller} />
        </ErrorBoundary>
      </LocaleContext.Provider>
    </MainContext.Provider>
  )
}

function CaptureFailed({ onRetry }: { onRetry: () => void }): ReactElement {
  const t = useT()
  return (
    <div className="db-capture">
      <div className="db-capture-failed" role="alert" data-testid="capture-failed">
        <span>{t('capture.renderFailed')}</span>
        <Button size="sm" label={t('settings.failed.retry')} onClick={onRetry} />
      </div>
    </div>
  )
}

interface Notice {
  role: 'alert' | 'status'
  tone: 'info' | 'warn' | 'error'
  icon: 'wait' | 'info' | 'warning'
  text: string
}

function CaptureView({ controller }: { controller: CaptureController }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const talkId = useAgent(s => s.openId)
  const aloud = useAgent(s => s.aloud)
  const explicit = useCapture(controller, state => state.explicit)
  const flash = useCapture(controller, state => state.flash)
  const message = useCapture(controller, state => state.message)
  const draftError = useCapture(controller, state => state.draftError)
  const pickerOpen = useCapture(controller, state => state.pickerOpen)
  const saving = useCapture(controller, state => state.saving)
  const consent = useCapture(controller, state => state.consent)
  const model = useAgent(s => s.status.model)
  const visibility = useCapture(controller, () => controller.visibility)
  const focusSeq = useCapture(controller, state => state.focusSeq)
  const platform = useCapture(controller, state => state.platform)
  const inner = useRef<HTMLDivElement>(null)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  useWindowHeight(controller, inner)

  useEffect(() => {
    if (focusSeq === 0 || pickerOpen) return
    // 呼出时光标放到末尾，接着写。
    const input = inner.current?.querySelector<HTMLTextAreaElement>('.db-tk-composer textarea')
    input?.focus()
    input?.setSelectionRange(input.value.length, input.value.length)
  }, [focusSeq, pickerOpen])

  // 说明画出来就把焦点交给「知道了，继续」：接着按 ↩ 就行，Esc 是取消
  const go = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (consent !== null) go.current?.focus()
  }, [consent])

  // 提示和错误：一次只说最要紧的一个。
  let notice: Notice | null = null
  if (message?.kind === 'error') {
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.failed', { reason: describeError(locale, message.error) }) }
  } else if (talkId === null && explicit?.invalid === true) {
    notice = { role: 'alert', tone: 'warn', icon: 'warning', text: t('capture.invalidReason', { picker: formatShortcut(CAPTURE_SHORTCUTS.picker, platform) }) }
  } else if (message?.kind === 'load-error') {
    // 读不到小窗状态和保存失败是两回事：说明是「读取」出了问题，输入还在。
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.loadFailed', { reason: describeError(locale, message.error) }) }
  } else if (saving) {
    notice = { role: 'status', tone: 'info', icon: 'wait', text: t('capture.saving') }
  } else if (draftError !== null) {
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.draftWriteFailed', { reason: describeError(locale, draftError) }) }
  } else if (message?.kind === 'restored') {
    notice = { role: 'status', tone: 'info', icon: 'info', text: t('capture.restored') }
  } else if (message?.kind === 'talk') {
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: describeError(locale, message.error) }
  }

  return (
    <div className="db-capture db-drag" data-capture="">
      <div className="db-tk-aloud" role="status" aria-live="polite">{aloud}</div>
      <div className="db-tk-cap" data-tk-scroll="">
        <div ref={inner} className="db-tk-cap-in db-no-drag">
          {talkId === null ? <><LastTurn /><Composer talkId={null} variant="capture" /></> : <Segment talkId={talkId} />}
          {notice === null
            ? null
            : (
              <div className="db-capture-msg" role={notice.role} data-tone={notice.tone}>
                <Icon name={notice.icon} className="db-icon-12" />
                <span>{notice.text}</span>
              </div>
            )}
          {flash === null
            ? null
            : (
              <div className="db-capture-msg">
                <span className="db-capture-saved" role="status" aria-label={t('capture.savedTo', { target: labelText(locale, flash.label) })}>
                  <Icon name="check" />
                  <span className="db-truncate">{t('capture.savedTo', { target: flash.label.target.kind === 'inbox' ? tCommon(locale, 'inbox') : targetText(locale, flash.label.target, flash.label.title, flash.label.projectName) })}</span>
                  <Button
                    variant="quiet"
                    label={t('capture.view')}
                    onClick={() => {
                      controller.openMain(pageForEntry(flash.entry))
                    }}
                  />
                </span>
              </div>
            )}
          {consent === null
            ? null
            : (
              <div className="db-tk-cap-first">
                <AiNotice
                  rows={[]}
                  profile={consent.profile}
                  model={chosenName(t, model, consent)}
                  text={firstSayWord(locale, consent, model, visibility)}
                  hint={tTalk(locale, 'talk.first.hint')}
                  onCancel={() => {
                    controller.resolveConsent(false)
                  }}
                  actions={(
                    <>
                      <Button
                        label={t('common.cancel')}
                        onClick={() => {
                          controller.resolveConsent(false)
                        }}
                      />
                      <Button
                        ref={go}
                        variant="primary"
                        label={t('aiNotice.continue')}
                        onClick={() => {
                          controller.resolveConsent(true)
                        }}
                      />
                    </>
                  )}
                />
              </div>
            )}
          {pickerOpen
            ? (
              <div className="db-tk-cap-pick">
                <TargetPicker
                  search={search}
                  includeInbox={talkId === null}
                  onChoose={(choice) => {
                    controller.choose(choice)
                  }}
                  onCancel={() => {
                    controller.closePicker()
                  }}
                />
              </div>
            )
            : null}
        </div>
      </div>
    </div>
  )
}

/**
 * 内容多高窗口就多高；开着菜单时再往下撑出菜单的高度，不然菜单会被窗口裁掉。
 * 窗口也可能比内容高：你把它拖高过，主进程记着那个高度。多出来的写成 --db-cap-more、--db-cap-text、--db-cap-rest（talk.css）分给输入区和预览。
 * 报给主进程的是没分之前的高度，不然窗口只会越来越高。
 */
function useWindowHeight(controller: CaptureController, inner: { current: HTMLElement | null }): void {
  useLayoutEffect(() => {
    const box = inner.current
    if (box === null) return undefined
    const cap = box.parentElement
    let last = 0, more = 0, rest = 0
    // 没开菜单时窗口有多高；为菜单撑到了多高（null 是没在撑）
    let plain = 0, grown: number | null = null
    const put = (name: string, px: number): void => { box.style.setProperty(name, `${px}px`) }
    const listOf = (): HTMLElement | null => box.querySelector('.db-tk-preview[data-live] .db-tk-list')
    /** 清单先放开它自己收的高度（Preview.tsx 按整条收）再量：量到的和这一刻分了多少无关，不会来回跳。 */
    const loose = (): number => {
      const list = listOf()
      if (list === null) return box.offsetHeight
      const { scrollTop } = list, { maxHeight } = list.style
      list.style.maxHeight = ''
      const height = box.offsetHeight
      list.style.maxHeight = maxHeight
      list.scrollTop = scrollTop
      return height
    }
    const fit = (): void => {
      const scrolled = cap?.scrollTop ?? 0
      // 窗口比内容高时框长得比平时高；字一多、多出来的地方没了，框就矮下去，光标所在的最后几行会落在外面（一次贴进十几行）。
      // 原来停在最后一行的，重新分完高度还停在最后一行
      const area = box.querySelector('textarea'), typed = area?.scrollTop ?? 0
      const atEnd = area !== null && area.scrollHeight - typed - area.clientHeight <= AT_END
      for (const name of ['--db-cap-more', '--db-cap-text', '--db-cap-rest']) put(name, 0)
      const natural = loose(), tall = cap?.clientHeight ?? 0
      let height = more > 0 ? natural : box.offsetHeight
      const menu = document.querySelector<HTMLElement>('.db-popover')
      // 为菜单撑出来的高度不分给输入区：分了框就沉到窗口底下，菜单还留在原处。菜单关了、窗口还没缩回去的那一下也不分
      if (menu !== null) grown = tall
      else if (grown !== tall || tall === plain) grown = null
      const was = more
      if (grown === null) {
        plain = tall
        more = Math.max(0, tall - natural)
      }
      // 能露的高度变了：放开清单，它会按新的高度重新收
      if (more !== was) listOf()?.style.removeProperty('max-height')
      const text = box.querySelector<HTMLElement>('[data-variant="capture"] textarea')?.offsetHeight ?? 0
      put('--db-cap-more', more)
      put('--db-cap-text', more === 0 ? 0 : text + more)
      if (grown === null) rest = Math.max(0, tall - box.offsetHeight)
      put('--db-cap-rest', rest)
      if (cap !== null) cap.scrollTop = scrolled
      if (area !== null) area.scrollTop = atEnd ? area.scrollHeight : typed
      // 触发按钮：Popover 的在同一个父元素里排第一，ContextMenu 的在它外面一层的前面
      const first = menu?.parentElement?.firstElementChild
      const from = (first === menu ? menu?.parentElement?.previousElementSibling : first)?.getBoundingClientRect()
      if (menu !== null && from !== undefined) {
        height = Math.max(height, Math.ceil(from.bottom) + Math.min(menu.scrollHeight, MENU_HEIGHT) + MENU_MARGIN)
      }
      height = Math.min(MAX_HEIGHT, height)
      if (height === last) return
      last = height
      controller.api.window.resizeCapture(height)
    }
    fit()
    // jsdom 没有 ResizeObserver
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    const nodes = new MutationObserver(fit)
    sizes?.observe(box)
    if (cap !== null) sizes?.observe(cap)
    nodes.observe(box, { childList: true, subtree: true })
    return () => {
      sizes?.disconnect()
      nodes.disconnect()
    }
  }, [controller])
}
