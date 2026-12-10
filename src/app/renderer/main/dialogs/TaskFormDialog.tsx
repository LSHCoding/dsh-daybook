// 新建任务（需求 T-02，⌘N）：标题必填；项目可空；说明、截止日期（只有日期）、预计投入分钟数可选。
// 从周视图拖选时同时保存任务和计划时间块。

import { useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { localDateOf } from '../../../../shared/time.ts'
import type { BlockDraft } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { minuteLabel } from '../../calendar.ts'
import { timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { adjustedBlockTimes, fieldsFromInitial, toDraft } from '../block-form-model.ts'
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
  const tz = useMain(state => state.tz)
  const projects = useQuery('projects.list', {}, ['projects'])
  const [title, setTitle] = useState(request.title ?? '')
  const [projectId, setProjectId] = useState(request.projectId ?? '')
  const [description, setDescription] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [estimate, setEstimate] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [overlap, setOverlap] = useState<Pick<BlockDraft, 'startAt' | 'endAt'> | null>(null)
  const submitting = useRef(false)
  const { schedule } = request
  const fields = useMemo(() => schedule === undefined ? null : fieldsFromInitial({
    ...schedule, kind: 'task', taskId: null, title: '', note: '',
  }), [schedule])
  const draft = useMemo(() => fields === null ? null : toDraft(fields, tz), [fields, tz])
  const adjusted = schedule !== undefined && fields !== null && draft !== null
    && (adjustedBlockTimes(fields, draft, tz) !== null || schedule.date !== localDateOf(draft.startAt, tz))
    ? `${localDateOf(draft.startAt, tz)} ${timeRange(draft.startAt, draft.endAt, tz)}`
    : null
  const confirmOverlap = overlap !== null && draft !== null && overlap.startAt === draft.startAt && overlap.endAt === draft.endAt
  const close = (): void => {
    if (!submitting.current) controller.closeTaskForm()
  }

  const submit = async (acceptOverlap: boolean): Promise<void> => {
    if (submitting.current) return
    if (title.trim() === '') {
      setError(describeError(locale, { code: 'daybook/task/title-required' }))
      return
    }
    const minutes = parseEstimate(estimate)
    if (minutes === 'invalid') {
      setError(describeError(locale, { code: 'daybook/task/invalid-estimate' }))
      return
    }
    if (schedule !== undefined && (draft === null || draft.endAt <= draft.startAt)) {
      setError(describeError(locale, { code: 'daybook/block/invalid-range' }))
      return
    }
    submitting.current = true
    setSaving(true)
    setError(null)
    try {
      const task = await controller.api.call('tasks.create', {
        title: title.trim(),
        projectId: projectId === '' ? null : projectId,
        description,
        dueDate: dueDate === '' ? null : dueDate,
        estimateMinutes: minutes,
        ...(draft === null ? {} : { schedule: { startAt: draft.startAt, endAt: draft.endAt, acceptOverlap } }),
      })
      controller.bump(draft === null ? ['tasks'] : ['tasks', 'blocks'])
      controller.closeTaskForm()
      if (request.selectAfterCreate) controller.selectTodo(task.id)
      controller.toast(t('task.created'), 'info', {
        label: t('common.open'),
        run: () => {
          controller.navigate({ name: 'task', id: task.id })
        },
      })
    } catch (failure: unknown) {
      if (draft !== null && isErrorCode(failure, 'daybook/block/overlap')) {
        setOverlap({ startAt: draft.startAt, endAt: draft.endAt })
      } else {
        setError(describeError(locale, errorInfoOf(failure)))
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    // 时间重叠时只接受用户对「仍然保存」的明确操作，普通回车提交不能跳过确认。
    if (!confirmOverlap) run(submit(false))
  }

  return (
    <Modal
      title={t('task.form.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" onClick={close} disabled={saving}>{t('common.cancel')}</button>
          {confirmOverlap
            ? (
              <button
                type="button"
                className="db-button db-button-warn"
                disabled={saving}
                onClick={() => {
                  run(submit(true))
                }}
              >
                {t('block.saveAnyway')}
              </button>
            )
            : <button type="submit" form="db-task-form" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>}
        </>
      )}
    >
      <form id="db-task-form" className="db-form" onSubmit={onSubmit}>
        {schedule === undefined
          ? null
          : (
            <div className="db-field">
              <span className="db-field-label">{t('task.form.schedule')}</span>
              <output className="db-readonly">{`${schedule.date} ${minuteLabel(schedule.startMin)}–${minuteLabel(schedule.endMin)}`}</output>
            </div>
          )}
        {adjusted === null ? null : <p className="db-notice db-notice-warn" role="note">{t('task.form.scheduleAdjusted', { range: adjusted })}</p>}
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
        {confirmOverlap ? <p className="db-notice db-notice-warn" role="alert">{t('task.form.scheduleOverlap')}</p> : null}
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}
