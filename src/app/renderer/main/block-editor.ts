// 编辑一个时间块的状态与校验（需求 C-03，design-spec 9.5）。时间块表单（BlockForm）和任务页里就地编辑计划时段共用这一份：
// 输入变化后等一会儿调 blocks.check；结束不晚于开始、跨本地午夜等错误不能保存；与既有块重叠时列出重叠的块，
// 用户明确选「仍然保存」才保存；超过任务截止日期只提醒。保存时主进程再按当前日历校验一次。
// V0.1.2：表单可以把跨夜的时段拆成两段（fields.split）：两段各自校验、各自写入（blocks.create / blocks.update 各一次，不新增领域方法），
// 第二次写入失败时第一段已经存下，不回滚（saveAll 的 failed）。

import { useEffect, useMemo, useState } from 'react'
import { crossesLocalMidnight } from '../../../shared/time-rules.ts'
import type { BlockCheck, BlockDraft, BlockIssue, CalendarBlock, Id, TimeBlock } from '../../../shared/types.ts'
import { errorInfoOf, isErrorCode } from '../api.ts'
import { describeError, useLocale } from '../i18n.ts'
import {
  adjustedBlockTimes, fieldsFromInitial, toDraft, toSplitDraft, type BlockFormFields, type BlockFormInitial,
} from './block-form-model.ts'
import { useController, useMain } from './hooks.ts'

const CHECK_DELAY_MS = 250

/** saveAll 的结果：saved 是已写入的块（第一段在前）；failed 是第二段没能写入的原因（第一段已经存下，不回滚）。 */
export interface BlockSaveResult {
  saved: TimeBlock[]
  failed: string | null
}

export interface BlockEditor {
  fields: BlockFormFields
  set: (patch: Partial<BlockFormFields>) => void
  /** 表单换算成的草稿；日期或时刻不完整时为 null。 */
  draft: BlockDraft | null
  /** 拆成两段时第二段的草稿；没拆开、或第二段字段不完整时为 null。 */
  draft2: BlockDraft | null
  /** 夏令时跳过了输入的时刻时，换算后的实际起止。 */
  adjustedTimes: { start: string; end: string } | null
  /** 和当前草稿对应的校验结果（拆成两段时是两段合并的）；输入刚改过、还没校验完时为 null。 */
  current: BlockCheck | null
  errors: BlockIssue[]
  overlap: BlockIssue | null
  otherWarnings: BlockIssue[]
  checkError: string | null
  saveError: string | null
  saving: boolean
  /** 打开时块本来就跨过了午夜（换时区后的旧块），先提示拆成两段。 */
  crossDayStart: boolean
  /** 现在不能保存：草稿不完整、有错误或正在保存。 */
  blocked: boolean
  /**
   * 保存：acceptOverlap 是用户在重叠提示里选了「仍然保存」。保存成功返回块；校验没过、有重叠又没确认、保存失败时返回 null，
   * 原因已经写进 errors、overlap、saveError。拆成两段时返回第一段，第二段的结果用 saveAll 取。
   */
  save: (acceptOverlap: boolean) => Promise<TimeBlock | null>
  saveAll: (acceptOverlap: boolean) => Promise<BlockSaveResult | null>
}

/**
 * 修改既有块时要写的字段：只带和打开表单时相比改过的。表单开着时别处（例如外部 Agent 直接生效）改了这个块，
 * 用户没动的字段不能拿打开时的旧值盖回去（红线 1）。起止作为一对一起带；换了类型时任务、项目、标题一起带，
 * 免得和块现在的值拼出一个用户没填过的组合。
 */
export function changedFields(base: BlockDraft, draft: BlockDraft): Partial<BlockDraft> {
  const changes: Partial<BlockDraft> = {}
  const kindChanged = draft.kind !== base.kind
  if (kindChanged) changes.kind = draft.kind
  if (kindChanged || draft.taskId !== base.taskId) changes.taskId = draft.taskId
  if (draft.projectId !== undefined && (kindChanged || draft.projectId !== base.projectId)) changes.projectId = draft.projectId
  if (kindChanged || draft.title !== base.title) changes.title = draft.title
  if (draft.startAt !== base.startAt || draft.endAt !== base.endAt) {
    changes.startAt = draft.startAt
    changes.endAt = draft.endAt
  }
  if (draft.note !== base.note) changes.note = draft.note
  return changes
}

function sameIssue(a: BlockIssue, b: BlockIssue): boolean {
  return a.code === b.code && a.detail === b.detail
}

/** 两段的校验结果合在一起：问题去重，重叠的块按 id 去重。 */
function mergeChecks(first: BlockCheck, second: BlockCheck | null): BlockCheck {
  if (second === null) return first
  const add = <T>(list: T[], more: T[], same: (a: T, b: T) => boolean): T[] => [
    ...list,
    ...more.filter(item => !list.some(other => same(other, item))),
  ]
  return {
    errors: add(first.errors, second.errors, sameIssue),
    warnings: add(first.warnings, second.warnings, sameIssue),
    overlaps: add<CalendarBlock>(first.overlaps, second.overlaps, (a, b) => a.block.id === b.block.id),
  }
}

