// 「记一条」对话框（需求 R-03、S-02 的 ⌘⇧N、R-01 结束会话后的提示；V0.1.2 inbox 组 C1～C19）：归属就是所在页面，可以改；
// ⌘↩ 保存（组字中不处理），空内容提示「内容为空」，失败时保留输入并说明原因（N-02）。
// 正文是 Markdown 编辑框（V0.1.5，ui/MarkdownEditor.tsx）：实时预览、#标签，保存的是原文。
// 保存带幂等键：同一次打开里重试用同一个键，重复点保存不会产生重复记录。
// 底栏「保存到」+ 保存位置按钮（和快速记录小窗同一个外形）；能改时按钮开锚定在它下面的选择器（⌘K），不能改时按钮是纯展示。

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { sessionName } from '../../../../shared/i18n/common.ts'
import type { EntryTarget } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, randomId, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { datedRange, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, matchesShortcut } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownEditor, type MarkdownEditorHandle } from '../../ui/MarkdownEditor.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { TargetButton, type TargetMark, type TargetSuffix } from '../../ui/TargetButton.tsx'
import { TargetPicker, type LiveSessionOption, type PickerChoice } from '../../ui/TargetPicker.tsx'
import type { ComposerRequest } from '../controller.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'

export function ComposerHost(): ReactElement | null {
  const composer = useMain(state => state.composer)
  return composer === null ? null : <ComposerDialog request={composer} />
}

/** 保存位置按钮上显示的东西。 */
interface Shown {
  mark: TargetMark
  name: string
  color: number | null
  suffix?: TargetSuffix
  aria: string
}

