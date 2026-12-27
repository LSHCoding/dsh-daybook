// 和内置 Agent 的一段段对话（V0.1.9 design-spec 2.1，规则见 design/talk-spec.md、box-spec.md）。
//
// - 模型只交预览。写库只有两条路：用户点了写入、整句说了确认（write）；或者用户这句话里明说了其余照写、模型也这么认为（submitPreview）。
// - 程序听得懂的整句（确认、算了、撤回、先别写、选项）立刻办，不等模型，dsh 没开也行；其余交给注入的 runAgent。
// - 话一发出，当前预览就写不了了（busy），直到它交出新的一版、没回应、或者用户按了停。
// - 每次都从库里现读现写（record.ts 说明了为什么），内存里只有正在跑的那几轮和「刚写完」这个记号。
//   坑：调了会改库的别的函数之后，手上那份 TalkRecord 就旧了，要重新 load。
// - 主进程不拼给人看的句子：程序自己的回话是 TalkNotice，程序问的问题只给结构，字由界面按语言拼。
// 日志只记事件、错误码和数量。

import type { AppApi } from '../../../../shared/app-api.ts'
import { DaybookError, toErrorInfo, type ErrorInfo } from '../../../../shared/errors.ts'
import type {
  Talk, TalkChat, TalkContext, TalkDay, TalkItemPatch, TalkMessage, TalkNotice, TalkOrigin, TalkQuestion, TalkStep, TalkUndone,
} from '../../../../shared/talk.ts'
import { addDays } from '../../../../shared/time.ts'
import type { Id, LocalDate, ModelSource } from '../../../../shared/types.ts'
import { newId } from '../../store/ids.ts'
import { tx } from '../../store/db.ts'
import { write as inTransaction } from '../context.ts'
import { dropNul, LIMITS } from '../params.ts'
import { int, many, str } from '../sql.ts'
import { createApply } from './apply.ts'
import { createDayChat } from './chat.ts'
import { createDay } from './day.ts'
import { dueOf, gapsOf, isTimed, isWaiting, lateDue, sameTask, taskIdOf, timedItems, willBeDone, willReopen } from './items.ts'
import {
  asksToWrite, asksUser, commandOf, consentIn, declines, mayAnswer, minutesOf, namedItems, onlyIn, onlyOf, pickOption, pointedItems,
  saysWrite, undoOneOf, undoOrKeep, yesOrNo,
  type Command,
} from './phrases.ts'
import type { TalkAgentPort, TalkDeps, TalkPreviewResult, TalkPromptState } from './ports.ts'
import {
  changesNothing, freeGroup, leftOut, NOTHING_CHANGES, readPreviewArgs, settleDues, toArgs, type OfferArgs, type PreviewArgs,
} from './preview-args.ts'
import {
  ask, asksAbout, beyondAsked, contentOf, differsFromVersion, differsOf, keepPreview, lettered, mergeEdits, moveDues, newVersion,
  overlapsOf, refresh, renderPreview, setLength, shownRemarks, unaskLate, type PendingSpan, type PreviewScope,
} from './preview.ts'
import {
  liveTalks, loadTalk, newRecord, OFFER_ROW, recentTalks, removeTalk, saveObjects, saveTalk, talksOn,
  type DraftItem, type GoneItem, type StoredOffer, type StoredResult, type TalkRecord, type Undoable,
} from './record.ts'
import { createWorld, MINUTE } from './world.ts'

/** 有预览时它顺带说的话，长过这个就是在复述预览，不留。 */
const REMARK_MAX = 200
const TITLE_MAX = 40
/** 一轮里收几版预览：一版够了，多两次给它自己改错。再交就停下，不然预览会一直在用户眼前变。 */
const PREVIEWS_PER_ROUND = 3

/** 正在跑的一轮。sentAt 是话发出去的时刻，手改和它回话交错时按它分先后。 */
interface Round {
  id: number
  sentAt: number
  step: TalkStep
  /** 已经交过预览：界面不用再等，只等它最后有没有一句话。 */
  previewed: boolean
  /** 收过几版预览。 */
  previews: number
  /** 改回了原样、预览空了：它接着说的话要留下，不然用户那句像没人理。 */
  emptied?: boolean
  /** 还没说完的长回答，只留在内存里。 */
  partial: TalkMessage | null
}

/** 刚写入、刚算了，用户还没再开口的那一段。absorbed：它刚并回来的一次修改，撤回时只撤这一次。 */
interface Fresh {
  id: Id
  absorbed: { childId: Id; count: number; saved: Pick<TalkRecord, 'results' | 'messages' | 'previews' | 'writtenAt'> } | null
}