export function useBlockEditor(initial: BlockFormInitial, blockId: Id | null): BlockEditor {
  const controller = useController()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const [fields, setFields] = useState<BlockFormFields>(() => fieldsFromInitial(initial))
  const [check, setCheck] = useState<{ key: string; result: BlockCheck } | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const original = initial.originalTimes
  // 打开表单时的草稿：保存修改时和它比，只写用户改过的字段（changedFields）
  const [base] = useState(() => toDraft(fieldsFromInitial(initial), tz, initial.originalTimes))
  const draft = useMemo(() => toDraft(fields, tz, original), [fields, tz, original])
  const draft2 = useMemo(() => toSplitDraft(fields, tz), [fields, tz])
  const adjustedTimes = adjustedBlockTimes(fields, draft, tz)
  const split = fields.split ?? null
  const key = draft === null || (split !== null && draft2 === null) ? null : JSON.stringify([draft, draft2])
  const set = (patch: Partial<BlockFormFields>): void => {
    setFields(prev => ({ ...prev, ...patch }))
    setSaveError(null)
  }

  const runCheck = async (): Promise<BlockCheck | null> => {
    if (draft === null || key === null) return null
    const ignore = blockId === null ? {} : { ignoreBlockId: blockId }
    const [first, second] = await Promise.all([
      controller.api.call('blocks.check', { draft, ...ignore }),
      draft2 === null ? Promise.resolve(null) : controller.api.call('blocks.check', { draft: draft2, ...ignore }),
    ])
    const result = mergeChecks(first, second)
    setCheck({ key, result })
    setCheckError(null)
    return result
  }

  function runCheckSafely(): void {
    runCheck().catch((error: unknown) => {
      setCheckError(describeError(locale, errorInfoOf(error)))
    })
  }

  useEffect(() => {
    if (key === null) return undefined
    const timer = setTimeout(() => {
      runCheckSafely()
    }, CHECK_DELAY_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [key])

  const current = check !== null && check.key === key ? check.result : null
  const errors = current?.errors ?? []
  const overlap = current?.warnings.find(issue => issue.code === 'overlap') ?? null
  const otherWarnings = current?.warnings.filter(issue => issue.code !== 'overlap') ?? []
  // 夏令时结束回拨到重复小时后，结束的表盘时刻可能更早，是否跨午夜由两个实际时间点决定（7.4）。
  const crossDayStart = original === undefined
    ? blockId !== null && initial.endMin < initial.startMin
    : crossesLocalMidnight(original.startAt, original.endAt, tz)

  const saveAll = async (acceptOverlap: boolean): Promise<BlockSaveResult | null> => {
    if (saving || draft === null || (split !== null && draft2 === null)) return null
    setSaving(true)
    setSaveError(null)
    try {
      // 校验结果过期（输入刚改过、还没来得及校验）时先校验，保证提示和保存用的是同一份草稿。
      const result = current ?? await runCheck()
      if (result === null || result.errors.length > 0) {
        setSaving(false)
        return null
      }
      if (!acceptOverlap && result.warnings.some(issue => issue.code === 'overlap')) {
        setSaving(false)
        return null
      }
      const saved: TimeBlock[] = []
      saved.push(blockId === null
        ? await controller.api.call('blocks.create', { draft, acceptOverlap })
        : await controller.api.call('blocks.update', { id: blockId, draft: base === null ? draft : changedFields(base, draft), acceptOverlap }))
      let failed: string | null = null
      if (draft2 !== null) {
        try {
          saved.push(await controller.api.call('blocks.create', { draft: draft2, acceptOverlap }))
        } catch (error: unknown) {
          // 第一段已经存下，不回滚：调用方照 failed 说明「第一段已保存，第二段没能保存」。
          failed = describeError(locale, errorInfoOf(error))
        }
      }
      controller.bump(['blocks'])
      // 保存成功后调用方通常会关掉表单；不重置 saving，免得关闭前按钮又能点、重复保存。
      return { saved, failed }
    } catch (error: unknown) {
      setSaving(false)
      // 保存前别处刚加了一个重叠的块：重新校验，把重叠的块列出来让用户决定（C-03）。
      if (isErrorCode(error, 'daybook/block/overlap')) {
        runCheckSafely()
        return null
      }
      setSaveError(describeError(locale, errorInfoOf(error)))
      return null
    }
  }

  const save = async (acceptOverlap: boolean): Promise<TimeBlock | null> => (await saveAll(acceptOverlap))?.saved[0] ?? null

  return {
    fields,
    set,
    draft,
    draft2,
    adjustedTimes,
    current,
    errors,
    overlap,
    otherWarnings,
    checkError,
    saveError,
    saving,
    crossDayStart,
    blocked: draft === null || (split !== null && draft2 === null) || errors.length > 0 || saving,
    save,
    saveAll,
  }
}
