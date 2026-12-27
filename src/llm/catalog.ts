// dsh 里能选的模型（host.state 的 catalog，V0.1.9 design/model-pick.md）：逐家 listModels，再逐个 resolveModelInfo 取推理档位。
// 拼法照 dsh 自己的模型菜单（dsh-api-settings-controller 的 buildModelCatalog），多了超时、并发上限和「单家失败沿用上次的」。
//
// 清单为 null 是还没读到，和读到了、里面没有是两回事：dsh 刚启动时适配器陆续登记，这时说「选的模型用不了了」，用户会白白重选。
// 读一遍会让适配器去问服务商，问到新的又会发 llm/models-updated；所以两次读取之间留间隔，读的时候来的刷新没带来变化就越隔越久。
//
// 内容来自第三方适配器，一律按 unknown 读：字段坏了只丢那一条，不能让整个 host.state 作废。

import { background, type HostLogger } from '../background.ts'
import { DaybookError } from '../shared/errors.ts'
import { MODEL_OPTIONS_MAX } from '../shared/model-pick.ts'
import type { ModelCatalog, ModelOption, ModelRef } from '../shared/types.ts'
import { errorFromThrown } from './chunks.ts'
import { defaultTimers } from './gen.ts'
import { idOf, isId, nameOf, reasoningOf } from './reasoning.ts'
import { readSelection } from './selection.ts'
import type { GenDefaultModel, GenLlm, GenTimers, ModelLookup, ModelReasoning } from './types.ts'

/** 改一次设置会连着来好几个事件：等它们来完再读。 */
export const CATALOG_SETTLE_MS = 200
/** 两次读取之间至少隔这么久。 */
export const CATALOG_GAP_MS = 3_000
/** 读的时候又来了刷新、补读却没有变化：间隔每次翻倍，最多到这么久。 */
export const CATALOG_MAX_GAP_MS = 5 * 60_000
/** 有一家从来没读到过：隔这么久再试，不然要等下一次改设置才会出现。 */
export const CATALOG_RETRY_MS = 60_000
/** 一家的清单最多等这么久。DeepSeek 适配器自己第一次问清单最多等 5 秒，要比它长。 */
export const CATALOG_LIST_TIMEOUT_MS = 10_000
/** 一家全部模型的推理档位合起来最多等这么久；没等到的沿用上次的。 */
export const CATALOG_EFFORTS_TIMEOUT_MS = 10_000
/** 等插件树加载完最多等这么久：有个插件一直起不来时，也照样读已经登记的。 */
const READY_TIMEOUT_MS = 30_000
/** 每家同时查几个模型：接了 OpenRouter 时一家就有四百多个。 */
const EFFORTS_CONCURRENCY = 8

interface Entry {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly name: string
  readonly reasoning: ModelReasoning | null
}

export interface ModelCatalogOptions {
  getLlm: () => GenLlm | undefined
  getDefaultModel: () => GenDefaultModel | undefined
  /** 等 dsh 的插件树加载完（loader.await()）。只在后台等：在插件自己的激活过程里等它就死锁了。 */
  ready: () => Promise<void> | undefined
  logger: Pick<HostLogger, 'info' | 'warn'>
  timers?: GenTimers
}

export class ModelCatalogTracker implements ModelLookup {
  readonly #options: ModelCatalogOptions
  readonly #timers: GenTimers
  readonly #listeners = new Set<() => void>()
  /** 每家上次读到的；读失败时沿用。 */
  #providers = new Map<string, Entry[]>()
  #entries: Entry[] | null = null
  /** 登记了、但从来没读到过的厂商。 */
  #unread: string[] = []
  #catalog: ModelCatalog = { options: null, fallback: null }
  /** 正在读的那一次；换了就是它不算数了。 */
  #reading: AbortController | null = null
  /** 读的时候又来了刷新。 */
  #again = false
  #gap = CATALOG_GAP_MS
  #readAt = Number.NEGATIVE_INFINITY
  #timer: unknown
  #dueAt = 0
  /** 已经记过日志的问题：每次读都记的话，一家一直坏着就会刷屏。 */
  #reported = new Set<string>()
  #disposed = false

