// 改归属 / 指定归属（需求 R-03、T-04，design-spec 9.4；V0.1.2 inbox 组 R1～R15）：先选任务、项目或收件箱；选了任务后，
// 可以再选「该任务的某个会话」或「不关联会话」——改到其他任务时原会话的关联一定解除（R-03）。
// 选的还是记录原来的任务时，entries.reassign 保留原来的会话（领域服务的规则）：这时预选原会话、不给「不关联会话」，
// 对话框里选中的就是保存后的结果。收件箱里可以多条一起指定：逐条保存，有一条失败就停，已成功的照常离开，对话框留着剩下的几条。
// 保存成功的气泡带「撤销」（逐条还原到原来的归属）。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { EntryTarget, EntryView, Id } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass, datedRange, dateTimeLabel, targetText } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { sessionElapsed, sessionRangeEnd } from '../../session-time.ts'
import { Button } from '../../ui/Button.tsx'
import { ChoiceList, type ChoiceItem } from '../../ui/ChoiceList.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { TargetPicker, type PickerChoice } from '../../ui/TargetPicker.tsx'
import { moveEntries, snapshotOf, toastMoved, type EntrySnapshot } from '../entry-actions.ts'
import { EntryMeta } from '../entry-parts.tsx'
import { useController, useMain, useNow, useQuery, useToday } from '../hooks.ts'

export interface ReassignDialogProps {
  entries: readonly EntryView[]
  /** 收件箱里叫「指定归属」，其他地方叫「改归属」；批量时是「指定归属 · N 条记录」。 */
  title: string
  /** 从收件箱打开：选择器不列「收件箱」（选了等于没改）。 */
  fromInbox?: boolean
  onClose: () => void
}

/** 引文：要改归属的记录。一条时是元信息 + 正文（按行截断，截断了才有「展开」），多条时列前 3 条加「还有 N 条」。 */
function Quote({ entries, fromInbox }: { entries: readonly EntryView[]; fromInbox: boolean }): ReactElement | null {
  const t = useT()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const [open, setOpen] = useState(false)
  const [clamped, setClamped] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const one = entries.length === 1 ? entries[0] : undefined

  useLayoutEffect(() => {
    const element = body.current
    if (element === null || open) return
    setClamped(element.scrollHeight > element.clientHeight + 1)
  })

  if (one === undefined) {
    return (
      <ul className="db-inbox-quote db-inbox-quote-list" aria-label={t('reassign.quoteLabel')}>
        {entries.slice(0, 3).map(view => (
          <li key={view.entry.id}>
            <span className="db-inbox-time">{dateTimeLabel(view.entry.recordedAt, tz, today)}</span>
            <span className="db-truncate">{view.entry.body}</span>
          </li>
        ))}
        {entries.length > 3 ? <li className="db-inbox-quote-more">{t('reassign.more', { n: entries.length - 3 })}</li> : null}
      </ul>
    )
  }
  return (
    <div className="db-inbox-quote" data-ai={one.entry.sourceKind === 'user' ? undefined : ''} data-open={open ? '' : undefined}>
      <div className="db-inbox-meta"><EntryMeta view={one} showTarget={!fromInbox} backLabel={undefined} plain /></div>
      <div className="db-inbox-quote-body" ref={body} data-clamp="">{one.entry.body}</div>
      <Button
        size="sm"
        variant="quiet"
        className="db-inbox-quote-toggle"
        hidden={!open && !clamped}
        aria-expanded={open}
        aria-label={open ? t('reassign.quoteLess') : t('reassign.quoteMoreAria')}
        label={open ? t('reassign.quoteLess') : t('reassign.quoteMore')}
        onClick={() => {
          setOpen(value => !value)
        }}
      />
    </div>
  )
}

