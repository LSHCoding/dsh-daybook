// 编辑一条待确认的建议（需求 P-03「编辑字段」，design-spec 10.9）：任务改标题、说明、项目、截止、预计；
// 时间块改任务（日常块改标题和项目）、日期与起止（按当前时区解释，时区只读显示，7.4）、备注；记录改正文和归属。
// 保存只改草案（proposals.edit），主进程改完重新校验，标记随之更新；不创建任何对象。

import { useCallback, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type {
  BlockProposalFields, EntryProposalFields, EntryTarget, Id, Project, ProposalFields, ProposalView, TaskListItem, TaskProposalFields,
} from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { targetText } from '../../format.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { SelectButton } from '../../ui/SelectButton.tsx'
import { TargetPicker, type PickerChoice } from '../../ui/TargetPicker.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { adjustedBlockTimes, blockTimeFields, toDraft } from '../block-form-model.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import { blockTaskText, entryTargetText, type ProposalLookups } from './proposal-model.ts'

export interface EditorOptions {
  /** 项目列表（含已归档，用来显示名字；选择时只列未归档的和当前选中的）。 */
  projects: readonly Project[]
  /** 可以安排的任务（未完成、未归档）。 */
  tasks: readonly TaskListItem[]
}

/** 编辑区读的项目、任务（页面统一读一次传进来）。 */
export function editorOptions(projects: readonly Project[] | null, tasks: readonly TaskListItem[] | null): EditorOptions {
  return {
    projects: projects ?? [],
    tasks: (tasks ?? []).filter(item => item.task.status !== 'done' && item.task.archivedAt === null && !item.projectArchived),
  }
}

interface EditorProps {
  view: ProposalView
  lookups: ProposalLookups
  options: EditorOptions
  /** 草案已经改好（主进程重新校验过）：这条建议上之前做的选择对着的是旧草案，由页面清掉。 */
  onSaved: () => void
  onClose: () => void
}

export function ProposalEditor(props: EditorProps): ReactElement {
  const { data } = props.view.proposal
  // Esc 收起编辑区（spec 4.17 逐层顺序里的「展开的建议」）。浮层、归属选择器自己处理 Esc 并 stopPropagation，
  // 走到这里的是没有浮层打开时的 Esc；输入法组字中的 Esc 是取消组字，跳过。焦点由卡片在编辑区拆掉后还给「编辑」按钮。
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    event.stopPropagation()
    props.onClose()
  }
  return (
    <div style={{ display: 'contents' }} onKeyDown={onKeyDown}>
      {data.kind === 'create_task'
        ? <TaskEditor {...props} fields={data.fields} />
        : data.kind === 'create_time_block'
          ? <BlockEditor {...props} fields={data.fields} />
          : data.kind === 'save_entry'
            ? <EntryEditor {...props} fields={data.fields} />
            // 外部 Agent 的新四种建议在待确认页只能确认或拒绝，不编辑（V0.1.4 design-spec 4.2）；卡片不会打开编辑区，这里只是穷举
            : null}
    </div>
  )
}

/** 编辑区的错误：主进程返回的错误码，或表单自己的校验说明。 */
type EditorError = ErrorInfo | { text: string }

function EditorErrorText({ error }: { error: EditorError | null }): ReactElement | null {
  if (error === null) return null
  if ('text' in error) return <p className="db-form-error" role="alert">{error.text}</p>
  return <ErrorText error={error} />
}

/**
 * 保存草案：成功后先让页面清掉这条建议上的旧选择（「仍然创建」、补选的归属是对着旧草案做的，留着会随确认请求发出去、
 * 盖过刚改的内容），再关掉编辑区并提示已重新校验；失败时把原因留在编辑区里。
 */
function useSave(props: Pick<EditorProps, 'view' | 'onSaved' | 'onClose'>): {
  save: (data: ProposalFields) => void
  saving: boolean
  error: EditorError | null
  setError: (error: EditorError | null) => void
} {
  const { view, onSaved, onClose } = props
  const controller = useController()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<EditorError | null>(null)
  const persist = async (data: ProposalFields): Promise<void> => {
    try {
      await controller.api.call('proposals.edit', { id: view.proposal.id, data })
      onSaved()
      controller.bump(['proposals'])
      controller.toast(controller.t('proposals.edited'))
      onClose()
    } catch (failure: unknown) {
      setError(errorInfoOf(failure))
      setSaving(false)
    }
  }
  const save = (data: ProposalFields): void => {
    if (saving) return
    setSaving(true)
    setError(null)
    run(persist(data))
  }
  return { save, saving, error, setError }
}

