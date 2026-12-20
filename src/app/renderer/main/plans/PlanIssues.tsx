// 规划建议块的程序校验结果（需求 P-02、P-04、AT-22，design-spec 10.8）：逐条写明原因——起止不合法、跨午夜、超出可用时间、
// 已经过去、任务不存在 / 已归档 / 已完成、与已有安排或草案里其他建议重叠（列出重叠的块），超过截止日期只是提醒；
// 模型引用了这次没有发送的来源（10.6）也只是提醒，规划建议本身不带来源。
// 模型自称「不冲突」不算数，这里只显示主进程按当前日历算出的结果。

import type { ReactElement } from 'react'
import type { BlockIssue, BlockIssueCode, CalendarBlock } from '../../../../shared/types.ts'
import type { UiKey } from '../../../../shared/i18n/ui.ts'
import { useT, type Translate } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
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
  /** 改这一条时放在表单上方的紧凑版：只列原因和重叠的块，没有「改时间」。 */
  compact?: boolean
  /** 确认不了的条目底部的「改时间」：直接打开这一条的编辑。 */
  onFix?: (() => void) | undefined
}

/**
 * 校验结果（V0.1.2 spec 5.12）：问题是一块橙色浅底加左 2px 橙线，标题分两种口吻——确认不了的「还不能确认」、
 * 有问题但能确认的「有问题：默认不勾选，由你决定」；提醒（晚于截止、无效来源）是一行三级灰字。
 */
export function IssueList({ block, overlaps, blockText, showOverlap, compact = false, onFix }: IssueListProps): ReactElement | null {
  const t = useT()
  const overlap = showOverlap && (block.overlapIds.length > 0 || block.clashes.length > 0)
  const reminders = block.warnings.filter(issue => issue.code === 'after-due-date')
  const invalidSources = block.invalidSources.length
  if (block.errors.length === 0 && !overlap && reminders.length === 0 && invalidSources === 0) return null
  const problem = block.errors.length > 0 || overlap
  let head = t('plan.issueHead.problem')
  if (compact) head = t('plan.issueHead.editing')
  else if (block.blocked) head = t('plan.issueHead.blocked')
  return (
    <>
      {problem
        ? (
          <div
            className="db-plan-issue"
            role="group"
            aria-label={t('plan.issues')}
            data-severity={block.blocked ? 'error' : 'warning'}
            data-compact={compact ? '' : undefined}
          >
            <div className="db-plan-issue-head">
              <Icon name="warning" />
              {head}
            </div>
            <ul className="db-plan-issue-list">
              {block.errors.map(issue => (
                <li key={issue.code} data-issue={issue.code}>{planIssueText(t, issue)}</li>
              ))}
              {overlap
                ? (
                  <li data-issue="overlap">
                    {/* 只和草案里另一条重叠时没有已有安排，不写「与已有安排重叠：」。 */}
                    {block.overlapIds.length > 0
                      ? (
                        <>
                          <span>{t('plan.issue.overlap')}</span>
                          <div className="db-plan-overlaps"><OverlapList overlaps={overlaps} /></div>
                          {block.overlapIds.length > overlaps.length ? <span className="db-field-hint">{t('plan.issue.overlapUnknown')}</span> : null}
                        </>
                      )
                      : null}
                    {block.clashes.map(index => <div key={index} data-issue="clash">{t('plan.issue.clash', { block: blockText(index) })}</div>)}
                  </li>
                )
                : null}
            </ul>
            {!compact && block.blocked
              ? (
                <div className="db-plan-issue-actions">
                  <span>{t('plan.blockedHint')}</span>
                  {onFix === undefined ? null : <Button size="sm" label={t('plan.fix')} tabIndex={-1} onClick={onFix} />}
                </div>
              )
              : null}
          </div>
        )
        : null}
      {compact
        ? null
        : reminders.map(issue => (
          <div key={issue.code} className="db-plan-remind" data-severity="reminder">
            <Icon name="info" className="db-icon-12" />
            <span>{planIssueText(t, issue)}</span>
          </div>
        ))}
      {compact || invalidSources === 0
        ? null
        : (
          <div className="db-plan-remind" data-severity="reminder">
            <Icon name="info" className="db-icon-12" />
            <span>{t('plan.issue.invalidSources', { count: invalidSources })}</span>
          </div>
        )}
    </>
  )
}
