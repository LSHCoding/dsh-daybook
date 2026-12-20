// 快速记录小窗的总控（需求 R-02、A-02、5.6，design-spec 9.6、7.6）。
// - 「将保存到：…」来自 capture.state（R-02 的优先级由主进程按 shared/attribution.ts 算好），⌘K 选择器只影响这一条。
// - 输入后 300 ms 防抖、最长 800 ms 必发一次草稿（R-02「最多丢失约 1 秒」）。
// - ⌘↩ 保存：先取消未发出的防抖（审查 SEC-06：晚到的草稿不能复活已保存的内容；每次写草稿都带保存键，
//   主进程也按键拒绝保存之后晚到的写入），保存带幂等键；
//   成功后按设置立刻隐藏；设为保持时显示「已保存到 … 查看」约 3 秒再回到输入；失败时保留输入并说明原因。
// - Esc 隐藏（组字中不处理；有打开的选择器时先关选择器），隐藏前把草稿写出去，下次呼出恢复。
// - 主进程里的草稿第一次读成功之前不写草稿：启动时 capture.state 读失败（正是崩溃重启、最需要恢复草稿的时候），
//   这时写出的草稿会盖掉重启前没保存的内容。读成功时再恢复（期间已经输入的接在后面），然后照常写出。
// 小窗只能调用 CAPTURE_METHODS 里的方法（审查加固 5）。

import type { AppParams, CaptureState } from '../../../shared/app-api.ts'
import { sameTarget, type LabeledTarget } from '../../../shared/attribution.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import type { AppStatus, Entry, EntryTarget, Prefs, TargetLabel, UiPage } from '../../../shared/types.ts'
import { errorInfoOf, isErrorCode, randomId, run, type Api } from '../api.ts'
import { isComposingKey, resolveAppearance, syncAppearance, systemLocale, systemPrefersDark, type Theme } from '../appearance.ts'
import { matchCaptureCommand } from '../shortcuts.ts'
import { createStore, type Store } from '../store.ts'

export const DRAFT_DEBOUNCE_MS = 300
export const DRAFT_MAX_WAIT_MS = 800
export const SAVED_FLASH_MS = 3000

export type CaptureMessage =
  | { kind: 'empty' }
  /** 保存失败。 */
  | { kind: 'error'; error: ErrorInfo }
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
  text: string
  /** 用户在小窗里明确选的归属（含显示信息）；null 表示按默认规则。 */
  explicit: (LabeledTarget & { invalid?: boolean }) | null
  /** 主进程按 R-02 算出的默认归属。 */
  defaultLabel: TargetLabel | null
  clientRequestId: string
  hideAfterSave: boolean
  saving: boolean
  /** 刚保存成功：顶部一行显示「已保存到 …」。 */
  flash: { label: TargetLabel; entry: Entry } | null
  message: CaptureMessage | null
  draftError: ErrorInfo | null
  pickerOpen: boolean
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

export class CaptureController {
  readonly store: Store<CaptureViewState>
  readonly api: Api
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

  constructor(api: Api, options: CaptureOptions = {}) {
    this.api = api
    this.systemDark = options.systemDark ?? systemPrefersDark
    this.systemLocale = options.systemLocale ?? systemLocale
    const appearance = resolveAppearance(null, null, { dark: this.systemDark(), locale: options.locale ?? this.systemLocale() })
    this.store = createStore<CaptureViewState>({
      locale: options.locale ?? appearance.locale,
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
      focusSeq: 0,
    })
    this.drafts = new DraftSaver(draft => this.writeDraft(draft))
  }

  get state(): CaptureViewState {
    return this.store.getState()
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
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
      this.store.subscribe(() => {
        this.applyToDocument()
      }),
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
    this.store.update(s => (s.locale === locale && s.theme === theme ? s : { ...s, locale, theme }))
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
    // 提示和「保存」不可用要和重启后恢复草稿时一致，不能等按保存才报错。
    const stale = !restore && current.explicit !== null && current.explicit.invalid !== true
      && state.draft.target !== null && sameTarget(current.explicit.target, state.draft.target) && state.target.rule !== 'explicit'
    let explicit = current.explicit
    if (restore) explicit = current.explicit ?? storedExplicit
    else if (stale && current.explicit !== null) explicit = { ...current.explicit, invalid: true }
    let message = current.message?.kind === 'load-error' ? null : current.message
    if (late.merged) message = { kind: 'restored' }
    this.store.update(s => ({
      ...s,
      draftLoaded: true,
      text: late.text,
      explicit,
      defaultLabel: state.target,
      // 幂等键用主进程草稿里的那个：主进程据它拒绝保存后晚到的草稿（审查 SEC-06）。
      clientRequestId: state.draft.clientRequestId === '' ? randomId() : state.draft.clientRequestId,
      hideAfterSave: state.hideAfterSave,
      message,
    }))
    // 读到之前输入或选过的内容一直没写出去：现在连同合并的结果写一次。
    if (restore && (current.text !== '' || current.explicit !== null)) this.scheduleDraft()
    return true
  }

