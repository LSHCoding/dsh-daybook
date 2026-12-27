// 专注页（V0.1.2 方向 D「纸面」，spec 5.3）：
// 左栏是计时台（空闲 / 计时中 / 暂停 / 待核对四态，常用事项胶囊在台内）、三列统计、近 7 天柱状图和月视图（FocusMonth）；
// 右栏是按天分组的专注记录，整组一个 Tab 停点（roving）。

import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { sessionName, weekdayName } from '../../../../shared/i18n/common.ts'
import { addDays, dayRange, formatLocalTime, localDateOf, parseLocalDate, weekdayOf } from '../../../../shared/time.ts'
import type { CalendarFocusInterval, FocusHistoryItem, FocusItem, Id, LocalDate, WorkSession } from '../../../../shared/types.ts'
import { useSaidIds } from '../../agent/client.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { clockText, colorClass, formatDuration, relativeDay, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed } from '../../session-time.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { AiMark } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { ContextMenu, type MenuAnchor, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Glyph } from '../../ui/Glyph.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { useResizableWidth } from '../../ui/use-resizable-width.ts'
import { useBack, useController, useLiveReload, useMain, useNow, useQuery, useToday } from '../hooks.ts'
import { AddFocusForm } from '../task/AddFocusForm.tsx'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'
import { FocusMonth } from './FocusMonth.tsx'

type HistoryQuery = ReturnType<typeof useQuery<'focus.history'>>

/** 「12 月 8 日 周二」「Tue, Dec 8」。 */
function useLongDay(): (date: LocalDate) => string {
  const t = useT()
  const locale = useLocale()
  return (date) => {
    const parts = parseLocalDate(date)
    if (parts === null) return date
    const month = locale === 'zh'
      ? String(parts.month)
      : new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(parts.year, parts.month - 1, 1)))
    return t('focus.longDay', { month, day: parts.day, weekday: weekdayName(locale, weekdayOf(date)) })
  }
}

type AddTargetKind = 'none' | 'item' | 'task'

/** 补记专注的任务候选最多列几个（和月视图快速新建的「安排已有任务」一样，靠键入筛选）。 */
const ADD_TASK_LIMIT = 8

/**
 * 补记专注（专注记录的节标题右侧）：选补记到哪里（不指定 = 独立专注 / 一个常用事项 / 一个任务），再填日期和起止。
 * 表单和任务详情里的是同一个（AddFocusForm）；挂到 .db-app 上，遮罩盖住整个窗口（和专注记录详情同一个做法）。
 */
function AddFocusDialog({ onClose }: { onClose: () => void }): ReactElement {
  const t = useT()
  const [kind, setKind] = useState<AddTargetKind>('none')
  const [pick, setPick] = useState<Id | null>(null)
  const [needle, setNeedle] = useState('')
  const focusItems = useQuery('focus.listItems', {}, ['focusItems'])
  // 归档的任务补不了；完成的任务可以（做完才想起来补记很常见），排在后面。
  const taskList = useQuery('tasks.list', kind === 'task' ? { includeDone: true, includeArchived: false } : null, ['tasks', 'projects'])
  const text = needle.trim().toLowerCase()
  const tasks = (taskList.data ?? [])
    .filter(item => text === '' || item.task.title.toLowerCase().includes(text))
    .sort((a, b) => Number(a.task.status === 'done') - Number(b.task.status === 'done'))
    .slice(0, ADD_TASK_LIMIT)
  const target = kind === 'none' ? {} : pick === null ? null : kind === 'item' ? { focusItemId: pick } : { taskId: pick }
  const host = document.querySelector('.db-app') ?? document.body
  const choose = (id: Id): void => {
    setPick(value => (value === id ? null : id))
  }
  // 选中任务时把标题填进筛选框，列表随之收窄到这一项；再点一次取消选择并清空筛选。
  // 程序设置 needle 不走输入框的 onChange，所以不会触发它的 setPick(null)。
  const chooseTask = (item: { task: { id: Id; title: string } }): void => {
    const cancel = pick === item.task.id
    choose(item.task.id)
    setNeedle(cancel ? '' : item.task.title)
  }

  return createPortal(
    <Modal title={t('focus.add.title')} width={520} closeButton onClose={onClose}>
      {/* 没有 footer，正文底下自己留白，不然最后一行贴着对话框底边 */}
      <div className="db-bf" style={{ paddingBottom: 'var(--db-sp-6)' }}>
        <Segmented
          mode="radio"
          label={t('focus.add.target')}
          value={kind}
          items={[
            { value: 'none', label: t('focus.add.target.none') },
            { value: 'item', label: t('focus.add.target.item') },
            { value: 'task', label: t('focus.add.target.task') },
          ]}
          onChange={(value) => {
            setKind(value)
            setPick(null)
            setNeedle('')
          }}
        />
        {kind === 'item'
          ? (
            <div className="db-quick-list" role="listbox" aria-label={t('focus.add.target.item')}>
              {(focusItems.data ?? []).map(item => (
                <button
                  key={item.id}
                  type="button"
                  className="db-menu-item"
                  role="option"
                  aria-selected={pick === item.id}
                  onClick={() => {
                    choose(item.id)
                  }}
                >
                  <span className="db-truncate">{item.title}</span>
                </button>
              ))}
              {focusItems.data !== null && focusItems.data.length === 0 ? <p className="db-muted">{t('focus.add.itemEmpty')}</p> : null}
            </div>
          )
          : null}
        {kind === 'task'
          ? (
            <>
              <input
                className="db-input"
                aria-label={t('focus.add.taskFilter')}
                placeholder={t('focus.add.taskFilter')}
                value={needle}
                onChange={(event) => {
                  setNeedle(event.target.value)
                  setPick(null)
                }}
              />
              <div className="db-quick-list" role="listbox" aria-label={t('focus.add.target.task')}>
                {tasks.map(item => (
                  <button
                    key={item.task.id}
                    type="button"
                    className={`db-menu-item ${colorClass(item.projectColor)}`}
                    role="option"
                    aria-selected={pick === item.task.id}
                    onClick={() => {
                      chooseTask(item)
                    }}
                  >
                    <span className="db-dot" aria-hidden="true" />
                    <span className="db-truncate">{item.task.title}</span>
                  </button>
                ))}
                {taskList.data !== null && tasks.length === 0 ? <p className="db-muted">{t('focus.add.taskEmpty')}</p> : null}
              </div>
            </>
          )
          : null}
        <span className="db-field-hint">{t('focus.add.hint')}</span>
        <AddFocusForm target={target} actionsBelow onClose={onClose} />
      </div>
    </Modal>,
    host,
  )
}

