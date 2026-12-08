// 改任务状态的共用逻辑（任务详情勾选框、状态菜单、项目任务列表行的圆形勾选框共用）。
// 有未结束的会话时完成任务不自动结束会话（红线 2、T-02、D40）：主进程报 daybook/task/session-open，
// 这时让用户选「结束会话后完成」或「保持会话并完成」，只问这一次；会话待核对时不能直接结束（9.7），改为提供「去核对」。

import { taskStatusName } from '../../../../shared/i18n/common.ts'
import type { Id, TaskStatus } from '../../../../shared/types.ts'
import { isErrorCode, run } from '../../api.ts'
import { useLocale, useT } from '../../i18n.ts'
import { useController } from '../hooks.ts'

export function useSetTaskStatus(): (taskId: Id, status: TaskStatus) => void {
  const controller = useController()
  const t = useT()
  const locale = useLocale()

  const changed = (status: TaskStatus): void => {
    controller.bump(['tasks', 'sessions'])
    controller.toast(t('task.statusChanged', { status: taskStatusName(locale, status) }))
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

  const setStatus = async (taskId: Id, status: TaskStatus): Promise<void> => {
    try {
      await controller.api.call('tasks.setStatus', { id: taskId, status })
      changed(status)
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

  return (taskId, status) => {
    run(setStatus(taskId, status))
  }
}
