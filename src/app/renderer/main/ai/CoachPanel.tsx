// 「和教练聊」面板（需求 X-01、X-03、5.7、路径 B 4.4，design-spec 10.3）：主窗口右侧滑入的范围与材料预览，
// 下面是开场问题（问题原样发出，写了 /技能名 会触发那个技能，10.2）、发送目标行和「只附加范围」「开始对话」。
// 发送前先过第一次使用说明（10.11）；发送时主进程按当前数据重新收集，排除项按 ID 保留（X-01 边界）。
// 开对话失败时面板保留，写明原因（10.3 第 7 步）：还没绑定会话就失败的不留记录；绑定后第一条消息没发出去的记录保留为
// 「没开成」，在面板里再试一次开成后删掉它（不并排留下两条没开成的）；结果不明的记录保留，提示先在 dsh 中查看。
// 记录留没留下由总控失败后查一次（ConversationStartError.kept）；契约补上之前，重试是按同一范围重新开一段。

import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import type { ErrorInfo } from '../../../../shared/errors.ts'
import type { ConversationMode, ConversationSummary, Id } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { ConversationStartError, type CoachRequest } from '../controller.ts'
import { ErrorText } from '../ErrorText.tsx'
import { useController, useMain, useRetainedQuery } from '../hooks.ts'
import type { CoachScope } from './conversation-state.ts'
import { MaterialPreviewPanel, PREVIEW_KINDS } from './PreviewPanel.tsx'
import { budgetAllowsSending, budgetState, EMPTY_SELECTION, selectionOf, type PreviewSelection } from './preview-model.ts'
import { SendTargetLine, useAiAvailability } from './SendTarget.tsx'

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
  const t = useT()
  const questionId = useId()
  const questionHintId = useId()
  const [scope, setScope] = useState<CoachScope>(request.scope)
  const [selection, setSelection] = useState<PreviewSelection>(() => ({ ...EMPTY_SELECTION, exclusions: request.exclusions ?? [] }))
  const [question, setQuestion] = useState(request.question ?? '')
  const [busy, setBusy] = useState<StartMode | null>(null)
  const [failure, setFailure] = useState<StartFailure | null>(null)
  // 这个面板要取代的「没开成」的记录：对话记录页「重试」时是原来那条；面板里开失败、留下了没开成的记录时换成新留下的那条。
  // 已经绑定了 dsh 会话、范围也没改的，按它重试（retryOf，同一条记录和 dsh 会话）；否则新开一段，开成后删掉它。
  // 放在 ref 里：开对话要等 Host，返回时用的是那一刻的值。
  const replaces = useRef<Replaced | undefined>(
    request.replaces === undefined ? undefined : { ...request.replaces, scope: request.scope },
  )
  // 同步的「正在发送」标记：busy 要等第一次使用说明关掉后才设，连点两下时第二下在那之前就到了，只靠 state 挡不住，会开出两段对话。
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
  const data = preview.data
  // 显示的预览读取时的勾选：新预览还在读或没读到时是上一组，预算状态和条目状态都按它判断（勾选和预览配对）。
  const basis = preview.dataParams === null ? null : selectionOf(preview.dataParams)
  const availability = useAiAvailability()
  const budget = data === null || basis === null ? null : budgetState(data, basis)
  // 只有显示的就是这次勾选的预览时才能发送：新预览还在读（loading）、或读失败了（error，面板留着上一组勾选的预览）时，
  // 面板上的数量、预算和条目状态说的是另一组材料，发送时却按当前勾选重新收集（红线 4：发送前看到的就是要发出的）。
  const canSend = data !== null && !preview.loading && preview.error === null && budget !== null && budgetAllowsSending(budget)
    && availability.kind === 'ready' && busy === null
  const title = t('coach.panelTitle', { scope: data?.scopeLabel ?? request.label })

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

  const start = async (mode: StartMode): Promise<void> => {
    // canSend 已经要求发送目标就绪（availability.kind === 'ready'），TypeScript 经这个常量收窄了 availability。
    if (!canSend || sending.current) return
    sending.current = true
    const host = availability.host
    if (!(await controller.ensureAiNotice(host))) {
      sending.current = false
      return
    }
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

  // 从项目开的对话超出预算时，「缩小范围」= 改为只看项目里的一个任务（10.1：和教练聊的范围是任务或项目）。
  const taskItems = data === null || scope.kind !== 'project' ? [] : (data.groups.find(group => group.type === 'task')?.items ?? [])
  const narrow = taskItems.length === 0
    ? undefined
    : (
      <NarrowToTask
        tasks={taskItems.map(item => ({ id: item.ref.id, title: item.label }))}
        onNarrow={(taskId) => {
          setScope({ kind: 'task', taskId })
          setSelection(EMPTY_SELECTION)
        }}
      />
    )

  return (
    <Modal
      drawer
      title={title}
      onClose={close}
      footer={(
        <>
          {busy === null ? null : <span className="db-modal-hint" role="status">{t('coach.starting')}</span>}
          {/* 开对话期间关掉面板不会取消请求（Host 那边已经在建会话），按钮写「关闭」而不是「取消」。 */}
          <button type="button" className="db-button" onClick={close}>{busy === null ? t('common.cancel') : t('common.close')}</button>
          <button
            type="button"
            className="db-button"
            disabled={!canSend}
            onClick={() => {
              run(start('scope-only'))
            }}
          >
            {t('coach.scopeOnly')}
          </button>
          <button
            type="button"
            className="db-button db-button-primary"
            disabled={!canSend}
            onClick={() => {
              run(start('materials'))
            }}
          >
            {t('coach.start')}
          </button>
        </>
      )}
    >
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
      />
      <div className="db-field">
        <label className="db-field-label" htmlFor={questionId}>{t('coach.question')}</label>
        <textarea
          id={questionId}
          className="db-textarea"
          rows={3}
          value={question}
          placeholder={t('coach.questionPlaceholder')}
          aria-describedby={questionHintId}
          onChange={(event) => {
            setQuestion(event.target.value)
          }}
        />
        <p className="db-field-hint" id={questionHintId}>{t('coach.questionHint')}</p>
      </div>
      <p className="db-field-hint">{t('coach.scopeOnlyHint')}</p>
      <SendTargetLine availability={availability} />
      {failure === null
        ? null
        : (
          <>
            <ErrorText error={failure.error} onBeforeAction={close} />
            <KeptNote failure={failure} />
          </>
        )}
    </Modal>
  )
}

