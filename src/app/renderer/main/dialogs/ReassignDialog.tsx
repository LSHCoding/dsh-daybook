// 改归属 / 指定归属（需求 R-03、T-04，design-spec 9.4）：先选任务、项目或收件箱；选了任务后，
// 可以再选「该任务的某个会话」或「不关联会话」——改到其他任务时原会话的关联一定解除（R-03）。

import { useCallback, useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import { sessionDurationMs } from '../../../../shared/time-rules.ts'
import type { EntryTarget, EntryView, Id } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { datedRange, targetText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { TargetPicker, type PickerChoice } from '../../ui/TargetPicker.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'

export interface ReassignDialogProps {
  entry: EntryView
  /** 收件箱里叫「指定归属」，其他地方叫「改归属」。 */
  title: string
  onClose: () => void
}

export function ReassignDialog({ entry, title, onClose }: ReassignDialogProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const now = useNow(null)
  const [choice, setChoice] = useState<PickerChoice | null>(null)
  const [sessionId, setSessionId] = useState<Id>('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const taskId = choice?.target.kind === 'task' ? choice.target.id : null
  const detail = useQuery('tasks.detail', taskId === null ? null : { id: taskId }, ['sessions'])

  const save = async (): Promise<void> => {
    if (choice === null || saving) return
    const target: EntryTarget = taskId !== null && sessionId !== '' ? { kind: 'session', id: sessionId } : choice.target
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('entries.reassign', { id: entry.entry.id, target })
      controller.bump(['entries'])
      controller.toast(t('reassign.done'))
      onClose()
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
      setSaving(false)
    }
  }

  return (
    <Modal
      wide
      title={title}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onClose}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            disabled={choice === null || saving}
            onClick={() => {
              run(save())
            }}
          >
            {t('common.save')}
          </button>
        </>
      )}
    >
      <p className="db-entry-quote db-prewrap">{entry.entry.body}</p>
      {choice === null
        ? (
          <>
            <p className="db-field-label">{t('reassign.pickTarget')}</p>
            <TargetPicker
              search={search}
              onChoose={(next) => {
                setChoice(next)
                setSessionId('')
              }}
              onCancel={onClose}
            />
          </>
        )
        : (
          <div className="db-form">
            <div className="db-composer-target">
              <span>{t('reassign.chosen', { target: targetText(locale, choice.target, choice.title, choice.projectName) })}</span>
              <button
                type="button"
                className="db-link"
                onClick={() => {
                  setChoice(null)
                }}
              >
                {t('reassign.back')}
              </button>
            </div>
            {taskId === null
              ? null
              : (
                <fieldset className="db-options">
                  <legend className="db-field-label">{t('reassign.session')}</legend>
                  <label className="db-option">
                    <input
                      type="radio"
                      name="db-reassign-session"
                      checked={sessionId === ''}
                      data-autofocus=""
                      onChange={() => {
                        setSessionId('')
                      }}
                    />
                    <span>{t('reassign.noSession')}</span>
                  </label>
                  {(detail.data?.sessions ?? []).map(session => (
                    <label key={session.id} className="db-option">
                      <input
                        type="radio"
                        name="db-reassign-session"
                        checked={sessionId === session.id}
                        onChange={() => {
                          setSessionId(session.id)
                        }}
                      />
                      <span>
                        {datedRange(session.startedAt, session.endedAt ?? now, tz, today)}
                        {' · '}
                        {formatDuration(locale, sessionDurationMs(session.intervals, now))}
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
          </div>
        )}
      {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
    </Modal>
  )
}
