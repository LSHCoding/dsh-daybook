// 确认前的清单（需求 P-03「批量勾选后确认，确认前清楚列出将创建什么」、4.7 第 5 步，design-spec 10.9）：
// 列出这次会创建的每一项和它的全部字段，按执行顺序排（被时间块依赖的新任务在前）；时间块依赖同一批里的新任务时，
// 单条确认也先列出「将同时创建任务『X』」和那个任务的全部字段；与已有安排重叠的条目在清单里列出重叠的块，逐条选「仍然创建」；
// 还有问题、这次不会发出的条目单独列出来，不在背后丢掉。规划页的「确认所选」以后复用这里的列表。

import type { ReactElement } from 'react'
import type { CalendarBlock, Id, ProposalFlag, ProposalView } from '../../../../shared/types.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { AppPortal } from '../projects/project-actions.tsx'
import { FieldList, OverlapList, TypeLabel } from './ProposalCard.tsx'
import {
  acceptsOverlap, FLAG_KEYS, isReadonlyKind, overlapDecision, pastIsHint, proposalFields, proposalTitle,
  type Decision, type PlannedItem, type ProposalLookups,
} from './proposal-model.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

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

/** 遮罩盖住整个窗口（含侧栏），所以挂到 .db-app 上；放在页面里只会盖住右边那一块。 */
export function ConfirmListDialog(props: ConfirmListProps): ReactElement | null {
  return <AppPortal><ConfirmListBody {...props} /></AppPortal>
}

function ConfirmListBody(props: ConfirmListProps): ReactElement {
  const { batch, items, skipped, decisions, onDecision, lookups, busy, onConfirm, onCancel } = props
  const t = useT()
  const locale = useLocale()
  // 全是修改类建议时用中性措辞，不说「创建」
  const apply = items.length > 0 && items.every(({ view }) => isReadonlyKind(view.proposal.kind))
  return (
    <Modal
      wide
      title={batch ? t(pluralUiKey(locale, apply ? 'proposals.batch.titleApply' : 'proposals.batch.title', items.length), { count: items.length }) : t('proposals.confirmOne.title')}
      onClose={onCancel}
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={onCancel} />
          <Button
            variant="primary"
            label={t(apply ? 'proposals.batch.confirmApply' : 'proposals.batch.confirm', { count: items.length })}
            disabled={busy || items.length === 0}
            data-autofocus=""
            onClick={onConfirm}
          />
        </>
      )}
    >
      <p className="db-field-hint">{t(apply ? 'proposals.batch.hintApply' : 'proposals.batch.hint')}</p>
      {items.length === 0 ? <p className="db-field-hint">{t('proposals.batch.nothing')}</p> : null}
      <ol className="db-clist" aria-label={t('proposals.batch.listLabel')}>
        {items.map(({ view, pulledIn }, index) => {
          const id = view.proposal.id
          const overlaps = props.overlapsOf(view)
          const accepted = overlaps !== null && acceptsOverlap(decisions[id], overlaps)
          const rows = proposalFields(t, locale, view, lookups)
          if (view.proposal.reason !== '') rows.push({ label: t('proposals.field.reason'), value: view.proposal.reason })
          return (
            <li key={id} className="db-clist-item" data-implied={pulledIn ? '' : undefined}>
              <span className="db-clist-num">{index + 1}</span>
              <div>
                <div className="db-clist-title">
                  <TypeLabel kind={view.proposal.kind} />
                  {proposalTitle(t, view, lookups)}
                </div>
                {pulledIn && view.proposal.data.kind === 'create_task'
                  ? <div className="db-pcard-cannot" style={{ whiteSpace: 'normal' }}>{t('proposals.alsoCreates', { title: view.proposal.data.fields.title })}</div>
                  : null}
                <FieldList rows={rows} />
                {pastIsHint(view) ? <div className="db-field-hint">{t('proposals.pastHint')}</div> : null}
                {view.afterDueDate === undefined
                  ? null
                  : <div className="db-field-hint">{t('block.issue.after-due-date', { date: view.afterDueDate })}</div>}
                {overlaps === null
                  ? null
                  : (
                    <>
                      <div className="db-field-hint db-clist-hint"><OverlapList overlaps={overlaps} /></div>
                      <label className="db-check-line db-clist-overlap">
                        <Checkbox
                          checked={accepted}
                          label={t(view.proposal.kind === 'update_time_block' ? 'proposals.batch.updateAnyway' : 'proposals.batch.createAnyway')}
                          onChange={(checked) => {
                            onDecision(id, overlapDecision(overlaps, checked))
                          }}
                        />
                        {t(view.proposal.kind === 'update_time_block' ? 'proposals.batch.updateAnyway' : 'proposals.batch.createAnyway')}
                      </label>
                      {accepted ? null : <div className="db-field-hint db-clist-hint">{t('proposals.batch.overlapNote')}</div>}
                    </>
                  )}
              </div>
            </li>
          )
        })}
      </ol>
      {skipped.length === 0
        ? null
        : (
          <>
            <div className="db-clist-sub">{t('proposals.batch.skippedTitle', { count: skipped.length })}</div>
            <ul className="db-clist" style={{ marginTop: 6 }}>
              {skipped.map(({ view, blockers }) => (
                <li key={view.proposal.id} className="db-clist-item">
                  <span className="db-clist-num">—</span>
                  <div>
                    <div className="db-clist-title">
                      <TypeLabel kind={view.proposal.kind} />
                      {proposalTitle(t, view, lookups)}
                    </div>
                    <div className="db-pcard-cannot" style={{ whiteSpace: 'normal' }}>
                      {blockers.map(flag => t(FLAG_KEYS[flag])).join(t('common.listSeparator'))}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
    </Modal>
  )
}
