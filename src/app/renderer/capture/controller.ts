// 快速记录小窗的总控（需求 R-02、A-02、5.6，design-spec 9.6、7.6）。
// - 「将保存到：…」来自 capture.state（R-02 的优先级由主进程按 shared/attribution.ts 算好），⌘K 选择器只影响这一条。
// - 输入后 300 ms 防抖、最长 800 ms 必发一次草稿（R-02「最多丢失约 1 秒」）。
// - ⌘↩ 保存：先取消未发出的防抖（审查 SEC-06：晚到的草稿不能复活已保存的内容），保存带幂等键；
//   成功后顶部显示「已保存到 … 查看」约 1 秒，再按设置隐藏或清空保持；失败时保留输入并说明原因。
// - Esc 隐藏（组字中不处理；有打开的选择器时先关选择器），隐藏前把草稿写出去，下次呼出恢复。
// 小窗只能调用 CAPTURE_METHODS 里的方法（审查加固 5）。

import type { CaptureState } from '../../../shared/app-api.ts'
import type { LabeledTarget } from '../../../shared/attribution.ts'
import type { ErrorInfo } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import type { AppStatus, Entry, EntryTarget, Prefs, TargetLabel, UiPage } from '../../../shared/types.ts'
import { errorInfoOf, isErrorCode, randomId, run, type Api } from '../api.ts'
import { isComposingKey, resolveAppearance, syncAppearance, systemLocale, systemPrefersDark, type Theme } from '../appearance.ts'
import { matchCaptureCommand } from '../shortcuts.ts'
import { createStore, type Store } from '../store.ts'

export const DRAFT_DEBOUNCE_MS = 300
export const DRAFT_MAX_WAIT_MS = 800
export const SAVED_FLASH_MS = 1000

export type CaptureMessage =
  | { kind: 'empty' }
  | { kind: 'error'; error: ErrorInfo }

export interface CaptureViewState {
  locale: Locale
  theme: Theme
  platform: string
  loaded: boolean
  text: string
  /** 用户在小窗里明确选的归属（含显示信息）；null 表示按默认规则。 */
  explicit: LabeledTarget | null
  /** 主进程按 R-02 算出的默认归属。 */
  defaultLabel: TargetLabel | null
  clientRequestId: string
  hideAfterSave: boolean
  saving: boolean
  /** 刚保存成功：顶部一行显示「已保存到 …」。 */
  flash: { label: TargetLabel; entry: Entry } | null
  message: CaptureMessage | null
  pickerOpen: boolean
  /** 每加一次，输入区获得焦点一次。 */
  focusSeq: number
}

/** 草稿的防抖写出：300 ms 防抖，最长 800 ms 必发一次。 */
export class DraftSaver {
  private timer: ReturnType<typeof setTimeout> | null = null
  private maxTimer: ReturnType<typeof setTimeout> | null = null
  private pending: { text: string; target: EntryTarget | null } | null = null
  private readonly write: (draft: { text: string; target: EntryTarget | null }) => Promise<unknown>

  constructor(write: (draft: { text: string; target: EntryTarget | null }) => Promise<unknown>) {
    this.write = write
  }

