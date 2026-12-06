// 时间块详情（需求 C-03、design-spec 9.5）：时间、时区、备注、来源（用户 / 已确认的 AI 建议）、标记、变更记录；
// 操作：编辑、开始计时（从计划块开始的会话关联该块，R-01）、打开任务、移除（不删除任务、会话或记录）。

import type { ReactElement } from 'react'
import { crossesLocalMidnight } from '../../../../shared/time-rules.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel, datedRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { initialFromBlock } from '../block-form-model.ts'
import type { BlockDialog } from '../controller.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { BlockForm } from './BlockForm.tsx'

export function BlockDialogHost(): ReactElement | null {
  const dialog = useMain(state => state.blockDialog)
  const controller = useController()
  if (dialog === null) return null
  const close = (): void => {
    controller.closeBlockDialog()
  }
  if (dialog.mode === 'form') {
    return (
      <BlockForm
        key={`form:${dialog.blockId ?? 'new'}`}
        initial={dialog.initial}
        blockId={dialog.blockId}
        currentTaskTitle={dialog.taskTitle}
        onClose={close}
      />
    )
  }
  return <BlockDetailDialog key={`detail:${dialog.id}`} dialog={dialog} onClose={close} />
}

function BlockDetailDialog({ dialog, onClose }: { dialog: Extract<BlockDialog, { mode: 'detail' }>; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const detail = useQuery('blocks.get', { id: dialog.id }, ['blocks', 'tasks', 'projects'])
  const data = detail.data

  if (data === null) {
    return (
      <Modal
        title={t('blockDetail.title')}
        onClose={onClose}
        closeOnBackdrop
        footer={<button type="button" className="db-button" onClick={onClose}>{t('common.close')}</button>}
      >
        {detail.error === null
          ? <p className="db-muted">{t('common.loading')}</p>
          : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>}
      </Modal>
    )
  }

  const item = data.block
  const { block } = item
  const busy = block.kind === 'busy'
  const title = busy ? block.title : item.taskTitle ?? ''
  const crossDay = crossesLocalMidnight(block.startAt, block.endAt, tz)

  const remove = async (): Promise<void> => {
    const choice = await controller.confirm({
      title: t('blockDetail.remove.title'),
      message: t('blockDetail.remove.message'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'remove', label: t('common.remove'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'remove') return
    try {
      await controller.api.call('blocks.remove', { id: block.id })
      controller.bump(['blocks'])
      controller.toast(t('block.removed'))
      onClose()
    } catch (error: unknown) {
      controller.toast(describeError(locale, errorInfoOf(error)), 'error')
    }
  }

  return (
    <Modal
      title={t('blockDetail.title')}
      onClose={onClose}
      closeOnBackdrop
      footer={(
        <>
          <button
            type="button"
            className="db-button db-button-danger"
            onClick={() => {
              run(remove())
            }}
          >
            {t('common.remove')}
          </button>
          <span className="db-spacer" />
          {block.taskId === null
            ? null
            : (
              <>
                <button
                  type="button"
                  className="db-button"
                  onClick={() => {
                    const taskId = block.taskId
                    if (taskId === null) return
                    onClose()
                    controller.navigate({ name: 'task', id: taskId })
                  }}
                >
                  {t('blockDetail.openTask')}
                </button>
                <button
                  type="button"
                  className="db-button"
                  disabled={item.archived}
                  onClick={() => {
                    const taskId = block.taskId
                    if (taskId === null) return
                    onClose()
                    run(controller.startSession(taskId, block.id))
                  }}
                >
                  {t('session.start')}
                </button>
              </>
            )}
          <button
            type="button"
            className="db-button db-button-primary"
            data-autofocus=""
            onClick={() => {
              controller.openBlockForm(initialFromBlock(item, tz), block.id, item.taskTitle)
            }}
          >
            {t('common.edit')}
          </button>
        </>
      )}
    >
      <div className="db-block-detail">
        <p className="db-block-detail-title">
          {title}
          {busy ? <span className="db-marker">{t('calendar.busy')}</span> : null}
          {item.overdue ? <span className="db-marker db-marker-warn">{t('calendar.overdue')}</span> : null}
          {item.archived ? <span className="db-marker">{t('calendar.archived')}</span> : null}
          {crossDay ? <span className="db-marker">{t('calendar.crossDay')}</span> : null}
        </p>
        {item.projectName === null ? null : <p className="db-muted">{item.projectName}</p>}
        <p>{datedRange(block.startAt, block.endAt, tz, today)}</p>
        <p className="db-muted">{t('blockDetail.tz', { tz })}</p>
        <p className="db-muted">{t(block.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}</p>
        {block.note === '' ? null : <p className="db-prewrap">{block.note}</p>}
        <h3 className="db-subtitle">{t('blockDetail.changes')}</h3>
        {data.changes.length === 0
          ? <p className="db-muted">{t('blockDetail.noChanges')}</p>
          : (
            <ul className="db-change-list">
              {data.changes.map(change => (
                <li key={change.id}>
                  {t('blockDetail.change', {
                    from: datedRange(change.oldStart, change.oldEnd, tz, today),
                    to: datedRange(change.newStart, change.newEnd, tz, today),
                    at: dateTimeLabel(change.changedAt, tz, today),
                  })}
                  {' · '}
                  {t(change.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}
                </li>
              ))}
            </ul>
          )}
      </div>
    </Modal>
  )
}
