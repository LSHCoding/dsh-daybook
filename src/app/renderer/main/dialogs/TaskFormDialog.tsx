// 新建任务（需求 T-02，⌘N）：标题必填；项目可空；说明、截止日期（只有日期）、预计投入分钟数可选。
// 不引入评分、权重或优先级。

import { useState, type FormEvent, type ReactElement } from 'react'
import { errorInfoOf, run } from '../../api.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import type { TaskFormRequest } from '../controller.ts'
import { useController, useMain, useQuery } from '../hooks.ts'

export function TaskFormHost(): ReactElement | null {
  const request = useMain(state => state.taskForm)
  return request === null ? null : <TaskFormDialog request={request} />
}

/** 预计投入：空表示不估计；否则必须是正整数分钟（与主进程的校验一致）。 */
export function parseEstimate(value: string): number | null | 'invalid' {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (!/^\d+$/.test(trimmed)) return 'invalid'
  const minutes = Number(trimmed)
  return minutes > 0 ? minutes : 'invalid'
}

function TaskFormDialog({ request }: { request: TaskFormRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const projects = useQuery('projects.list', {}, ['projects'])
  const [title, setTitle] = useState('')
  const [projectId, setProjectId] = useState(request.projectId ?? '')
  const [description, setDescription] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [estimate, setEstimate] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const close = (): void => {
    controller.closeTaskForm()
  }

  const submit = async (): Promise<void> => {
    if (saving) return
    if (title.trim() === '') {
      setError(describeError(locale, { code: 'daybook/task/title-required' }))
      return
    }
    const minutes = parseEstimate(estimate)
    if (minutes === 'invalid') {
      setError(describeError(locale, { code: 'daybook/task/invalid-estimate' }))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const task = await controller.api.call('tasks.create', {
        title: title.trim(),
        projectId: projectId === '' ? null : projectId,
        description,
        dueDate: dueDate === '' ? null : dueDate,
        estimateMinutes: minutes,
      })
      controller.bump(['tasks'])
      controller.closeTaskForm()
      if (request.selectAfterCreate) controller.selectTodo(task.id)
      controller.toast(t('task.created'), 'info', {
        label: t('common.open'),
        run: () => {
          controller.navigate({ name: 'task', id: task.id })
        },
      })
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
      setSaving(false)
    }
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(submit())
  }

  return (
    <Modal
      title={t('task.form.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" onClick={close}>{t('common.cancel')}</button>
          <button type="submit" form="db-task-form" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
        </>
      )}
    >
      <form id="db-task-form" className="db-form" onSubmit={onSubmit}>
        <label className="db-field">
          <span className="db-field-label">{t('task.form.name')}</span>
          <input
            className="db-input"
            value={title}
            onChange={(event) => {
              setTitle(event.target.value)
            }}
          />
        </label>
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
            {(projects.data ?? []).filter(project => project.archivedAt === null).map(project => (
              <option key={project.id} value={project.id}>{project.name}</option>
            ))}
          </select>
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
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}
