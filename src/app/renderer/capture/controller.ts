// 快速记录小窗的总控（需求 R-02、A-02、5.6，design-spec 9.6、7.6；V0.1.9 talk-spec 8、box-spec 2）。
// 小窗里用的是和主窗口同一个输入框（agent/Composer.tsx）和同一个段（agent/Segment.tsx）；这里只管窗口本身和「记下」这条路：
// - 新框的半句经主进程落盘（输入后 300 ms 防抖、最长 800 ms 必发一次，R-02「最多丢失约 1 秒」），下次呼出、重启后恢复。
// - 「只记下」和 dsh 没开时的「存成想法」走 capture.save，不走 talk.note：明确的归属、幂等键、「默认归属在输入期间变了就不悄悄存」
//   只有这条路有。保存前先取消未发出的防抖（审查 SEC-06：晚到的草稿不能复活已保存的内容）。
// - 归属（R-02）是输入框上的一枚标签：默认归属（正在专注的任务、呼出时主窗口打开的页面）放上去，去掉就是收件箱，⌘K 换别的。
//   说给 Agent 时标签指的任务或项目一起带上。收件箱不放标签。
// - 呼出永远是空框（没发出去的半句还在）；上次还在等它回话、离开不到 1 分钟，接着显示那一段。
// - 主进程里的草稿第一次读成功之前不写草稿：启动时 capture.state 读失败（正是崩溃重启、最需要恢复草稿的时候），
//   这时写出的草稿会盖掉重启前没保存的内容。读成功时再恢复（期间已经输入的接在后面），然后照常写出。
// 小窗只能调用 CAPTURE_METHODS 里的方法（审查加固 5）。

import type { AppParams, CaptureState } from '../../../shared/app-api.ts'
import { sameTarget, type LabeledTarget } from '../../../shared/attribution.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import { tCommon } from '../../../shared/i18n/common.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { tUi } from '../../../shared/i18n/ui.ts'
import { localDateOf, systemTimeZone } from '../../../shared/time.ts'
import type { AgentPrefs, AppStatus, Entry, EntryTarget, HostView, Prefs, TargetLabel, UiPage } from '../../../shared/types.ts'
import { agentStore, commitVisible, NEW, park, pointAt, setDraft, unpoint, type AgentHooks } from '../agent/client.ts'
import type { Pointed } from '../agent/types.ts'
import { consentHost } from '../agent/words.ts'
import { errorInfoOf, isErrorCode, randomId, run, type Api } from '../api.ts'
import { isComposingKey, resolveAppearance, syncAppearance, systemLocale, systemPrefersDark, type Theme } from '../appearance.ts'
import { targetText } from '../format.ts'
import type { MainController } from '../main/controller.ts'
import { matchCaptureCommand } from '../shortcuts.ts'
import { createStore, type Store } from '../store.ts'

export const DRAFT_DEBOUNCE_MS = 300
export const DRAFT_MAX_WAIT_MS = 800
export const SAVED_FLASH_MS = 3000
/** 收起时它还在回话：这么久以内再呼出，接着显示那一段。 */
export const BACK_MS = 60_000

export type CaptureMessage =
  /** 保存失败。 */
  | { kind: 'error'; error: ErrorInfo }
  /** 对话里的一步没做成。 */
  | { kind: 'talk'; error: ErrorInfo }
  /** capture.state 读不到：输入保留，下次读到时清掉这条说明。 */
  | { kind: 'load-error'; error: ErrorInfo }
  /** 草稿晚到时已经并进输入区（放在读到之前输入的内容前面），请用户看过再保存。 */
  | { kind: 'restored' }

export interface CaptureViewState {
  locale: Locale
  theme: Theme
  platform: string
  /** capture.state 至少读成功过一次，主进程里的草稿已经恢复到输入区。之前不写草稿（见文件头）。 */
  draftLoaded: boolean
  /** 新框里的半句（和对话 store 的 drafts.new 一样）。 */
  text: string
  /** 用户在小窗里明确选的归属（含显示信息）；null 表示按默认规则。 */
  explicit: (LabeledTarget & { invalid?: boolean }) | null
  /** 主进程按 R-02 算出的默认归属。 */
  defaultLabel: TargetLabel | null
  clientRequestId: string
  hideAfterSave: boolean
  saving: boolean
  /** 刚保存成功：显示「已保存到 …」。 */
  flash: { label: TargetLabel; entry: Entry } | null
  message: CaptureMessage | null
  draftError: ErrorInfo | null
  pickerOpen: boolean
  /** 第一次说给 Agent 之前的说明，等你答；null 是没在问。 */
  consent: HostView | null
  /** 每加一次，输入区获得焦点一次。 */
  focusSeq: number
}

