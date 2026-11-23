// 复盘的六个部分（需求 V-03、V-04、V-05、5.8，design-spec 10.6、10.7）：
// - 每条：编辑过的标「已编辑」，可以查看模型原文；可以编辑（存进这一版，原文保留）；
// - 观察、解释、未知分开标出（「记录中的」「模型解读，待核实」「可能原因，待核实」「未知」），不只靠颜色；
// - 来源以芯片显示（「记录 10:42」「时间块 11-12 14:00」），点开到原文所在的页面，状态按快照比对：正常 / 已修改 / 来源已删除（AT-19）；
//   引用了这次材料以外的 ID 的标「来源无效」，事实回顾里没有任何有效来源的标「缺少来源」，都提供「重新生成」（10.6）；
// - 可选下一步：「作为任务」「保留为认识」生成待确认的行动建议（V-05），没选的不入库。

import { useId, useState, type ReactElement } from 'react'
import { tCommon } from '../../../../shared/i18n/common.ts'
import type { ProposalView, ReviewDetail, ReviewVersion } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { openSource } from '../ai/sources.ts'
import { useDirtyReport, type ReportDirty } from '../ai/VersionSelect.tsx'
import { useController, useToday } from '../hooks.ts'
import {
  chipText, itemChips, KIND_KEYS, SECTION_KEYS, sectionItems, type NextStepAs, type ReviewItemView, type SourceChip,
} from './review-model.ts'

export interface SectionsProps {
  detail: ReviewDetail
  version: ReviewVersion
  /** 只看一天的复盘：芯片上只写时刻。 */
  oneDay: boolean
  /** 有无效来源、缺少来源时的「重新生成」；生成进行中时不传。 */
  onRegenerate: (() => void) | null
  /** 编辑框的文字相对打开时有改动：页面据此固定在这一版，不让新版本盖掉（useVersionHold）。 */
  onDirtyChange: ReportDirty
}

export function ReviewSections(props: SectionsProps): ReactElement {
  const t = useT()
  return (
    <div className="db-review-sections">
      {(['goal', 'facts', 'practices', 'explanations', 'questions', 'nextSteps'] as const).map((section) => {
        const items = sectionItems(props.version, section)
        const id = `db-review-${section}`
        return (
          <section key={section} className="db-section db-review-section" data-section={section} aria-labelledby={id}>
            <h2 className="db-section-title" id={id}>{t(SECTION_KEYS[section])}</h2>
            {section === 'goal' && props.version.output.goal.missing ? <p className="db-notice" role="note">{t('review.goalMissing')}</p> : null}
            {items.length === 0 || (section === 'goal' && items[0]?.text === '')
              ? <p className="db-empty db-empty-small">{t('review.sectionEmpty')}</p>
              : (
                <ul className="db-review-items">
                  {items.map(item => <ReviewItemRow key={item.key} item={item} {...props} />)}
                </ul>
              )}
          </section>
        )
      })}
    </div>
  )
}

