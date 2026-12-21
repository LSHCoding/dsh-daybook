// 收件箱（需求 T-04；V0.1.2 inbox 组）：没有任务和项目归属的记录。可以逐条或批量指定任务或项目、编辑、删除，
// 也可以拖到侧栏的项目上归类；指定后从收件箱消失，出现在目标的时间线里。页头「记一条」等于在这一页按 ⇧⌘N（归属默认收件箱，可以改）。
// 记录下面列出来源任务已删除、又不属于任何项目的对话（审查 #39）：它们不在任何项目时间线上，这里是唯一的入口。

import { useEffect, useRef, type ReactElement } from 'react'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { formatShortcut, MAIN_SHORTCUTS } from '../../shortcuts.ts'
import { Button } from '../../ui/Button.tsx'
import { EmptyState } from '../../ui/EmptyState.tsx'
import { Icon } from '../../ui/icons.tsx'
import { PageHead } from '../../ui/PageHead.tsx'
import { Skeleton } from '../../ui/Skeleton.tsx'
import { Tooltip } from '../../ui/Tooltip.tsx'
import { ConversationRow } from '../ai/ConversationRow.tsx'
import { EntryList } from '../EntryList.tsx'
import { useBack, useController, useMain, useQuery } from '../hooks.ts'

/** 加载中：4 行（勾选框 + 两行），不按真实条数排。 */
function InboxSkeleton({ label }: { label: string }): ReactElement {
  return (
    <div className="db-inbox-skel-list" role="status" aria-label={label}>
      {['62%', '88%', '46%', '74%'].map(width => (
        <div className="db-inbox-skel" key={width}>
          <Skeleton width={16} height={16} />
          <div className="db-inbox-skel-lines">
            <Skeleton width={84} height={10} />
            <Skeleton width={width} height={14} />
          </div>
        </div>
      ))}
    </div>
  )
}

export function InboxPage(): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const inbox = useQuery('entries.inbox', {}, ['entries', 'tasks', 'projects'])
  // 读不出来时不占位、不报错：这一节只是补充入口，记录照常显示
  const orphaned = useQuery('conversations.orphaned', {}, ['conversations', 'tasks', 'projects'])
  const titleRef = useRef<HTMLHeadingElement>(null)
  const count = inbox.data?.length ?? null
  const previous = useRef<number | null>(null)

  useEffect(() => {
    // 列表被处理空了：焦点交给页标题（tabIndex -1，不进 Tab 顺序），键盘用户不用从头找起。
    if ((previous.current ?? 0) > 0 && count === 0) titleRef.current?.focus()
    previous.current = count
  }, [count])

  const compose = (): void => {
    controller.openComposerForPage()
  }
  const composeKeys = platform === 'darwin' ? 'Meta+Shift+N' : 'Control+Shift+N'
  const sub = count === null || count === 0 ? undefined : t(count === 1 ? 'inbox.sub1' : 'inbox.sub', { n: count })

  return (
    <section style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHead
        column
        back={useBack()}
        title={t('inbox.title')}
        titleRef={titleRef}
        {...(sub === undefined ? {} : { sub })}
        actions={(
          <Tooltip text={t('inbox.compose')} keys={formatShortcut(MAIN_SHORTCUTS.newEntry, platform)}>
            <Button variant="quiet" icon="note" label={t('inbox.compose')} keys={composeKeys} onClick={compose} />
          </Tooltip>
        )}
      />
      <div className="db-page-scroll" data-keep-scroll="inbox">
        <div className="db-inbox db-col">
          {inbox.error !== null && inbox.data === null
            ? (
              <p className="db-inline-error" role="alert" style={{ marginTop: 12 }}>
                <Icon name="warning" />
                <span>{t('common.loadFailed', { reason: describeError(locale, inbox.error) })}</span>
                <Button size="sm" label={t('inbox.retry')} onClick={inbox.reload} />
              </p>
            )
            : inbox.data === null
              ? <InboxSkeleton label={t('inbox.loading')} />
              : inbox.data.length === 0
                ? (
                  <EmptyState
                    icon={<Icon name="inbox" className="db-icon-20" />}
                    title={t('inbox.empty.title')}
                    text={t('inbox.empty.text')}
                    action={<Button variant="primary" icon="note" label={t('inbox.compose')} keys={composeKeys} onClick={compose} />}
                  />
                )
                : <EntryList entries={inbox.data} showTarget={false} variant="inbox" />}
          {orphaned.data === null || orphaned.data.length === 0
            ? null
            : (
              <section className="db-tsec" aria-labelledby="db-inbox-orphaned">
                <div className="db-tsec-head"><h3 className="db-tsec-title" id="db-inbox-orphaned">{t('inbox.orphaned')}</h3></div>
                {orphaned.data.map(conversation => (
                  <div key={conversation.id} className="db-trow" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 'auto', minHeight: 32 }}>
                    <Icon name="external" className="db-icon-12" />
                    <ConversationRow conversation={conversation} backLabel={t('inbox.title')} />
                  </div>
                ))}
              </section>
            )}
        </div>
      </div>
    </section>
  )
}
