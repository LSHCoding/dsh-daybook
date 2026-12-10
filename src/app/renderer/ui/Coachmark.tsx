// 一次性说明气泡（V0.1.2 spec 4.14、notes 的新增能力表）：第一次打开周视图待办栏时出现，点「知道了」关掉后由调用方写进偏好、不再出现。
// 深墨底，角上一个小三角指向它说明的东西；× 可以 Tab 到。位置由调用方用 style 给（absolute，相对内容区），组件不自己量。

import type { CSSProperties, ReactElement, ReactNode } from 'react'
import { useT } from '../i18n.ts'
import { Icon } from './icons.tsx'

export interface CoachmarkProps {
  onDismiss: () => void
  style?: CSSProperties | undefined
  children: ReactNode
}

export function Coachmark({ onDismiss, style, children }: CoachmarkProps): ReactElement {
  const t = useT()
  return (
    <div className="db-coach" role="note" style={style}>
      <span>{children}</span>
      <button type="button" className="db-toast-close" aria-label={t('ui.gotIt')} onClick={onDismiss}>
        <Icon name="close" className="db-icon-12" />
      </button>
    </div>
  )
}
