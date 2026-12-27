// 时间块详情（需求 C-03、design-spec 9.5；V0.1.2 spec 5.1「块详情浮层」）：贴着块的锚定浮层，不盖住块，日历仍可见。
// 内容：项目、标题、时段加时区、标记（AI / 跨日 / 已过期 / 已归档）、备注、来源（你 / 已确认的 AI 建议）；
// 时段的变更记录（time_block_changes）照常写入，但界面不再显示：浮层和表单都不列，只在移除确认的影响表里计数。
// 操作：开始专注（从计划块开始的会话关联该块，R-01）、打开任务、编辑、移除（不删除任务、会话或记录）。
// 从「+N」列表、月视图当日列表进来时左上角有「‹ 12-11 的安排」，点它或按 Esc 回到列表，再按 Esc 才关。
// BlockDialogHost 挂在外壳上，管 controller.state.blockDialog：详情浮层锚在 [data-block] 的那个块上，找不到（从别的页面的来源链接打开）时浮在窗口上部中间。
// 周视图的「+N」和月视图的列表自己渲染 BlockDetailPopover，锚点和「返回」自己给。

import { useEffect, useState, type ReactElement } from 'react'
import type { Locale } from '../../../../shared/i18n/index.ts'
import type { BlockDetail, Id, LocalDate, WorkSession } from '../../../../shared/types.ts'
import { crossesLocalMidnight } from '../../../../shared/time-rules.ts'
import { localDateOf } from '../../../../shared/time.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, datedRange, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { AiMark } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Popover, type PopoverRect } from '../../ui/Popover.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { initialFromBlock } from '../block-form-model.ts'
import type { ConfirmSpec, MainController } from '../controller.ts'
import { useOrigin } from '../../agent/client.ts'
import { OriginLine } from '../../agent/Things.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { BlockForm } from './BlockForm.tsx'
import { useSetTaskStatus } from '../task/use-task-status.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

export function BlockDialogHost(): ReactElement | null {
  const dialog = useMain(state => state.blockDialog)
  const controller = useController()
  // 只在详情浮层的块还没画出来时有用；块出现后这个数字变一下，Host 重渲染、锚点函数换新，Popover 重新定位。
  useBlockAppeared(dialog?.mode === 'detail' ? dialog.id : null)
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
  return <BlockDetailPopover key={`detail:${dialog.id}`} id={dialog.id} anchorRect={() => blockAnchor(dialog.id)} onClose={close} />
}

/**
 * 从别的页面（项目时间线、规划草案）打开块详情时，先换页再开浮层，周视图要先取数据才画出 [data-block]，
 * 而浮层只在打开、窗口缩放、滚动时取锚点，会一直停在兜底位置。找不到块时观察 DOM，出现后触发一次重渲染让它重新定位；
 * 最多等 2 秒（块不在这一周、被移除了就不再等）。
 */
const ANCHOR_WAIT_MS = 2000

function useBlockAppeared(id: Id | null): number {
  const [appeared, setAppeared] = useState(0)
  useEffect(() => {
    if (id === null || typeof MutationObserver === 'undefined') return undefined
    const selector = `[data-block="${id}"]`
    if (document.querySelector(selector) !== null) return undefined
    const stop = (): void => {
      observer.disconnect()
      clearTimeout(timer)
    }
    const observer = new MutationObserver(() => {
      if (document.querySelector(selector) === null) return
      stop()
      setAppeared(count => count + 1)
    })
    const timer = setTimeout(stop, ANCHOR_WAIT_MS)
    observer.observe(document.body, { childList: true, subtree: true })
    return stop
  }, [id])
  return appeared
}

/** 窗口上部中间的一个点：没有可锚的块时浮层落在这里。 */
function fallbackRect(): PopoverRect {
  const x = (window.innerWidth || 1200) / 2
  const y = (window.innerHeight || 800) / 4
  return { left: x, right: x, top: y, bottom: y }
}

/** 日历上这个块的位置；读不到时用窗口中间。 */
function blockAnchor(id: Id): PopoverRect {
  const element = document.querySelector(`[data-block="${id}"]`)
  return element?.getBoundingClientRect() ?? fallbackRect()
}

export interface RemoveBlockConfirmInput {
  controller: MainController
  t: Translate
  locale: Locale
  tz: string
  today: LocalDate
  id: Id
  /** 从块详情浮层（pop）还是任务详情的计划行（sheet）来：成功提示的写法不同。 */
  from: 'pop' | 'sheet'
}

/**
 * 移除时间块的确认（V0.1.2 spec 4.6）：问句标题、名字行、时段、影响表（一起移除 / 保留）、脚注；默认焦点「取消」。
 * 影响表要写明：块改过时段时变更记录一起删（time_block_changes 对时间块是级联删除）；
 * 关联的专注保留、只是不再关联（会话的 block_id 置空）；AI 来源的块创建它的建议留在「已处理」里。
 * 点「移除时间块」就删（没有撤销）并给提示，「改为编辑」换成这个块的表单。返回做了什么，调用方据此收尾。
 */
