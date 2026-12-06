// 会话核对（需求 R-01 恢复流程、AT-11，design-spec 9.7）：显示开始时间、最后活动时间、空白区间长度，
// 四个选项：以最后活动时间结束；继续计时（空白算入）；手动填写结束时间（介于最后一个区间的开始和现在之间）；
// 丢弃空白区间后继续。系统时钟比最后活动时间早时（C35），「继续」和「丢弃」换成回拨的含义和文案：
// 按现在的时间继续（晚于现在的时长不算）；保留已记录的时长，从现在接着算。
// 选择之前不改数据，累计时长按「截止到最后活动时间」显示。可以先「稍后核对」。

import { useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { parseLocalDateTime, toLocalDateTime } from '../../../../shared/time.ts'
import { clockIsBehind } from '../../../../shared/time-rules.ts'
import type { ReconcileInfo, ReconcileOption, SessionInterval } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { sessionElapsed } from '../../session-time.ts'
import { useController, useMain, useNow, useToday } from '../hooks.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'

export function ReconcileHost(): ReactElement | null {
  const info = useMain(state => state.reconcile)
  return info === null ? null : <ReconcileDialog key={info.session.id} info={info} />
}

/** behindLabel：系统时钟比最后活动时间早时这个选项的文案，这时主进程按回拨的含义执行（sessions.reconcile）。 */
export const RECONCILE_OPTIONS: ReadonlyArray<{ option: ReconcileOption; label: UiKey; behindLabel?: UiKey }> = [
  { option: 'end-at-last-activity', label: 'reconcile.option.endAtLast' },
  { option: 'continue', label: 'reconcile.option.continue', behindLabel: 'reconcile.option.continueBehind' },
  { option: 'end-at', label: 'reconcile.option.endAt' },
  { option: 'discard-gap', label: 'reconcile.option.discardGap', behindLabel: 'reconcile.option.keepRecorded' },
]

function reasonLabel(reason: ReconcileInfo['reason']): UiKey {
  if (reason === 'clock-back') return 'reconcile.reason.clockBack'
  return reason === 'startup' ? 'reconcile.reason.startup' : 'reconcile.reason.longGap'
}

/**
 * 最后一段，和主进程 sessions.reconcile 手填结束时间时截的是同一段。
 * 未结束的那段优先：区间按开始时间排序，时钟回拨到开始之前时，正在走的那段不在列表末尾。
 */
function lastInterval(info: ReconcileInfo): SessionInterval | undefined {
  const { intervals } = info.session
  return intervals.find(iv => iv.endAt === null) ?? intervals.at(-1)
}

/** 手动结束时间的下限：最后一段的开始。 */
export function lastIntervalStart(info: ReconcileInfo): number {
  return lastInterval(info)?.startAt ?? info.session.startedAt
}

/**
 * 手动结束时间的默认值：不改就确定时，时长和选「以最后活动时间结束」一样。回拨时它晚于现在，校验会提示改填（C35）。
 * 坑：最后活动时间和已关闭区间的终点都不能单独用。选过「保留」之后最后活动时间退回到回拨后的时钟，最后一段已关闭时只看它，
 * 这段已记录的时长会被截短；最后一段还在走时取别的区间的终点，又会把回拨量记成工作时长。
 */
function defaultEndAt(info: ReconcileInfo): number {
  const tail = lastInterval(info)
  return Math.max(info.lastActivityAt, tail?.endAt ?? tail?.startAt ?? info.session.startedAt)
}

function ReconcileDialog({ info }: { info: ReconcileInfo }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [option, setOption] = useState<ReconcileOption | null>(null)
  const [editedEndAtText, setEndAtText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const { session } = info
  // 对话框开着时系统时钟可能被改：定时和窗口获得焦点时重新渲染，选项文案跟着现在的时钟（主进程在确定时也按当时的时钟判定）。
  // 校验用这一刻的时间，不用 useNow 的值：它最多旧 30 秒，刚过去的一分钟会被判成「晚于现在」
  useNow(30_000)
  const now = controller.now()
  const behind = clockIsBehind(info.lastActivityAt, now)
  const lowest = lastIntervalStart(info)
  const defaultAt = defaultEndAt(info)
  const defaultText = toLocalDateTime(defaultAt, tz)
  const endAtText = editedEndAtText ?? defaultText
  // 分钟精度的输入框会丢秒，夏令时回拨时也无法区分两次出现的同一时刻。
  const endAt = endAtText === defaultText ? defaultAt : parseLocalDateTime(endAtText, tz)
  const endAtValid = endAt !== null && endAt >= lowest && endAt <= now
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
      <p className="db-modal-message">{t(reasonLabel(info.reason))}</p>
      {behind && info.reason !== 'clock-back' ? <p className="db-modal-message">{t('reconcile.reason.clockBack')}</p> : null}
      <dl className="db-facts">
        {info.taskTitle === null ? null : <div><dt>{t('reconcile.task')}</dt><dd>{info.taskTitle}</dd></div>}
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
          {/* 和选「以最后活动时间结束」的结果同一口径（shared/time-rules.ts 的 intervalElapsed） */}
          <dd>{formatDuration(locale, sessionElapsed(session, now))}</dd>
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
            <span>{t(behind ? item.behindLabel ?? item.label : item.label)}</span>
          </label>
        ))}
      </fieldset>
      {/* 最后一段晚于现在时没有合法的结束时间，不显示输入框，确定按钮保持不可用 */}
      {option === 'end-at' && lowest > now ? <p className="db-form-error" role="alert">{t('reconcile.endAtUnavailable')}</p> : null}
      {option === 'end-at' && lowest <= now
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
