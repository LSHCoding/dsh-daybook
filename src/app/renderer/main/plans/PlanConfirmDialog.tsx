// 规划的「确认所选」清单（需求 P-03、4.6 第 6、7 步，design-spec 10.8、10.9；V0.1.2 spec 5.12）：确认前列出将创建的每一项——
// 候选新任务列出全部字段（被勾选的时间块引用、没勾的新任务一起带上，写明「将同时创建任务『X』」），时间块写明时间、任务和理由；
// 与已有安排或这一批里其他建议重叠的条目列出重叠的块，逐条选「仍然创建」才会创建（AT-22：已有安排从不被移动或删除）；
// 超出窗口、任务已完成这类问题照样列出来，由用户决定。确认时主进程按当前日历重新校验（AT-23）。
// 外框和列表和待确认的 ConfirmListDialog 一样（.db-clist），条目是规划自己的（草案条目不是 ProposalView）。

import { useState, type ReactElement } from 'react'
import { formatDuration } from '../../../../shared/i18n/common.ts'
import type { CalendarBlock, Id } from '../../../../shared/types.ts'
import { datedRange } from '../../format.ts'
import { useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Checkbox } from '../../ui/Checkbox.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { useMain, useToday } from '../hooks.ts'
import { OverlapList, TypeLabel } from '../proposals/ProposalCard.tsx'
import type { FieldRow } from '../proposals/proposal-model.ts'
import type { ConfirmEntry, DraftBlock, DraftNewTask } from './plan-model.ts'
import { planIssueText } from './PlanIssues.tsx'

export interface PlanConfirmProps {
  entries: readonly ConfirmEntry[]
  /** 显示用：任务名、项目名、新任务、重叠块的查找。 */
  taskLabel: (block: DraftBlock) => string
  projectName: (id: Id | null) => string
  /** 这一项现在和哪些已有安排重叠（草案的校验结果，加上上一次确认时主进程报的）。 */
  overlapsOf: (block: DraftBlock) => readonly CalendarBlock[]
  /** 草案里其他建议块的说明（「09:30–11:30 · 实现最小对照」）。 */
  blockText: (index: number) => string
  /** 打开时就勾上「仍然创建」的条目（结果里「勾上并重新确认」带来的那一条）。 */
  initialAccepted?: ReadonlySet<string>
  busy: boolean
  onConfirm: (accepted: ReadonlySet<string>) => void
  onCancel: () => void
}

export function PlanConfirmDialog(props: PlanConfirmProps): ReactElement {
  const { entries, busy, onConfirm, onCancel, initialAccepted } = props
  const t = useT()
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(() => initialAccepted ?? new Set())
  const focusKey = initialAccepted === undefined ? undefined : [...initialAccepted][0]
  return (
    <Modal
      wide
      title={t('plan.confirm.title', { count: entries.length })}
      onClose={onCancel}
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={onCancel} />
          <Button
            variant="primary"
            label={t('plan.confirm.create', { count: entries.length })}
            disabled={busy || entries.length === 0}
            // 从结果里「勾上并重新确认」打开时，焦点在那一条的「仍然创建」上；其余时候在确认按钮上。
            {...(focusKey === undefined ? { 'data-autofocus': '' } : {})}
            onClick={() => {
              onConfirm(accepted)
            }}
          />
        </>
      )}
    >
      <p className="db-field-hint">{t('plan.confirm.hint')}</p>
      {entries.length === 0 ? <p className="db-plan-clist-empty">{t('plan.confirm.nothing')}</p> : null}
      <ol className="db-clist" aria-label={t('plan.confirm.listLabel')}>
        {entries.map((entry, index) => (
          <li key={entry.key} className="db-clist-item" data-key={entry.key} data-implied={entry.kind === 'newTask' && entry.pulledIn ? '' : undefined}>
            <span className="db-clist-num">{index + 1}</span>
            <div>
              {entry.kind === 'newTask'
                ? <NewTaskEntry task={entry.task} pulledIn={entry.pulledIn} projectName={props.projectName} />
                : (
                  <BlockEntry
                    {...props}
                    block={entry.block}
                    needsDecision={entry.needsDecision}
                    accepted={accepted.has(entry.key)}
                    autoFocus={entry.key === focusKey}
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
            </div>
          </li>
        ))}
      </ol>
    </Modal>
  )
}

function Fields({ rows }: { rows: ReadonlyArray<FieldRow & { issue?: boolean }> }): ReactElement {
  return (
    <dl className="db-clist-fields">
      {rows.map(row => (
        <div key={row.label} style={{ display: 'contents' }}>
          <dt>{row.label}</dt>
          <dd className={row.issue === true ? 'db-plan-clist-issue' : undefined}>{row.value}</dd>
        </div>
      ))}
    </dl>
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
      <div className="db-clist-title">
        <TypeLabel kind="create_task" />
        {task.title}
      </div>
      {pulledIn ? <div className="db-pcard-cannot" style={{ whiteSpace: 'normal' }}>{t('proposals.alsoCreates', { title: task.title })}</div> : null}
      <Fields rows={rows} />
    </>
  )
}

interface BlockEntryProps extends PlanConfirmProps {
  block: DraftBlock
  needsDecision: boolean
  accepted: boolean
  autoFocus: boolean
  onAccept: (value: boolean) => void
}

function BlockEntry({
  block, needsDecision, accepted, autoFocus, onAccept, taskLabel, overlapsOf, blockText,
}: BlockEntryProps): ReactElement {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const range = block.startAt === null || block.endAt === null ? t('plan.invalidTime') : datedRange(block.startAt, block.endAt, tz, today)
  const rows: Array<FieldRow & { issue?: boolean }> = [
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
  // 重叠之外的问题（超出窗口、任务已完成……）和超过截止日期的提醒，照样列出来。
  const others = [...block.errors, ...block.warnings.filter(issue => issue.code === 'after-due-date')]
  if (others.length > 0) rows.push({ label: t('plan.issues'), value: others.map(issue => planIssueText(t, issue)).join('\n'), issue: true })
  const overlaps = overlapsOf(block)
  // 只和草案里的另一条重叠（没有已有安排）时，勾选文字换成对应的说法。
  const anywayLabel = block.overlapIds.length === 0 && block.clashes.length > 0
    ? t('plan.confirm.createAnywayClash')
    : t('proposals.batch.createAnyway')
  return (
    <>
      <div className="db-clist-title">
        <TypeLabel kind="create_time_block" />
        {`${range} · ${taskLabel(block)}`}
      </div>
      <Fields rows={rows} />
      {needsDecision
        ? (
          <>
            <div className="db-field-hint db-clist-hint">
              <OverlapList overlaps={overlaps} />
              {block.clashes.length === 0
                ? null
                : <ul>{block.clashes.map(index => <li key={index}>{t('plan.issue.clash', { block: blockText(index) })}</li>)}</ul>}
            </div>
            <label className="db-check-line db-clist-overlap">
              <Checkbox
                checked={accepted}
                label={anywayLabel}
                {...(autoFocus ? { 'data-autofocus': '' } : {})}
                onChange={onAccept}
              />
              {anywayLabel}
            </label>
            {accepted ? null : <div className="db-field-hint db-clist-hint">{t('plan.confirm.anywayNote')}</div>}
          </>
        )
        : null}
    </>
  )
}