/** 草稿的防抖写出：300 ms 防抖，最长 800 ms 必发一次。 */
export class DraftSaver {
  private timer: ReturnType<typeof setTimeout> | null = null
  private maxTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null
  private pending: { text: string; target: EntryTarget | null; clientRequestId: string } | null = null
  private readonly write: (draft: { text: string; target: EntryTarget | null; clientRequestId: string }) => Promise<unknown>

  constructor(write: (draft: { text: string; target: EntryTarget | null; clientRequestId: string }) => Promise<unknown>) {
    this.write = write
  }

  schedule(draft: { text: string; target: EntryTarget | null; clientRequestId: string }): void {
    this.pending = draft
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      run(this.flush())
    }, DRAFT_DEBOUNCE_MS)
    this.maxTimer ??= setTimeout(() => {
      run(this.flush())
    }, DRAFT_MAX_WAIT_MS)
  }

  /** 立即写出还没发出的草稿（隐藏小窗前）。 */
  async flush(): Promise<void> {
    const draft = this.pending
    this.clearTimers()
    this.pending = null
    if (draft === null) {
      await this.inFlight
      return
    }
    // 已发出的草稿也要等落盘。排队保证较早的写入不会在较新的写入后完成。
    const writing = (this.inFlight ?? Promise.resolve()).then(async () => {
      try {
        await this.write(draft)
      } catch {
        // 草稿写不出去不打断输入：保存时还会再试，失败原因在保存时显示。
      }
    })
    this.inFlight = writing
    await writing
    if (this.inFlight === writing) this.inFlight = null
  }

  /** 丢掉还没发出的草稿（按下保存时，design-spec 7.6）。 */
  cancel(): void {
    this.clearTimers()
    this.pending = null
  }

  get hasPending(): boolean {
    return this.pending !== null
  }

  private clearTimers(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    if (this.maxTimer !== null) clearTimeout(this.maxTimer)
    this.timer = null
    this.maxTimer = null
  }
}

export interface CaptureOptions {
  locale?: Locale
  systemDark?: () => boolean
  systemLocale?: () => Locale
}

/** 保存成功后点「查看」跳到的页面：记录所在的任务、项目或收件箱。 */
export function pageForEntry(entry: Entry): UiPage {
  if (entry.taskId !== null) return { name: 'task', id: entry.taskId }
  if (entry.projectId !== null) return { name: 'project', id: entry.projectId }
  return { name: 'inbox' }
}

/**
 * 主进程里的草稿晚到（启动时没读到）时和输入区合并：输入区是空的就直接恢复；两边都有内容就把草稿放在前面、
 * 输入接在后面，两边都不丢（红线 1），merged 为 true 时界面提示用户看过再保存。
 */
export function mergeLateDraft(typed: string, stored: string): { text: string; merged: boolean } {
  if (typed === '') return { text: stored, merged: false }
  if (stored.trim() === '' || stored === typed) return { text: typed, merged: false }
  return { text: `${stored}\n${typed}`, merged: true }
}

/** 归属的说明：「任务 · 进行中的专注」「任务（当前页面）」「收件箱」。 */
export function labelText(locale: Locale, label: TargetLabel): string {
  if (label.target.kind === 'inbox') return tCommon(locale, 'inbox')
  const base = targetText(locale, label.target, label.title, label.projectName)
  if (label.rule === 'running-session') return tUi(locale, 'capture.rule.running-session', { title: base })
  if (label.rule === 'page-context') return tUi(locale, 'capture.rule.page-context', { title: base })
  return base
}

