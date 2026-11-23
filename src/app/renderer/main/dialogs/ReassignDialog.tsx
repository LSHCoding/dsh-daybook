// 改归属 / 指定归属（需求 R-03、T-04，design-spec 9.4）：先选任务、项目或收件箱；选了任务后，
// 可以再选「该任务的某个会话」或「不关联会话」——改到其他任务时原会话的关联一定解除（R-03）。
// 选的还是记录原来的任务时，entries.reassign 保留原来的会话（领域服务的规则）：这时预选原会话、不给「不关联会话」，
// 对话框里选中的就是保存后的结果。

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { EntryTarget, EntryView, Id } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { datedRange, targetText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed, sessionRangeEnd } from '../../session-time.ts'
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
  // 主窗口关闭只是隐藏，对话框可以一直开着：运行中的会话的区间和时长要跟着走。计时器只在对话框打开期间存在。
  const now = useNow(30_000)
  const [choice, setChoice] = useState<PickerChoice | null>(null)
  const [sessionId, setSessionId] = useState<Id>('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const taskId = choice?.target.kind === 'task' ? choice.target.id : null
  const detail = useQuery('tasks.detail', taskId === null ? null : { id: taskId }, ['sessions'])
  // 同一个任务里改归属：原来的会话关联保留，「不关联会话」做不到，不提供。
  const keepsSession = taskId !== null && taskId === entry.entry.taskId && entry.entry.sessionId !== null
  const formRef = useRef<HTMLDivElement>(null)
  const saveRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    // 选定目标后选择器被拆掉，焦点会落到 body 上，Esc、Tab 都不再经过对话框：放到选中的会话选项（没有时放到「保存」）。
    if (choice === null) return
    const form = formRef.current
    const radio = form?.querySelector<HTMLInputElement>('input[type="radio"]:checked') ?? form?.querySelector<HTMLInputElement>('input[type="radio"]')
    ;(radio ?? saveRef.current)?.focus()
  }, [choice])

  const choose = (next: PickerChoice): void => {
    setChoice(next)
    const sameTask = next.target.kind === 'task' && next.target.id === entry.entry.taskId
    setSessionId(sameTask && entry.entry.sessionId !== null ? entry.entry.sessionId : '')
  }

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
            ref={saveRef}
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
            <TargetPicker search={search} onChoose={choose} onCancel={onClose} />
          </>
        )
        : (
          <div className="db-form" ref={formRef}>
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
                  {keepsSession
                    ? <p className="db-field-hint">{t('reassign.sameTaskHint')}</p>
                    : (
                      <label className="db-option">
                        <input
                          type="radio"
                          name="db-reassign-session"
                          checked={sessionId === ''}
                          onChange={() => {
                            setSessionId('')
                          }}
                        />
                        <span>{t('reassign.noSession')}</span>
                      </label>
                    )}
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
                        {/* 待核对的会话写到最后活动时间，和后面的累计时长同一口径：还没确认的空白不显示成会话的一部分（9.7） */}
                        {datedRange(session.startedAt, sessionRangeEnd(session, now), tz, today)}
                        {' · '}
                        {formatDuration(locale, sessionElapsed(session, now))}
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
