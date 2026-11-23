// 复盘与规划的领域服务组装（design-spec 8.1 的 reviews、plans 与生成任务）：同一个库、同一个领域环境，
// 材料收集和行动建议用 AI 链路的同一套服务（materials.ts、proposals.ts），建议确认时调路径 A 的 tasks.create、blocks.create、entries.create。
// 只依赖 Node，单测直接在临时库上组装；Host 的能力（生成）在 GenerationJobs 里经 GenPort 注入，保存对话框经 chooseSavePath 注入。
// 生成任务（GenerationJobs）不随库重建：它由主进程持有，数据库被恢复、重新打开之后在途的任务照样结束（结果写不进新库时以失败告终）。

import type { Locale } from '../../../../shared/i18n/index.ts'
import type { DomainContext } from '../context.ts'
import type { GenerationJobs } from '../gen-jobs.ts'
import type { DomainServices } from '../index.ts'
import { materialService } from '../materials.ts'
import { planService } from '../plans.ts'
import { proposalService } from '../proposals.ts'
import { reviewService, type MarkdownSaveRequest } from '../reviews.ts'

export interface GenDomainDeps {
  ctx: DomainContext
  services: DomainServices
  jobs: GenerationJobs
  /** 小程序当前的界面语言（提示词、范围标签、导出）。 */
  locale: () => Locale
  /** 选定 Host 推来的材料预算（AppStatus.materialBudget）。 */
  budget: () => number
  /** 系统保存对话框：导出 Markdown 存到哪里，取消时为 null。 */
  chooseSavePath: (request: MarkdownSaveRequest) => Promise<string | null>
  /** 待确认的数量可能变了（复盘的下一步生成了建议、规划确认了建议）：AppStatus、菜单栏。 */
  onProposalsChanged?: () => void
}

export function createGenDomain(deps: GenDomainDeps) {
  const { ctx, services, locale, jobs } = deps
  const materials = materialService({ ctx, sessions: services.sessions, locale, budget: deps.budget })
  const proposals = proposalService({
    ctx,
    services,
    locale,
    ...(deps.onProposalsChanged === undefined ? {} : { onChanged: deps.onProposalsChanged }),
  })
  const reviews = reviewService({ ctx, materials, proposals, jobs, locale, chooseSavePath: deps.chooseSavePath })
  const plans = planService({ ctx, services, materials, proposals, jobs, locale })
  return { materials, proposals, reviews, plans }
}

export type GenDomain = ReturnType<typeof createGenDomain>