/** 标签指的任务、项目（说给 Agent 时带上）；专注要按它挂的任务、项目，读不到时不带。 */
async function aboutOf(api: Api, target: EntryTarget): Promise<{ taskId?: string; projectId?: string }> {
  if (target.kind === 'task') return { taskId: target.id }
  if (target.kind === 'project') return { projectId: target.id }
  if (target.kind !== 'session') return {}
  try {
    const current = await api.call('sessions.current', {})
    if (current === null || current.session.id !== target.id) return {}
    const { taskId, projectId = null } = current.session
    return taskId !== null ? { taskId } : projectId !== null ? { projectId } : {}
  } catch {
    return {}
  }
}

/** 对话的组件经 MainContext 取时区、今天、偏好和数据版本：小窗没有主窗口的总控，给它们够用的一小份。 */
interface LiteState {
  tz: string
  today: string
  platform: string
  locale: Locale
  prefs: Prefs | null
  versions: { projects: number; tasks: number }
}

export class CaptureController {
  readonly store: Store<CaptureViewState>
  readonly api: Api
  readonly lite: MainController
  /** 对话 store 要窗口自己做的事（agent/client.ts 的 startAgent）。 */
  readonly hooks: AgentHooks
  private readonly liteStore: Store<LiteState>
  private readonly drafts: DraftSaver
  private readonly disposers: Array<() => void> = []
  private readonly systemDark: () => boolean
  private readonly systemLocale: () => Locale
  private status: AppStatus | null = null
  private prefs: Prefs | null = null
  private flashTimer: ReturnType<typeof setTimeout> | null = null
  private flashCycle = 0
  private refreshSeq = 0
  private started = false
  private quitting = false
  private saveInFlight: Promise<void> | null = null
  /** 归属是用户自己选的（⌘K、或恢复草稿带回来的）：空框再呼出时也留着。 */
  private picked = false
  /** 现在放在框上的归属标签；被用户去掉时靠它认出来。 */
  private tag: Pointed | null = null
  private tagSeq = 0
  /** 正在由这里改对话 store：这时的变化不当成用户的动作。 */
  private syncing = false
  private openId: string | null = null
  private leftAt = 0
  private answerConsent: ((yes: boolean) => void) | null = null

  constructor(api: Api, options: CaptureOptions = {}) {
    this.api = api
    this.systemDark = options.systemDark ?? systemPrefersDark
    this.systemLocale = options.systemLocale ?? systemLocale
    const appearance = resolveAppearance(null, null, { dark: this.systemDark(), locale: options.locale ?? this.systemLocale() })
    const locale = options.locale ?? appearance.locale
    this.store = createStore<CaptureViewState>({
      locale,
      theme: appearance.theme,
      platform: api.platform,
      draftLoaded: false,
      text: '',
      explicit: null,
      defaultLabel: null,
      clientRequestId: '',
      hideAfterSave: true,
      saving: false,
      flash: null,
      message: null,
      draftError: null,
      pickerOpen: false,
      consent: null,
      focusSeq: 0,
    })
    const tz = systemTimeZone()
    this.liteStore = createStore<LiteState>({
      tz, today: localDateOf(Date.now(), tz), platform: api.platform, locale, prefs: null, versions: { projects: 0, tasks: 0 },
    })
    const lite = this.liteStore
    // 对话组件只用到这几样；类型上借主窗口总控的名字，免得组件为小窗分两套
    this.lite = { api, store: lite, now: () => Date.now(), get state() { return lite.getState() } } as unknown as MainController
    this.drafts = new DraftSaver(draft => this.writeDraft(draft))
    this.hooks = {
      env: () => ({ locale: this.state.locale, tz: lite.getState().tz, now: Date.now() }),
      error: (error) => {
        this.store.update(s => ({ ...s, message: { kind: 'talk', error } }))
      },
      consent: () => (this.prefs?.agentNoticeAcknowledged === true || consentHost(this.status) === null ? null : this.askConsent()),
      wrote: () => {
        run(this.hide())
      },
      noted: () => {
        run(this.hide())
      },
      leave: () => {
        run(this.hide())
      },
      record: () => {
        run(this.save())
      },
    }
  }

  get state(): CaptureViewState {
    return this.store.getState()
  }