const STAGE_MIN = 280
// 再宽的话计时器区域大片留白，右栏的专注记录反而被挤得太窄
const STAGE_MAX = 640
const STAGE_DEFAULT = 384

export function FocusPage(): ReactElement {
  const t = useT()
  // 没拖过时 width 为 null：不写内联变量，沿用 token 默认值（窄窗口档是 312px）
  const leftRef = useRef<HTMLDivElement>(null)
  const stage = useResizableWidth({ storageKey: 'daybook.focusStageWidth', defaultWidth: STAGE_DEFAULT, min: STAGE_MIN, max: STAGE_MAX, direction: 1, measureRef: leftRef })
  const stageWidth = stage.width
  const today = useToday()
  const longDay = useLongDay()
  const [selectedId, setSelectedId] = useState<Id | null>(null)
  const controller = useController()
  const setDetail = (detail: { id: Id; title: string }): void => {
    controller.openSessionRecord(detail.id, detail.title)
  }
  const items = useQuery('focus.listItems', {}, ['focusItems'])
  const history = useQuery('focus.history', {}, ['sessions', 'tasks', 'projects'])
  const selected = items.data?.find(item => item.id === selectedId) ?? null
  const selectedItem = selected?.id

  // 没有会话时 ⇧⌘S 开始专注，和计时台的「开始专注」按钮一样带上所选的常用事项。
  useEffect(() => {
    controller.setFocusStart(() => {
      run(controller.startSession(undefined, undefined, selectedItem))
    })
    return () => {
      controller.setFocusStart(null)
    }
  }, [controller, selectedItem])

  return (
    <>
      <PageHead title={t('nav.focus')} sub={longDay(today)} back={useBack()} />
      <div className="db-page-scroll">
        <div className="db-focus" style={stageWidth === null ? undefined : { '--db-focus-stage-width': `${stageWidth}px` } as CSSProperties}>
          <div className="db-focus-left" ref={leftRef}>
            <FocusStage items={items} selected={selected} onSelect={setSelectedId} history={history} onOpenRecord={setDetail} />
            <FocusStats longDay={longDay} onOpenRecord={setDetail} />
          </div>
          {/* 分隔条占的是原来的列间距那一格，两栏实际间距不变；上下限由 CSS 的 clamp 兜底 */}
          <div
            className="db-focus-split"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('focus.split.label')}
            aria-valuenow={stage.value}
            aria-valuemin={STAGE_MIN}
            aria-valuemax={STAGE_MAX}
            {...stage.handleProps}
          />
          <div className="db-focus-right">
            <FocusLog history={history} onOpen={setDetail} />
          </div>
        </div>
      </div>
    </>
  )
}