export function createTalkService(deps: TalkDeps) {
  const { ctx, rules } = deps
  const { db } = ctx
  const world = createWorld(ctx, deps.services)
  const apply = createApply(deps, world)
  const chat = createDayChat(db, world.today)
  const rounds = new Map<Id, Round>()
  /** 每段没定的对话上一次给界面的预览：时间过去、日历变了，和它不一样才再发。 */
  const sent = new Map<Id, string>()
  /**
   * 提醒过「后来手改过」的撤回：要撤的是哪几件 → 提醒那一刻它们的样子。「仍然撤回」只对看过的那份算数。
   * 只在内存里：重启之后点「仍然撤回」会再提醒一次。
   */
  const warned = new Map<string, string>()
  let fresh: Fresh | null = null
  let brokenLogged = 0

  // ───────────────────────────── 读、存、发 ─────────────────────────────

  function load(id: Id): TalkRecord {
    const talk = loadTalk(db, id)
    if (talk === null) throw new DaybookError('daybook/not-found', 'talk')
    return talk
  }

  const isBusy = (talk: TalkRecord): boolean => rounds.get(talk.id)?.previewed === false
  /** 过夜没确认：不算占用，日历上也不画。 */
  const isExpired = (talk: TalkRecord): boolean => talk.live && talk.date < world.today()
  const kept = (talk: TalkRecord): StoredResult[] => talk.results.filter(result => !result.undone)

  /** 写进去之后没手改过的那几条。它们的快照随这一段自己后来的写入、撤回一起更新；手改过的不更新，撤回时照样先提醒。 */
  const untouched = (talk: TalkRecord): StoredResult[] => kept(talk).filter(result => apply.changesSince(result).length === 0)

  /** 没定的几段，不含过夜的。 */
  function openTalks(): TalkRecord[] {
    return liveTalks(db).filter(talk => talk.mergedInto === null && !isExpired(talk))
  }

  function pendingSpans(self: Id | null): PendingSpan[] {
    return openTalks().filter(talk => talk.id !== self).flatMap(talk => timedItems(talk.items).map(x => ({
      key: `${talk.id}:${x.n}`, title: x.title, taskId: x.taskId ?? null, startAt: x.startAt, endAt: x.endAt,
    })))
  }

  const scopeOf = (talk: TalkRecord): PreviewScope => ({ world, pending: pendingSpans(talk.id) })

  /** 这一段说的是什么：第一条的标题，没有条目时是第一句话。 */
  function titleOf(talk: TalkRecord): string {
    const item = talk.live ? talk.items[0] : undefined
    const result = talk.results[0]
    const text = item === undefined
      ? result === undefined ? talk.previews.at(-1)?.items[0]?.title ?? talk.messages[0]?.text ?? '' : result.body ?? result.title
      : item.body ?? item.changes?.title ?? item.title
    return text.slice(0, TITLE_MAX)
  }

  function view(talk: TalkRecord): Talk {
    const round = rounds.get(talk.id)
    const isFresh = fresh?.id === talk.id
    const preview = renderPreview(scopeOf(talk), talk)
    if (preview === null) sent.delete(talk.id)
    else sent.set(talk.id, JSON.stringify(preview))
    return {
      id: talk.id,
      kind: talk.kind,
      date: talk.date,
      startedAt: talk.startedAt,
      state: talk.state,
      messages: round?.partial === undefined || round.partial === null ? talk.messages : [...talk.messages, round.partial],
      previews: preview === null ? talk.previews : [...talk.previews.slice(0, -1), preview],
      live: talk.live,
      expired: isExpired(talk),
      busy: round === undefined || round.previewed ? null : { since: round.sentAt, step: round.step },
      question: talk.question,
      offers: talk.offers.map(offer => ({
        id: offer.id, action: offer.action, title: offer.title, done: offer.done,
        ...(offer.action === 'remove-block' ? { startAt: offer.startAt, endAt: offer.endAt } : {}),
      })),
      results: talk.results.map((result) => {
        const { editedFrom, ...shown } = apply.publicResult(result)
        // 改掉的旧值只标到用户下一次开口
        return isFresh && editedFrom !== undefined ? { ...shown, editedFrom } : shown
      }),
      notWritten: talk.notWritten.map(x => x.n),
      // 上次退出时断在半路的：那一轮不会再有回音了
      problem: talk.problem ?? (talk.waiting.length > 0 && round === undefined ? { kind: 'failed', error: { code: 'daybook/talk/no-response' } } : null),
      fresh: isFresh,
      ...(isFresh && fresh?.absorbed !== undefined && fresh.absorbed !== null ? { changedCount: fresh.absorbed.count } : {}),
      ...(talk.mergedInto === null ? {} : { mergedInto: talk.mergedInto }),
      context: talk.context,
    }
  }

  function save(...talks: TalkRecord[]): void {
    inTransaction(ctx, ['talks'], () => {
      for (const talk of talks) saveTalk(db, talk, ctx.now())
    })
  }

  function emit(talk: TalkRecord): void {
    deps.emit({ talk: view(talk) })
  }

  /** 存下来并告诉界面。 */
  function commit(...talks: TalkRecord[]): void {
    save(...talks)
    for (const talk of talks) emit(talk)
  }

  /** 读一批给界面：坏的那一段跳过，不能让整页打不开。 */
  function viewAll({ talks, broken }: { talks: TalkRecord[]; broken: number }): Talk[] {
    let bad = broken
    const shown = talks.filter(talk => talk.mergedInto === null && talk.messages.length > 0).flatMap((talk) => {
      try {
        return [view(talk)]
      } catch {
        bad++
        return []
      }
    })
    if (bad > brokenLogged) ctx.log.warn('talk: unreadable records', { count: bad })
    brokenLogged = Math.max(brokenLogged, bad)
    return shown
  }

  // ───────────────────────────── 一段的来回 ─────────────────────────────

  function newTalk(context: TalkContext | null, kind: Talk['kind'] = 'say'): TalkRecord {
    const last = recentTalks(db, world.today()).talks
      .findLast(talk => talk.mergedInto === null && talk.kind === 'say' && talk.date === world.today() && (talk.live || talk.state === 'written'))
    return newRecord({ id: newId('talk'), date: world.today(), startedAt: ctx.now(), kind, context, prevId: last?.id ?? null })
  }

  /** 消息、按钮的编号只要在一段里不重。 */
  function nextId(talk: TalkRecord, prefix: string): string {
    const used = [...talk.messages, ...talk.offers].map(x => Number(x.id.slice(1))).filter(n => Number.isInteger(n))
    return `${prefix}${Math.max(0, ...used) + 1}`
  }

  function say(talk: TalkRecord, text: string): TalkMessage {
    const message: TalkMessage = { id: nextId(talk, 'm'), role: 'user', at: ctx.now(), text }
    talk.messages.push(message)
    return message
  }

  function reply(talk: TalkRecord, text: string, notice?: TalkNotice): void {
    talk.messages.push({ id: nextId(talk, 'm'), role: 'agent', at: ctx.now(), text, ...(notice === undefined ? {} : { notice }) })
  }

  /** 过夜的一段接着说，就算今天的。 */
  function bringToToday(talk: TalkRecord): void {
    if (talk.date >= world.today()) return
    talk.startedAt = ctx.now()
    talk.date = world.today()
  }

  /** 用户又开口了：「已写入 2 条　撤回」那一行收起来。 */
  function endFresh(exceptId: Id | null = null): void {
    const old = fresh
    fresh = null
    if (old === null || old.id === exceptId) return
    const talk = loadTalk(db, old.id)
    if (talk !== null) emit(talk)
  }

  function setFresh(id: Id, absorbed: Fresh['absorbed'] = null): void {
    if (fresh !== null && fresh.id !== id) endFresh()
    fresh = { id, absorbed }
  }

  function clean(text: string): string {
    const said = dropNul(text).trim()
    if (said === '') throw new DaybookError('daybook/invalid-params', 'text')
    if (said.length > LIMITS.body) throw new DaybookError('daybook/entry/too-long')
    return said
  }

  function send(params: { talkId: Id | null; text: string; context?: TalkContext }): { talkId: Id } {
    const text = clean(params.text)
    const context = params.context ?? null
    let talk = params.talkId === null ? null : load(params.talkId)
    // 已经写入、算了、并掉的那一段不再接话：另起一段
    if (talk !== null && (talk.state !== 'talking' || talk.mergedInto !== null)) talk = null
    if (talk?.live === true) bringToToday(talk)
    if (talk?.question?.kind === 'undo' && !isBusy(talk)) {
      // 正问着「还是要撤回吗」：这句先当回答。「撤回」在这里是答应，不是又要撤一次
      const answer = answerOf(talk.question, text)
      if (answer !== null) return takeAnswer(talk, talk.question, answer, { text, context })
    }
    const command = commandOf(text)
    if (command === 'undo') return undoBySaying(talk, text, context)
    if (talk === null && (command === 'confirm' || command === 'drop')) return decideFromNewBox(text, command, context)
    // 没确认的预览只有一份，它在回话的也只有一句：从哪个框说的，都接在那一段里
    talk ??= inProgress()
    const undone = undoOne(talk, text, context)
    if (undone !== null) return undone
    return (talk === null ? null : answerHere(talk, text, command, context))
      ?? toAgent(talk, text, context, { isNewBox: params.talkId === null })
  }

  /** 没完的那一段：它正在回话的，没有就是还没确认的（最后开始的一段）。 */
  function inProgress(): TalkRecord | null {
    const running = [...rounds].filter(([, round]) => !round.previewed).map(([id]) => loadTalk(db, id))
    const busy = running.find(talk => talk !== null && !isExpired(talk))
    return busy ?? openTalks().at(-1) ?? null
  }

  /** 在一段里说的整句：程序听得懂的立刻办；返回 null 就交给模型。 */
  function answerHere(talk: TalkRecord, text: string, command: Command | null, context: TalkContext | null): { talkId: Id } | null {
    const { question } = talk
    // 它问着「后面几周要不要也建好」「截止要不要一起改」：「不要了」是回答，不是整份算了
    const isNo = declines(text) && !isBusy(talk) && talk.waiting.length === 0 && (question?.kind === 'late' || question?.kind === 'model' || asksInRemarks(talk))
    if (command === 'drop' && !isNo && (talk.live || isBusy(talk) || question !== null)) {
      say(talk, text)
      endFresh(talk.id)
      return { talkId: finishDrop(talk).id }
    }
    // 它在干活，或者还有一句它没看到：「确认」说的不一定是这一版，连同前面那句一起交给它
    if (isBusy(talk) || talk.waiting.length > 0) return null
    if (command === 'hold') return notice(talk, text, { kind: 'held' })
    // 它（或程序）问着一句，用户明说了写入、只写哪几条：和点按钮一样，照眼前的写。坑：「写入」以前被当成答应「截止一起改」
    // 「只写第 1 条」选中的不缺东西时，问着别的那条多久也不用等。它给了选项时，「先写第一个」是在选
    const named = onlyOf(text, talk.items.length)
    const isPick = question?.kind === 'model' && question.options.length > 0 && /[一二两三四1-4]个/.test(text)
    const writes = talk.live && !isPick && saysWrite(text, talk.items.length) && (question?.kind === 'model' || question?.kind === 'late'
      || (Array.isArray(named) && gapsOf(talk.items.filter(x => named.includes(x.n))).length === 0))
    if (question !== null && !writes) {
      const answer = answerOf(question, text)
      if (answer !== null) return takeAnswer(talk, question, answer, { text, context })
      if (command === 'confirm' && (question.kind === 'duration' || question.kind === 'title')) return notice(talk, text, { kind: 'missing' })
      return null
    }
    // 它最后说的不是这版预览时，「可以」指的多半是那句回答
    if (!talk.live || !meansPreview(talk, text)) return null
    if (isNo) return null
    const only = command === 'confirm' ? 'all' : named
    if (only === null || (only !== 'all' && only.some(n => !talk.items.some(x => x.n === n)))) return null
    const chosen = only === 'all' ? null : only
    readyItems(talk, chosen)
    endFresh(talk.id)
    say(talk, text)
    save(talk)
    const { differs } = write({ talkId: talk.id, ...(chosen === null ? {} : { only: chosen }) })
    const after = load(talk.id)
    if (differs && chosen !== null && setAside(after, x => !chosen.includes(x.n))) {
      const marked = after.differs.filter(x => chosen.includes(x.n))
      if (after.question === null) ask(world, after)
      newVersion(scopeOf(after), after)
      after.differs = marked
      keepPreview(scopeOf(after), after)
      commit(after)
    }
    return { talkId: after.mergedInto ?? talk.id }
  }

  /** 说明里还问着用户一句，看得见的才算（说到的那条手改过，说明就收起了）。 */
  const asksInRemarks = (talk: TalkRecord): boolean => talk.last === 'asking' && shownRemarks(talk).some(remark => asksUser(remark.text))

  /**
   * 整句的「可以」「写入」说的是不是眼前这版预览。
   * 坑：它常把要问的写在说明里（「后面几周要不要也建好？」）、不放进 question，这时的「可以」答的是那句话，当成确认就写错了。
   */
  function meansPreview(talk: TalkRecord, text: string): boolean {
    if (talk.last === 'preview' || saysWrite(text, talk.items.length)) return true
    return talk.last === 'asking' && !(mayAnswer(text) && asksInRemarks(talk))
  }

  /**
   * 用户说了只写哪几条：没选上的先收起来，能恢复，写完算「没写」。返回收了没有。
   * 坑：这次不一定写得成（要再看一眼、还缺时长、日历变了），留着的话下一句「可以」会连它们一起写。
   */
  function setAside(talk: TalkRecord, isLeftOut: (x: DraftItem) => boolean): boolean {
    const rest = talk.items.filter(isLeftOut)
    if (rest.length === 0 || rest.length === talk.items.length) return false
    talk.trash = [...talk.trash, ...rest.map(x => ({ ...x, goneAt: ctx.now(), shown: true, aside: true }))].sort((a, b) => a.n - b.n)
    talk.items = talk.items.filter(x => !rest.includes(x))
    for (const x of rest) settle(talk, x.n)
    settleDues(world, talk.items)
    return true
  }

  /** 预览是程序或用户动的，它没再说话：说明里没答的那句还问着。 */
  const lastAfterEdit = (talk: TalkRecord): 'preview' | 'asking' => (asksInRemarks(talk) ? 'asking' : 'preview')

  function notice(talk: TalkRecord, text: string, kind: TalkNotice): { talkId: Id } {
    endFresh(talk.id)
    say(talk, text)
    reply(talk, '', kind)
    commit(talk)
    return { talkId: talk.id }
  }

  /** 在新框里说「确认」「算了」：只有一段放着就是说它。确认不直接写，展开给用户看一眼，再说一次才写。 */
  function decideFromNewBox(text: string, command: 'confirm' | 'drop', context: TalkContext | null): { talkId: Id } {
    const open = openTalks()
    const only = open.length === 1 ? open[0] : undefined
    if (only !== undefined) {
      endFresh(only.id)
      if (command === 'drop') {
        say(only, text)
        return { talkId: finishDrop(only).id }
      }
      return { talkId: reopen({ talkId: only.id }).id }
    }
    const asking = newTalk(context)
    asking.last = 'answer'
    if (open.length === 0) return notice(asking, text, { kind: 'nothing-pending' })
    endFresh()
    say(asking, text)
    asking.question = { kind: 'which-talk', options: lettered(open.slice(-4).map(talk => ({ talkId: talk.id, label: titleOf(talk) }))) }
    commit(asking)
    return { talkId: asking.id }
  }

  // ───────────────────────────── 它问、用户答 ─────────────────────────────

  type Answer =
    | { kind: 'minutes'; minutes: number }
    | { kind: 'move'; move: boolean }
    | { kind: 'talk'; talkId: Id }
    | { kind: 'force'; force: boolean }
    | { kind: 'model'; label: string; detail?: string }

  function optionAnswer(question: TalkQuestion, index: number): Answer | null {
    switch (question.kind) {
      case 'duration': {
        const option = question.options[index]
        return option === undefined ? null : { kind: 'minutes', minutes: option.minutes }
      }
      case 'late': {
        const option = question.options[index]
        return option === undefined ? null : { kind: 'move', move: option.move }
      }
      case 'which-talk': {
        const option = question.options[index]
        return option === undefined ? null : { kind: 'talk', talkId: option.talkId }
      }
      case 'undo': {
        const option = question.options[index]
        return option === undefined ? null : { kind: 'force', force: option.force }
      }
      case 'model': {
        const option = question.options[index]
        return option === undefined ? null : { kind: 'model', label: option.label, ...(option.detail === undefined ? {} : { detail: option.detail }) }
      }
      case 'title':
        return null
    }
  }

  function answerOf(question: TalkQuestion, text: string): Answer | null {
    if (question.kind === 'duration') {
      const minutes = minutesOf(text)
      if (minutes !== null) return { kind: 'minutes', minutes }
      // 「2」可能是两小时，也可能是第二个
      if (/^\d+$/.test(text.trim())) return null
    }
    if (question.kind === 'late') {
      const yes = declines(text) ? false : yesOrNo(text)
      if (yes !== null) return { kind: 'move', move: yes }
    }
    if (question.kind === 'undo') {
      const force = undoOrKeep(text)
      if (force !== null) return { kind: 'force', force }
    }
    const options = question.options.map(option => ('label' in option ? option : { label: '' }))
    const index = pickOption(text, options)
    return index === null ? null : optionAnswer(question, index)
  }

  function choose(params: { talkId: Id; optionId: string }): { talkId: Id } {
    const talk = load(params.talkId)
    const { question } = talk
    const index = question?.options.findIndex(option => option.id === params.optionId) ?? -1
    const answer = question === null || isBusy(talk) ? null : optionAnswer(question, index)
    if (question === null || answer === null) throw new DaybookError('daybook/not-found', 'option')
    if (talk.live) bringToToday(talk)
    return takeAnswer(talk, question, answer, null)
  }

  /** 照选的办。said 是打字答的那句；点选项时是 null（程序的选项没有字，不记成一句话）。 */
  function takeAnswer(
    talk: TalkRecord, question: TalkQuestion, answer: Answer, said: { text: string; context: TalkContext | null } | null,
  ): { talkId: Id } {
    if (answer.kind === 'model') {
      const { kind: _kind, ...chosen } = answer
      return toAgent(talk, said?.text ?? chosen.label, said?.context ?? null, { chosen })
    }
    endFresh(talk.id)
    const message = said === null ? null : say(talk, said.text)
    talk.question = null
    switch (answer.kind) {
      case 'talk':
        // 这一段只是问了一句「是哪一段」，答完就收进那一段里
        talk.mergedInto = answer.talkId
        commit(talk)
        return { talkId: reopen({ talkId: answer.talkId }).id }
      case 'force': {
        const { undoing } = talk
        talk.undoing = null
        askAgain(talk, undoing?.question ?? null)
        commit(talk)
        if (!answer.force || undoing === null) return { talkId: talk.id }
        const target = { talkId: undoing.talkId, ...(undoing.n === undefined ? {} : { n: undoing.n }) }
        const out = undo({ ...target, force: true }, undoing.state)
        // 问着的时候又加了、改了东西：把现在的列出来再问一次
        if (out.refused.length > 0) return askForce(talk, null, null, target, out.refused)
        if (out.failed !== undefined) {
          // 撤的可能就是说话的这一段，重读
          const back = load(talk.id)
          reply(back, '', { kind: 'undo-left' })
          commit(back)
        }
        return { talkId: talk.id }
      }
      case 'minutes':
        for (const x of talk.items) if (asksAbout(question, x.n)) setLength(x, answer.minutes)
        break
      case 'move':
        if (answer.move && 'items' in question) moveDues(world, talk.items, question.items)
        break
    }
    ask(world, talk)
    if (answer.kind === 'move' && !answer.move) {
      refresh(scopeOf(talk), talk)
    } else {
      newVersion(scopeOf(talk), talk)
      if (message !== null) message.previewVersion = talk.previews.at(-1)?.version ?? 1
    }
    talk.last = lastAfterEdit(talk)
    commit(talk)
    return { talkId: talk.id }
  }

  /** 被「还是要撤回吗」顶掉的问题放回去。程序问的那几样重新算一遍：这期间可能已经手改好了。 */
  function askAgain(talk: TalkRecord, question: TalkQuestion | null): void {
    unaskLate(talk.items, question)
    talk.question = question?.kind === 'model' || question?.kind === 'which-talk' ? question : null
    if (talk.live) ask(world, talk)
  }

  // ───────────────────────────── 交给模型的一轮 ─────────────────────────────

  /** isNewBox：从新的框里说的，接进了还没确认的那一段（没有就是新的一段）。 */
  function toAgent(
    existing: TalkRecord | null, text: string, context: TalkContext | null,
    { chosen, isNewBox = false }: { chosen?: { label: string; detail?: string }; isNewBox?: boolean } = {},
  ): { talkId: Id } {
    const talk = existing ?? newTalk(context)
    const before = existing === null ? null : loadTalk(db, existing.id)
    if (existing !== null && isNewBox) {
      // 那一段早先看着哪天、指着什么，和这句没有关系
      talk.context = context
    } else if (existing !== null && context !== null) {
      // 没带日子就是在今天说的
      const { date: _date, ...rest } = talk.context ?? {}
      talk.context = { ...rest, ...context }
    }
    endFresh(talk.id)
    cancelRound(talk)
    const message = say(talk, text)
    talk.waiting.push({ messageId: message.id, text, ...(chosen === undefined ? {} : { chosen }) })
    return startRound(talk, isNewBox ? { before, text, context } : null)
  }

  /**
   * 它问了一句、还没有预览，这时换了新的对话（过了零点、点了「新对话」）：新的那个看不到前面，用户当初那几句要一起带上，
   * 不然只剩一个「周二的」。有预览的不用：预览每句都带。
   */
  function askedAbout(talk: TalkRecord): string[] {
    if (talk.live || talk.asked?.kind !== 'model') return []
    const waiting = new Set(talk.waiting.map(x => x.messageId))
    return talk.messages.filter(message => message.role === 'user' && !waiting.has(message.id)).map(message => message.text)
  }

  /** 不等正在跑的那一轮了。交过预览的也要取消：dsh 那边还没说完，模型可能还在接着调工具，一直花用户的钱。 */
  function cancelRound(talk: TalkRecord): void {
    if (rounds.delete(talk.id)) deps.cancelAgent(talk.id)
  }

  /** 几段共用一个会话，同时只能有一轮：翻出早先的一段接着说时，别的段还在等的那句不等了，留着能「再试」。 */
  function interruptOthers(id: Id): void {
    for (const [otherId, { previewed }] of [...rounds]) {
      if (otherId === id) continue
      const other = load(otherId)
      cancelRound(other)
      if (previewed) continue
      failRound(other, { code: 'daybook/llm/cancelled' })
      commit(other)
    }
  }

  /** said 是从新的框里说的那句：dsh 没开时存成想法；before 是接进去之前的那一段，没有就是新的一段。 */
  function startRound(
    talk: TalkRecord, said: { before: TalkRecord | null; text: string; context: TalkContext | null } | null,
  ): { talkId: Id } {
    interruptOthers(talk.id)
    talk.round += 1
    talk.problem = null
    talk.asked = talk.question ?? talk.asked
    talk.question = null
    save(talk)
    rounds.set(talk.id, { id: talk.round, sentAt: ctx.now(), step: 'thinking', previewed: false, previews: 0, partial: null })
    try {
      const line = chat.current()
      const text = [...line.sessionId === null ? askedAbout(talk) : [], ...talk.waiting.map(x => x.text)].join('\n')
      deps.runAgent({ talkId: talk.id, round: talk.round, chatId: line.id, sessionId: line.sessionId, text, context: talk.context })
    } catch (error) {
      const info = toErrorInfo(error)
      rounds.delete(talk.id)
      if (info.code === 'daybook/host/offline' && said !== null) {
        // dsh 没开时在新框里说的：框上写着「存成想法」，就存成想法。接进了哪一段的，那一段回到原来的样子
        const { before } = said
        if (before === null) {
          inTransaction(ctx, ['talks'], () => {
            removeTalk(db, talk.id)
          })
        } else {
          commit(before)
        }
        return note({ text: said.text, ...(said.context === null ? {} : { context: said.context }) })
      }
      ctx.log.info('talk: agent refused', { code: info.code })
      const back = load(talk.id)
      failRound(back, info)
      commit(back)
      return { talkId: talk.id }
    }
    changeChat(() => { chat.spoke() })
    // runAgent 里可能已经有动静传回来，重新读
    emit(load(talk.id))
    return { talkId: talk.id }
  }

  /** 这一轮完了接着问什么。等它回话时说过「撤回」、要撤的又手改过：先问还要不要撤，别的收着，答完放回去。 */
  function askNext(talk: TalkRecord, question: TalkQuestion | null): void {
    if (talk.question?.kind !== 'undo' || talk.undoing === null) talk.question = question
    else if (question?.kind !== 'undo') talk.undoing.question = question
  }

  /** 这一轮没有结果：回到说这句之前，话留着能「再试」。 */
  function failRound(talk: TalkRecord, error: ErrorInfo, source?: ModelSource): void {
    askNext(talk, talk.asked)
    talk.asked = null
    talk.problem = error.code === 'daybook/host/offline' ? { kind: 'offline' } : { kind: 'failed', error, ...(source === undefined ? {} : { source }) }
  }

  function retry(params: { talkId: Id }): { talkId: Id } {
    const talk = load(params.talkId)
    if (isBusy(talk) || talk.waiting.length === 0) throw new DaybookError('daybook/not-found', 'message')
    if (talk.live) bringToToday(talk)
    endFresh(talk.id)
    return startRound(talk, null)
  }

  function stop(params: { talkId: Id }): { text: string } {
    const talk = load(params.talkId)
    if (!isBusy(talk)) {
      // 预览已经到了，界面上不算在忙；那边要是还没停，也停下
      cancelRound(talk)
      return { text: '' }
    }
    cancelRound(talk)
    const text = takeWaiting(talk)
    askNext(talk, talk.asked)
    talk.asked = null
    talk.problem = { kind: 'stopped' }
    if (talk.messages.length === 0) {
      // 第一句就按了停：话退回输入框，这一段不留
      inTransaction(ctx, ['talks'], () => {
        removeTalk(db, talk.id)
      })
      deps.emit({ gone: talk.id })
    } else {
      commit(talk)
    }
    return { text }
  }

  /** 把它还没看到的那几句从这一段里拿出来，交还给输入框。 */
  function takeWaiting(talk: TalkRecord): string {
    const ids = new Set(talk.waiting.map(x => x.messageId))
    const text = talk.waiting.map(x => x.text).join('\n')
    talk.messages = talk.messages.filter(message => !ids.has(message.id))
    talk.waiting = []
    return text
  }

  /** 这一轮还算数时返回它和那一段；过期的（按了停、又说了一句、数据整个换掉了）一律忽略。 */
  function roundOf(talkId: Id, round: number): { found: Round; talk: TalkRecord } | null {
    const found = rounds.get(talkId)
    if (found?.id !== round) return null
    const talk = loadTalk(db, talkId)
    return talk === null ? null : { found, talk }
  }

  /** 改了当天的对话：界面上那个按钮跟着变。 */
  function changeChat(change: () => void): void {
    const before = JSON.stringify(chat.view())
    change()
    const now = chat.view()
    if (JSON.stringify(now) !== before) deps.emit({ chat: now })
  }

  /** 「新对话」「接着刚才的」。没确认的预览不动：它不靠模型记着，下一句照样带给它。 */
  function dayChat({ action }: { action?: 'new' | 'back' }): TalkChat {
    if (action !== undefined) {
      if ([...rounds.values()].some(round => !round.previewed)) throw new DaybookError('daybook/talk/busy')
      // 预览到了、话还没说完的那一轮：换了对话就不等它了
      for (const id of [...rounds.keys()]) cancelRound(load(id))
      changeChat(() => {
        if (action === 'new') chat.renew()
        else chat.restore()
      })
    }
    return chat.view()
  }

  /** 能看到的内容收窄了：当天的对话从头开始。正在跑的那一轮还在原来的里面，让它说完。 */
  function forgetChat(): void {
    changeChat(() => { chat.forget() })
  }

  const agent: TalkAgentPort = {
    promptState,
    submitPreview,
    checkPreview: args => check(args),
    agentStarted: (talkId, round, chatId, sessionId) => {
      changeChat(() => { chat.started(chatId, sessionId) })
      const current = roundOf(talkId, round)
      if (current === null) return
      current.talk.sessionId = sessionId
      save(current.talk)
    },
    agentStep: (talkId, round, step) => {
      const current = roundOf(talkId, round)
      if (current === null) return
      const { found, talk } = current
      if (found.previewed || (found.step === step && found.partial === null)) return
      found.step = step
      // 去干活之前说的半句（「我先看看日程」）不是回答
      found.partial = null
      emit(talk)
    },
    agentText: (talkId, round, text) => {
      const current = roundOf(talkId, round)
      if (current === null || current.found.previewed) return
      const { found, talk } = current
      // 一段一段地出，不逐字跳；有预览时它的话整句出，所以先不当真，收在内存里
      const whole = text.slice(0, Math.max(0, text.lastIndexOf('\n\n'))).trim()
      if (whole === '' || whole === found.partial?.text) return
      found.partial = { id: nextId(talk, 'm'), role: 'agent', at: found.partial?.at ?? ctx.now(), text: whole }
      emit(talk)
    },
    agentDone: (talkId, round, raw) => {
      const current = roundOf(talkId, round)
      if (current === null) return
      const { found, talk } = current
      rounds.delete(talkId)
      const text = dropNul(raw).trim()
      if (found.previewed) {
        if (text === '' || text.length > REMARK_MAX || (!talk.live && talk.question === null && !found.emptied)) return
        reply(talk, text)
        // 它顺口又问了一句：这时的「可以」答的是那句话，不能当确认。只问「要写入吗？」的不算
        if (/[?？]/.test(text) && !asksToWrite(text)) talk.last = 'answer'
        commit(talk)
        return
      }
      if (text === '') {
        failRound(talk, { code: 'daybook/llm/empty-response' })
      } else {
        reply(talk, text)
        talk.waiting = []
        talk.last = 'answer'
        askNext(talk, talk.asked)
        talk.asked = null
        talk.offers = talk.offers.filter(offer => offer.done)
      }
      dropIfEmptied(talk)
      commit(talk)
    },
    agentFailed: (talkId, round, error, source) => {
      const current = roundOf(talkId, round)
      if (current === null) return
      rounds.delete(talkId)
      // 预览已经到了，后面断了不影响
      if (current.found.previewed) return
      failRound(current.talk, error, source)
      commit(current.talk)
    },
  }

  // ───────────────────────────── 模型交来的预览 ─────────────────────────────

  function rejected(outcome: 'invalid' | 'stale', errors: string[]): TalkPreviewResult {
    return { outcome, errors, notes: [], items: [], overlaps: [], laterThanDue: [], missing: [] }
  }

  /** 给模型看的：规范化之后的整份预览。 */
  function resultOf(outcome: 'shown' | 'written' | 'checked', items: readonly DraftItem[], scope: PreviewScope, notes: string[]): TalkPreviewResult {
    const clock = (ms: number): string => {
      const { date, clock: time } = world.endOf(ms)
      return `${date}T${time}`
    }
    return {
      outcome,
      errors: [],
      notes,
      items: items.map(x => ({ ...toArgs(world, x, items), ...(x.title === '' ? {} : { title: x.title }), ...(x.changes?.title === undefined ? {} : { title: x.changes.title }), how: howOf(x, items) })),
      overlaps: overlapsOf(scope, items).map(({ n, startAt, endAt, with: other }) => ({
        n, with: 'n' in other ? other.n : other.title, start: `${world.dateOf(startAt)}T${startAt === world.dayStart(world.dateOf(startAt)) ? '00:00' : clock(startAt).slice(11)}`, end: clock(endAt),
      })),
      laterThanDue: items.filter(x => lateDue(world, x) !== null).map(x => x.n),
      missing: gapsOf(items),
    }
  }

  /** 写进去会变成什么，给模型看（英文，和工具描述一致）。 */
  function howOf(x: DraftItem, items: readonly DraftItem[]): string {
    const first = sameTask(world, x, items)[0] ?? x
    switch (x.kind) {
      case 'task': return 'new task'
      case 'task_block':
        if (first !== x) return `time block of the same new task as item ${first.n}`
        if (taskIdOf(world, x) !== undefined) return willReopen(world, x, items) ? 'time block, reopens the finished task' : 'time block of an existing task'
        return willBeDone(world, x, items) ? 'new task with a time block, marked done' : 'new task with a time block'
      case 'routine': return 'routine block'
      case 'focus': return x.taskId !== undefined ? 'focus record of an existing task' : x.projectId === null ? 'focus record without a task' : 'focus record with a new task, marked done'
      case 'move': return dueOf(world, x) === undefined ? 'moves the block' : 'moves the block and the due date with it'
      case 'edit_task': return x.changes?.archived === true ? 'archives the task' : 'changes the task'
      case 'edit_routine': return 'changes the routine block'
      case 'status': return `sets the task to ${x.status ?? 'done'}`
      case 'note': return 'saves the thought'
      case 'rule': return 'changes the rules file'
    }
  }

  /** 外部 Agent 的核对：只和日历比。「今天」里还没确认的不在日历上，那是用户和内置 Agent 之间的事，不说给别的 Agent。 */
  function check(args: unknown): TalkPreviewResult {
    const parsed = readPreviewArgs(world, rules, { items: [], trash: [], top: 0 }, args, { ownNumbers: true })
    if (!parsed.ok) return rejected('invalid', parsed.errors)
    return resultOf('checked', parsed.value.items ?? [], { world, pending: [] }, parsed.value.notes)
  }

  function submitPreview(talkId: Id, roundId: number, args: unknown): TalkPreviewResult {
    const current = roundOf(talkId, roundId)
    if (current === null) {
      // 这一段没有在等的一轮（照它说的写完了、算了），它还在交：让 dsh 停下。有新的一轮在跑时不能停，那是另一句话的
      if (!rounds.has(talkId)) deps.cancelAgent(talkId)
      return rejected('stale', ['The user has moved on. End the turn.'])
    }
    const { found: round, talk } = current
    if (round.previews >= PREVIEWS_PER_ROUND) {
      ctx.log.info('talk: too many previews', { count: round.previews })
      cancelRound(talk)
      return rejected('stale', ['Too many previews in one turn. End the turn.'])
    }
    const parsed = readPreviewArgs(world, rules, talk, args)
    if (!parsed.ok) return rejected('invalid', parsed.errors)
    round.previews += 1
    const { value } = parsed
    const { asked } = talk
    // 同意只对用户看过、而且是它最后说的那一版算数；有没答的问题时，「可以」答的是问题。
    // 它没回话用户又说了一句时，看最后那句：「其他可以」之后又提了修改，前面那句同意就作废
    const saidLast = talk.waiting.at(-1)?.text ?? ''
    const text = talk.waiting.map(x => x.text).join('\n')
    const titles = talk.items.map(x => ({ n: x.n, title: x.changes?.title ?? x.title }))
    const named = namedItems(text, titles)
    // 只写哪几条也以最后一句为准：补了「第 2 条也写」「都写吧」，前面那句「只写第 1 条」就作废
    const overruled = talk.waiting.length > 1
      && (pointedItems(saidLast, titles).size > 0 || /都|全|所有|\b(?:all|both|everything)\b/i.test(saidLast))
    const said = { named, pointed: pointedItems(text, titles), only: onlyIn(saidLast) ?? (overruled ? null : onlyIn(text)) }
    // 问的只是没选上的那几条（多久、截止）：不拦着选上的
    const isMoot = asked !== null && said.only !== null && 'items' in asked && asked.items.every(n => said.only?.includes(n) === false)
    const agreed = value.approved && talk.live && meansPreview(talk, saidLast) && (asked === null || isMoot) && consentIn(saidLast)
    let beyond = agreed && beyondAsked(talk.items, talk.items, said, value.only)
    let moved: TalkRecord['differs'] = []
    let pending = asked
    const before = new Set(talk.items.map(x => contentOf([x])))

    let changed = false
    if (value.items !== null) {
      // 和现在一样的不用放在预览里；等它回话时用户手改过的留着
      const editsOf = (n: number): number[] => Object.values(talk.items.find(y => y.n === n)?.edited ?? {})
      const touchedSince = (n: number): boolean => editsOf(n).some(at => at >= round.sentAt)
      const idle = value.items.filter(x => changesNothing(x) && !touchedSince(x.n))
      if (!talk.live && idle.length > 0 && idle.length === value.items.length) return rejected('invalid', [NOTHING_CHANGES])
      value.notes.push(...idle.map(x => leftOut(x.n)))
      // 说明说到的那条不在预览里了，话还留着
      const gone = new Set(idle.map(x => x.n))
      value.remarks = value.remarks.map(remark => ({ ...remark, items: remark.items.filter(n => !gone.has(n)) }))
      const merged = mergeEdits(talk, value.items.filter(x => !idle.includes(x)), round.sentAt, ctx.now())
      changed = !talk.live || contentOf(merged.items) !== contentOf(talk.items)
      if (merged.items.length === 0) {
        if (idle.length > 0) return emptyOut(round, talk, merged.trash, value)
        // 它交来的每一条，用户在这期间都自己去掉了
        round.previewed = true
        talk.waiting = []
        talk.items = []
        talk.trash = merged.trash
        dropIfEmptied(talk)
        commit(talk)
        return rejected('stale', ['The user removed every item. End the turn.'])
      }
      if (changed) {
        beyond = agreed && beyondAsked(talk.items, merged.items, said, value.only)
        talk.items = merged.items
        // 上一版就列过「去掉了」的不再留，这一版刚去掉的列一次
        talk.trash = merged.trash.filter(x => !x.shown || x.aside === true).map(x => ({ ...x, shown: true }))
        unaskLate(talk.items, asked)
      } else {
        // 只说了「截止不用动」：条目没变，可这句要记住，问着的也不用再问
        for (const x of talk.items) {
          const said = merged.items.find(y => y.n === x.n)?.due
          if (x.due.mode === 'keep' && said?.mode === 'keep' && said.refused === true) x.due = said
        }
        const refused = (n: number): boolean => talk.items.some(x => x.n === n && x.due.mode === 'keep' && x.due.refused === true)
        if (asked?.kind === 'late' && asked.items.every(refused)) pending = null
      }
    }
    /** 用户点名要改的没改（收起没选的几条不算改）。 */
    const again = beyond && !changed
    // 没认出「只写哪几条」、它说只写这几条时，只收用户点过名、这次又没改的（「第 2 条先不写」）：改了的是要留的
    const { only } = said
    const isLeftOut = (x: DraftItem): boolean => (only !== null
      ? !only.includes(x.n)
      : value.only?.includes(x.n) === false && titles.length > 1 && named.has(x.n) && before.has(contentOf([x])))
    const trimmed = value.approved && setAside(talk, isLeftOut)
    if (trimmed && pending !== null && 'items' in pending && pending.items.some(n => !talk.items.some(x => x.n === n))) pending = null
    // 和用户看过的那一版比，日历在别处变了也不直接写。要在出新的一版之前比：那时就换成新的样子了
    if (agreed && changed) moved = differsOf(scopeOf(talk), rules, talk, value.only)
    const mayWrite = agreed && !beyond && moved.length === 0
    // 照抄回来的说明：用户刚应过一声的才算答过
    const answered = new Set(mayAnswer(saidLast) ? talk.remarks.map(remark => remark.text) : [])
    round.previewed = true
    round.partial = null
    const mine = talk.messages.findLast(message => message.role === 'user' && message.previewVersion === undefined)
    talk.waiting = []
    talk.problem = null
    talk.asked = null
    if (value.items !== null || value.remarks.length > 0) talk.remarks = value.remarks.map(remark => ({ ...remark, at: ctx.now() }))
    talk.offers = [...talk.offers.filter(offer => offer.done), ...makeOffers(talk, value.offers)]
    const undoing = talk.question?.kind === 'undo' ? talk.question : null
    talk.question = value.question !== null
      ? { kind: 'model', text: value.question.text, options: lettered(value.question.options) }
      // 没答也没改动什么：程序问的那句留着
      : !changed && pending !== null && pending.kind !== 'model' ? pending : null
    if (talk.items.length > 0) ask(world, talk)
    if (undoing !== null) {
      const next = talk.question
      talk.question = undoing
      askNext(talk, next)
    }
    // 只说了句话、给了个按钮、问了一句，预览没动，就不出新的一版；什么都没有又原样交回来的，出一版说「和刚才一样」。
    // 只转达了同意、可用户点名要改的没改，也出一版：不然那句话像没人理
    const silent = value.question === null && value.remarks.length === 0 && value.offers.length === 0 && (value.items !== null || beyond)
    if (talk.items.length > 0 && (changed || ((silent || trimmed) && !mayWrite))) {
      const old = new Set(talk.live ? talk.previews.at(-1)?.items.map(x => x.n) : [])
      newVersion(scopeOf(talk), talk)
      if (mine !== undefined) {
        mine.previewVersion = talk.previews.at(-1)?.version ?? 1
        if (talk.items.some(x => !old.has(x.n))) mine.addedItems = true
      }
    } else if (talk.live && !mayWrite) {
      refresh(scopeOf(talk), talk)
    }
    if (moved.length > 0) {
      // 点了名的那几条是用户自己要改的，预览上已经标着，不用再说一遍
      talk.differs = moved.filter(x => !named.has(x.n))
      keepPreview(scopeOf(talk), talk)
    }
    // 说明写在预览下面；没有预览时没地方写，当它回的一句话
    if (!talk.live && value.remarks.length > 0) reply(talk, value.remarks.map(remark => remark.text).join('\n'))
    // 只说了句话、问了一句，它最后说的就不是预览；只转达「用户同意了」、别的什么都没给的，还算是
    talk.last = value.remarks.some(remark => !answered.has(remark.text) && asksUser(remark.text))
      ? 'asking'
      : value.items !== null || (value.question === null && value.remarks.length === 0 && value.offers.length === 0) ? 'preview' : 'answer'
    save(talk)
    if (again) value.notes.push('Not written yet: this preview does not match what the user just asked for. If you left out a change, call daybook_preview once more with it before you end the turn.')
    const result = resultOf('shown', talk.items, scopeOf(talk), value.notes)
    // 它说用户同意了、程序没有照写：要告诉它，不然它会对用户说「正在写入，稍等」
    const waiting = again
      ? { ...result, again }
      : value.approved && talk.live
        ? { ...result, notes: [...result.notes, 'Not written: the user still has to confirm this preview in daybook. Never say that it is written or being written.'] }
        : result

    if (mayWrite && talk.live && talk.question === null) {
      try {
        const { wrote } = writeLoaded(talk, value.only, { unseen: changed, inRound: true })
        return wrote.length > 0 ? { ...result, outcome: 'written' } : waiting
      } catch (error) {
        // 缺项、专注还没结束这类：没写，照常等用户确认
        ctx.log.info('talk: approved write refused', { code: toErrorInfo(error).code })
        emit(load(talk.id))
        return waiting
      }
    }
    emit(talk)
    return waiting
  }

  /** 每一条都改回了和现在一样：没有要写的，预览收掉；它同时说的、问的、给的按钮照样留下。 */
  function emptyOut(round: Round, talk: TalkRecord, trash: GoneItem[], value: PreviewArgs): TalkPreviewResult {
    round.previewed = true
    round.emptied = true
    talk.waiting = []
    talk.problem = null
    talk.items = []
    talk.trash = trash
    dropIfEmptied(talk)
    talk.offers = [...talk.offers.filter(offer => offer.done), ...makeOffers(talk, value.offers)]
    if (value.question !== null) talk.question = { kind: 'model', text: value.question.text, options: lettered(value.question.options) }
    if (value.question !== null || value.offers.length > 0) talk.state = 'talking'
    if (value.remarks.length > 0) reply(talk, value.remarks.map(remark => remark.text).join('\n'))
    talk.last = 'answer'
    commit(talk)
    return resultOf('shown', [], scopeOf(talk), value.notes)
  }

  /** 它干活期间用户把每一条都去掉了：没有要写的，等于算了。去掉的放回去当最后的样子，还能反悔。 */
  function dropIfEmptied(talk: TalkRecord): void {
    if (!talk.live || talk.items.length > 0) return
    talk.items = talk.trash.map(({ goneAt: _goneAt, shown: _shown, aside: _aside, ...x }) => x)
    talk.trash = []
    keepPreview(scopeOf(talk), talk)
    talk.live = false
    talk.state = kept(talk).length > 0 ? 'written' : 'dropped'
    talk.question = null
    talk.asked = null
  }

  function makeOffers(talk: TalkRecord, offers: readonly OfferArgs[]): StoredOffer[] {
    let id = nextId(talk, 'o')
    return offers.flatMap((offer): StoredOffer[] => {
      const head = { id, done: false, ops: [] }
      id = `o${Number(id.slice(1)) + 1}`
      if (offer.do === 'start_focus') return [{ ...head, action: 'start-focus', taskId: offer.taskId, title: world.task(offer.taskId)?.title ?? offer.title }]
      const block = world.block(offer.blockId)
      return block === null
        ? []
        : [{ ...head, action: 'remove-block', blockId: block.id, title: world.faceOf(block).title, startAt: block.startAt, endAt: block.endAt }]
    })
  }

  function promptState(talkId: Id): TalkPromptState {
    const talk = load(talkId)
    const { context } = talk
    const pointed = (context?.blockIds ?? []).map(world.block).filter(block => block !== null).map(block => ({
      blockId: block.id, taskId: block.taskId, title: world.faceOf(block).title, startAt: block.startAt, endAt: block.endAt,
    }))
    const task = world.task(context?.taskId)
    const project = world.project(context?.projectId)
    const range = context?.range ?? null
    const previous = talk.prevId === null ? null : loadTalk(db, talk.prevId)
    return {
      now: ctx.now(),
      tz: world.tz(),
      today: world.today(),
      viewing: context?.date === undefined || context.date === world.today() ? null : context.date,
      pointing: range === null && pointed.length === 0 && task === null && project === null
        ? null
        : {
          range,
          blocks: pointed,
          task: task === null ? null : { id: task.id, title: task.title, status: task.status },
          project: project === null ? null : { id: project.id, name: project.name },
        },
      preview: !talk.live
        ? null
        : {
          items: talk.items.map(x => toArgs(world, x, talk.items)),
          removed: talk.trash.map(x => toArgs(world, x, talk.trash)),
          byUser: talk.items.flatMap(x => (Object.keys(x.edited ?? {}).length === 0 ? [] : [{ n: x.n, fields: Object.keys(x.edited ?? {}) as Array<keyof NonNullable<DraftItem['edited']>> }])),
          missing: gapsOf(talk.items),
        },
      question: talk.question ?? talk.asked,
      chosen: talk.waiting.at(-1)?.chosen ?? null,
      previous: [...previous === null ? [] : kept(previous), ...kept(talk)].filter(apply.resultExists).map((result) => {
        const block = result.objectKind === 'block' ? world.block(result.objectId) : null
        return {
          n: result.n, kind: result.kind, title: result.title, taskId: result.taskId, blockId: block?.id ?? null,
          startAt: block?.startAt ?? result.startAt ?? null, endAt: block?.endAt ?? result.endAt ?? null,
        }
      }),
      others: openTalks().filter(other => other.id !== talk.id).flatMap(other => other.items.map(x => ({
        kind: x.kind, title: x.title, taskId: x.taskId ?? null, startAt: x.startAt ?? null, endAt: x.endAt ?? null,
      }))),
    }
  }

  // ───────────────────────────── 手改 ─────────────────────────────

  function liveItem(id: Id, n: number): { talk: TalkRecord; x: DraftItem } {
    const talk = load(id)
    const x = talk.items.find(y => y.n === n)
    if (!talk.live) throw new DaybookError('daybook/talk/not-live')
    if (x === undefined) throw new DaybookError('daybook/not-found', 'item')
    return { talk, x }
  }

  /** 问到的那条被动过：这个问题收掉，还没定的重新问（截止是几条一起问的，剩下的要接着问）。 */
  function settle(talk: TalkRecord, n: number): void {
    for (const key of ['question', 'asked'] as const) {
      if (!asksAbout(talk[key], n)) continue
      unaskLate(talk.items, talk[key])
      talk[key] = null
    }
  }

  /** 手改之后：界面上的样子和「用户看到的那一版」都跟着变；它在干活时先不问新的问题。 */
  function touched(talk: TalkRecord, n: number): Talk {
    settle(talk, n)
    settleDues(world, talk.items)
    if (!isBusy(talk)) ask(world, talk)
    refresh(scopeOf(talk), talk)
    commit(talk)
    return view(talk)
  }

  function edit(params: { talkId: Id; n: number; patch: TalkItemPatch }): Talk {
    const { talk, x } = liveItem(params.talkId, params.n)
    const { patch } = params
    const invalid = (field: string): DaybookError => new DaybookError('daybook/invalid-params', field)
    const mark = (item: DraftItem, field: keyof NonNullable<DraftItem['edited']>): void => {
      item.edited = { ...item.edited, [field]: ctx.now() }
    }
    const group = sameTask(world, x, talk.items)

    if (patch.startAt !== undefined || patch.endAt !== undefined || patch.minutes !== undefined) {
      if (!isTimed(x) && x.kind !== 'task') throw invalid('startAt')
      const startAt = patch.startAt ?? x.startAt
      if (startAt === undefined) throw invalid('startAt')
      const length = x.startAt !== undefined && x.endAt !== undefined ? x.endAt - x.startAt : undefined
      const until = patch.minutes === undefined ? length : patch.minutes * MINUTE
      const endAt = patch.endAt ?? (until === undefined ? undefined : startAt + until)
      if (endAt !== undefined && endAt <= startAt) throw new DaybookError('daybook/block/invalid-range')
      if (endAt !== undefined && x.kind !== 'focus' && endAt > world.dayStart(addDays(world.dateOf(startAt), 1))) throw new DaybookError('daybook/block/crosses-midnight')
      if (x.kind === 'task') {
        const used = new Set([...talk.items, ...talk.trash, ...talk.notWritten].map(y => y.group))
        Object.assign(x, { kind: 'task_block', group: freeGroup(x.n, used) })
      }
      if (startAt !== x.startAt) mark(x, 'startAt')
      if (endAt !== x.endAt) mark(x, 'endAt')
      x.startAt = startAt
      if (endAt === undefined) delete x.endAt
      else x.endAt = endAt
    }
    if (patch.title !== undefined) {
      const title = dropNul(patch.title).trim()
      if (title === '') throw new DaybookError('daybook/task/title-required')
      if (title.length > LIMITS.title) throw invalid('title')
      if (x.changes !== undefined) x.changes = { ...x.changes, title }
      // 已有的任务、块在这里只是被指着，改它的标题要到它自己那里去改
      else if (x.kind === 'move' || x.kind === 'status' || x.kind === 'note' || x.kind === 'rule' || taskIdOf(world, x) !== undefined) throw invalid('title')
      else for (const y of group) y.title = title
      for (const y of group) mark(y, 'title')
    }
    if (patch.projectId !== undefined) {
      if (patch.projectId !== null && !world.projectUsable(patch.projectId)) throw new DaybookError('daybook/project/archived')
      if (x.changes !== undefined) x.changes = { ...x.changes, projectId: patch.projectId }
      else if (x.kind === 'move' || x.kind === 'status' || x.kind === 'note' || x.kind === 'rule' || taskIdOf(world, x) !== undefined) throw invalid('projectId')
      else for (const y of group) y.projectId = patch.projectId
      for (const y of group) mark(y, 'project')
    }
    if (patch.due !== undefined) {
      const { due } = patch
      if (x.kind === 'edit_task') x.changes = { ...x.changes, dueDate: due?.date ?? null, dueTime: due?.time ?? null }
      else if (x.kind === 'task' || x.kind === 'task_block' || x.kind === 'move') {
        for (const y of group) y.due = due === null && y.taskId === undefined ? { mode: 'none' } : { mode: 'user', date: due?.date ?? null, time: due?.time ?? null }
      } else throw invalid('due')
      for (const y of group) mark(y, 'due')
    }
    if (patch.body !== undefined) {
      if (x.kind !== 'note') throw invalid('body')
      const body = dropNul(patch.body).trim()
      if (body === '') throw new DaybookError('daybook/entry/empty')
      if (body.length > LIMITS.body) throw new DaybookError('daybook/entry/too-long')
      x.body = body
      x.title = body.split('\n', 1)[0] ?? body
      mark(x, 'body')
    }
    if (patch.target !== undefined) {
      const { target } = patch
      if (x.kind !== 'note' || target.kind === 'session') throw invalid('target')
      if (deps.services.entries.labelFor(target) === null) throw new DaybookError('daybook/entry/target-invalid')
      x.target = target.kind === 'inbox' ? { kind: 'inbox' } : { kind: target.kind, id: target.id }
      mark(x, 'target')
    }
    delete x.failed
    return touched(talk, x.n)
  }

  function remove(params: { talkId: Id; n: number }): Talk {
    const { talk, x } = liveItem(params.talkId, params.n)
    if (talk.items.length === 1 && !isBusy(talk)) return view(finishDrop(talk))
    talk.items = talk.items.filter(y => y !== x)
    // 它在干活时去掉的，新的一版到了还列一次，能反悔
    talk.trash.push({ ...x, goneAt: ctx.now(), shown: !isBusy(talk) })
    return touched(talk, x.n)
  }

  function restore(params: { talkId: Id; n: number }): Talk {
    const talk = load(params.talkId)
    const gone = talk.trash.find(x => x.n === params.n)
    if (!talk.live) throw new DaybookError('daybook/talk/not-live')
    if (gone === undefined) throw new DaybookError('daybook/not-found', 'item')
    const { goneAt: _goneAt, shown: _shown, aside: _aside, ...x } = gone
    talk.trash = talk.trash.filter(y => y !== gone)
    // 同一个新任务的另一段还在：标题、项目、截止跟着它，去掉这段之后可能手改过
    const other = x.group === undefined || x.taskId !== undefined
      ? undefined
      : talk.items.find(y => y.group === x.group && y.taskId === undefined)
    if (other !== undefined) Object.assign(x, { title: other.title, projectId: other.projectId, due: other.due })
    talk.items = [...talk.items, { ...x, restoredAt: ctx.now() }].sort((a, b) => a.n - b.n)
    return touched(talk, x.n)
  }

  /** 写过一部分的那一段收尾：剩下的都算「没写」，还能重新提出来。 */
  function leaveUnwritten(talk: TalkRecord): void {
    const aside = talk.trash.filter(x => x.aside === true)
    const left = [...talk.items, ...aside.map(({ goneAt: _goneAt, shown: _shown, aside: _aside, ...x }): DraftItem => x)]
    talk.notWritten = [...talk.notWritten.filter(x => !left.some(y => y.n === x.n)), ...left].sort((a, b) => a.n - b.n)
    talk.trash = talk.trash.filter(x => x.aside !== true)
    talk.items = []
  }

  /** 算了：条目留着，还能反悔。已经写进去一部分的，这一段就停在写进去的那些上。 */
  function finishDrop(talk: TalkRecord): TalkRecord {
    cancelRound(talk)
    keepPreview(scopeOf(talk), talk)
    const wasLive = talk.live
    talk.live = false
    talk.state = kept(talk).length > 0 ? 'written' : 'dropped'
    if (wasLive && talk.state === 'written') leaveUnwritten(talk)
    talk.question = null
    talk.asked = null
    talk.problem = null
    talk.waiting = []
    save(talk)
    setFresh(talk.id)
    emit(talk)
    return talk
  }

  function drop(params: { talkId: Id }): Talk {
    return view(finishDrop(load(params.talkId)))
  }

  // ───────────────────────────── 写入 ─────────────────────────────

  /** 这一次要写的那几条；写不了就说为什么。 */
  function readyItems(talk: TalkRecord, only: readonly number[] | null): DraftItem[] {
    if (isBusy(talk)) throw new DaybookError('daybook/talk/busy')
    if (!talk.live) throw new DaybookError('daybook/talk/not-live')
    const chosen = only === null ? talk.items : talk.items.filter(x => only.includes(x.n))
    if (chosen.length === 0) throw new DaybookError('daybook/not-found', 'item')
    if (gapsOf(chosen).length > 0) throw new DaybookError('daybook/talk/missing')
    const ready = chosen.filter(x => !isWaiting(world, x))
    if (ready.length === 0) throw new DaybookError('daybook/talk/not-yet')
    return ready
  }

  interface Written { wrote: number[]; left: number[]; differs: boolean; unseen?: string }

  function write(params: { talkId: Id; only?: number[]; version?: number }): Written {
    const { talkId, only, version } = params
    return writeLoaded(load(talkId), only ?? null, { unseen: false, ...(version === undefined ? {} : { version }) })
  }

  /**
   * 照预览写库。整段一个事务，逐条记成败：一条不成只回滚它自己，留在预览里写着原因。
   * unseen：这一版带着用户点了名要改、还没看过的改动（「第 3 条标题改成 X，其他可以」），submitPreview 已经查过，这里不重查，改了什么写在结果里。
   * inRound：在它交预览的那次调用里写的，这一轮让它自己收尾，不去取消。
   * version：用户点下去时界面上画着的那一版。
   */
  function writeLoaded(
    talk: TalkRecord, only: readonly number[] | null, options: { unseen: boolean; inRound?: boolean; version?: number },
  ): Written {
    const ready = readyItems(talk, only)
    if (!options.unseen) {
      const differs = differsOf(scopeOf(talk), rules, talk, only)
      const newer = options.version === undefined ? null : differsFromVersion(talk, options.version, only)
      if (differs.length > 0 || newer !== null) {
        showDiffers(talk, [...differs, ...(newer ?? []).filter(x => !differs.some(y => y.n === x.n))])
        commit(talk)
        return { wrote: [], left: talk.items.map(x => x.n), differs: true }
      }
    }
    if (options.inRound === true) rounds.delete(talk.id)
    else cancelRound(talk)
    keepPreview(scopeOf(talk), talk)
    const shown = talk.previews.at(-1)
    const results: StoredResult[] = []
    const failed = new Map<number, ErrorInfo>()
    let absorbed: Fresh['absorbed'] = null
    let parent: TalkRecord | null = null
    let unseen = ''
    let caughtUp: TalkRecord[] = []
    const settled = untouched(talk)
    const previous = talk.prevId === null ? null : loadTalk(db, talk.prevId)
    const previousSettled = new Set(previous === null ? [] : untouched(previous).map(result => result.n))
    try {
      inTransaction(ctx, ['talks'], () => {
        const made = new Map<string, Id>()
        const context = only === null ? talk.items : ready
        // 规则文件不在事务里，放到最后写：前面整个失败时文件还没动
        for (const x of [...ready].sort((a, b) => Number(a.kind === 'rule') - Number(b.kind === 'rule'))) {
          try {
            results.push(tx(db, () => apply.applyItem(x, context, made)))
          } catch (error) {
            failed.set(x.n, toErrorInfo(error))
          }
        }
        let seq = lastSeq(talk.results)
        for (const result of results) {
          for (const op of result.ops) op.seq = ++seq
          result.snap = apply.snapOf(result)
          const changed = options.unseen ? shown?.items.find(x => x.n === result.n)?.changed : undefined
          if (changed !== undefined) result.editedFrom = changed
        }
        for (const result of settled) result.snap = apply.snapOf(result)
        const wrote = new Set(results.map(result => result.n))
        const joined = (x: DraftItem): DraftItem => {
          const taskId = x.group === undefined || taskIdOf(world, x) !== undefined ? undefined : made.get(x.group)
          return taskId === undefined ? x : { ...x, taskId, joined: true }
        }
        // 点了名、还没到点的专注也留着，和说「写入」时一样
        const left = talk.items.filter(x => !wrote.has(x.n) && (only === null || only.includes(x.n)))
        const aside = talk.trash.filter(x => x.aside === true)
        const skipped = [
          ...only === null ? [] : talk.items.filter(x => !only.includes(x.n)),
          ...aside.map(({ goneAt: _goneAt, shown: _shown, aside: _aside, ...x }) => x),
        ]
        talk.trash = talk.trash.filter(x => x.aside !== true)
        talk.written = [...talk.written, ...talk.items.filter(x => wrote.has(x.n))]
        talk.writes += 1
        if (results.length > 0) talk.writtenAt = ctx.now()
        talk.results = [...talk.results.filter(result => !wrote.has(result.n)), ...results].sort((a, b) => a.n - b.n)
        talk.notWritten = [...talk.notWritten.filter(x => !talk.items.some(y => y.n === x.n)), ...skipped].map(joined)
          .sort((a, b) => a.n - b.n)
        if (left.length > 0) {
          talk.items = left.map((x) => {
            const { failed: _failed, ...rest } = joined(x)
            const error = failed.get(x.n)
            return error === undefined ? rest : { ...rest, failed: error }
          })
          if (talk.question !== null && !left.some(x => asksAbout(talk.question, x.n))) talk.question = null
          ask(world, talk)
          newVersion(scopeOf(talk), talk, { quiet: true })
        } else {
          talk.live = false
          talk.state = 'written'
          talk.items = []
          talk.trash = []
          talk.question = null
          talk.asked = null
          talk.problem = null
          // 点「写入」时还有一句它没看到（没回应、dsh 断了）：那句不留在写完的记录里，还给输入框
          unseen = takeWaiting(talk)
          const merged = mergeIntoPrevious(talk, previous, previousSettled)
          if (merged !== null) ({ parent, absorbed } = merged)
        }
        saveTalk(db, talk, ctx.now())
        saveObjects(db, talk, world.dateOf)
        if (parent !== null) {
          saveTalk(db, parent, ctx.now())
          saveObjects(db, parent, world.dateOf)
        }
        caughtUp = catchUp(talk, results)
      })
    } catch (error) {
      putBack(results.flatMap(result => result.ops.flatMap(op => (op.t === 'rule' ? [{ file: op.file, from: op.before, to: op.after }] : []))))
      throw error
    }
    for (const error of failed.values()) ctx.log.warn('talk: item not written', { code: error.code })
    ctx.log.info('talk: written', { count: results.length, failed: failed.size })
    // TS 看不出事务里的赋值
    const into = parent as TalkRecord | null
    if (results.length > 0) setFresh(into?.id ?? talk.id, absorbed)
    emit(talk)
    if (into !== null) emit(into)
    for (const other of caughtUp) if (other.id !== into?.id) emit(other)
    return {
      wrote: results.map(result => result.n).sort((a, b) => a - b), left: talk.live ? talk.items.map(x => x.n) : [], differs: false,
      ...(unseen === '' ? {} : { unseen }),
    }
  }

  /** 「第 2 条也写」：当时没写的那条后来在别的段里写进去了，原来那段不再写着「第 2 条没写」。返回改了哪几段。 */
  function catchUp(talk: TalkRecord, results: readonly StoredResult[]): TalkRecord[] {
    // 同名的可能有好几条（三天都读论文）：时段也要对得上，写进去一条只抵一条。对不上就留着，多一行比漏一件好
    const left = [...results]
    return recentTalks(db, world.today()).talks.filter((other) => {
      // 当前这段没写的，可能正好和刚写的同名，不算
      if (other.id === talk.id || other.notWritten.length === 0) return false
      const still = other.notWritten.filter((x) => {
        const title = x.changes?.title ?? x.title
        const at = left.findIndex(result => result.kind === x.kind && result.title === title && result.startAt === x.startAt)
        if (at >= 0) left.splice(at, 1)
        return at < 0
      })
      if (still.length === other.notWritten.length) return false
      other.notWritten = still
      saveTalk(db, other, ctx.now())
      return true
    })
  }

  /** 和刚才不一样：按现在的样子重算、标出来，用户再确认一次才写。 */
  function showDiffers(talk: TalkRecord, differs: TalkRecord['differs']): void {
    for (const x of talk.items) {
      if (x.kind !== 'rule' || !differs.some(differ => differ.n === x.n && differ.reason === 'rule-changed')) continue
      // 文件在别处改过：同样的替换在新的内容上还对得上就照新的来，对不上写的时候会报错
      const again = readPreviewArgs(world, rules, { items: [], trash: [], top: 0 }, { items: [{ n: 1, kind: 'rule', file: x.file, edits: x.edits }] })
      const next = again.ok ? again.value.items?.[0] : undefined
      if (next !== undefined) Object.assign(x, { before: next.before, after: next.after, lines: next.lines })
    }
    refresh(scopeOf(talk), talk)
    talk.differs = differs
    keepPreview(scopeOf(talk), talk)
    talk.last = lastAfterEdit(talk)
  }

  /** 做过的事数到第几件了。 */
  function lastSeq(results: readonly StoredResult[]): number {
    return Math.max(0, ...results.flatMap(result => result.ops.map(op => op.seq ?? 0)))
  }

  /** 规则文件不在事务里：整个没写成、没撤成时，把已经改了的放回去。 */
  function putBack(files: ReadonlyArray<{ file: string; from: string; to: string }>): void {
    for (const { file, from, to } of files) {
      try {
        rules.replace(file, to, from)
      } catch (failure) {
        ctx.log.warn('talk: rule rollback failed', { code: toErrorInfo(failure).code })
      }
    }
  }

  const CHANGES: ReadonlySet<string> = new Set(['move', 'edit_task', 'edit_routine', 'status'])

  /** 新的一段全是在改上一段写进去的东西：并回上一段，不另占一段。在写入的事务里。 */
  function mergeIntoPrevious(talk: TalkRecord, parent: TalkRecord | null, settled: ReadonlySet<number>): {
    parent: TalkRecord
    absorbed: NonNullable<Fresh['absorbed']>
  } | null {
    if (parent === null || parent.state !== 'written' || parent.mergedInto !== null) return null
    if (talk.writes !== 1 || talk.notWritten.length > 0 || talk.offers.some(offer => offer.done)) return null
    const touches = (p: StoredResult, r: StoredResult): boolean =>
      !p.undone && (p.objectId === r.objectId || (p.taskId !== null && p.taskId === r.taskId))
    if (!talk.results.every(r => CHANGES.has(r.kind) && parent.results.some(p => touches(p, r)))) return null
    const saved = { results: parent.results, messages: parent.messages, previews: parent.previews, writtenAt: parent.writtenAt }
    const next = parent.results.map(p => ({ ...p, ops: [...p.ops] }))
    const done = lastSeq(parent.results)
    for (const r of talk.results) {
      // 改动只记到一条上：同一个任务有几段时，撤其中一段不会把任务的改动撤几遍
      const target = next.find(p => !p.undone && p.objectId === r.objectId) ?? next.find(p => touches(p, r))
      if (target === undefined) continue
      target.ops.push(...r.ops.map(op => ({ ...op, seq: done + (op.seq ?? 0) })))
      // 挪的是同一任务的另一块时，「原来几点」说的不是这一行，不标上去
      if (r.editedFrom !== undefined && (r.kind !== 'move' || target.objectId === r.objectId)) target.editedFrom = r.editedFrom
    }
    for (const p of next) {
      if (!talk.results.some(r => touches(p, r))) continue
      const block = p.objectKind === 'block' ? world.block(p.objectId) : null
      const task = world.task(p.taskId)
      const face = block === null ? task : world.faceOf(block)
      if (block !== null) Object.assign(p, { startAt: block.startAt, endAt: block.endAt })
      if (face !== null) Object.assign(p, { title: face.title, project: world.project(face.projectId) })
    }
    for (const p of next) {
      const snap = apply.snapOf(p)
      // 手改过的那几条留着原来的快照，只补上这次修改动到的别的块
      p.snap = settled.has(p.n) ? snap : { ...p.snap, others: { ...snap.others, ...p.snap.others } }
    }
    const shift = parent.previews.at(-1)?.version ?? 0
    parent.results = next
    parent.writtenAt = talk.writtenAt
    parent.messages = [...parent.messages, ...talk.messages.map(({ addedItems: _added, previewVersion, ...message }, index) => ({
      ...message, id: `m${parent.messages.length + index + 1000 * (shift + 1)}`, ...(previewVersion === undefined ? {} : { previewVersion: previewVersion + shift }),
    }))]
    parent.previews = [...parent.previews, ...talk.previews.map(preview => ({ ...preview, version: preview.version + shift }))]
    talk.mergedInto = parent.id
    return { parent, absorbed: { childId: talk.id, count: talk.results.length, saved } }
  }

  // ───────────────────────────── 撤回 ─────────────────────────────

  /**
   * 撤回之前要先提醒的：后来手改过什么。会删掉用户东西的排在前面，界面只列前几条。
   * force 是看过提醒、还是要撤；可看过的那份之后又变了，就把现在的列出来再问。seen 是问的时候记下来的样子（打字问的，隔了重启也在）。
   */
  function objections(key: string, targets: readonly Undoable[], force: boolean, seen = warned.get(key)): TalkUndone['refused'] {
    const refused = targets.flatMap(apply.changesSince)
    const state = apply.stateOf(targets)
    if (refused.length === 0 || (force && seen === state)) {
      warned.delete(key)
      return []
    }
    warned.set(key, state)
    const loses = (reason: string): boolean => reason === 'focused' || reason === 'has-more'
    return refused.sort((a, b) => Number(loses(b.reason)) - Number(loses(a.reason)))
  }

  const undoKey = (talkId: Id, part: number | string = ''): string => `${talkId}:${part}`

  function undo(params: { talkId: Id; n?: number; offerId?: string; force?: boolean }, seen?: string): TalkUndone {
    let talk = load(params.talkId)
    if (talk.mergedInto !== null) talk = load(talk.mergedInto)
    const { n, offerId } = params
    const nothing = { undone: [], refused: [], reopened: false, talkId: talk.id }
    const force = params.force === true
    if (offerId !== undefined) {
      const offers = talk.offers.filter(offer => offer.id === offerId && offer.done)
      return { ...nothing, refused: undoOffers(talk, offers, undoKey(talk.id, offerId), force) }
    }
    if (n === undefined && talk.state === 'dropped') return { ...nothing, reopened: true, talkId: reopen({ talkId: talk.id }).id }
    const isFresh = fresh?.id === talk.id
    const mine = kept(talk).filter(result => n === undefined || result.n === n)
    if (mine.length === 0) {
      if (n !== undefined) throw new DaybookError('daybook/talk/nothing-to-undo')
      return { ...nothing, refused: undoOffers(talk, talk.offers.filter(offer => offer.done), undoKey(talk.id), force, seen) }
    }
    const refused = objections(undoKey(talk.id, n), mine, force, seen)
    if (refused.length > 0) return { ...nothing, refused }
    if (n === undefined && isFresh && fresh?.absorbed !== undefined && fresh.absorbed !== null) return undoAbsorbed(talk, fresh.absorbed)

    // 要在动手之前看：撤完再看，它们的快照就对不上了
    const settled = new Set(untouched(talk))
    // 后做的先撤；规则文件不在事务里，放到最后，前面整个失败时文件还没动
    const order = [...mine].sort((a, b) => Number(a.kind === 'rule') - Number(b.kind === 'rule') || lastSeq([b]) - lastSeq([a]))
    const failed: NonNullable<TalkUndone['failed']> = []
    const files: Array<{ file: string; from: string; to: string }> = []
    let reopened = false
    try {
      inTransaction(ctx, ['talks'], () => {
        for (const result of order) {
          const { own, heir, give } = apply.handOver(result, kept(talk).filter(x => x !== result))
          try {
            tx(db, () => {
              apply.reverse(own)
            })
            for (const op of own) if (op.t === 'rule') files.push(apply.reverseRule(op))
          } catch (error) {
            // 这一条撤不了（规则文件对不上了、任务换项目之后有了历史）：留着，说明原因，不拦别的
            failed.push({ n: result.n, title: result.title, error: toErrorInfo(error) })
            continue
          }
          give()
          // 交出去的那一条手改过，接手的不能跟着算成没改过
          if (heir !== null && !settled.has(result)) settled.delete(heir)
          result.undone = true
        }
        if (failed.length === mine.length) throw new DaybookError(failed[0]?.error.code as DaybookError['code'], failed[0]?.error.detail)
        reopened = n === undefined && isFresh && talk.kind !== 'note' && failed.length === 0
        if (reopened) {
          const more = talk.live ? talk.items : talk.notWritten
          backToPreview(talk, [...talk.written, ...more.filter(x => !talk.written.some(y => y.n === x.n))])
        } else {
          for (const result of settled) if (!result.undone) result.snap = apply.snapOf(result)
          if (kept(talk).length === 0 && !talk.live) talk.state = 'undone'
        }
        saveTalk(db, talk, ctx.now())
        saveObjects(db, talk, world.dateOf)
      })
    } catch (error) {
      putBack(files)
      throw error
    }
    for (const { error } of failed) ctx.log.info('talk: item not undone', { code: error.code })
    if (isFresh) fresh = null
    emit(talk)
    return {
      undone: mine.filter(result => !failed.some(x => x.n === result.n)).map(result => result.n), refused: [],
      ...(failed.length === 0 ? {} : { failed }), reopened, talkId: talk.id,
    }
  }

  /** 刚并回来的那次修改：只撤它，它自己那一段重新展开。 */
  function undoAbsorbed(talk: TalkRecord, { childId, saved }: NonNullable<Fresh['absorbed']>): TalkUndone {
    const child = load(childId)
    const undone = kept(child).map(result => result.n)
    const settled = new Set(untouched(talk).map(result => result.n))
    inTransaction(ctx, ['talks'], () => {
      apply.reverse(kept(child).flatMap(result => result.ops))
      Object.assign(talk, saved)
      // 手改过的那几条留着原来的快照：看过提醒、只撤了这次修改，不等于它们没改过
      for (const result of kept(talk)) if (settled.has(result.n)) result.snap = apply.snapOf(result)
      child.mergedInto = null
      saveTalk(db, talk, ctx.now())
      saveObjects(db, talk, world.dateOf)
      backToPreview(child, child.written)
      saveTalk(db, child, ctx.now())
      saveObjects(db, child, world.dateOf)
    })
    fresh = null
    emit(talk)
    emit(child)
    return { undone, refused: [], reopened: true, talkId: child.id }
  }

  /** 点过的按钮动了什么，和写进去的一条一样比。 */
  function objectOf(offer: StoredOffer): Omit<Undoable, 'snap'> {
    const id = offer.ops.find(op => op.t === 'created')?.id ?? null
    return {
      n: OFFER_ROW, title: offer.title, taskId: null, ops: offer.ops,
      ...(offer.action === 'remove-block' ? { objectKind: 'block', objectId: offer.blockId } : { objectKind: 'session', objectId: id }),
    }
  }

  /** 撤点过的按钮；后来手改过的（专注已经记了一段）不撤，返回改了什么。 */
  function undoOffers(talk: TalkRecord, offers: readonly StoredOffer[], key: string, force: boolean, seen?: string): TalkUndone['refused'] {
    if (offers.length === 0) throw new DaybookError('daybook/talk/nothing-to-undo')
    const targets = offers.flatMap(offer => (offer.snap === undefined ? [] : [{ ...objectOf(offer), snap: offer.snap }]))
    const refused = objections(key, targets, force, seen)
    if (refused.length > 0) return refused
    inTransaction(ctx, ['talks'], () => {
      for (const offer of [...offers].reverse()) {
        apply.reverse(offer.ops)
        offer.ops = []
        offer.done = false
        delete offer.snap
      }
      saveTalk(db, talk, ctx.now())
      saveObjects(db, talk, world.dateOf)
    })
    emit(talk)
    return []
  }

  /** 回到还没写入的样子。前一次写入建的任务已经撤掉了，接着它的几段重新当新任务的几段。 */
  function backToPreview(talk: TalkRecord, items: readonly DraftItem[]): void {
    talk.items = items.map((x) => {
      const { failed: _failed, joined, ...rest } = x
      if (joined === true) delete rest.taskId
      return rest
    }).sort((a, b) => a.n - b.n)
    talk.written = []
    talk.writes = 0
    talk.results = []
    talk.notWritten = []
    talk.question = null
    talk.live = false
    ask(world, talk)
    newVersion(scopeOf(talk), talk, { quiet: true })
    talk.last = lastAfterEdit(talk)
  }

  /** 「撤回」撤的是哪一段：刚写完的那段；说过别的话了就是今天最后写进去的那段，看写的时刻，不看哪段开始得晚。 */
  function lastWritten(): TalkRecord | null {
    if (fresh !== null) return loadTalk(db, fresh.id)
    const at = (talk: TalkRecord): number => talk.writtenAt ?? talk.startedAt
    return recentTalks(db, world.today()).talks
      .filter(talk => talk.mergedInto === null && talk.date === world.today() && kept(talk).length > 0)
      .sort((a, b) => at(a) - at(b)).at(-1) ?? null
  }

  function undoBySaying(talk: TalkRecord | null, text: string, context: TalkContext | null): { talkId: Id } {
    const target = lastWritten()
    if (target === null) return notice(Object.assign(talk ?? newTalk(context), { last: 'answer' }), text, { kind: 'nothing-to-undo' })
    const out = undo({ talkId: target.id })
    if (out.refused.length > 0) return askForce(talk, text, context, { talkId: target.id }, out.refused)
    if (out.failed === undefined) return { talkId: out.talkId }
    return notice(Object.assign(talk === null ? newTalk(context) : load(talk.id), { last: 'answer' }), text, { kind: 'undo-left' })
  }

  /** 手改过的先列出来，问一句还要不要撤。text 是用户说的那句；问着的时候又变了、重新问的是 null。 */
  function askForce(
    talk: TalkRecord | null, text: string | null, context: TalkContext | null, target: { talkId: Id; n?: number }, refused: TalkUndone['refused'],
  ): { talkId: Id } {
    // 撤的可能就是说话的这一段，undo 没改它的话手上这份还是新的；改过就重读
    const asking = talk === null ? newTalk(context) : load(talk.id)
    endFresh(asking.id)
    if (text !== null) say(asking, text)
    // 正问着别的（时长、模型问的）：先收着，答完放回去。连说两次「撤回」时，收着的还是最早那个
    const question = asking.question?.kind === 'undo' || asking.asked?.kind === 'undo' ? asking.undoing?.question ?? null : asking.question
    asking.undoing = { ...target, state: warned.get(undoKey(target.talkId, target.n)) ?? '', question }
    asking.question = { kind: 'undo', refused, options: lettered([{ force: true }, { force: false }]) }
    asking.last = 'answer'
    commit(asking)
    return { talkId: asking.id }
  }

  /** 「撤回第 2 条」「撤掉刚才改图那条」：预览里有就交给模型从预览去掉，没有才是撤写进去的。对不上、对上几条都不办。 */
  function undoOne(talk: TalkRecord | null, text: string, context: TalkContext | null): { talkId: Id } | null {
    const said = undoOneOf(text)
    if (said === null) return null
    const named = (title: string, name: string): boolean => title.includes(name)
    if (talk?.live === true && talk.items.some(x => ('n' in said ? x.n === said.n : said.name === '' || named(x.title, said.name)))) return null
    const target = lastWritten()
    const rows = target === null ? [] : kept(target)
    const hits = rows.filter(result => ('n' in said ? result.n === said.n : said.name === '' || named(result.title, said.name)))
    const hit = hits.length === 1 ? hits[0] : undefined
    if (target === null || hit === undefined) return null
    // 只剩这一条时就是整段撤：刚写完的话会回到写入前的预览
    const which = rows.length === 1 ? { talkId: target.id } : { talkId: target.id, n: hit.n }
    const out = undo(which)
    if (out.refused.length > 0) return askForce(talk, text, context, which, out.refused)
    return talk === null ? { talkId: out.talkId } : notice(load(talk.id), text, { kind: 'undone', title: hit.title })
  }

  // ───────────────────────────── 重新展开、按钮、只记下 ─────────────────────────────

  function reopen(params: { talkId: Id; n?: number }): Talk {
    let talk = load(params.talkId)
    if (talk.mergedInto !== null) talk = load(talk.mergedInto)
    const { n } = params
    if (n !== undefined) {
      const found = talk.notWritten.find(x => x.n === n) ?? talk.trash.find(x => x.n === n)
      if (found === undefined) throw new DaybookError('daybook/not-found', 'item')
      bringToToday(talk)
      const { goneAt: _goneAt, shown: _shown, aside: _aside, ...x } = found as DraftItem & Partial<GoneItem>
      talk.notWritten = talk.notWritten.filter(y => y !== found)
      talk.trash = talk.trash.filter(y => y !== found)
      talk.items = [...talk.live ? talk.items : [], x].sort((a, b) => a.n - b.n)
      ask(world, talk)
      newVersion(scopeOf(talk), talk, { quiet: true })
      talk.last = lastAfterEdit(talk)
    } else if (talk.live) {
      bringToToday(talk)
      if (!isBusy(talk)) {
        const last = talk.last
        showDiffers(talk, differsOf(scopeOf(talk), rules, talk, null))
        // 展开看一眼不改变它最后说的是什么；没有不一样时也一样
        talk.last = last
      }
    } else if (talk.state === 'undone' && talk.written.length > 0) {
      bringToToday(talk)
      backToPreview(talk, [...talk.written, ...talk.notWritten])
    } else if (talk.state === 'dropped') {
      bringToToday(talk)
      talk.state = 'talking'
      if (talk.items.length > 0) {
        talk.live = true
        ask(world, talk)
        refresh(scopeOf(talk), talk)
        talk.last = lastAfterEdit(talk)
      }
    }
    if (fresh?.id === talk.id && talk.state === 'talking') fresh = null
    commit(talk)
    return view(talk)
  }

  /** 只能由用户点的两件事：删掉一个块、开始专注。 */
  function offer(params: { talkId: Id; offerId: string }): Talk {
    const talk = load(params.talkId)
    const found = talk.offers.find(x => x.id === params.offerId && !x.done)
    if (found === undefined) throw new DaybookError('daybook/not-found', 'offer')
    inTransaction(ctx, ['talks'], () => {
      if (found.action === 'remove-block') {
        found.ops = [{ t: 'removed', removed: deps.services.blocks.take(found.blockId) }]
      } else {
        const session = deps.services.sessions.start(found.taskId === null ? {} : { taskId: found.taskId })
        if (found.taskId === null && found.title !== '') deps.services.sessions.rename({ id: session.id, title: found.title })
        found.ops = [{ t: 'created', kind: 'session', id: session.id }]
      }
      found.done = true
      found.snap = apply.snapOf(objectOf(found))
      saveTalk(db, talk, ctx.now())
      saveObjects(db, talk, world.dateOf)
    })
    if (!talk.live) setFresh(talk.id)
    emit(talk)
    return view(talk)
  }

  function note(params: { text: string; context?: TalkContext }): { talkId: Id } {
    const text = clean(params.text)
    const context = params.context ?? null
    const talk = newTalk(context, 'note')
    const message = say(talk, text)
    message.addedItems = true
    const target: NonNullable<DraftItem['target']> = context?.taskId !== undefined
      ? { kind: 'task', id: context.taskId }
      : context?.projectId !== undefined ? { kind: 'project', id: context.projectId } : { kind: 'inbox' }
    const item: DraftItem = { n: 1, kind: 'note', title: text.split('\n', 1)[0] ?? text, body: text, target, projectId: null, due: { mode: 'none' } }
    inTransaction(ctx, ['talks'], () => {
      const result = apply.applyItem(item, [item], new Map())
      result.snap = apply.snapOf(result)
      Object.assign(talk, { results: [result], written: [item], writes: 1, writtenAt: ctx.now(), top: 1, state: 'written' })
      saveTalk(db, talk, ctx.now())
      saveObjects(db, talk, world.dateOf)
    })
    setFresh(talk.id)
    emit(talk)
    return { talkId: talk.id }
  }

  // ───────────────────────────── 查 ─────────────────────────────

  function list(params: { date?: LocalDate }): Talk[] {
    return viewAll(params.date === undefined ? recentTalks(db, addDays(world.today(), -1)) : talksOn(db, params.date))
  }

  function origin(params: { objectId: Id }): TalkOrigin | null {
    const rows = many(db, `SELECT o.talk_id, o.n FROM talk_objects o JOIN talks t ON t.id = o.talk_id
      WHERE o.object_id = ? AND o.n > 0 ORDER BY t.started_at DESC, o.n`, params.objectId)
    for (const row of rows) {
      const talk = loadTalk(db, str(row, 'talk_id'))
      if (talk !== null) return { talkId: talk.id, date: talk.date, at: talk.startedAt, text: talk.messages[0]?.text ?? '', n: int(row, 'n') }
    }
    return null
  }

  /** 商量出来的全部对象，和每天说过几段：日历一次读走。都走索引，不拆 data_json。 */
  function index(): AppApi['talk.index']['result'] {
    return {
      objectIds: many(db, 'SELECT DISTINCT object_id FROM talk_objects WHERE created = 1').map(row => str(row, 'object_id')),
      days: many(db, 'SELECT date, COUNT(*) AS n FROM talks WHERE merged_into IS NULL GROUP BY date ORDER BY date')
        .map(row => ({ date: str(row, 'date'), count: int(row, 'n') })),
    }
  }

  const days = createDay(world, apply, {
    expired: () => liveTalks(db).filter(talk => talk.mergedInto === null && isExpired(talk)),
    titleOf,
    pending: () => pendingSpans(null),
    objections,
  })

  function wrap(params: AppApi['talk.wrap']['params']): AppApi['talk.wrap']['result'] {
    const refused = inTransaction(ctx, ['talks'], () => days.wrap(params.date, params.itemId, params.action, params.force === true))
    return { ...days.day(params.date), ...(refused.length === 0 ? {} : { refused }) }
  }

  /** 时间过去了（专注到点、时段已过）、日历在别处改了：没定的几段重新算一遍，变了才告诉界面。主进程定时调，数据变了也可以调。 */
  function tick(): void {
    for (const talk of liveTalks(db)) {
      if (talk.mergedInto !== null || isBusy(talk) || sent.get(talk.id) === undefined) continue
      try {
        if (JSON.stringify(renderPreview(scopeOf(talk), talk)) !== sent.get(talk.id)) emit(talk)
      } catch (error) {
        ctx.log.warn('talk: refresh failed', { code: toErrorInfo(error).code })
      }
    }
  }

  return {
    send, note, write, edit, remove, restore, choose, offer, drop, reopen, stop, retry, list,
    undo: (params: Parameters<typeof undo>[0]): TalkUndone => undo(params),
    get: (params: { id: Id }): Talk => view(load(params.id)),
    origin,
    index,
    chat: dayChat,
    forgetChat,
    day: (params: { date: LocalDate }): TalkDay => days.day(params.date),
    wrap,
    tick,
    ...agent,
  }
}

export type TalkService = ReturnType<typeof createTalkService>
