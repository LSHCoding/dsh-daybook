// 主窗口的根组件（需求 5.2，design-spec 9.4）：顶栏、左侧导航、中间主区域（按页面切换），
// 以及全局的提示条（数据文件打不开、有新版本、第一次启动时的自启询问卡片）、「和教练聊」的侧滑面板、对话框层和提示气泡。

import { Component, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { run } from '../api.ts'
import { describeError, LocaleContext, useLocale, useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'
import { CoachPanelHost } from './ai/CoachPanel.tsx'
import type { MainController, Toast } from './controller.ts'
import { BlockDialogHost } from './dialogs/BlockDialog.tsx'
import { ComposerHost } from './dialogs/ComposerDialog.tsx'
import { ConfirmHost } from './dialogs/ConfirmDialog.tsx'
import { ReconcileHost } from './dialogs/ReconcileDialog.tsx'
import { TaskFormHost } from './dialogs/TaskFormDialog.tsx'
import { MainContext, useController, useMain } from './hooks.ts'
import { hasProjectSidebar, Nav } from './Nav.tsx'
import { ProjectSidebar } from './ProjectSidebar.tsx'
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
import { TaskDetailsHost, TaskPage } from './pages/TaskPage.tsx'
import { WeekPage } from './pages/WeekPage.tsx'
import { ReviewComposerHost } from './reviews/ReviewComposer.tsx'
import { TopBar } from './TopBar.tsx'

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
          <TopBar />
          <div className="db-body">
            <Nav />
            <main className="db-main">
              <Banners />
              <PageBoundary>
                <Workspace />
              </PageBoundary>
            </main>
          </div>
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
 * 重启后还是白屏，连导航都没有。边界只包页面区：顶栏、导航、对话框、快捷键和提示气泡都在外面，出错时照常可用，路径 A 不受影响。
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
    <div className="db-page db-page-padded">
      <p className="db-form-error" role="alert" data-testid="page-failed">{t('app.pageFailed')}</p>
    </div>
  )
}

function Workspace(): ReactElement {
  const page = useMain(state => state.page)
  if (!hasProjectSidebar(page)) return <PageView />
  return (
    <div className="db-project-workspace">
      <ProjectSidebar />
      <div className="db-project-workspace-content">
        <PageView />
      </div>
      <TaskDetailsHost />
    </div>
  )
}

function PageView(): ReactElement {
  const page = useMain(state => state.page)
  switch (page.name) {
    case 'week': return <WeekPage key="week" date={page.date} />
    case 'month': return <MonthPage key="month" date={page.date} />
    case 'focus': return <FocusPage />
    case 'projects': return <ProjectsPage />
    case 'project': return <ProjectPage key={page.id} id={page.id} />
    case 'project-tasks': return <ProjectTasksPage key={page.view} view={page.view} />
    case 'task': return <TaskPage key={page.id} id={page.id} />
    case 'inbox': return <InboxPage />
    case 'search': return <SearchPage query={page.query} />
    case 'reviews': return <ReviewsPage projectId={page.projectId} />
    case 'review': return <ReviewPage key={page.id} id={page.id} />
    case 'plan': return <PlanPage id={page.id} />
    case 'proposals': return <ProposalsPage tab={page.tab} />
    case 'conversation': return <ConversationPage key={page.id} id={page.id} />
    case 'settings': return <SettingsPage />
    default: return <WeekPage />
  }
}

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
    <div className="db-banners">
      {dataError === null
        ? null
        : (
          <p className="db-banner db-banner-error" role="alert">
            <Icon name="warning" />
            {t('app.dataError', { reason: describeError(locale, dataError) })}
          </p>
        )}
      {update
        ? (
          <div className="db-banner" role="status">
            <span>{t('topbar.update')}</span>
            <button
              type="button"
              className="db-button"
              onClick={() => {
                run(controller.api.call('app.restart', {}), (error: unknown) => {
                  controller.toastError(error)
                })
              }}
            >
              {t('topbar.restart')}
            </button>
          </div>
        )
        : null}
      {ask
        ? (
          <section className="db-card db-ask-card" aria-labelledby="db-autostart-title">
            <h2 className="db-section-title" id="db-autostart-title">{t('autostart.title')}</h2>
            <p>{t('autostart.message')}</p>
            <div className="db-row">
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  answer(false)
                }}
              >
                {t('autostart.skip')}
              </button>
              <button
                type="button"
                className="db-button db-button-primary"
                onClick={() => {
                  answer(true)
                }}
              >
                {t('autostart.enable')}
              </button>
            </div>
          </section>
        )
        : null}
    </div>
  )
}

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
  return (
    <div className={`db-toast${toast.tone === 'error' ? ' db-toast-error' : ''}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
      {toast.tone === 'error' ? <Icon name="warning" /> : null}
      <span className="db-toast-text">{toast.text}</span>
      {toast.action === undefined
        ? null
        : (
          <button
            type="button"
            className="db-link"
            onClick={() => {
              toast.action?.run()
              controller.dismissToast(toast.id)
            }}
          >
            {toast.action.label}
          </button>
        )}
      <button
        type="button"
        className="db-icon-button"
        aria-label={t('common.dismiss')}
        onClick={() => {
          controller.dismissToast(toast.id)
        }}
      >
        <Icon name="close" />
      </button>
    </div>
  )
}
