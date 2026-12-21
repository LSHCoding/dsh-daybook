// 项目笔记的详情（V0.1.5）：宽窗口画在项目页的详情栏里（NotePane），紧凑档用和任务 Sheet 同样的外框（NoteSheet，Modal hideHeader）。
// 标题就地改（回车或失焦保存，空标题不存、原地说明），正文是大的 Markdown 编辑框，和任务说明同一套自动保存（autosave.tsx）。
// 所在项目归档后只读：标题是纯文字，正文按格式显示，不能删除（主进程也会拒绝写入）。删除先确认，说明删了不能恢复。

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { Note } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { dateTimeLabel } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownEditor } from '../../ui/MarkdownEditor.tsx'
import { MarkdownView } from '../../ui/MarkdownView.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { SaveStatus, useAutosave } from '../autosave.tsx'
import type { ProjectPane } from '../controller.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'

/** 详情栏里的笔记。 */
export function NotePane({ pane, onClose }: { pane: ProjectPane; onClose: () => void }): ReactElement {
  return (
    <div className="db-pane-content">
      <NoteDetailContent id={pane.id} focusBody={pane.created === true} onClose={onClose} />
    </div>
  )
}

/** 紧凑档：和任务 Sheet 同样的外框。 */
export function NoteSheet({ pane }: { pane: ProjectPane }): ReactElement {
  const controller = useController()
  const t = useT()
  const close = (): void => {
    controller.closeProjectPane(pane.id)
  }
  return (
    <Modal title={t('note.details')} hideHeader className="db-note-dialog" onClose={close}>
      <NoteDetailContent id={pane.id} focusBody={pane.created === true} onClose={close} />
    </Modal>
  )
}

