// 项目区的导航列。日期列表和 Inbox 独立于项目，文件夹只负责组织项目入口。

import { useId, useState, type FormEvent, type ReactElement } from 'react'
import type { Id, Project, ProjectFolder } from '../../../shared/types.ts'
import { errorInfoOf, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { colorClass } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'
import { Modal } from '../ui/Modal.tsx'
import { useController, useMain, useQuery } from './hooks.ts'

const SMART_VIEWS = [
  { view: 'today', label: 'projects.smart.today', icon: 'calendar' },
  { view: 'next7', label: 'projects.smart.next7', icon: 'clock' },
  { view: 'inbox', label: 'projects.smart.inbox', icon: 'archive' },
] as const

type FolderAction = { kind: 'create' } | { kind: 'move'; project: Project }

export function ProjectSidebar(): ReactElement {
  const controller = useController()
  const page = useMain(state => state.page)
  const t = useT()
  const locale = useLocale()
  const navId = useId()
  const projects = useQuery('projects.list', {}, ['projects'])
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const [collapsed, setCollapsed] = useState<ReadonlySet<Id>>(() => new Set())
  const [action, setAction] = useState<FolderAction | null>(null)
  const folderList = folders.data ?? []
  const byFolder = new Map<Id, Project[]>(folderList.map(folder => [folder.id, []]))
  const ungrouped: Project[] = []
  for (const project of projects.data ?? []) {
    if (project.archivedAt !== null) continue
    const group = byFolder.get(project.folderId ?? '') ?? ungrouped
    group.push(project)
  }
  const failure = projects.error ?? folders.error

  const deleteFolder = async (folder: ProjectFolder): Promise<void> => {
    const choice = await controller.confirm({
      title: t('projects.folder.deleteTitle'),
      message: t('projects.folder.deleteMessage', { name: folder.name }),
      buttons: [{ id: 'cancel', label: t('common.cancel') }, { id: 'delete', label: t('common.delete'), tone: 'danger' }],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('projects.deleteFolder', { id: folder.id })
      setCollapsed((previous) => {
        if (!previous.has(folder.id)) return previous
        const next = new Set(previous)
        next.delete(folder.id)
        return next
      })
      controller.bump(['projects'])
      controller.toast(t('projects.folder.deleted'))
    } catch (error: unknown) {
      controller.toastError(error)
    }
  }

  const projectLink = (project: Project): ReactElement => (
    <li className="db-project-sidebar-row" key={project.id}>
      <button
        type="button"
        className="db-nav-item"
        aria-current={page.name === 'project' && page.id === project.id ? 'page' : undefined}
        title={project.name}
        onClick={() => {
          controller.navigate({ name: 'project', id: project.id })
        }}
      >
        <span className={`db-dot ${colorClass(project.color)}`} aria-hidden="true" />
        <span className="db-nav-label">{project.name}</span>
      </button>
      {folderList.length === 0 ? null : (
        <button
          type="button"
          className="db-icon-button"
          aria-label={t('projects.folder.move', { name: project.name })}
          title={t('projects.folder.move', { name: project.name })}
          onClick={() => {
            setAction({ kind: 'move', project })
          }}
        >
          <Icon name="more" />
        </button>
      )}
    </li>
  )

  return (
    <nav className="db-project-sidebar" aria-label={t('projects.navigation')}>
      <ul className="db-project-sidebar-list">
        {SMART_VIEWS.map(({ view, label, icon }) => (
          <li key={view}>
            <button
              type="button"
              className="db-nav-item"
              aria-current={page.name === 'project-tasks' && page.view === view ? 'page' : undefined}
              onClick={() => {
                controller.navigate({ name: 'project-tasks', view })
              }}
            >
              <Icon name={icon} />
              <span className="db-nav-label">{t(label)}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="db-project-sidebar-heading db-project-sidebar-row">
        <button
          type="button"
          className="db-nav-item"
          aria-current={page.name === 'projects' ? 'page' : undefined}
          onClick={() => {
            controller.navigate({ name: 'projects' })
          }}
        >
          <span className="db-nav-label">{t('projects.all')}</span>
        </button>
        <button
          type="button"
          className="db-icon-button"
          aria-label={t('projects.folder.create')}
          title={t('projects.folder.create')}
          onClick={() => {
            setAction({ kind: 'create' })
          }}
        >
          <Icon name="plus" />
        </button>
      </div>
      {failure === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, failure) })}</p>}
      {projects.data !== null && ungrouped.length === 0 && folderList.length === 0
        ? <p className="db-nav-empty">{t('nav.noProjects')}</p>
        : null}
      <ul className="db-project-sidebar-list">
        {ungrouped.map(projectLink)}
        {folderList.map((folder) => {
          const expanded = !collapsed.has(folder.id)
          const children = byFolder.get(folder.id) ?? []
          const childrenId = `${navId}-${folder.id}`
          const deleteLabel = t('projects.folder.delete', { name: folder.name })
          return (
            <li key={folder.id}>
              <div className="db-project-sidebar-row">
                <button
                  type="button"
                  className="db-nav-item db-project-sidebar-folder"
                  aria-expanded={expanded}
                  aria-controls={childrenId}
                  title={folder.name}
                  onClick={() => {
                    setCollapsed((previous) => {
                      const next = new Set(previous)
                      if (next.has(folder.id)) next.delete(folder.id)
                      else next.add(folder.id)
                      return next
                    })
                  }}
                >
                  <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
                  <Icon name="folder" />
                  <span className="db-nav-label">{folder.name}</span>
                </button>
                <button
                  type="button"
                  className="db-icon-button db-icon-button-danger"
                  aria-label={deleteLabel}
                  title={deleteLabel}
                  onClick={() => {
                    run(deleteFolder(folder))
                  }}
                >
                  <Icon name="trash" />
                </button>
              </div>
              <ul className="db-project-sidebar-children" id={childrenId} hidden={!expanded}>
                {children.length === 0 ? <li className="db-nav-empty">{t('projects.folder.empty')}</li> : children.map(projectLink)}
              </ul>
            </li>
          )
        })}
      </ul>
      {action === null ? null : (
        <FolderDialog
          action={action}
          folders={folderList}
          onClose={() => {
            setAction(null)
          }}
          onSave={(folderId) => {
            if (folderId !== null) {
              setCollapsed((previous) => {
                const next = new Set(previous)
                next.delete(folderId)
                return next
              })
            }
            setAction(null)
          }}
        />
      )}
    </nav>
  )
}

function FolderDialog({ action, folders, onClose, onSave }: {
  action: FolderAction
  folders: ProjectFolder[]
  onClose: () => void
  onSave: (folderId: Id | null) => void
}): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const formId = useId()
  const initial = action.kind === 'move' ? action.project.folderId ?? '' : ''
  const [value, setValue] = useState(initial)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const canSave = action.kind === 'create' ? value.trim() !== '' : value !== initial

  const close = (): void => {
    if (!saving) onClose()
  }

  const save = async (): Promise<void> => {
    if (saving || !canSave) return
    setSaving(true)
    setFailure(null)
    try {
      let folderId: Id | null
      if (action.kind === 'create') {
        const folder = await controller.api.call('projects.createFolder', { name: value.trim() })
        folderId = folder.id
      } else {
        folderId = value === '' ? null : value
        await controller.api.call('projects.update', { id: action.project.id, folderId })
      }
      controller.bump(['projects'])
      onSave(folderId)
    } catch (error: unknown) {
      setFailure(describeError(locale, errorInfoOf(error)))
      setSaving(false)
    }
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    run(save())
  }

  return (
    <Modal
      title={action.kind === 'create' ? t('projects.folder.create') : t('projects.folder.move', { name: action.project.name })}
      onClose={close}
      footer={(
        <>
          <button type="button" className="db-button" disabled={saving} onClick={close}>{t('common.cancel')}</button>
          <button type="submit" form={formId} className="db-button db-button-primary" disabled={saving || !canSave}>{t('common.save')}</button>
        </>
      )}
    >
      <form id={formId} className="db-form" onSubmit={submit}>
        <label className="db-field">
          <span className="db-field-label">{t(action.kind === 'create' ? 'projects.folder.name' : 'projects.folder.destination')}</span>
          {action.kind === 'create' ? (
            <input
              className="db-input"
              value={value}
              disabled={saving}
              onChange={(event) => {
                setValue(event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isComposingKey(event.nativeEvent)) event.preventDefault()
              }}
            />
          ) : (
            <select className="db-select" value={value} disabled={saving} onChange={(event) => {
              setValue(event.target.value)
            }}>
              <option value="">{t('projects.folder.none')}</option>
              {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            </select>
          )}
        </label>
        {failure === null ? null : <p className="db-form-error" role="alert">{failure}</p>}
      </form>
    </Modal>
  )
}