function ComposerDialog({ request }: { request: ComposerRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const tz = useMain(state => state.tz)
  const current = useMain(state => state.current)
  const today = useToday()
  const [text, setText] = useState('')
  const [target, setTarget] = useState<EntryTarget>(request.target)
  const [picked, setPicked] = useState<Shown | null>(null)
  const [picking, setPicking] = useState(false)
  const [message, setMessage] = useState<ErrorInfo | 'empty' | null>(null)
  const [saving, setSaving] = useState(false)
  // 归属失效（目标在输入期间被归档）后放开选择器：只读的归属（结束会话后的提示、任务页的记录入口）不放开就存不下这段文字。
  // 用状态记着，选了新归属、错误提示清掉以后选择器仍留着，还能再改。
  const [unlocked, setUnlocked] = useState(false)
  const changeable = request.allowChange || unlocked
  const requestId = useRef(randomId())
  const textRef = useRef<MarkdownEditorHandle>(null)
  const targetRef = useRef<HTMLButtonElement>(null)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const afterEnd = request.title !== undefined

  // 初始归属的显示信息：项目色、会话的时段和状态要读一次（读不到就先显示传进来的名字）。
  const initial = request.target
  const project = useQuery('projects.list', initial.kind === 'project' ? {} : null, ['projects'])
  const task = useQuery('tasks.detail', initial.kind === 'task' ? { id: initial.id } : null, ['tasks', 'projects'])
  const sessionDetail = useQuery('sessions.detail', initial.kind === 'session' ? { id: initial.id } : null, ['sessions', 'entries', 'tasks', 'projects'])

  const initialShown = (): Shown => {
    if (initial.kind === 'inbox') return { mark: 'inbox', name: t('common.inbox'), color: null, aria: t('common.inbox') }
    if (initial.kind === 'project') {
      const found = project.data?.find(item => item.id === initial.id)
      return { mark: 'dot', name: request.label, color: found?.color ?? null, aria: request.label }
    }
    if (initial.kind === 'task') {
      // 名称只写任务名，读屏名带上项目（「项目 / 任务」）。
      // 任务标题里可以有「 / 」，所以以读到的任务为准；读到之前才从「项目 / 任务」里切。
      const name = task.data?.item.task.title ?? request.label.split(' / ').at(-1) ?? request.label
      return { mark: 'dot', name, color: task.data?.item.projectColor ?? null, aria: request.label }
    }
    const detail = sessionDetail.data
    if (detail === null) return { mark: 'ring', name: request.label, color: null, aria: request.label }
    const { session } = detail
    const name = sessionName(locale, detail.taskTitle, session.focusTitle)
    const live = session.endedAt === null
    let suffix: TargetSuffix
    let state: string
    if (live) {
      state = session.reconcilePending ? t('composer.reconcile') : name
      suffix = session.reconcilePending ? { kind: 'text', text: t('composer.reconcile'), tone: 'orange' } : { kind: 'timer' }
    } else {
      const end = session.endedAt ?? session.startedAt
      const range = afterEnd ? timeRange(session.startedAt, end, tz) : datedRange(session.startedAt, end, tz, today)
      state = afterEnd ? t('composer.justEnded', { range }) : t('composer.range', { range })
      suffix = { kind: 'text', text: state }
    }
    return {
      mark: detail.taskTitle === null ? 'ring' : 'dot',
      name,
      color: null,
      suffix,
      aria: live ? name : `${name} · ${state}`,
    }
  }
  const shown = picked ?? initialShown()

  // 有进行中的会话时，选择器第一行是这个会话（⇧⌘N 能改归属时，和快速记录小窗一样）。
  const canLive = request.allowChange && !afterEnd && current !== null && !current.session.reconcilePending
  const liveSession: LiveSessionOption | undefined = canLive
    ? {
      id: current.session.id,
      title: sessionName(locale, current.taskTitle, current.session.focusTitle),
      projectName: current.projectName,
      projectColor: null,
      paused: current.session.status === 'paused',
      taskId: current.session.taskId,
    }
    : undefined

  /**
   * 关掉选择器、回到输入区。焦点要显式放回：选择器的搜索框一拆，焦点就落到 body 上，对话框收不到按键，
   * ⌘↩ 保存不了、Esc 也关不掉，读屏也什么都不念（N-08）。输入区一直在，可以直接聚焦，光标放末尾。
   */
  const closePicker = useCallback((): void => {
    setPicking(false)
    textRef.current?.focusEnd()
  }, [])

  const save = async (): Promise<void> => {
    if (saving) return
    if (text.trim() === '') {
      // 结束专注后的提示：专注已经存好，没写想法也能点「保存」，直接关掉，不存空的
      if (afterEnd) {
        controller.closeComposer()
        return
      }
      setMessage('empty')
      textRef.current?.focus()
      return
    }
    setSaving(true)
    setMessage(null)
    try {
      await controller.api.call('entries.create', { body: text, target, clientRequestId: requestId.current })
      controller.bump(['entries'])
      controller.closeComposer()
      controller.toast(t('entry.saved'))
    } catch (error: unknown) {
      // 同一个幂等键带着不同的内容再来：换一个新键，保留输入让用户再保存一次（design-spec 7.6）。
      if (isErrorCode(error, 'daybook/entry/request-reused')) requestId.current = randomId()
      if (isErrorCode(error, 'daybook/entry/target-invalid')) setUnlocked(true)
      setMessage(errorInfoOf(error))
      setSaving(false)
    }
  }

  const choose = (choice: PickerChoice): void => {
    setTarget(choice.target)
    setPicked({
      mark: choice.target.kind === 'inbox' ? 'inbox' : choice.target.kind === 'session' && !choice.live ? 'ring' : choice.target.kind !== 'task' && choice.target.kind !== 'project' && choice.projectName === null ? 'ring' : 'dot',
      name: choice.target.kind === 'inbox' ? t('common.inbox') : choice.title,
      color: choice.projectColor ?? null,
      ...(choice.live === true ? { suffix: { kind: 'timer' } as const } : {}),
      aria: choice.projectName !== null && choice.target.kind === 'task' ? `${choice.projectName} / ${choice.title}` : choice.target.kind === 'inbox' ? t('common.inbox') : choice.title,
    })
    // 换了归属就是另一次保存：换新的幂等键，免得被当成同键不同内容。
    requestId.current = randomId()
    setMessage(null)
    closePicker()
  }

  // ⌘↩ 在对话框任何位置都保存（选择器开着时由选择器的回车只选定当前项）；⌘K 开 / 关选择器。组字中不处理。
  const latest = useRef({ save, platform, picking })
  useEffect(() => {
    latest.current = { save, platform, picking }
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isComposingKey(event)) return
      const { save: doSave, platform: os } = latest.current
      if (matchesShortcut(event, CAPTURE_SHORTCUTS.save, os)) {
        event.preventDefault()
        run(doSave())
      } else if (changeable && matchesShortcut(event, CAPTURE_SHORTCUTS.picker, os)) {
        event.preventDefault()
        if (latest.current.picking) closePicker()
        else setPicking(true)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [changeable, closePicker])

  const saveKey = formatShortcut(CAPTURE_SHORTCUTS.save, platform)
  const pickKey = formatShortcut(CAPTURE_SHORTCUTS.picker, platform)
  const ariaSave = platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'
  const ariaPick = platform === 'darwin' ? 'Meta+K' : 'Control+K'
  const action = message === null || message === 'empty' ? undefined : controller.errorAction(message)
  const errorText = message === null
    ? null
    : message === 'empty'
      ? t('composer.empty')
      : t('capture.failed', { reason: describeError(locale, message) })

  return (
    <Modal
      title={request.title ?? t('composer.title')}
      onClose={() => {
        controller.closeComposer()
      }}
      wide
      className="db-inbox-compose-modal"
      footer={(
        <>
          <span className="db-capture-label">{t('composer.saveToLabel')}</span>
          {changeable
            ? (
              <Popover
                open={picking}
                onClose={closePicker}
                label={t('picker.label')}
                className="db-inbox-pickpop"
                anchorRect={() => targetRef.current?.getBoundingClientRect() ?? null}
                trigger={(
                  <TargetButton
                    ref={targetRef}
                    {...shown}
                    ariaTarget={shown.aria}
                    expanded={picking}
                    invalid={message !== null && message !== 'empty' && message.code === 'daybook/entry/target-invalid'}
                    tip={`${t('composer.changeTip')}  ${pickKey}`}
                    keys={ariaPick}
                    onClick={() => {
                      if (picking) closePicker()
                      else setPicking(true)
                    }}
                  />
                )}
              >
                <TargetPicker search={search} onChoose={choose} onCancel={closePicker} liveSession={liveSession} />
              </Popover>
            )
            : <TargetButton {...shown} ariaTarget={shown.aria} readOnly />}
          <span className="db-spacer" />
          {afterEnd
            ? null
            : (
              <Button
                label={t('common.cancel')}
                onClick={() => {
                  controller.closeComposer()
                }}
              />
            )}
          <Button
            variant="primary"
            label={t('common.save')}
            keys={ariaSave}
            tip={`${t('common.save')}  ${saveKey}`}
            disabled={saving}
            onClick={() => {
              run(save())
            }}
          />
        </>
      )}
    >
      <div className="db-inbox-composer">
        <div className="db-inbox-textwrap">
          <MarkdownEditor
            ref={textRef}
            className="db-mde-box db-inbox-text"
            ariaLabel={t('composer.title')}
            value={text}
            platform={platform}
            maxLines={10}
            attributes={{
              'aria-keyshortcuts': changeable ? `${ariaSave} ${ariaPick}` : ariaSave,
              ...(message === null ? {} : { 'aria-invalid': 'true', 'aria-describedby': 'db-composer-error' }),
              // 对话框打开时聚焦这里（Modal 找 data-autofocus）。
              'data-autofocus': '',
            }}
            onChange={(next) => {
              setText(next)
              if (message !== null) setMessage(null)
            }}
          />
          {text === ''
            ? (
              <div className="db-inbox-ph" aria-hidden="true">
                {t('composer.ph')}
                <small>{t(changeable ? 'composer.keys' : 'composer.keysLocked', { save: saveKey, pick: pickKey })}</small>
              </div>
            )
            : null}
        </div>
        {errorText === null
          ? null
          : (
            <p className="db-field-error db-inbox-err" id="db-composer-error" role="alert">
              <Icon name="warning" className="db-icon-12" />
              <span>
                {errorText}
                {action === undefined
                  ? null
                  : (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="db-btn db-btn-quiet db-btn-sm"
                        onClick={() => {
                          controller.closeComposer()
                          action.run()
                        }}
                      >
                        {action.label}
                      </button>
                    </>
                  )}
              </span>
            </p>
          )}
      </div>
    </Modal>
  )
}
