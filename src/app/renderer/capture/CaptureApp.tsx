// 快速记录小窗的界面（需求 5.6）：顶部「将保存到：…  [改 ⌘K]」，中间多行输入区（3 到 10 行之间伸缩，
// 请主进程调整小窗高度），底部「Enter 换行 · ⌘↩ 保存 · Esc 隐藏      [打开主窗口]」。
// 保存成功后顶部一行变成「已保存到 …  [查看]」；失败或内容为空时底部显示原因，输入保留。

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from 'react'
import { tCommon } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import type { TargetLabel } from '../../../shared/types.ts'
import { describeError, LocaleContext, useLocale, useT, type Translate } from '../i18n.ts'
import { targetText } from '../format.ts'
import { CAPTURE_SHORTCUTS, formatShortcut } from '../shortcuts.ts'
import { TargetPicker } from '../ui/TargetPicker.tsx'
import { pageForEntry, type CaptureController, type CaptureViewState } from './controller.ts'

/** 行高与各部分高度（像素），和 styles/screens.css 里小窗的样式一致（spec 3.3）。 */
export const CAPTURE_LINE_HEIGHT = 22
export const CAPTURE_MIN_LINES = 3
export const CAPTURE_MAX_LINES = 10
/** 输入区上内边距 16、下 8。 */
const TEXTAREA_PADDING = 24
const FOOTER_HEIGHT = 44
/** 选择器在底栏下方展开时追加的高度：3 行时总高约 446。 */
const PICKER_EXTRA_HEIGHT = 312

/** 输入区应占的行数（3 到 10）：有排版信息时按实际高度算（含自动换行），没有时按换行符数。 */
export function captureLines(text: string, scrollHeight: number): number {
  const measured = scrollHeight > 0
    ? Math.ceil((scrollHeight - TEXTAREA_PADDING) / CAPTURE_LINE_HEIGHT)
    : text.split('\n').length
  return Math.min(CAPTURE_MAX_LINES, Math.max(CAPTURE_MIN_LINES, measured))
}

/** 小窗需要的总高度。 */
export function captureHeight(lines: number, pickerOpen: boolean): number {
  const content = lines * CAPTURE_LINE_HEIGHT + TEXTAREA_PADDING + FOOTER_HEIGHT
  return pickerOpen ? content + PICKER_EXTRA_HEIGHT : content
}

function useCapture<T>(controller: CaptureController, select: (state: CaptureViewState) => T): T {
  return useSyncExternalStore(controller.store.subscribe, () => select(controller.store.getState()))
}

export function CaptureApp({ controller }: { controller: CaptureController }): ReactElement {
  const locale = useCapture(controller, state => state.locale)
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
    <LocaleContext.Provider value={locale}>
      <CaptureView controller={controller} />
    </LocaleContext.Provider>
  )
}

/** 归属的说明：「任务 · 进行中的会话」「任务（当前页面）」「收件箱」。 */
export function labelText(locale: Locale, label: TargetLabel, t: Translate): string {
  const base = targetText(locale, label.target, label.title, label.projectName)
  if (label.target.kind === 'inbox') return tCommon(locale, 'inbox')
  if (label.rule === 'running-session') return t('capture.rule.running-session', { title: base })
  if (label.rule === 'page-context') return t('capture.rule.page-context', { title: base })
  return base
}

