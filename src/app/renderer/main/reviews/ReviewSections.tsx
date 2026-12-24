// 复盘的六个部分（需求 V-03、V-04、V-05、5.8，design-spec 10.6、10.7；V0.1.2 spec 5.6）：
// - 每条：编辑过的标「你改过」，可以查看模型原文；可以编辑（存进这一版，原文保留）；
// - 观察、解释、未知分开标出（「想法里的」「模型解读，待核实」「可能原因，待核实」「未知」），不只靠颜色；
// - 来源是条目后面的编号（Cite），点开预览浮层、再「打开原文」到原文所在的页面；文末的「来源」节按编号列出，状态按快照比对：
//   正常 / 原文已改过 / 来源已删除（AT-19）；引用了这次材料以外的 ID 的是「!」，事实回顾里没有任何有效来源的条目标「缺少来源」（10.6）；
// - 可选下一步：「转成任务建议」「保留为认识」生成待确认的行动建议（V-05），没选的不入库。

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { Id, ProposalStatus, ReviewDetail, ReviewVersion } from '../../../../shared/types.ts'
import { errorInfoOf, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { dateTimeLabel } from '../../format.ts'
import { Button } from '../../ui/Button.tsx'
import { Cite } from '../../ui/Cite.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { Sparkle } from '../../ui/AiMark.tsx'
import { openSource } from '../ai/sources.ts'
import { useDirtyReport, type ReportDirty } from '../ai/VersionSelect.tsx'
import { useController, useMain, useToday } from '../hooks.ts'
import {
  chipText, itemChips, KIND_KEYS, SECTION_KEYS, sectionItems, type ItemKind, type NextStepAs, type ReviewItemView, type SourceChip,
} from './review-model.ts'
import { pluralUiKey } from '../../../../shared/i18n/ui.ts'

export interface SectionsProps {
  detail: ReviewDetail
  version: ReviewVersion
  /** 只看一天的复盘：来源上只写时刻。 */
  oneDay: boolean
  /** 编辑框的文字相对打开时有改动：页面据此固定在这一版，不让新版本盖掉（useVersionHold）。 */
  onDirtyChange: ReportDirty
  /** 页头「⋯」里的「查看模型原文」：所有改过的条目都展开原文。 */
  showOriginals: boolean
}

const SECTION_ORDER = ['goal', 'facts', 'practices', 'explanations', 'questions', 'nextSteps'] as const

const KIND_ICONS: Record<ItemKind, 'dot' | 'half' | 'ring'> = { observed: 'dot', interpretation: 'half', hypothesis: 'half', unknown: 'ring' }

/** 各个来源的编号：按在正文里第一次出现的顺序排。同一个来源在不同条目里是同一个编号。 */
function numberSources(version: ReviewVersion, sources: ReviewDetail['sources']): { order: SourceChip[]; numbers: Map<Id, number> } {
  const numbers = new Map<Id, number>()
  const order: SourceChip[] = []
  for (const section of SECTION_ORDER) {
    for (const item of sectionItems(version, section)) {
      for (const chip of itemChips(item, sources)) {
        if (numbers.has(chip.id)) continue
        numbers.set(chip.id, order.length + 1)
        order.push(chip)
      }
    }
  }
  return { order, numbers }
}

export function ReviewSections(props: SectionsProps): ReactElement {
  const t = useT()
  const { detail, version, oneDay } = props
  const { order, numbers } = useMemo(() => numberSources(version, detail.sources), [version, detail.sources])
  return (
    <>
      {SECTION_ORDER.map((section) => {
        const items = sectionItems(version, section)
        const id = `db-review-${section}`
        const empty = items.length === 0 || (section === 'goal' && items[0]?.text === '')
        return (
          <section key={section} className="db-review-sec" data-section={section} aria-labelledby={id}>
            <h2 className="db-review-sec-title" id={id}>
              {t(SECTION_KEYS[section])}
              {(section === 'facts' || section === 'nextSteps') && !empty ? <span className="db-count">{items.length}</span> : null}
            </h2>
            {section === 'goal' && version.output.goal.missing
              ? <div className="db-review-goal-missing"><Notice role="note">{t('review.goalMissing')}</Notice></div>
              : null}
            {empty
              ? <div className="db-review-empty">{t('review.sectionEmpty')}</div>
              : (
                <div className="db-review-items">
                  {items.map(item => <ReviewItemRow key={item.key} item={item} numbers={numbers} {...props} />)}
                </div>
              )}
          </section>
        )
      })}
      {order.length === 0 ? null : <SourceList chips={order} numbers={numbers} oneDay={oneDay} />}
    </>
  )
}

function ReviewItemRow(props: SectionsProps & { item: ReviewItemView; numbers: Map<Id, number> }): ReactElement {
  const { item, detail, version, oneDay, onDirtyChange, showOriginals, numbers } = props
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const originalId = useId()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.text)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 单条的原文开关是三态：null 跟随页头的「查看模型原文」，点一下写入和当前显示相反的值，
  // 这样页头打开时单条的「收起原文」也能收起这一条。
  const [showOriginal, setShowOriginal] = useState<boolean | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  // 退出编辑（保存、取消、Esc）后编辑框卸载，焦点要回到「编辑这一条」。
  const restoreFocus = useRef(false)
  const chips = itemChips(item, detail.sources)
  const problem = item.invalidSources.length > 0 || item.missingSources
  const originalShown = showOriginal ?? showOriginals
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
      restoreFocus.current = true
      setEditing(false)
      controller.toast(t('review.edited'))
    } catch (failure: unknown) {
      setError(describeError(locale, errorInfoOf(failure)))
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    if (editing || !restoreFocus.current) return
    restoreFocus.current = false
    editButton.current?.focus()
  }, [editing])

  const cancel = (): void => {
    restoreFocus.current = true
    setEditing(false)
    setText(item.text)
    setError(null)
  }

  if (editing) {
    return (
      <div className="db-review-item" data-key={item.key} data-editing="">
        <form
          className="db-review-editor"
          onSubmit={(event) => {
            event.preventDefault()
            run(save())
          }}
          // Esc 收起行内编辑（spec 4.17 逐层关闭）；输入法组字中的 Esc 是取消组字，跳过。
          onKeyDown={(event: KeyboardEvent<HTMLFormElement>) => {
            if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event.nativeEvent)) return
            event.preventDefault()
            event.stopPropagation()
            cancel()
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
          {error === null ? null : <p className="db-form-error" role="alert">{error}</p>}
          <div className="db-review-editor-foot">
            <span className="db-field-hint">{t('review.editHint')}</span>
            <Button
              label={t('common.cancel')}
              size="sm"
              onClick={cancel}
            />
            <Button label={t('common.save')} type="submit" variant="primary" size="sm" disabled={saving} />
          </div>
        </form>
      </div>
    )
  }

  return (
    <div
      className={`db-review-item${item.section === 'questions' ? ' db-review-question' : ''}`}
      data-key={item.key}
      data-kind={item.kind ?? undefined}
      data-edited={item.edit === null ? undefined : ''}
      data-problem={problem ? (item.invalidSources.length > 0 ? 'invalid' : 'missing') : undefined}
    >
      {item.section === 'questions' ? <span className="db-review-q-mark" aria-hidden="true">?</span> : null}
      {item.kind === null
        ? null
        : (
          <span className="db-review-kind" data-kind={item.kind}>
            <Icon name={KIND_ICONS[item.kind]} />
            {t(KIND_KEYS[item.kind])}
          </span>
        )}
      <span className="db-review-text db-prewrap">{item.text}</span>
      {chips.map(chip => <SourceCite key={chip.id} chip={chip} n={numbers.get(chip.id) ?? 0} oneDay={oneDay} />)}
      {problem
        ? (
          <p className="db-review-problem" data-issue={item.invalidSources.length > 0 ? 'invalid-sources' : 'missing-sources'}>
            <Icon name="warning" className="db-icon-12" />
            {item.invalidSources.length > 0 ? <span>{t('review.invalidSources', { count: item.invalidSources.length })}</span> : null}
            {item.missingSources ? <span>{t('review.missingSources')}</span> : null}
          </p>
        )
        : null}
      {item.edit === null
        ? null
        : (
          <>
            <div className="db-review-edited">
              <Icon name="pencil" className="db-icon-12" />
              <span>{t('review.editedAt', { time: dateTimeLabel(item.edit.editedAt, tz, today) })}</span>
              <button
                type="button"
                className="db-btn db-btn-quiet"
                aria-expanded={originalShown}
                aria-controls={originalShown ? originalId : undefined}
                onClick={() => {
                  setShowOriginal(!originalShown)
                }}
              >
                {originalShown ? t('review.hideOriginal') : t('review.showOriginal')}
              </button>
            </div>
            {originalShown
              ? (
                <div className="db-review-original db-prewrap" id={originalId} role="group" aria-label={t('review.originalLabel')}>
                  <span className="db-ai-mark"><Sparkle />{t('review.originalMark')}</span>
                  {item.original}
                </div>
              )
              : null}
          </>
        )}
      {item.section === 'nextSteps' ? <NextStepActions item={item} version={version} statuses={detail.nextSteps} /> : null}
      <span className="db-review-tools">
        <Button
          ref={editButton}
          label={t('review.editItem')}
          iconOnly
          icon="pencil"
          size="sm"
          onClick={() => {
            setText(item.text)
            setEditing(true)
          }}
        />
      </span>
    </div>
  )
}

