// 开关（V0.1.2 spec 4.5，设置页用）：原型 DB.ui.switch 一样用 input 承载、role=switch，
// 外观 .db-switch 靠 :checked 画轨道和拨钮，所以这里保留 input 而不是自绘按钮。

import { forwardRef, type InputHTMLAttributes, type ReactElement } from 'react'

export interface SwitchProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'role' | 'checked' | 'onChange'> {
  checked: boolean
  onChange: (checked: boolean) => void
  /** 读屏名；放在 <label> 里由标签文字命名时可以不给。 */
  label?: string
}

export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  { checked, onChange, label, className, ...rest },
  ref,
): ReactElement {
  return (
    <input
      ref={ref}
      type="checkbox"
      role="switch"
      className={`db-switch${className === undefined ? '' : ` ${className}`}`}
      checked={checked}
      {...(label === undefined ? {} : { 'aria-label': label })}
      {...rest}
      onChange={(event) => {
        onChange(event.target.checked)
      }}
    />
  )
})