  /** 内置 Agent 能看到多少。 */
  get visibility(): AgentPrefs['visibility'] {
    return this.prefs?.agent.visibility ?? 'full'
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    const onVisibility = (): void => {
      // 失焦时小窗由主进程收起，界面只能从这里知道
      if (document.visibilityState === 'hidden') this.noteLeft()
    }
    document.addEventListener('visibilitychange', onVisibility)
    this.disposers.push(
      this.api.on('capture.shown', () => {
        run(this.onShown())
      }),
      this.api.on('capture.flushDraft', () => {
        run(this.flushForQuit())
      }),
      this.api.on('app.status', (status) => {
        this.status = status
        this.applyAppearance()
      }),
      this.api.on('data.changed', () => {
        this.liteStore.update(s => ({ ...s, versions: { projects: s.versions.projects + 1, tasks: s.versions.tasks + 1 } }))
      }),
      agentStore.subscribe(() => {
        this.onAgent()
      }),
      this.store.subscribe(() => {
        this.applyToDocument()
      }),
      () => {
        document.removeEventListener('visibilitychange', onVisibility)
      },
    )
    this.applyToDocument()
    await Promise.all([this.loadAppearance(), this.refresh()])
    this.focusInput()
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.drafts.cancel()
    if (this.flashTimer !== null) clearTimeout(this.flashTimer)
    this.flashTimer = null
  }

  private async loadAppearance(): Promise<void> {
    const [status, prefs] = await Promise.allSettled([this.api.call('app.status', {}), this.api.call('prefs.get', {})])
    if (status.status === 'fulfilled') this.status = status.value
    if (prefs.status === 'fulfilled') this.prefs = prefs.value
    this.applyAppearance()
  }

  private applyAppearance(): void {
    const { locale, theme } = resolveAppearance(this.prefs, this.status, { dark: this.systemDark(), locale: this.systemLocale() })
    this.liteStore.update(s => ({ ...s, locale, prefs: this.prefs, today: localDateOf(Date.now(), s.tz) }))
    const relabel = this.state.locale !== locale
    this.store.update(s => (s.locale === locale && s.theme === theme ? s : { ...s, locale, theme }))
    // 标签上的字是放上去时按当时的语言拼的
    if (relabel) this.applyTag()
  }

  private applyToDocument(): void {
    if (typeof document === 'undefined') return
    const { locale, theme, platform } = this.state
    syncAppearance(document, { locale, theme, platform })
  }

  /**
   * 读小窗状态：归属、幂等键和设置每次都更新。第一次读成功时把主进程里的草稿（正文和明确选过的归属）恢复到输入区；
   * 启动时读失败的，等之后第一次读成功（再次呼出、按保存）时恢复，期间已经输入的内容接在草稿后面（mergeLateDraft），
   * 然后把合并的结果写出去。之后每次读取都以界面里的输入为准（隐藏前已经写出草稿，两边一致）。
   * 读失败时说明原因（输入保留），读成功时清掉这条说明；quiet 时读不到也不说明（保存成功后的刷新）。返回是否读到。
   */
  async refresh(quiet = false): Promise<boolean> {
    const id = ++this.refreshSeq
    let state: CaptureState
    try {
      state = await this.api.call('capture.state', {})
    } catch (error: unknown) {
      if (id === this.refreshSeq && !quiet) this.store.update(s => ({ ...s, message: { kind: 'load-error', error: errorInfoOf(error) } }))
      return false
    }
    if (id !== this.refreshSeq) return true
    const current = this.state
    const restore = !current.draftLoaded
    // 草稿里明确选过的归属即使失效也保留。主进程返回的默认归属不能替用户重新选择。
    const storedExplicit = state.draft.target === null ? null : state.target.rule === 'explicit'
      ? { target: state.draft.target, title: state.target.title, projectName: state.target.projectName }
      : { target: state.draft.target, title: '', projectName: null, invalid: true }
    const late = restore ? mergeLateDraft(current.text, state.draft.text) : { text: current.text, merged: false }
    // 读到之前用户在选择器里明确选过的归属优先于草稿里的。
    // 小窗隐藏期间明确选的目标失效了（被归档、删除）：主进程的 rule 不再是 explicit，只标失效、保留原目标，
    // 提示要和重启后恢复草稿时一致，不能等按保存才报错。
    const stale = !restore && current.explicit !== null && current.explicit.invalid !== true
      && state.draft.target !== null && sameTarget(current.explicit.target, state.draft.target) && state.target.rule !== 'explicit'
    let explicit = current.explicit
    if (restore) {
      explicit = current.explicit ?? storedExplicit
      if (explicit !== null) this.picked = true
    } else if (stale && current.explicit !== null) explicit = { ...current.explicit, invalid: true }
    let message = current.message?.kind === 'load-error' ? null : current.message
    if (late.merged) message = { kind: 'restored' }
    this.store.update(s => ({
      ...s,
      draftLoaded: true,
      explicit,
      defaultLabel: state.target,
      // 幂等键用主进程草稿里的那个：主进程据它拒绝保存后晚到的草稿（审查 SEC-06）。
      clientRequestId: state.draft.clientRequestId === '' ? randomId() : state.draft.clientRequestId,
      hideAfterSave: state.hideAfterSave,
      message,
    }))
    if (restore) this.writeText(late.text)
    this.applyTag()
    // 读到之前输入或选过的内容一直没写出去：现在连同合并的结果写一次。
    if (restore && (current.text !== '' || current.explicit !== null)) this.scheduleDraft()
    return true
  }