function EditorFooter({ saving, onCancel }: { saving: boolean; onCancel: () => void }): ReactElement {
  const t = useT()
  return (
    <div className="db-pcard-edit-foot">
      <span className="db-field-hint" style={{ marginRight: 'auto', alignSelf: 'center' }}>{t('proposals.edit.hint')}</span>
      <Button label={t('common.cancel')} onClick={onCancel} />
      <Button type="submit" variant="primary" label={t('proposals.edit.save')} disabled={saving} />
    </div>
  )
}

/** 编辑表单的一行：64 宽的标签 + 控件。 */
function EditRow({ label, top = false, children }: { label: string; top?: boolean; children: ReactNode }): ReactElement {
  return (
    <div className="db-pcard-edit-row" {...(top ? { style: { alignItems: 'start' } } : {})}>
      <span className="db-field-label" {...(top ? { style: { paddingTop: 6 } } : {})}>{label}</span>
      {children}
    </div>
  )
}

/**
 * 选归属的按钮（编辑记录建议、无范围来源补选归属共用）：输入框外形的选择型按钮，点开是锚定浮层里的归属选择器。
 * 读屏名是字段名，可见文字是当前归属。
 */
export function TargetSelect({ label, text, placeholder, onChoose }: {
  label: string
  /** 当前归属的文字；没有时显示 placeholder。 */
  text: string | null
  placeholder?: string
  onChoose: (choice: PickerChoice) => void
}): ReactElement {
  const controller = useController()
  const [open, setOpen] = useState(false)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  return (
    <Popover
      open={open}
      onClose={() => {
        setOpen(false)
      }}
      label={label}
      trigger={(
        <button
          type="button"
          className="db-picker-btn"
          role="combobox"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          {...(text === null ? { 'data-placeholder': '' } : {})}
          onClick={() => {
            setOpen(value => !value)
          }}
        >
          <span className="db-truncate">{text ?? placeholder ?? ''}</span>
          <Icon name="chevron-down" className="db-icon-12 db-chev" />
        </button>
      )}
    >
      <TargetPicker
        search={search}
        onChoose={(choice) => {
          setOpen(false)
          onChoose(choice)
        }}
        onCancel={() => {
          setOpen(false)
        }}
      />
    </Popover>
  )
}

/** 项目选项：未归档的和草案现在选着的；'' 是无项目。 */
function projectOptions(t: Translate, options: EditorOptions, current: Id | null): Array<{ value: string; label: string }> {
  return [
    { value: '', label: t('common.noProject') },
    ...options.projects
      .filter(project => project.archivedAt === null || project.id === current)
      .map(project => ({ value: project.id, label: project.name })),
  ]
}

/** 预计用时的候选（分钟）；草案里的值不在其中时补进去。 */
const ESTIMATE_MINUTES = [15, 30, 45, 60, 90, 120, 180, 240]

