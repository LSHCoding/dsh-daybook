// 「和教练聊」面板（需求 X-01、X-03、5.7、路径 B 4.4，design-spec 10.3；V0.1.2 spec 5.13）：主窗口右侧滑入的抽屉，
// 顺序是 范围 → 开场问题（问题原样发出，写了 /技能名 会触发那个技能，10.2）→ 将发送的材料；底栏左边一行发送目标，右边「取消」「只附加范围」「开始对话」；
// 发送目标不可用时最上面一块说明和办法。
// 发送前先过第一次使用说明（10.11，抽屉里换成说明那一屏，AiNotice）；发送时主进程按当前数据重新收集，排除项按 ID 保留（X-01 边界）。
// 开对话失败时面板保留，写明原因（10.3 第 7 步）：还没绑定会话就失败的不留记录；绑定后第一条消息没发出去的记录保留为
// 「没开成」，在面板里再试一次开成后删掉它（不并排留下两条没开成的）；结果不明的记录保留，提示先在 dsh 中查看。
// 记录留没留下由总控失败后查一次（ConversationStartError.kept）；契约补上之前，重试是按同一范围重新开一段。

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import { materialTypeName } from '../../../../shared/i18n/common.ts'
import type { ConversationMode, ConversationSummary, Id } from '../../../../shared/types.ts'
import { isComposingKey } from '../../appearance.ts'
import { modelName, tokenText } from '../../ai.ts'
import { errorInfoOf, run } from '../../api.ts'
import { colorClass } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { SelectButton } from '../../ui/SelectButton.tsx'
import { TaskCheck } from '../../ui/TaskCheck.tsx'
import { ConversationStartError, type CoachRequest } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useQuery, useRetainedQuery } from '../hooks.ts'
import { AiNotice } from './AiNotice.tsx'
import type { CoachScope } from './conversation-state.ts'
import { MaterialPreviewPanel, PREVIEW_KINDS } from './PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, EMPTY_SELECTION, itemState, selectionOf, type PreviewSelection } from './preview-model.ts'
import { SendTargetLine, SendTargetNotice, useAiAvailability } from './SendTarget.tsx'

type StartMode = Exclude<ConversationMode, 'unscoped'>

/**
 * 查不到这次请求有没有留下记录时（读任务、项目失败），这些错误可能是绑定会话之后才发生的（第一条消息没发出去、
 * 超时、连接断开），记录可能还在，说明到哪里找；其余失败（没建出会话、范围超限、dsh 不在线）不会留下记录。
 */
const MAYBE_KEPT_CODES: ReadonlySet<string> = new Set([
  'daybook/coach/prompt-failed',
  'daybook/conversation/unknown-result',
  'daybook/channel/timeout',
  'daybook/channel/closed',
])

/** 开对话失败：原因，加上这次请求留下的记录（ConversationStartError.kept 的说明）。 */
interface StartFailure {
  error: ErrorInfo
  kept: ConversationSummary | null | undefined
}

/** 面板要取代的「没开成」的记录：bound 表示它已经绑定了 dsh 会话；scope 是它的范围（按它重试要求范围相同）。 */
interface Replaced {
  id: Id
  bound: boolean
  scope: CoachScope
}

function scopeKeyOf(scope: CoachScope): string {
  return scope.kind === 'task' ? `task:${scope.taskId}` : `project:${scope.projectId}`
}


export function CoachPanelHost(): ReactElement | null {
  const request = useMain(state => state.coach)
  // 每次打开（包括换了范围、从对话记录页重试）都是一个新面板：排除项、问题从头开始。
  return request === null ? null : <CoachPanel key={`${scopeKeyOf(request.scope)}|${request.replaces?.id ?? ''}`} request={request} />
}