  /** 改输入框里的字（恢复草稿、保存后清掉）。 */
  private writeText(text: string): void {
    this.syncing = true
    setDraft(NEW, text)
    this.syncing = false
    this.store.update(s => (s.text === text ? s : { ...s, text }))
  }

  /** 把归属放到框上。展开着一段时框说进那一段，不放。 */
  private applyTag(): void {
    if (agentStore.getState().openId !== null) return
    const id = ++this.tagSeq
    const { explicit, defaultLabel, locale } = this.state
    const label: TargetLabel | null = explicit === null
      ? defaultLabel
      : explicit.invalid === true ? null : { ...explicit, rule: 'explicit' }
    if (label === null || label.target.kind === 'inbox') {
      this.setTag(null)
      return
    }
    const tagged = (about: { taskId?: string; projectId?: string }): Pointed => ({ kind: 'save', label: labelText(locale, label), ...about })
    const { target } = label
    if (target.kind === 'task') this.setTag(tagged({ taskId: target.id }))
    else if (target.kind === 'project') this.setTag(tagged({ projectId: target.id }))
    else {
      // 专注：先放上（看得见存到哪），它挂的任务读到了再补上
      this.setTag(tagged({}))
      run(aboutOf(this.api, target).then((about) => {
        if (id === this.tagSeq && this.tag !== null) this.setTag(tagged(about))
      }))
    }
  }

  private setTag(next: Pointed | null): void {
    const current = agentStore.getState().focus.find(item => item.kind === 'save')
    this.tag = next
    if (JSON.stringify(current ?? null) === JSON.stringify(next)) return
    this.syncing = true
    if (next !== null) pointAt(next)
    else if (current !== undefined) unpoint(current)
    this.syncing = false
  }

  /** 对话 store 变了：框里的字、框上的归属标签、是不是展开了一段。 */
  private onAgent(): void {
    if (this.syncing) return
    const { drafts, openId, focus } = agentStore.getState()
    const text = drafts[NEW] ?? ''
    if (text !== this.state.text) this.setText(text)
    if (openId !== this.openId) {
      this.openId = openId
      this.store.update(s => (s.message?.kind === 'talk' ? { ...s, message: null } : s))
      if (openId !== null) {
        // 话发出去了（这次选的归属用过了），或者接着聊上一段：归属标签是给新框的，不跟进那一段
        this.picked = false
        this.tagSeq += 1
        this.setTag(null)
        this.store.update(s => (s.explicit === null ? s : { ...s, explicit: null }))
      } else this.applyTag()
      return
    }
    if (openId === null && this.tag !== null && !focus.some(item => item.kind === 'save')) {
      // 标签被去掉了：只记下就存收件箱（默认归属本来就是收件箱时不会有标签）
      this.tag = null
      this.tagSeq += 1
      this.picked = false
      this.store.update(s => ({ ...s, explicit: { target: { kind: 'inbox' }, title: '', projectName: null } }))
      this.scheduleDraft()
    }
  }