  private async flushForQuit(): Promise<void> {
    this.quitting = true
    await this.saveInFlight
    if (!this.state.draftLoaded && (this.state.text !== '' || this.state.explicit !== null)) await this.refresh(true)
    await this.drafts.flush()
    await this.api.call('capture.draftFlushed', {})
  }

  /** 写草稿（防抖）。主进程里的草稿还没读到过时不写，免得盖掉重启前没保存的内容（读到时由 refresh 补写）。 */
  private scheduleDraft(): void {
    const { draftLoaded, text, explicit } = this.state
    if (!draftLoaded) return
    this.drafts.schedule({ text, target: explicit?.target ?? null, clientRequestId: this.state.clientRequestId })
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
        || !sameTarget(state.explicit?.target ?? null, draft.target)) return state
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
    this.focusInput()
    // 再次呼出：「将保存到」按当时的会话和页面重新计算（R-02）；启动时没读到的草稿这时恢复。偏好也重读一次：
    // 小窗收不到偏好变化的事件，用户在主窗口把语言或明暗从固定改成跟随时，只有 app.status 不够。
    await Promise.all([this.refresh(), this.loadAppearance()])
    this.focusInput()
  }

  focusInput(): void {
    this.store.update(s => ({ ...s, focusSeq: s.focusSeq + 1 }))
  }

  /** 当前显示的归属：明确选过的优先，否则是主进程算的默认归属。 */
  currentLabel(): TargetLabel | null {
    const { explicit, defaultLabel } = this.state
    if (explicit !== null) return { ...explicit, rule: 'explicit' }
    return defaultLabel
  }

  setText(text: string): void {
    // 保存中输入区只读；万一还有输入事件（不该有），也不接受：保存成功会清空输入区，接受了反倒会被吞掉。
    if (this.state.saving || this.quitting) return
    this.store.update(s => ({
      ...s,
      text,
      // 用户接着输入：「内容为空」「已恢复」的提示和刚才的「已保存」都不再适用；保存失败、读取失败的原因留着。
      message: (s.message?.kind === 'empty' && text.trim() !== '') || s.message?.kind === 'restored' ? null : s.message,
      flash: null,
    }))
    if (this.flashTimer !== null) {
      // 保存后的一秒内又开始打字：不再自动隐藏，免得把正在写的东西收起来。
      clearTimeout(this.flashTimer)
      this.flashTimer = null
    }
    this.scheduleDraft()
  }

  openPicker(): void {
    this.store.update(s => ({ ...s, pickerOpen: true }))
  }

  closePicker(): void {
    this.store.update(s => ({ ...s, pickerOpen: false }))
    this.focusInput()
  }

  /** 选择器里选定了归属：只影响这一条（R-02）。 */
  choose(choice: LabeledTarget): void {
    if (this.quitting) return
    this.store.update(s => ({
      ...s,
      explicit: choice,
      pickerOpen: false,
      message: s.message?.kind === 'error' && (s.message.error.code === 'daybook/entry/target-invalid' || s.message.error.code === 'daybook/entry/target-changed')
        ? null
        : s.message,
    }))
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
    if (this.state.text.trim() === '') {
      // 空内容不保存（R-02）。未发出的草稿照常写出：用户刚把输入删空时，主进程里的旧草稿也要跟着清空，
      // 否则重启后会冒出已经删掉的文字。
      this.store.update(s => ({ ...s, message: { kind: 'empty' } }))
      return
    }
    const flashCycle = this.flashCycle
    this.store.update(s => ({ ...s, saving: true }))
    if (!this.state.draftLoaded) {
      // 还没读到过小窗状态（启动时读失败）：先读一次。读不到就不保存——不知道默认归属（「将保存到」还没显示出来）、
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
      const hide = this.state.hideAfterSave && this.flashCycle === flashCycle
      this.store.update(s => ({
        ...s,
        saving: false,
        text: '',
        explicit: null,
        draftError: null,
        flash: !hide && this.flashCycle === flashCycle ? { label: result.label, entry: result.entry } : null,
      }))
      if (hide) this.api.window.hideCapture()
      // 保存成功后主进程换了新的幂等键并清空草稿；重新读一次，默认归属也按最新的会话计算。
      // 读不到时自己换一个新键，绝不拿用过的键保存下一条。
      const refreshed = await this.refresh(true)
      if (!refreshed) this.store.update(s => ({ ...s, clientRequestId: randomId() }))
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

  /** Esc：把草稿写出去再隐藏（A-02：隐藏不清空未保存的输入，下次呼出恢复）。 */
  async hide(): Promise<void> {
    this.clearSavedFlash()
    if (this.drafts.hasPending) await this.drafts.flush()
    this.api.window.hideCapture()
  }

  openMain(page?: UiPage): void {
    if (page === undefined) this.api.window.openMain()
    else this.api.window.openMain(page)
  }

  /** 小窗的按键处理（R-02、S-02）：先判断输入法组字。 */
  handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || isComposingKey(event)) return
    const command = matchCaptureCommand(event, this.state.platform)
    if (command === null) return
    event.preventDefault()
    if (command === 'save') {
      run(this.save())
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
    run(this.hide())
  }
}