/** 一条来源的名字：「记录 11-11 10:42」。 */
function useChipText(chip: SourceChip, oneDay: boolean): string {
  const t = useT()
  const today = useToday()
  return chipText(t, chip, oneDay, today)
}

/** 条目后面的来源编号：点开预览浮层（类型、时间、状态），能打开的再给「打开原文」。 */
function SourceCite({ chip, n, oneDay }: { chip: SourceChip; n: number; oneDay: boolean }): ReactElement {
  const controller = useController()
  const t = useT()
  const [open, setOpen] = useState(false)
  const text = useChipText(chip, oneDay)
  const state = chip.state === 'ok' ? undefined : chip.state
  const ref = chip.ref
  const typeName = text.slice(0, text.indexOf(' ') === -1 ? text.length : text.indexOf(' '))
  const detail = text.slice(typeName.length).trim()
  const openType = chip.openType
  return (
    <Popover
      open={open}
      onClose={() => {
        setOpen(false)
      }}
      label={t('review.sourceDetail', { n })}
      className="db-cite-preview"
      trigger={(
        <Cite
          n={n}
          state={state}
          label={text}
          expanded={open}
          onClick={() => {
            setOpen(value => !value)
          }}
        />
      )}
    >
      <div className="db-cite-preview-meta">
        <b style={{ color: 'var(--db-text)', fontWeight: 600 }}>{typeName}</b>
        {detail === '' ? null : <span>{detail}</span>}
        {state === undefined ? null : <span data-state={state}>{t(`review.sourceStatus.${state}`)}</span>}
      </div>
      {ref?.title === undefined ? null : <div className="db-cite-preview-body">{ref.title}</div>}
      {openType === null
        ? null
        : (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="db-btn db-btn-sm db-btn-quiet"
              style={{ color: 'var(--db-accent)' }}
              data-autofocus=""
              onClick={() => {
                setOpen(false)
                run(openSource(controller, openType, chip.id, t('nav.reviews')))
              }}
            >
              {t('review.openOriginal')}
            </button>
          </div>
        )}
    </Popover>
  )
}