  /** 还没看过第一次使用 AI 的说明：就地画出来，等「知道了，继续」或「取消」。 */
  private async askConsent(): Promise<boolean> {
    // 可能刚在主窗口里答应过，小窗收不到偏好的变化
    await this.loadAppearance()
    const host = consentHost(this.status)
    if (this.prefs?.agentNoticeAcknowledged === true || host === null) return true
    const answer = new Promise<boolean>((resolve) => {
      this.answerConsent = resolve
    })
    this.store.update(s => ({ ...s, consent: host, pickerOpen: false }))
    if (!await answer) return false
    try {
      await this.api.call('prefs.ackAiNotice', {})
    } catch {
      // 记不下来也照发：这一次已经看过、答应了，下次再问（和主窗口一样）
    }
    if (this.prefs !== null) this.prefs = { ...this.prefs, aiNoticeAcknowledged: true, agentNoticeAcknowledged: true }
    return true
  }

  resolveConsent(yes: boolean): void {
    const answer = this.answerConsent
    this.answerConsent = null
    if (answer === null) return
    this.store.update(s => ({ ...s, consent: null }))
    answer(yes)
    this.focusInput()
  }

  private async flushForQuit(): Promise<void> {
    this.quitting = true
    await this.saveInFlight
    if (!this.state.draftLoaded && (this.state.text !== '' || this.state.explicit !== null)) await this.refresh(true)
    await this.drafts.flush()
    await this.api.call('capture.draftFlushed', {})
  }

  /** 草稿带的归属。框是空的、归属又不是自己选的就不带：不能让上一句剩下的归属跟到下一次。 */
  private draftTarget(): EntryTarget | null {
    const { text, explicit } = this.state
    return text.trim() === '' && !this.picked ? null : explicit?.target ?? null
  }

  /** 写草稿（防抖）。主进程里的草稿还没读到过时不写，免得盖掉重启前没保存的内容（读到时由 refresh 补写）。 */
  private scheduleDraft(): void {
    const { draftLoaded, text, clientRequestId } = this.state
    if (!draftLoaded) return
    this.drafts.schedule({ text, target: this.draftTarget(), clientRequestId })
  }

  private async writeDraft(draft: AppParams<'capture.saveDraft'>): Promise<void> {
    let error: ErrorInfo | null = null
    try {
      await this.api.call('capture.saveDraft', draft)
    } catch (failure: unknown) {
      error = errorInfoOf(failure)
    }
    this.store.update((state) => {
      if (state.saving || state.clientRequestId !== draft.clientRequestId || state.text !== draft.text
        || !sameTarget(this.draftTarget(), draft.target)) return state
      if (state.draftError === null && error === null) return state
      return { ...state, draftError: error }
    })
  }

  /** 同一个幂等键被用过（request-reused）：向主进程要新键，主进程没换时自己生成一个。 */
  private async renewKey(oldKey: string): Promise<void> {
    let key = ''
    try {
      key = (await this.api.call('capture.state', {})).draft.clientRequestId
    } catch {
      // 读不到时用自己生成的键。
    }
    this.store.update(s => ({ ...s, clientRequestId: key !== '' && key !== oldKey ? key : randomId() }))
  }

  private async onShown(): Promise<void> {
    this.clearSavedFlash()
    // 呼出永远是空框，除非刚才走开时还在等它回话
    if (Date.now() - this.leftAt > BACK_MS) park()
    this.leftAt = 0
    this.focusInput()
    // 空框：默认归属按呼出这一刻重新算（R-02），上次去掉标签之类的不留到这次
    if (this.state.text.trim() === '' && !this.picked) this.store.update(s => (s.explicit === null ? s : { ...s, explicit: null }))
    // 启动时没读到的草稿这时恢复。偏好也重读一次：小窗收不到偏好变化的事件，
    // 用户在主窗口把语言或明暗从固定改成跟随时，只有 app.status 不够。
    await Promise.all([this.refresh(), this.loadAppearance()])
    this.applyTag()
    this.focusInput()
  }

  focusInput(): void {
    this.store.update(s => ({ ...s, focusSeq: s.focusSeq + 1 }))
  }