function CoachPanel({ request }: { request: CoachRequest }): ReactElement {
  const controller = useController()
  const startKeys = useMain(state => state.platform) === 'darwin' ? 'Meta+Enter' : 'Control+Enter'
  const t = useT()
  const locale = useLocale()
  const questionId = useId()
  const questionHintId = useId()
  const scopeOnlyHintId = useId()
  const whyId = useId()
  const [scope, setScope] = useState<CoachScope>(request.scope)
  // 范围一行写的名字（任务名或项目名）：缩小范围后换成选的那个任务。
  const [scopeName, setScopeName] = useState(request.label)
  const [selection, setSelection] = useState<PreviewSelection>(() => ({ ...EMPTY_SELECTION, exclusions: request.exclusions ?? [] }))
  const [question, setQuestion] = useState(request.question ?? '')
  const [busy, setBusy] = useState<StartMode | null>(null)
  // main：材料；notice：第一次使用 AI 的说明（pending 是点的哪个发送按钮，取消后焦点回到它）。
  const [screen, setScreen] = useState<'main' | 'notice'>('main')
  const [pending, setPending] = useState<StartMode | null>(null)
  const [failure, setFailure] = useState<StartFailure | null>(null)
  const questionBox = useRef<HTMLTextAreaElement>(null)
  const startButton = useRef<HTMLButtonElement>(null)
  const scopeOnlyButton = useRef<HTMLButtonElement>(null)
  const refocus = useRef<StartMode | null>(null)
  // 这个面板要取代的「没开成」的记录：对话记录页「重试」时是原来那条；面板里开失败、留下了没开成的记录时换成新留下的那条。
  // 已经绑定了 dsh 会话、范围也没改的，按它重试（retryOf，同一条记录和 dsh 会话）；否则新开一段，开成后删掉它。
  // 放在 ref 里：开对话要等 Host，返回时用的是那一刻的值。
  const replaces = useRef<Replaced | undefined>(
    request.replaces === undefined ? undefined : { ...request.replaces, scope: request.scope },
  )
  // 同步的「正在发送」标记：连点两下时第二下在 state 更新之前就到了，只靠 state 挡不住，会开出两段对话。
  const sending = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const preview = useRetainedQuery(
    'materials.preview',
    { scope, exclusions: [...selection.exclusions], excludeTypes: [...selection.excludeTypes], truncate: selection.truncate },
    PREVIEW_KINDS,
    scopeKeyOf(scope),
  )
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const tasks = useQuery('tasks.list', { includeDone: true, includeArchived: true }, ['tasks', 'projects'])
  const data = preview.data
  // 显示的预览读取时的勾选：新预览还在读或没读到时是上一组，预算状态和条目状态都按它判断（勾选和预览配对）。
  const basis = preview.dataParams === null ? null : selectionOf(preview.dataParams)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  // 只有显示的就是这次勾选的预览时才能发送：新预览还在读（loading）、或读失败了（error，面板留着上一组勾选的预览）时，
  // 面板上的数量、预算和条目状态说的是另一组材料，发送时却按当前勾选重新收集（红线 4：发送前看到的就是要发出的）。
  const canSend = data !== null && !preview.loading && preview.error === null && budget !== null && budgetAllowsSending(budget)
    && availability.kind === 'ready' && busy === null
  const scopeText = data?.scopeLabel ?? request.label
  const label = t('coach.panelTitle', { scope: scopeText })
  const taskRow = scope.kind === 'task' ? tasks.data?.find(item => item.task.id === scope.taskId) : undefined
  const projectId = scope.kind === 'project' ? scope.projectId : (taskRow?.task.projectId ?? null)
  const projectColor = projects.data?.find(project => project.id === projectId)?.color ?? null
  const pc = colorClass(projectColor)

  const close = (): void => {
    controller.closeCoach(request)
  }

  const restore = async (): Promise<void> => {
    try {
      await controller.api.call('materials.restoreExclusions', { scope })
      preview.reload()
      controller.toast(t('preview.restored'))
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  /**
   * 删掉被取代的那条没开成的记录（它没有发出任何材料，也没有建议）：新的一段开成了，或者又留下了一条新的记录。
   * 正在看那条记录的对话记录页跟着换到新的。
   */
  const removeReplaced = async (replaced: Id, next: Id): Promise<void> => {
    try {
      await controller.api.call('conversations.remove', { id: replaced, rejectPending: false })
      controller.bump(['conversations'])
      const page = controller.state.page
      if (page.name === 'conversation' && page.id === replaced) controller.navigate({ name: 'conversation', id: next })
    } catch (failure: unknown) {
      controller.toastError(failure)
    }
  }

  const sendNow = async (mode: StartMode): Promise<void> => {
    // canSend 已经要求发送目标就绪（availability.kind === 'ready'），TypeScript 经这个常量收窄了 availability。
    if (availability.kind !== 'ready') {
      sending.current = false
      return
    }
    const host = availability.host
    setBusy(mode)
    setFailure(null)
    const previous = replaces.current
    const retryOf = previous !== undefined && previous.bound && scopeKeyOf(previous.scope) === scopeKeyOf(scope) ? previous.id : undefined
    try {
      const result = await controller.startConversation({
        scope,
        exclusions: [...selection.exclusions],
        excludeTypes: [...selection.excludeTypes],
        truncate: selection.truncate,
        mode,
        question: question.trim(),
        hostId: host.id,
        ...(retryOf === undefined ? {} : { retryOf }),
      })
      controller.closeCoach(request)
      controller.toast(t('coach.started'), 'info', {
        label: t('coach.switchToDsh'),
        run: () => {
          run(controller.openConversationInDsh(result.conversationId))
        },
      })
      const replaced = replaces.current
      replaces.current = undefined
      // 按原记录重试开成的就是那一条，没有要删的
      if (replaced !== undefined && replaced.id !== result.conversationId) await removeReplaced(replaced.id, result.conversationId)
    } catch (error: unknown) {
      run(controller.refreshStatus())
      // 面板已经关掉（开对话要等 Host 建会话，用户可以先关面板去做别的）时原因只能用提示说明。
      if (!mounted.current) {
        controller.toastError(error)
        return
      }
      const kept = error instanceof ConversationStartError ? error.kept : undefined
      setFailure({ error: errorInfoOf(error), kept })
      setBusy(null)
      // 发送时按当前数据重新收集（X-01 边界）：数据变了导致超出预算时，预览也要按新数据显示超限的处理办法。
      preview.reload()
      if (kept !== null && kept !== undefined) {
        // 这次留下了记录，它取代这个面板之前那条没开成的（重试时的原记录、面板里上一次留下的）。没开成的下次开成后删掉；
        // 结果不明的可能已经在 dsh 里开着，留给用户自己处理，不替换。
        const replaced = replaces.current
        replaces.current = kept.status === 'starting' ? { id: kept.id, bound: kept.dshSessionId !== null, scope } : undefined
        if (replaced !== undefined && replaced.id !== kept.id) await removeReplaced(replaced.id, kept.id)
      }
    } finally {
      sending.current = false
    }
  }

  const start = (mode: StartMode): void => {
    // 说明屏上不再改发送方式：全局 ⌘↩ 监听也会走到这里，不短路的话会把用户点的「只附加范围」换成材料。
    if (screen === 'notice' || !canSend || sending.current) return
    // 第一次使用：抽屉换成说明那一屏，用户点「知道了，继续」才发送，取消则什么都不发、不记偏好。
    if (controller.needsAiNotice()) {
      setPending(mode)
      setScreen('notice')
      return
    }
    sending.current = true
    run(sendNow(mode))
  }

  const leaveNotice = (): void => {
    refocus.current = pending
    setScreen('main')
    setPending(null)
  }

  const acknowledge = async (): Promise<void> => {
    const mode = pending
    if (mode === null || sending.current) return
    sending.current = true
    await controller.acknowledgeAiNotice()
    setScreen('main')
    setPending(null)
    await sendNow(mode)
  }

  // 说明那一屏取消后，焦点回到点过的那个发送按钮。
  useLayoutEffect(() => {
    if (screen !== 'main' || refocus.current === null) return
    const target = refocus.current === 'scope-only' ? scopeOnlyButton.current : startButton.current
    refocus.current = null
    target?.focus()
  }, [screen])

  // ⌘↩ 在抽屉里任何地方都等于「开始对话」（按钮可用时）。
  const startRef = useRef(start)
  useLayoutEffect(() => {
    startRef.current = start
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isComposingKey(event) || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
      event.preventDefault()
      startRef.current('materials')
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // 从项目开的对话超出预算时，「缩小范围」= 改为只看项目里的一个任务（10.1：和教练聊的范围是任务或项目）。
  // 菜单里选中就生效：范围换成这个任务，排除项和截取从头开始（原来的条目 ID 对不上新范围），气泡写清楚。
  const taskItems = data === null || scope.kind !== 'project' ? [] : (data.groups.find(group => group.type === 'task')?.items ?? [])
  const narrow = taskItems.length === 0
    ? undefined
    : (
      <SelectButton
        label={t('coach.pv.narrowToTask')}
        value=""
        placeholder={t('coach.pv.narrowChoose')}
        className="db-coach-narrow"
        options={taskItems.map(item => ({
          value: item.ref.id,
          label: item.label,
          ...(item.archived === true ? { hint: t('projects.archivedBadge') } : {}),
        }))}
        onChange={(taskId) => {
          const picked = taskItems.find(item => item.ref.id === taskId)
          if (picked === undefined) return
          const reset = selection.exclusions.length > 0 || selection.excludeTypes.length > 0 || selection.truncate
          setScope({ kind: 'task', taskId })
          setScopeName(picked.label)
          setSelection(EMPTY_SELECTION)
          controller.toast(t(reset ? 'coach.pv.narrowedReset' : 'coach.pv.narrowed', { t: picked.label }))
          setTimeout(() => {
            questionBox.current?.focus()
          }, 0)
        }}
      />
    )

  // 两个发送按钮为什么不能点（读屏经 aria-describedby 读到；看得见的原因在超限块、发送目标那一行和顶上的说明里）。
  let why = ''
  if (busy !== null) why = t('coach.starting')
  else if (data === null || preview.loading) why = t('coach.why.loading')
  else if (preview.error !== null) why = t('coach.why.loadError')
  else if (budget !== null && !budgetAllowsSending(budget)) why = t('coach.why.over')
  else if (availability.kind === 'no-model') why = t('coach.why.noModel')
  else if (availability.kind === 'target-offline') why = availability.profile === null ? t('ai.noTarget') : t('coach.why.offline', { profile: availability.profile })
  else if (availability.kind === 'no-host') why = availability.connection === 'connecting' ? t('ai.connecting') : t('ai.offline.title')
  const disabledWhy = canSend ? undefined : whyId

  const scopeValue = (
    <span className={`db-coach-scope-val ${pc}`}>
      {scope.kind === 'task'
        ? <TaskCheck status={taskRow?.task.status ?? 'todo'} small readOnly />
        : <span className="db-dot" aria-hidden="true" />}
      <span className="db-truncate" title={scopeName}>{scopeName}</span>
      <span className="db-coach-scope-kind">{t(scope.kind === 'project' ? 'coach.kind.project' : 'coach.kind.task')}</span>
    </span>
  )

  let body: ReactElement
  let footer: ReactElement
  if (screen === 'notice' && availability.kind === 'ready') {
    const mode = pending ?? 'materials'
    const groups = data?.groups ?? []
    const included = (type: (typeof groups)[number]): number => type.items.filter(item => basis !== null && itemState(item, type.type, selection, basis) === 'included').length
    const material = mode === 'scope-only'
      ? t('coach.notice.whatScopeOnly')
      : groups
        .filter(group => group.items.length > 0)
        .map((group) => {
          const count = included(group)
          const excluded = group.items.length - count
          return `${materialTypeName(locale, group.type)} ${count}${excluded > 0 ? t('aiNotice.excludedSuffix', { n: excluded }) : ''}`
        })
        .join(' · ')
    const rows: Array<readonly [string, string]> = [
      [t('aiNotice.scope'), scopeText],
      [t('aiNotice.material'), material],
      [t('aiNotice.question'), question.trim() === '' ? t('coach.notice.noQuestion') : question.trim()],
    ]
    if (mode !== 'scope-only' && data !== null) {
      rows.push([t('aiNotice.estimate'), t('aiNotice.estimateValue', { estimated: tokenText(data.budget.estimated), limit: tokenText(data.budget.limit) })])
    }
    const model = modelName(t, availability.host)
    rows.push([t('aiNotice.target'), `${availability.host.profile} · ${model}`])
    body = <AiNotice rows={rows} profile={availability.host.profile} model={model} />
    footer = (
      <div className="db-coach-foot">
        <div className="db-coach-foot-row">
          <SendTargetLine availability={availability} />
          <span className="db-coach-foot-btns">
            <Button label={t('common.cancel')} onClick={leaveNotice} />
            <Button
              label={t('aiNotice.continue')}
              variant="primary"
              data-autofocus=""
              onClick={() => {
                run(acknowledge())
              }}
            />
          </span>
        </div>
      </div>
    )
  } else {
    body = (
      <>
        <SendTargetNotice availability={availability} />
        <div className="db-coach-form">
          <div className="db-coach-row">
            <span className="db-coach-label">{t('coach.f.scope')}</span>
            <div className="db-coach-row-val">{scopeValue}</div>
          </div>
          <div className="db-coach-row db-coach-row-top">
            <label className="db-coach-label" htmlFor={questionId}>{t('coach.f.question')}</label>
            <div className="db-coach-row-val">
              <textarea
                ref={questionBox}
                id={questionId}
                className="db-textarea db-coach-q"
                rows={3}
                value={question}
                disabled={busy !== null}
                placeholder={t('coach.questionPlaceholder')}
                aria-label={t('coach.question')}
                aria-describedby={questionHintId}
                data-autofocus=""
                onChange={(event) => {
                  setQuestion(event.target.value)
                }}
              />
              <p className="db-field-hint db-coach-q-hint" id={questionHintId}>{t('coach.questionHint')}</p>
            </div>
          </div>
        </div>
        <MaterialPreviewPanel
          preview={data}
          basis={basis}
          loading={preview.loading}
          error={preview.error}
          onReload={preview.reload}
          selection={selection}
          onSelectionChange={setSelection}
          onRestoreRemembered={() => {
            run(restore())
          }}
          narrow={narrow}
          noEntriesNote={t('preview.noEntries.coach')}
          projectClass={pc}
        />
        <p className="db-pv-foot db-coach-scopeonly-hint" id={scopeOnlyHintId}>{t('coach.scopeOnlyHint')}</p>
      </>
    )
    footer = (
      <div className="db-coach-foot">
        {failure === null
          ? null
          : (
            <div className="db-coach-fail">
              <ErrorText error={failure.error} onBeforeAction={close} />
              <KeptNote failure={failure} />
            </div>
          )}
        <div className="db-coach-foot-row">
          {busy === null
            ? <SendTargetLine availability={availability} />
            : (
              <span className="db-coach-busy" role="status">
                <span className="db-coach-spin" aria-hidden="true" />
                {t('coach.starting')}
              </span>
            )}
          <span className="db-live-region" id={whyId}>{canSend ? '' : why}</span>
          <span className="db-coach-foot-btns">
            {/* 开对话期间关掉面板不会取消请求（Host 那边已经在建会话），按钮写「关闭」而不是「取消」。 */}
            <Button label={busy === null ? t('common.cancel') : t('common.close')} onClick={close} />
            <Button
              ref={scopeOnlyButton}
              label={t('coach.scopeOnly')}
              disabled={!canSend}
              tip={t('coach.scopeOnlyHint')}
              aria-describedby={[scopeOnlyHintId, disabledWhy].filter(id => id !== undefined).join(' ')}
              onClick={() => {
                start('scope-only')
              }}
            />
            <Button
              ref={startButton}
              label={t('coach.start')}
              variant="primary"
              disabled={!canSend}
              keys={startKeys}
              aria-describedby={disabledWhy}
              onClick={() => {
                start('materials')
              }}
            />
          </span>
        </div>
      </div>
    )
  }

  return (
    <Modal
      drawer
      closeButton
      closeOnBackdrop={false}
      title={t('coach.title')}
      ariaLabel={label}
      // Esc：说明那一屏先回到材料，再按一次才关抽屉。
      onClose={screen === 'notice' ? leaveNotice : close}
      footer={footer}
    >
      {body}
    </Modal>
  )
}

/**
 * 开对话失败后记录留没留下（10.3 第 7 步）：没开成的说明它在相关对话里、再试一次开成后会替换它；结果不明的提示先在 dsh 里查看
 * （材料可能已经发出），并给出「在 dsh 里查看」；没留下的不提记录；查不到时按错误码说明可能的情况。
 */
function KeptNote({ failure }: { failure: StartFailure }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const { kept } = failure
  if (kept === undefined) return MAYBE_KEPT_CODES.has(failure.error.code) ? <p className="db-coach-fail-note">{t('coach.maybeKept')}</p> : null
  if (kept === null) return null
  if (kept.status === 'unknown') {
    return (
      <Notice
        tone="warn"
        role="note"
        action={(
          <Button
            size="sm"
            label={t('coach.viewInDsh')}
            onClick={() => {
              run(controller.openConversationInDsh(kept.id, kept))
            }}
          />
        )}
      >
        {t('coach.keptUnknown')}
      </Notice>
    )
  }
  return <p className="db-coach-fail-note">{t('coach.keptFailed')}</p>
}
