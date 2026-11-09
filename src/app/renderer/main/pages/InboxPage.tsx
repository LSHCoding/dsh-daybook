// 收件箱（需求 T-04）：没有任务和项目归属的记录。可以逐条指定任务或项目、保留在收件箱、删除；
// 指定后从收件箱消失，出现在目标的时间线里。

import type { ReactElement } from 'react'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { EntryList } from '../EntryList.tsx'
import { useQuery } from '../hooks.ts'

export function InboxPage(): ReactElement {
  const t = useT()
  const locale = useLocale()
  const inbox = useQuery('entries.inbox', {}, ['entries', 'tasks', 'projects'])
  return (
    <div className="db-page">
      <section className="db-page-main db-page-padded" aria-labelledby="db-inbox-title">
        <div className="db-toolbar">
          <h1 className="db-toolbar-title" id="db-inbox-title">{t('inbox.title')}</h1>
        </div>
        <p className="db-hint">{t('inbox.hint')}</p>
        {inbox.error === null ? null : <p className="db-form-error" role="alert">{t('common.loadFailed', { reason: describeError(locale, inbox.error) })}</p>}
        {inbox.data === null
          ? (inbox.error === null ? <p className="db-muted">{t('common.loading')}</p> : null)
          : <EntryList entries={inbox.data} showTarget={false} emptyText={t('inbox.empty')} reassignLabel={t('inbox.assign')} />}
      </section>
    </div>
  )
}