function TaskEditor(props: EditorProps & { fields: TaskProposalFields }): ReactElement {
  const { options, onClose, fields } = props
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const [title, setTitle] = useState(fields.title)
  const [description, setDescription] = useState(fields.description)
  const [projectId, setProjectId] = useState<string>(fields.projectId ?? '')
  const [dueDate, setDueDate] = useState(fields.dueDate ?? '')
  const [estimate, setEstimate] = useState<number | null>(fields.estimateMinutes)
  const { save, saving, error, setError } = useSave(props)
  const minutes = estimate === null || ESTIMATE_MINUTES.includes(estimate)
    ? ESTIMATE_MINUTES
    : [...ESTIMATE_MINUTES, estimate].sort((a, b) => a - b)
  return (
    <form
      className="db-pcard-edit"
      aria-label={t('proposals.edit.title')}
      onSubmit={(event) => {
        event.preventDefault()
        if (title.trim() === '') {
          setError({ code: 'daybook/task/title-required' })
          return
        }
        const nextDate = dueDate === '' ? null : dueDate
        // 外部 Agent 的建议可能带截止时刻（V0.1.4），这里不提供时刻输入，但要原样带回去：
        // proposals.edit 只保留传进来的字段，不传就把它丢了。日期清空时时刻一起清（同 tasks.update）。
        const dueTime = nextDate === null ? undefined : fields.dueTime ?? undefined
        save({
          kind: 'create_task',
          fields: {
            title: title.trim(), description, projectId: projectId === '' ? null : projectId, dueDate: nextDate, estimateMinutes: estimate,
            ...(dueTime === undefined ? {} : { dueTime }),
          },
        })
      }}
    >
      <EditRow label={t('task.form.name')}>
        <input
          className="db-input"
          aria-label={t('task.form.name')}
          value={title}
          data-autofocus=""
          autoFocus
          onChange={(event) => {
            setTitle(event.target.value)
          }}
        />
      </EditRow>
      <EditRow label={t('task.form.description')} top>
        <textarea
          className="db-textarea"
          rows={2}
          aria-label={t('task.form.description')}
          value={description}
          onChange={(event) => {
            setDescription(event.target.value)
          }}
        />
      </EditRow>
      <EditRow label={t('task.form.project')}>
        <div className="db-props">
          <SelectButton
            label={t('task.form.project')}
            value={projectId}
            onChange={setProjectId}
            options={projectOptions(t, options, fields.projectId)}
          />
        </div>
      </EditRow>
      <EditRow label={`${t('task.dueDate')} / ${t('task.estimate')}`}>
        <div className="db-props">
          <DateField
            label={t('task.dueDate')}
            value={dueDate === '' ? null : dueDate}
            today={today}
            placeholder={t('task.dueEmpty')}
            onChange={(date) => {
              setDueDate(date ?? '')
            }}
          />
          <SelectButton<number | null>
            label={t('task.estimate')}
            value={estimate}
            onChange={setEstimate}
            options={[
              { value: null, label: t('task.noEstimate') },
              ...minutes.map(value => ({ value, label: formatDuration(locale, value * 60_000) })),
            ]}
          />
        </div>
      </EditRow>
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}

function BlockEditor(props: EditorProps & { fields: BlockProposalFields }): ReactElement {
  const { view, lookups, options, onClose, fields } = props
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const initial = blockTimeFields(fields, tz)
  const { routine } = fields
  const [taskId, setTaskId] = useState<string>(fields.taskId ?? '')
  const [title, setTitle] = useState(routine?.title ?? '')
  const [projectId, setProjectId] = useState<string>(routine?.projectId ?? '')
  const [date, setDate] = useState(initial.date)
  const [start, setStart] = useState(initial.start)
  const [end, setEnd] = useState(initial.end)
  const [timeError, setTimeError] = useState<{ start: string | null; end: string | null }>({ start: null, end: null })
  const [note, setNote] = useState(fields.note)
  const { save, saving, error, setError } = useSave(props)
  // 依赖同一批里的新任务时可以保持不变（空值）；依赖的新任务已被拒绝（目标已变化）时要改选一个已有任务（10.9）。
  const newTaskOption = fields.taskId === null && view.proposal.dependsOn !== null && !view.flags.includes('target-changed')
  const listed = options.tasks.some(item => item.task.id === fields.taskId)
  const draft = toDraft({ kind: 'task', taskId, title: '', date, start, end, note, split: null }, tz, fields)
  const adjustedTimes = adjustedBlockTimes({ start, end }, draft, tz)
  const taskOptions = [
    ...(newTaskOption ? [{ value: '', label: blockTaskText(t, view, lookups) }] : []),
    ...(fields.taskId !== null && !listed ? [{ value: fields.taskId, label: blockTaskText(t, view, lookups) }] : []),
    ...options.tasks.map(item => ({ value: item.task.id, label: item.task.title })),
  ]
  return (
    <form
      className="db-pcard-edit"
      aria-label={t('proposals.edit.title')}
      onSubmit={(event) => {
        event.preventDefault()
        if (routine !== undefined && title.trim() === '') {
          setError({ code: 'daybook/block/title-required' })
          return
        }
        if (routine === undefined && taskId === '' && !newTaskOption) {
          setError({ code: 'daybook/block/task-required' })
          return
        }
        if (timeError.start !== null || timeError.end !== null) {
          setError({ text: timeError.start ?? timeError.end ?? '' })
          return
        }
        if (draft === null) {
          setError({ text: t('block.incomplete') })
          return
        }
        save({
          kind: 'create_time_block',
          fields: {
            taskId: taskId === '' ? null : taskId, startAt: draft.startAt, endAt: draft.endAt, tz, note,
            ...(routine === undefined ? {} : { routine: { title: title.trim(), projectId: projectId === '' ? null : projectId } }),
          },
        })
      }}
    >
      <EditRow label={t('block.date')}>
        <div className="db-props">
          <DateField
            label={t('block.date')}
            value={date === '' ? null : date}
            today={today}
            clearLabel={null}
            onChange={(next) => {
              setDate(next ?? '')
            }}
          />
        </div>
      </EditRow>
      <EditRow label={t('proposals.field.time')}>
        <span className="db-timefield-range">
          <TimeField
            label={t('block.start')}
            value={start}
            onChange={setStart}
            onErrorChange={(message) => {
              setTimeError(prev => ({ ...prev, start: message }))
            }}
          />
          <span>–</span>
          <TimeField
            label={t('block.end')}
            end
            value={end}
            startValue={start}
            onChange={setEnd}
            onErrorChange={(message) => {
              setTimeError(prev => ({ ...prev, end: message }))
            }}
          />
        </span>
      </EditRow>
      {adjustedTimes === null ? null : <p className="db-field-hint" role="note">{t('block.timeAdjusted', adjustedTimes)}</p>}
      {routine === undefined
        ? (
          <EditRow label={t('block.task')}>
            <div className="db-props">
              <SelectButton
                label={t('block.task')}
                value={taskId}
                onChange={setTaskId}
                placeholder={t('block.taskPlaceholder')}
                options={taskOptions}
              />
            </div>
          </EditRow>
        )
        : (
          <>
            <EditRow label={t('block.kind.routine')}>
              <input
                className="db-input"
                aria-label={t('block.title')}
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value)
                }}
              />
            </EditRow>
            <EditRow label={t('task.project')}>
              <div className="db-props">
                <SelectButton label={t('task.project')} value={projectId} onChange={setProjectId} options={projectOptions(t, options, routine.projectId)} />
              </div>
            </EditRow>
          </>
        )}
      <EditRow label={t('block.note')}>
        <input
          className="db-input"
          aria-label={t('block.note')}
          value={note}
          onChange={(event) => {
            setNote(event.target.value)
          }}
        />
      </EditRow>
      <p className="db-field-hint">{t('blockDetail.tz', { tz })}</p>
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}

