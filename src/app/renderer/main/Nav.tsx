// 左侧导航（需求 5.2）：周视图、月视图、项目（可折叠，列出未归档项目）、收件箱（数量）、复盘、规划、待确认（数量）、设置。
// 当前页用 aria-current 标出，样式上另有左侧标记条，不只靠颜色（N-08）。

import { useState, type ReactElement, type ReactNode } from 'react'
import type { UiPage } from '../../../shared/types.ts'
import { useT } from '../i18n.ts'
import { Icon } from '../ui/icons.tsx'
import { useController, useMain, useQuery } from './hooks.ts'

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

export function Nav(): ReactElement {
  const controller = useController()
  const t = useT()
  const page = useMain(state => state.page)
  const inboxCount = useMain(state => state.inboxCount)
  const pending = useMain(state => state.status?.pendingProposals ?? 0)
  const projects = useQuery('projects.list', {}, ['projects'])
  const [open, setOpen] = useState(true)
  const date = page.name === 'week' || page.name === 'month' ? page.date : undefined
  const go = (target: UiPage) => () => {
    controller.navigate(target)
  }
  const visible = (projects.data ?? []).filter(project => project.archivedAt === null)

  return (
    <nav className="db-nav" aria-label={t('nav.label')}>
      <NavItem active={samePage(page, 'week')} onClick={go(date === undefined ? { name: 'week' } : { name: 'week', date })}>{t('nav.week')}</NavItem>
      <NavItem active={samePage(page, 'month')} onClick={go(date === undefined ? { name: 'month' } : { name: 'month', date })}>{t('nav.month')}</NavItem>
      <div className="db-nav-group">
        <div className="db-nav-group-head">
          <button
            type="button"
            className="db-nav-toggle"
            aria-expanded={open}
            aria-label={t('nav.projectsToggle')}
            onClick={() => {
              setOpen(value => !value)
            }}
          >
            <Icon name={open ? 'chevron-down' : 'chevron-right'} />
          </button>
          <NavItem active={samePage(page, 'projects')} onClick={go({ name: 'projects' })}>{t('nav.projects')}</NavItem>
        </div>
        {open
          ? (
            <ul className="db-nav-sub">
              {visible.length === 0 && projects.data !== null
                ? <li className="db-nav-empty">{t('nav.noProjects')}</li>
                : null}
              {visible.map(project => (
                <li key={project.id}>
                  <NavItem active={page.name === 'project' && page.id === project.id} onClick={go({ name: 'project', id: project.id })}>
                    {project.name}
                  </NavItem>
                </li>
              ))}
            </ul>
          )
          : null}
      </div>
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
