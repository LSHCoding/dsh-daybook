// AI 链路的领域服务组装（design-spec 8.1 的 materials、conversations、proposals 与 Host 工具）：同一个库、同一个领域环境，
// 和路径 A 的服务共用一条写入路径（建议确认时调 tasks.create、blocks.create、entries.create）。
// 只依赖 Node，单测直接在临时库上组装；Host 的能力（开对话、打开 dsh）经 CoachPort、DshPort 注入。

import type { Locale } from '../../../../shared/i18n/index.ts'
import type { ProposalOrigin } from '../../../../shared/types.ts'
import { aiToolService } from '../ai-tools.ts'
import type { DomainContext } from '../context.ts'
import { conversationService, type CoachPort, type DshPort } from '../conversations.ts'
import type { DomainServices } from '../index.ts'
import { materialService } from '../materials.ts'
import { proposalService } from '../proposals.ts'

export interface AiDomainDeps {
  ctx: DomainContext
  services: DomainServices
  /** 小程序当前的界面语言（范围标签、给模型的说明）。 */
  locale: () => Locale
  /** 选定 Host 推来的材料预算（AppStatus.materialBudget）。 */
  budget: () => number
  coach: CoachPort
  dsh: DshPort
  /** 从 dsh 会话来的新建议（主窗口的提示），提交之后调用。 */
  onProposalsArrived?: (count: number, origin: ProposalOrigin) => void
  /** 待确认的数量可能变了（菜单栏、AppStatus），提交之后调用。 */
  onProposalsChanged?: () => void
}

export function createAiDomain(deps: AiDomainDeps) {
  const { ctx, services, locale } = deps
  const materials = materialService({ ctx, sessions: services.sessions, locale, budget: deps.budget })
  const proposals = proposalService({
    ctx,
    services,
    locale,
    ...(deps.onProposalsArrived === undefined ? {} : { onArrived: deps.onProposalsArrived }),
    ...(deps.onProposalsChanged === undefined ? {} : { onChanged: deps.onProposalsChanged }),
  })
  const conversations = conversationService({ ctx, materials, proposals, locale, coach: deps.coach, dsh: deps.dsh })
  const tools = aiToolService({ ctx, sessions: services.sessions, materials, conversations, proposals, locale })
  return { materials, proposals, conversations, tools }
}

export type AiDomain = ReturnType<typeof createAiDomain>