  private setText(text: string): void {
    if (this.quitting) return
    this.store.update(s => ({
      ...s,
      text,
      // 用户接着输入：「已恢复」的提示和刚才的「已保存」都不再适用；保存失败、读取失败的原因留着。
      message: s.message?.kind === 'restored' || s.message?.kind === 'talk' ? null : s.message,
      flash: text === '' ? s.flash : null,
    }))
    if (this.flashTimer !== null && text !== '') {
      // 保存后的几秒内又开始打字：不再自动隐藏，免得把正在写的东西收起来。
      clearTimeout(this.flashTimer)
      this.flashTimer = null
    }
    // 保存中打的字等保存完再落盘：这时用的还是旧键，写了也会被主进程拒绝
    if (!this.state.saving) this.scheduleDraft()
  }

  openPicker(): void {
    this.resolveConsent(false)
    this.store.update(s => ({ ...s, pickerOpen: true }))
  }

  closePicker(): void {
    this.store.update(s => ({ ...s, pickerOpen: false }))
    this.focusInput()
  }

  /** 选择器里选定了归属：只影响这一条（R-02）。展开着一段时是指给它看的那件事。 */
  choose(choice: LabeledTarget): void {
    if (this.quitting) return
    const { target, title } = choice
    if (agentStore.getState().openId !== null) {
      if (target.kind === 'task' || target.kind === 'project') pointAt({ kind: target.kind, id: target.id, label: title })
      this.closePicker()
      return
    }
    this.picked = true
    this.store.update(s => ({
      ...s,
      explicit: choice,
      pickerOpen: false,
      message: s.message?.kind === 'error' && (s.message.error.code === 'daybook/entry/target-invalid' || s.message.error.code === 'daybook/entry/target-changed')
        ? null
        : s.message,
    }))
    this.applyTag()
    this.scheduleDraft()
    this.focusInput()
  }

  async save(): Promise<void> {
    if (this.saveInFlight !== null || this.quitting) return
    const saving = this.saveCurrent()
    this.saveInFlight = saving
    try {
      await saving
    } finally {
      this.saveInFlight = null
    }
  }

  private async saveCurrent(): Promise<void> {
    if (this.state.text.trim() === '') return
    const flashCycle = this.flashCycle
    this.store.update(s => ({ ...s, saving: true }))
    if (!this.state.draftLoaded) {
      // 还没读到过小窗状态（启动时读失败）：先读一次。读不到就不保存——不知道默认归属（标签还没放上去）、
      // 也没有幂等键，而且保存成功会清掉主进程里重启前的草稿。读到后草稿并进了输入区的，先让用户看过再保存。
      await this.refresh()
      // 重新取一次状态：refresh 改了它（直接写 this.state.draftLoaded 会被类型收窄成上面判断时的值）。
      const after = this.state
      if (!after.draftLoaded || after.message?.kind === 'restored') {
        this.store.update(s => ({ ...s, saving: false }))
        this.focusInput()
        return
      }
    }
    // 真正保存前先取消未发出的防抖（含上面补读草稿时排上的那次，design-spec 7.6）。万一还有晚到的草稿写入，
    // 它带的是这次保存用的键，主进程按键拒绝（契约 febf008），不会把已保存的正文复活成草稿（审查 SEC-06）。
    this.drafts.cancel()
    this.store.update(s => ({ ...s, message: null }))
    const { text, explicit, clientRequestId, defaultLabel } = this.state
    try {
      // 按默认归属保存时带上显示的那个：输入期间它变了，主进程不按新的悄悄保存（R-02 边界）
      const shown = explicit === null && defaultLabel !== null ? { shownDefault: defaultLabel.target } : {}
      const result = await this.api.call('capture.save', { text, target: explicit?.target ?? null, clientRequestId, ...shown })
      // 保存后要隐藏时立刻隐藏、不显示「已保存」提示（等提示消失窗口才收起，用户会觉得卡）；下面的刷新在窗口隐藏后接着做。
      // 保存期间窗口被隐藏又呼出过（flashCycle 变了）的话，这个窗口已经是新一轮的，不替它隐藏。
      const typed = this.state.text
      // 保存期间又打了字的话只去掉存过的那一段
      const rest = typed === text ? '' : typed.startsWith(text) ? typed.slice(text.length).replace(/^\n+/, '') : typed
      const hide = this.state.hideAfterSave && this.flashCycle === flashCycle && rest === ''
      this.picked = false
      this.store.update(s => ({
        ...s,
        saving: false,
        explicit: null,
        draftError: null,
        flash: !hide && this.flashCycle === flashCycle ? { label: result.label, entry: result.entry } : null,
      }))
      this.writeText(rest)
      if (hide) this.api.window.hideCapture()
      // 键盘按的［只记下］：框空了，按钮就不能按了，焦点会掉
      else this.focusInput()
      // 保存成功后主进程换了新的幂等键并清空草稿；重新读一次，默认归属也按最新的会话计算。
      // 读不到时自己换一个新键，绝不拿用过的键保存下一条。
      const refreshed = await this.refresh(true)
      if (!refreshed) this.store.update(s => ({ ...s, clientRequestId: randomId() }))
      if (this.state.text !== '') this.scheduleDraft()
      if (!hide && this.state.flash?.entry.id === result.entry.id) {
        this.flashTimer = setTimeout(() => {
          this.flashTimer = null
          this.afterFlash()
        }, SAVED_FLASH_MS)
      }
    } catch (error: unknown) {
      const info = errorInfoOf(error)
      this.store.update(s => ({ ...s, saving: false, message: { kind: 'error', error: info } }))
      // 同一个幂等键带着不同的内容再来：保留输入，换新键让用户再保存一次（7.6）。
      if (isErrorCode(error, 'daybook/entry/request-reused')) await this.renewKey(clientRequestId)
      // 归属在输入期间失效（任务被归档、会话被删），或默认归属变了：不落到收件箱，提示重新选择；默认归属按最新的会话和页面重算（9.6）。
      if (isErrorCode(error, 'daybook/entry/target-invalid') || isErrorCode(error, 'daybook/entry/target-changed')) await this.refresh(true)
      // 保存失败时草稿照样写出去：小程序这时退出也不丢输入（R-02）。
      this.scheduleDraft()
    }
  }

