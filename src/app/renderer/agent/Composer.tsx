// 唯一的输入框。「今天」里它固定在中间那一块（page），有展开的一段就说进那一段（talkId），没有就是新的一段（null）；
// 别的页面由 ⌘J 呼出（float），小窗里是 capture。
// 三处按键一样：↩ 换行；⌘↩ 有字时发送、空着有预览时写入（client.ts 的 commit）；⌥⌘↩ 只记下；空着按 ↑ 进预览，Esc 退一层。
// 键标跟着实际作用走：⌘↩ 此刻做什么（发送、写入、上一句没回应时再试），就写在那个按钮上。
// 高度跟着字走，最多 8 行，是样式里的 field-sizing：用脚本先压矮再量，上面那一块会跟着抖一下，贴底就偏了。
// 草稿按段存在 store 里，换位置、换页都不丢。这里和外层不能用 transform、filter、container：里面的说明浮层是 position: fixed，会跟着错位。

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { isComposingKey } from '../appearance.ts'
import { run } from '../api.ts'
import { useTalkT } from '../i18n.ts'
import { ModelButton } from '../main/ai/ModelButton.tsx'
import { useController, useMain, useToday } from '../main/hooks.ts'
import { Icon } from '../ui/icons.tsx'
import { Popover } from '../ui/Popover.tsx'
import { agentStore, call, canWrite, closeFloat, closeSpotlight, commit, focusComposer, IN_CAPTURE, leave, NEW, newChat, sameChat, setDraft, submit, unpoint, unseen, useAgent, useDraft, useTalk } from './client.ts'
import { useEnv, useKeys } from './env.ts'
import { OffAction, useSettings } from './OffAction.tsx'
import type { Pointed } from './types.ts'
import { isPlaced, livePreview, offWord, pointWord, weekday } from './words.ts'

export interface ComposerProps {
  /** 说进哪一段；null 是新的一段。 */
  talkId: string | null
  variant: 'page' | 'float' | 'capture'
}

export function Composer({ talkId, variant }: ComposerProps): ReactElement {
  const key = talkId ?? NEW
  const draft = useDraft(key)
  const talk = useTalk(talkId)
  const focus = useAgent(s => s.focus)
  const { off, profile, model } = useAgent(s => s.status), offline = off !== null
  const { locale } = useEnv(), t = useTalkT(), keys = useKeys()
  const today = useToday(), { platform } = useController().api
  const input = useRef<HTMLTextAreaElement>(null)
  const day = focus.find(item => item.kind === 'day')
  const typed = draft.trim() !== ''
  const asking = talk !== null && talk.question !== null && talk.busy === null
  const editable = talk !== null && livePreview(talk) !== null
  // 只有改规则、改状态这类没有时段可拖的，不提日历
  const direct = talk !== null && (livePreview(talk)?.items.some(isPlaced) ?? false)
  // 小窗的空框留两行：看得出能写好几句，占位字下面放得下按键
  const roomy = variant === 'capture' && talkId === null

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isComposingKey(event.nativeEvent)) return // 组字中的回车是选词，Esc 是取消组字
    const mod = event.metaKey || event.ctrlKey
    if (event.key === 'Enter') {
      if (!mod) return // 换行，浏览器自己来
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || event.shiftKey) return
      if (event.altKey) submit(talkId, 'note')
      else commit(talkId)
      return
    }
    if (event.key === 'ArrowUp' && draft === '' && !mod && !event.altKey && !event.shiftKey) {
      const last = talkId === null ? undefined : [...document.querySelectorAll<HTMLElement>(`[data-talk="${talkId}"] .db-tk-preview[data-live] .db-tk-item`)].at(-1)
      if (last !== undefined) { event.preventDefault(); last.focus() }
      return
    }
    if (event.key === 'Backspace' && draft === '' && focus.length > 0) {
      const last = focus.at(-1)
      if (last !== undefined) unpoint(last)
      return
    }
    if (event.key !== 'Escape') return
    if (document.querySelector('.db-popover') !== null) return // 留给开着的浮层（ui/focus.ts 的 useStrayEscape）
    event.preventDefault()
    event.stopPropagation()
    if (agentStore.getState().spotlight !== null) closeSpotlight()
    else if (talkId !== null || variant === 'capture') leave()
    else if (variant === 'float') closeFloat()
    else event.currentTarget.blur()
  }

  const about = focus.find(item => item.kind === 'task' || item.kind === 'project' || (item.kind === 'save' && (item.taskId ?? item.projectId) !== undefined))
  const fresh = useAgent(s => s.chat.back)
  const hint = asking
    ? t('talk.box.answer')
    : talkId !== null
      ? t(editable ? 'talk.box.adjust' : 'talk.box.more')
      : offline
        ? t('talk.box.offline')
        : fresh ? t('talk.box.fresh') : about !== undefined ? t('talk.box.about') : day === undefined ? t('talk.box.empty') : t(day.date < today ? 'talk.box.past' : 'talk.box.future', { day: weekday(locale, day.date) })
  // dsh 没开时新的一段只能存成想法，不分两个按钮
  const only = offline && talkId === null
  return (
    <div
      className="db-tk-composer"
      data-variant={variant}
      data-talk={talkId ?? undefined}
      onMouseDown={(event) => {
        if (!(event.target instanceof Element) || event.target.closest('textarea, .db-popover') !== null) return
        // 点按钮、标签不抢焦点；点旁边的空处也是要写字
        event.preventDefault()
        if (event.target.closest('button') === null) input.current?.focus()
      }}
    >
      {focus.length === 0 ? null : <div className="db-ag-points">{focus.map(item => <PointTag key={JSON.stringify(item)} item={item} />)}</div>}
      <div className="db-tk-field">
        <textarea
          ref={input}
          rows={1}
          value={draft}
          placeholder={roomy ? `${hint}\n${t('talk.box.captureHint', { pick: keys.pick, esc: keys.esc })}` : hint}
          aria-label={t(talkId === null ? 'talk.box.label' : 'talk.box.labelMore')}
          aria-keyshortcuts={platform === 'darwin' ? 'Meta+J' : 'Control+J'}
          spellCheck={false}
          onChange={(event) => { setDraft(key, event.target.value) }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="db-tk-composer-foot">
        {offline ? null : <ChatButton />}
        {offline || model === null ? null : <ModelButton use="talk" now={model} onClosed={() => { input.current?.focus({ preventScroll: true }) }} />}
        {editable
          ? <span className="db-tk-small">{typed || IN_CAPTURE || !direct ? '' : t('talk.box.direct')}</span>
          : off !== null
            ? <Off text={t('talk.box.offlineNote', { why: offWord(locale, off, profile) })} />
            : <Scope />}
        <span className="db-ag-gap" />
        {/* 「今天」和小窗的空框一直有这两个按钮，空着时变淡；浮窗里打了字才出现 */}
        {variant === 'page' || roomy || typed
          ? (
            <span className="db-tk-send" data-buttons={roomy ? '' : undefined}>
              {only ? null : <button type="button" className={roomy ? 'db-btn db-btn-quiet db-btn-sm' : 'db-ag-link db-tk-note'} disabled={!typed} title={t('talk.box.noteTip', { keys: keys.note })} onClick={() => { submit(talkId, 'note') }}>{t('talk.box.note')}{variant === 'page' ? null : <kbd>{keys.note}</kbd>}</button>}
              <button type="button" className={roomy ? 'db-btn db-btn-primary db-btn-sm' : 'db-ag-link db-tk-say'} data-main="" disabled={!typed} onClick={() => { submit(talkId) }}>{t(only ? 'talk.box.keep' : 'talk.box.say')}<kbd data-off={!typed && talk !== null && (canWrite(talk) || unseen(talk)) ? '' : undefined}>{keys.send}</kbd></button>
            </span>
          )
          : null}
      </div>
    </div>
  )
}

