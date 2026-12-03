// 时间块表单（需求 C-03，design-spec 9.5）：类型（任务 / 忙碌）、任务或标题、日期、开始、结束、时区（只读）、备注。
// 输入变化后调 blocks.check：结束不晚于开始、跨本地午夜等错误不能保存；与既有块重叠时列出重叠的块，
// 用户明确选「仍然保存」才保存；超过任务截止日期只提醒。保存时主进程再按当前日历校验一次。

import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { crossesLocalMidnight } from '../../../../shared/time-rules.ts'
import type { BlockCheck, BlockIssue, Id } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { adjustedBlockTimes, fieldsFromInitial, toDraft, type BlockFormFields, type BlockFormInitial } from '../block-form-model.ts'
import { useController, useMain, useQuery } from '../hooks.ts'

export interface BlockFormProps {
  initial: BlockFormInitial
  blockId: Id | null
  /** 编辑时块所属任务的标题：任务已完成或归档时不在待办列表里，仍要能显示。 */
  currentTaskTitle?: string | null
  onClose: () => void
}

const CHECK_DELAY_MS = 250

export function issueText(t: Translate, issue: BlockIssue): string {
  return t(`block.issue.${issue.code}`, { date: issue.detail ?? '' })
}

export function BlockForm({ initial, blockId, currentTaskTitle = null, onClose }: BlockFormProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const [fields, setFields] = useState<BlockFormFields>(() => fieldsFromInitial(initial))
  const [check, setCheck] = useState<{ key: string; result: BlockCheck } | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const original = initial.originalTimes
  const draft = useMemo(() => toDraft(fields, tz, original), [fields, tz, original])
  const adjustedTimes = adjustedBlockTimes(fields, draft, tz)
  const key = draft === null ? null : JSON.stringify(draft)
  const set = (patch: Partial<BlockFormFields>): void => {
    setFields(prev => ({ ...prev, ...patch }))
    setSaveError(null)
  }

  const runCheck = async (): Promise<BlockCheck | null> => {
    if (draft === null || key === null) return null
    const params = blockId === null ? { draft } : { draft, ignoreBlockId: blockId }
    const result = await controller.api.call('blocks.check', params)
    setCheck({ key, result })
    setCheckError(null)
    return result
  }

  useEffect(() => {
    if (key === null) return undefined
    const timer = setTimeout(() => {
      runCheckSafely()
    }, CHECK_DELAY_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [key])

  function runCheckSafely(): void {
    runCheck().catch((error: unknown) => {
      setCheckError(describeError(locale, errorInfoOf(error)))
    })
  }

  const current = check !== null && check.key === key ? check.result : null
  const errors = current?.errors ?? []
  const overlap = current?.warnings.find(issue => issue.code === 'overlap') ?? null
  const otherWarnings = current?.warnings.filter(issue => issue.code !== 'overlap') ?? []
  // 夏令时结束回拨到重复小时后，结束的表盘时刻可能更早，是否跨午夜由两个实际时间点决定（7.4）。
  const crossDayStart = original === undefined
    ? blockId !== null && initial.endMin < initial.startMin
    : crossesLocalMidnight(original.startAt, original.endAt, tz)

  const save = async (acceptOverlap: boolean): Promise<void> => {
    if (saving || draft === null) return
    setSaving(true)
    setSaveError(null)
    try {
      // 校验结果过期（输入刚改过、还没来得及校验）时先校验，保证提示和保存用的是同一份草稿。
      const result = current ?? await runCheck()
      if (result === null || result.errors.length > 0) {
        setSaving(false)
        return
      }
      if (!acceptOverlap && result.warnings.some(issue => issue.code === 'overlap')) {
        setSaving(false)
        return
      }
      if (blockId === null) await controller.api.call('blocks.create', { draft, acceptOverlap })
      else await controller.api.call('blocks.update', { id: blockId, draft, acceptOverlap })
      controller.bump(['blocks'])
      controller.toast(t(blockId === null ? 'block.created' : 'block.updated'))
      onClose()
    } catch (error: unknown) {
      setSaving(false)
      // 保存前别处刚加了一个重叠的块：重新校验，把重叠的块列出来让用户决定（C-03）。
      if (isErrorCode(error, 'daybook/block/overlap')) {
        runCheckSafely()
        return
      }
      setSaveError(describeError(locale, errorInfoOf(error)))
    }
  }

  const taskOptions = (tasks.data ?? []).map(item => ({ id: item.task.id, title: item.task.title, project: item.projectName }))
  if (initial.taskId !== null && !taskOptions.some(option => option.id === initial.taskId)) {
    // 不在待办列表里的任务（已完成、已归档）：用调用方给的标题；没有标题时写一句可读的说明，不把内部 ID 显示出来（N-08）。
    taskOptions.unshift({ id: initial.taskId, title: currentTaskTitle ?? t('block.taskNotListed'), project: null })
  }
  const blocked = draft === null || errors.length > 0 || saving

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
