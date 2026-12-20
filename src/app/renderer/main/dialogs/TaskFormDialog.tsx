// 新建任务（需求 T-02，⌘N；V0.1.2 spec 5.10）：标题必填；项目 / 截止日期 / 截止时间 / 预计用时是一行选择型控件；说明可选。
// 截止时间可选，只在选了截止日期后能设；清掉截止日期时时间一起清掉（和主进程的约束一致）。
// 带时段（周视图拖选、快速新建的「更多选项…」）时多一块「时间」：日期按钮 + 起止 TimeField，能改；结束早于开始是错误，旁边「拆成两段」。
// 写入：任务和第一段时间块是一次 tasks.create（schedule 只收一段）；拆成两段时第二段在它成功之后另调一次 blocks.create，
// 第二次失败时任务和第一段已经存下，不回滚，表单关掉并用出错气泡说明。
// 重叠先在界面上提示（blocks.range 查这一天）：标题框回车只把焦点交给「仍然新建」，点它才带 acceptOverlap: true 提交；
// 预检没查到、主进程仍返回 daybook/block/overlap 时，提交后出同样的提示。

import { useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { addDays, localDateOf } from '../../../../shared/time.ts'
import type { BlockDraft, Id, LocalDate } from '../../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../../api.ts'
import { isComposingKey } from '../../appearance.ts'
import { colorClass, dayLabel, formatDuration, timeRange } from '../../format.ts'
import { describeError, useLocale, useT } from '../../i18n.ts'
import { Button } from '../../ui/Button.tsx'
import { DateField, DatePopover } from '../../ui/DatePopover.tsx'
import { Icon } from '../../ui/icons.tsx'
import { MarkdownEditor } from '../../ui/MarkdownEditor.tsx'
import { Modal } from '../../ui/Modal.tsx'
import { Notice } from '../../ui/Notice.tsx'
import { Popover } from '../../ui/Popover.tsx'
import { SelectButton, type SelectOption } from '../../ui/SelectButton.tsx'
import { TimeField } from '../../ui/TimeField.tsx'
import { adjustedBlockTimes, fieldsFromInitial, minuteSpan, toDraft, toSplitDraft, type BlockFormFields, type BlockSplitFields } from '../block-form-model.ts'
import type { TaskFormRequest } from '../controller.ts'
import { useController, useMain, useQuery, useToday } from '../hooks.ts'
import { DueTimeField } from '../task/DueTimeField.tsx'
import { EstimateChooser } from '../task/TaskProps.tsx'

import { blockWhen } from './BlockForm.tsx'

export function TaskFormHost(): ReactElement | null {
  const request = useMain(state => state.taskForm)
  return request === null ? null : <TaskFormDialog request={request} />
}

type TimeKey = 'start' | 'end' | 'start2' | 'end2'
const TIME_KEYS: readonly TimeKey[] = ['start', 'end', 'start2', 'end2']
const NO_PROJECT = ''

function TaskFormDialog({ request }: { request: TaskFormRequest }): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const platform = useMain(state => state.platform)
  // 说明框里 ⌘↩ / Ctrl+↩ 保存：读屏报的键按平台写，处理函数两个都认
  const descriptionAttributes = useMemo(() => ({ 'aria-keyshortcuts': platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter' }), [platform])
  const today = useToday()
  const projects = useQuery('projects.list', {}, ['projects'])
  const [title, setTitle] = useState(request.title ?? '')
  const [chosenProject, setProjectId] = useState<string>(request.projectId ?? NO_PROJECT)
  // 兜底：预填的项目已归档（或已不存在）时按「无项目」处理，选项里没有它，框不能显示空白，提交也不能带着它。
  const projectId = projects.data !== null && chosenProject !== NO_PROJECT
    && !projects.data.some(project => project.id === chosenProject && project.archivedAt === null)
    ? NO_PROJECT
    : chosenProject
  const [description, setDescription] = useState('')
  const [dueDate, setDueDate] = useState<LocalDate | null>(request.dueDate ?? null)
  const [dueTime, setDueTime] = useState<string | null>(null)
  const [estimate, setEstimate] = useState<number | null>(null)
  const [dueOpen, setDueOpen] = useState(false)
  const [estimateOpen, setEstimateOpen] = useState(false)
  const [titleError, setTitleError] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // 提交后主进程才发现的重叠（预检没查到）；和预检的重叠用同一套提示。
  const [serverOverlap, setServerOverlap] = useState(false)
  const [warned, setWarned] = useState(false)
  const [timeErrors, setTimeErrors] = useState<Record<TimeKey, string | null>>({ start: null, end: null, start2: null, end2: null })
  // 截止时间的键入错误：TimeField 在键入了不合法的时间时报出来，此时 dueTime 仍是上一个合法值，不拦会存下用户没选的时间。
  const [dueTimeError, setDueTimeError] = useState<string | null>(null)
  const dueTimeInput = useRef<HTMLInputElement | null>(null)
  const submitting = useRef(false)
  const titleInput = useRef<HTMLInputElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const splitButton = useRef<HTMLButtonElement>(null)
  const inputs = useRef<Record<TimeKey, HTMLInputElement | null>>({ start: null, end: null, start2: null, end2: null })
  const { schedule } = request

  const [fields, setFields] = useState<BlockFormFields | null>(() => schedule === undefined ? null : fieldsFromInitial({
    ...schedule, kind: 'task', taskId: null, title: '', note: '',
  }))
  const setField = (patch: Partial<BlockFormFields>): void => {
    setFields(prev => (prev === null ? prev : { ...prev, ...patch }))
    setServerOverlap(false)
    setWarned(false)
  }
  const split = fields?.split ?? null
  const setSplit = (patch: Partial<BlockSplitFields>): void => {
    if (split !== null) setField({ split: { ...split, ...patch } })
  }

  const draft = useMemo(() => fields === null ? null : toDraft(fields, tz), [fields, tz])
  const draft2 = useMemo(() => fields === null ? null : toSplitDraft(fields, tz), [fields, tz])
  const span = fields === null ? null : minuteSpan(fields.start, fields.end)
  const span2 = split === null ? null : minuteSpan(split.start, split.end)
  const crosses = span?.crosses === true
  const crosses2 = span2?.crosses === true
  const lengthMin = span !== null && !crosses ? span.endMin - span.startMin : null
  const length2Min = span2 !== null && !crosses2 ? span2.endMin - span2.startMin : null
  const adjusted = schedule !== undefined && fields !== null && draft !== null
    && (adjustedBlockTimes(fields, draft, tz) !== null || schedule.date !== localDateOf(draft.startAt, tz))
    ? `${localDateOf(draft.startAt, tz)} ${timeRange(draft.startAt, draft.endAt, tz)}`
    : null

  // 重叠预检：读这一天（拆成两段时含次日）的块，再按能保存的各段现算。
  const drafts: BlockDraft[] = [draft, draft2].filter((item): item is BlockDraft => item !== null && !(item === draft && crosses))
  const rangeFrom = drafts.length === 0 ? null : Math.min(...drafts.map(item => item.startAt))
  const rangeTo = drafts.length === 0 ? null : Math.max(...drafts.map(item => item.endAt))
  const around = useQuery('blocks.range', rangeFrom === null || rangeTo === null ? null : { from: rangeFrom, to: rangeTo }, ['blocks', 'tasks', 'projects'])
  const overlaps = (around.data?.blocks ?? []).filter(({ block }) => (
    drafts.some(slot => block.startAt < slot.endAt && block.endAt > slot.startAt)
  ))
  const overlapped = overlaps.length > 0 || serverOverlap

  const close = (): void => {
    if (!submitting.current) controller.closeTaskForm()
  }

  const timeError = (key: TimeKey) => (message: string | null): void => {
    setTimeErrors(prev => (prev[key] === message ? prev : { ...prev, [key]: message }))
  }
  const inputRef = (key: TimeKey) => (element: HTMLInputElement | null): void => {
    inputs.current[key] = element
  }

  // 时间被清掉时输入框随之卸载，TimeField 不会再报「错误已消除」，这里一并清掉，免得重新添加后残留旧错误。
  const changeDueTime = (value: string | null): void => {
    setDueTime(value)
    if (value === null) setDueTimeError(null)
  }

  const submit = async (acceptOverlap: boolean): Promise<void> => {
    if (submitting.current) return
    if (title.trim() === '') {
      setTitleError(t('projects.task.errTitle'))
      titleInput.current?.focus()
      return
    }
    if (dueTime !== null && dueTimeError !== null) {
      dueTimeInput.current?.focus()
      return
    }
    if (fields !== null) {
      const failed = TIME_KEYS.find(key => (key === 'start2' || key === 'end2' ? split !== null : true) && timeErrors[key] !== null)
      if (failed !== undefined) {
        inputs.current[failed]?.focus()
        return
      }
      if (crosses || crosses2) {
        if (crosses && split === null) splitButton.current?.focus()
        return
      }
      if (draft === null || (split !== null && draft2 === null) || draft.endAt <= draft.startAt) {
        setFailure(t('projects.task.failed', { reason: describeError(locale, { code: 'daybook/block/invalid-range' }) }))
        return
      }
    }
    submitting.current = true
    setSaving(true)
    setFailure(null)
    let created: Id | null = null
    try {
      const task = await controller.api.call('tasks.create', {
        title: title.trim(),
        projectId: projectId === NO_PROJECT ? null : projectId,
        description,
        dueDate,
        ...(dueDate === null || dueTime === null ? {} : { dueTime }),
        estimateMinutes: estimate,
        ...(draft === null ? {} : { schedule: { startAt: draft.startAt, endAt: draft.endAt, acceptOverlap } }),
      })
      created = task.id
      let secondFailed: string | null = null
      if (draft2 !== null) {
        try {
          await controller.api.call('blocks.create', { draft: { ...draft2, taskId: task.id }, acceptOverlap })
        } catch (error: unknown) {
          // 任务和第一段已经存下，不回滚；表单留着再点「新建任务」会再建一个任务，所以关掉表单、用气泡说明。
          secondFailed = describeError(locale, errorInfoOf(error))
        }
      }
      controller.bump(draft === null ? ['tasks'] : ['tasks', 'blocks'])
      controller.closeTaskForm()
      if (request.selectAfterCreate) controller.selectTodo(task.id)
      const open = {
        label: t('common.open'),
        run: () => {
          controller.navigate({ name: 'task', id: task.id })
        },
      }
      if (secondFailed !== null) {
        controller.toast(t('projects.task.secondFailed', { reason: secondFailed }), 'error', open)
      } else if (draft === null) {
        controller.toast(t('task.created'), 'info', open)
      } else if (draft2 === null) {
        controller.toast(t('projects.task.createdSched', { when: blockWhen(locale, draft, tz, today) }), 'info', open)
      } else {
        controller.toast(t('projects.task.createdTwo', { a: blockWhen(locale, draft, tz, today), b: blockWhen(locale, draft2, tz, today) }), 'info', open)
      }
    } catch (error: unknown) {
      if (created === null && draft !== null && isErrorCode(error, 'daybook/block/overlap')) setServerOverlap(true)
      else setFailure(t('projects.task.failed', { reason: describeError(locale, errorInfoOf(error)) }))
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  const onTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    if (overlapped) {
      // 有重叠时回车不能跳过确认：只把焦点交给「仍然新建」，再按一次才建。
      setWarned(true)
      primary.current?.focus()
      return
    }
    run(submit(false))
  }
  const onDescriptionKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // 编辑框里的斜杠菜单开着时它自己处理回车（会 preventDefault）。
    if (event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    if (overlapped) {
      setWarned(true)
      primary.current?.focus()
      return
    }
    run(submit(false))
  }

  const projectOptions: Array<SelectOption<string>> = [
    { value: NO_PROJECT, label: t('common.noProject'), icon: 'ring' },
    ...(projects.data ?? []).filter(project => project.archivedAt === null).map(project => ({
      value: project.id, label: project.name, dotClass: colorClass(project.color),
    })),
  ]

  const dateRow = (row: { date: string; start: string; end: string }, second: boolean): ReactElement => {
    const startKey: TimeKey = second ? 'start2' : 'start'
    const endKey: TimeKey = second ? 'end2' : 'end'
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
            else setField({ date })
          }}
        />
        <TimeField
          label={t(second ? 'block.start2' : 'block.start')}
          value={row.start}
          showError={false}
          errorId={`nt-err-${startKey}`}
          inputRef={inputRef(startKey)}
          onErrorChange={timeError(startKey)}
          onChange={(value) => {
            if (second) setSplit({ start: value })
            else setField({ start: value })
          }}
        />
        <span>–</span>
        <TimeField
          label={t(second ? 'block.end2' : 'block.end')}
          value={row.end}
          end
          startValue={row.start}
          showError={false}
          errorId={`nt-err-${endKey}`}
          inputRef={inputRef(endKey)}
          onErrorChange={timeError(endKey)}
          onChange={(value) => {
            if (second) setSplit({ end: value })
            else setField({ end: value })
          }}
        />
        <span className="db-bf-dur">{duration === null ? '' : formatDuration(locale, duration * 60_000)}</span>
      </span>
    )
  }
  const crossLine = (
    <div className="db-bf-cross">
      <span className="db-field-error" role="alert" id="nt-cross">{t('block.crosses')}</span>
      {split === null && fields !== null
        ? (
          <Button
            ref={splitButton}
            size="sm"
            label={t('block.split')}
            onClick={() => {
              // 第一段到当天 24:00，第二段从次日 00:00 到原来的结束时刻。
              setField({ end: '00:00', split: { date: addDays(fields.date, 1), start: '00:00', end: fields.end === '00:00' ? '01:00' : fields.end } })
              setTimeout(() => {
                inputs.current.start2?.focus()
              }, 0)
            }}
          />
        )
        : null}
    </div>
  )
  const overlapText = overlaps
    .map(item => t('block.overlapItem', { title: item.taskTitle ?? item.block.title, range: timeRange(item.block.startAt, item.block.endAt, tz) }))
    .join(t('block.overlapSep'))
  const primaryLabel = t(overlapped ? 'block.createAnyway' : 'projects.task.submit')
  const blocked = crosses || crosses2

  return (
    <Modal
      wide
      title={t('task.form.title')}
      onClose={close}
      footer={(
        <>
          <Button label={t('common.cancel')} onClick={close} disabled={saving} />
          <Button
            ref={primary}
            variant="primary"
            label={primaryLabel}
            disabled={saving}
            aria-disabled={blocked ? true : undefined}
            aria-describedby={blocked ? 'nt-cross' : undefined}
            data-overlap={overlapped ? '' : undefined}
            onClick={() => {
              run(submit(overlapped))
            }}
          />
        </>
      )}
    >
      <div className="db-projects-form db-projects-task">
        <div className="db-field">
          <label className="db-field-label" htmlFor="db-task-title">{t('task.form.name')}</label>
          <input
            id="db-task-title"
            ref={titleInput}
            className="db-input db-projects-title-input"
            value={title}
            placeholder={t('projects.task.titlePh')}
            aria-invalid={titleError === null ? undefined : true}
            aria-describedby={titleError === null ? undefined : 'db-task-title-error'}
            spellCheck={false}
            autoComplete="off"
            data-autofocus=""
            onChange={(event) => {
              setTitle(event.target.value)
              setTitleError(null)
            }}
            onKeyDown={onTitleKeyDown}
          />
          {titleError === null ? null : <span className="db-field-error" id="db-task-title-error" role="alert">{titleError}</span>}
        </div>
        <div className="db-projects-form-row">
          <div className="db-field">
            <span className="db-field-label">{t('task.form.project')}</span>
            <SelectButton
              label={t('task.form.project')}
              value={projectId}
              options={projectOptions}
              onChange={setProjectId}
              searchable
              searchPlaceholder={t('task.project.search')}
              emptyText={t('projects.task.searchEmpty')}
            />
          </div>
          <div className="db-field">
            <span className="db-field-label">{t('task.form.dueDate')}</span>
            <DatePopover
              open={dueOpen}
              onClose={() => {
                setDueOpen(false)
              }}
              label={t('task.form.dueDate')}
              value={dueDate}
              today={today}
              clearLabel={dueDate === null ? null : t('task.due.clear')}
              onChange={(date) => {
                setDueDate(date)
                if (date === null) changeDueTime(null)
              }}
              trigger={(
                <button
                  type="button"
                  className="db-picker-btn"
                  role="combobox"
                  aria-haspopup="dialog"
                  aria-expanded={dueOpen}
                  aria-label={t('task.form.dueDate')}
                  {...(dueDate === null ? { 'data-placeholder': '' } : {})}
                  onClick={() => {
                    setDueOpen(open => !open)
                  }}
                >
                  <Icon name="flag" className="db-icon-12" />
                  <span className="db-truncate">{dueDate === null ? t('projects.task.noDue') : dayLabel(locale, dueDate, today)}</span>
                  <Icon name="chevron-down" className="db-icon-12 db-chev" />
                </button>
              )}
            />
            <div className="db-projects-due-time">
              <DueTimeField value={dueTime} disabled={dueDate === null} variant="picker" onChange={changeDueTime} onErrorChange={setDueTimeError} inputRef={dueTimeInput} />
            </div>
          </div>
          <div className="db-field">
            <span className="db-field-label">{t('task.form.estimate')}</span>
            <Popover
              open={estimateOpen}
              onClose={() => {
                setEstimateOpen(false)
              }}
              label={t('task.form.estimate')}
              className="db-projects-est"
              trigger={(
                <button
                  type="button"
                  className="db-picker-btn"
                  role="combobox"
                  aria-haspopup="dialog"
                  aria-expanded={estimateOpen}
                  aria-label={t('task.form.estimate')}
                  {...(estimate === null ? { 'data-placeholder': '' } : {})}
                  onClick={() => {
                    setEstimateOpen(open => !open)
                  }}
                >
                  <Icon name="clock" className="db-icon-12" />
                  <span className="db-truncate">{estimate === null ? t('projects.task.noEst') : formatDuration(locale, estimate * 60_000)}</span>
                  <Icon name="chevron-down" className="db-icon-12 db-chev" />
                </button>
              )}
            >
              <EstimateChooser
                value={estimate}
                onSet={(minutes) => {
                  setEstimate(minutes)
                  setEstimateOpen(false)
                }}
              />
            </Popover>
          </div>
        </div>
        {fields === null
          ? null
          : (
            <div className="db-field db-projects-sched" role="group" aria-label={t('block.time')}>
              <span className="db-field-label">{t('block.time')}</span>
              {adjusted === null ? null : <Notice tone="warn" role="note" className="db-projects-warn">{t('task.form.scheduleAdjusted', { range: adjusted })}</Notice>}
              {overlapped
                ? (
                  <div className="db-quick-warn db-projects-warn" role="alert" {...(warned ? { 'data-flash': '' } : {})}>
                    <Icon name="warning" />
                    <span>
                      <b>{t('block.overlapLead')}</b>
                      {overlapText}
                      {t('block.overlapTail')}
                      {warned ? <><br />{t('block.overlapAgain', { button: primaryLabel })}</> : null}
                    </span>
                  </div>
                )
                : null}
              {dateRow(fields, false)}
              <div className="db-time-errors">
                {(['start', 'end'] as const).map(key => (timeErrors[key] === null ? null : <span key={key} className="db-field-error db-time-error" id={`nt-err-${key}`} role="alert">{timeErrors[key]}</span>))}
              </div>
              {crosses ? crossLine : null}
              {split === null
                ? null
                : (
                  <>
                    <div className="db-bf-split" role="group" aria-label={t('block.split')}>
                      {dateRow(split, true)}
                      <Button
                        iconOnly
                        size="sm"
                        icon="close"
                        label={t('block.splitRemove')}
                        onClick={() => {
                          setField({ split: null })
                          setTimeErrors(prev => ({ ...prev, start2: null, end2: null }))
                        }}
                      />
                    </div>
                    <div className="db-time-errors">
                      {(['start2', 'end2'] as const).map(key => (timeErrors[key] === null ? null : <span key={key} className="db-field-error db-time-error" id={`nt-err-${key}`} role="alert">{timeErrors[key]}</span>))}
                    </div>
                    {crosses2 ? crossLine : null}
                    <span className="db-field-hint db-bf-split-hint">{t('block.splitHint')}</span>
                  </>
                )}
            </div>
          )}
        <div className="db-field">
          {/* 说明是 Markdown 编辑框（V0.1.5，和任务详情里的说明一样）：编辑区不是表单控件，label 不能 htmlFor，读屏名由 ariaLabel 给。 */}
          <span className="db-field-label" aria-hidden="true">{t('task.form.description')}</span>
          <MarkdownEditor
            className="db-mde-box"
            ariaLabel={t('task.form.description')}
            value={description}
            placeholder={t('projects.task.descPh')}
            platform={platform}
            minLines={fields === null ? 3 : 2}
            maxLines={10}
            attributes={descriptionAttributes}
            onChange={setDescription}
            onKeyDown={onDescriptionKeyDown}
          />
        </div>
        {failure === null ? null : <p className="db-field-error db-projects-form-err" role="alert">{failure}</p>}
      </div>
    </Modal>
  )
}
