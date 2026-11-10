// 复盘页和复盘列表共用的操作：
// - 导出 Markdown（V-06）：单篇或按项目批量；导出前提示「可能含敏感工作内容」（S-04），位置由主进程的系统保存对话框选，文件 0600；
// - 删除（V-04）：先确认；它产生的建议还在待确认时说明条数，可以一起拒绝，也可以保留（保留的显示来源已删除，需求覆盖审查 14）。

import type { AppParams } from '../../../../shared/app-api.ts'
import type { ReviewSummary } from '../../../../shared/types.ts'
import type { MainController } from '../controller.ts'

export async function exportReviews(controller: MainController, params: AppParams<'reviews.exportMarkdown'>, count: number): Promise<void> {
  const choice = await controller.confirm({
    title: count === 1 ? controller.t('review.export.titleOne') : controller.t('review.export.titleMany', { count }),
    message: controller.t('review.export.message'),
    buttons: [
      { id: 'cancel', label: controller.t('common.cancel') },
      { id: 'export', label: controller.t('review.export.choose'), tone: 'primary' },
    ],
    defaultButton: 'export',
    cancelButton: 'cancel',
  })
  if (choice !== 'export') return
  try {
    const result = await controller.api.call('reviews.exportMarkdown', params)
    // 用户在保存对话框里取消时 path 为 null，不提示。
    if (result.path !== null) controller.toast(controller.t('review.exported', { path: result.path }))
  } catch (error: unknown) {
    controller.toastError(error)
  }
}

/** 删除一份复盘；删掉了返回 true。数不出它产生的待确认建议时不删（确认框要写明会不会一起拒绝），说明原因。 */
export async function removeReview(controller: MainController, summary: ReviewSummary): Promise<boolean> {
  let pending: number
  try {
    const views = await controller.api.call('proposals.list', { tab: 'pending' })
    pending = views.filter(view => view.proposal.origin === 'review' && view.proposal.originId === summary.id).length
  } catch (error: unknown) {
    controller.toastError(error)
    return false
  }
  const choice = await controller.confirm({
    title: controller.t('review.delete.title'),
    message: pending > 0 ? controller.t('review.delete.messagePending', { count: pending }) : controller.t('review.delete.message'),
    buttons: pending > 0
      ? [
        { id: 'cancel', label: controller.t('common.cancel') },
        { id: 'keep', label: controller.t('review.delete.keepProposals', { count: pending }) },
        { id: 'reject', label: controller.t('review.delete.rejectProposals', { count: pending }), tone: 'danger' },
      ]
      : [{ id: 'cancel', label: controller.t('common.cancel') }, { id: 'delete', label: controller.t('common.delete'), tone: 'danger' }],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice === 'cancel') return false
  try {
    await controller.api.call('reviews.remove', { id: summary.id, rejectPending: choice === 'reject' })
  } catch (error: unknown) {
    controller.toastError(error)
    return false
  }
  controller.bump(['reviews', 'proposals'])
  controller.toast(choice === 'reject' ? controller.t('review.deletedRejected', { count: pending }) : controller.t('review.deleted'))
  return true
}
