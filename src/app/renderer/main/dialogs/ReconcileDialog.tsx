// 会话核对（需求 R-01 恢复流程、AT-11，design-spec 9.7）：显示开始时间、最后活动时间、空白区间长度，
// 四个选项：以最后活动时间结束；继续计时（空白算入）；手动填写结束时间（介于最后一个区间的开始和现在之间）；
// 丢弃空白区间后继续。选择之前不改数据，累计时长按「截止到最后活动时间」显示。可以先「稍后核对」。

import { useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { parseLocalDateTime, toLocalDateTime } from '../../../../shared/time.ts'
import type { ReconcileInfo, ReconcileOption } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { elapsedUntil } from '../../session-time.ts'
import { useController, useMain, useToday } from '../hooks.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'

export function ReconcileHost(): ReactElement | null {
  const info = useMain(state => state.reconcile)
  return info === null ? null : <ReconcileDialog key={info.session.id} info={info} />
}

export const RECONCILE_OPTIONS: ReadonlyArray<{ option: ReconcileOption; label: UiKey }> = [
  { option: 'end-at-last-activity', label: 'reconcile.option.endAtLast' },
  { option: 'continue', label: 'reconcile.option.continue' },
  { option: 'end-at', label: 'reconcile.option.endAt' },
  { option: 'discard-gap', label: 'reconcile.option.discardGap' },
]

/** 手动结束时间的下限：最后一个区间的开始（区间还没结束时它就是当前区间）。 */
export function lastIntervalStart(info: ReconcileInfo): number {
  return info.session.intervals.at(-1)?.startAt ?? info.session.startedAt
}

function ReconcileDialog({ info }: { info: ReconcileInfo }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [option, setOption] = useState<ReconcileOption | null>(null)
  const [endAtText, setEndAtText] = useState(() => toLocalDateTime(info.lastActivityAt, tz))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const { session } = info
  const lowest = lastIntervalStart(info)
  const endAt = parseLocalDateTime(endAtText, tz)
  const endAtValid = endAt !== null && endAt >= lowest && endAt <= controller.now()
  const ready = option !== null && (option !== 'end-at' || endAtValid) && !saving

  const apply = async (): Promise<void> => {
    if (option === null || !ready) return
    setSaving(true)
    setError(null)
    try {
      const params = option === 'end-at' && endAt !== null
        ? { id: session.id, option, endAt }
        : { id: session.id, option }
      await controller.api.call('sessions.reconcile', params)
      controller.closeReconcile()
      controller.bump(['sessions'])
      await controller.refreshCurrent()
      controller.toast(t('reconcile.done'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
      setSaving(false)
    }
  }

  const close = (): void => {
    controller.closeReconcile()
  }

  return (
    <Modal
      title={t('reconcile.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" onClick={close}>{t('reconcile.later')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            disabled={!ready}
            onClick={() => {
              run(apply())
            }}
          >
            {t('reconcile.apply')}
          </button>
        </>
      )}
    >
      <p className="db-modal-message">{t(info.reason === 'startup' ? 'reconcile.reason.startup' : 'reconcile.reason.longGap')}</p>
      <dl className="db-facts">
        <div>
          <dt>{t('reconcile.task')}</dt>
          <dd>{info.taskTitle}</dd>
        </div>
        <div>
          <dt>{t('reconcile.startedAt')}</dt>
          <dd>{dateTimeLabel(session.startedAt, tz, today)}</dd>
        </div>
        <div>
          <dt>{t('reconcile.lastActivity')}</dt>
          <dd>{dateTimeLabel(info.lastActivityAt, tz, today)}</dd>
        </div>
        <div>
          <dt>{t('reconcile.gap')}</dt>
          <dd>{formatDuration(locale, info.gapMs)}</dd>
        </div>
        <div>
          <dt>{t('reconcile.elapsed')}</dt>
          <dd>{formatDuration(locale, elapsedUntil(session.intervals, info.lastActivityAt))}</dd>
        </div>
      </dl>
      <fieldset className="db-options">
        <legend className="db-sr-only">{t('reconcile.title')}</legend>
        {RECONCILE_OPTIONS.map(item => (
          <label key={item.option} className="db-option">
            <input
              type="radio"
              name="db-reconcile-option"
              value={item.option}
              checked={option === item.option}
              data-autofocus={item.option === 'end-at-last-activity' ? '' : undefined}
              onChange={() => {
                setOption(item.option)
                setError(null)
              }}
            />
            <span>{t(item.label)}</span>
          </label>
        ))}
      </fieldset>
      {option === 'end-at'
        ? (
          <label className="db-field">
            <span className="db-field-label">{t('reconcile.endAtLabel')}</span>
            <input
              className="db-input"
              type="datetime-local"
              value={endAtText}
              aria-invalid={!endAtValid}
              onChange={(event) => {
                setEndAtText(event.target.value)
              }}
            />
            {endAtValid ? null : <span className="db-form-error" role="alert">{t('reconcile.endAtInvalid', { from: dateTimeLabel(lowest, tz, today) })}</span>}
          </label>
        )
        : null}
      <p className="db-field-hint">{t('reconcile.hint')}</p>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </Modal>
  )
}