export function ReassignDialog({ entries, title, fromInbox = false, onClose }: ReassignDialogProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  // 主窗口关闭只是隐藏，对话框可以一直开着：运行中的会话的区间和时长要跟着走。计时器只在对话框打开期间存在。
  const now = useNow(30_000)
  const [pending, setPending] = useState<readonly EntryView[]>(entries)
  // 前几次已经改好的 snapshot：重试成功后气泡的撤销要还原所有已改的条目，不只是最后一次。
  const [doneSnapshots, setDoneSnapshots] = useState<readonly EntrySnapshot[]>([])
  const [choice, setChoice] = useState<PickerChoice | null>(null)
  const [sessionId, setSessionId] = useState<Id>('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const search = useCallback((query: string) => controller.api.call('capture.targets', { query }), [controller])
  const taskId = choice?.target.kind === 'task' ? choice.target.id : null
  const detail = useQuery('tasks.detail', taskId === null ? null : { id: taskId }, ['sessions', 'tasks', 'projects'])
  const one = pending.length === 1 ? pending[0] : undefined
  // 同一个任务里改归属：原来的会话关联保留，「不关联会话」做不到，不提供。
  const keepsSession = one !== undefined && taskId !== null && taskId === one.entry.taskId && one.entry.sessionId !== null
  const formRef = useRef<HTMLDivElement>(null)
  const saveRef = useRef<HTMLButtonElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const focused = useRef(false)
  const sessionsReady = taskId === null || detail.data !== null

  useEffect(() => {
    focused.current = false
  }, [choice])

  useEffect(() => {
    // 选定目标后选择器被拆掉，焦点会落到 body 上，Esc、Tab 都不再经过对话框：放到选中的会话卡片（没有时放到「保存」）。
    // 会话是异步读来的，读到以后再放一次；保存失败时焦点在「重新选择」，不抢。
    if (choice === null || focused.current || !sessionsReady || error !== null) return
    focused.current = true
    const radio = formRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
      ?? formRef.current?.querySelector<HTMLElement>('[role="radio"]')
    ;(radio ?? saveRef.current)?.focus()
  }, [choice, sessionsReady, error])

  const choose = (next: PickerChoice): void => {
    setChoice(next)
    setError(null)
    const sameTask = one !== undefined && next.target.kind === 'task' && next.target.id === one.entry.taskId
    setSessionId(sameTask && one.entry.sessionId !== null ? one.entry.sessionId : '')
  }

  const save = async (): Promise<void> => {
    if (choice === null || saving) return
    const target: EntryTarget = taskId !== null && sessionId !== '' ? { kind: 'session', id: sessionId } : choice.target
    setSaving(true)
    setError(null)
    const result = await moveEntries(controller, pending.map(snapshotOf), target)
    const all = [...doneSnapshots, ...result.done]
    const total = all.length
    if (result.error === null) {
      const name = targetText(locale, choice.target, choice.title, choice.projectName)
      toastMoved(controller, t, total === 1 ? t('reassign.done') : t('reassign.doneN', { n: total, target: name }), all)
      onClose()
      return
    }
    const why = describeError(locale, errorInfoOf(result.error))
    const finished = new Set(result.done.map(item => item.id))
    const rest = pending.filter(view => !finished.has(view.entry.id))
    setDoneSnapshots(all)
    setPending(rest)
    setError(result.done.length > 0
      ? t(rest.length === 1 ? 'reassign.partial1' : 'reassign.partial', { d: total, r: rest.length, why })
      : t('inbox.editFailed', { reason: why }))
    setSaving(false)
    queueMicrotask(() => {
      backRef.current?.focus()
    })
  }

  const free = pending.filter(view => view.entry.sessionId !== null && view.entry.taskId === null)
  // 原来挂在某个任务的会话上、改到别处（不是同一个任务）：这个关联会解除，在第二步说一句（同一个任务时领域服务保留会话）。
  const moving = one !== undefined && one.entry.taskId !== null && one.entry.sessionId !== null && choice !== null
    && !(taskId !== null && taskId === one.entry.taskId)
  const stepLabel = t(fromInbox ? 'reassign.pickTargetNoInbox' : 'reassign.pickTarget')
  const sessions = detail.data?.sessions ?? []
  const noteCounts = new Map<Id, number>()
  for (const view of detail.data?.entries ?? []) {
    const sid = view.entry.sessionId
    if (sid !== null && !pending.some(item => item.entry.id === view.entry.id)) noteCounts.set(sid, (noteCounts.get(sid) ?? 0) + 1)
  }
  const items: Array<ChoiceItem<string>> = [
    ...(keepsSession ? [] : [{ value: '', title: t('reassign.noSession'), sub: t('reassign.noSessionSub') }]),
    ...sessions.map((session) => {
      const count = noteCounts.get(session.id) ?? 0
      const sub = one !== undefined && one.entry.sessionId === session.id
        ? t('reassign.current')
        : session.reconcilePending
          ? t('reassign.reconcile')
          : count === 0 ? undefined : t(count === 1 ? 'reassign.notes1' : 'reassign.notes', { n: count })
      return {
        value: session.id,
        // 待核对的会话写到最后活动时间，和后面的累计时长同一口径：还没确认的空白不显示成会话的一部分（9.7）。
        title: `${datedRange(session.startedAt, sessionRangeEnd(session, now), tz, today)} · ${formatDuration(locale, sessionElapsed(session, now))}`,
        ...(sub === undefined ? {} : { sub, ...(session.reconcilePending ? { warn: true } : {}) }),
      }
    }),
  ]

  return (
    <Modal
      wide
      title={title}
      onClose={onClose}
      className="db-inbox-re-modal"
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={onClose} />
          <Button
            ref={saveRef}
            variant="primary"
            label={t('common.save')}
            disabled={choice === null || saving || pending.length === 0}
            onClick={() => {
              run(save())
            }}
          />
        </>
      )}
    >
      <div className="db-inbox-re">
        <Quote entries={pending} fromInbox={fromInbox} />
        {free.length === 0
          ? null
          : (
            <p className="db-field-hint db-inbox-hint db-inbox-detach">
              <Icon name="info" className="db-icon-12" />
              <span>{pending.length === 1 ? t('reassign.detach') : t(free.length === 1 ? 'reassign.detachN1' : 'reassign.detachN', { k: free.length })}</span>
            </p>
          )}
        {choice === null
          ? (
            <>
              <div className="db-field-label db-inbox-steplabel">{stepLabel}</div>
              <TargetPicker search={search} onChoose={choose} onCancel={onClose} includeInbox={!fromInbox} />
            </>
          )
          : (
            <div className="db-form" ref={formRef}>
              <div className="db-inbox-chosen-row">
                <span className="db-field-label">{t('reassign.target')}</span>
                <div
                  className={`db-inbox-chosen ${colorClass(choice.projectColor ?? null)}`}
                  role="group"
                  aria-label={t('reassign.chosen', { target: targetText(locale, choice.target, choice.title, choice.projectName) })}
                  data-invalid={error === null ? undefined : ''}
                >
                  <Icon name={choice.target.kind === 'task' ? 'task' : choice.target.kind === 'project' ? 'grid' : 'inbox'} />
                  <span className="db-pick-title">{choice.target.kind === 'inbox' ? t('common.inbox') : choice.title}</span>
                  <span className="db-pick-sub">
                    {choice.target.kind === 'task' && choice.projectName !== null ? <span className="db-dot" /> : null}
                    <span>
                      {choice.target.kind === 'inbox'
                        ? t('picker.inboxSub')
                        : choice.target.kind === 'project' ? t('picker.kind.project') : (choice.projectName ?? t('common.noProject'))}
                    </span>
                  </span>
                </div>
                <Button
                  ref={backRef}
                  size="sm"
                  variant="quiet"
                  label={t('reassign.back')}
                  onClick={() => {
                    setChoice(null)
                    setError(null)
                  }}
                />
              </div>
              {moving ? (
                <p className="db-field-hint db-inbox-hint db-inbox-detach">
                  <Icon name="info" className="db-icon-12" />
                  <span>{t('reassign.detachMove')}</span>
                </p>
              ) : null}
              {taskId === null
                ? null
                : sessions.length === 0
                  ? (detail.data === null ? null : <p className="db-field-hint db-inbox-hint">{t('reassign.noSessions')}</p>)
                  : (
                    <div className="db-inbox-sessions">
                      <div className="db-field-label">{t('reassign.session')}</div>
                      {keepsSession ? <p className="db-field-hint db-inbox-hint">{t('reassign.sameTaskHint')}</p> : null}
                      <ChoiceList items={items} value={sessionId} onChange={setSessionId} label={t('reassign.session')} />
                    </div>
                  )}
            </div>
          )}
        {error === null
          ? null
          : (
            <p className="db-field-error db-inbox-err" role="alert">
              <Icon name="warning" className="db-icon-12" />
              <span>{error}</span>
            </p>
          )}
      </div>
    </Modal>
  )
}
