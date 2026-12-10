// 快速记录小窗的界面（需求 5.6，V0.1.2 spec 5.2）：多行输入区（4 到 10 行之间伸缩，请主进程调整小窗高度；空时占位带快捷键提示），
// 输入区和底栏之间一行提示或错误，底栏「保存到 [目标] … [打开主窗口] [保存]」，选择器在底栏下方展开。
// 保存成功后底栏左侧变成「✓ 已保存到 …  [查看]」；失败、内容为空等提示单独占一行，「保存到」一直留着。

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from 'react'
import { tCommon } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import type { TargetLabel } from '../../../shared/types.ts'
import { run } from '../api.ts'
import { describeError, LocaleContext, useLocale, useT, type Translate } from '../i18n.ts'
import { colorClass, targetText } from '../format.ts'
import { CAPTURE_SHORTCUTS, formatShortcut } from '../shortcuts.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/icons.tsx'
import { TargetPicker } from '../ui/TargetPicker.tsx'
import { pageForEntry, type CaptureController, type CaptureViewState } from './controller.ts'

/** 行高与各部分高度（像素），和 styles/screens.css 里小窗的样式一致（spec 3.3）。 */
export const CAPTURE_LINE_HEIGHT = 22
/** 最少 4 行：空时占位和快捷键提示占两行，下面还留出写字的地方（V0.1.3 维护者要求小窗大一点）。 */
export const CAPTURE_MIN_LINES = 4
export const CAPTURE_MAX_LINES = 10
/** 输入区外面 .db-capture-body 的上内边距 16、下 8；textarea 自己没有垂直内边距，高度就是行数乘行高。 */
const BODY_PADDING = 24
const FOOTER_HEIGHT = 44
/** 提示行：一行 18 加下边距 8，最多两行；jsdom 量不出高度时按一行算。 */
const MESSAGE_LINE_HEIGHT = 18
const MESSAGE_PADDING = 8
/** 选择器在底栏下方展开时追加的高度：4 行时总高约 468。 */
const PICKER_EXTRA_HEIGHT = 312

/** 输入区应占的行数（4 到 10）：有排版信息时按实际高度算（含自动换行），没有时按换行符数。 */
export function captureLines(text: string, scrollHeight: number): number {
  const measured = scrollHeight > 0
    ? Math.ceil(scrollHeight / CAPTURE_LINE_HEIGHT)
    : text.split('\n').length
  return Math.min(CAPTURE_MAX_LINES, Math.max(CAPTURE_MIN_LINES, measured))
}

