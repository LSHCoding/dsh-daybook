// 侧栏的会话卡（V0.1.2 spec 4.10）：计时中 / 暂停 / 待核对三态，标题前任务是项目色圆点、常用事项和独立专注是空心环。
// 点标题：任务打开任务详情（Sheet），常用事项、独立专注打开专注记录详情，不打开任务。
// 待核对时走字换成停住的「已计 24 分」（不走，读屏同文），状态行「22:40 后没有活动」，按钮换成「去核对」，没有暂停和结束。
// 在专注页、或打开的 Sheet、项目页详情栏就是这个会话的任务时不渲染：计时控制只出现在一处。

import type { ReactElement } from 'react'
import { formatDuration, sessionName } from '../../../shared/i18n/common.ts'
import { formatLocalTime } from '../../../shared/time.ts'
import { run } from '../api.ts'
import { clockText, colorClass } from '../format.ts'
import { useLocale, useT } from '../i18n.ts'
import { sessionElapsed } from '../session-time.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../shortcuts.ts'
import { Icon } from '../ui/icons.tsx'
import { Tooltip } from '../ui/Tooltip.tsx'
import { useController, useMain, useNow } from './hooks.ts'

export function SessionCard({ projectColor }: { projectColor: number | null }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const current = useMain(state => state.current)
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  // 项目页的任务详情栏（宽窗口才有，窄窗口走 Sheet，由 taskDialog 那条判断）开着这个会话的任务时也不渲染
  const quiet = useMain(state => state.page.name === 'focus'
    || (state.current !== null && state.current.session.taskId !== null
      && (state.taskDialog?.id === state.current.session.taskId
        || (state.page.name === 'project' && state.projectPane?.kind === 'task' && state.projectPane.id === state.current.session.taskId))))
  const now = useNow(current === null || quiet || current.session.reconcilePending || current.session.status !== 'running' ? null : 1000)
  if (current === null || quiet) return null
  const { session } = current
  const { taskId } = session
  const title = sessionName(locale, current.taskTitle, session.focusTitle)
  const pending = session.reconcilePending
  const state = pending ? 'reconcile' : session.status === 'paused' ? 'paused' : 'running'
  // 待核对时截止到最后活动时间（9.7），不把空白算进去。
  const elapsed = sessionElapsed(session, now)
  const toggleKeys = formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)
  const dot = colorClass(projectColor)
  let stateText: string
  if (state === 'reconcile') stateText = t('session.card.idleSince', { time: formatLocalTime(session.lastActivityAt, tz) })
  else if (state === 'paused') stateText = t('session.card.paused')
  else stateText = t('session.card.running')
  const frozen = t('session.card.frozen', { duration: formatDuration(locale, elapsed) })
  return (
    <section className="db-session" data-state={state} aria-label={t('session.current', { task: title })}>
      <button
        type="button"
        className={`db-session-title${taskId === null ? '' : ` ${dot}`}`}
        title={title}
        onClick={() => {
          if (taskId === null) controller.openSessionRecord(session.id, title)
          else controller.openTaskDetails(taskId, title)
        }}
      >
        {taskId === null ? <Icon name="ring" /> : <span className="db-dot" aria-hidden="true" />}
        <span>{title}</span>
      </button>
      {pending
        ? <span className="db-session-clock" data-frozen="">{frozen}</span>
        : <span className="db-session-clock">{clockText(elapsed)}</span>}
      <span className="db-session-state">{stateText}</span>
      <span className="db-session-actions">
        {pending
          ? (
            <button
              type="button"
              className="db-btn db-btn-sm"
              onClick={() => {
                run(controller.openReconcile())
              }}
            >
              {t('session.card.goReconcile')}
            </button>
          )
          : (
            <>
              <Tooltip text={session.status === 'paused' ? t('session.resume') : t('session.pause')} keys={toggleKeys}>
                <button
                  type="button"
                  className="db-btn db-btn-icon"
                  aria-label={session.status === 'paused' ? t('session.resume') : t('session.pause')}
                  aria-keyshortcuts={platform === 'darwin' ? 'Shift+Meta+S' : 'Shift+Control+S'}
                  onClick={() => {
                    run(session.status === 'paused' ? controller.resumeSession(session.id) : controller.pauseSession(session.id))
                  }}
                >
                  <Icon name={session.status === 'paused' ? 'play' : 'pause'} />
                </button>
              </Tooltip>
              <Tooltip text={t('session.end')}>
                <button
                  type="button"
                  className="db-btn db-btn-icon"
                  aria-label={t('session.end')}
                  onClick={() => {
                    run(controller.endSession(session.id))
                  }}
                >
                  <Icon name="stop" />
                </button>
              </Tooltip>
            </>
          )}
      </span>
    </section>
  )
}
