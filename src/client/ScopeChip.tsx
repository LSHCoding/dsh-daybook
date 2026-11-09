// dsh 会话输入框下方的范围芯片（需求 5.12、X-03；design-spec 4.5、10.3）。
//
// 由小程序开出、并且仍在共享范围的会话，显示「已附加：任务「X」· N 条记录 · 查看范围」；点「查看范围」请 Host 让小程序打开
// 这条对话记录（Host 转成 ui.show）。没有登记、已停止共享（Host 报 attached: false）、请求失败、回复不对时一律什么也不显示：
// 芯片只是提示，不能在别人的会话页面上制造错误。slot 里的组件抛出的异常会打断 dsh 的输入区，所以外面再套一层错误边界兜底。
//
// 什么时候重新取：挂载时、会话换了时、页面重新可见或窗口重新获得焦点时（用户可能刚在小程序里停止共享或恢复共享）。
// 重新取期间继续显示上一次的结果，不闪烁；换会话时先清空，不把上一个会话的芯片带到新会话上。

import { Component, useEffect, useState, type ReactNode } from 'react'
import { toErrorInfo, type ErrorInfo } from '../shared/errors.ts'
import type { Locale } from '../shared/i18n/index.ts'
import type { ActionResult, SessionScopeResponse } from '../shared/panel.ts'
import type { DaybookApi } from './api.ts'
import { errorText, type DaybookTranslate } from './locale.ts'
import { SCOPE_CHIP_CSS } from './styles.ts'

export type ScopeChipApi = Pick<DaybookApi, 'sessionScope' | 'companion'>

export interface ScopeChipProps {
  /**
   * 会话级 slot 的标准 props 里的会话 ID（dsh-client-ui-session 的 SessionStandardProps.sessionId）。
   * 那个包不是本仓库的开发依赖，类型上写成可选：拿不到时芯片不显示。
   */
  readonly sessionId?: string | undefined
  readonly t: DaybookTranslate
}

export interface ScopeChipDeps {
  readonly api: ScopeChipApi
  /** 渲染时读当前界面语言（错误文案用）。 */
  readonly language: () => Locale
}

/** 生成挂到 'conversation.composer.dock' 上的组件。 */
export function createScopeChip(deps: ScopeChipDeps): (props: ScopeChipProps) => ReactNode {
  return function DaybookScopeChip(props: ScopeChipProps): ReactNode {
    // 边界按会话重建：某个会话里出过错，换到别的会话时芯片照常显示。
    return (
      <SilentBoundary key={props.sessionId ?? ''}>
        <ScopeChip {...props} api={deps.api} language={deps.language} />
      </SilentBoundary>
    )
  }
}

interface ScopeState {
  /** 这份摘要属于哪个会话；和当前会话不一致时当作没有。 */
  readonly sessionId: string
  readonly summary: SessionScopeResponse | null
}

function ScopeChip({ sessionId, t, api, language }: ScopeChipProps & ScopeChipDeps): ReactNode {
  const [scope, setScope] = useState<ScopeState | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<{ conversationId: string; error: ErrorInfo } | null>(null)

  // 页面重新可见、窗口重新获得焦点时再取一次。
  useEffect(() => {
    const again = (): void => {
      if (document.visibilityState === 'visible') setRefresh(count => count + 1)
    }
    document.addEventListener('visibilitychange', again)
    window.addEventListener('focus', again)
    return () => {
      document.removeEventListener('visibilitychange', again)
      window.removeEventListener('focus', again)
    }
  }, [])

  useEffect(() => {
    if (sessionId === undefined || sessionId === '') return undefined
    const controller = new AbortController()
    const fetched = requestScope(api, sessionId, controller.signal)
    fetched.then((summary) => {
      if (!controller.signal.aborted) setScope({ sessionId, summary })
    }, () => {
      if (!controller.signal.aborted) setScope({ sessionId, summary: null })
    })
    return () => {
      controller.abort()
    }
  }, [api, sessionId, refresh])

  const summary = scope !== null && scope.sessionId === sessionId ? scope.summary : null
  if (summary === null || !summary.attached || summary.conversationId === undefined || summary.scopeLabel === undefined) return null
  const conversationId = summary.conversationId
  const count = summary.entryCount ?? 0

  const open = (): void => {
    if (opening) return
    setOpening(true)
    setFailure(null)
    const settle = (result: ActionResult): void => {
      setOpening(false)
      if (!result.ok) setFailure({ conversationId, error: result.error })
    }
    requestOpen(api, conversationId).then(settle, (error: unknown) => {
      settle({ ok: false, error: toErrorInfo(error) })
    })
  }

  return (
    <span className="daybook-chip" role="group" aria-label={t('chipLabel')} data-daybook-chip="">
      <style>{SCOPE_CHIP_CSS}</style>
      <span className="daybook-chip-text" title={summary.scopeLabel}>
        {t(count === 1 ? 'chipAttachedOne' : 'chipAttached', { scopeLabel: summary.scopeLabel, entryCount: count })}
      </span>
      {/* 需求 5.12 的写法「… · 3 条记录 · 查看范围」；分隔点只是视觉上的，读屏按按钮读。 */}
      <span className="daybook-chip-separator" aria-hidden="true">·</span>
      <button type="button" className="daybook-chip-link" disabled={opening} onClick={open}>{t('chipViewScope')}</button>
      {failure !== null && failure.conversationId === conversationId
        ? <span className="daybook-chip-error" role="status">{t('chipOpenFailed', { reason: errorText(t, language(), failure.error) })}</span>
        : null}
    </span>
  )
}

/** api.ts 的请求不抛异常；这里再兜一层，换成别的实现时同步抛错也只当作没有范围。 */
function requestScope(api: ScopeChipApi, sessionId: string, signal: AbortSignal): Promise<SessionScopeResponse | null> {
  try {
    return api.sessionScope(sessionId, signal)
  } catch {
    return Promise.resolve(null)
  }
}

function requestOpen(api: ScopeChipApi, conversationId: string): Promise<ActionResult> {
  try {
    return api.companion({ action: 'open-conversation', conversationId })
  } catch (error) {
    return Promise.resolve({ ok: false, error: toErrorInfo(error) })
  }
}

/**
 * 出错时什么也不渲染的错误边界。React 只能用类组件接住渲染期的异常；芯片出了问题宁可不显示，
 * 也不能让异常冒到 dsh 的输入区（N-08：不以调试错误替代可用界面）。
 */
class SilentBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}
