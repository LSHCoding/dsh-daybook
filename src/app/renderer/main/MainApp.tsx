// 主窗口的根组件（需求 5.2，design-spec 9.4）：顶栏、左侧导航、中间主区域（按页面切换），
// 以及全局的提示条（数据文件打不开、有新版本、第一次启动时的自启询问卡片）、「和教练聊」的侧滑面板、对话框层和提示气泡。

import { useEffect, useSyncExternalStore, type ReactElement } from 'react'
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
import { Nav } from './Nav.tsx'
import { InboxPage } from './pages/InboxPage.tsx'
import { ConversationPage } from './pages/ConversationPage.tsx'
import { MonthPage } from './pages/MonthPage.tsx'
import { PlanPage } from './pages/PlanPage.tsx'
import { ProjectPage } from './pages/ProjectPage.tsx'
import { ProjectsPage } from './pages/ProjectsPage.tsx'
import { ProposalsPage } from './pages/ProposalsPage.tsx'
import { ReviewPage } from './pages/ReviewPage.tsx'
import { ReviewsPage } from './pages/ReviewsPage.tsx'
import { SearchPage } from './pages/SearchPage.tsx'
import { SettingsPage } from './pages/SettingsPage.tsx'
import { TaskPage } from './pages/TaskPage.tsx'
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
              <PageView />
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

function PageView(): ReactElement {
  const page = useMain(state => state.page)
  switch (page.name) {
    case 'week': return <WeekPage key="week" date={page.date} />
    case 'month': return <MonthPage key="month" date={page.date} />
    case 'projects': return <ProjectsPage />
    case 'project': return <ProjectPage key={page.id} id={page.id} />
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