  /** 隐藏或拿回焦点后，上一轮保存的提示和自动收起不再适用，迟到的保存回复也不能再启动计时。 */
  private clearSavedFlash(): void {
    this.flashCycle += 1
    if (this.flashTimer !== null) clearTimeout(this.flashTimer)
    this.flashTimer = null
    this.store.update(s => (s.flash === null ? s : { ...s, flash: null }))
  }

  private afterFlash(): void {
    this.store.update(s => ({ ...s, flash: null }))
    if (this.state.hideAfterSave) this.api.window.hideCapture()
    else this.focusInput()
  }

  /** 走开时它是不是还在回话。 */
  private noteLeft(): boolean {
    // 走开就是没答应：话还在框里
    this.resolveConsent(false)
    const { openId, talks } = agentStore.getState()
    const waiting = talks.find(talk => talk.id === openId)?.busy != null
    this.leftAt = waiting ? Date.now() : 0
    return waiting
  }

  /**
   * Esc、写完、「先放着」：把草稿写出去再隐藏（A-02：隐藏不清空未保存的输入，下次呼出恢复）。
   * 收起不等于放弃：它还在回话就让它做完，没确认的留在「今天」和下次呼出的第一行。
   */
  async hide(): Promise<void> {
    this.clearSavedFlash()
    if (!this.noteLeft()) park()
    if (this.drafts.hasPending) await this.drafts.flush()
    this.api.window.hideCapture()
  }

  openMain(page?: UiPage): void {
    if (page === undefined) this.api.window.openMain()
    else this.api.window.openMain(page)
  }

  /** 光标不在输入框里时的按键（框里的 ↩、Esc 由输入框先接）：先判断输入法组字。 */
  handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || isComposingKey(event)) return
    const command = matchCaptureCommand(event, this.state.platform)
    if (command === null) return
    // 开着的浮层自己收 Esc
    const popover = document.querySelector('.db-popover') !== null
    if (command === 'hide' && popover) return
    event.preventDefault()
    if (command === 'save') {
      // 菜单里正停在另一个模型上时不能发：发出去用的是原来那一家（主窗口也是这样）
      if (!event.repeat && !popover && !this.state.pickerOpen) commitVisible()
      return
    }
    if (command === 'picker') {
      if (this.state.pickerOpen) this.closePicker()
      else this.openPicker()
      return
    }
    if (this.state.pickerOpen) {
      this.closePicker()
      return
    }
    if (this.state.consent !== null) {
      this.resolveConsent(false)
      return
    }
    run(this.hide())
  }
}