/** 文末的来源：按编号列出，状态写字（原文已改过 / 来源已删除 / 来源无效）。 */
function SourceList({ chips, numbers, oneDay }: { chips: SourceChip[]; numbers: Map<Id, number>; oneDay: boolean }): ReactElement {
  const t = useT()
  const locale = useLocale()
  const count = (state: SourceChip['state']): number => chips.filter(chip => chip.state === state).length
  const meta = [
    t(pluralUiKey(locale, 'review.sourcesHead', chips.length), { count: chips.length }),
    count('modified') > 0 ? t('review.sourcesModified', { count: count('modified') }) : '',
    count('deleted') > 0 ? t('review.sourcesDeleted', { count: count('deleted') }) : '',
    count('invalid') > 0 ? t('review.sourcesInvalid', { count: count('invalid') }) : '',
  ].filter(part => part !== '').join(' · ')
  return (
    <section className="db-sources" aria-label={t('review.sources')}>
      <div className="db-section-head">
        <span className="db-section-title">{t('review.sources')}</span>
        <span className="db-section-meta">{meta}</span>
      </div>
      {chips.map(chip => <SourceRow key={chip.id} chip={chip} n={numbers.get(chip.id) ?? 0} oneDay={oneDay} />)}
    </section>
  )
}

const STATE_COLOR = { modified: '--db-orange', deleted: '--db-text-3', invalid: '--db-red' } as const

