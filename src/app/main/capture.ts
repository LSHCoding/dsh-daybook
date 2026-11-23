// 快速记录小窗的主进程一侧（design-spec 7.6、9.6，需求 R-02，审查 SEC-06）：草稿文件、默认归属、保存。
//
// - 草稿 drafts/capture.json：{ version: 1, text, target, clientRequestId, updatedAt }，主进程原子写入（临时文件 + rename，0600）。
//   渲染进程输入后 300 ms 防抖、最长 800 ms 必发一次草稿（R-02「最多丢失约 1 秒」），主进程收到就落盘。
// - 默认归属按 R-02 的优先级（shared/attribution.ts）：小窗里明确选的 → 运行中的会话（待核对、超过 10 分钟没有活动的按暂停处理，
//   由 sessions.attributionSession 判断）→ 呼出那一刻主窗口在前台且正打开任务或项目页时的页面上下文 → 收件箱。
//   页面上下文由主程序在呼出时拍下快照传进来（主窗口不在前台时为 null）。
// - 保存：领域服务 entries.create 带着幂等键 clientRequestId 写入；归属失效时报 daybook/entry/target-invalid，不落到收件箱；
//   按默认归属保存时，默认归属和小窗上显示的不一样了报 daybook/entry/target-changed，同样不保存。
//   成功后清空草稿并换新的幂等键。
// - 草稿与保存的竞态（7.6）：每次写草稿都带着它所属的幂等键（capture.state 给的那个）。键和当前草稿的不同（保存成功时
//   这里已经换了新键，晚到的草稿还带着用掉的旧键）、或者键已经出现在 entries 里，都拒绝写入：保存之后晚到的草稿不能让
//   保存过的正文复活。启动时读到键已用过的草稿（保存成功后、清草稿前进程退出）同样作废。同一个幂等键带着不同内容再来时
//   领域服务报 daybook/entry/request-reused，这里顺手换一个新键，界面重新读状态就拿到它。
// - 数据库打不开时：草稿照常读写（输入不丢），保存和选择器报数据库的错误。
// - 全量清除（11.3）：reset 换成空草稿和新键，不落盘；草稿文件由清除流程删除。
// 日志只记事件和错误码，草稿正文和归属不进日志（第 14 节）。

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AppParams, AppResult, CaptureState, TargetOption } from '../../shared/app-api.ts'
import { resolveCaptureTarget, sameTarget, type LabeledTarget } from '../../shared/attribution.ts'
import { DaybookError, isErrorCode, type ErrorInfo } from '../../shared/errors.ts'
import type { Entry, EntryTarget, TargetLabel, UiContext } from '../../shared/types.ts'
import { v, validate } from '../../shared/validate.ts'
import type { AttributionSession, DomainServices } from './domain/index.ts'
import { dropNul, ensure, ensureEmpty, LIMITS, TARGET_CHECK } from './domain/params.ts'
import { errorCode, parseFailureFields, type CompanionLogger } from './logger.ts'
import { ensureSecureDir, writeFileAtomic } from './perms.ts'

export interface CaptureDraft {
  text: string
  target: EntryTarget | null
  clientRequestId: string
  updatedAt: number
}

export interface CaptureServiceOptions {
  /** 领域服务；数据库打不开时为 null。 */
  services: () => DomainServices | null
  /** 数据库打不开的原因（services 为 null 时用它报错）。 */
  dataError: () => ErrorInfo | null
  draftFile: string
  draftsDir: string
  logger: CompanionLogger
  now: () => number
  /** 呼出小窗那一刻主窗口的页面上下文；主窗口当时不在前台时为 null（R-02 第三级）。 */
  pageContext: () => UiContext
  hideAfterSave: () => boolean
  newRequestId?: () => string
}

// 草稿可以保留还需拆分的长正文，记录本身仍有领域层的上限。
const MAX_DRAFT_LENGTH = 16 * 1024 * 1024
const DRAFT_CHECK = v.object({
  text: v.string(),
  target: v.nullable(TARGET_CHECK),
  clientRequestId: v.string({ min: 1, max: LIMITS.requestId }),
})
const SAVE_CHECK = v.object({
  text: v.string(),
  target: v.nullable(TARGET_CHECK),
  clientRequestId: v.string({ min: 1, max: LIMITS.requestId }),
  shownDefault: v.optional(TARGET_CHECK),
})
const TARGETS_CHECK = v.object({ query: v.string({ max: LIMITS.query }) })
const DRAFT_FILE_CHECK = v.object({
  version: v.literal(1),
  text: v.string({ max: MAX_DRAFT_LENGTH }),
  target: v.nullable(TARGET_CHECK),
  clientRequestId: v.string({ min: 1, max: LIMITS.requestId }),
  updatedAt: v.number({ min: 0 }),
}, { exact: false })