  constructor(options: ModelCatalogOptions) {
    this.#options = options
    this.#timers = options.timers ?? defaultTimers
  }

  get(): ModelCatalog {
    return this.#catalog
  }

  reasoning(ref: ModelRef): ModelReasoning | null {
    return this.#entries?.find(entry => entry.provider === ref.provider && entry.model === ref.model)?.reasoning ?? null
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** 可能变了：默认模型马上重读，清单攒一会儿再读。可以随便多调。 */
  refresh(): void {
    if (this.#disposed) return
    const llm = safely(() => this.#options.getLlm())
    if (llm === undefined) {
      // 服务不在时是「不知道」，不是「都没有了」：插件重载时 llm 会离开一会儿再回来。
      this.#cancel()
      this.#entries = null
      this.#publish()
      return
    }
    this.#publish()
    if (this.#reading !== null) {
      this.#again = true
      return
    }
    this.#gap = CATALOG_GAP_MS
    this.#schedule(this.#gap)
  }

  dispose(): void {
    this.#disposed = true
    this.#cancel()
    this.#listeners.clear()
  }

  /** 离上次读完至少 gap 毫秒后再读；已经排了更早的就不动。 */
  #schedule(gap: number): void {
    const now = performance.now()
    const dueAt = Math.max(now + CATALOG_SETTLE_MS, this.#readAt + gap)
    if (this.#timer !== undefined && this.#dueAt <= dueAt) return
    this.#timers.clearTimeout(this.#timer)
    this.#dueAt = dueAt
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined
      this.#again = false
      background(() => this.#run(), this.#options.logger, 'daybook model catalog')
    }, dueAt - now)
  }

  #cancel(): void {
    this.#timers.clearTimeout(this.#timer)
    this.#timer = undefined
    this.#reading?.abort()
    this.#reading = null
    this.#again = false
  }

  async #run(): Promise<void> {
    const controller = new AbortController()
    this.#reading = controller
    let changed = false
    try {
      const result = await this.#read(controller.signal)
      if (this.#reading !== controller) return
      if (result !== null) {
        this.#entries = result.entries
        this.#unread = result.unread
        changed = this.#publish()
      }
    } finally {
      if (this.#reading === controller) {
        this.#reading = null
        this.#readAt = performance.now()
        if (this.#again) {
          this.#gap = changed ? CATALOG_GAP_MS : Math.min(this.#gap * 2, CATALOG_MAX_GAP_MS)
          this.#schedule(this.#gap)
        }
        if (this.#unread.length > 0) this.#schedule(CATALOG_RETRY_MS)
      }
    }
  }

  /** 读一遍。null 是没读成（服务不在、没有这个方法）；unread 是从来没读到过的那几家。 */
  async #read(signal: AbortSignal): Promise<{ entries: Entry[]; unread: string[] } | null> {
    try {
      await this.#within(READY_TIMEOUT_MS, signal, this.#options.ready)
    } catch {
      // 等不到也往下读。
    }
    const llm = safely(() => this.#options.getLlm())
    const listed = safely(() => llm?.listProviders?.())
    if (isAborted(signal) || llm === undefined || !Array.isArray(listed)) return null
    const reported = new Set<string>()
    const providers = listed.flatMap((item: unknown) => {
      const id = idOf(item)
      return id === null ? [] : [{ id, name: nameOf(item, id) }]
    })
    const results = await Promise.all(providers.map(async ({ id, name }): Promise<[string, Entry[] | null]> => {
      try {
        return [id, await this.#readProvider(llm, id, name, signal)]
      } catch (error) {
        const info = errorFromThrown(error)
        reported.add(`provider ${id} not listed [${info.detail ?? info.code}]`)
        return [id, this.#providers.get(id) ?? null]
      }
    }))
    if (isAborted(signal)) return null
    // 已经不在的厂商一起忘掉。
    this.#providers = new Map(results.flatMap(([id, entries]) => entries === null ? [] : [[id, entries]]))
    const entries = results.flatMap(([, list]) => list ?? [])
    if (entries.length > MODEL_OPTIONS_MAX) reported.add(`more than ${MODEL_OPTIONS_MAX} models, the rest are not offered`)
    for (const problem of reported) if (!this.#reported.has(problem)) this.#options.logger.warn('daybook models: %s', problem)
    this.#reported = reported
    return { entries: entries.slice(0, MODEL_OPTIONS_MAX), unread: results.flatMap(([id, list]) => list === null ? [id] : []) }
  }

  async #readProvider(llm: GenLlm, provider: string, providerName: string, signal: AbortSignal): Promise<Entry[]> {
    const models = await this.#within(CATALOG_LIST_TIMEOUT_MS, signal, () => llm.listModels?.(provider))
    if (!Array.isArray(models)) throw new DaybookError('daybook/llm/failed', 'INVALID_CATALOG')
    // 超出总数上限的反正不列，不用再逐个去问。
    const wanted = models.flatMap((item: unknown) => {
      const model = idOf(item)
      return model === null ? [] : [{ model, name: nameOf(item, model) }]
    }).slice(0, MODEL_OPTIONS_MAX + 1)
    // 到点或作废之后，还没问的不再问。
    const late = new AbortController()
    const known = new Map<string, ModelReasoning>()
    const rest = wanted.map(item => item.model)
    const work = async (): Promise<void> => {
      for (let model = rest.shift(); model !== undefined && !late.signal.aborted; model = rest.shift()) {
        try {
          const reasoning = reasoningOf(await llm.resolveModelInfo?.(provider, model, late.signal))
          if (reasoning !== null) known.set(model, reasoning)
        } catch {
          // 一个问不到只影响它自己的档位。
        }
      }
    }
    try {
      await this.#within(CATALOG_EFFORTS_TIMEOUT_MS, signal, () => Promise.all(Array.from({ length: EFFORTS_CONCURRENCY }, work)))
    } catch {
      // 超时：问到几个算几个。
    } finally {
      late.abort()
    }
    const before = this.#providers.get(provider)
    return wanted.map(({ model, name }) => ({
      provider,
      providerName,
      model,
      name,
      reasoning: known.get(model) ?? before?.find(entry => entry.model === model)?.reasoning ?? null,
    }))
  }

  /** 最多等 ms 毫秒。不依赖适配器理会中止：到点或作废时直接以拒绝结束。 */
  async #within<T>(ms: number, signal: AbortSignal, task: () => Promise<T> | undefined): Promise<T | undefined> {
    let timer: unknown
    let stop = (): void => {}
    try {
      return await Promise.race([
        Promise.resolve(task()),
        new Promise<never>((_resolve, reject) => {
          stop = () => {
            reject(new DaybookError('daybook/llm/cancelled'))
          }
          signal.addEventListener('abort', stop, { once: true })
          timer = this.#timers.setTimeout(() => {
            reject(new DaybookError('daybook/llm/timeout'))
          }, ms)
        }),
      ])
    } finally {
      this.#timers.clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }

  /** 按现在的默认模型和读到的清单重拼一份；和上次不一样才换掉、通知。 */
  #publish(): boolean {
    const selection = readSelection(safely(() => this.#options.getDefaultModel()))
    const next: ModelCatalog = {
      options: this.#entries?.map(({ provider, providerName, model, name, reasoning }): ModelOption => (
        { provider, providerName, model, name, efforts: reasoning?.efforts ?? [] }
      )) ?? null,
      fallback: selection === null || !isId(selection.provider) || !isId(selection.model)
        ? null
        : { provider: selection.provider, model: selection.model },
      ...(this.#entries === null || this.#unread.length === 0 ? {} : { unread: this.#unread }),
    }
    if (JSON.stringify(next) === JSON.stringify(this.#catalog)) return false
    this.#catalog = next
    for (const listener of [...this.#listeners]) {
      try {
        listener()
      } catch {
        // 监听者出错不影响清单。
      }
    }
    return true
  }
}

/** 每次 await 之后都要看一眼。写成函数，TypeScript 才不会沿用等之前的判断。 */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
