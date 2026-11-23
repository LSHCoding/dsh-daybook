// 确认前的清单（需求 P-03「批量勾选后确认，确认前清楚列出将创建什么」、4.7 第 5 步，design-spec 10.9）：
// 列出这次会创建的每一项和它的全部字段，按执行顺序排（被时间块依赖的新任务在前）；时间块依赖同一批里的新任务时，
// 单条确认也先列出「将同时创建任务『X』」和那个任务的全部字段；与已有安排重叠的条目在清单里列出重叠的块，逐条选「仍然创建」；
// 还有问题、这次不会发出的条目单独列出来，不在背后丢掉。

import type { ReactElement } from 'react'
import type { CalendarBlock, Id, ProposalFlag, ProposalView } from '../../../../shared/types.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { FieldList, OverlapList } from './ProposalCard.tsx'
import {
  acceptsOverlap, FLAG_KEYS, KIND_KEYS, overlapDecision, proposalFields, proposalTitle, type Decision, type PlannedItem,
  type ProposalLookups,
} from './proposal-model.ts'

export interface ConfirmListProps {
  /** 勾选后的「确认所选」；false 是单条确认（依赖同一批里的新任务时才弹清单）。 */
  batch: boolean
  items: readonly PlannedItem[]
  /** 勾了但还有问题（来源无效、要选归属、目标已变化……）的条目：这次不会发出。 */
  skipped: ReadonlyArray<{ view: ProposalView; blockers: ProposalFlag[] }>
  decisions: Readonly<Record<Id, Decision>>
  onDecision: (id: Id, patch: Partial<Decision>) => void
  /** 这一项现在和哪些已有安排重叠（proposal-model 的 overlapsOf，按刷新后的列表和上次确认的结果）；不用决定时为 null。 */
  overlapsOf: (view: ProposalView) => readonly CalendarBlock[] | null
  lookups: ProposalLookups
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmListDialog(props: ConfirmListProps): ReactElement {
  const { batch, items, skipped, decisions, onDecision, lookups, busy, onConfirm, onCancel } = props
  const t = useT()
  const locale = useLocale()
  return (
    <Modal
      wide
      title={batch ? t('proposals.batch.title', { count: items.length }) : t('proposals.confirmOne.title')}
      onClose={onCancel}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onCancel}>{t('common.cancel')}</button>
          <button type="button" className="db-button db-button-primary" disabled={busy || items.length === 0} data-autofocus="" onClick={onConfirm}>
            {t('proposals.batch.confirm', { count: items.length })}
          </button>
        </>
      )}
    >
      <p className="db-field-hint">{t('proposals.batch.hint')}</p>
      {items.length === 0 ? <p className="db-empty db-empty-small">{t('proposals.batch.nothing')}</p> : null}
      <ol className="db-confirm-list" aria-label={t('proposals.batch.listLabel')}>
        {items.map(({ view, pulledIn }) => {
          const id = view.proposal.id
          const overlaps = props.overlapsOf(view)
          return (
            <li key={id} className="db-confirm-item" data-pulled-in={pulledIn ? 'true' : undefined}>
              <p className="db-confirm-item-head">
                <span className="db-marker">{t(KIND_KEYS[view.proposal.kind])}</span>
                <span className="db-proposal-title">{proposalTitle(t, view, lookups)}</span>
              </p>
              {pulledIn && view.proposal.data.kind === 'create_task'
                ? <p className="db-confirm-also">{t('proposals.alsoCreates', { title: view.proposal.data.fields.title })}</p>
                : null}
              <FieldList rows={proposalFields(t, locale, view, lookups)} />
              {view.afterDueDate === undefined
                ? null
                : <p className="db-proposal-issue" data-issue="after-due-date">{t('block.issue.after-due-date', { date: view.afterDueDate })}</p>}
              {overlaps === null
                ? null
                : (
                  <div className="db-proposal-issue" data-issue="needs-decision">
                    <OverlapList overlaps={overlaps} />
                    <label className="db-check-label">
                      <input
                        type="checkbox"
                        checked={acceptsOverlap(decisions[id], overlaps)}
                        onChange={(event) => {
                          onDecision(id, overlapDecision(overlaps, event.target.checked))
                        }}
                      />
                      {t('proposals.batch.createAnyway')}
                    </label>
                  </div>
                )}
            </li>
          )
        })}
      </ol>
      {skipped.length === 0
        ? null
        : (
          <div className="db-notice db-notice-warn" role="note">
            <p>{t('proposals.batch.skipped', { count: skipped.length })}</p>
            <ul className="db-overlap-list">
              {skipped.map(({ view, blockers }) => (
                <li key={view.proposal.id}>
                  {t('proposals.result.failure', { title: proposalTitle(t, view, lookups), reason: blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator')) })}
                </li>
              ))}
            </ul>
          </div>
        )}
    </Modal>
  )
}
