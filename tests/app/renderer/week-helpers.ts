// 周视图、时间块表单测试共用的小工具：TimeField 键入、从任务选择器里选一项。
// 控件换成自绘的以后，原来的 fireEvent.change(select / input[type=time]) 不再适用。

import { fireEvent, screen, within } from '@testing-library/react'

/** 在某个 TimeField 里键入时刻并回车生效。label 是字段名（「开始」「结束」「第二段开始」），读屏名是「开始 09:00」。 */
export function typeTime(root: HTMLElement, label: string, value: string): HTMLInputElement {
  const input = within(root).getByRole<HTMLInputElement>('combobox', { name: new RegExp(`^${label} `) })
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: 'Enter' })
  return input
}

/** 读某个 TimeField 当前的值。 */
export function timeValue(root: HTMLElement, label: string): string {
  return within(root).getByRole<HTMLInputElement>('combobox', { name: new RegExp(`^${label} `) }).value
}

/** 打开「任务」选择型按钮并选一项（按标题匹配）。 */
export function chooseTask(root: HTMLElement, title: string): void {
  fireEvent.click(within(root).getByRole('combobox', { name: '任务' }))
  fireEvent.click(screen.getByRole('option', { name: new RegExp(title) }))
}
