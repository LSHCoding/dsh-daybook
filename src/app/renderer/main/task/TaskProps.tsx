// 任务详情 Sheet 的头部项目按钮和属性行（V0.1.2 spec 5.5）：
// - 项目按钮在 Sheet 头部左上角：色点 + 名称 + ⌄，点开可搜索的项目选择器；已有会话或记录时不能改项目，按钮带 12px 锁，点开只写原因；只读时是纯文字。
// - 属性行：状态（菜单）、截止（日期浮层，有日期时后面跟可选的截止时间）、预计（快捷项 + 分钟输入）。每次写入都要一次明确的点击或回车：
//   选择器里方向键只移动高亮（收起的下拉框在 Windows、Linux 上按方向键浏览就会改值，在 change 里写入会让浏览变成一步一步地改数据）。
// - 已归档（任务或所在项目）时属性是纯文字，不渲染按钮。

import { useRef, useState, type ReactElement } from 'react'
import { formatDuration, taskStatusName, weekdayName } from '../../../../shared/i18n/common.ts'
import { diffDays, weekdayOf } from '../../../../shared/time.ts'
import type { Id, LocalDate, TaskDetail, TaskStatus } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, shortDate } from '../../format.ts'
import { describeError, useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Chooser, type ChooserOption } from '../../ui/Chooser.tsx'
import { ContextMenu, type MenuEntry } from '../../ui/ContextMenu.tsx'
import { DatePopover } from '../../ui/DatePopover.tsx'
import { Icon, type IconName } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { useController, useQuery, useToday } from '../hooks.ts'
import { DueTimeField } from './DueTimeField.tsx'

type PropKey = 'status' | 'due' | 'estimate'

const STATUSES: TaskStatus[] = ['todo', 'doing', 'done']
const STATUS_ICONS: Record<TaskStatus, IconName> = { todo: 'ring', doing: 'half', done: 'done' }
const ESTIMATE_CHOICES = [30, 60, 120, 240]

/** 预计用时：空表示不估计；否则必须是正整数分钟（与主进程的校验一致）。 */
export function parseEstimate(value: string): number | null | 'invalid' {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (!/^\d+$/.test(trimmed)) return 'invalid'
  const minutes = Number(trimmed)
  return minutes > 0 ? minutes : 'invalid'
}

export interface ProjectPropProps {
  detail: TaskDetail
  /** 已归档：纯文字，什么都不带。 */
  readOnly: boolean
}

