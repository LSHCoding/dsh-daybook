// 新建项目（需求 T-01；V0.1.2 spec 5.10）：必填只有名称；意图、文件夹、颜色（「自动分配」或 12 色）可选。
// 同名项目允许创建，气泡里写明和已有的项目同名。侧栏 ＋ 菜单、所有项目页、文件夹菜单「在这里新建项目…」都用这一个，folderId 预选文件夹。

import { useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import type { Id } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { SelectButton, type SelectOption } from '../../ui/SelectButton.tsx'
import { useController, useMain, useQuery } from '../hooks.ts'
import { PROJECT_COLOR_KEYS, ProjectColorPicker } from '../ProjectColorPicker.tsx'

const NO_FOLDER = ''

export function ProjectFormDialog({ folderId = null, onClose }: { folderId?: Id | null; onClose: () => void }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const folders = useQuery('projects.listFolders', {}, ['projects'])
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const [name, setName] = useState('')
  const [intent, setIntent] = useState('')
  const [folder, setFolder] = useState<string>(folderId ?? NO_FOLDER)
  const [color, setColor] = useState<number | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // 自动分配照主进程的算法：按已有项目数（含已归档）轮流。
  const autoColor = (projects.data?.length ?? 0) % PROJECT_COLOR_KEYS.length
  const folderOptions: Array<SelectOption<string>> = [
    { value: NO_FOLDER, label: t('projects.folder.none'), icon: 'folder' },
    ...(folders.data ?? []).map(item => ({ value: item.id, label: item.name, icon: 'folder' as const })),
  ]

  const submit = async (): Promise<void> => {
    if (saving) return
    if (name.trim() === '') {
      setNameError(describeError(locale, { code: 'daybook/project/name-required' }))
      return
    }
    setSaving(true)
    setFailure(null)
    try {
      const result = await controller.api.call('projects.create', {
        name: name.trim(),
        intent,
        ...(color === null ? {} : { color }),
        ...(folder === NO_FOLDER ? {} : { folderId: folder }),
      })
      controller.bump(['projects'])
      onClose()
      const text = t(result.duplicateName ? 'projects.np.createdDup' : 'projects.np.created', { name: result.project.name })
      controller.toast(text)
      controller.navigate({ name: 'project', id: result.project.id })
    } catch (error: unknown) {
      setFailure(t('projects.np.failed', { reason: describeError(locale, errorInfoOf(error)) }))
      setSaving(false)
    }
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    run(submit())
  }

  const onIntentKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    run(submit())
  }

  return (
    <Modal
      title={t('project.form.title')}
      onClose={onClose}
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={onClose} />
          <Button type="submit" form="db-project-form" variant="primary" label={t('projects.np.submit')} disabled={saving} />
        </>
      )}
    >
      <form id="db-project-form" className="db-projects-form" onSubmit={onSubmit}>
        <div className="db-field">
          <label className="db-field-label" htmlFor="db-project-name">{t('project.form.name')}</label>
          <input
            id="db-project-name"
            className="db-input"
            value={name}
            placeholder={t('projects.np.namePh')}
            aria-invalid={nameError === null ? undefined : true}
            aria-describedby={nameError === null ? undefined : 'db-project-name-error'}
            spellCheck={false}
            autoComplete="off"
            data-autofocus=""
            onChange={(event) => {
              setName(event.target.value)
              setNameError(null)
            }}
          />
          {nameError === null ? null : <span className="db-field-error" id="db-project-name-error" role="alert">{nameError}</span>}
        </div>
        <div className="db-field">
          <label className="db-field-label" htmlFor="db-project-intent">{t('projects.np.intent')}</label>
          <textarea
            id="db-project-intent"
            className="db-textarea"
            rows={3}
            value={intent}
            placeholder={t('projects.np.intentPh')}
            aria-keyshortcuts={platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'}
            onChange={(event) => {
              setIntent(event.target.value)
            }}
            onKeyDown={onIntentKeyDown}
          />
        </div>
        <div className="db-field">
          <span className="db-field-label">{t('projects.np.folder')}</span>
          <SelectButton
            label={t('projects.np.folder')}
            value={folder}
            options={folderOptions}
            onChange={setFolder}
            className="db-projects-folder-btn"
          />
        </div>
        <ProjectColorPicker
          color={color}
          onChange={setColor}
          automatic
          disabled={saving}
          hint={color === null ? t('projects.np.autoHint', { color: t(PROJECT_COLOR_KEYS[autoColor] ?? 'project.color.0') }) : undefined}
        />
        {failure === null ? null : <p className="db-field-error db-projects-form-err" role="alert">{failure}</p>}
      </form>
    </Modal>
  )
}
