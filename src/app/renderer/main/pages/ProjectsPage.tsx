// 项目列表与新建项目（需求 T-01）：必填只有名称；可选一个文本区写「目的 / 预期结果 / 完成标准」。
// 同名项目允许创建，但提示已有同名。已归档的项目默认不列出，可以打开「显示已归档」。

import { useState, type FormEvent, type ReactElement } from 'react'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { useController, useQuery } from '../hooks.ts'
import { ProjectColorPicker } from '../ProjectColorPicker.tsx'

export function ProjectsPage(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [showArchived, setShowArchived] = useState(false)
  const [creating, setCreating] = useState(false)
  const projects = useQuery('projects.list', { includeArchived: showArchived }, ['projects'])
  const list = projects.data ?? []

  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded" aria-labelledby="db-projects-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-projects-title">{t('projects.title')}</h1>
          <span className="db-spacer" />
          <label className="db-check-label">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => {
                setShowArchived(event.target.checked)
              }}
            />
            {t('projects.showArchived')}
          </label>
          <button
            type="button"
            className="db-button db-button-primary"
            onClick={() => {
              setCreating(true)
            }}
          >
            <Icon name="plus" />
            {t('projects.new')}
          </button>
        </div>
        {projects.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, projects.error) })}</p>}
        {list.length === 0 && projects.data !== null ? <p className="db-empty">{t('projects.empty')}</p> : null}
        <ul className="db-card-list">
          {list.map(project => (
            <li key={project.id}>
              <button
                type="button"
                className="db-card"
                onClick={() => {
                  controller.navigate({ name: 'project', id: project.id })
                }}
              >
                <span className={`db-dot ${colorClass(project.color)}`} aria-hidden="true" />
                <span className="db-card-title">{project.name}</span>
                {project.archivedAt === null ? null : <span className="db-marker">{t('projects.archivedBadge')}</span>}
                <span className="db-card-sub">{project.intent === '' ? t('project.intentEmpty') : project.intent}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      {creating
        ? (
          <ProjectFormDialog
            onClose={() => {
              setCreating(false)
            }}
          />
        )
        : null}
    </div>
  )
}

export function ProjectFormDialog({ onClose }: { onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [name, setName] = useState('')
  const [intent, setIntent] = useState('')
  const [color, setColor] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const submit = async (): Promise<void> => {
    if (saving) return
    if (name.trim() === '') {
      setError(describeError(locale, { code: 'daybook/project/name-required' }))
      return
    }
    setSaving(true)
    try {
      const result = await controller.api.call('projects.create', { name: name.trim(), intent, ...(color === null ? {} : { color }) })
      controller.bump(['projects'])
      onClose()
      controller.toast(result.duplicateName ? t('project.duplicateName') : t('project.created'))
      controller.navigate({ name: 'project', id: result.project.id })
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
      title={t('project.form.title')}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" form="db-project-form" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
        </>
      )}
    >
      <form id="db-project-form" className="db-form" onSubmit={onSubmit}>
        <label className="db-field">
          <span className="db-field-label">{t('project.form.name')}</span>
          <input
            className="db-input"
            value={name}
            onChange={(event) => {
              setName(event.target.value)
            }}
          />
        </label>
        <label className="db-field">
          <span className="db-field-label">{t('project.form.intent')}</span>
          <textarea
            className="db-textarea"
            rows={4}
            value={intent}
            onChange={(event) => {
              setIntent(event.target.value)
            }}
          />
        </label>
        <ProjectColorPicker color={color} onChange={setColor} automatic disabled={saving} />
        {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
      </form>
    </Modal>
  )
}
