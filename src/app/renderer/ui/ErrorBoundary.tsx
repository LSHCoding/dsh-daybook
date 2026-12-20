// 渲染出错时的边界。React 只能用类组件接住渲染期的异常（getDerivedStateFromError + componentDidCatch），没有对应的 hook。
// 没有边界时任何一处渲染抛错，React 卸载整棵树，窗口变成白屏，导航和快捷键都没了；主窗口的页面区、各浮层、导航和快速记录小窗各包一个。

import { Component, type ReactNode } from 'react'

export interface ErrorBoundaryProps {
  /** 写进日志的名字（「page」「coach」），日志里认得出是哪一块出的错。 */
  name: string
  /** 出错后显示的内容，拿到 reset 自己决定什么时候再试；不给时什么都不显示（浮层出错就是关掉）。 */
  fallback?: (reset: () => void) => ReactNode
  /** 出错后调用一次：关掉浮层、弹一条提示。 */
  onError?: () => void
  /**
   * 出错后这个值变了就再试一次：浮层关掉、下次再打开时要能重新渲染，不能一直停在出错的状态。
   * 只在「已经出错之后」又变了才算：打开浮层的同一次渲染里就抛错时值也变了，那次不能立刻重试，否则会再抛一次、onError 调两次。
   */
  resetKey?: unknown
  children?: ReactNode
}

interface ErrorBoundaryState {
  failed: boolean
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    // 只记异常类型，不记内容：异常的文字可能带着用户的记录（N-03）。
    console.error(`[daybook] ${this.props.name} render failed`, error instanceof Error ? error.name : 'unknown')
    this.props.onError?.()
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps, prevState: ErrorBoundaryState): void {
    if (this.state.failed && prevState.failed && !Object.is(prevProps.resetKey, this.props.resetKey)) this.reset()
  }

  private readonly reset = (): void => {
    this.setState({ failed: false })
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return this.props.fallback === undefined ? null : this.props.fallback(this.reset)
  }
}
