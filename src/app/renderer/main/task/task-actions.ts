// 任务的「移到项目」和「删除」流程：任务行菜单和任务详情共用同一份，行为不会各改各的。

import type { Id, Task, TaskRemoveInfo } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import type { MainController } from '../controller.ts'
import { entriesTargetText, taskDeleteContent } from './delete-confirm.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

/** 移到项目（或移出项目），完成后的气泡带「撤销」：撤销是移回原来的项目。 */
export async function moveTask(controller: MainController, task: Task, projectId: Id | null, label: string): Promise<void> {
  if (projectId === task.projectId) return
  const from = task.projectId
  try {
    await controller.api.call('tasks.move', { id: task.id, projectId })
    controller.bump(['tasks', 'projects'])
    controller.toast(controller.t('task.moved', { project: label }), 'info', {
      label: controller.t('sheet.undo'),
      undo: true,
      run: () => {
        run((async () => {
          try {
            await controller.api.call('tasks.move', { id: task.id, projectId: from })
            controller.bump(['tasks', 'projects'])
          } catch (failure: unknown) {
            controller.toastError(failure)
          }
        })())
      },
    })
  } catch (failure: unknown) {
    controller.toastError(failure)
  }
}

/** 有未结束的会话时不能删（主进程也会拒绝）：说明原因，给出「结束会话」或「去核对」。 */
async function askToEndSession(controller: MainController, task: Task, state: NonNullable<TaskRemoveInfo['openSession']>): Promise<void> {
  const t = controller.t.bind(controller)
  const pending = state === 'reconcile'
  const message = pending ? 'task.delete.blockedPending' : state === 'paused' ? 'task.delete.blockedPaused' : 'task.delete.blockedRunning'
  const choice = await controller.confirm({
    title: t('task.delete.blockedTitle'),
    message: t(message, { task: task.title }),
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      pending ? { id: 'reconcile', label: t('reconcile.open'), tone: 'primary' } : { id: 'end', label: t('task.delete.endSession'), tone: 'primary' },
    ],
    defaultButton: pending ? 'reconcile' : 'end',
    cancelButton: 'cancel',
  })
  if (choice === 'reconcile') await controller.openReconcile()
  if (choice !== 'end') return
  await controller.refreshCurrent()
  const open = controller.state.current
  if (open !== null && open.session.taskId === task.id) await controller.endSession(open.session.id)
}

/**
 * 删除任务：先问影响，再确认。「改为归档」只在任务没归档、所在项目也没归档时给（归档项目里的任务只读，归档会被拒绝）。
 * onDeleted 在刷新之前调用：任务详情要先关掉，不然会重读一个已不存在的任务。
 */
export async function deleteTaskFlow(
  controller: MainController,
  task: Task,
  options: { canArchive: boolean; onDeleted?: () => void },
): Promise<void> {
  const t = controller.t.bind(controller)
  let info: TaskRemoveInfo
  try {
    info = await controller.api.call('tasks.removeInfo', { id: task.id })
  } catch (error: unknown) {
    controller.toastError(error)
    return
  }
  if (info.openSession !== null) {
    await askToEndSession(controller, task, info.openSession)
    return
  }
  const choice = await controller.confirm({
    title: t('task.delete.title'),
    ...taskDeleteContent(t, controller.state.locale, task.title, info, options.canArchive),
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      ...(options.canArchive ? [{ id: 'archive', label: t('task.delete.archiveInstead') }] : []),
      { id: 'delete', label: t('task.delete.confirm'), tone: 'danger' as const },
    ],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  try {
    if (choice === 'archive') {
      await controller.api.call('tasks.archive', { id: task.id })
      controller.bump(['tasks'])
      controller.toast(t('task.archived'))
      return
    }
    if (choice !== 'delete') return
    const result = await controller.api.call('tasks.remove', { id: task.id })
    options.onDeleted?.()
    controller.bump(['tasks', 'blocks', 'sessions', 'entries', 'projects', 'conversations', 'reviews', 'plans', 'proposals'])
    controller.toast(result.movedEntries === 0
      ? t('task.deleted')
      : t(pluralUiKey(controller.state.locale, 'task.deletedMoved', result.movedEntries), { count: result.movedEntries, target: entriesTargetText(t, result.entriesTo) }))
  } catch (error: unknown) {
    controller.toastError(error)
  }
}