function FocusStage({ items, selected, onSelect, history, onOpenRecord }: {
  items: ReturnType<typeof useQuery<'focus.listItems'>>
  selected: FocusItem | null
  onSelect: (id: Id | null) => void
  history: HistoryQuery
  onOpenRecord: (detail: { id: Id; title: string }) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  const current = useMain(state => state.current)
  const disabled = useMain(state => state.status?.dataError != null)
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const target = useRef<HTMLButtonElement>(null)
  const session = current?.session
  const pending = session?.reconcilePending === true
  const running = session?.status === 'running' && !pending
  const state = session === undefined ? 'idle' : pending ? 'reconcile' : session.status === 'paused' ? 'paused' : 'running'
  const now = useNow(running ? 1000 : null)
  const list = items.data ?? []
  const label = current === null
    ? sessionName(locale, null, selected?.title)
    : sessionName(locale, current.taskTitle, current.session.focusTitle)
  const toggleKeys = formatShortcut(MAIN_SHORTCUTS.toggleTimer, platform)
  const keyshortcuts = platform === 'darwin' ? 'Shift+Meta+S' : 'Shift+Control+S'
  const taskId = session?.taskId ?? null
  const color = session === undefined ? null : (history.data?.items.find(item => item.id === session.id)?.projectColor ?? null)

  const openTarget = (): void => {
    if (session === undefined) return
    if (taskId === null) onOpenRecord({ id: session.id, title: label })
    else controller.openTaskDetails(taskId, label)
  }

  const targetEntries = (): MenuEntry[] => [
    {
      key: 'standalone',
      label: sessionName(locale, null),
      role: 'menuitemradio',
      checked: selected === null,
      onSelect: () => {
        onSelect(null)
      },
    },
    ...(list.length === 0 ? [] : [{ heading: t('focus.items.title') } satisfies MenuEntry]),
    ...list.map((item): MenuEntry => ({
      key: item.id,
      label: item.title,
      role: 'menuitemradio',
      checked: selected?.id === item.id,
      onSelect: () => {
        onSelect(item.id)
      },
    })),
  ]

  return (
    <section className="db-stage" data-state={state} aria-label={t('focus.timer.title')}>
      {session === undefined ? (
        <>
          <button
            ref={target}
            type="button"
            className="db-stage-target"
            disabled={disabled}
            aria-label={t('focus.stage.pickTarget', { target: label })}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={(event) => {
              setMenu(menu === null ? { rect: event.currentTarget.getBoundingClientRect() } : null)
            }}
          >
            <Icon name="ring" className="db-icon-12" />
            <span className="db-truncate">{label}</span>
            <Icon name="chevron-down" className="db-icon-12 db-chev" />
          </button>
          {menu === null ? null : (
            <ContextMenu
              anchor={menu}
              items={targetEntries()}
              label={t('focus.timer.target')}
              triggerRef={target}
              alignStart
              minWidth={220}
              onClose={() => {
                setMenu(null)
              }}
            />
          )}
          <div className="db-stage-time" role="timer">00:00</div>
          <div className="db-stage-actions">
            <Tooltip text={t('focus.stage.startTip')} keys={toggleKeys}>
              <button
                type="button"
                className="db-btn db-btn-lg db-btn-primary"
                disabled={disabled}
                aria-keyshortcuts={keyshortcuts}
                onClick={() => {
                  run(controller.startSession(undefined, undefined, selected?.id))
                }}
              >
                <Icon name="play" />
                {t('focus.start')}
              </button>
            </Tooltip>
          </div>
        </>
      ) : (
        <>
          <span className="db-stage-state">{pending ? t('focus.stage.needsReview') : t(session.status === 'paused' ? 'session.card.paused' : 'session.card.running')}</span>
          <Tooltip text={t(taskId === null ? 'focus.stage.openRecord' : 'focus.stage.openTask')}>
            <button type="button" className={`db-stage-name${taskId === null ? '' : ` ${colorClass(color ?? null)}`}`} title={label} onClick={openTarget}>
              {taskId === null ? <Icon name="ring" /> : <span className="db-dot" aria-hidden="true" />}
              <span>{label}</span>
            </button>
          </Tooltip>
          {taskId === null
            ? <span className="db-stage-project">{t(session.focusTitle == null ? 'focus.stage.standalone' : 'focus.stage.itemStandalone')}</span>
            : (
              <span className={`db-stage-project ${colorClass(color ?? null)}`}>
                <span className="db-dot" aria-hidden="true" />
                <span className="db-truncate" title={current?.projectName ?? t('common.noProject')}>{current?.projectName ?? t('common.noProject')}</span>
              </span>
            )}
          {pending
            ? <FrozenTime session={session} now={now} />
            : <div className="db-stage-time" role="timer">{clockText(sessionElapsed(session, now))}</div>}
          {pending ? (
            <>
              <span className="db-stage-why">{t('session.card.idleSince', { time: formatLocalTime(session.lastActivityAt, tz) })}</span>
              <span className="db-stage-hint">
                {t('focus.stage.hintReconcile', { from: formatLocalTime(session.startedAt, tz), last: formatLocalTime(session.lastActivityAt, tz) })}
              </span>
              <div className="db-stage-actions">
                <button
                  type="button"
                  className="db-btn db-btn-lg db-btn-primary"
                  disabled={disabled}
                  data-autofocus=""
                  onClick={() => {
                    run(controller.openReconcile())
                  }}
                >
                  <Icon name="clock" />
                  {t('session.card.goReconcile')}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="db-stage-hint">{t('focus.stage.startedAt', { from: formatLocalTime(session.startedAt, tz) })}</span>
              <div className="db-stage-actions">
                <Tooltip text={t(running ? 'session.pause' : 'session.resume')} keys={toggleKeys}>
                  <button
                    type="button"
                    className={`db-btn db-btn-lg db-stage-main${running ? '' : ' db-btn-primary'}`}
                    disabled={disabled}
                    aria-keyshortcuts={keyshortcuts}
                    onClick={() => {
                      run(running ? controller.pauseSession(session.id) : controller.resumeSession(session.id))
                    }}
                  >
                    <Icon name={running ? 'pause' : 'play'} />
                    {t(running ? 'session.pause' : 'session.resume')}
                  </button>
                </Tooltip>
                <Tooltip text={t('focus.stage.endTip')}>
                  <button
                    type="button"
                    className="db-btn db-btn-lg db-stage-end"
                    disabled={disabled}
                    onClick={() => {
                      run(controller.endSession(session.id))
                    }}
                  >
                    <Icon name="stop" />
                    {t('session.end')}
                  </button>
                </Tooltip>
                <Tooltip text={t('focus.stage.note')} keys={formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}>
                  <button
                    type="button"
                    className="db-btn db-btn-lg db-btn-icon db-stage-note-btn"
                    disabled={disabled}
                    aria-label={t('focus.stage.note')}
                    onClick={() => {
                      controller.openComposerForPage()
                    }}
                  >
                    <Icon name="note" />
                  </button>
                </Tooltip>
              </div>
            </>
          )}
        </>
      )}
      <FocusItems
        query={items}
        selected={selected?.id ?? null}
        marked={session === undefined}
        running={session !== undefined}
        onSelect={onSelect}
      />
    </section>
  )
}

/** 待核对：停住的时长「已计 24 分」，数字大、单位小，读屏同文（不用「24:00」，免得读成 24 点）。 */
function FrozenTime({ session, now }: { session: WorkSession; now: number }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const elapsed = sessionElapsed(session, now)
  const minutes = Math.floor(elapsed / 60_000)
  const hours = Math.floor(minutes / 60)
  return (
    <div className="db-stage-time" data-frozen="" role="img" aria-label={t('session.card.frozen', { duration: formatDuration(locale, elapsed) })}>
      <span className="db-stage-time-unit">{t('focus.stage.counted')}</span>
      {hours === 0 ? null : <>{hours}<span className="db-stage-time-unit">{t('focus.stage.unitHour')}</span></>}
      {hours === 0 || minutes % 60 > 0 ? <>{minutes % 60}<span className="db-stage-time-unit">{t('focus.stage.unitMin')}</span></> : null}
    </div>
  )
}

function FocusItems({ query, selected, marked, running, onSelect }: {
  query: ReturnType<typeof useQuery<'focus.listItems'>>
  selected: Id | null
  /** 空闲时才画选中（环 + 对勾）；有会话时点胶囊只改下一次的目标。 */
  marked: boolean
  running: boolean
  onSelect: (id: Id | null) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; item: FocusItem; opener: HTMLElement } | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const disabled = useMain(state => state.status?.dataError != null)

  const remove = async (item: FocusItem): Promise<void> => {
    const choice = await controller.confirm({
      title: t('focus.items.removeTitle'),
      quote: item.title,
      impact: [{ kind: 'keep', value: t('confirm.chip.keep') }],
      footnote: t('confirm.footnote.delete'),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('confirm.chip.button'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('focus.removeItem', { id: item.id })
      if (selected === item.id) onSelect(null)
      controller.bump(['focusItems'])
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  // 放弃或保存后焦点还给「添加」。要等 adding 变回 false、按钮重新挂上以后再聚焦，
  // 用 requestAnimationFrame 会和 React 挂载按钮的时机竞争，按钮还没回来时焦点就落到 body 上。
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (adding || !restoreFocus.current) return
    restoreFocus.current = false
    addButton.current?.focus()
  }, [adding])

  const closeAdd = (): void => {
    restoreFocus.current = true
    setAdding(false)
    setDraft('')
    setAddError(null)
  }

  const saveAdd = async (): Promise<void> => {
    if (saving || draft.trim() === '') return
    setSaving(true)
    setAddError(null)
    try {
      const created = await controller.api.call('focus.createItem', { title: draft.trim() })
      controller.bump(['focusItems'])
      onSelect(created.id)
      closeAdd()
    } catch (failure: unknown) {
      setAddError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  const onAddSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(saveAdd())
  }

  const onAddKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!saving) closeAdd()
    }
  }

  const openMenu = (item: FocusItem, anchor: MenuAnchor, opener: HTMLElement): void => {
    setMenu({ anchor, item, opener })
  }

  const items = query.data ?? []
  return (
    <div className="db-stage-items">
      <div className="db-stage-items-head"><span>{t('focus.items.title')}</span></div>
      {query.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
      <div className="db-chips" role="group" aria-label={t('focus.items.title')}>
        {query.data !== null && items.length === 0 && !adding
          ? <span className="db-stage-note" style={{ alignSelf: 'center' }}>{t('focus.items.emptyShort')}</span>
          : null}
        {items.map((item) => {
          const isSelected = selected === item.id
          return (
            <span
              className="db-chip-wrap"
              key={item.id}
              onContextMenu={(event) => {
                event.preventDefault()
                openMenu(item, { x: event.clientX, y: event.clientY }, event.currentTarget)
              }}
            >
              <Tooltip text={t(running ? 'focus.items.tipNext' : 'focus.items.tipPick')}>
                <button
                  type="button"
                  className="db-chip"
                  aria-pressed={marked && isSelected}
                  disabled={disabled}
                  onClick={() => {
                    onSelect(isSelected ? null : item.id)
                  }}
                  onKeyDown={(event) => {
                    if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
                      event.preventDefault()
                      openMenu(item, { rect: event.currentTarget.getBoundingClientRect() }, event.currentTarget)
                    }
                  }}
                >
                  {marked && isSelected ? <Icon name="check" className="db-icon-12" /> : null}
                  {item.title}
                </button>
              </Tooltip>
              <button
                type="button"
                className="db-chip-x"
                tabIndex={-1}
                disabled={disabled}
                aria-label={t('focus.items.remove', { title: item.title })}
                onClick={() => {
                  run(remove(item))
                }}
              >
                <Icon name="close" />
              </button>
            </span>
          )
        })}
        {adding ? (
          <form onSubmit={onAddSubmit}>
            <input
              className="db-input db-chip-input"
              type="text"
              aria-label={t('focus.items.inlineAdd')}
              placeholder={t('focus.items.newPh')}
              value={draft}
              disabled={saving}
              autoFocus
              onChange={(event) => {
                setDraft(event.target.value)
                setAddError(null)
              }}
              onKeyDown={onAddKeyDown}
            />
          </form>
        ) : (
          <button
            ref={addButton}
            type="button"
            className="db-chip db-chip-add"
            disabled={disabled}
            aria-label={t('focus.items.inlineAdd')}
            onClick={() => {
              setAdding(true)
            }}
          >
            <Icon name="plus" className="db-icon-12" />
            {t('focus.items.addShort')}
          </button>
        )}
      </div>
      {addError === null ? null : <p className="db-form-error" role="alert">{addError}</p>}
      {menu === null ? null : (
        <ContextMenu
          anchor={menu.anchor}
          items={[{
            key: 'delete',
            label: t('focus.items.deleteMenu'),
            icon: <Icon name="trash" />,
            danger: true,
            onSelect: () => {
              run(remove(menu.item))
            },
          }]}
          label={t('focus.items.menu', { title: menu.item.title })}
          onClose={() => {
            setMenu(null)
          }}
        />
      )}
    </div>
  )
}

function computeDailyBars(
  days: readonly LocalDate[],
  tz: string,
  intervals: readonly CalendarFocusInterval[],
  nowMs: number,
  pendingSession: { id: Id; lastActivityAt: number } | null,
): Array<{ date: LocalDate; durationMs: number; sessions: number; ids: ReadonlySet<Id> }> {
  const ranges = days.map(date => ({ date, ...dayRange(date, date, tz) }))
  return ranges.map(({ date, start, end }) => {
    let durationMs = 0
    const sessions = new Set<Id>()
    for (const interval of intervals) {
      const effectiveEnd = interval.endAt !== null
        ? interval.endAt
        : pendingSession?.id === interval.sessionId
          ? pendingSession.lastActivityAt
          : nowMs
      const overlap = Math.min(effectiveEnd, end) - Math.max(interval.startAt, start)
      if (overlap > 0) {
        durationMs += overlap
        sessions.add(interval.sessionId)
      }
    }
    return { date, durationMs, sessions: sessions.size, ids: sessions }
  })
}

/** 三列统计、近 7 天柱状图和月视图；一次专注都没有时收成一行说明。 */
function FocusStats({ longDay, onOpenRecord }: {
  longDay: (date: LocalDate) => string
  onOpenRecord: (detail: { id: Id; title: string }) => void
}): ReactElement | null {
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current?.session ?? null)
  const running = current?.status === 'running' && !current.reconcilePending
  const now = useNow(running ? 30_000 : null)
  const query = useQuery('focus.overview', {}, ['sessions'])
  const days = useMemo(() => Array.from({ length: 7 }, (_, index) => addDays(today, index - 6)), [today])
  const weekWindow = useMemo(() => dayRange(days[0] ?? today, today, tz), [days, today, tz])
  const rangeQuery = useQuery('sessions.range', { from: weekWindow.start, to: weekWindow.end }, ['sessions'])
  const { reload } = query
  const { reload: reloadRange } = rangeQuery
  const scope = `${today}@${tz}`
  const previousScope = useRef(scope)

  useEffect(() => {
    if (previousScope.current === scope) return
    previousScope.current = scope
    reload()
    reloadRange()
  }, [scope, reload, reloadRange])

  useLiveReload(running, reload)
  useLiveReload(running, reloadRange)

  const pendingSession = current !== null && current.reconcilePending ? { id: current.id, lastActivityAt: current.lastActivityAt } : null
  const bars = useMemo(
    () => computeDailyBars(days, tz, rangeQuery.data ?? [], now, pendingSession),
    [days, tz, rangeQuery.data, now, pendingSession],
  )
  const data = query.data
  if (query.error !== null) return <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>
  if (data === null) return null
  if (data.total.count === 0 && current === null) {
    return (
      <div className="db-stats-empty">
        <Icon name="clock" />
        <span>{t('focus.stat.last7Empty')}</span>
      </div>
    )
  }

  const weekTotalMs = bars.reduce((sum, bar) => sum + bar.durationMs, 0)
  // 跨午夜的会话在两天的柱子里各出现一次，近 7 天的次数按会话 id 去重，同一段只算一次。
  const weekCount = new Set(bars.flatMap(bar => [...bar.ids])).size
  const todayBar = bars[bars.length - 1]
  const maxBarMs = Math.max(60 * 60_000, ...bars.map(bar => bar.durationMs))
  return (
    <>
      <div className="db-stats">
        <div>
          <div className="db-stat-value">{formatDuration(locale, todayBar?.durationMs ?? 0)}</div>
          <div className="db-stat-label">{t(pluralUiKey(locale, 'focus.stat.today', data.today.count), { n: data.today.count })}</div>
        </div>
        <div>
          <div className="db-stat-value">{formatDuration(locale, weekTotalMs)}</div>
          <div className="db-stat-label">{t('focus.overview.last7')}</div>
        </div>
        <div>
          <div className="db-stat-value">{formatDuration(locale, Math.round(weekTotalMs / 7))}</div>
          <div className="db-stat-label">{t('focus.stat.daily')}</div>
        </div>
      </div>
      <section className="db-chart">
        <div className="db-section-head">
          <h2 className="db-section-title">{t('focus.overview.last7')}</h2>
          <span className="db-section-meta">{t(pluralUiKey(locale, 'focus.chart.total', weekCount), { duration: formatDuration(locale, weekTotalMs), n: weekCount })}</span>
        </div>
        <ul className="db-chart-bars" role="list" aria-label={t('focus.overview.chartTitle')}>
          {bars.map(({ date, durationMs }) => {
            const isToday = date === today
            const height = Math.round((durationMs / maxBarMs) * 100)
            const dayText = isToday ? t('day.today') : weekdayName(locale, weekdayOf(date))
            return (
              <Tooltip key={date} text={`${dayText} · ${durationMs > 0 ? formatDuration(locale, durationMs) : t('focus.chart.none')}`}>
                <li
                  className="db-chart-bar"
                  data-today={isToday ? '' : undefined}
                  data-empty={durationMs <= 0 ? '' : undefined}
                  style={{ '--h': `${height}%` } as CSSProperties}
                  aria-label={`${dayText} ${formatDuration(locale, durationMs)}`}
                >
                  {isToday ? <span className="db-chart-value">{formatDuration(locale, durationMs)}</span> : null}
                  <span className="db-chart-fill" style={{ height: `${height}%` }} />
                </li>
              </Tooltip>
            )
          })}
        </ul>
        <div className="db-chart-days" aria-hidden="true">
          {bars.map(({ date }) => (
            <span key={date} data-today={date === today ? '' : undefined}>
              {date === today ? t('day.today') : weekdayName(locale, weekdayOf(date))}
            </span>
          ))}
        </div>
      </section>
      <FocusMonth longDay={longDay} onOpenRecord={onOpenRecord} />
    </>
  )
}

