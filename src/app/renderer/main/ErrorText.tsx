// 对话框里的错误说明（N-02「写入失败都在界面上说明原因」）：错误码的可读文案加系统错误信息；
// 有现成下一步的错误（会话待核对）另给一个按钮，和提示气泡里的动作一致（controller.errorAction）。

import type { ReactElement } from 'react'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { describeError, useLocale } from '../i18n.ts'
import { useController } from './hooks.ts'

export interface ErrorTextProps {
  error: ErrorInfo
  /** 执行下一步之前先做的事（通常是关掉当前对话框，免得两个对话框叠在一起）。 */
  onBeforeAction?: () => void
}

export function ErrorText({ error, onBeforeAction }: ErrorTextProps): ReactElement {
  const controller = useController()
  const locale = useLocale()
  const action = controller.errorAction(error)
  return (
    <p className="db-form-error" role="alert">
      {describeError(locale, error)}
      {action === undefined
        ? null
        : (
          <>
            {' '}
            <button
              type="button"
              className="db-btn db-btn-quiet db-btn-sm"
              onClick={() => {
                onBeforeAction?.()
                action.run()
              }}
            >
              {action.label}
            </button>
          </>
        )}
    </p>
  )
}
