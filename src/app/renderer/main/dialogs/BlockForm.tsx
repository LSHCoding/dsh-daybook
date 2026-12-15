// 时间块的完整表单（需求 C-03，design-spec 9.5；V0.1.2 spec 5.1「完整表单」）：新建和编辑是同一张，标题「安排时间」/「编辑时间块」。
// 类型分段（任务 / 日常）、任务选择型按钮（可搜索）或日常标题加项目（V0.1.5，新建时默认「生活」）、日期按钮加起止 TimeField 加时长、长度快捷键、时区只读一行、备注、
// 编辑已有的块时一行可展开的「改过 N 次 ›」、校验区（重叠、过去、晚于截止、任务已完成 / 已归档）。
// 校验与保存在 block-editor.ts，和任务页里就地编辑计划时段共用：错误不能保存，重叠要用户选「仍然新建 / 仍然保存」，超过截止日期只提醒。
// 跨夜（结束早于开始）仍是错误，旁边有「拆成两段」：表单变成两行，保存时按两次普通写入（编辑时原块改成第一段，另建第二段）。

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { addDays, localDateOf } from '../../../../shared/time.ts'
import type { BlockIssue, Id, LocalDate, TimeBlock } from '../../../../shared/types.ts'
import { run } from '../../api.ts'
import { colorClass, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { useLocale, useT, type Translate } from '../../i18n.ts'
import { Sparkle } from '../../ui/AiMark.tsx'
import { Button } from '../../ui/Button.tsx'
import { Icon } from '../../ui/icons.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { Segmented } from '../../ui/Segmented.tsx'
import { DateField } from '../../ui/DatePopover.tsx'
import { SelectButton, type SelectOption } from '../../ui/SelectButton.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { useBlockEditor } from '../block-editor.ts'
import { fieldsFromInitial, hhmm, minuteSpan, type BlockFormFields, type BlockFormInitial, type BlockSplitFields } from '../block-form-model.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { BlockChanges } from './BlockChanges.tsx'

export interface BlockFormProps {
  initial: BlockFormInitial
  blockId: Id | null
  /** 编辑时块所属任务的标题：任务已完成或归档时不在待办列表里，仍要能显示。 */
  currentTaskTitle?: string | null
  onClose: () => void
}

export function issueText(t: Translate, issue: BlockIssue): string {
  return t(`block.issue.${issue.code}`, { date: issue.detail ?? '' })
}

type TimeKey = 'start' | 'end' | 'start2' | 'end2'
const TIME_KEYS: readonly TimeKey[] = ['start', 'end', 'start2', 'end2']

/** 新建的块保存后，日历重画完把焦点放到新块上（读不到时重试几次）。 */
export function focusBlockLater(id: Id): void {
  let tries = 0
  const look = (): void => {
    const element = document.querySelector<HTMLElement>(`[data-block="${id}"]`)
    if (element !== null) {
      element.focus({ preventScroll: true })
      return
    }
    tries += 1
    if (tries < 6) setTimeout(look, tries * 60)
  }
  setTimeout(look, 0)
}

/** 提示气泡里写的时段：「12-10 周四 14:00–15:30」。 */
export function blockWhen(locale: 'zh' | 'en', block: Pick<TimeBlock, 'startAt' | 'endAt'>, tz: string, today: LocalDate): string {
  return `${dayLabel(locale, localDateOf(block.startAt, tz), today)} ${timeRange(block.startAt, block.endAt, tz)}`
}

export function BlockForm({ initial, blockId, currentTaskTitle = null, onClose }: BlockFormProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const page = useMain(state => state.page)
  const today = useToday()
  const edit = blockId !== null
  const tasks = useQuery('tasks.list', { includeDone: false, includeArchived: false }, ['tasks', 'projects'])
  const detail = useQuery('blocks.get', blockId === null ? null : { id: blockId }, ['blocks'])
  // 日常块的项目选项含已归档的：编辑挂在已归档项目上的块时还能显示它的名字
  const projects = useQuery('projects.list', { includeArchived: true }, ['projects'])
  const routineDefault = useQuery('projects.routineDefault', (edit ? initial.kind !== 'task' : initial.projectId !== undefined) ? null : {}, ['projects'])
  const editor = useBlockEditor(initial, blockId)
  const { fields, draft, adjustedTimes, current, overlap, otherWarnings, checkError, saveError, crossDayStart } = editor
  const split = fields.split ?? null
  const [timeErrors, setTimeErrors] = useState<Record<TimeKey, string | null>>({ start: null, end: null, start2: null, end2: null })
  const [attempted, setAttempted] = useState(false)
  const [warned, setWarned] = useState(false)
  const inputs = useRef<Record<TimeKey, HTMLInputElement | null>>({ start: null, end: null, start2: null, end2: null })
  const taskField = useRef<HTMLDivElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  // 用户在表单里亲手选过项目（含明确选「不挂项目」）后，切类型不再套默认项目
  const projectTouched = useRef(false)
  const splitButton = useRef<HTMLButtonElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const unchanged = JSON.stringify(fieldsFromInitial(initial)) === JSON.stringify(fields)

  const set = (patch: Partial<BlockFormFields>): void => {
    setWarned(false)
    editor.set(patch)
  }
  const setSplit = (patch: Partial<BlockSplitFields>): void => {
    if (split !== null) set({ split: { ...split, ...patch } })
  }
  const timeError = (key: TimeKey) => (message: string | null): void => {
    setTimeErrors(prev => (prev[key] === message ? prev : { ...prev, [key]: message }))
  }
  const inputRef = (key: TimeKey) => (element: HTMLInputElement | null): void => {
    inputs.current[key] = element
  }

  const span = minuteSpan(fields.start, fields.end)
  const span2 = split === null ? null : minuteSpan(split.start, split.end)
  const crosses = span?.crosses === true
  const crosses2 = span2?.crosses === true
  const lengthMin = span !== null && !crosses ? span.endMin - span.startMin : null
  const length2Min = span2 !== null && !crosses2 ? span2.endMin - span2.startMin : null
  // 「请选择任务」「请填写标题」等到点保存时才提示；跨夜由表单自己写（有「拆成两段」），不重复显示通用的那一句。
  const required = new Set(['task-required', 'title-required'])
  const errors = editor.errors.filter(issue => issue.code !== 'crosses-midnight' && !required.has(issue.code))
  const hasBlockingError = editor.errors.some(issue => issue.code !== 'crosses-midnight' && !required.has(issue.code))
  const timeFailed = TIME_KEYS.some(key => (key === 'start2' || key === 'end2' ? split !== null : true) && timeErrors[key] !== null)
  const blocked = crosses || crosses2 || hasBlockingError || editor.saving || draft === null
  const missingTask = fields.kind === 'task' && fields.taskId === ''
  const missingTitle = fields.kind === 'routine' && fields.title.trim() === ''

  // 新建时日常块的项目默认「生活」：查到默认值后写进表单一次（不管当前是哪种类型，切到日常时就是它）；用户改过就不再覆盖
  const defaultProjectId = routineDefault.data?.projectId
  useEffect(() => {
    if (defaultProjectId === undefined || fields.projectId !== undefined) return
    editor.set({ projectId: defaultProjectId ?? '' })
  }, [defaultProjectId, fields.projectId, editor])
  const routineProject = fields.projectId ?? ''
  const projectOptions: Array<SelectOption<string>> = [
    { value: '', label: t('common.noProject'), icon: 'ring' },
    ...(projects.data ?? []).filter(project => project.archivedAt === null || project.id === routineProject).map(project => ({
      value: project.id, label: project.name, dotClass: colorClass(project.color),
    })),
  ]

  const items = tasks.data ?? []
  const taskOptions: Array<SelectOption<string>> = items.map(item => ({
    value: item.task.id,
    label: item.task.title,
    dotClass: colorClass(item.projectColor),
    ...(item.projectName === null ? {} : { hint: item.projectName }),
  }))
  if (fields.taskId !== '' && !taskOptions.some(option => option.value === fields.taskId)) {
    // 不在待办列表里的任务（已完成、已归档）：用调用方给的标题；没有标题时写一句可读的说明，不把内部 ID 显示出来（N-08）。
    taskOptions.unshift({ value: fields.taskId, label: currentTaskTitle ?? t('block.taskNotListed') })
  }
  const estimate = items.find(item => item.task.id === fields.taskId)?.task.estimateMinutes ?? null
  const lengths = [30, 60]
  if (estimate !== null && !lengths.includes(estimate)) lengths.push(estimate)

  const firstEmpty = fields.kind === 'task' ? (fields.taskId === '' ? 'task' : 'start') : (fields.title.trim() === '' ? 'title' : 'start')

  const focusTask = (): void => {
    taskField.current?.querySelector<HTMLElement>('button')?.focus()
  }

  const submit = async (): Promise<void> => {
    const failed = TIME_KEYS.find(key => (key === 'start2' || key === 'end2' ? split !== null : true) && timeErrors[key] !== null)
    if (failed !== undefined) {
      inputs.current[failed]?.focus()
      return
    }
    if (missingTask || missingTitle) {
      setAttempted(true)
      if (missingTask) focusTask()
      else titleInput.current?.focus()
      return
    }
    if (crosses || crosses2 || hasBlockingError) {
      if (crosses && split === null) splitButton.current?.focus()
      return
    }
    if (edit && unchanged) {
      // 什么都没改：直接关，不调 blocks.update（不会平白多一条变更记录）。
      onClose()
      return
    }
    const result = await editor.saveAll(overlap !== null)
    if (result === null) return
    const [first, second] = result.saved
    onClose()
    if (first === undefined) return
    if (result.failed !== null) {
      controller.toast(t('block.splitPartial', { when: blockWhen(locale, first, tz, today), reason: result.failed }), 'error')
      return
    }
    const when = blockWhen(locale, first, tz, today)
    if (edit) {
      controller.toast(second === undefined ? t('block.updatedWhen', { when }) : t('block.updatedTwo', { a: when, b: blockWhen(locale, second, tz, today) }))
      return
    }
    const ids = result.saved.map(block => block.id)
    controller.toast(
      second === undefined ? t('block.createdWhen', { when }) : t('block.createdTwo', { a: when, b: blockWhen(locale, second, tz, today) }),
      'info',
      {
        label: t('block.undo'),
        undo: true,
        run: () => {
          run((async () => {
            for (const id of ids) await controller.api.call('blocks.remove', { id })
            controller.bump(['blocks'])
          })(), (error: unknown) => {
            controller.toastError(error)
          })
        },
      },
    )
    if (page.name === 'week' || page.name === 'month') focusBlockLater(first.id)
  }
  const send = (): void => {
    run(submit())
  }

  const primaryLabel = t(overlap !== null ? (edit ? 'block.saveAnyway' : 'block.createAnyway') : (edit ? 'common.save' : 'block.create'))
  const overlapItems = current === null || overlap === null ? [] : current.overlaps
  const separator = t('block.overlapSep')

  const dateRow = (row: { date: string; start: string; end: string }, second: boolean): ReactElement => {
    const startKey: TimeKey = second ? 'start2' : 'start'
    const endKey: TimeKey = second ? 'end2' : 'end'
    const startValue = row.start
    const duration = second ? length2Min : lengthMin
    return (
      <span className="db-timefield-range db-bf-range">
        <DateField
          label={t(second ? 'block.date2' : 'block.date')}
          value={row.date}
          today={today}
          clearLabel={null}
          onChange={(date) => {
            if (date === null) return
            if (second) setSplit({ date })
            else set({ date })
          }}
        />
        <TimeField
          label={t(second ? 'block.start2' : 'block.start')}
          value={startValue}
          showError={false}
          errorId={`bf-err-${startKey}`}
          inputRef={inputRef(startKey)}
          onErrorChange={timeError(startKey)}
          {...(!second && firstEmpty === 'start' ? { autoFocus: true } : {})}
          onChange={(value) => {
            if (second) setSplit({ start: value })
            else set({ start: value })
          }}
        />
        <span>–</span>
        <TimeField
          label={t(second ? 'block.end2' : 'block.end')}
          value={row.end}
          end
          startValue={startValue}
          showError={false}
          errorId={`bf-err-${endKey}`}
          inputRef={inputRef(endKey)}
          onErrorChange={timeError(endKey)}
          onChange={(value) => {
            if (second) setSplit({ end: value })
            else set({ end: value })
          }}
        />
        <span className="db-bf-dur">{duration === null ? '' : formatDuration(locale, duration * 60_000)}</span>
      </span>
    )
  }

  const remove2 = (): void => {
    set({ split: null })
    setTimeErrors(prev => ({ ...prev, start2: null, end2: null }))
  }
  const splitInTwo = (): void => {
    if (span === null) return
    // 第一段到当天 24:00，第二段从次日 00:00 到原来的结束时刻。
    set({ end: '00:00', split: { date: addDays(fields.date, 1), start: '00:00', end: fields.end === '00:00' ? '01:00' : fields.end } })
    setTimeout(() => {
      inputs.current.start2?.focus()
    }, 0)
  }

  const crossLine = (
    <div className="db-bf-cross">
      <span className="db-field-error" role="alert" id="bf-cross">{t('block.crosses')}</span>
      {split === null
        ? <Button ref={splitButton} size="sm" label={t('block.split')} onClick={splitInTwo} />
        : null}
    </div>
  )

  return (
    <Modal
      wide
      title={t(edit ? 'block.edit' : 'block.new')}
      onClose={onClose}
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={onClose} />
          <Button
            ref={primary}
            variant="primary"
            label={primaryLabel}
            aria-disabled={blocked || timeFailed ? true : undefined}
            aria-describedby={crosses || crosses2 ? 'bf-cross' : undefined}
            data-overlap={overlap === null ? undefined : ''}
            onClick={send}
          />
        </>
      )}
    >
      <div className="db-bf">
        {crossDayStart ? <Notice tone="warn" role="note" className="db-bf-crossday">{t('block.crossDayNotice')}</Notice> : null}
        <Segmented
          label={t('block.kind')}
          mode="buttons"
          value={fields.kind}
          items={[
            { value: 'task', label: t('block.kind.task'), icon: 'task' },
            { value: 'routine', label: t('block.kind.routine') },
          ]}
          onChange={(kind) => {
            // 已有的任务块（或最初是任务的新块）切成日常、项目还是空的：预选默认的「生活」，和新建日常块一致
            const needDefault = kind === 'routine' && initial.kind === 'task' && !projectTouched.current
              && (fields.projectId === undefined || fields.projectId === '') && defaultProjectId !== undefined && defaultProjectId !== null
            set(needDefault ? { kind, projectId: defaultProjectId } : { kind })
          }}
        />
        <p className="db-field-hint db-bf-kindhint" id="bf-kind-hint">{t(fields.kind === 'task' ? 'block.kind.taskHint' : 'block.kind.routineHint')}</p>
        {edit && detail.data?.block.block.source === 'ai'
          ? (
            <div className="db-bf-src">
              <span className="db-ai-src"><Sparkle /><span>{t('blockDetail.source.ai')}</span></span>
            </div>
          )
          : null}
        {fields.kind === 'task'
          ? (
            <div className="db-field" ref={taskField}>
              <span className="db-field-label">{t('block.task')}</span>
              <SelectButton
                label={t('block.task')}
                value={fields.taskId}
                options={taskOptions}
                placeholder={t('block.taskPlaceholder')}
                searchable
                searchPlaceholder={t('block.taskSearch')}
                emptyText={t('block.taskNone')}
                invalid={attempted && missingTask}
                autoFocus={firstEmpty === 'task'}
                onChange={(taskId) => {
                  set({ taskId })
                }}
              />
              {attempted && missingTask ? <span className="db-field-error" role="alert">{t('block.issue.task-required')}</span> : null}
            </div>
          )
          : (
            <div className="db-field">
              <span className="db-field-label">{t('block.title')}</span>
              <input
                ref={titleInput}
                className="db-input"
                value={fields.title}
                placeholder={t('block.titlePlaceholder')}
                aria-label={t('block.title')}
                aria-invalid={attempted && missingTitle ? true : undefined}
                {...(firstEmpty === 'title' ? { 'data-autofocus': '' } : {})}
                onChange={(event) => {
                  set({ title: event.target.value })
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  // 有重叠时回车只把焦点交给「仍然新建 / 仍然保存」，再按一次才保存。
                  if (overlap !== null && !warned) {
                    setWarned(true)
                    primary.current?.focus()
                    return
                  }
                  send()
                }}
              />
              {attempted && missingTitle ? <span className="db-field-error" role="alert">{t('block.issue.title-required')}</span> : null}
            </div>
          )}
        {fields.kind === 'routine'
          ? (
            <div className="db-field">
              <span className="db-field-label">{t('task.form.project')}</span>
              <SelectButton
                label={t('task.form.project')}
                value={routineProject}
                options={projectOptions}
                searchable
                searchPlaceholder={t('task.project.search')}
                emptyText={t('projects.task.searchEmpty')}
                onChange={(projectId) => {
                  projectTouched.current = true
                  set({ projectId })
                }}
              />
            </div>
          )
          : null}
        <div className="db-field" role="group" aria-label={t('block.time')}>
          <span className="db-field-label">{t('block.time')}</span>
          {dateRow(fields, false)}
          <div className="db-time-errors">
            {(['start', 'end'] as const).map(key => (timeErrors[key] === null ? null : <span key={key} className="db-field-error db-time-error" id={`bf-err-${key}`} role="alert">{timeErrors[key]}</span>))}
          </div>
          {crosses ? crossLine : null}
          {split === null
            ? null
            : (
              <>
                <div className="db-bf-split" role="group" aria-label={t('block.split')}>
                  {dateRow(split, true)}
                  <Button iconOnly size="sm" icon="close" label={t('block.splitRemove')} onClick={remove2} />
                </div>
                <div className="db-time-errors">
                  {(['start2', 'end2'] as const).map(key => (timeErrors[key] === null ? null : <span key={key} className="db-field-error db-time-error" id={`bf-err-${key}`} role="alert">{timeErrors[key]}</span>))}
                </div>
                {crosses2 ? crossLine : null}
                <span className="db-field-hint db-bf-split-hint">{t(edit ? 'block.splitHintEdit' : 'block.splitHint')}</span>
              </>
            )}
          {split === null
            ? (
              <div className="db-bf-lens">
                <span className="db-field-hint" id="bf-len-label">{t('block.length')}</span>
                <div className="db-seg db-seg-sm" role="group" aria-labelledby="bf-len-label">
                  {lengths.map(minutes => (
                    <button
                      key={minutes}
                      type="button"
                      className="db-seg-item"
                      aria-pressed={lengthMin === minutes}
                      onClick={() => {
                        if (span === null) return
                        set({ end: hhmm(Math.min(1440, span.startMin + minutes)) })
                      }}
                    >
                      {minutes === estimate && minutes !== 30 && minutes !== 60
                        ? t('block.byEstimate', { d: formatDuration(locale, minutes * 60_000) })
                        : formatDuration(locale, minutes * 60_000)}
                    </button>
                  ))}
                </div>
              </div>
            )
            : null}
        </div>
        {adjustedTimes === null ? null : <p className="db-field-hint">{t('block.timeAdjusted', adjustedTimes)}</p>}
        <div className="db-field">
          <span className="db-field-label">{t('block.tz')}</span>
          <span className="db-bf-tz">
            {tz}
            <span className="db-field-hint">{t('block.tzNote')}</span>
          </span>
        </div>
        <div className="db-field">
          <span className="db-field-label">{t('block.note')}</span>
          <textarea
            className="db-textarea"
            rows={2}
            value={fields.note}
            placeholder={t('block.notePlaceholder')}
            aria-label={t('block.note')}
            onChange={(event) => {
              set({ note: event.target.value })
            }}
          />
        </div>
        {edit && detail.data !== null ? <BlockChanges changes={detail.data.changes} collapsible /> : null}
        <div className="db-bf-issues" aria-live="polite">
          {overlapItems.length === 0
            ? null
            : (
              <div className="db-quick-warn" role="alert" {...(warned ? { 'data-flash': '' } : {})}>
                <Icon name="warning" />
                <span>
                  <b>{t('block.overlapLead')}</b>
                  {overlapItems.map(item => t('block.overlapItem', {
                    title: item.block.kind === 'routine' ? item.block.title : item.taskTitle ?? '',
                    range: timeRange(item.block.startAt, item.block.endAt, tz),
                  })).join(separator)}
                  {t('block.overlapTail')}
                  {warned ? <><br />{t('block.overlapAgain', { button: primaryLabel })}</> : null}
                </span>
              </div>
            )}
          {otherWarnings.map(issue => (
            <p key={issue.code} className="db-bf-warn">
              <Icon name="warning" className="db-icon-12" />
              <span>{issueText(t, issue)}</span>
            </p>
          ))}
          {errors.map(issue => <p key={issue.code} className="db-field-error" role="alert">{issueText(t, issue)}</p>)}
          {checkError === null ? null : <p className="db-field-error" role="alert">{t('block.checkFailed', { reason: checkError })}</p>}
          {saveError === null ? null : <p className="db-field-error" role="alert">{t('block.saveFailed', { reason: saveError })}</p>}
        </div>
      </div>
    </Modal>
  )
}
