// 规划的「确认所选」清单（需求 P-03、4.6 第 6、7 步，design-spec 10.8、10.9）：确认前列出将创建的每一项——
// 候选新任务列出全部字段（被勾选的时间块引用、没勾的新任务一起带上，写明「将同时创建任务『X』」），时间块写明时间、任务和理由；
// 与已有安排或这一批里其他建议重叠的条目列出重叠的块，逐条选「仍然创建」才会创建（AT-22：已有安排从不被移动或删除）；
// 超出窗口、任务已完成这类问题照样列出来，由用户决定。确认时主进程按当前日历重新校验（AT-23）。

import { useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { CalendarBlock, Id } from '../../../../shared/types.ts'
import { datedRange } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Modal } from '../../ui/Modal.tsx'
import { useMain, useToday } from '../hooks.ts'
import { FieldList, OverlapList } from '../proposals/ProposalCard.tsx'
import type { FieldRow } from '../proposals/proposal-model.ts'
import type { ConfirmEntry, DraftBlock, DraftNewTask } from './plan-model.ts'
import { IssueList } from './PlanIssues.tsx'

export interface PlanConfirmProps {
  entries: readonly ConfirmEntry[]
  /** 显示用：任务名、项目名、新任务、重叠块的查找。 */
  taskLabel: (block: DraftBlock) => string
  projectName: (id: Id | null) => string
  /** 这一项现在和哪些已有安排重叠（草案的校验结果，加上上一次确认时主进程报的）。 */
  overlapsOf: (block: DraftBlock) => readonly CalendarBlock[]
  /** 草案里其他建议块的说明（「09:30–11:30 · 实现最小对照」）。 */
  blockText: (index: number) => string
  busy: boolean
  onConfirm: (accepted: ReadonlySet<string>) => void
  onCancel: () => void
}

export function PlanConfirmDialog(props: PlanConfirmProps): ReactElement {
  const { entries, busy, onConfirm, onCancel } = props
  const t = useT()
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set())
  return (
    <Modal
      wide
      title={t('plan.confirm.title', { count: entries.length })}
      onClose={onCancel}
      footer={(
        <>
          <button type="button" className="db-button" onClick={onCancel}>{t('common.cancel')}</button>
          <button
            type="button"
            className="db-button db-button-primary"
            disabled={busy || entries.length === 0}
            data-autofocus=""
            onClick={() => {
              onConfirm(accepted)
            }}
          >
            {t('plan.confirm.create', { count: entries.length })}
          </button>
        </>
      )}
    >
      <p className="db-field-hint">{t('plan.confirm.hint')}</p>
      {entries.length === 0 ? <p className="db-empty db-empty-small">{t('plan.confirm.nothing')}</p> : null}
      <ol className="db-confirm-list" aria-label={t('plan.confirm.listLabel')}>
        {entries.map(entry => (
          <li key={entry.key} className="db-confirm-item" data-key={entry.key} data-pulled-in={entry.kind === 'newTask' && entry.pulledIn ? 'true' : undefined}>
            {entry.kind === 'newTask'
              ? <NewTaskEntry task={entry.task} pulledIn={entry.pulledIn} projectName={props.projectName} />
              : (
                <BlockEntry
                  {...props}
                  block={entry.block}
                  needsDecision={entry.needsDecision}
                  accepted={accepted.has(entry.key)}
                  onAccept={(value) => {
                    setAccepted((prev) => {
                      const next = new Set(prev)
                      if (value) next.add(entry.key)
                      else next.delete(entry.key)
                      return next
                    })
                  }}
                />
              )}
          </li>
        ))}
      </ol>
    </Modal>
  )
}

/** 候选新任务的全部字段：标题、项目、截止（规划不给截止日期）、预计，以及模型给的理由。 */
interface NewTaskEntryProps {
  task: DraftNewTask
  pulledIn: boolean
  projectName: (id: Id | null) => string
}

function NewTaskEntry({ task, pulledIn, projectName }: NewTaskEntryProps): ReactElement {
  const t = useT()
  const rows: FieldRow[] = [
    { label: t('task.form.name'), value: task.title },
    { label: t('task.project'), value: projectName(task.projectId) },
    { label: t('task.dueDate'), value: t('task.noDue') },
    { label: t('task.estimate'), value: task.estimateMinutes === null ? t('task.noEstimate') : t('common.minutes', { minutes: task.estimateMinutes }) },
  ]
  if (task.reason !== '') rows.push({ label: t('plan.reason'), value: task.reason, long: true })
  return (
    <>
      <p className="db-confirm-item-head">
        <span className="db-marker">{t('proposals.kind.create_task')}</span>
        <span className="db-proposal-title">{task.title}</span>
      </p>
      {pulledIn ? <p className="db-confirm-also">{t('proposals.alsoCreates', { title: task.title })}</p> : null}
      <FieldList rows={rows} />
    </>
  )
}

interface BlockEntryProps extends PlanConfirmProps {
  block: DraftBlock
  needsDecision: boolean
  accepted: boolean
  onAccept: (value: boolean) => void
}

function BlockEntry({ block, needsDecision, accepted, onAccept, taskLabel, overlapsOf, blockText }: BlockEntryProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const range = block.startAt === null || block.endAt === null ? t('plan.invalidTime') : datedRange(block.startAt, block.endAt, tz, today)
  const rows: FieldRow[] = [
    { label: t('block.task'), value: taskLabel(block) },
    {
      label: t('proposals.field.time'),
      value: block.startAt === null || block.endAt === null
        ? range
        : t('proposals.field.timeValue', { range, duration: formatDuration(locale, block.endAt - block.startAt) }),
    },
    { label: t('block.tz'), value: tz },
  ]
  if (block.reason !== '') rows.push({ label: t('plan.reason'), value: block.reason, long: true })
  const overlaps = overlapsOf(block)
  const others = block.errors.length > 0 || block.warnings.some(issue => issue.code === 'after-due-date')
  return (
    <>
      <p className="db-confirm-item-head">
        <span className="db-marker">{t('proposals.kind.create_time_block')}</span>
        <span className="db-proposal-title">{`${range} · ${taskLabel(block)}`}</span>
      </p>
      <FieldList rows={rows} />
      {others ? <IssueList block={block} overlaps={[]} blockText={blockText} showOverlap={false} /> : null}
      {needsDecision
        ? (
          <div className="db-proposal-issue" data-issue="needs-decision">
            <p>{t('plan.confirm.overlap')}</p>
            <OverlapList overlaps={overlaps} />
            {block.clashes.length === 0
              ? null
              : <ul className="db-overlap-list">{block.clashes.map(index => <li key={index}>{t('plan.issue.clash', { block: blockText(index) })}</li>)}</ul>}
            <label className="db-check-label">
              <input
                type="checkbox"
                checked={accepted}
                onChange={(event) => {
                  onAccept(event.target.checked)
                }}
              />
              {t('proposals.batch.createAnyway')}
            </label>
          </div>
        )
        : null}
    </>
  )
}
