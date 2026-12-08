// 任务详情的属性条（V0.1.1 设计 task-detail.md「属性」）：状态、项目、截止、预计排成一行，点开浮层选择，选中就保存。
// 每次写入都要一次明确的点击或回车：项目列表里方向键只移动高亮。原来用的是收起的下拉框，Windows、Linux 上按方向键浏览选项就会改值
// 并触发 change，在 change 里写入会让浏览变成一步一步地改数据。
// 任务有会话或记录时不能改项目（T-06）：项目标签带锁，浮层里说明原因。已归档的任务属性只读。

import { useId, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, taskStatusName } from '../../../../shared/i18n/common.ts'
import { addDays, diffDays, isLocalDate, weekdayOf } from '../../../../shared/time.ts'
import type { Id, LocalDate, TaskDetail, TaskStatus } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dueText, shortDate } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Icon, type IconName } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { parseEstimate } from '../dialogs/TaskFormDialog.tsx'
import { useController, useQuery, useToday } from '../hooks.ts'

type PropKey = 'status' | 'project' | 'due' | 'estimate'

const STATUSES: TaskStatus[] = ['todo', 'doing', 'done']
const STATUS_ICONS: Record<TaskStatus, IconName> = { todo: 'ring', doing: 'half', done: 'done' }
const ESTIMATE_CHOICES = [30, 60, 120, 240]

export interface TaskPropsProps {
  detail: TaskDetail
  /** 改状态：有未结束的会话时要先问用户（T-02、D40），由任务页处理。 */
  onSetStatus: (status: TaskStatus) => void
  /** 任务详情 Sheet 顶栏左上角已经放了项目切换胶囊时，属性条不再重复显示项目名。 */
  hideProject?: boolean
}

