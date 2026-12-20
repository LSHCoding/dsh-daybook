// 记录行共用的几块（任务详情、项目时间线、对话记录页、收件箱）：元信息、AI 来源小标、行内编辑块。
// 元信息照 EntryView 的真实数据：时刻 ·（归属）·（有会话时）会话 · 来源类型，AI 来源的再接来源小标（红线 1：AI 内容与用户原文始终可区分）。

import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { sourceKindName, tCommon } from '../../../shared/i18n/common.ts'
import type { EntryView, Id } from '../../../shared/types.ts'
import { errorInfoOf, isErrorCode, run } from '../api.ts'
import { isComposingKey } from '../appearance.ts'
import { dateTimeLabel } from '../format.ts'
import { describeError, useLocale, useT } from '../i18n.ts'
import { CAPTURE_SHORTCUTS, formatShortcut, matchesShortcut } from '../shortcuts.ts'
import { AiSource } from '../ui/AiSource.tsx'
import { Button } from '../ui/Button.tsx'
import { MarkdownEditor } from '../ui/MarkdownEditor.tsx'
import type { MainController } from './controller.ts'
import { useController, useMain, useToday } from './hooks.ts'

/** 来源还在的 AI 记录才有「打开来源」。 */
export function hasEntrySource(view: EntryView): boolean {
  return view.entry.sourceKind !== 'user' && !view.sourceDeleted && view.entry.sourceRef !== null
}

/** 打开 AI 记录的来源复盘或对话（压返回栈）。 */
export function openEntrySource(controller: MainController, view: EntryView, backLabel: string): void {
  const ref = view.entry.sourceRef
  if (ref === null || !hasEntrySource(view)) return
  controller.jump(view.entry.sourceKind === 'review_insight' ? { name: 'review', id: ref } : { name: 'conversation', id: ref }, backLabel)
}

/**
 * 搜索结果打开的那一条记录（state.highlightEntry）：行带 data-highlight（样式见 components.css），并滚到视口中间（spec/search.md 4.3）。
 * 行是后来才挂上的（详情栏、时间线先读数据）也照样滚：effect 在行挂载时跑。
 */
export function useEntryHighlight(id: Id): { ref: RefObject<HTMLDivElement>; highlighted: boolean } {
  const highlighted = useMain(state => state.highlightEntry === id)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: 'center' })
  }, [highlighted])
  return { ref, highlighted }
}

export interface EntryMetaProps {
  view: EntryView
  /** 是否显示归属（收件箱不写；搜索、项目时间线要写）。 */
  showTarget: boolean
  backLabel: string | undefined
  /** 来源链接是否在 Tab 顺序里；收件箱的行本身是停点，给 false。 */
  tabbable?: boolean
  /** 只要文字不要来源小标（引文里用）。 */
  plain?: boolean
  /** 只画文字（text）或只画来源小标（source）；项目时间线把来源小标放在正文下面（原型 .db-tl-src）。 */
  part?: 'all' | 'text' | 'source'
  /** 归属里不写项目名（项目时间线已经在这个项目里）。 */
  omitProject?: boolean
}

/** 元信息的文字部分：「12-08 18:30 · 会话 · 手写」。 */
export function useEntryMetaText(view: EntryView, showTarget: boolean, omitProject = false): { head: string; kind: string; ai: boolean } {
  const t = useT()
  const locale = useLocale()
  const tz = useMain(state => state.tz)
  const today = useToday()
  const { entry } = view
  const parts: string[] = [dateTimeLabel(entry.recordedAt, tz, today)]
  if (showTarget) {
    const target: string[] = []
    if (view.projectName !== null && !omitProject) target.push(view.projectName)
    if (view.taskTitle !== null) target.push(view.taskTitle)
    if (view.projectName === null && view.taskTitle === null) target.push(tCommon(locale, 'inbox'))
    // 项目直属的记录在时间线里（omitProject）没有可写的归属，不要塞一个空段进去
    if (target.length > 0) parts.push(target.join(' / '))
  }
  if (entry.sessionId !== null) parts.push(t('entry.session'))
  return { head: parts.join(' · '), kind: sourceKindName(locale, entry.sourceKind), ai: entry.sourceKind !== 'user' }
}

export function EntryMeta({ view, showTarget, backLabel, tabbable = true, plain = false, part = 'all', omitProject = false }: EntryMetaProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const sheetLabel = useMain(state => state.taskDialog?.label)
  const { head, kind, ai } = useEntryMetaText(view, showTarget, omitProject)
  const { entry } = view
  const source = (): ReactElement | null => {
    if (!ai || plain) return null
    if (view.sourceDeleted || entry.sourceRef === null) {
      return <AiSource label={tCommon(locale, 'sourceStatus.deleted')} deleted deletedLabel={tCommon(locale, 'sourceStatus.deleted')} />
    }
    return (
      <AiSource
        label={t(entry.sourceKind === 'review_insight' ? 'entry.fromReview' : 'entry.fromConversation')}
        tabbable={tabbable}
        onOpen={() => {
          openEntrySource(controller, view, sheetLabel ?? backLabel ?? '')
        }}
      />
    )
  }
  if (part === 'source') return <>{source()}</>
  return (
    <>
      <span className="db-note-metatext">
        {`${head} · `}
        <span className={ai ? 'db-note-kind' : undefined}>{kind}</span>
      </span>
      {part === 'text' ? null : source()}
    </>
  )
}

const NO_ATTRIBUTES: Readonly<Record<string, string>> = {}
const INVALID: Readonly<Record<string, string>> = { 'aria-invalid': 'true' }

