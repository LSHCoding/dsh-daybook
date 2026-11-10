// 「记一条」对话框（需求 R-03、S-02 的 ⌘⇧N、R-01 结束会话后的提示）：归属就是所在页面，可以改；
// ⌘↩ 保存（组字中不处理），空内容提示「内容为空」，失败时保留输入并说明原因（N-02）。
// 保存带幂等键：同一次打开里重试用同一个键，重复点保存不会产生重复记录。

import { useCallback, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { EntryTarget } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, randomId, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { targetText } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, matchesShortcut } from '../../shortcuts.ts'
import { Modal } from '../../ui/Modal.tsx'
import { TargetPicker, type PickerChoice } from '../../ui/TargetPicker.tsx'
import type { ComposerRequest } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain } from '../hooks.ts'

export function ComposerHost(): ReactElement | null {
  const composer = useMain(state => state.composer)
  return composer === null ? null : <ComposerDialog request={composer} />
}

function ComposerDialog({ request }: { request: ComposerRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const [text, setText] = useState('')
  const [target, setTarget] = useState<EntryTarget>(request.target)
  const [label, setLabel] = useState(request.label)
  const [picking, setPicking] = useState(false)
  const [message, setMessage] = useState<ErrorInfo | null>(null)
  const [saving, setSaving] = useState(false)
  const requestId = useRef(randomId())
  const textRef = useRef<HTMLTextAreaElement>(null)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])

  /**
   * 关掉选择器、回到输入区。焦点要显式放回：选择器的搜索框一拆，焦点就落到 body 上，对话框收不到按键，
   * ⌘↩ 保存不了、Esc 也关不掉，读屏也什么都不念（N-08）。输入区一直在，可以直接聚焦。
   */
  const closePicker = (): void => {
    setPicking(false)
    textRef.current?.focus()
  }

  const save = async (): Promise<void> => {
    if (saving) return
    if (text.trim() === '') {
      setMessage({ code: 'daybook/entry/empty' })
      return
    }
    setSaving(true)
    setMessage(null)
    try {
      await controller.api.call('entries.create', { body: text, target, clientRequestId: requestId.current })
      controller.bump(['entries'])
      controller.closeComposer()
      controller.toast(t('entry.saved'))
    } catch (error: unknown) {
      // 同一个幂等键带着不同的内容再来：换一个新键，保留输入让用户再保存一次（design-spec 7.6）。
      if (isErrorCode(error, 'daybook/entry/request-reused')) requestId.current = randomId()
      setMessage(errorInfoOf(error))
      setSaving(false)
    }
  }

  const choose = (choice: PickerChoice): void => {
    setTarget(choice.target)
    setLabel(targetText(locale, choice.target, choice.title, choice.projectName))
    // 换了归属就是另一次保存：换新的幂等键，免得被当成同键不同内容。
    requestId.current = randomId()
    closePicker()
  }

  return (
    <Modal
      title={request.title ?? t('composer.title')}
      onClose={() => {
        controller.closeComposer()
      }}
      footer={(
        <>
          <span className="db-modal-hint">{t('composer.hint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })}</span>
          <button
            type="button"
            className="db-button"
            onClick={() => {
              controller.closeComposer()
            }}
          >
            {request.title === undefined ? t('common.cancel') : t('session.afterEnd.skip')}
          </button>
          <button
            type="button"
            className="db-button db-button-primary"
            disabled={saving}
            onClick={() => {
              run(save())
            }}
          >
            {t('common.save')}
          </button>
        </>
      )}
    >
      <div className="db-composer-target">
        <span>{t('composer.saveTo', { target: label })}</span>
        {request.allowChange && !picking
          ? (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                setPicking(true)
              }}
            >
              {t('composer.change')}
            </button>
          )
          : null}
      </div>
      {picking
        ? (
          <TargetPicker search={search} onChoose={choose} onCancel={closePicker} />
        )
        : null}
      <textarea
        ref={textRef}
        className="db-textarea"
        rows={5}
        aria-label={t('composer.title')}
        placeholder={t('composer.placeholder')}
        value={text}
        data-autofocus={picking ? undefined : ''}
        onChange={(event) => {
          setText(event.target.value)
          if (message !== null) setMessage(null)
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if (matchesShortcut(event, CAPTURE_SHORTCUTS.save, platform)) {
            event.preventDefault()
            run(save())
          }
        }}
      />
      {message === null
        ? null
        : (
          <ErrorText
            error={message}
            onBeforeAction={() => {
              controller.closeComposer()
            }}
          />
        )}
    </Modal>
  )
}