function NoteDetailContent({ id, focusBody, onClose }: { id: string; focusBody: boolean; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const query = useQuery('notes.get', { id }, ['notes'])
  // 项目的归档状态会变（在项目页的 ⋯ 里归档），跟着项目数据一起读；归档的项目也要列出来。
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const note = query.data
  const project = note === null ? undefined : (projects.data ?? []).find(item => item.id === note.projectId)
  const readOnly = project !== undefined && project.archivedAt !== null
  const gone = query.error?.code === 'daybook/not-found'
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  })

  useEffect(() => {
    // 别处删掉了（或者删掉后数据刷新先到）：不留一个读不到的栏。
    if (gone) close.current()
  }, [gone])

  const remove = async (target: Note): Promise<void> => {
    const choice = await controller.confirm({
      title: t('note.delete.title'),
      quote: target.title,
      message: t('note.delete.message'),
      buttons: [
        { id: 'cancel', label: t('common.cancel') },
        { id: 'delete', label: t('note.delete.confirm'), tone: 'danger' },
      ],
      defaultButton: 'cancel',
      cancelButton: 'cancel',
    })
    if (choice !== 'delete') return
    try {
      await controller.api.call('notes.remove', { id: target.id })
      // 先关栏再刷新：留着的话会重读这条笔记，读到「不存在」。
      close.current()
      controller.bump(['notes'])
      controller.toast(t('note.deleted'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const closeButton = <Button iconOnly icon="close" label={t('common.close')} tip={`${t('common.close')} Esc`} keys="Escape" onClick={onClose} />

  if (note === null) {
    return (
      <>
        <header className="db-sheet-head db-drag">
          <div className="db-sheet-actions">{closeButton}</div>
        </header>
        <div className="db-sheet-body">
          {query.error === null
            ? <p className="db-field-hint">{t('common.loading')}</p>
            : <p className="db-field-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, query.error) })}</p>}
        </div>
      </>
    )
  }

  return (
    <>
      <header className="db-sheet-head db-drag">
        <span className="db-note-crumb">
          <Icon name="note" className="db-icon-12" />
          <span>{t('note.details')}</span>
        </span>
        <div className="db-sheet-actions">
          {readOnly
            ? null
            : (
              <Button
                iconOnly
                icon="trash"
                label={t('note.delete')}
                onClick={() => {
                  run(remove(note))
                }}
              />
            )}
          {closeButton}
        </div>
      </header>
      <div className="db-sheet-body db-note-sheet-body">
        {readOnly
          ? (
            <div className="db-archived-bar" role="note" style={{ margin: '4px 0 16px' }}>
              <Icon name="archive" />
              <span>{t('note.archivedNotice')}</span>
            </div>
          )
          : null}
        {readOnly ? <h2 className="db-sheet-title">{note.title}</h2> : <NoteTitle note={note} />}
        <p className="db-note-meta">{t('note.updatedAt', { time: dateTimeLabel(note.updatedAt, tz, today) })}</p>
        {readOnly
          ? (note.body === '' ? null : <MarkdownView className="db-note-text" text={note.body} />)
          : <NoteBody key={note.id} note={note} autoFocus={focusBody} />}
      </div>
    </>
  )
}

/** 标题：一直是输入框，回车或失焦保存；Esc 先撤回没保存的修改，没有修改时交给外层（关闭栏或 Sheet）。 */
function NoteTitle({ note }: { note: Note }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const [value, setValue] = useState(note.title)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  // 卸载时读最新的输入和最后发出去的标题。sent 防止失焦已经存过、卸载又发一次。
  const latest = useRef<{ value: string; note: Note; sent: string | null }>({ value, note, sent: null })
  useLayoutEffect(() => {
    latest.current.value = value
    latest.current.note = note
  })

  useEffect(() => {
    // 数据里的标题变了（保存后刷新）而用户没在改：跟上。
    if (document.activeElement !== input.current) setValue(note.title)
  }, [note.title])

  useEffect(() => () => {
    // 焦点还在标题框里就靠快捷键换了页（侧栏快捷键、⌘[ 返回、Host 的 ui.navigate）：输入框直接被移除，
    // React 在 commit 期间不分发被移除元素的 blur（原生 blur 会触发，但 onBlur 收不到），没按回车的修改会悄悄丢掉。卸载时补存一次（正文有同样的补存，见 autosave.tsx）。
    const { value: current, note: target, sent } = latest.current
    const title = current.trim()
    if (title === '' || title === target.title || title === sent) return
    controller.api.call('notes.update', { id: target.id, title }).then(
      () => {
        controller.bump(['notes'])
      },
      (failure: unknown) => {
        // 笔记已被删掉（用户确认删除的）就不提示了。
        if (!isErrorCode(failure, 'daybook/not-found')) controller.toastError(failure)
      },
    )
    // 只在卸载时：读的都是 ref，controller 不会变。
  }, [])

  const save = async (): Promise<void> => {
    const title = value.trim()
    if (title === '') {
      setError(describeError(locale, { code: 'daybook/note/title-required' }))
      return
    }
    if (title === note.title) {
      setValue(title)
      return
    }
    latest.current.sent = title
    try {
      await controller.api.call('notes.update', { id: note.id, title })
      controller.bump(['notes'])
      setValue(title)
    } catch (failure: unknown) {
      // 没存上：卸载时还要再试。
      latest.current.sent = null
      setError(describeError(locale, errorInfoOf(failure)))
    }
  }
  // 改着标题就退出、重启：主进程收尾时 MainController 调登记的补存，没按回车的标题照样存上（审查 #8）。
  const latestSave = useRef(save)
  useLayoutEffect(() => {
    latestSave.current = save
  })
  useEffect(() => controller.registerFlush(async () => {
    await latestSave.current()
  }), [])

  return (
    <div className="db-note-title">
      <h2>
        <input
          ref={input}
          className="db-input-bare db-sheet-title-input"
          aria-label={t('note.title')}
          aria-invalid={error !== null}
          value={value}
          onChange={(event) => {
            setValue(event.target.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return
            if (event.key === 'Enter') {
              event.preventDefault()
              run(save())
            } else if (event.key === 'Escape' && value !== note.title) {
              event.preventDefault()
              event.stopPropagation()
              setValue(note.title)
              setError(null)
            }
          }}
          onBlur={() => {
            run(save())
          }}
        />
      </h2>
      {error === null ? null : <p className="db-field-error" role="alert">{error}</p>}
    </div>
  )
}

/** 正文：大的 Markdown 编辑框，自动保存。刚建好的笔记打开时直接聚焦在这里。 */
function NoteBody({ note, autoFocus }: { note: Note; autoFocus: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const { id } = note
  const autosave = useAutosave(`note:${id}:body`, note.body, async (body) => {
    await controller.api.call('notes.update', { id, body })
    controller.bump(['notes'])
  })
  return (
    <div className="db-note-text" {...autosave.compositionProps}>
      <MarkdownEditor
        className="db-note-editor"
        ariaLabel={t('note.body')}
        placeholder={t('note.bodyPlaceholder')}
        value={autosave.text}
        platform={platform}
        autoFocus={autoFocus}
        onChange={autosave.change}
        onBlur={autosave.flush}
      />
      <SaveStatus status={autosave.status} onRetry={autosave.flush} />
    </div>
  )
}
