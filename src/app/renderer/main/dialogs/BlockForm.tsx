// 时间块表单（需求 C-03，design-spec 9.5）：类型（任务 / 忙碌）、任务或标题、日期、开始、结束、时区（只读）、备注。
// 校验与保存在 block-editor.ts，和任务页里就地编辑计划时段共用：错误不能保存，重叠要用户选「仍然保存」，超过截止日期只提醒。

import type { ReactElement } from 'react'
import type { BlockIssue, Id } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { timeRange } from '../../format.ts'
import { useT, type Translate } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { useBlockEditor } from '../block-editor.ts'
import type { BlockFormInitial } from '../block-form-model.ts'
import { useController, useMain, useQuery } from '../hooks.ts'

export interface BlockFormProps {
  initial: BlockFormInitial
  blockId: Id | null
  /** 编辑时块所属任务的标题：任务已完成或归档时不在待办列表里，仍要能显示。 */
  currentTaskTitle?: string | null
  onClose: () => void
}

export function issueText(t: Translate, issue: BlockIssue): string {
  return t(`block.issue.${issue.code}`, { date: issue.detail ?? '' })
}

export function BlockForm({ initial, blockId, currentTaskTitle = null, onClose }: BlockFormProps): ReactElement {
  const controller = useController()
  const t = useT()
  const tz = useMain(state => state.tz)
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const editor = useBlockEditor(initial, blockId)
  const { fields, set, draft, adjustedTimes, current, errors, overlap, otherWarnings, checkError, saveError, crossDayStart } = editor
  const { blocked } = editor

  const save = async (acceptOverlap: boolean): Promise<void> => {
    const saved = await editor.save(acceptOverlap)
    if (saved === null) return
    controller.toast(t(blockId === null ? 'block.created' : 'block.updated'))
    onClose()
  }

  const taskOptions = (tasks.data ?? []).map(item => ({ id: item.task.id, title: item.task.title, project: item.projectName }))
  if (initial.taskId !== null && !taskOptions.some(option => option.id === initial.taskId)) {
    // 不在待办列表里的任务（已完成、已归档）：用调用方给的标题；没有标题时写一句可读的说明，不把内部 ID 显示出来（N-08）。
    taskOptions.unshift({ id: initial.taskId, title: currentTaskTitle ?? t('block.taskNotListed'), project: null })
  }

  return (
    <Modal
      wide
      title={t(blockId === null ? 'block.new' : 'block.edit')}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
          {overlap === null
            ? (
              <button
                type="button"
                className="db-button db-button-primary"
                disabled={blocked}
                onClick={() => {
                  run(save(false))
                }}
              >
                {t('common.save')}
              </button>
            )
            : (
              <button
                type="button"
                className="db-button db-button-warn"
                disabled={blocked}
                onClick={() => {
                  run(save(true))
                }}
              >
                {t('block.saveAnyway')}
              </button>
            )}
        </>
      )}
    >
      <div className="db-form">
        {crossDayStart ? <p className="db-notice db-notice-warn" role="note">{t('block.crossDayNotice')}</p> : null}
        <fieldset className="db-segmented" aria-describedby="db-block-kind-hint">
          <legend className="db-field-label">{t('block.kind')}</legend>
          {(['task', 'busy'] as const).map(kind => (
            <label key={kind} className="db-segmented-option">
              <input
                type="radio"
                name="db-block-kind"
                value={kind}
                checked={fields.kind === kind}
                onChange={() => {
                  set({ kind })
                }}
              />
              <span>{t(kind === 'task' ? 'block.kind.task' : 'block.kind.busy')}</span>
            </label>
          ))}
        </fieldset>
        <p id="db-block-kind-hint" className="db-field-hint">{t(fields.kind === 'task' ? 'block.kind.taskHint' : 'block.kind.busyHint')}</p>
        {fields.kind === 'task'
          ? (
            <label className="db-field">
              <span className="db-field-label">{t('block.task')}</span>
              <select
                className="db-select"
                value={fields.taskId}
                onChange={(event) => {
                  set({ taskId: event.target.value })
                }}
              >
                <option value="">{t('block.taskPlaceholder')}</option>
                {taskOptions.map(option => (
                  <option key={option.id} value={option.id}>{option.project === null ? option.title : `${option.title} · ${option.project}`}</option>
                ))}
              </select>
            </label>
          )
          : (
            <label className="db-field">
              <span className="db-field-label">{t('block.title')}</span>
              <input
                className="db-input"
                value={fields.title}
                placeholder={t('block.titlePlaceholder')}
                onChange={(event) => {
                  set({ title: event.target.value })
                }}
              />
            </label>
          )}
        <div className="db-field-row">
          <label className="db-field">
            <span className="db-field-label">{t('block.date')}</span>
            <input
              className="db-input"
              type="date"
              value={fields.date}
              onChange={(event) => {
                set({ date: event.target.value })
              }}
            />
          </label>
          <label className="db-field">
            <span className="db-field-label">{t('block.start')}</span>
            <input
              className="db-input"
              type="time"
              value={fields.start}
              onChange={(event) => {
                set({ start: event.target.value })
              }}
            />
          </label>
          <label className="db-field">
            <span className="db-field-label">{t('block.end')}</span>
            <input
              className="db-input"
              type="time"
              value={fields.end}
              aria-describedby="db-block-end-hint"
              onChange={(event) => {
                set({ end: event.target.value })
              }}
            />
          </label>
        </div>
        <p className="db-field-hint" id="db-block-end-hint">{t('block.endHint')}</p>
        {adjustedTimes === null ? null : <p className="db-notice db-notice-warn" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
        <div className="db-field">
          <span className="db-field-label">{t('block.tz')}</span>
          <output className="db-readonly">{tz}</output>
        </div>
        <label className="db-field">
          <span className="db-field-label">{t('block.note')}</span>
          <textarea
            className="db-textarea"
            rows={2}
            value={fields.note}
            onChange={(event) => {
              set({ note: event.target.value })
            }}
          />
        </label>
        <div className="db-check" aria-live="polite">
          {draft === null ? <p className="db-form-error">{t('block.incomplete')}</p> : null}
          {errors.map(issue => <p key={issue.code} className="db-form-error" role="alert">{issueText(t, issue)}</p>)}
          {overlap === null || current === null
            ? null
            : (
              <div className="db-notice db-notice-warn" role="alert">
                <p>{issueText(t, overlap)}</p>
                <ul className="db-overlap-list">
                  {current.overlaps.map(item => (
                    <li key={item.block.id}>
                      {timeRange(item.block.startAt, item.block.endAt, tz)}
                      {' '}
                      {item.block.kind === 'busy' ? `${item.block.title} · ${t('calendar.busy')}` : item.taskTitle ?? ''}
                    </li>
                  ))}
                </ul>
                <p className="db-field-hint">{t('block.overlapHint')}</p>
              </div>
            )}
          {otherWarnings.map(issue => <p key={issue.code} className="db-notice db-notice-warn">{issueText(t, issue)}</p>)}
          {checkError === null ? null : <p className="db-form-error" role="alert">{checkError}</p>}
          {saveError === null ? null : <p className="db-form-error" role="alert">{saveError}</p>}
        </div>
      </div>
    </Modal>
  )
}
