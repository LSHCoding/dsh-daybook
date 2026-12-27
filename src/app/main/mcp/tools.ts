// MCP 工具注册表（V0.1.4 design-spec 3、7）：汇总读、写、复盘规划三组工具，按可见范围放行，统一包结果、转错误、记调用日志。
// - 结果：工具返回的 JSON 值包进 <daybook_result>（shared/materials.ts 的 wrapToolResult，和 dsh 侧工具同一种包法）放在一个 text 块里，
//   不用 structuredContent；
// - 业务失败：DaybookError 转成 isError，文字是错误文案加错误码（参数不合格再带一句给模型的英文提示）；
//   未知异常记为 daybook/internal，文字里不带 message（message 可能引用内容）；
// - 档位：tools/list 始终列出全部工具，档位不够的工具调用时返回 isError 和一句让用户改设置的话；
// - 调用日志 `mcp.call { agent, tool, ms, ok, code }`：不记参数和结果。
// McpTool、McpToolContext 的定义在 tool-kit.ts（避免和 tools-*.ts 循环引用），这里重新导出。

import { DaybookError, type ErrorInfo } from '../../../shared/errors.ts'
import type { Locale } from '../../../shared/i18n/index.ts'
import { errorMessage } from '../../../shared/i18n/errors.ts'
import { BUILTIN_AGENT, type McpCaller } from '../../../shared/mcp.ts'
import { wrapToolResult } from '../../../shared/materials.ts'
import type { McpPrefs } from '../../../shared/types.ts'
import { errorCode, type CompanionLogger } from '../logger.ts'
import type { McpToolDescriptor } from './protocol.ts'
import type { McpTool, McpToolContext, McpToolResult } from './tool-kit.ts'
import { GEN_TOOLS } from './tools-gen.ts'
import { checkPreviewTool, talkPreviewTool } from './tools-preview.ts'
import { READ_TOOLS } from './tools-read.ts'
import { WRITE_TOOLS } from './tools-write.ts'

export type { McpTool, McpToolContext, McpToolResult, McpTier, McpServices, McpToolAnnotations, McpInputSchema } from './tool-kit.ts'

/** 给外部 Agent 的全部工具：读、核对、写、复盘规划的顺序。 */
export const MCP_TOOLS: readonly McpTool[] = [...READ_TOOLS, checkPreviewTool, ...WRITE_TOOLS, ...GEN_TOOLS]

/** 给内置 Agent 的：只有读工具和 daybook_preview。写工具、复盘规划不在里面，硬叫按未知工具回（红线 3）。 */
export const BUILTIN_TOOLS: readonly McpTool[] = [...READ_TOOLS, talkPreviewTool]

/** tools/list 的内容：不带 tier 和 call。 */
export function listTools(tools: readonly McpTool[] = MCP_TOOLS): McpToolDescriptor[] {
  return tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
  }))
}

export interface RunToolDeps {
  agent: McpCaller
  logger: CompanionLogger
  /** 调用时的偏好（可见范围）。 */
  prefs: () => McpPrefs
  locale: () => Locale
  /** 现建这次调用的环境；数据库不可用等情况下抛 DaybookError。 */
  context: () => McpToolContext
}

const TIER_REQUIRED: Record<Locale, string> = {
  zh: '这个工具需要把 daybook 设置里的「Agent 能看到的内容」设为「全部内容」。请用户在 daybook 设置的「外部 Agent（MCP）」里改好之后再试。',
  en: 'This tool requires "What agents can see" to be set to "Everything" in daybook. Ask the user to change it in daybook Settings > External agents (MCP), then retry.',
}

/** 内置 Agent 的范围是另一项设置，也没有「外部 Agent」那一节可去。 */
const TIER_REQUIRED_BUILTIN: Record<Locale, string> = {
  zh: '用户在 daybook 设置里没有让你看想法和说明的正文，这个工具现在用不了。用别的工具能答就答，不能就直说看不到。',
  en: 'The user has not let you see note text and descriptions in daybook settings, so this tool is not available. Answer with the other tools, or say that you cannot see it.',
}

function textResult(text: string, isError: boolean): McpToolResult {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

/** 错误文案加错误码；参数不合格时再带 detail 里那句英文（它不含用户内容，见 tool-kit.ts 的 invalid）。 */
function errorText(locale: Locale, info: ErrorInfo): string {
  const message = errorMessage(locale, { code: info.code })
  const hint = info.code === 'daybook/invalid-params' && info.detail !== undefined ? ` ${info.detail}` : ''
  return `${message} (${info.code})${hint}`
}

/**
 * 执行一次 tools/call。工具名不存在时返回 null（协议层回 -32602）。
 * 同步工具和异步工具都接受；这个函数不抛错。
 */
export async function runTool(
  tools: readonly McpTool[],
  name: string,
  args: Record<string, unknown>,
  deps: RunToolDeps,
): Promise<McpToolResult | null> {
  const tool = tools.find(item => item.name === name)
  if (tool === undefined) return null
  const started = performance.now()
  const locale = deps.locale()
  let result: McpToolResult
  let code: string | null = null
  if (tool.tier === 'full' && deps.prefs().visibility !== 'full') {
    code = 'tier-required'
    result = textResult((deps.agent === BUILTIN_AGENT ? TIER_REQUIRED_BUILTIN : TIER_REQUIRED)[locale], true)
  } else {
    try {
      const value = await tool.call(args, deps.context())
      result = textResult(wrapToolResult(value, locale, tool.resultNote?.[locale]), false)
    } catch (error) {
      if (error instanceof DaybookError) {
        code = error.code
        result = textResult(errorText(locale, { code: error.code, ...(error.detail === undefined ? {} : { detail: error.detail }) }), true)
      } else {
        code = 'daybook/internal'
        // 未知异常：只记类别（errorCode 不含 message），结果里只有通用文案
        deps.logger.error('mcp.tool-failed', { tool: tool.name, error: errorCode(error) })
        result = textResult(errorText(locale, { code: 'daybook/internal' }), true)
      }
    }
  }
  // count：批量写入这一次带了几条（只记数字，不记内容）；没有 items 数组的工具不记
  const count = Array.isArray(args.items) ? args.items.length : undefined
  deps.logger.info('mcp.call', { agent: deps.agent, tool: tool.name, ms: Math.round(performance.now() - started), ok: result.isError !== true, code, ...(count === undefined ? {} : { count }) })
  return result
}
