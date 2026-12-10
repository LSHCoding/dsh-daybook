// 主窗口的根组件（需求 5.2，design-spec 9.4；V0.1.2 spec 2、3）：两列 grid（左侧导航 + 内容区），没有顶栏。
// 内容区顶上是主区提示条（数据文件打不开、有新版本、第一次启动时的自启询问），下面是当前页面；页面自己画 52px 的页头行（PageHead）。
// 对话框层（任务详情 Sheet、「和教练聊」的抽屉、各对话框）和提示气泡挂在外壳上，开着时侧栏和内容区设 inert。

import { Component, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { run } from '../api.ts'
import { describeError, LocaleContext, useLocale, useT } from '../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../shortcuts.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/icons.tsx'
import { Notice, Notices } from '../ui/Notice.tsx'
import { PageHead } from '../ui/PageHead.tsx'
import { Tooltip } from '../ui/Tooltip.tsx'
import { CoachPanelHost } from './ai/CoachPanel.tsx'
import type { MainController, Toast } from './controller.ts'
import { BlockDialogHost } from './dialogs/BlockDialog.tsx'
import { ComposerHost } from './dialogs/ComposerDialog.tsx'
import { ConfirmHost } from './dialogs/ConfirmDialog.tsx'
import { ReconcileHost } from './dialogs/ReconcileDialog.tsx'
import { TaskFormHost } from './dialogs/TaskFormDialog.tsx'
import { MainContext, useBack, useController, useMain } from './hooks.ts'
import { Nav } from './Nav.tsx'
import { InboxPage } from './pages/InboxPage.tsx'
import { ConversationPage } from './pages/ConversationPage.tsx'
import { FocusPage } from './pages/FocusPage.tsx'
import { MonthPage } from './pages/MonthPage.tsx'
import { PlanPage } from './pages/PlanPage.tsx'
import { ProjectPage } from './pages/ProjectPage.tsx'
import { ProjectsPage } from './pages/ProjectsPage.tsx'
import { ProjectTasksPage } from './pages/ProjectTasksPage.tsx'
import { ProposalsPage } from './pages/ProposalsPage.tsx'
import { ReviewPage } from './pages/ReviewPage.tsx'
import { ReviewsPage } from './pages/ReviewsPage.tsx'
import { SearchPage } from './pages/SearchPage.tsx'
import { SettingsPage } from './pages/SettingsPage.tsx'
import { TaskDetailsHost } from './pages/TaskPage.tsx'
import { WeekPage } from './pages/WeekPage.tsx'
import { ReviewComposerHost } from './reviews/ReviewComposer.tsx'

export function MainApp({ controller }: { controller: MainController }): ReactElement {
  const locale = useSyncExternalStore(controller.store.subscribe, () => controller.store.getState().locale)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      controller.handleKeydown(event)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [controller])
  return (
    <MainContext.Provider value={controller}>
      <LocaleContext.Provider value={locale}>
        <div className="db-app">
          <Nav />
          <main className="db-main">
            <Banners />
            <PageBoundary>
              <PageView />
            </PageBoundary>
          </main>
          {/* 任务详情是唯一形态的 Sheet（spec 4.13），叠在当前页上；在侧滑面板和对话框之前，确认框叠在它上面。 */}
          <TaskDetailsHost />
          {/* 侧滑面板在对话框之前：面板里点「开始对话」「生成复盘」弹出的第一次使用说明、确认框要叠在面板上面。 */}
          <CoachPanelHost />
          <ReviewComposerHost />
          <BlockDialogHost />
          <TaskFormHost />
          <ComposerHost />
          <ReconcileHost />
          <ConfirmHost />
          <Toasts />
        </div>
      </LocaleContext.Provider>
    </MainContext.Provider>
  )
}

/**
 * 页面渲染出错时的边界（React 只能用类组件接住渲染期的异常）。没有它时一个页面抛错，整个主窗口卸载成白屏；上次的页面记在偏好里，
 * 重启后还是白屏，连导航都没有。边界只包页面区：导航、对话框、快捷键和提示气泡都在外面，出错时照常可用，路径 A 不受影响。
 * 只在出错后才显示 PageFailed 并由它决定什么时候再试，没出错时这里只是原样渲染子节点，不增加任何重渲染。
 */
class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    // 只记异常类型，不记内容：异常的文字可能带着用户的记录（N-03）。
    console.error('[daybook] page render failed', error instanceof Error ? error.name : 'unknown')
  }

  private readonly retry = (): void => {
    this.setState({ failed: false })
  }

  override render(): ReactNode {
    return this.state.failed ? <PageFailed onRetry={this.retry} /> : this.props.children
  }
}

/**
 * 页面出错时的说明。切了页（包括再点一次导航里的同一项）或数据变了就再试一次：换到别的页面要能正常打开，数据改好了这一页也要能恢复，
 * 不能让这个状态吞掉之后的更新。再出错时边界重新接住，不会循环：这里只在页面或数据和出错时不同才重试。
 * 用 useLayoutEffect：切页时在绘制之前换掉，不闪一下这段说明。
 */
function PageFailed({ onRetry }: { onRetry: () => void }): ReactElement {
  const t = useT()
  const page = useMain(state => state.page)
  const versions = useMain(state => state.versions)
  const [failedAt] = useState({ page, versions })
  useLayoutEffect(() => {
    if (page !== failedAt.page || versions !== failedAt.versions) onRetry()
  }, [page, versions, failedAt, onRetry])
  return (
    <>
      <PageHead back={useBack()} />
      <div className="db-page-failed" role="alert" data-testid="page-failed">
        <Icon name="warning" />
        <p>{t('app.pageFailed')}</p>
      </div>
    </>
  )
}

