// 左侧主导航。项目入口打开独立的项目导航列。
// 当前页用 aria-current 标出，样式上另有左侧标记条，不只靠颜色（N-08）。

import type { ReactElement, ReactNode } from 'react'
import type { UiPage } from '../../../shared/types.ts'
import { useT } from '../i18n.ts'
import { useController, useMain } from './hooks.ts'

function NavItem({ active, onClick, children, count, countLabel }: {
  active: boolean
  onClick: () => void
  children: ReactNode
  count?: number | null
  countLabel?: string
}): ReactElement {
  return (
    <button type="button" className="db-nav-item" aria-current={active ? 'page' : undefined} onClick={onClick}>
      <span className="db-nav-label">{children}</span>
      {count === undefined || count === null || count === 0
        ? null
        : <span className="db-nav-count" aria-label={countLabel}>{count}</span>}
    </button>
  )
}

function samePage(page: UiPage, name: UiPage['name']): boolean {
  return page.name === name
}

export function hasProjectSidebar(page: UiPage): boolean {
  return page.name === 'projects' || page.name === 'project' || page.name === 'project-tasks'
}

export function Nav(): ReactElement {
  const controller = useController()
  const t = useT()
  const page = useMain(state => state.page)
  const inboxCount = useMain(state => state.inboxCount)
  const pending = useMain(state => state.status?.pendingProposals ?? 0)
  const calendar = page.name === 'week' || page.name === 'month'
  const date = calendar ? page.date : undefined
  const go = (target: UiPage) => () => {
    controller.navigate(target)
  }

  return (
    <nav className="db-nav" aria-label={t('nav.label')}>
      <NavItem active={calendar} onClick={go(date === undefined ? { name: 'week' } : { name: 'week', date })}>{t('nav.calendar')}</NavItem>
      <NavItem active={samePage(page, 'focus')} onClick={go({ name: 'focus' })}>{t('nav.focus')}</NavItem>
      <NavItem active={hasProjectSidebar(page)} onClick={go({ name: 'projects' })}>{t('nav.projects')}</NavItem>
      <NavItem
        active={samePage(page, 'inbox')}
        onClick={go({ name: 'inbox' })}
        count={inboxCount}
        countLabel={t('nav.count', { count: inboxCount ?? 0 })}
      >
        {t('nav.inbox')}
      </NavItem>
      <NavItem active={samePage(page, 'reviews') || samePage(page, 'review')} onClick={go({ name: 'reviews' })}>{t('nav.reviews')}</NavItem>
      <NavItem active={samePage(page, 'plan')} onClick={go({ name: 'plan' })}>{t('nav.plan')}</NavItem>
      <NavItem
        active={samePage(page, 'proposals')}
        onClick={go({ name: 'proposals' })}
        count={pending}
        countLabel={t('nav.count', { count: pending })}
      >
        {t('nav.proposals')}
      </NavItem>
      <div className="db-nav-spacer" />
      <NavItem active={samePage(page, 'settings')} onClick={go({ name: 'settings' })}>{t('nav.settings')}</NavItem>
    </nav>
  )
}