/** 小窗需要的总高度。 */
export function captureHeight(lines: number, pickerOpen: boolean, messageHeight = 0): number {
  const content = lines * CAPTURE_LINE_HEIGHT + BODY_PADDING + messageHeight + FOOTER_HEIGHT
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

/** 目标按钮上显示的名字：不带「· 进行中的会话」这类后缀（那一档用图标表示，读屏名里保留全文）。 */
function nameText(locale: Locale, label: TargetLabel): string {
  if (label.target.kind === 'inbox') return tCommon(locale, 'inbox')
  return targetText(locale, label.target, label.title, label.projectName)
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
  const noticeRef = useRef<HTMLDivElement>(null)
  const lastHeight = useRef(0)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const label: TargetLabel | null = explicit === null ? defaultLabel : { ...explicit, rule: 'explicit' }
  const pickerKeys = formatShortcut(CAPTURE_SHORTCUTS.picker, platform)
  const invalid = explicit?.invalid === true

  useEffect(() => {
    if (focusSeq === 0 || pickerOpen) return
    const input = inputRef.current
    if (input === null) return
    input.focus()
    // 呼出时光标放到末尾，接着写。
    input.setSelectionRange(input.value.length, input.value.length)
  }, [focusSeq, pickerOpen])

  // 提示和错误：每一种一行，按下面的优先级只显示最要紧的一个（七种状态，spec 5.2）。
  let notice: Notice | null = null
  if (message?.kind === 'empty') {
    notice = { role: 'alert', tone: 'warn', icon: 'warning', text: t('capture.empty') }
  } else if (message?.kind === 'error') {
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.failed', { reason: describeError(locale, message.error) }) }
  } else if (invalid) {
    notice = { role: 'alert', tone: 'warn', icon: 'warning', text: t('capture.invalidReason', { picker: pickerKeys }) }
  } else if (message?.kind === 'load-error') {
    // 读不到小窗状态和保存失败是两回事：说明是「读取」出了问题，输入还在。
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.loadFailed', { reason: describeError(locale, message.error) }) }
  } else if (saving) {
    notice = { role: 'status', tone: 'info', icon: 'wait', text: t('capture.saving') }
  } else if (draftError !== null) {
    notice = { role: 'alert', tone: 'error', icon: 'warning', text: t('capture.draftWriteFailed', { reason: describeError(locale, draftError) }) }
  } else if (message?.kind === 'restored') {
    notice = { role: 'status', tone: 'info', icon: 'info', text: t('capture.restored') }
  }
  const noticeText = notice?.text ?? ''

  useLayoutEffect(() => {
    // 输入区高度随内容在 4 到 10 行之间伸缩，超出 10 行时在输入区里滚动；小窗高度请主进程调整（9.1）。
    // 提示行的高度（一到两行）也算进去，否则它会把底栏顶出窗口。
    const input = inputRef.current
    if (input === null) return
    // 量内容高度时先去掉 flex 增长：窗口被拖高后输入区会被撑大，不去掉的话 scrollHeight 量到的是撑大后的高度，行数只增不减。
    input.style.flex = 'none'
    input.style.height = 'auto'
    const lines = captureLines(text, input.scrollHeight)
    input.style.height = `${lines * CAPTURE_LINE_HEIGHT}px`
    input.style.flex = ''
    const measured = noticeRef.current?.offsetHeight ?? 0
    const messageHeight = noticeText === '' ? 0 : measured > 0 ? measured : MESSAGE_LINE_HEIGHT + MESSAGE_PADDING
    const height = captureHeight(lines, pickerOpen, messageHeight)
    if (height !== lastHeight.current) {
      lastHeight.current = height
      controller.api.window.resizeCapture(height)
    }
  }, [controller, text, pickerOpen, noticeText])

  // 目标按钮：正常、保存位置失效（橙，点开重选）、读不到（次要文字加 ⓘ）、加载中。
  const unknown = label === null && message?.kind === 'load-error'
  let targetName: string
  let targetAria: string | undefined
  if (invalid) targetName = t('capture.targetInvalid')
  else if (label !== null) {
    targetName = nameText(locale, label)
    targetAria = t('capture.saveTo', { target: labelText(locale, label, t) })
  } else if (unknown) targetName = t('capture.targetUnavailable')
  else targetName = t('common.loading')
  const plain = invalid || label === null
  const colorKey = label === null || label.projectColor === undefined || label.projectColor === null ? 'db-pc-none' : colorClass(label.projectColor)
  const canSave = text.trim() !== '' && !saving && !invalid && label !== null

  return (
    <div className="db-capture" data-capture="">
      <div className="db-capture-body db-drag">
        <textarea
          ref={inputRef}
          className="db-capture-input db-no-drag"
          aria-label={t('capture.input')}
          value={text}
          // 保存期间只读：这时输入的内容会在保存成功、清空输入区时丢掉，还会排出一份晚到的草稿（7.6）。
          readOnly={saving}
          aria-busy={saving}
          spellCheck={false}
          onChange={(event) => {
            controller.setText(event.target.value)
          }}
        />
        {text === ''
          ? (
            <div className="db-capture-placeholder" aria-hidden="true">
              {t('capture.placeholder')}
              <small>{t('capture.hint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform), picker: pickerKeys })}</small>
            </div>
          )
          : null}
        <Button
          iconOnly
          icon="close"
          label={t('capture.close')}
          className="db-capture-close"
          onClick={() => {
            run(controller.hide())
          }}
        />
      </div>
      {notice === null
        ? null
        : (
          <div ref={noticeRef} className="db-capture-msg" role={notice.role} data-tone={notice.tone}>
            <Icon name={notice.icon} className="db-icon-12" />
            <span>{notice.text}</span>
          </div>
        )}
      <footer className="db-capture-foot db-drag">
        {flash === null
          ? (
            <>
              <span className="db-capture-label">{t('capture.saveLabel')}</span>
              <button
                type="button"
                className={`db-capture-target ${colorKey}`}
                aria-haspopup="listbox"
                aria-expanded={pickerOpen}
                aria-keyshortcuts="Meta+K"
                aria-label={targetAria ?? targetName}
                title={targetName}
                data-invalid={invalid ? '' : undefined}
                data-unknown={unknown ? '' : undefined}
                disabled={saving}
                onClick={() => {
                  if (pickerOpen) controller.closePicker()
                  else controller.openPicker()
                }}
              >
                {invalid
                  ? <Icon name="warning" className="db-icon-12" />
                  : unknown
                    ? <Icon name="info" className="db-icon-12" />
                    : label?.target.kind === 'inbox'
                      ? <Icon name="inbox" className="db-icon-12" />
                      : plain ? null : <span className="db-dot" />}
                <span className="db-capture-target-name">{targetName}</span>
                {label?.rule === 'running-session' && !invalid
                  ? <span className="db-capture-rule" aria-hidden="true"><Icon name="timer" /></span>
                  : null}
                <Icon name="chevron-down" className="db-icon-12 db-chev" />
              </button>
            </>
          )
          : (
            <>
              <span className="db-capture-saved" role="status" aria-label={t('capture.savedTo', { target: labelText(locale, flash.label, t) })}>
                <Icon name="check" />
                <span className="db-truncate">{t('capture.savedTo', { target: nameText(locale, flash.label) })}</span>
                <Button
                  variant="quiet"
                  label={t('capture.view')}
                  onClick={() => {
                    controller.openMain(pageForEntry(flash.entry))
                  }}
                />
              </span>
              <span style={{ flex: 1 }} />
            </>
          )}
        <Button
          iconOnly
          icon="external"
          label={t('capture.openMain')}
          onClick={() => {
            controller.openMain()
          }}
        />
        <Button
          variant="primary"
          label={saving ? t('capture.savingButton') : t('common.save')}
          disabled={!canSave}
          aria-busy={saving ? true : undefined}
          tip={`${t('common.save')}（${formatShortcut(CAPTURE_SHORTCUTS.save, platform)}）`}
          onClick={() => {
            run(controller.save())
          }}
        />
      </footer>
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
    </div>
  )
}