export async function removeBlockConfirm(input: RemoveBlockConfirmInput): Promise<'removed' | 'edit' | 'canceled'> {
  const { controller, t, locale, tz, today, id, from } = input
  let detail: BlockDetail
  try {
    detail = await controller.api.call('blocks.get', { id })
  } catch (error: unknown) {
    controller.toastError(error)
    return 'canceled'
  }
  const item = detail.block
  const { block } = item
  const routine = block.kind === 'routine'
  const title = routine ? block.title : item.taskTitle ?? ''
  // 关联的专注按 block_id 直接查（blocks.get 带回来），不经任务过滤，会话和块的任务对不上时也如实列出。
  const linked: WorkSession[] = detail.sessions
  const changes = detail.changes.length
  const impact: NonNullable<ConfirmSpec['impact']> = [{
    kind: 'remove',
    value: changes > 0 ? t(pluralUiKey(locale, 'month.remove.dropValChanges', changes), { count: changes }) : t('confirm.block.remove'),
  }]
  if (routine) {
    impact.push({ kind: 'keep', value: t('month.remove.routine') })
  } else {
    impact.push({ kind: 'keep', value: t('month.remove.keepTask', { title }) })
    const list = linked.map((session) => {
      const end = session.endedAt ?? session.lastActivityAt
      const span = session.intervals.reduce((sum, interval) => sum + Math.max(0, (interval.endAt ?? end) - interval.startAt), 0)
      return `${datedRange(session.startedAt, end, tz, today)} · ${formatDuration(locale, span)}`
    }).join(t('common.listSeparator'))
    impact.push({
      kind: 'keep',
      value: linked.length === 0
        ? t('month.remove.keepFocusNone')
        : t(linked.length === 1 ? 'month.remove.keepFocus1' : 'month.remove.keepFocus', { count: linked.length, list }),
    })
  }
  if (block.proposalId !== null) impact.push({ kind: 'keep', value: t('month.remove.keepAi') })
  const when = [
    dayLabel(locale, localDateOf(block.startAt, tz), today),
    timeRange(block.startAt, block.endAt, tz),
    formatDuration(locale, block.endAt - block.startAt),
    ...(routine ? [t('calendar.routine')] : []),
  ].join(' · ')
  const choice = await controller.confirm({
    title: t('blockDetail.remove.title'),
    quote: title,
    message: when,
    impact,
    footnote: t('confirm.footnote.remove'),
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      { id: 'edit', label: t('blockDetail.remove.edit') },
      { id: 'remove', label: t('blockDetail.remove.confirm'), tone: 'danger' },
    ],
    defaultButton: 'cancel',
    cancelButton: 'cancel',
  })
  if (choice === 'edit') {
    controller.openBlockForm(initialFromBlock(item, tz), block.id, item.taskTitle)
    return 'edit'
  }
  if (choice !== 'remove') return 'canceled'
  try {
    await controller.api.call('blocks.remove', { id })
  } catch (error: unknown) {
    controller.toast(describeError(locale, errorInfoOf(error)), 'error')
    return 'canceled'
  }
  controller.bump(['blocks', 'tasks', 'sessions'])
  const range = datedRange(block.startAt, block.endAt, tz, today)
  controller.toast(from === 'sheet' ? t('task.plan.removed', { range }) : t('month.toast.removed', { when: range }))
  return 'removed'
}

export interface BlockDetailBack {
  /** 按钮上的字：「12-11 的安排」。 */
  label: string
  /** 读屏名和悬停提示：「回到 12-11 的安排」。 */
  tip: string
  onBack: () => void
}

export interface BlockDetailPopoverProps {
  id: Id
  /** 锚点矩形；每次定位重新取，返回 null 表示锚点不在了。 */
  anchorRect: () => PopoverRect | null
  /** 从列表进来时给，左上角出现返回按钮，Esc 先回到列表。 */
  back?: BlockDetailBack
  onClose: () => void
}