/**
 * 还没有自己画页头的页面先套一个空页头：52px 拖动带和「‹ 返回」，页名沿用页面里原来的标题。
 * 页面改成自己渲染 PageHead（back={useBack()}）以后，把它在下面 PageView 里的 framed(…) 去掉。
 */
function Framed({ children }: { children: ReactNode }): ReactElement {
  return (
    <>
      <PageHead back={useBack()} />
      <div className="db-page-scroll">{children}</div>
    </>
  )
}

function framed(element: ReactElement): ReactElement {
  return <Framed>{element}</Framed>
}

function PageView(): ReactElement {
  const page = useMain(state => state.page)
  switch (page.name) {
    case 'week': return framed(<WeekPage key="week" date={page.date} />)
    case 'month': return framed(<MonthPage key="month" date={page.date} />)
    case 'focus': return framed(<FocusPage />)
    case 'projects': return framed(<ProjectsPage />)
    case 'project': return framed(<ProjectPage key={page.id} id={page.id} />)
    case 'project-tasks': return framed(<ProjectTasksPage key={page.view} view={page.view} />)
    case 'inbox': return framed(<InboxPage />)
    case 'search': return framed(<SearchPage query={page.query} />)
    case 'reviews': return framed(<ReviewsPage projectId={page.projectId} />)
    case 'review': return framed(<ReviewPage key={page.id} id={page.id} />)
    case 'plan': return framed(<PlanPage id={page.id} />)
    case 'proposals': return framed(<ProposalsPage tab={page.tab} />)
    case 'conversation': return framed(<ConversationPage key={page.id} id={page.id} />)
    case 'settings': return framed(<SettingsPage />)
    // { name: 'task' } 不再是一页（controller.navigate 换成当前页 + Sheet），万一落到这里按日历显示。
    default: return framed(<WeekPage key="week" />)
  }
}

/**
 * 主区提示条（spec 4.19 提示条、5.15）：数据文件打不开（红底）、有新版本、第一次启动时的自启询问，叠在内容区顶上。
 * 提示条的具体写法归设置组，这里只保证它们在内容区顶上照常显示。
 */
function Banners(): ReactElement | null {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const dataError = useMain(state => state.status?.dataError ?? null)
  const update = useMain(state => state.status?.updateAvailable ?? false)
  const ask = useMain(state => state.autostartAsk)
  if (dataError === null && !update && !ask) return null

  const answer = (autostart: boolean): void => {
    controller.dismissAutostart()
    run(controller.updatePrefs(autostart ? { autostart: true, autostartAsked: true } : { autostartAsked: true }))
  }

  return (
    <Notices>
      {dataError === null
        ? null
        : <Notice tone="error">{t('app.dataError', { reason: describeError(locale, dataError) })}</Notice>}
      {update
        ? (
          <Notice
            role="status"
            action={(
              <Button
                size="sm"
                label={t('topbar.restart')}
                onClick={() => {
                  run(controller.api.call('app.restart', {}), (error: unknown) => {
                    controller.toastError(error)
                  })
                }}
              />
            )}
          >
            {t('topbar.update')}
          </Notice>
        )
        : null}
      {ask
        ? (
          <Notice
            title={t('autostart.title')}
            heading
            actions={(
              <>
                <Button
                  size="sm"
                  variant="quiet"
                  label={t('autostart.skip')}
                  onClick={() => {
                    answer(false)
                  }}
                />
                <Button
                  size="sm"
                  variant="primary"
                  label={t('autostart.enable')}
                  onClick={() => {
                    answer(true)
                  }}
                />
              </>
            )}
          >
            {t('autostart.message')}
          </Notice>
        )
        : null}
    </Notices>
  )
}

/** 提示气泡（spec 4.14）：右下角深墨底，最多 3 条；动作按钮是强调色文字，「撤销」的悬停写出 ⌘Z。 */
function Toasts(): ReactElement {
  const toasts = useMain(state => state.toasts)
  return (
    <div className="db-toasts" aria-live="polite">
      {toasts.map(toast => (toast.quiet === true
        // 只给读屏的一句（Toast.quiet）：不显示，也没有按钮。
        ? <div key={toast.id} className="db-sr-only" role="status" data-quiet="true">{toast.text}</div>
        : <ToastItem key={toast.id} toast={toast} />))}
    </div>
  )
}

function ToastItem({ toast }: { toast: Toast }): ReactElement {
  const controller = useController()
  const t = useT()
  const platform = useMain(state => state.platform)
  const action = toast.action
  const actionButton = action === undefined
    ? null
    : (
      <button
        type="button"
        className="db-toast-action"
        aria-keyshortcuts={action.undo === true ? (platform === 'darwin' ? 'Meta+Z' : 'Control+Z') : undefined}
        onClick={() => {
          action.run()
          controller.dismissToast(toast.id)
        }}
      >
        {action.label}
      </button>
    )
  return (
    <div className={`db-toast${toast.tone === 'error' ? ' db-toast-error' : ''}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
      {toast.tone === 'error' ? <Icon name="warning" className="db-toast-icon" /> : null}
      <span>{toast.text}</span>
      {action?.undo === true && actionButton !== null
        ? <Tooltip text={action.label} keys={formatShortcut(MAIN_SHORTCUTS.undo, platform)}>{actionButton}</Tooltip>
        : actionButton}
      <button
        type="button"
        className="db-toast-close"
        aria-label={t('common.dismiss')}
        onClick={() => {
          controller.dismissToast(toast.id)
        }}
      >
        <Icon name="close" className="db-icon-12" />
      </button>
    </div>
  )
}
