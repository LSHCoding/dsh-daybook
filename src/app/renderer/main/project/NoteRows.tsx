// 项目页的「笔记」一组（V0.1.5）：排在任务分组之后，组头带数量，每行是标题和更新时间，末尾「添加笔记」（输入标题回车即建）。
// 点一行在详情栏打开（紧凑档是 Sheet）。所在项目归档后只能查看，没有「添加笔记」；归档且没有笔记时整组不显示。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { Note, Project } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Icon } from '../../ui/icons.tsx'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { ensureRovingStop, moveRoving } from './TaskRows.tsx'

export function NoteGroup({ project, selectedId, onOpen }: {
  project: Project
  /** 详情栏里开着的笔记，这一行高亮。 */
  selectedId: string | null
  onOpen: (note: Note, created: boolean) => void
}): ReactElement | null {
  const t = useT()
  const locale = useLocale()
  const notes = useQuery('notes.list', { projectId: project.id }, ['notes'])
  const archived = project.archivedAt !== null
  const items = notes.data ?? []
  const section = useRef<HTMLElement>(null)
  // 笔记行和任务行同属一个 roving 停点（↑↓ 能从任务走到笔记）。笔记数据晚到时只有这一组重画，TaskListBody 补不上停点，这里补。
  useEffect(() => {
    ensureRovingStop(section.current?.closest('.db-list-page') ?? null)
  })
  if (archived && items.length === 0) return null
  const title = t('note.group')
  return (
    <section ref={section} className="db-task-group db-note-group" aria-label={title}>
      <div className="db-task-group-head">
        <h2 className="db-task-group-title">{title}</h2>
        <span className="db-count">{items.length}</span>
      </div>
      {notes.error !== null && notes.data === null
        ? <p className="db-field-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, notes.error) })}</p>
        : null}
      <div role="list" aria-label={title}>
        {items.map(note => (
          <NoteRow
            key={note.id}
            note={note}
            selected={note.id === selectedId}
            onOpen={() => {
              onOpen(note, false)
            }}
          />
        ))}
      </div>
      {archived
        ? null
        : (
          <AddNoteRow
            projectId={project.id}
            onCreated={(note) => {
              onOpen(note, true)
            }}
          />
        )}
    </section>
  )
}

function NoteRow({ note, selected, onOpen }: { note: Note; selected: boolean; onOpen: () => void }): ReactElement {
  const tz = useMain(state => state.tz)
  const today = useToday()
  return (
    <div role="listitem" className="db-task-row db-note-row" data-selected={selected ? '' : undefined}>
      <Icon name="note" className="db-note-row-icon" />
      <button
        type="button"
        className="db-task-row-title db-focus-inset"
        data-roving="tasks"
        data-fk={`note:${note.id}`}
        tabIndex={-1}
        title={note.title}
        aria-current={selected ? 'true' : undefined}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (!isComposingKey(event.nativeEvent)) moveRoving(event)
        }}
      >
        {note.title}
      </button>
      <span className="db-task-row-meta">{dateTimeLabel(note.updatedAt, tz, today)}</span>
    </div>
  )
}

/** 「＋ 添加笔记」：点开是无框输入框，回车新建并在详情栏打开它，Esc 退出（同 AddTaskRow）。 */
function AddNoteRow({ projectId, onCreated }: { projectId: string; onCreated: (note: Note) => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const wasAdding = useRef(false)
  // 建好后焦点交给新笔记的正文，不还给「添加笔记」按钮。
  const created = useRef(false)
  // 同步的在途标记：建好前再按回车不会用同一个标题再建一条，也不会把详情栏切到第二条。
  const submitting = useRef(false)

  useEffect(() => {
    if (wasAdding.current && !adding && !created.current) button.current?.focus()
    created.current = false
    wasAdding.current = adding
  }, [adding])

  const create = async (): Promise<void> => {
    const trimmed = title.trim()
    if (trimmed === '' || submitting.current) return
    submitting.current = true
    try {
      const note = await controller.api.call('notes.create', { projectId, title: trimmed })
      controller.bump(['notes'])
      created.current = true
      setTitle('')
      setAdding(false)
      onCreated(note)
    } catch (failure: unknown) {
      controller.toastError(failure)
    } finally {
      submitting.current = false
    }
  }

  if (!adding) {
    return (
      <button
        ref={button}
        type="button"
        className="db-task-add"
        data-fk="addNote"
        onClick={() => {
          setAdding(true)
        }}
      >
        <Icon name="plus" />
        <span>{t('note.add')}</span>
      </button>
    )
  }
  return (
    <div className="db-task-add-input">
      <Icon name="note" className="db-note-row-icon" />
      <input
        className="db-input-bare"
        placeholder={t('note.add')}
        aria-label={t('note.newTitle')}
        value={title}
        autoFocus
        onChange={(event) => {
          setTitle(event.target.value)
        }}
        onKeyDown={(event) => {
          if (isComposingKey(event.nativeEvent)) return
          if (event.key === 'Enter') {
            event.preventDefault()
            run(create())
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setTitle('')
            setAdding(false)
          }
        }}
        onBlur={() => {
          if (title.trim() === '') setAdding(false)
        }}
      />
    </div>
  )
}
