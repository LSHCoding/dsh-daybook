// 截止时间（可选，HH:MM）：只依附于截止日期。没有时间时是一个「添加时间」按钮，点一下先填 09:00（用户能立刻看到并改）；
// 有时间时是 TimeField（键入或从 15 分钟一档的列表选）加一个清除按钮。清除时间不动截止日期。
// 新建任务表单和任务详情的属性行共用：按钮样式由 variant 选（表单里是 picker，和旁边的选择按钮一样；任务详情的属性行里是 prop）。
// 坑：「添加时间」按钮点完就换成 TimeField，焦点会随按钮一起丢，所以值出现后由这里把焦点放进输入框。

import { useEffect, useRef, type MutableRefObject, type ReactElement, type Ref } from 'react'
import { useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { TimeField } from '../../ui/TimeField.tsx'

/** 点「添加时间」时先填的时刻。 */
export const DEFAULT_DUE_TIME = '09:00'

export interface DueTimeFieldProps {
  /** 「HH:MM」，没有截止时间为 null。 */
  value: string | null
  /** 没有截止日期时不能设时间：按钮禁用。 */
  disabled?: boolean
  variant: 'picker' | 'prop'
  onChange: (value: string | null) => void
  /** 键入的时间不合法时给出原因，改对或清掉后为 null（转给 TimeField）；新建表单据此在提交时拦住。 */
  onErrorChange?: (error: string | null) => void
  /** 时间输入框，提交被拦时父组件把焦点放回来。 */
  inputRef?: Ref<HTMLInputElement>
}

export function DueTimeField({ value, disabled = false, variant, onChange, onErrorChange, inputRef }: DueTimeFieldProps): ReactElement {
  const t = useT()
  const input = useRef<HTMLInputElement | null>(null)
  const wantFocus = useRef(false)

  useEffect(() => {
    if (value !== null && wantFocus.current) {
      wantFocus.current = false
      input.current?.focus()
    }
  }, [value])

  if (value === null) {
    return (
      <button
        type="button"
        className={variant === 'prop' ? 'db-prop' : 'db-picker-btn'}
        data-placeholder=""
        disabled={disabled}
        onClick={() => {
          wantFocus.current = true
          onChange(DEFAULT_DUE_TIME)
        }}
      >
        <Icon name="clock" {...(variant === 'picker' ? { className: 'db-icon-12' } : {})} />
        <span className="db-truncate">{t('task.dueTime.add')}</span>
      </button>
    )
  }
  return (
    <span className="db-due-time">
      <TimeField label={t('task.form.dueTime')} value={value} inputRef={(element: HTMLInputElement | null) => {
        input.current = element
        if (typeof inputRef === 'function') inputRef(element)
        else if (inputRef) (inputRef as MutableRefObject<HTMLInputElement | null>).current = element
      }} disabled={disabled} onChange={onChange} {...(onErrorChange ? { onErrorChange } : {})} />
      <Button
        iconOnly
        size="sm"
        icon="close"
        label={t('task.dueTime.clear')}
        disabled={disabled}
        onClick={() => {
          onChange(null)
        }}
      />
    </span>
  )
}
