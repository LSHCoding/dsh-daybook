// 编辑一条待确认的建议（需求 P-03「编辑字段」，design-spec 10.9）：任务改标题、说明、项目、截止、预计；
// 时间块改任务、日期与起止（按当前时区解释，时区只读显示，7.4）、备注；记录改正文和归属。
// 保存只改草案（proposals.edit），主进程改完重新校验，标记随之更新；不创建任何对象。

import { useCallback, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { formatLocalTime, isLocalDate, localDateOf } from '../../../../shared/time.ts'
import type {
  BlockProposalFields, EntryProposalFields, EntryTarget, Project, ProposalFields, ProposalView, TaskListItem, TaskProposalFields,
} from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { targetText } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { TargetPicker } from '../../ui/TargetPicker.tsx'
import { toDraft } from '../block-form-model.ts'
import { parseEstimate } from '../dialogs/TaskFormDialog.tsx'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain } from '../hooks.ts'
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
  switch (data.kind) {
    case 'create_task': return <TaskEditor {...props} fields={data.fields} />
    case 'create_time_block': return <BlockEditor {...props} fields={data.fields} />
    case 'save_entry': return <EntryEditor {...props} fields={data.fields} />
  }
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
    <div className="db-row">
      <button type="button" className="db-button" onClick={onCancel}>{t('common.cancel')}</button>
      <button type="submit" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
    </div>
  )
}