/** 记录里的一行：跨日的会话每天一行，durationMs 是落在那天里的时长。 */
interface HistoryRow {
  item: FocusHistoryItem
  key: string
  durationMs: number
}

function FocusLog({ history: first, onOpen }: {
  history: HistoryQuery
  onOpen: (detail: { id: Id; title: string }) => void
}): ReactElement {
  const said = useSaidIds()
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const longDay = useLongDay()
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current?.session ?? null)
  const now = useNow(current?.status === 'running' && !current.reconcilePending ? 30_000 : null)
  const historyVersion = useMain(state => state.versions.sessions + state.versions.tasks + state.versions.projects)
  const [older, setOlder] = useState<{ version: number; page: NonNullable<typeof first.data> } | null>(null)
  const [loading, setLoading] = useState(false)
  const [stop, setStop] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  // 修正或删除会话可能改变排序，旧分页的边界在数据变化后需要重新读取。
  const additional = older?.version === historyVersion ? older.page : null
  const next = additional === null ? first.data?.next : additional.next
  // 按日分组和左边「今天」同一个口径：会话和哪天有交集就出现在哪天的组里，时长只算落在那天里的部分
  // （跨午夜的一段在两天各出现一次，两天的时长加起来是整段）。没跨日的会话按开始那天算。
  const grouped = new Map<LocalDate, HistoryRow[]>()
  for (const item of [...(first.data?.items ?? []), ...(additional?.items ?? [])]) {
    const active = current?.id === item.id && !item.reconcilePending ? current : null
    const wholeMs = active === null ? item.durationMs : sessionElapsed(active, now)
    const parts = item.days ?? [{ date: localDateOf(item.startedAt, tz), durationMs: item.durationMs }]
    // 正在计时的跨日会话：最后一天取实时总时长减去前面几天已经定下来的部分
    const before = parts.slice(0, -1).reduce((sum, part) => sum + part.durationMs, 0)
    parts.forEach((part, index) => {
      const rows = grouped.get(part.date) ?? []
      rows.push({ item, key: `${item.id}@${part.date}`, durationMs: index === parts.length - 1 ? Math.max(0, wholeMs - before) : part.durationMs })
      grouped.set(part.date, rows)
    })
  }
  // 会话按开始时间从新到旧到达，跨午夜的会话会先插入较早的那天；只由跨日会话到达的日子
  // （比如最新一条是昨晚 23:00 到今天 01:00）会排到后面，所以按日期再排一次，新的在前。
  const groups = new Map([...grouped].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)))
  // 还有更早的没载入时，最老的一天可能只载入了一部分：先不写合计，免得比月视图少
  const partialDay = next == null ? undefined : [...groups.keys()].at(-1)
  const firstKey = [...groups.values()][0]?.[0]?.key ?? null
  const rovingKey = stop !== null && [...groups.values()].some(rows => rows.some(row => row.key === stop)) ? stop : firstKey

  const loadEarlier = async (): Promise<void> => {
    if (loading || first.loading || next == null) return
    setLoading(true)
    try {
      const page = await controller.api.call('focus.history', { before: next })
      setOlder({ version: historyVersion, page: { items: [...(additional?.items ?? []), ...page.items], next: page.next } })
    } catch (failure: unknown) {
      controller.toastError(failure)
    } finally {
      setLoading(false)
    }
  }

  // 整组一个 Tab 停点：↑↓ 移动，Home / End 到头尾，回车（按钮自带）打开。
  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('[data-roving="focus-log"]') ?? [])]
    const at = rows.indexOf(event.currentTarget)
    if (at === -1) return
    event.preventDefault()
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))
    rows[target]?.focus()
  }

  const empty = first.data !== null && groups.size === 0
  return (
    <section ref={list} aria-labelledby="db-focus-log-title">
      <div className="db-section-head">
        <h2 id="db-focus-log-title" className="db-section-title" style={{ fontSize: 'var(--db-fs-heading)' }}>{t('focus.history.title')}</h2>
        <Button
          variant="quiet"
          size="sm"
          icon="plus"
          label={t('focus.add.button')}
          onClick={() => {
            setAdding(true)
          }}
        />
      </div>
      {adding
        ? (
          <AddFocusDialog
            onClose={() => {
              setAdding(false)
            }}
          />
        )
        : null}
      {first.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, first.error) })}</p>}
      {first.data === null && first.loading ? <p className="db-muted">{t('common.loading')}</p> : null}
      {empty
        ? (
          <div style={{ marginTop: 40 }}>
            <EmptyState title={t('focus.history.empty')} text={t('focus.history.emptyText')} icon={<Icon name="timer" className="db-icon-20" />} />
          </div>
        )
        : null}
      {[...groups].map(([day, rows]) => {
        const rel = relativeDay(locale, day, today)
        const headingText = rel === null ? longDay(day) : `${rel} · ${longDay(day)}`
        const dayTotalMs = rows.reduce((sum, row) => sum + row.durationMs, 0)
        // 没有时长的（刚开始就结束、丢弃了空白）列出来但不算次数，和「今天」、月视图同一个口径
        const count = rows.filter(row => row.durationMs > 0).length
        return (
          <div className="db-log-day" key={day}>
            <div className="db-log-day-head">
              <h3 className="db-section-title">{headingText}</h3>
              {day === partialDay
                ? null
                : <span className="db-section-meta">{t(pluralUiKey(locale, 'focus.history.dayMeta', count), { duration: formatDuration(locale, dayTotalMs), n: count })}</span>}
            </div>
            {rows.map(({ item, key, durationMs }) => {
              const title = sessionName(locale, item.taskTitle, item.focusTitle)
              const active = current?.id === item.id ? current : null
              const pending = item.reconcilePending || active?.reconcilePending === true
              const live = item.endedAt === null
              const state = pending ? 'reconcile' : (active?.status ?? item.status)
              const stateText = t(state === 'reconcile' ? 'session.status.reconcile' : state === 'paused' ? 'session.card.paused' : 'session.card.running')
              const start = formatLocalTime(item.startedAt, tz)
              const isTask = item.taskId !== null
              // 外部 Agent 补记的专注：历史行上就能分出来，和 AI 建的时间块一样（红线 1）；在「今天」里商量出来的是用户自己说的，不标
              const aiAdded = item.proposalId !== undefined && !said.has(item.id)
              // 归了项目的独立专注和任务的专注一样用项目颜色、写项目名
              const neutral = !isTask && item.projectName == null
              const origin = item.projectName ?? (isTask ? t('common.noProject') : sessionName(locale, null))
              const times = !live
                ? timeRange(item.startedAt, item.endedAt ?? item.startedAt, tz)
                : pending
                  ? `${start}–${active === null ? '' : formatLocalTime(active.lastActivityAt, tz)}`
                  : `${start}–`
              return (
                <button
                  key={key}
                  type="button"
                  className={`db-log-row${neutral ? '' : ` ${colorClass(item.projectColor ?? null)}`}`}
                  data-roving="focus-log"
                  tabIndex={key === rovingKey ? 0 : -1}
                  aria-label={`${title} ${times}${live ? ` ${stateText}` : ''}${aiAdded ? ` ${t('session.aiAdded')}` : ''}`}
                  onFocus={() => {
                    setStop(key)
                  }}
                  onKeyDown={onRowKeyDown}
                  onClick={() => {
                    if (item.taskId === null) onOpen({ id: item.id, title })
                    else controller.openTaskDetails(item.taskId, title)
                  }}
                >
                  <Glyph kind="actual" standalone={neutral} running={live && state === 'running'} reconcile={pending} />
                  <span className="db-log-main">
                    <span className="db-log-title" title={title}>{title}</span>
                    <span className="db-log-sub">
                      {times}
                      {live && !pending ? <span className="db-log-live">{stateText}</span> : null}
                      {pending
                        ? <> · <span className="db-tag db-tag-orange"><Icon name="warning" />{stateText}</span></>
                        : null}
                      {` · ${origin}`}
                      {aiAdded ? <> · <AiMark tag={false} label={t('session.aiAdded')} /></> : null}
                    </span>
                  </span>
                  <span className="db-log-dur">{formatDuration(locale, durationMs)}</span>
                  <Icon name="chevron-right" className="db-chev db-icon-12" />
                </button>
              )
            })}
          </div>
        )
      })}
      {next == null ? null : (
        <button
          type="button"
          className="db-collapsed-toggle"
          disabled={loading || first.loading}
          onClick={() => {
            run(loadEarlier())
          }}
        >
          {loading ? t('common.loading') : t('focus.history.more')}
        </button>
      )}
    </section>
  )
}
