// 复选框（V0.1.2 spec 4.5，替代原生 checkbox）：自绘的 role=checkbox 按钮，外观是 .db-checkbox，
// 选中 aria-checked=true，半选 aria-checked=mixed。空格点按钮就是切换（按钮自带）。
// 放在 <label> 里时点标签文字也会切换：button 是可以被 label 关联的元素。

import { forwardRef, type ButtonHTMLAttributes, type ReactElement } from 'react'

export interface CheckboxProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'children' | 'role'> {
  checked: boolean
  /** 半选（批量条部分选中）。 */
  mixed?: boolean
  onChange: (checked: boolean) => void
  /** 读屏名；放在 <label> 里由标签文字命名时可以不给。 */
  label?: string
}

export const Checkbox = forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox(
  { checked, mixed = false, onChange, label, className, onClick, ...rest },
  ref,
): ReactElement {
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      className={`db-checkbox${className === undefined ? '' : ` ${className}`}`}
      aria-checked={mixed ? 'mixed' : checked}
      {...(label === undefined ? {} : { 'aria-label': label })}
      {...rest}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) onChange(mixed ? true : !checked)
      }}
    />
  )
})