function EntryEditor(props: EditorProps & { fields: EntryProposalFields }): ReactElement {
  const { view, lookups, onClose, fields } = props
  const t = useT()
  const locale = useLocale()
  const [body, setBody] = useState(fields.body)
  const [target, setTarget] = useState<{ target: EntryTarget | null; label: string }>({
    target: fields.target,
    label: entryTargetText(t, locale, fields.target, view, lookups),
  })
  const { save, saving, error, setError } = useSave(props)
  return (
    <form
      className="db-pcard-edit"
      aria-label={t('proposals.edit.title')}
      onSubmit={(event) => {
        event.preventDefault()
        if (body.trim() === '') {
          setError({ code: 'daybook/entry/empty' })
          return
        }
        save({ kind: 'save_entry', fields: { body, target: target.target } })
      }}
    >
      <EditRow label={t('proposals.field.body')} top>
        <textarea
          className="db-textarea"
          rows={6}
          aria-label={t('proposals.field.body')}
          value={body}
          data-autofocus=""
          autoFocus
          onChange={(event) => {
            setBody(event.target.value)
          }}
        />
      </EditRow>
      <EditRow label={t('proposals.field.target')}>
        <div className="db-props">
          <TargetSelect
            label={t('proposals.field.target')}
            text={target.label}
            onChoose={(choice) => {
              setTarget({ target: choice.target, label: targetText(locale, choice.target, choice.title, choice.projectName) })
            }}
          />
        </div>
      </EditRow>
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}