function TaskEditor(props: EditorProps & { fields: TaskProposalFields }): ReactElement {
  const { options, onClose, fields } = props
  const t = useT()
  const [title, setTitle] = useState(fields.title)
  const [description, setDescription] = useState(fields.description)
  const [projectId, setProjectId] = useState<string>(fields.projectId ?? '')
  const [dueDate, setDueDate] = useState(fields.dueDate ?? '')
  const [estimate, setEstimate] = useState(fields.estimateMinutes === null ? '' : String(fields.estimateMinutes))
  const { save, saving, error, setError } = useSave(props)
  const projects = options.projects.filter(project => project.archivedAt === null || project.id === fields.projectId)
  return (
    <form
      className="db-form db-proposal-editor"
      aria-label={t('proposals.edit.title')}
      onSubmit={(event) => {
        event.preventDefault()
        if (title.trim() === '') {
          setError({ code: 'daybook/task/title-required' })
          return
        }
        const minutes = parseEstimate(estimate)
        if (minutes === 'invalid') {
          setError({ code: 'daybook/task/invalid-estimate' })
          return
        }
        if (dueDate !== '' && !isLocalDate(dueDate)) {
          setError({ code: 'daybook/task/invalid-due-date' })
          return
        }
        save({
          kind: 'create_task',
          fields: { title: title.trim(), description, projectId: projectId === '' ? null : projectId, dueDate: dueDate === '' ? null : dueDate, estimateMinutes: minutes },
        })
      }}
    >
      <label className="db-field">
        <span className="db-field-label">{t('task.form.name')}</span>
        <input
          className="db-input"
          value={title}
          autoFocus
          onChange={(event) => {
            setTitle(event.target.value)
          }}
        />
      </label>
      <label className="db-field">
        <span className="db-field-label">{t('task.form.description')}</span>
        <textarea
          className="db-textarea"
          rows={3}
          value={description}
          onChange={(event) => {
            setDescription(event.target.value)
          }}
        />
      </label>
      <div className="db-field-row">
        <label className="db-field">
          <span className="db-field-label">{t('task.form.project')}</span>
          <select
            className="db-select"
            value={projectId}
            onChange={(event) => {
              setProjectId(event.target.value)
            }}
          >
            <option value="">{t('common.noProject')}</option>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('task.form.dueDate')}</span>
          <input
            className="db-input"
            type="date"
            value={dueDate}
            onChange={(event) => {
              setDueDate(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('task.form.estimate')}</span>
          <input
            className="db-input"
            inputMode="numeric"
            value={estimate}
            onChange={(event) => {
              setEstimate(event.target.value)
            }}
          />
        </label>
      </div>
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}

/** 时间块的初值：日期取开始那天；结束恰好是次日 0:00 时写 00:00（表单按「到当天结束」理解，D32）。 */
function blockInitial(startAt: number, endAt: number, tz: string): { date: string; start: string; end: string } {
  const date = localDateOf(startAt, tz)
  const endsAtMidnight = localDateOf(endAt, tz) !== date && localDateOf(endAt - 1, tz) === date
  return { date, start: formatLocalTime(startAt, tz), end: endsAtMidnight ? '00:00' : formatLocalTime(endAt, tz) }
}

function BlockEditor(props: EditorProps & { fields: BlockProposalFields }): ReactElement {
  const { view, lookups, options, onClose, fields } = props
  const t = useT()
  const tz = useMain(state => state.tz)
  const initial = blockInitial(fields.startAt, fields.endAt, tz)
  const [taskId, setTaskId] = useState<string>(fields.taskId ?? '')
  const [date, setDate] = useState(initial.date)
  const [start, setStart] = useState(initial.start)
  const [end, setEnd] = useState(initial.end)
  const [note, setNote] = useState(fields.note)
  const { save, saving, error, setError } = useSave(props)
  // 依赖同一批里的新任务时可以保持不变（空值）；依赖的新任务已被拒绝（目标已变化）时要改选一个已有任务（10.9）。
  const newTaskOption = fields.taskId === null && view.proposal.dependsOn !== null && !view.flags.includes('target-changed')
  const listed = options.tasks.some(item => item.task.id === fields.taskId)
  return (
    <form
      className="db-form db-proposal-editor"
      aria-label={t('proposals.edit.title')}
      onSubmit={(event) => {
        event.preventDefault()
        if (taskId === '' && !newTaskOption) {
          setError({ code: 'daybook/block/task-required' })
          return
        }
        // 表单按当前时区解释（7.4）；起止只用草稿里算好的时间点，任务另外取。
        const draft = toDraft({ kind: 'task', taskId, title: '', date, start, end, note }, tz)
        if (draft === null) {
          setError({ text: t('block.incomplete') })
          return
        }
        save({ kind: 'create_time_block', fields: { taskId: taskId === '' ? null : taskId, startAt: draft.startAt, endAt: draft.endAt, tz, note } })
      }}
    >
      <label className="db-field">
        <span className="db-field-label">{t('block.task')}</span>
        <select
          className="db-select"
          value={taskId}
          autoFocus
          onChange={(event) => {
            setTaskId(event.target.value)
          }}
        >
          {newTaskOption
            ? <option value="">{blockTaskText(t, view, lookups)}</option>
            : <option value="" disabled>{t('block.taskPlaceholder')}</option>}
          {fields.taskId !== null && !listed ? <option value={fields.taskId}>{blockTaskText(t, view, lookups)}</option> : null}
          {options.tasks.map(item => <option key={item.task.id} value={item.task.id}>{item.task.title}</option>)}
        </select>
      </label>
      <div className="db-field-row">
        <label className="db-field">
          <span className="db-field-label">{t('block.date')}</span>
          <input
            className="db-input"
            type="date"
            value={date}
            onChange={(event) => {
              setDate(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('block.start')}</span>
          <input
            className="db-input"
            type="time"
            value={start}
            onChange={(event) => {
              setStart(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('block.end')}</span>
          <input
            className="db-input"
            type="time"
            value={end}
            onChange={(event) => {
              setEnd(event.target.value)
            }}
          />
        </label>
      </div>
      <p className="db-field-hint">{t('block.endHint')}</p>
      <p className="db-readonly">{t('blockDetail.tz', { tz })}</p>
      <label className="db-field">
        <span className="db-field-label">{t('block.note')}</span>
        <input
          className="db-input"
          value={note}
          onChange={(event) => {
            setNote(event.target.value)
          }}
        />
      </label>
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}

function EntryEditor(props: EditorProps & { fields: EntryProposalFields }): ReactElement {
  const { view, lookups, onClose, fields } = props
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [body, setBody] = useState(fields.body)
  const [target, setTarget] = useState<{ target: EntryTarget | null; label: string }>({
    target: fields.target,
    label: entryTargetText(t, locale, fields.target, view, lookups),
  })
  const [picking, setPicking] = useState(false)
  const { save, saving, error, setError } = useSave(props)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  return (
    <form
      className="db-form db-proposal-editor"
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
      <label className="db-field">
        <span className="db-field-label">{t('proposals.field.body')}</span>
        <textarea
          className="db-textarea"
          rows={4}
          value={body}
          autoFocus
          onChange={(event) => {
            setBody(event.target.value)
          }}
        />
      </label>
      <div className="db-composer-target">
        <span>{t('proposals.chosenTarget', { target: target.label })}</span>
        <button
          type="button"
          className="db-link"
          onClick={() => {
            setPicking(value => !value)
          }}
        >
          {t('composer.change')}
        </button>
      </div>
      {picking
        ? (
          <TargetPicker
            search={search}
            onChoose={(choice) => {
              setTarget({ target: choice.target, label: targetText(locale, choice.target, choice.title, choice.projectName) })
              setPicking(false)
            }}
            onCancel={() => {
              setPicking(false)
            }}
          />
        )
        : null}
      <EditorErrorText error={error} />
      <EditorFooter saving={saving} onCancel={onClose} />
    </form>
  )
}