export function ProjectProp({ detail, readOnly }: ProjectPropProps): ReactElement {
  const controller = useController()
  const t = useT()
  const [open, setOpen] = useState(false)
  const { task } = detail.item
  const name = detail.project?.name ?? t('common.noProject')
  const locked = !detail.canMove

  const move = async (projectId: Id | null, target: string): Promise<void> => {
    setOpen(false)
    if (projectId === task.projectId) return
    const from = task.projectId
    try {
      await controller.api.call('tasks.move', { id: task.id, projectId })
      controller.bump(['tasks', 'projects'])
      controller.toast(t('task.moved', { project: target }), 'info', {
        label: t('sheet.undo'),
        undo: true,
        run: () => {
          run((async () => {
            try {
              await controller.api.call('tasks.move', { id: task.id, projectId: from })
              controller.bump(['tasks', 'projects'])
            } catch (failure: unknown) {
              controller.toastError(failure)
            }
          })())
        },
      })
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const dot = <span className="db-dot" />
  if (readOnly) {
    return (
      <span className="db-sheet-crumb" title={name}>
        {dot}
        <span className="db-truncate">{name}</span>
      </span>
    )
  }
  const label = t('task.propLabel', { name: t('task.project'), value: name })
  return (
    <Popover
      open={open}
      onClose={() => {
        setOpen(false)
      }}
      label={t('task.project')}
      trigger={(
        <button
          type="button"
          className="db-sheet-crumb"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={locked ? `${label}${t('sheet.project.lockedSuffix')}` : label}
          title={locked ? `${name} · ${t('sheet.project.lockedHint')}` : name}
          onClick={() => {
            setOpen(value => !value)
          }}
        >
          {dot}
          <span className="db-truncate">{name}</span>
          <Icon name={locked ? 'lock' : 'chevron-down'} />
        </button>
      )}
    >
      {locked
        ? (
          <div className="db-popover-pad">
            <p className="db-field-hint" data-autofocus="" tabIndex={-1}>{t('sheet.project.lockedWhy')}</p>
          </div>
        )
        : (
          <ProjectChooser
            current={task.projectId}
            onChoose={(projectId, target) => {
              run(move(projectId, target))
            }}
          />
        )}
    </Popover>
  )
}

/** 星期在前的日期：「周四 12-10」「Thu 12-10」。 */
function weekdayDate(locale: ReturnType<typeof useLocale>, date: LocalDate): string {
  return `${weekdayName(locale, weekdayOf(date))} ${shortDate(date)}`
}

/**
 * 截止日期的说明（spec 5.5）：「周四 12-10 截止 · 还剩 2 天」「今天截止」「…截止 · 已过期 N 天」，已完成只写日期。
 * 有截止时间时写在日期后面：「周四 12-10 14:30 截止 · 还剩 2 天」「今天 14:30 截止」。
 * 「今天」「已过期」只看日期：今天 10:00 截止的任务过了 10:00 仍是「今天」，到明天才是已过期。
 */
export function dueSummary(
  t: Translate, locale: ReturnType<typeof useLocale>, dueDate: LocalDate, today: LocalDate, done: boolean, dueTime: string | null = null,
): { text: string; tone: 'today' | 'overdue' | null } {
  const date = dueTime === null ? weekdayDate(locale, dueDate) : `${weekdayDate(locale, dueDate)} ${dueTime}`
  if (done) return { text: t('sheet.due.done', { date }), tone: null }
  const days = diffDays(today, dueDate)
  if (days === 0) return { text: dueTime === null ? t('sheet.due.today') : t('sheet.due.todayAt', { time: dueTime }), tone: 'today' }
  if (days < 0) return { text: t('sheet.due.overdue', { date, days: -days }), tone: 'overdue' }
  return { text: t('sheet.due.left', { date, days }), tone: null }
}

export interface TaskPropsProps {
  detail: TaskDetail
  /** 改状态：有未结束的会话时要先问用户（T-02、D40），由任务页处理。 */
  onSetStatus: (status: TaskStatus) => void
  readOnly: boolean
}

export function TaskProps({ detail, onSetStatus, readOnly }: TaskPropsProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const [open, setOpen] = useState<PropKey | null>(null)
  const statusButton = useRef<HTMLButtonElement>(null)
  const { task } = detail.item
  const close = (): void => {
    setOpen(null)
  }
  const toggle = (key: PropKey) => (): void => {
    setOpen(value => (value === key ? null : key))
  }

  const update = async (patch: { dueDate?: LocalDate | null; dueTime?: string | null; estimateMinutes?: number | null }): Promise<void> => {
    close()
    try {
      await controller.api.call('tasks.update', { id: task.id, ...patch })
      controller.bump(['tasks'])
      controller.toast(t('task.updated'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const statusName = taskStatusName(locale, task.status)
  const done = task.status === 'done'
  const due = task.dueDate === null ? null : dueSummary(t, locale, task.dueDate, today, done, task.dueTime)
  const estimate = task.estimateMinutes === null ? null : t('task.estimateValue', { duration: formatDuration(locale, task.estimateMinutes * 60_000) })

  if (readOnly) {
    return (
      <div className="db-props">
        <span className="db-prop"><Icon name={STATUS_ICONS[task.status]} />{statusName}</span>
        <span className="db-prop"><Icon name="flag" />{due === null ? t('task.dueEmpty') : due.text}</span>
        {estimate === null ? null : <span className="db-prop"><Icon name="clock" />{estimate}</span>}
      </div>
    )
  }

  const menuItems: MenuEntry[] = STATUSES.map(status => ({
    key: status,
    label: taskStatusName(locale, status),
    role: 'menuitemradio' as const,
    checked: task.status === status,
    onSelect: () => {
      if (status !== task.status) onSetStatus(status)
    },
  }))

  return (
    <div className="db-props">
      <button
        ref={statusButton}
        type="button"
        className="db-prop"
        aria-haspopup="menu"
        aria-expanded={open === 'status'}
        aria-label={t('task.propLabel', { name: t('task.status'), value: statusName })}
        onClick={toggle('status')}
      >
        <Icon name={STATUS_ICONS[task.status]} />
        {statusName}
      </button>
      {open === 'status' && statusButton.current !== null
        ? (
          <ContextMenu
            anchor={{ rect: statusButton.current.getBoundingClientRect() }}
            alignStart
            label={t('task.status')}
            items={menuItems}
            triggerRef={statusButton}
            onClose={close}
          />
        )
        : null}

      <DatePopover
        open={open === 'due'}
        onClose={close}
        label={t('task.dueEmpty')}
        value={task.dueDate}
        today={today}
        clearLabel={task.dueDate === null ? null : t('task.due.clear')}
        onChange={(dueDate) => {
          run(update({ dueDate }))
        }}
        trigger={(
          <button
            type="button"
            className="db-prop"
            aria-haspopup="dialog"
            aria-expanded={open === 'due'}
            {...(due?.tone == null ? {} : { 'data-tone': due.tone })}
            {...(due === null ? { 'data-placeholder': '' } : {})}
            onClick={toggle('due')}
          >
            <Icon name="flag" />
            {due === null ? t('task.dueEmpty') : due.text}
          </button>
        )}
      />
      {task.dueDate === null
        ? null
        : (
          <DueTimeField
            value={task.dueTime}
            variant="prop"
            onChange={(dueTime) => {
              run(update({ dueTime }))
            }}
          />
        )}

      <Popover
        open={open === 'estimate'}
        onClose={close}
        label={t('task.estimateEmpty')}
        trigger={(
          <button
            type="button"
            className="db-prop"
            aria-haspopup="dialog"
            aria-expanded={open === 'estimate'}
            {...(estimate === null ? { 'data-placeholder': '' } : {})}
            onClick={toggle('estimate')}
          >
            <Icon name="clock" />
            {estimate ?? t('task.estimateEmpty')}
          </button>
        )}
      >
        <EstimateChooser
          value={task.estimateMinutes}
          onSet={(estimateMinutes) => {
            run(update({ estimateMinutes }))
          }}
        />
      </Popover>
    </div>
  )
}

/** 可以搜索的项目列表：方向键移动高亮，回车或点一下才移动（键盘模型在 ui/Chooser.tsx）。 */
interface ProjectChooserProps {
  current: Id | null
  onChoose: (projectId: Id | null, name: string) => void
}

function ProjectChooser({ current, onChoose }: ProjectChooserProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const projects = useQuery('projects.list', {}, ['projects'])
  const options: Array<ChooserOption<Id | null>> = [
    { value: null, label: t('common.noProject'), icon: 'folder' },
    ...(projects.data ?? []).filter(project => project.archivedAt === null || project.id === current)
      .map(project => ({ value: project.id, label: project.name, dotClass: colorClass(project.color) })),
  ]
  return (
    <Chooser
      label={t('task.project')}
      placeholder={t('task.project.search')}
      options={options}
      current={current}
      onChoose={(option) => {
        onChoose(option.value, option.label)
      }}
      empty={t('task.project.empty')}
      error={projects.error === null ? null : describeError(locale, projects.error)}
    />
  )
}

export function EstimateChooser({ value, onSet }: { value: number | null; onSet: (minutes: number | null) => void }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [text, setText] = useState(value === null ? '' : String(value))
  const parsed = parseEstimate(text)
  const valid = typeof parsed === 'number'
  const submit = (): void => {
    if (typeof parsed === 'number') onSet(parsed)
  }
  return (
    <div className="db-estimate">
      {ESTIMATE_CHOICES.map(minutes => (
        <button
          key={minutes}
          type="button"
          className="db-menu-item"
          aria-pressed={value === minutes}
          onClick={() => {
            onSet(minutes)
          }}
        >
          <Icon name="clock" />
          <span>{formatDuration(locale, minutes * 60_000)}</span>
        </button>
      ))}
      <div className="db-menu-sep" />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px' }}>
        <input
          className="db-input"
          style={{ width: 88 }}
          inputMode="numeric"
          placeholder={t('task.estimate.unit')}
          value={text}
          aria-label={t('task.estimate.custom')}
          aria-invalid={text.trim() !== '' && !valid}
          onChange={(event) => {
            setText(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
            event.preventDefault()
            submit()
          }}
        />
        <Button label={t('task.set')} size="sm" disabled={!valid} onClick={submit} />
      </div>
      {text.trim() !== '' && !valid
        ? <p className="db-field-error" role="alert" style={{ margin: '0 6px 4px' }}>{describeError(locale, { code: 'daybook/task/invalid-estimate' })}</p>
        : null}
      {value === null
        ? null
        : (
          <>
            <div className="db-menu-sep" />
            <button
              type="button"
              className="db-menu-item"
              onClick={() => {
                onSet(null)
              }}
            >
              <Icon name="close" />
              <span>{t('task.estimate.clear')}</span>
            </button>
          </>
        )}
    </div>
  )
}