function SourceRow({ chip, n, oneDay }: { chip: SourceChip; n: number; oneDay: boolean }): ReactElement {
  const t = useT()
  const text = useChipText(chip, oneDay)
  const state = chip.state === 'ok' ? undefined : chip.state
  const typeName = text.slice(0, text.indexOf(' ') === -1 ? text.length : text.indexOf(' '))
  const detail = text.slice(typeName.length).trim()
  return (
    <div className="db-source" data-state={chip.state}>
      <span><span className="db-cite" data-state={state}>{state === 'invalid' ? '!' : n}</span></span>
      <span>
        <b>{typeName}</b>
        {detail === '' ? null : ` ${detail}`}
        {state === undefined ? null : <span style={{ color: `var(${STATE_COLOR[state]})` }}>{` · ${t(`review.sourceStatus.${state}`)}`}</span>}
      </span>
    </div>
  )
}

/**
 * 下一步承接（V-05）：「转成任务建议」「保留为认识」各生成一条待确认的行动建议（来源是这一版复盘，主进程按确定的幂等键去重，
 * 重复点击返回同一条，审查 SEC-07）。转过的换成状态牌（等确认是沙漏、确认后是对勾、被拒绝是叉），可以去待确认页查看。
 * 状态以主进程随复盘详情给的为准（detail.nextSteps）：离开页面再回来、在待确认页确认或拒绝以后都是现在的样子；
 * 刚点完、详情还没重读回来的这一瞬用本地记下的。
 */
function NextStepActions({ item, version, statuses }: {
  item: ReviewItemView
  version: ReviewVersion
  statuses: ReviewDetail['nextSteps']
}): ReactElement {
  const controller = useController()
  const t = useT()
  const [busy, setBusy] = useState<NextStepAs | null>(null)
  const [proposed, setProposed] = useState<Partial<Record<NextStepAs, ProposalStatus>>>({})

  const propose = async (as: NextStepAs): Promise<void> => {
    setBusy(as)
    try {
      const { view, created } = await controller.api.call('reviews.proposeNextStep', { versionId: version.id, index: item.index, as })
      const status = view.proposal.status
      setProposed(prev => ({ ...prev, [as]: status }))
      controller.bump(['proposals'])
      // 以前转过的（created 为 false）不说「已生成」：待确认的说已经在里面，被拒绝的说不会再生成，别的说处理过了。
      const message = created
        ? (as === 'task' ? t('review.nextStep.toastTask') : t('review.nextStep.toastInsight'))
        : status === 'pending'
          ? t('review.nextStep.toastExistingPending')
          : status === 'rejected' ? t('review.nextStep.toastExistingRejected') : t('review.nextStep.toastExistingDone')
      controller.toast(message, 'info', {
        label: t('proposals.view'),
        run: () => {
          controller.navigate({ name: 'proposals', tab: status === 'pending' ? 'pending' : 'processed' })
        },
      })
    } catch (failure: unknown) {
      controller.toastError(failure)
    } finally {
      setBusy(null)
    }
  }

  const statusText = (as: NextStepAs, status: ProposalStatus): string => {
    if (status === 'rejected') return t('review.nextStep.statusRejected')
    if (as === 'task') return status === 'pending' ? t('review.nextStep.statusPending') : t('review.nextStep.statusCreated')
    return status === 'pending' ? t('review.nextStep.statusInsightPending') : t('review.nextStep.statusInsightCreated')
  }

  return (
    <div className="db-next-actions">
      {(['task', 'insight'] as const).map((as) => {
        const status = statuses[`${item.index}:${as === 'task' ? 'task' : 'entry'}`] ?? proposed[as]
        if (status !== undefined) {
          return (
            <span key={as} className="db-next-status" data-proposed={as} data-state={status === 'pending' ? 'pending' : status === 'rejected' ? 'rejected' : 'created'}>
              <Icon name={status === 'pending' ? 'wait' : status === 'rejected' ? 'close' : 'check'} />
              <span>{statusText(as, status)}</span>
              <button
                type="button"
                onClick={() => {
                  controller.navigate({ name: 'proposals', tab: status === 'pending' ? 'pending' : 'processed' })
                }}
              >
                {t('review.nextStep.view')}
              </button>
            </span>
          )
        }
        return (
          <Button
            key={as}
            label={as === 'task' ? t('review.nextStep.toTask') : t('review.nextStep.keep')}
            size="sm"
            {...(as === 'task' ? { icon: 'task' as const } : { variant: 'quiet' as const })}
            disabled={busy !== null}
            onClick={() => {
              run(propose(as))
            }}
          />
        )
      })}
    </div>
  )
}