export function BlockDetailPopover({ id, anchorRect, back, onClose }: BlockDetailPopoverProps): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const detail = useQuery('blocks.get', { id }, ['blocks', 'tasks', 'projects'])
  const setTaskStatus = useSetTaskStatus()
  // 商量出来的写「周三 15:20 商量的　看这段」，那是用户自己说的，不再写「已确认的 AI 建议」（V0.1.9）
  const origin = useOrigin(id)
  const data = detail.data
  if (data === null) {
    // 数据还没读回来时不画：浮层是读到内容以后才摆位置的（按内容的实际大小定翻向）。读失败时给一句原因。
    return detail.error === null
      ? null
      : (
        <Popover open onClose={onClose} anchorRect={anchorRect} floating="right" label={t('blockDetail.title')} className="db-block-pop">
          <p className="db-field-error" role="alert" data-autofocus="" tabIndex={-1}>{t('common.loadFailed', { reason: describeError(locale, detail.error) })}</p>
        </Popover>
      )
  }

  const item = data.block
  const { block } = item
  const routine = block.kind === 'routine'
  const title = routine ? block.title : item.taskTitle ?? ''
  const crossDay = crossesLocalMidnight(block.startAt, block.endAt, tz)
  const date = localDateOf(block.startAt, tz)

  const remove = async (): Promise<void> => {
    const result = await removeBlockConfirm({ controller, t, locale, tz, today, id: block.id, from: 'pop' })
    if (result === 'removed') onClose()
  }

  return (
    <Popover
      open
      onClose={onClose}
      anchorRect={anchorRect}
      floating="right"
      label={t('blockDetail.title')}
      className={`db-block-pop ${colorClass(item.projectColor)}`}
      {...(back === undefined ? {} : { onBack: back.onBack })}
    >
      {back === undefined
        ? null
        : (
          <Tooltip text={back.tip} keys="Esc">
            <Button variant="quiet" size="sm" className="db-pop-back" icon="left" label={back.label} aria-label={back.tip} onClick={back.onBack} />
          </Tooltip>
        )}
      {routine
        ? (
          // 日常块：「日常」标签，挂了项目时后面跟项目的色点和名称（V0.1.5）
          <div className="db-block-pop-project">
            <span className="db-tag">{t('calendar.routine')}</span>
            {item.projectName === null
              ? null
              : (
                <>
                  <span className="db-dot" aria-hidden="true" />
                  <span className="db-truncate">{item.projectName}</span>
                </>
              )}
          </div>
        )
        : (
          <div className="db-block-pop-project">
            <span className="db-dot" aria-hidden="true" />
            <span className="db-truncate">{item.projectName ?? t('common.noProject')}</span>
          </div>
        )}
      <div className="db-block-pop-titlerow">
        {block.taskId === null || item.taskStatus === null
          ? null
          : (
            <TaskCheck
              large
              status={item.taskStatus}
              title={title}
              readOnly={item.archived}
              onToggle={() => {
                // 和任务页的勾选框同一条路径；useSetTaskStatus 完成后 bump 'tasks'，上面的 useQuery 和日历都依赖它
                if (block.taskId !== null && item.taskStatus !== null) setTaskStatus(block.taskId, item.taskStatus === 'done' ? 'todo' : 'done', item.taskStatus)
              }}
            />
          )}
        <div className="db-block-pop-title" tabIndex={-1} data-autofocus="">{title}</div>
      </div>
      <div className="db-block-pop-when">
        {`${dayLabel(locale, date, today)} · ${timeRange(block.startAt, block.endAt, tz)} · ${formatDuration(locale, block.endAt - block.startAt)}`}
        <span className="db-block-pop-tz">{t('blockDetail.tz', { tz })}</span>
      </div>
      {(block.source === 'ai' && origin === null) || crossDay || item.overdue || item.archived
        ? (
          <div className="db-block-pop-tags">
            {block.source === 'ai' && origin === null ? <AiMark label={t('calendar.aiMarker')} /> : null}
            {crossDay ? <span className="db-tag">{t('calendar.crossDay')}</span> : null}
            {item.overdue ? <span className="db-tag db-tag-red">{t('calendar.overdue')}</span> : null}
            {item.archived ? <span className="db-tag">{t('calendar.archived')}</span> : null}
          </div>
        )
        : null}
      {block.note === '' ? null : <div className="db-block-pop-note" style={{ whiteSpace: 'pre-wrap' }}>{block.note}</div>}
      <div className="db-block-pop-meta">
        {origin === null
          ? <span>{t(block.source === 'ai' ? 'blockDetail.source.ai' : 'blockDetail.source.user')}</span>
          : <OriginLine origin={origin} onOpen={onClose} />}
      </div>
      <div className="db-block-pop-actions">
        {block.taskId === null
          ? null
          : (
            <>
              {item.archived || item.taskStatus === 'done'
                ? null
                : (
                  <Button
                    variant="primary"
                    size="sm"
                    icon="play"
                    label={t('blockDetail.startFocus')}
                    onClick={() => {
                      const taskId = block.taskId
                      if (taskId === null) return
                      onClose()
                      run(controller.startSession(taskId, block.id))
                    }}
                  />
                )}
              <Button
                size="sm"
                label={t('blockDetail.openTask')}
                onClick={() => {
                  const taskId = block.taskId
                  if (taskId === null) return
                  onClose()
                  controller.navigate({ name: 'task', id: taskId })
                }}
              />
            </>
          )}
        <Button
          iconOnly
          size="sm"
          icon="pencil"
          label={t('common.edit')}
          onClick={() => {
            controller.openBlockForm(initialFromBlock(item, tz), block.id, item.taskTitle)
          }}
        />
        <Button
          iconOnly
          size="sm"
          icon="trash"
          label={t('blockDetail.remove.label')}
          onClick={() => {
            run(remove())
          }}
        />
      </div>
    </Popover>
  )
}
