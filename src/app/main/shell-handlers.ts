// 主进程外壳负责的渲染进程方法（design-spec 8.2）：快速记录小窗、偏好、应用状态与 dsh、主窗口的页面上下文、数据目录。
// 领域服务（projects、tasks、blocks、sessions、entries、search）由 domain/ 提供，两份表在 companion.ts 里合并。
// 每个处理函数先校验参数（不合格抛 daybook/invalid-params，detail 只有字段路径），再调主程序（ShellContext）。
// 还没实现的部分（行动建议、生成任务）先给出空结果：proposals.count 为 0、gen.jobs 为空，后面的切片接上真实实现。

import type { AppResult, DataInfo, OpenDshResult, PartialAppHandlers } from '../../shared/app-api.ts'
import type { RulesInfo } from '../../shared/talk.ts'
import type { AppStatus, ModelPick, ModelUse, Prefs, UiContext } from '../../shared/types.ts'
import { v } from '../../shared/validate.ts'
import type { CaptureService } from './capture.ts'
import { ensure, ensureEmpty, idOf } from './domain/params.ts'
import { MODEL_PICK } from './prefs.ts'
import type { RulesStore } from './rules.ts'

export interface ShellContext {
  capture: CaptureService
  captureDraftFlushed(): void
  /** 主窗口回执：退出前的补存写完了（ui.flushEdits → ui.editsFlushed）。 */
  mainEditsFlushed(): void
  prefs(): Prefs
  /** 设置页的修改：校验、落盘，并让快捷键、开机自启、外观立即生效（S-01、S-02、S-03）。 */
  updatePrefs(patch: unknown): AppResult<'prefs.update'>
  status(): AppStatus
  /** 当前发送目标能选的模型和已经选的；没有在线的发送目标时拒绝。 */
  listModels(): AppResult<'models.list'>
  pickModel(use: ModelUse, pick: ModelPick): void
  selectHost(hostId: string): void
  openDsh(target: 'app' | 'plugin-page'): Promise<OpenDshResult>
  restart(): void
  quit(): void
  setUiContext(context: UiContext, page: unknown): void
  dataInfo(): DataInfo
  openFolder(which: 'data' | 'launcher' | 'backups'): Promise<void>
  rules: Pick<RulesStore, 'info' | 'read' | 'reset'>
  /** 打开系统的选文件夹窗口换规则文件夹；取消时返回原来的。 */
  pickRulesFolder(): Promise<RulesInfo>
  useDefaultRules(): RulesInfo
  openRules(): Promise<void>
}

const PREFS_UPDATE = v.object({ patch: v.any() })
const SELECT_HOST = v.object({ hostId: v.string({ min: 1, max: 200 }) })
const MODELS_PICK = v.object({ use: v.literal('talk', 'gen'), pick: MODEL_PICK })
const OPEN_DSH = v.object({ target: v.literal('app', 'plugin-page') })
const UI_CONTEXT = v.object({
  context: v.nullable(v.union('kind', {
    task: v.object({ kind: v.literal('task'), id: idOf('task') }),
    project: v.object({ kind: v.literal('project'), id: idOf('project') }),
  })),
  page: v.any(),
})
const OPEN_FOLDER = v.object({ which: v.literal('data', 'launcher', 'backups') })
const RULES_READ = v.object({ file: v.string({ min: 1, max: 4096 }) })
const RULES_RESET = v.object({ files: v.array(v.string({ min: 1, max: 4096 }), { max: 100 }) })

export function createShellHandlers(ctx: ShellContext): PartialAppHandlers {
  return {
    'capture.state': params => ctx.capture.state(params),
    'capture.saveDraft': params => ctx.capture.saveDraft(params),
    'capture.draftFlushed': (params) => {
      ensureEmpty(params)
      ctx.captureDraftFlushed()
      return {}
    },
    'capture.save': params => ctx.capture.save(params),
    'capture.targets': params => ctx.capture.targets(params),
    'prefs.get': (params) => {
      ensureEmpty(params)
      return ctx.prefs()
    },
    'prefs.update': (params) => {
      ensure(PREFS_UPDATE, params)
      return ctx.updatePrefs(params.patch)
    },
    'prefs.ackAiNotice': (params) => {
      ensureEmpty(params)
      // 只有小窗里和 Agent 说话用它。Agent 的说明讲得更宽，看过就不用再看复盘、规划那份
      ctx.updatePrefs({ aiNoticeAcknowledged: true, agentNoticeAcknowledged: true })
      return {}
    },
    'app.status': (params) => {
      ensureEmpty(params)
      return ctx.status()
    },
    'app.selectHost': (params) => {
      ensure(SELECT_HOST, params)
      ctx.selectHost(params.hostId)
      return {}
    },
    'models.list': (params) => {
      ensureEmpty(params)
      return ctx.listModels()
    },
    'models.pick': (params) => {
      ensure(MODELS_PICK, params)
      ctx.pickModel(params.use, params.pick)
      return {}
    },
    'app.openDsh': (params) => {
      ensure(OPEN_DSH, params)
      return ctx.openDsh(params.target)
    },
    'app.restart': (params) => {
      ensureEmpty(params)
      ctx.restart()
      return {}
    },
    'app.quit': (params) => {
      ensureEmpty(params)
      ctx.quit()
      return {}
    },
    'ui.editsFlushed': (params) => {
      ensureEmpty(params)
      ctx.mainEditsFlushed()
      return {}
    },
    'ui.context': (params) => {
      ensure(UI_CONTEXT, params)
      // 页面偏好有自己的校验。偏好存不下长搜索词时，快速记录的实时归属照常更新。
      ctx.setUiContext(params.context === null ? null : { ...params.context }, params.page)
      return {}
    },
    'data.info': (params) => {
      ensureEmpty(params)
      return ctx.dataInfo()
    },
    'data.openFolder': async (params) => {
      ensure(OPEN_FOLDER, params)
      await ctx.openFolder(params.which)
      return {}
    },
    'rules.info': (params) => {
      ensureEmpty(params)
      return ctx.rules.info()
    },
    'rules.read': (params) => {
      ensure(RULES_READ, params)
      return ctx.rules.read(params.file)
    },
    'rules.pick': (params) => {
      ensureEmpty(params)
      return ctx.pickRulesFolder()
    },
    'rules.useDefault': (params) => {
      ensureEmpty(params)
      return ctx.useDefaultRules()
    },
    'rules.reset': (params) => {
      ensure(RULES_RESET, params)
      return ctx.rules.reset(params.files)
    },
    'rules.open': async (params) => {
      ensureEmpty(params)
      await ctx.openRules()
      return {}
    },
    'proposals.count': (params) => {
      ensureEmpty(params)
      return { pending: 0 }
    },
    'gen.jobs': (params) => {
      ensureEmpty(params)
      return []
    },
  }
}
