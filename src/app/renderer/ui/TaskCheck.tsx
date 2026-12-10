// 任务状态勾选框（V0.1.2 spec 4.6）：外框 18×18（large 22），待办空心、进行中右半实心、已完成实心加对勾，描边和填充取项目色（--pc，由外层 .db-pc-N 给）。
// 读屏 role=checkbox，名字「完成任务「X」 · 进行中」；只读（归档）时不渲染按钮，换成同形的 role=img，不降透明度。

import type { MouseEvent, ReactElement } from 'react'
import { taskStatusName } from '../../../shared/i18n/common.ts'
import type { TaskStatus } from '../../../shared/types.ts'
import { useLocale, useT } from '../i18n.ts'

export interface TaskCheckProps {
  status: TaskStatus
  /** 任务标题，写进读屏名；没有时读屏名是「完成任务」加状态。 */
  title?: string | undefined
  large?: boolean | undefined
  /** 12px 的只读小号（和教练聊抽屉的范围一行、对话记录里的任务）：配合 readOnly。 */
  small?: boolean | undefined
  /** 只读（项目已归档、搜索结果里的状态圈）：画成 role=img 的 span。 */
  readOnly?: boolean | undefined
  /** 行里的勾选框不进 Tab 顺序（整行是一个 roving 停点，空格勾选）。 */
  tabIndex?: number | undefined
  disabled?: boolean | undefined
  onToggle?: (event: MouseEvent<HTMLButtonElement>) => void | undefined
}

export function TaskCheck({
  status, title, large = false, small = false, readOnly = false, tabIndex, disabled, onToggle,
}: TaskCheckProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const className = `db-check${large ? ' db-check-lg' : ''}${small ? ' db-coach-tstat' : ''}`
  const statusName = taskStatusName(locale, status)
  if (readOnly) return <span className={className} data-status={status} role="img" aria-label={statusName} />
  const name = title === undefined ? t('task.doneCheck') : t('task.doneCheckItem', { title })
  return (
    <button
      type="button"
      className={className}
      data-status={status}
      role="checkbox"
      aria-checked={status === 'done'}
      aria-label={`${name} · ${statusName}`}
      tabIndex={tabIndex}
      disabled={disabled}
      onClick={onToggle}
    />
  )
}
