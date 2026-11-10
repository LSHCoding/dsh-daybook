// 规划建议块的程序校验结果（需求 P-02、P-04、AT-22，design-spec 10.8）：逐条写明原因——起止不合法、跨午夜、超出可用时间、
// 已经过去、任务不存在 / 已归档 / 已完成、与已有安排或草案里其他建议重叠（列出重叠的块），超过截止日期只是提醒；
// 模型引用了这次没有发送的来源（10.6）也只是提醒，规划建议本身不带来源。
// 模型自称「不冲突」不算数，这里只显示主进程按当前日历算出的结果。

import type { ReactElement } from 'react'
import type { BlockIssue, BlockIssueCode, CalendarBlock } from '../../../../shared/types.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { useT, type Translate } from '../../i18n.ts'
import { OverlapList } from '../proposals/ProposalCard.tsx'
import type { DraftBlock } from './plan-model.ts'

const ISSUE_KEYS: Record<BlockIssueCode, UiKey> = {
  'invalid-range': 'plan.issue.invalid-range',
  'crosses-midnight': 'plan.issue.crosses-midnight',
  'task-required': 'plan.issue.task-required',
  'title-required': 'plan.issue.title-required',
  'task-archived': 'plan.issue.task-archived',
  'task-missing': 'plan.issue.task-missing',
  'task-done': 'plan.issue.task-done',
  'overlap': 'plan.issue.overlap',
  'after-due-date': 'plan.issue.after-due-date',
  'in-past': 'plan.issue.in-past',
  'outside-window': 'plan.issue.outside-window',
}

export function planIssueText(t: Translate, issue: BlockIssue): string {
  return t(ISSUE_KEYS[issue.code], { date: issue.detail ?? '' })
}

export interface IssueListProps {
  block: DraftBlock
  /** 重叠的已有时间块（按 ID 查到的）。 */
  overlaps: readonly CalendarBlock[]
  /** 草案里其他建议块的说明。 */
  blockText: (index: number) => string
  /** 确认清单里重叠另有「仍然创建」那一块，不在这里重复。 */
  showOverlap: boolean
}

export function IssueList({ block, overlaps, blockText, showOverlap }: IssueListProps): ReactElement | null {
  const t = useT()
  const overlap = showOverlap && (block.overlapIds.length > 0 || block.clashes.length > 0)
  const reminders = block.warnings.filter(issue => issue.code === 'after-due-date')
  const invalidSources = block.invalidSources.length
  if (block.errors.length === 0 && !overlap && reminders.length === 0 && invalidSources === 0) return null
  return (
    <ul className="db-plan-issues" aria-label={t('plan.issues')}>
      {block.errors.map(issue => (
        <li key={issue.code} className="db-plan-issue" data-issue={issue.code} data-severity="error">{planIssueText(t, issue)}</li>
      ))}
      {overlap
        ? (
          <li className="db-plan-issue" data-issue="overlap" data-severity="warning">
            <span>{t('plan.issue.overlap')}</span>
            <OverlapList overlaps={overlaps} />
            {block.overlapIds.length > overlaps.length ? <span className="db-field-hint">{t('plan.issue.overlapUnknown')}</span> : null}
            {block.clashes.length === 0
              ? null
              : <ul className="db-overlap-list">{block.clashes.map(index => <li key={index}>{t('plan.issue.clash', { block: blockText(index) })}</li>)}</ul>}
          </li>
        )
        : null}
      {reminders.map(issue => (
        <li key={issue.code} className="db-plan-issue" data-issue={issue.code} data-severity="reminder">{planIssueText(t, issue)}</li>
      ))}
      {invalidSources === 0
        ? null
        : <li className="db-plan-issue" data-issue="invalid-sources" data-severity="reminder">{t('plan.issue.invalidSources', { count: invalidSources })}</li>}
    </ul>
  )
}