/**
 * 「新对话」：一天里说的都在同一个对话里，要它忘掉前面的才点。放在最左边：和「谁来答、能看到什么」是一类，离发送最远，三处位置一样。
 * 还没聊过就不出现；点过以后、说下一句之前，这里换成「接着刚才的」。
 */
function ChatButton(): ReactElement | null {
  const t = useTalkT()
  const { started, back } = useAgent(s => s.chat)
  // 它正回着话时不换：那句话还在这个对话里
  const busy = useAgent(s => s.talks.some(talk => talk.busy !== null))
  if (back) return <button type="button" className="db-ag-link db-tk-back" title={t('talk.box.sameTip')} onClick={() => { run(sameChat()) }}>{t('talk.box.same')}</button>
  if (!started) return null
  return <button type="button" className="db-tk-newchat" aria-label={t('talk.box.new')} title={t('talk.box.newTip')} disabled={busy} onClick={() => { run(newChat()) }}><Icon name="new-chat" /></button>
}

/** 说不了话时那一行：地方不够只截说明，能点的那个一直完整。 */
function Off({ text }: { text: string }): ReactElement {
  return <span className="db-tk-off"><span className="db-tk-small" title={text}>{text}</span><OffAction /></span>
}

function PointTag({ item }: { item: Pointed }): ReactElement {
  const label = pointWord(useEnv(), item), t = useTalkT()
  return (
    <span className="db-ag-point">
      <span className="db-truncate">{label}</span>
      <button type="button" aria-label={t('talk.box.unpoint', { label })} onClick={() => { unpoint(item); focusComposer() }}><Icon name="close" className="db-icon-12" /></button>
    </span>
  )
}

/** 「能看到全部内容」：地方不够时只剩眼睛图标，不截成半句。点开是文件夹路径和范围。 */
export function Scope(): ReactElement {
  const t = useTalkT()
  const [open, setOpen] = useState(false)
  const [dir, setDir] = useState('')
  const full = useMain(s => s.prefs?.agent.visibility) !== 'basic'
  useEffect(() => { if (open) call('rules.info', {}).then((info) => { setDir(info.dir) }, () => {}) }, [open])
  const toSettings = useSettings()
  const sees = t(full ? 'talk.scope.full' : 'talk.scope.basic')
  return (
    <Popover
      open={open}
      onClose={() => { setOpen(false) }}
      label={t('talk.scope.label')}
      className="db-tk-scope-pop"
      trigger={(
        <button type="button" className="db-tk-small db-tk-scope" aria-expanded={open} aria-label={sees} title={sees} onClick={() => { setOpen(!open) }}>
          <Icon name="eye" />
          <span>{sees}</span>
        </button>
      )}
    >
      <p>{t('talk.scope.folder')}</p>
      <p className="db-tk-path">{dir}</p>
      <p>{t(full ? 'talk.scope.fullMore' : 'talk.scope.basicMore')}</p>
      <p>{t('talk.scope.nothing')}</p>
      <button type="button" className="db-ag-link db-tk-scope-go" data-main="" onClick={() => { setOpen(false); toSettings('rules') }}>{t('talk.scope.settings')}</button>
    </Popover>
  )
}