  schedule(draft: { text: string; target: EntryTarget | null }): void {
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
    if (draft === null) return
    try {
      await this.write(draft)
    } catch {
      // 草稿写不出去不打断输入：保存时还会再试，失败原因在保存时显示。
    }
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
  private refreshSeq = 0
  private started = false

  constructor(api: Api, options: CaptureOptions = {}) {
    this.api = api
    this.systemDark = options.systemDark ?? systemPrefersDark
    this.systemLocale = options.systemLocale ?? systemLocale
    const appearance = resolveAppearance(null, null, { dark: this.systemDark(), locale: options.locale ?? this.systemLocale() })
    this.store = createStore<CaptureViewState>({
      locale: options.locale ?? appearance.locale,
      theme: appearance.theme,
      platform: api.platform,
      loaded: false,
      text: '',
      explicit: null,
      defaultLabel: null,
      clientRequestId: '',
      hideAfterSave: true,
      saving: false,
      flash: null,
      message: null,
      pickerOpen: false,
      focusSeq: 0,
    })
    this.drafts = new DraftSaver(draft => this.api.call('capture.saveDraft', draft))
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
      this.api.on('app.status', (status) => {
        this.status = status
        this.applyAppearance()
      }),
      this.store.subscribe(() => {
        this.applyToDocument()
      }),
    )
    this.applyToDocument()
    await Promise.all([this.loadAppearance(), this.refresh(true)])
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
   * 读小窗状态。第一次（或重启后）连草稿正文一起恢复；之后每次呼出只更新归属、幂等键和设置，
   * 输入区以界面里的内容为准（隐藏前已经写出草稿，两边一致）。quiet 时读不到也不显示错误（保存成功后的刷新）。
   */
  async refresh(restoreText: boolean, quiet = false): Promise<boolean> {
    const id = ++this.refreshSeq
    let state: CaptureState
    try {
      state = await this.api.call('capture.state', {})
    } catch (error: unknown) {
      if (id === this.refreshSeq && !quiet) this.store.update(s => ({ ...s, loaded: true, message: { kind: 'error', error: errorInfoOf(error) } }))
      return false
    }
    if (id !== this.refreshSeq) return true
    this.store.update((s) => {
      const explicit = state.draft.target !== null && state.target.rule === 'explicit'
        ? { target: state.draft.target, title: state.target.title, projectName: state.target.projectName }
        : null
      return {
        ...s,
        loaded: true,
        text: restoreText ? state.draft.text : s.text,
        explicit: restoreText ? explicit : s.explicit,
        defaultLabel: state.target,
        // 幂等键用主进程草稿里的那个：主进程据它拒绝保存后晚到的草稿（审查 SEC-06）。
        clientRequestId: state.draft.clientRequestId === '' ? randomId() : state.draft.clientRequestId,
        hideAfterSave: state.hideAfterSave,
      }
    })
    return true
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
    this.focusInput()
    // 再次呼出：「将保存到」按当时的会话和页面重新计算（R-02）。偏好也重读一次：
    // 小窗收不到偏好变化的事件，用户在主窗口把语言或明暗从固定改成跟随时，只有 app.status 不够。
    await Promise.all([this.refresh(!this.state.loaded), this.loadAppearance()])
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
    this.store.update(s => ({
      ...s,
      text,
      // 用户接着输入：刚才的「已保存」提示和错误说明都不再适用。
      message: s.message?.kind === 'empty' && text.trim() !== '' ? null : s.message,
      flash: null,
    }))
    if (this.flashTimer !== null) {
      // 保存后的一秒内又开始打字：不再自动隐藏，免得把正在写的东西收起来。
      clearTimeout(this.flashTimer)
      this.flashTimer = null
    }
    this.drafts.schedule({ text, target: this.state.explicit?.target ?? null })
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
    this.store.update(s => ({
      ...s,
      explicit: choice,
      pickerOpen: false,
      message: s.message?.kind === 'error' && s.message.error.code === 'daybook/entry/target-invalid' ? null : s.message,
    }))
    this.drafts.schedule({ text: this.state.text, target: choice.target })
    this.focusInput()
  }

  async save(): Promise<void> {
    const state = this.state
    if (state.saving) return
    if (state.text.trim() === '') {
      // 空内容不保存（R-02）。未发出的草稿照常写出：用户刚把输入删空时，主进程里的旧草稿也要跟着清空，
      // 否则重启后会冒出已经删掉的文字。
      this.store.update(s => ({ ...s, message: { kind: 'empty' } }))
      return
    }
    // 真正保存前先取消未发出的防抖：保存之后不能再有晚到的草稿写入（design-spec 7.6）。
    this.drafts.cancel()
    this.store.update(s => ({ ...s, saving: true, message: null }))
    const target = state.explicit?.target ?? null
    try {
      const result = await this.api.call('capture.save', { text: state.text, target, clientRequestId: state.clientRequestId })
      this.store.update(s => ({ ...s, saving: false, text: '', explicit: null, flash: { label: result.label, entry: result.entry } }))
      // 保存成功后主进程换了新的幂等键并清空草稿；重新读一次，默认归属也按最新的会话计算。
      // 读不到时自己换一个新键，绝不拿用过的键保存下一条。
      const refreshed = await this.refresh(false, true)
      if (!refreshed) this.store.update(s => ({ ...s, clientRequestId: randomId() }))
      if (this.state.flash?.entry.id === result.entry.id) {
        this.flashTimer = setTimeout(() => {
          this.flashTimer = null
          this.afterFlash()
        }, SAVED_FLASH_MS)
      }
    } catch (error: unknown) {
      const info = errorInfoOf(error)
      this.store.update(s => ({ ...s, saving: false, message: { kind: 'error', error: info } }))
      // 同一个幂等键带着不同的内容再来：保留输入，换新键让用户再保存一次（7.6）。
      if (isErrorCode(error, 'daybook/entry/request-reused')) await this.renewKey(state.clientRequestId)
      // 归属在输入期间失效（任务被归档、会话被删）：不落到收件箱，提示重新选择；默认归属按最新的会话和页面重算（9.6）。
      if (isErrorCode(error, 'daybook/entry/target-invalid')) await this.refresh(false, true)
      // 保存失败时草稿照样写出去：小程序这时退出也不丢输入（R-02）。
      this.drafts.schedule({ text: this.state.text, target: this.state.explicit?.target ?? null })
    }
  }

  private afterFlash(): void {
    this.store.update(s => ({ ...s, flash: null }))
    if (this.state.hideAfterSave) this.api.window.hideCapture()
    else this.focusInput()
  }

  /** Esc：把草稿写出去再隐藏（A-02：隐藏不清空未保存的输入，下次呼出恢复）。 */
  async hide(): Promise<void> {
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
