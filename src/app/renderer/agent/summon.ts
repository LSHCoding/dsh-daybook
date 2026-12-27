// ⌘J：先把正指着的东西带进输入框，再聚焦（看得见的那个输入框，没有就在底部浮出正在商量的那一段）。
// 指着的东西依次取：组件登记的候选（选中的块、拖出的时间）、开着的块详情、任务详情、项目页的任务栏。
// ⌃⌥O：在哪都回到今天的输入框（toInput）。
// 「商量一下」（任务、项目详情头上的按钮，原来的「和教练聊」）：到「今天」开新的一段，指着那个任务。

import { flushSync } from 'react-dom'
import { tTalk } from '../../../shared/i18n/talk.ts'
import { localDateOf } from '../../../shared/time.ts'
import type { MainController } from '../main/controller.ts'
import { bringToday, call, currentHint, focusComposer, openDay, park, pointAt } from './client.ts'
import type { Pointed } from './types.ts'
import { dayWord } from './words.ts'

export function summon(controller: MainController): void {
  const { blockDialog, taskDialog, projectPane, page, tz, today, locale } = controller.state
  const hint = currentHint()
  const task = taskDialog ?? (page.name === 'project' && projectPane?.kind === 'task' ? projectPane : null)
  if (hint !== null) pointAt(hint)
  else if (blockDialog?.mode === 'detail') {
    const { id } = blockDialog
    // 块详情里没有现成的名字，读一次；输入框不等它
    call('blocks.get', { id }).then(({ block: item }) => {
      const title = item.block.kind === 'routine' ? item.block.title : item.taskTitle ?? ''
      pointAt({ kind: 'blocks', ids: [id], label: tTalk(locale, 'talk.grid.pointBlock', { day: dayWord(locale, localDateOf(item.block.startAt, tz), today), title }) })
    }, () => {})
    controller.closeBlockDialog()
  } else if (task !== null) {
    pointTask(task.id)
    // 首页自己有输入框，任务详情让开；别的页面浮在详情上面
    if (page.name === 'home') {
      controller.closeTaskDetails(task.id)
      setTimeout(focusComposer, 60)
      return
    }
  }
  focusComposer()
}
/** task.label 可能带着项目名（「综述论文 / 写引言」），标签上只写任务名。 */
function pointTask(id: string): void {
  call('tasks.detail', { id }).then(({ item }) => { pointAt({ kind: 'task', id, label: item.task.title }) }, () => {})
}

/** 到「今天」开新的一段，指着这件事。正在商量的那段先放着。 */
export function discuss(controller: MainController, about: { kind: 'task' | 'project'; id: string; label: string }): void {
  const { taskDialog, today } = controller.state
  park()
  if (taskDialog !== null) controller.closeTaskDetails(taskDialog.id)
  openDay(today)
  if (about.kind === 'task') pointTask(about.id)
  else pointAt({ ...about } satisfies Pointed)
  // 等「今天」那页画出来
  setTimeout(focusComposer, 120)
}

// ───────────────────────────── ⌃⌥O ─────────────────────────────

const MODAL = '[aria-modal="true"]', DETAIL = '.db-task-dialog, .db-session-dialog'
/** 会填东西的地方：对话框整个算；任务、专注详情里的标题、说明自己会存，只算里面开着的表单。 */
const forms = (): Element[] => [...document.querySelectorAll(MODAL)].flatMap(one => (one.matches(DETAIL) ? [...one.querySelectorAll('form, .db-sd-correct, .db-timefield')] : [one]))
/** 填了什么、选了什么。下拉的候选不算。 */
const filled = (form: Element): string => JSON.stringify([...form.querySelectorAll('input, textarea, [contenteditable="true"], button[aria-haspopup], [aria-pressed], [aria-checked]')]
  .filter(one => one.closest('.db-popover') === null)
  .map(one => (one instanceof HTMLInputElement ? [one.value, one.checked] : one instanceof HTMLTextAreaElement ? one.value : [one.getAttribute('aria-pressed') ?? one.getAttribute('aria-checked'), one.hasAttribute('aria-pressed') ? '' : one.textContent])))
/** 每张表单在你第一次动它之前的样子。对话框自己会先填好默认的项目、日期，那些不算你改的；没动过的就没有。各表单自己不报有没有改过，只能比。 */
const before = new WeakMap<Element, string>()
/** 按下、打字、粘贴之前先记一份。返回停下的函数。 */
export function watchForms(): () => void {
  const note = ({ target }: Event): void => {
    if (!(target instanceof Node)) return
    for (const form of forms()) if (form.contains(target) && !before.has(form)) before.set(form, filled(form))
  }
  const events = ['mousedown', 'keydown', 'beforeinput'] as const
  for (const name of events) window.addEventListener(name, note, true)
  return () => {
    for (const name of events) window.removeEventListener(name, note, true)
  }
}

/** 真有改了还没存的：复盘、规划页上改了一半的编辑框，改过的表单，从快速新建带着标题进来的表单，写了标题的快速新建。 */
function halfway(controller: MainController): boolean {
  if (controller.editingVersion) return true
  const { taskForm, blockDialog } = controller.state
  if ((taskForm?.title ?? '') !== '' || (blockDialog?.mode === 'form' && blockDialog.blockId === null && blockDialog.initial.title !== '')) return true
  if (forms().some(form => before.has(form) && before.get(form) !== filled(form))) return true
  return (document.querySelector<HTMLInputElement>('.db-quick-title')?.value.trim() ?? '') !== ''
}

/** ⌃⌥O：到「今天」，光标进输入框；浮层、没改过的对话框、开着的详情都关掉，正在商量的那段还展开着。有没存的就不动，说一声，返回 false。 */
export function toInput(controller: MainController): boolean {
  const text = tTalk(controller.state.locale, 'talk.halfway')
  const refuse = (): false => {
    controller.toast(text)
    return false
  }
  // 连按几次只留一条；这一次走成了，上一次那条也不留
  for (const toast of controller.state.toasts) if (toast.text === text) controller.dismissToast(toast.id)
  if (halfway(controller)) return refuse()
  // 搜索结果、说明浮层、没写标题的快速新建：都认「点了别处」，替你点一下
  flushSync(() => {
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  })
  // 对话框一层层按 Esc 关；关不掉的（正在清除数据）留在原地
  for (let left = 4; left > 0; left--) {
    const top = [...document.querySelectorAll(MODAL)].at(-1)
    if (top === undefined) break
    // 正在改的标题、说明离开时就存
    if (top.matches(DETAIL) && document.activeElement instanceof HTMLElement) document.activeElement.blur()
    flushSync(() => {
      top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
  }
  if (document.querySelector(MODAL) !== null) return refuse()
  // 正在改的格子：离开时就存
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  const { page, today } = controller.state
  controller.closeBlockDialog()
  controller.closeSessionRecord()
  bringToday()
  if (page.name !== 'home' || (page.date ?? today) !== today) controller.navigate({ name: 'home' }, { keepBack: true })
  // 等「今天」画出来、浮层和对话框把焦点还完
  setTimeout(focusComposer, 60)
  return true
}