function ReviewItemRow(props: SectionsProps & { item: ReviewItemView }): ReactElement {
  const { item, detail, version, oneDay, onRegenerate, onDirtyChange } = props
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const originalId = useId()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showOriginal, setShowOriginal] = useState(false)
  const chips = itemChips(item, detail.sources)
  const problem = item.invalidSources.length > 0 || item.missingSources
  useDirtyReport(item.key, editing && text !== item.text, onDirtyChange)

  const save = async (): Promise<void> => {
    if (text.trim() === '') {
      setError(t('review.editEmpty'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await controller.api.call('reviews.editItem', { versionId: version.id, section: item.section, index: item.index, text })
      controller.bump(['reviews'])
      setEditing(false)
      controller.toast(t('review.edited'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  return (
    <li
      className="db-review-item"
      data-key={item.key}
      data-kind={item.kind ?? undefined}
      data-edited={item.edit === null ? undefined : 'true'}
      data-problem={problem ? 'true' : undefined}
    >
      <div className="db-review-item-head">
        {item.kind === null ? null : <span className="db-marker db-review-kind" data-kind={item.kind}>{t(KIND_KEYS[item.kind])}</span>}
        {editing
          ? null
          : <p className="db-review-text db-prewrap">{item.text}</p>}
      </div>
      {editing
        ? (
          <form
            className="db-form db-review-edit"
            onSubmit={(event) => {
              event.preventDefault()
              run(save())
            }}
          >
            <textarea
              className="db-textarea"
              rows={3}
              aria-label={t('review.editLabel', { section: t(SECTION_KEYS[item.section]) })}
              value={text}
              autoFocus
              onChange={(event) => {
                setText(event.target.value)
              }}
            />
            <p className="db-field-hint">{t('review.editHint')}</p>
            {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
            <div className="db-row">
              <button type="submit" className="db-button db-button-primary" disabled={saving}>{t('common.save')}</button>
              <button
                type="button"
                className="db-button"
                onClick={() => {
                  setEditing(false)
                  setText(item.text)
                  setError(null)
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )
        : null}
      {chips.length === 0
        ? null
        : (
          <ul className="db-chips" aria-label={t('review.sources')}>
            {chips.map(chip => <ChipItem key={chip.id} chip={chip} oneDay={oneDay} />)}
          </ul>
        )}
      {problem
        ? (
          <p className="db-review-problem" data-issue={item.missingSources ? 'missing-sources' : 'invalid-sources'}>
            {item.invalidSources.length > 0 ? <span>{t('review.invalidSources', { count: item.invalidSources.length })}</span> : null}
            {item.missingSources ? <span>{t('review.missingSources')}</span> : null}
            {onRegenerate === null ? null : <button type="button" className="db-link" onClick={onRegenerate}>{t('review.regenerate')}</button>}
          </p>
        )
        : null}
      {item.edit === null
        ? null
        : (
          <div className="db-review-edited">
            <span className="db-marker" data-mark="edited">{t('review.editedMark')}</span>
            <button
              type="button"
              className="db-link"
              aria-expanded={showOriginal}
              aria-controls={showOriginal ? originalId : undefined}
              onClick={() => {
                setShowOriginal(value => !value)
              }}
            >
              {showOriginal ? t('review.hideOriginal') : t('review.showOriginal')}
            </button>
            {showOriginal
              ? (
                <blockquote className="db-review-original db-prewrap" id={originalId} aria-label={t('review.originalLabel')}>
                  {item.original}
                </blockquote>
              )
              : null}
          </div>
        )}
      <div className="db-row db-review-actions">
        {editing
          ? null
          : (
            <button
              type="button"
              className="db-link"
              onClick={() => {
                setText(item.text)
                setEditing(true)
              }}
            >
              {t('common.edit')}
            </button>
          )}
        {item.section === 'nextSteps' ? <NextStepActions item={item} version={version} /> : null}
      </div>
    </li>
  )
}

const CHIP_STATE_CLASS: Record<SourceChip['state'], string> = { ok: '', modified: ' db-chip-modified', deleted: ' db-chip-deleted', invalid: ' db-chip-invalid' }

/** 一个来源芯片：正常、已修改的可以点开原文；已删除、无效的只显示，并写明状态（不只靠颜色）。 */
function ChipItem({ chip, oneDay }: { chip: SourceChip; oneDay: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const today = useToday()
  const text = chipText(t, chip, oneDay, today)
  let status: string | null = null
  if (chip.state === 'modified') status = tCommon(locale, 'sourceStatus.modified')
  else if (chip.state === 'deleted') status = tCommon(locale, 'sourceStatus.deleted')
  const label = status === null ? text : `${text} · ${status}`
  const openType = chip.openType
  return (
    <li className={`db-source-chip${CHIP_STATE_CLASS[chip.state]}`} data-state={chip.state}>
      {openType === null
        ? <span className="db-source-chip-text">{text}</span>
        : (
          <button
            type="button"
            className="db-source-chip-text db-link"
            aria-label={t('review.openSource', { source: label })}
            onClick={() => {
              run(openSource(controller, openType, chip.id))
            }}
          >
            {text}
          </button>
        )}
      {status === null ? null : <span className="db-source-chip-status">{status}</span>}
    </li>
  )
}

const PROPOSED_KEYS = {
  pending: 'review.nextStep.pending',
  created: 'review.nextStep.created',
  rejected: 'review.nextStep.rejected',
} as const

/**
 * 下一步承接（V-05）：「作为任务」「保留为认识」各生成一条待确认的行动建议（来源是这一版复盘，主进程按确定的幂等键去重，
 * 重复点击返回同一条，审查 SEC-07）。点过之后写明它现在的状态，可以去待确认页查看。
 */
function NextStepActions({ item, version }: { item: ReviewItemView; version: ReviewVersion }): ReactElement {
  const controller = useController()
  const t = useT()
  const [busy, setBusy] = useState<NextStepAs | null>(null)
  const [proposed, setProposed] = useState<Partial<Record<NextStepAs, ProposalView>>>({})

  const propose = async (as: NextStepAs): Promise<void> => {
    setBusy(as)
    try {
      const view = await controller.api.call('reviews.proposeNextStep', { versionId: version.id, index: item.index, as })
      setProposed(prev => ({ ...prev, [as]: view }))
      controller.bump(['proposals'])
      controller.toast(as === 'task' ? t('review.nextStep.toastTask') : t('review.nextStep.toastInsight'), 'info', {
        label: t('proposals.view'),
        run: () => {
          controller.navigate({ name: 'proposals', tab: view.proposal.status === 'pending' ? 'pending' : 'processed' })
        },
      })
    } catch (failure: unknown) {
      controller.toastError(failure)
    } finally {
      setBusy(null)
    }
  }

  return (
    <span className="db-row db-next-step-actions">
      {(['task', 'insight'] as const).map((as) => {
        const view = proposed[as]
        if (view !== undefined) {
          const status = view.proposal.status
          return (
            <button
              key={as}
              type="button"
              className="db-link"
              data-proposed={as}
              onClick={() => {
                controller.navigate({ name: 'proposals', tab: status === 'pending' ? 'pending' : 'processed' })
              }}
            >
              {t(PROPOSED_KEYS[status], { kind: as === 'task' ? t('review.nextStep.asTask') : t('review.nextStep.asInsight') })}
            </button>
          )
        }
        return (
          <button
            key={as}
            type="button"
            className="db-button db-button-small"
            disabled={busy !== null}
            onClick={() => {
              run(propose(as))
            }}
          >
            {as === 'task' ? t('review.nextStep.asTask') : t('review.nextStep.asInsight')}
          </button>
        )
      })}
    </span>
  )
}