export function ProjectProp({ detail, className }: { detail: TaskDetail; className?: string }): ReactElement {
  const controller = useController()
  const t = useT()
  const [open, setOpen] = useState(false)
  const { task } = detail.item
  const readOnly = task.archivedAt !== null
  const projectName = detail.project?.name ?? t('common.noProject')

  const move = async (projectId: Id | null, name: string): Promise<void> => {
    setOpen(false)
    if (projectId === task.projectId) return
    try {
      await controller.api.call('tasks.move', { id: task.id, projectId })
      controller.bump(['tasks', 'projects'])
      controller.toast(t('task.moved', { project: name }))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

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
          className={`db-prop${className === undefined ? '' : ` ${className}`}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t('task.propLabel', { name: t('task.project'), value: projectName })}
          disabled={readOnly}
          onClick={() => {
            setOpen(value => !value)
          }}
        >
          {detail.project === null ? <Icon name="folder" /> : <span className={`db-dot ${colorClass(detail.project.color)}`} />}
          <span>{projectName}</span>
          {detail.canMove ? null : <Icon name="lock" className="db-prop-lock" />}
        </button>
      )}
    >
      {detail.canMove
        ? (
          <ProjectChooser
            current={task.projectId}
            onChoose={(projectId, name) => {
              run(move(projectId, name))
            }}
          />
        )
        : <p className="db-popover-text">{t('task.moveLocked')}</p>}
    </Popover>
  )
}

export function TaskProps({ detail, onSetStatus, hideProject }: TaskPropsProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const [open, setOpen] = useState<PropKey | null>(null)
  const { task } = detail.item
  const readOnly = task.archivedAt !== null
  const close = (): void => {
    setOpen(null)
  }
  const toggle = (key: PropKey) => (): void => {
    setOpen(value => (value === key ? null : key))
  }

  const update = async (patch: { dueDate?: LocalDate | null; estimateMinutes?: number | null }): Promise<void> => {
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
  const dueOpen = task.dueDate !== null && task.status !== 'done'
  const dueToday = dueOpen && task.dueDate !== null && diffDays(today, task.dueDate) === 0
  const dueTone = dueOpen && detail.item.overdue ? ' db-prop-error' : dueToday ? ' db-prop-warn' : ''
  // 标签里已经有「截止」：当天截止写「截止 12-03 · 今天」，不写成「截止 12-03 · 今天截止」。
  const dueLabel = task.dueDate === null
    ? null
    : dueToday ? `${t('due.label', { date: shortDate(task.dueDate) })} · ${t('day.today')}` : dueText(locale, task.dueDate, today, task.status === 'done')

  const trigger = (key: PropKey, content: ReactElement, options: { label?: string; className?: string; popup?: 'menu' | 'dialog' } = {}): ReactElement => (
    <button
      type="button"
      className={`db-prop${options.className ?? ''}`}
      aria-haspopup={options.popup ?? 'dialog'}
      aria-expanded={open === key}
      aria-label={options.label}
      disabled={readOnly}
      onClick={toggle(key)}
    >
      {content}
    </button>
  )

  return (
    <div className="db-props">
      <Popover
        open={open === 'status'}
        onClose={close}
        label={t('task.status')}
        role="menu"
        trigger={trigger('status', (
          <>
            <Icon name={STATUS_ICONS[task.status]} />
            <span>{statusName}</span>
          </>
        ), { label: t('task.propLabel', { name: t('task.status'), value: statusName }), className: ` db-prop-status db-status-${task.status}`, popup: 'menu' })}
      >
        {STATUSES.map(status => (
          <button
            key={status}
            type="button"
            className="db-menu-item"
            role="menuitemradio"
            aria-checked={task.status === status}
            onClick={() => {
              close()
              if (status !== task.status) onSetStatus(status)
            }}
          >
            <Icon name={STATUS_ICONS[status]} className={`db-status-${status}`} />
            <span>{taskStatusName(locale, status)}</span>
            {task.status === status ? <Icon name="check" className="db-menu-check" /> : null}
          </button>
        ))}
      </Popover>

      {hideProject === true ? null : <ProjectProp detail={detail} />}

      <Popover
        open={open === 'due'}
        onClose={close}
        label={t('task.dueEmpty')}
        trigger={trigger('due', (
          <>
            <Icon name="calendar" />
            {dueLabel === null ? <span className="db-prop-empty">{t('task.dueEmpty')}</span> : <span>{dueLabel}</span>}
          </>
        ), { className: dueTone })}
      >
        <DueChooser
          value={task.dueDate}
          today={today}
          onSet={(dueDate) => {
            run(update({ dueDate }))
          }}
        />
      </Popover>

      <Popover
        open={open === 'estimate'}
        onClose={close}
        label={t('task.estimateEmpty')}
        trigger={trigger('estimate', (
          <>
            <Icon name="clock" />
            {task.estimateMinutes === null
              ? <span className="db-prop-empty">{t('task.estimateEmpty')}</span>
              : <span>{t('task.estimateValue', { duration: formatDuration(locale, task.estimateMinutes * 60_000) })}</span>}
          </>
        ))}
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

interface ProjectOption {
  id: Id | null
  name: string
  color: number | null
}

/** 可以搜索的项目列表：方向键移动高亮，回车或点一下才移动（见文件头）。 */
interface ProjectChooserProps {
  current: Id | null
  onChoose: (projectId: Id | null, name: string) => void
}

function ProjectChooser({ current, onChoose }: ProjectChooserProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const listId = useId()
  const optionPrefix = useId()
  const projects = useQuery('projects.list', {}, ['projects'])
  const [query, setQuery] = useState('')
  // null：还没动过方向键，也没搜索，高亮跟着任务现在的项目（项目列表是后读到的，打开时还不知道它排第几）。
  const [active, setActive] = useState<number | null>(null)
  const needle = query.trim().toLowerCase()
  const options: ProjectOption[] = [
    { id: null, name: t('common.noProject'), color: null },
    ...(projects.data ?? []).filter(project => project.archivedAt === null || project.id === current)
      .map(project => ({ id: project.id, name: project.name, color: project.color })),
  ].filter(option => option.name.toLowerCase().includes(needle))
  const index = Math.min(active ?? Math.max(0, options.findIndex(option => option.id === current)), Math.max(0, options.length - 1))

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (options.length === 0) return
      setActive((index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const option = options[index]
      if (option !== undefined) onChoose(option.id, option.name)
    }
  }

  return (
    <div className="db-chooser">
      <input
        className="db-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={options.length === 0 ? undefined : `${optionPrefix}-${index}`}
        aria-label={t('task.project.search')}
        placeholder={t('task.project.search')}
        value={query}
        data-autofocus=""
        spellCheck={false}
        onChange={(event) => {
          setQuery(event.target.value)
          setActive(0)
        }}
        onKeyDown={onKeyDown}
      />
      <ul className="db-chooser-list" role="listbox" id={listId} aria-label={t('task.project')}>
        {options.map((option, i) => (
          <li
            key={option.id ?? ''}
            id={`${optionPrefix}-${i}`}
            role="option"
            aria-selected={i === index}
            className={`db-menu-item${i === index ? ' db-menu-item-active' : ''}`}
            onMouseDown={(event) => {
              // 点选项不让焦点离开搜索框，浮层不会因为失焦先关掉。
              event.preventDefault()
            }}
            onMouseEnter={() => {
              setActive(i)
            }}
            onClick={() => {
              onChoose(option.id, option.name)
            }}
          >
            {option.id === null ? <Icon name="folder" /> : <span className={`db-dot ${colorClass(option.color)}`} />}
            <span>{option.name}</span>
            {option.id === current ? <Icon name="check" className="db-menu-check" /> : null}
          </li>
        ))}
      </ul>
      {options.length === 0 ? <p className="db-hint">{t('task.project.empty')}</p> : null}
      {projects.error === null ? null : <p className="db-form-error" role="alert">{describeError(locale, projects.error)}</p>}
    </div>
  )
}

/** 下一个周一：今天是周一时取下周的周一。 */
function nextMonday(today: LocalDate): LocalDate {
  const days = (1 - weekdayOf(today) + 7) % 7
  return addDays(today, days === 0 ? 7 : days)
}

interface DueChooserProps {
  value: LocalDate | null
  today: LocalDate
  onSet: (date: LocalDate | null) => void
}

function DueChooser({ value, today, onSet }: DueChooserProps): ReactElement {
  const t = useT()
  const [date, setDate] = useState<string>(value ?? '')
  const quick: Array<[string, LocalDate]> = [
    [t('day.today'), today],
    [t('day.tomorrow'), addDays(today, 1)],
    [t('task.due.nextMonday'), nextMonday(today)],
  ]
  const valid = isLocalDate(date)
  return (
    <div className="db-popover-body">
      <div className="db-quick">
        {quick.map(([label, day]) => (
          <button
            key={label}
            type="button"
            className="db-button db-button-small"
            aria-pressed={value === day}
            onClick={() => {
              onSet(day)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="db-quick">
        {/* 日期框改值不写：按「确定」或回车才保存，键盘逐段改日期时不会一步一步地写。 */}
        <input
          className="db-input db-input-date"
          type="date"
          value={date}
          aria-label={t('task.due.pick')}
          onChange={(event) => {
            setDate(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
            event.preventDefault()
            if (valid) onSet(date)
          }}
        />
        <button
          type="button"
          className="db-button db-button-small db-button-primary"
          disabled={!valid}
          onClick={() => {
            onSet(date)
          }}
        >
          {t('task.set')}
        </button>
      </div>
      {value === null
        ? null
        : (
          <button
            type="button"
            className="db-link db-link-danger"
            onClick={() => {
              onSet(null)
            }}
          >
            {t('task.due.clear')}
          </button>
        )}
    </div>
  )
}

function EstimateChooser({ value, onSet }: { value: number | null; onSet: (minutes: number | null) => void }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const [text, setText] = useState(value === null ? '' : String(value))
  const parsed = parseEstimate(text)
  const valid = typeof parsed === 'number'
  const submit = (): void => {
    if (typeof parsed === 'number') onSet(parsed)
  }
  return (
    <div className="db-popover-body">
      <div className="db-quick">
        {ESTIMATE_CHOICES.map(minutes => (
          <button
            key={minutes}
            type="button"
            className="db-button db-button-small"
            aria-pressed={value === minutes}
            onClick={() => {
              onSet(minutes)
            }}
          >
            {formatDuration(locale, minutes * 60_000)}
          </button>
        ))}
      </div>
      <div className="db-quick">
        <input
          className="db-input db-input-minutes"
          inputMode="numeric"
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
        <span className="db-hint">{t('task.estimate.unit')}</span>
        <button type="button" className="db-button db-button-small db-button-primary" disabled={!valid} onClick={submit}>{t('task.set')}</button>
      </div>
      {text.trim() !== '' && !valid ? <p className="db-form-error" role="alert">{describeError(locale, { code: 'daybook/task/invalid-estimate' })}</p> : null}
      {value === null
        ? null
        : (
          <button
            type="button"
            className="db-link db-link-danger"
            onClick={() => {
              onSet(null)
            }}
          >
            {t('task.estimate.clear')}
          </button>
        )}
    </div>
  )
}