/**
 * 开对话失败后记录留没留下（10.3 第 7 步）：没开成的说明它在相关对话里、再试一次开成后会替换它；结果不明的提示先在 dsh 中查看
 * （材料可能已经发出），并给出「在 dsh 中查看」；没留下的不提记录；查不到时按错误码说明可能的情况。
 */
function KeptNote({ failure }: { failure: StartFailure }): ReactElement | null {
  const controller = useController()
  const t = useT()
  const { kept } = failure
  if (kept === undefined) return MAYBE_KEPT_CODES.has(failure.error.code) ? <p className="db-field-hint">{t('coach.maybeKept')}</p> : null
  if (kept === null) return null
  if (kept.status === 'unknown') {
    return (
      <div className="db-notice db-notice-warn" role="note">
        <p>{t('coach.keptUnknown')}</p>
        <button
          type="button"
          className="db-link"
          onClick={() => {
            run(controller.openConversationInDsh(kept.id, kept))
          }}
        >
          {t('conversation.viewInDsh')}
        </button>
      </div>
    )
  }
  return <p className="db-field-hint">{t('coach.keptFailed')}</p>
}

/** 超限时把项目范围缩小为其中一个任务：先选任务，再明确点一下（下拉框按方向键就会改值，不在 change 里直接切换）。 */
interface NarrowToTaskProps {
  tasks: Array<{ id: string; title: string }>
  onNarrow: (taskId: string) => void
}

function NarrowToTask({ tasks, onNarrow }: NarrowToTaskProps): ReactElement {
  const t = useT()
  const [taskId, setTaskId] = useState('')
  return (
    <span className="db-row">
      <select
        className="db-select db-select-inline"
        aria-label={t('preview.narrowToTask')}
        value={taskId}
        onChange={(event) => {
          setTaskId(event.target.value)
        }}
      >
        <option value="" disabled>{t('preview.narrowChoose')}</option>
        {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
      </select>
      <button
        type="button"
        className="db-button db-button-small"
        disabled={taskId === ''}
        onClick={() => {
          onNarrow(taskId)
        }}
      >
        {t('preview.narrowApply')}
      </button>
    </span>
  )
}
