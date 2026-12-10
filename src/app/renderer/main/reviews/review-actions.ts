// 复盘页和复盘列表共用的操作：
// - 导出 Markdown（V-06）：单篇或按项目批量；导出前提示「可能含敏感工作内容」（S-04），位置由主进程的系统保存对话框选，文件 0600；
// - 删除（V-04）：确认框在复盘页（影响表；它产生的建议还在待确认时给两个单选：保留 / 一起拒绝，保留的显示来源已删除，需求覆盖审查 14），这里做数条数和真正删除。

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

/** 这份复盘产生的、还在待确认里的建议数；读不到时提示原因并返回 null（不删：确认框要写明会不会一起拒绝）。 */
export async function pendingProposalCount(controller: MainController, summary: ReviewSummary): Promise<number | null> {
  try {
    const views = await controller.api.call('proposals.list', { tab: 'pending' })
    return views.filter(view => view.proposal.origin === 'review' && view.proposal.originId === summary.id).length
  } catch (error: unknown) {
    controller.toastError(error)
    return null
  }
}

/** 删除一份复盘（确认由页面的删除框做完了）；删掉了返回 true。rejectPending：一起拒绝它产生的待确认建议，pending 是那时的条数。 */
export async function removeReview(
  controller: MainController,
  summary: ReviewSummary,
  rejectPending: boolean,
  pending: number,
): Promise<boolean> {
  try {
    await controller.api.call('reviews.remove', { id: summary.id, rejectPending })
  } catch (error: unknown) {
    controller.toastError(error)
    return false
  }
  controller.bump(['reviews', 'proposals'])
  controller.toast(rejectPending ? controller.t('review.deletedRejected', { count: pending }) : controller.t('review.deleted'))
  return true
}