const INBOX_LABEL: TargetLabel = { target: { kind: 'inbox' }, title: '', projectName: null, rule: 'inbox' }

export function newCaptureRequestId(): string {
  return `cap_${randomBytes(16).toString('hex')}`
}

export class CaptureService {
  readonly #options: CaptureServiceOptions
  readonly #newRequestId: () => string
  #draft: CaptureDraft

  constructor(options: CaptureServiceOptions) {
    this.#options = options
    this.#newRequestId = options.newRequestId ?? newCaptureRequestId
    this.#draft = this.#emptyDraft()
  }

  /** 当前草稿的副本（退出前核对、测试用）。 */
  get draft(): CaptureDraft {
    return { ...this.#draft, target: this.#draft.target === null ? null : { ...this.#draft.target } }
  }

  /** 启动时读草稿文件。文件不存在、写坏了时从空草稿开始（解析错误只记类别和偏移量）。 */
  load(): void {
    let text: string
    try {
      text = readFileSync(this.#options.draftFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#options.logger.warn('capture.draft-read-failed', { error: errorCode(error) })
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      this.#options.logger.warn('capture.draft-invalid-json', parseFailureFields('capture-draft', error))
      return
    }
    const bad = validate(DRAFT_FILE_CHECK, raw)
    if (bad !== null) {
      this.#options.logger.warn('capture.draft-invalid', { field: bad })
      return
    }
    const draft = raw as CaptureDraft
    this.#draft = {
      text: dropNul(draft.text),
      target: draft.target === null ? null : { ...draft.target },
      clientRequestId: draft.clientRequestId,
      updatedAt: draft.updatedAt,
    }
    this.#retireUsedKey()
  }

  /** capture.state：草稿、按当时的会话和页面算出的默认归属、保存后是否隐藏。 */
  state(params?: Record<string, never>): CaptureState {
    ensureEmpty(params)
    this.#retireUsedKey()
    const draft = this.#draft
    return {
      draft: { text: draft.text, target: draft.target === null ? null : { ...draft.target }, clientRequestId: draft.clientRequestId },
      target: this.#label(draft.target),
      hideAfterSave: this.#options.hideAfterSave(),
    }
  }

  /**
   * capture.saveDraft：落盘草稿（正文去掉 U+0000，见 domain/params.ts 的 dropNul）。两种草稿拒绝写入（daybook/entry/request-reused，
   * 审查 SEC-06），否则保存过的正文会在下次呼出时复活：
   * - 键和当前草稿的不同：保存之后晚到的草稿（保存成功时已经换了新键）。当前草稿（清空后带着新键）原样不动；
   * - 键已经出现在 entries 里：别的路径用掉了它，当前草稿作废、换新键（界面重新读状态时拿到）。
   */
  saveDraft(params: { text: string; target: EntryTarget | null; clientRequestId: string }): Record<string, never> {
    ensure(DRAFT_CHECK, params)
    if (params.text.length > MAX_DRAFT_LENGTH) throw new DaybookError('daybook/capture/draft-too-long')
    if (params.clientRequestId !== this.#draft.clientRequestId) {
      this.#options.logger.warn('capture.late-draft-rejected', { reason: 'stale-key' })
      throw new DaybookError('daybook/entry/request-reused')
    }
    if (this.#keyUsed(params.clientRequestId)) {
      this.#options.logger.warn('capture.late-draft-rejected', { reason: 'used-key' })
      this.#draft = this.#emptyDraft()
      this.#persist()
      throw new DaybookError('daybook/entry/request-reused')
    }
    this.#draft = {
      text: dropNul(params.text),
      target: params.target === null ? null : { ...params.target },
      clientRequestId: params.clientRequestId,
      updatedAt: this.#options.now(),
    }
    if (!this.#persist()) throw new DaybookError('daybook/db/write-failed', 'draft')
    return {}
  }

  /** capture.save：写入一条记录（幂等），成功后清空草稿、换新的幂等键。 */
  save(params: AppParams<'capture.save'>): AppResult<'capture.save'> {
    ensure(SAVE_CHECK, params)
    if (params.text.length > LIMITS.body) throw new DaybookError('daybook/entry/too-long')
    const services = this.#requireServices()
    const explicit = params.target
    const fallback = explicit === null ? this.#label(null) : null
    const target = explicit ?? fallback?.target ?? INBOX_LABEL.target
    // 输入期间默认归属变了（会话结束、任务被归档、刚开始了会话）：不按新的悄悄保存，让界面重新显示「将保存到」（R-02 边界）。
    // 草稿和幂等键不动，用户看过之后再按一次保存就行。
    if (explicit === null && params.shownDefault !== undefined && !sameTarget(params.shownDefault, target)) {
      this.#options.logger.info('capture.target-changed', { rule: fallback?.rule ?? 'inbox' })
      throw new DaybookError('daybook/entry/target-changed')
    }
    let entry: Entry
    try {
      entry = services.entries.create({ body: params.text, target, clientRequestId: params.clientRequestId })
    } catch (error) {
      if (error instanceof DaybookError && error.code === 'daybook/entry/request-reused' && params.clientRequestId === this.#draft.clientRequestId) {
        // 这个键已经用过、内容却不同：换一个新键（界面保留输入，重新读状态后再保存一次，7.6）。
        this.#draft = { ...this.#draft, clientRequestId: this.#newRequestId(), updatedAt: this.#options.now() }
        this.#persist()
      }
      throw error
    }
    // 幂等重放时（第一次已保存、之后目标被归档）labelFor 可能拿不到显示信息，退回只有目标的标签。
    const label: TargetLabel = explicit === null
      ? (fallback ?? INBOX_LABEL)
      : { ...(this.#labelFor(services, explicit) ?? { target: explicit, title: '', projectName: null }), rule: 'explicit' }
    this.#draft = this.#emptyDraft()
    this.#persist()
    this.#options.logger.info('capture.saved', { rule: label.rule })
    return { entry, label }
  }

  /** capture.targets：归属选择器的候选（未归档的任务、项目，收件箱在最后）。 */
  targets(params: { query: string }): TargetOption[] {
    ensure(TARGETS_CHECK, params)
    return this.#requireServices().entries.searchTargets(params.query)
  }

  /**
   * 全量清除（design-spec 11.3）：草稿换成空的、带一个新的幂等键，不落盘（清除流程随后删掉整个 drafts/）。
   * 小窗里晚到的草稿带着旧键，按 saveDraft 的「键和当前草稿的不同」拒绝，清掉的正文不会再写回文件，
   * capture.state 也只给出空草稿和新键。
   */
  reset(): void {
    this.#draft = this.#emptyDraft()
    this.#options.logger.info('capture.draft-reset')
  }

  #emptyDraft(): CaptureDraft {
    return { text: '', target: null, clientRequestId: this.#newRequestId(), updatedAt: this.#options.now() }
  }

  #requireServices(): DomainServices {
    const services = this.#options.services()
    if (services !== null) return services
    const info = this.#options.dataError() ?? { code: 'daybook/db/unavailable' }
    throw new DaybookError(isErrorCode(info.code) ? info.code : 'daybook/db/unavailable', info.detail)
  }

  #keyUsed(clientRequestId: string): boolean {
    const services = this.#options.services()
    if (services === null) return false
    try {
      return services.entries.requestIdExists(clientRequestId)
    } catch (error) {
      this.#options.logger.warn('capture.key-check-failed', { error: errorCode(error) })
      return false
    }
  }

  /** 草稿的幂等键已经出现在 entries 里（保存成功后、清草稿前退出）：这份草稿作废。 */
  #retireUsedKey(): void {
    if (!this.#keyUsed(this.#draft.clientRequestId)) return
    this.#options.logger.info('capture.stale-draft-retired')
    this.#draft = this.#emptyDraft()
    this.#persist()
  }

  #labelFor(services: DomainServices, target: EntryTarget): LabeledTarget | null {
    try {
      return services.entries.labelFor(target)
    } catch (error) {
      this.#options.logger.warn('capture.label-failed', { error: errorCode(error) })
      return null
    }
  }

  /** 按 R-02 的优先级算出「将保存到」。明确选过、但目标已经失效时不算明确选择（界面据此提示重新选择）。 */
  #label(explicitTarget: EntryTarget | null): TargetLabel {
    const services = this.#options.services()
    if (services === null) {
      return explicitTarget === null ? INBOX_LABEL : { target: explicitTarget, title: '', projectName: null, rule: 'explicit' }
    }
    const explicit = explicitTarget === null ? null : this.#labelFor(services, explicitTarget)
    const context = this.#options.pageContext()
    const pageContext = context === null ? null : this.#labelFor(services, context)
    let session: AttributionSession | null = null
    try {
      session = services.sessions.attributionSession()
    } catch (error) {
      this.#options.logger.warn('capture.session-failed', { error: errorCode(error) })
    }
    return resolveCaptureTarget({ explicit, session, pageContext })
  }

  #persist(): boolean {
    try {
      ensureSecureDir(this.#options.draftsDir)
      writeFileAtomic(this.#options.draftFile, `${JSON.stringify({ version: 1, ...this.#draft })}\n`)
      return true
    } catch (error) {
      this.#options.logger.warn('capture.draft-write-failed', { error: errorCode(error) })
      return false
    }
  }
}
