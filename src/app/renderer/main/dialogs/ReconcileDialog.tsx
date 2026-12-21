// 会话核对（需求 R-01 恢复流程、AT-11，design-spec 9.7）：显示开始时间、最后活动时间、空白区间长度，
// 四个选项（单选卡片，第二行写选了以后会怎样）：以最后活动时间结束；继续计时（空白算入）；
// 手动填写结束时间（介于最后一个区间的开始和现在之间，日期 + 时刻两个控件，开始和现在在同一天时没有日期）；丢弃空白区间后继续。系统时钟比最后活动时间早时（C35），「继续」和「丢弃」换成回拨的含义和文案：
// 按现在的时间继续（晚于现在的时长不算）；保留已记录的时长，从现在接着算。
// 暂停中的会话没有在走的区间：「继续」「丢弃」都只清掉待核对标记，会话仍是暂停（sessions.reconcile），
// 所以文案换成「保持暂停」，不说「接着计时」；不回拨时「丢弃空白区间」和「保持暂停」结果一样，只留一个。
// 选择之前不改数据，累计时长按「截止到最后活动时间」显示。可以先「稍后核对」。

import { useState, type ReactElement } from 'react'
import { formatLocalTime, localDateOf, parseLocalDateTime } from '../../../../shared/time.ts'
import { clockIsBehind } from '../../../../shared/time-rules.ts'
import type { LocalDate, ReconcileInfo, ReconcileOption, SessionInterval } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { dateTimeLabel, formatDuration } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { ChoiceList, type ChoiceItem } from '../../ui/ChoiceList.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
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
  // 手动结束时间：日期 + 时刻；null 是没改过，取默认值（保留精确到秒的最后活动时间）。
  const [edited, setEdited] = useState<{ date: LocalDate; time: string } | null>(null)
  const [timeError, setTimeError] = useState<string | null>(null)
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
  const defaultValue = { date: localDateOf(defaultAt, tz), time: formatLocalTime(defaultAt, tz) }
  const value = edited ?? defaultValue
  // 分钟精度的输入框会丢秒，夏令时回拨时也无法区分两次出现的同一时刻。
  const typedAt = value.date === defaultValue.date && value.time === defaultValue.time
    ? defaultAt
    : parseLocalDateTime(`${value.date}T${value.time}`, tz)
  // 下限带秒（最后一段从 16:43:30 开始），提示和报错只写到分钟（16:43）。键入的整分落在下限所在的那一分钟里时取下限本身：
  // 否则照提示填 16:43 会得到 16:43:00，比下限早 30 秒，提示说能填、「确定」却不可用。
  const endAt = typedAt !== null && typedAt < lowest && typedAt >= lowest - lowest % 60_000 ? lowest : typedAt
  const startDate = localDateOf(lowest, tz)
  const nowDate = localDateOf(now, tz)
  const endAtValid = endAt !== null && endAt >= lowest && endAt <= now
  const unavailable = lowest > now
  // 范围不交给 TimeField 的 min / max：它只在父组件重画时才拿到新的「现在」，对话框开着时刚过去的一分钟会被判成晚于现在。
  const rangeError = startDate === nowDate
    ? t('ctl.time.error.outOfRange', { min: formatLocalTime(lowest, tz), max: formatLocalTime(now, tz) })
    : t('reconcile.endAtInvalid', { from: dateTimeLabel(lowest, tz, today) })
  const ready = option !== null && (option !== 'end-at' || (endAtValid && timeError === null && !unavailable)) && !saving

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

  const hm = (ms: number): string => formatLocalTime(ms, tz)
  const paused = session.status === 'paused'
  const titleKey = (item: (typeof RECONCILE_OPTIONS)[number]): UiKey => {
    if (paused && item.option === 'continue') return behind ? 'reconcile.option.keepPausedBehind' : 'reconcile.option.keepPaused'
    if (paused && item.option === 'discard-gap') return 'reconcile.option.keepRecordedPaused'
    return behind ? item.behindLabel ?? item.label : item.label
  }
  // 回拨时按普通口径算出来的时长是错的，不写后果行；手动填写没有可填的时刻时第二行写原因。
  const sub = (item: (typeof RECONCILE_OPTIONS)[number]): { sub?: string; warn?: boolean } => {
    if (item.option === 'end-at' && unavailable) return { sub: t('reconcile.endAtUnavailable'), warn: true }
    if (behind) return {}
    switch (item.option) {
      case 'end-at-last-activity':
        return { sub: t('reconcile.sub.endAtLast', { last: hm(info.lastActivityAt), duration: formatDuration(locale, sessionElapsed(session, now)) }) }
      case 'continue':
        if (paused) return { sub: t('reconcile.sub.keepPaused', { duration: formatDuration(locale, sessionElapsed(session, now)) }) }
        return { sub: t('reconcile.sub.continue', { start: hm(session.startedAt), duration: formatDuration(locale, now - session.startedAt) }) }
      case 'end-at':
        return { sub: t('reconcile.sub.endAt') }
      default:
        return { sub: t('reconcile.sub.discardGap', { from: hm(info.lastActivityAt), to: hm(now), duration: formatDuration(locale, info.gapMs) }) }
    }
  }
  const choices: Array<ChoiceItem<ReconcileOption>> = RECONCILE_OPTIONS.filter(item => !(paused && !behind && item.option === 'discard-gap')).map(item => ({
    value: item.option,
    title: t(titleKey(item)),
    ...sub(item),
    ...(item.option === 'end-at' && !unavailable
      ? {
        extra: (
          <>
            <span className="db-field-label">{t('reconcile.endAtField')}</span>
            {startDate === nowDate
              ? null
              : (
                <DateField
                  label={t('reconcile.endAtDate')}
                  value={value.date}
                  today={today}
                  min={startDate}
                  clearLabel={null}
                  onChange={(date) => {
                    if (date !== null) setEdited({ date, time: value.time })
                  }}
                />
              )}
            <TimeField
              label={t('reconcile.endAtLabel')}
              value={value.time}
              showError={false}
              errorId="db-reconcile-error"
              onErrorChange={setTimeError}
              onChange={(time) => {
                setEdited({ date: value.date, time })
              }}
            />
            <span className="db-field-hint">
              {startDate === nowDate
                ? t('reconcile.endAtRange', { from: hm(lowest), to: hm(now) })
                : t('reconcile.endAtRange', { from: dateTimeLabel(lowest, tz, today), to: dateTimeLabel(now, tz, today) })}
            </span>
            {timeError === null && endAtValid
              ? null
              : <p className="db-form-error" id="db-reconcile-error" role="alert">{timeError ?? rangeError}</p>}
          </>
        ),
      }
      : {}),
  }))

  return (
    <Modal
      title={t('reconcile.title')}
      wide
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-btn" onClick={close}>{t('reconcile.later')}</button>
          <button
            type="button"
            className="db-btn db-btn-primary"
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
        {info.taskTitle === null ? null : <><dt>{t('reconcile.task')}</dt><dd>{info.taskTitle}</dd></>}
        <>
          <dt>{t('reconcile.startedAt')}</dt>
          <dd>{dateTimeLabel(session.startedAt, tz, today)}</dd>
        </>
        <>
          <dt>{t('reconcile.lastActivity')}</dt>
          <dd>
            {dateTimeLabel(info.lastActivityAt, tz, today)}
            {behind ? <span className="db-facts-note">{t('reconcile.behindNote', { now: hm(now) })}</span> : null}
          </dd>
        </>
        {behind
          ? null
          : (
            <>
              <dt>{t('reconcile.gap')}</dt>
              <dd>{t('reconcile.gapValue', { from: hm(info.lastActivityAt), to: hm(now), duration: formatDuration(locale, info.gapMs) })}</dd>
            </>
          )}
        <>
          <dt>{t('reconcile.elapsed')}</dt>
          {/* 和选「以最后活动时间结束」的结果同一口径（shared/time-rules.ts 的 intervalElapsed） */}
          <dd>{formatDuration(locale, sessionElapsed(session, now))}</dd>
        </>
      </dl>
      <ChoiceList
        items={choices}
        value={option}
        label={t('reconcile.choices')}
        autoFocus
        onChange={(next) => {
          setOption(next)
          setError(null)
        }}
      />
      <p className="db-modal-note db-field-hint">{t('reconcile.hint')}</p>
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </Modal>
  )
}