function CaptureView({ controller }: { controller: CaptureController }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const text = useCapture(controller, state => state.text)
  const explicit = useCapture(controller, state => state.explicit)
  const defaultLabel = useCapture(controller, state => state.defaultLabel)
  const flash = useCapture(controller, state => state.flash)
  const message = useCapture(controller, state => state.message)
  const draftError = useCapture(controller, state => state.draftError)
  const pickerOpen = useCapture(controller, state => state.pickerOpen)
  const saving = useCapture(controller, state => state.saving)
  const focusSeq = useCapture(controller, state => state.focusSeq)
  const platform = useCapture(controller, state => state.platform)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const lastHeight = useRef(0)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const label: TargetLabel | null = explicit === null ? defaultLabel : { ...explicit, rule: 'explicit' }

  useEffect(() => {
    if (focusSeq === 0 || pickerOpen) return
    const input = inputRef.current
    if (input === null) return
    input.focus()
    // 呼出时光标放到末尾，接着写。
    input.setSelectionRange(input.value.length, input.value.length)
  }, [focusSeq, pickerOpen])

  useLayoutEffect(() => {
    // 输入区高度随内容在 3 到 10 行之间伸缩，超出 10 行时在输入区里滚动；小窗高度请主进程调整（9.1）。
    const input = inputRef.current
    if (input === null) return
    input.style.height = 'auto'
    const lines = captureLines(text, input.scrollHeight)
    input.style.height = `${lines * CAPTURE_LINE_HEIGHT + TEXTAREA_PADDING}px`
    const height = captureHeight(lines, pickerOpen)
    if (height !== lastHeight.current) {
      lastHeight.current = height
      controller.api.window.resizeCapture(height)
    }
  }, [controller, text, pickerOpen])

  let footerText: string
  let footerRole: 'alert' | 'status' | undefined
  if (message?.kind === 'empty') {
    footerText = t('capture.empty')
    footerRole = 'alert'
  } else if (message?.kind === 'error') {
    footerText = t('capture.failed', { reason: describeError(locale, message.error) })
    footerRole = 'alert'
  } else if (explicit?.invalid === true) {
    footerText = describeError(locale, { code: 'daybook/entry/target-invalid' })
    footerRole = 'alert'
  } else if (message?.kind === 'load-error') {
    // 读不到小窗状态和保存失败是两回事：说明是「读取」出了问题，输入还在。
    footerText = t('capture.loadFailed', { reason: describeError(locale, message.error) })
    footerRole = 'alert'
  } else if (saving) {
    footerText = t('capture.saving')
  } else if (draftError !== null) {
    footerText = t('capture.draftWriteFailed', { reason: describeError(locale, draftError) })
    footerRole = 'alert'
  } else if (message?.kind === 'restored') {
    footerText = t('capture.restored')
    footerRole = 'status'
  } else {
    footerText = t('capture.hint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })
  }
  let headText: string
  if (explicit?.invalid === true) headText = t('capture.targetInvalid')
  else if (label !== null) headText = t('capture.saveTo', { target: labelText(locale, label, t) })
  else if (message?.kind === 'load-error') headText = t('capture.targetUnavailable')
  else headText = t('common.loading')

  return (
    <div className="db-capture">
      <header className="db-capture-head">
        {flash === null
          ? (
            <button
              type="button"
              className="db-capture-target"
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              onClick={() => {
                if (pickerOpen) controller.closePicker()
                else controller.openPicker()
              }}
            >
              <span className="db-capture-target-text">{headText}</span>
              <span className="db-capture-change">
                {t('capture.change')}
                {' '}
                <kbd className="db-kbd">{formatShortcut(CAPTURE_SHORTCUTS.picker, platform)}</kbd>
              </span>
            </button>
          )
          : (
            <p className="db-capture-flash" role="status">
              <span>{t('capture.savedTo', { target: labelText(locale, flash.label, t) })}</span>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  controller.openMain(pageForEntry(flash.entry))
                }}
              >
                {t('capture.view')}
              </button>
            </p>
          )}
      </header>
      {pickerOpen
        ? (
          <div className="db-capture-picker">
            <TargetPicker
              search={search}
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
      {/* 保存期间只读：这时输入的内容会在保存成功、清空输入区时丢掉，还会排出一份晚到的草稿（7.6）。 */}
      <textarea
        ref={inputRef}
        className="db-capture-input"
        aria-label={t('capture.input')}
        placeholder={t('capture.placeholder')}
        value={text}
        readOnly={saving}
        aria-busy={saving}
        spellCheck={false}
        onChange={(event) => {
          controller.setText(event.target.value)
        }}
      />
      <footer className="db-capture-foot">
        <span className={footerRole === 'alert' ? 'db-capture-hint db-capture-error' : 'db-capture-hint'} role={footerRole}>{footerText}</span>
        <button
          type="button"
          className="db-link"
          onClick={() => {
            controller.openMain()
          }}
        >
          {t('capture.openMain')}
        </button>
      </footer>
    </div>
  )
}
