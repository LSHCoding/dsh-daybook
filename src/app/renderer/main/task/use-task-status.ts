// 改任务状态的共用逻辑（任务详情勾选框、状态菜单、项目任务列表行的圆形勾选框共用）。
// 有未结束的会话时完成任务不自动结束会话（红线 2、T-02、D40）：主进程报 daybook/task/session-open，
// 这时让用户选「结束会话后完成」或「保持会话并完成」，只问这一次；会话待核对时不能直接结束（9.7），改为提供「去核对」。

import { taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Id, TaskStatus } from '../../../../shared/types.ts'
import { isErrorCode, run } from '../../api.ts'
import { useLocale, useT } from '../../i18n.ts'
import { useController } from '../hooks.ts'

/**
 * previous 是改之前的状态：完成任务时气泡带「撤销」（spec 5.5、notes 第 12 节第 39 条，⌘Z 也能点），撤销改回它；不给时改回「待办」。
 * 有未结束的会话时走确认框（选了「结束会话」的话撤销不了会话），那条路径不带撤销。
 */
export function useSetTaskStatus(): (taskId: Id, status: TaskStatus, previous?: TaskStatus) => void {
  const controller = useController()
  const t = useT()
  const locale = useLocale()

  const changed = (status: TaskStatus, undoTo?: { taskId: Id; status: TaskStatus }): void => {
    controller.bump(['tasks', 'sessions'])
    const text = t('task.statusChanged', { status: taskStatusName(locale, status) })
    if (undoTo === undefined) {
      controller.toast(text)
      return
    }
    controller.toast(text, 'info', {
      label: t('sheet.undo'),
      undo: true,
      run: () => {
        run((async () => {
          try {
            await controller.api.call('tasks.setStatus', { id: undoTo.taskId, status: undoTo.status })
            changed(undoTo.status)
          } catch (error: unknown) {
            controller.toastError(error)
          }
        })())
      },
    })
  }

  const askOpenSession = async (taskId: Id): Promise<'end' | 'keep' | null> => {
    await controller.refreshCurrent()
    const open = controller.state.current
    if (open !== null && open.session.taskId === taskId && open.session.reconcilePending) {
      const choice = await controller.confirm({
        title: t('task.sessionOpen.title'),
        message: t('task.sessionOpen.pendingMessage'),
        buttons: [
          { id: 'cancel', label: t('common.cancel') },
          { id: 'keep', label: t('task.sessionOpen.keep') },
          { id: 'reconcile', label: t('reconcile.open'), tone: 'primary' },
        ],
        defaultButton: 'reconcile',
        cancelButton: 'cancel',
      })
      if (choice === 'reconcile') await controller.openReconcile()
      return choice === 'keep' ? 'keep' : null
    }
    const choice = await controller.confirm({
      title: t('task.sessionOpen.title'),
      message: t('task.sessionOpen.message'),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        { id: 'keep', label: t('task.sessionOpen.keep') },
        { id: 'end', label: t('task.sessionOpen.end'), tone: 'primary' },
      ],
      defaultButton: 'end',
      cancelButton: 'cancel',
    })
    return choice === 'end' || choice === 'keep' ? choice : null
  }

  const setStatus = async (taskId: Id, status: TaskStatus, previous: TaskStatus): Promise<void> => {
    try {
      await controller.api.call('tasks.setStatus', { id: taskId, status })
      changed(status, status === 'done' ? { taskId, status: previous } : undefined)
      return
    } catch (error: unknown) {
      if (!isErrorCode(error, 'daybook/task/session-open')) {
        controller.toastError(error)
        return
      }
    }
    const openSession = await askOpenSession(taskId)
    if (openSession === null) return
    try {
      await controller.api.call('tasks.setStatus', { id: taskId, status, openSession })
      changed(status)
    } catch (error: unknown) {
      controller.toastError(error)
      controller.bump(['tasks', 'sessions'])
    }
  }

  return (taskId, status, previous = 'todo') => {
    run(setStatus(taskId, status, previous))
  }
}