export interface EntryEditorProps {
  view: EntryView
  /** 保存成功或放弃后调用（saved 区分）；调用方把焦点还回去。 */
  onClose: (saved: boolean) => void
}

/**
 * 行内编辑块（外形同任务详情的说明编辑）：Markdown 编辑框（V0.1.5）、⌘↩ 保存、Esc 放弃、空内容「内容为空」、失败时留着并写原因。
 * Esc 只关这个编辑块，不往外冒泡（外面可能是 Sheet 或带选区的列表）；斜杠菜单开着时 Esc 先关菜单（编辑框会 preventDefault）。
 * Esc 和「取消」才是放弃。编辑块被别的操作拆掉（改去编辑另一条、换页、换任务）时，改过的内容照样存进去，不静默丢字（红线 1）：
 * 保存成功弹「已保存记录」；失败时记进 MainController，重新打开同一条时放回编辑框，并弹带「重试」的气泡。
 * 退出、重启前也跟自动保存一样登记补存（ui.flushEdits）。
 */
export function EntryEditor({ view, onClose }: EntryEditorProps): ReactElement {
  const controller = useController()
  const t = useT()
  const locale = useLocale()
  const platform = useMain(state => state.platform)
  const id = view.entry.id
  const key = `entry:${id}:body`
  // 上次拆掉时没存上的内容：放回编辑框，并写明没存上的原因。
  const [kept] = useState(() => controller.unsavedDraft(key))
  const [draft, setDraft] = useState(kept?.text ?? view.entry.body)
  const [error, setError] = useState<string | null>(
    kept === undefined ? null : t('inbox.editFailed', { reason: describeError(locale, kept.error) }),
  )
  // 卸载时的清理读最新的内容：放进 ref。closed：用户已经保存或放弃，卸载时什么都不补；running：保存中的那一次没结束前不发第二次。
  const box = useRef({ draft: kept?.text ?? view.entry.body, saved: view.entry.body, closed: false, running: false })
  const latest = useRef({ controller, t, locale })
  latest.current = { controller, t, locale }

  const dirty = (): boolean => {
    const s = box.current
    return !s.closed && s.draft !== s.saved && s.draft.trim() !== ''
  }

  const write = async (): Promise<void> => {
    const s = box.current
    const value = s.draft
    s.running = true
    try {
      await controller.api.call('entries.update', { id, body: value })
    } finally {
      s.running = false
    }
    s.saved = value
    controller.clearUnsaved(key)
    controller.bump(['entries'])
  }

  const save = async (): Promise<void> => {
    if (draft.trim() === '') {
      setError(t('composer.empty'))
      return
    }
    try {
      box.current.draft = draft
      await write()
      controller.toast(t('entry.saved'))
      box.current.closed = true
      onClose(true)
    } catch (failure: unknown) {
      setError(t('inbox.editFailed', { reason: describeError(locale, errorInfoOf(failure)) }))
    }
  }

  const discard = (): void => {
    box.current.closed = true
    controller.clearUnsaved(key)
    onClose(false)
  }

  useEffect(() => {
    const unregister = controller.registerFlush(async () => {
      if (dirty() && !box.current.running) await write()
    })
    return () => {
      unregister()
      if (!dirty() || box.current.running) return
      // 编辑块已经不在了：失败时没有地方写原因，只能弹气泡并把内容记下来。
      const lost = (failure: unknown): void => {
        const { controller: main, t: translate, locale: lang } = latest.current
        if (isErrorCode(failure, 'daybook/not-found')) {
          main.clearUnsaved(key)
          return
        }
        const info = errorInfoOf(failure)
        const text = box.current.draft
        main.keepUnsaved(key, text, info)
        main.toast(translate('autosave.lost', { reason: describeError(lang, info) }), 'error', {
          label: translate('autosave.retry'),
          run: () => {
            run(main.api.call('entries.update', { id, body: text }).then(() => {
              main.clearUnsaved(key)
              main.bump(['entries'])
            }, lost))
          },
        })
      }
      run(write().then(() => {
        latest.current.controller.toast(latest.current.t('entry.saved'))
      }, lost))
    }
    // 只在挂载、卸载时：读的都是 ref，id 和 controller 在这个编辑块的一生里不变。
  }, [])

  return (
    <div className="db-desc-edit db-inbox-edit" role="group" aria-label={t('common.edit')} onClick={(event) => { event.stopPropagation() }}>
      <MarkdownEditor
        className="db-mde-box"
        ariaLabel={t('common.edit')}
        value={draft}
        platform={platform}
        minLines={3}
        maxLines={12}
        autoFocus
        attributes={error === null ? NO_ATTRIBUTES : INVALID}
        onChange={(next) => {
          box.current.draft = next
          setDraft(next)
          if (error !== null) setError(null)
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return
          if (matchesShortcut(event, CAPTURE_SHORTCUTS.save, platform)) {
            event.preventDefault()
            run(save())
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            discard()
          }
        }}
      />
      {error === null ? null : <span className="db-field-error" role="alert">{error}</span>}
      <div className="db-desc-edit-foot">
        <span className="db-field-hint">{t('sheet.saveHint', { save: formatShortcut(CAPTURE_SHORTCUTS.save, platform) })}</span>
        <Button
          size="sm"
          label={t('common.cancel')}
          onClick={discard}
        />
        <Button
          size="sm"
          variant="primary"
          label={t('common.save')}
          onClick={() => {
            run(save())
          }}
        />
      </div>
    </div>
  )
}
