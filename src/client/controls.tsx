// 配置页用到的几个基础控件：按钮、状态图标、进度条。改编自 dsh-promptx 的 src/client/controls.tsx（同一维护者，MIT），
// 结构和交互照 dsh 的 ui-primitives（Button、StateDot）改写，样式在 styles.ts。不直接用 dsh 的控件，原因见 styles.ts 文件头。

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'> & {
  /** danger：删除这类动作，文字用错误色。 */
  tone?: 'danger' | undefined
  children: ReactNode
}

/** 描边小按钮（dsh Button 的 outline + sm）。动作类按钮都用它。转发 ref，内联确认关掉后要把焦点还给它。 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ tone, children, ...rest }, ref) {
  return (
    <button ref={ref} type="button" className="daybook-button" data-tone={tone} {...rest}>
      {children}
    </button>
  )
})

export type StatusTone = 'ok' | 'warning' | 'error' | 'ongoing' | 'idle'

/**
 * 状态图标。需求 N-08「状态不只靠颜色区分」：每种状态的形状不同（对勾、感叹号、叉、三个点、空心圆），
 * 色弱或灰度显示时也能分辨；它只是辅助，状态本身由旁边的文字说明，所以对读屏隐藏。
 * 颜色都在 styles.ts 里按 data-tone 取主题变量：SVG 的 fill / stroke 属性里写 var() 不是每个浏览器都认，所以不写在属性上。
 */
export function StatusIcon({ tone }: { tone: StatusTone }): ReactNode {
  return (
    <svg className="daybook-icon" data-tone={tone} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      {iconShape(tone)}
    </svg>
  )
}

function iconShape(tone: StatusTone): ReactNode {
  switch (tone) {
    case 'ok':
      return (
        <>
          <circle className="daybook-icon-fill" cx="8" cy="8" r="7" />
          <path className="daybook-icon-mark" d="M4.6 8.2 7 10.6l4.4-4.8" />
        </>
      )
    case 'warning':
      return (
        <>
          <path className="daybook-icon-fill" d="M8 1.5 15 14H1z" />
          <path className="daybook-icon-mark" d="M8 6v3.6m0 1.6v.8" />
        </>
      )
    case 'error':
      return (
        <>
          <circle className="daybook-icon-fill" cx="8" cy="8" r="7" />
          <path className="daybook-icon-mark" d="m5.5 5.5 5 5m0-5-5 5" />
        </>
      )
    case 'ongoing':
      return (
        <>
          <circle className="daybook-icon-fill" cx="3" cy="8" r="1.5" />
          <circle className="daybook-icon-fill" cx="8" cy="8" r="1.5" />
          <circle className="daybook-icon-fill" cx="13" cy="8" r="1.5" />
        </>
      )
    case 'idle':
      return <circle className="daybook-icon-ring" cx="8" cy="8" r="6" />
  }
}

/** 进度条。total 不知道时显示来回移动的条（不确定进度），读屏不报数值。 */
export function ProgressBar({ value, total, label }: { value: number; total: number | undefined; label: string }): ReactNode {
  if (total === undefined || total <= 0) {
    return (
      <div className="daybook-progress" role="progressbar" aria-label={label} data-indeterminate="">
        <div className="daybook-progress-bar" />
      </div>
    )
  }
  const percent = clampPercent(value, total)
  return (
    <div className="daybook-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <div className="daybook-progress-bar" style={{ width: `${percent}%` }} />
    </div>
  )
}

/** 已完成的百分比，向下取整并限制在 0–100：没下完之前不显示 100%。 */
export function clampPercent(value: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(100, Math.max(0, Math.floor((value / total) * 100)))
}
