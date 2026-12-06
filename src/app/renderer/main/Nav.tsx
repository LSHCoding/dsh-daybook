// 左侧导航和独立专注入口。项目可折叠，收件箱和待确认显示数量。
// 当前页用 aria-current 标出，样式上另有左侧标记条，不只靠颜色（N-08）。

import { useState, type ReactElement, type ReactNode } from 'react'
import type { UiPage } from '../../../shared/types.ts'
import { run } from '../api.ts'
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
  const calendar = page.name === 'week' || page.name === 'month'
  const date = calendar ? page.date : undefined
  const go = (target: UiPage) => () => {
    controller.navigate(target)
  }
  const visible = (projects.data ?? []).filter(project => project.archivedAt === null)

  return (
    <nav className="db-nav" aria-label={t('nav.label')}>
      <NavItem active={calendar} onClick={go(date === undefined ? { name: 'week' } : { name: 'week', date })}>{t('nav.calendar')}</NavItem>
      <NavItem active={false} onClick={() => { run(controller.startSession()) }}>{t('nav.focus')}</NavItem>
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
