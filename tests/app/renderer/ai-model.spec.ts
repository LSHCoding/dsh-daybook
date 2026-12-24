// 路径 B 界面的纯逻辑：AI 入口的可用性（design-spec 6、10.11）、材料预览的勾选与预算状态（10.1、10.2）、
// 行动建议能否确认、确认请求带什么、确认清单的顺序与汇总（10.6、10.9）。

import { describe, expect, it } from 'vitest'
import { aiAvailability, noHostText, tokenText } from '../../../src/app/renderer/ai.ts'
import { tUi, type UiKey } from '../../../src/shared/i18n/ui.ts'
import {
  budgetAllowsSending, budgetState, EMPTY_SELECTION, entrySourceCounts, itemState, missedNoProjectActivity, onlyProjectIntent,
  withExclusion, withTypeExcluded,
} from '../../../src/app/renderer/main/ai/preview-model.ts'
import {
  acceptsOverlap, canConfirm, chunks, confirmBatches, confirmBlockers, confirmItem, overlapDecision, overlapsOf, planConfirmation,
  prepareConfirmation, summarizeOutcomes,
} from '../../../src/app/renderer/main/proposals/proposal-model.ts'
import { conversationState, startedBy, type CoachStart } from '../../../src/app/renderer/main/ai/conversation-state.ts'
import type { ProposalView } from '../../../src/shared/types.ts'
import { at, block, calendarBlock, status } from './fixtures.ts'
import {
  blockProposal, conversationSummary, ENTRY_1, ENTRY_2, entryProposal, fid, host, item, onlineStatus, preview, PROJECT_ID, TASK_ID,
  taskProposal, view,
} from './ai-fixtures.ts'

describe('AI 入口的可用性（design-spec 6、10.11）', () => {
  it('没有已认证的 Host：dsh 没有运行，带上连接状态和原因', () => {
    expect(aiAvailability(null)).toEqual({ kind: 'no-host', connection: 'offline', error: null })
    const failing = status({ connection: 'error', connectionError: { code: 'daybook/channel/proof-mismatch' } })
    expect(aiAvailability(failing)).toEqual({ kind: 'no-host', connection: 'error', error: { code: 'daybook/channel/proof-mismatch' } })
  })

  it('选定的 Host 在线：有模型可以发送，没有模型时说明', () => {
    expect(aiAvailability(onlineStatus())).toEqual({ kind: 'ready', host: host() })
    const noModel = onlineStatus({ hosts: [host({ modelAvailable: false, modelName: null })] })
    expect(aiAvailability(noModel).kind).toBe('no-model')
  })

  it('选定的 profile 不在线、别的在线：提示并列出可以切换的，不自动换用', () => {
    const other = host({ id: 'host-work', profile: 'work' })
    const result = aiAvailability(onlineStatus({ hosts: [other], activeHostId: null, preferredProfile: 'web' }))
    expect(result).toEqual({ kind: 'target-offline', profile: 'web', hosts: [other] })
  })

  it('没有已认证的 Host 时按连接状态说明：正在连接、连接异常带原因、dsh 没有运行', () => {
    const t = (key: UiKey, vars?: Readonly<Record<string, string | number>>): string => tUi('zh', key, vars)
    expect(noHostText(t, 'zh', 'connecting', null)).toBe('正在连接 dsh，请稍后再试')
    expect(noHostText(t, 'zh', 'error', { code: 'daybook/channel/protocol-mismatch' })).toMatch(/^与 dsh 的连接异常：/)
    expect(noHostText(t, 'zh', 'offline', null)).toBe('dsh 没有运行')
  })

  it('估算的 token 数按千分位写全，不缩写成 24k', () => {
    expect(tokenText(24010)).toBe('24,010')
    expect(tokenText(3211.6)).toBe('3,212')
    expect(tokenText(-5)).toBe('0')
  })
})

describe('材料预览的勾选与预算（X-01、AT-14、AT-15）', () => {
  it('条目状态：整类排除优先；面板里排除的可以勾回；主进程报告的连带、记住的排除不能单独勾回', () => {
    const entry = item('entry', ENTRY_1, '11-11 10:42')
    const cascaded = item('entry', ENTRY_2, '11-11 11:30', { excluded: true })
    const selection = withExclusion(EMPTY_SELECTION, ENTRY_1, true)
    expect(itemState(entry, 'entry', selection)).toBe('excluded')
    expect(itemState(entry, 'entry', EMPTY_SELECTION)).toBe('included')
    expect(itemState(cascaded, 'entry', EMPTY_SELECTION)).toBe('excluded-other')
    expect(itemState(entry, 'entry', withTypeExcluded(selection, 'entry', true))).toBe('excluded-type')
    // 显示的预览是按「排除了这条」（或整类排除）读出来的，现在勾回了、新预览还没到或没读到：按会发送显示，不锁住。
    expect(itemState(cascaded, 'entry', EMPTY_SELECTION, withExclusion(EMPTY_SELECTION, ENTRY_2, true))).toBe('included')
    expect(itemState(cascaded, 'entry', EMPTY_SELECTION, withTypeExcluded(EMPTY_SELECTION, 'entry', true))).toBe('included')
    expect(itemState(cascaded, 'entry', EMPTY_SELECTION, withExclusion(EMPTY_SELECTION, ENTRY_1, true))).toBe('excluded-other')
    // 重复设同一个值不产生新对象。
    expect(withExclusion(selection, ENTRY_1, true)).toBe(selection)
    expect(withExclusion(selection, ENTRY_1, false).exclusions).toEqual([])
  })

  it('连带排除的提示写明整类排除任务时的恢复办法：勾回「任务」这一组（zh、en）', () => {
    expect(tUi('zh', 'preview.excludedOtherHint')).toContain('勾回「任务」这一类')
    expect(tUi('en', 'preview.excludedOtherHint')).toContain('tick the "Tasks" group again')
  })

  it('预算状态：超限不能直接发送；选了截取且截取后不超才能发送；截取也不够时只能缩小范围', () => {
    const over = preview({ overBudget: true, budget: { limit: 24000, estimated: 30000 } })
    expect(budgetState(preview(), EMPTY_SELECTION)).toBe('ok')
    expect(budgetState(over, EMPTY_SELECTION)).toBe('over')
    const truncated = preview({ overBudget: true, budget: { limit: 24000, estimated: 23000 } })
    expect(budgetState(truncated, { ...EMPTY_SELECTION, truncate: true })).toBe('truncated')
    expect(budgetState(over, { ...EMPTY_SELECTION, truncate: true })).toBe('base-over')
    expect(budgetAllowsSending('ok')).toBe(true)
    expect(budgetAllowsSending('truncated')).toBe(true)
    expect(budgetAllowsSending('over')).toBe(false)
    expect(budgetAllowsSending('base-over')).toBe(false)
  })

  it('记录按来源类型计数，只数会发送的', () => {
    const entries = preview().groups.find(group => group.type === 'entry')?.items ?? []
    expect(entrySourceCounts(entries, EMPTY_SELECTION)).toEqual([{ kind: 'user', count: 2 }, { kind: 'ai_conversation', count: 1 }])
    expect(entrySourceCounts(entries, withExclusion(EMPTY_SELECTION, ENTRY_2, true))).toEqual([{ kind: 'user', count: 2 }])
  })

  it('新项目只有项目意图', () => {
    const intentOnly = preview({ groups: [{ type: 'project', items: [item('project', PROJECT_ID, '方案验证')] }, { type: 'task', items: [] }] })
    expect(onlyProjectIntent(intentOnly)).toBe(true)
    expect(onlyProjectIntent(preview())).toBe(false)
  })

  it('无项目任务的活动：有数量才提示；没有这个字段（已勾选、别的范围）或全是 0 时不提示', () => {
    expect(missedNoProjectActivity(preview())).toBeNull()
    expect(missedNoProjectActivity(preview({ noProjectActivity: { blocks: 0, sessions: 0, entries: 0 } }))).toBeNull()
    const counts = [{ blocks: 2, sessions: 0, entries: 0 }, { blocks: 0, sessions: 1, entries: 0 }, { blocks: 0, sessions: 0, entries: 3 }]
    for (const activity of counts) expect(missedNoProjectActivity(preview({ noProjectActivity: activity }))).toEqual(activity)
  })
})

describe('行动建议的确认（P-03、AT-16、design-spec 10.9）', () => {
  const invalid = view(taskProposal('跑 30 分钟对照'), { flags: ['invalid-sources'], invalidSourceIds: [fid('ent', 9)] })

  it('来源无效时不能确认，选了「去掉无效来源」后可以，确认请求带上这个选择', () => {
    expect(confirmBlockers(invalid)).toEqual(['invalid-sources'])
    expect(canConfirm(invalid, { removeInvalid: true })).toBe(true)
    expect(confirmItem(invalid, { removeInvalid: true })).toEqual({ id: invalid.proposal.id, removeInvalidSources: true })
  })

  it('无范围来源：记录要选归属，任务要选项目（null 是明确选了「无项目」）；时间块不用补选', () => {
    const entry = view(entryProposal('先定标准再实现'), { flags: ['no-scope'] })
    const task = view(taskProposal('跑对照'), { flags: ['no-scope'] })
    const block = view(blockProposal(fid('tsk', 7)), { flags: ['no-scope'] })
    expect(confirmBlockers(entry)).toEqual(['no-scope'])
    expect(confirmBlockers(task, { projectId: null })).toEqual([])
    expect(confirmBlockers(block)).toEqual([])
    const target = { target: { kind: 'inbox' as const }, label: '收件箱' }
    expect(confirmItem(entry, { target })).toEqual({ id: entry.proposal.id, target: { kind: 'inbox' } })
    expect(confirmItem(task, { projectId: null })).toEqual({ id: task.proposal.id, projectId: null })
  })

  it('时间已过去：对话来的不挡确认，规划、复盘来的要编辑（V0.1.7 需求 5）；别的问题照样挡', () => {
    const past = (origin: 'conversation' | 'plan' | 'review') => view(blockProposal(fid('tsk', 7), { origin }), { flags: ['in-past'] })
    expect(confirmBlockers(past('conversation'))).toEqual([])
    expect(canConfirm(past('conversation'))).toBe(true)
    expect(confirmBlockers(past('plan'))).toEqual(['in-past'])
    expect(confirmBlockers(past('review'))).toEqual(['in-past'])
    expect(confirmBlockers({ ...past('conversation'), flags: ['target-changed', 'in-past'] })).toEqual(['target-changed'])
  })

  it('目标已变化要编辑后才能确认；需要决定不挡（确认那一刻由主进程再判），选了仍然创建才带上', () => {
    const changed = view(blockProposal(null), { flags: ['target-changed', 'needs-decision'] })
    expect(confirmBlockers(changed)).toEqual(['target-changed'])
    const meeting = calendarBlock(block({ kind: 'routine', title: '周会' }))
    const overlap = view(blockProposal(fid('tsk', 7)), { flags: ['needs-decision'], overlaps: [meeting] })
    expect(confirmBlockers(overlap)).toEqual([])
    const overlaps = overlapsOf(overlap, null)
    expect(confirmItem(overlap, {}, overlaps)).toEqual({ id: overlap.proposal.id })
    const accepted = overlapDecision(overlaps ?? [], true)
    expect(confirmItem(overlap, accepted, overlaps)).toEqual({ id: overlap.proposal.id, acceptOverlap: true })
    expect(confirmItem(overlap, overlapDecision(overlaps ?? [], false), overlaps)).toEqual({ id: overlap.proposal.id })
    // 已处理的建议没有可确认的问题，也不能确认。
    const done = view(taskProposal('x', { status: 'created' }))
    expect(confirmBlockers(done)).toEqual([])
    expect(canConfirm(done)).toBe(false)
  })

  it('重叠以刷新后的列表为准，列表没标时才用上次确认结果里的；「仍然创建」只对勾选时列出的重叠块算数（AT-22）', () => {
    const meeting = calendarBlock(block({ kind: 'routine', title: '周会' }))
    const review = calendarBlock(block({ kind: 'routine', title: '评审' }))
    const flagged = view(blockProposal(fid('tsk', 7)), { flags: ['needs-decision'], overlaps: [meeting] })
    const failure = { error: { code: 'daybook/proposal/needs-decision' }, overlaps: [review] }
    expect(overlapsOf(flagged, failure)).toEqual([meeting])
    const plain = view(blockProposal(fid('tsk', 7)))
    expect(overlapsOf(plain, failure)).toEqual([review])
    expect(overlapsOf(plain, { error: { code: 'daybook/proposal/needs-decision' } })).toEqual([])
    expect(overlapsOf(plain, { error: { code: 'daybook/proposal/target-changed' } })).toBeNull()
    expect(overlapsOf(plain, null)).toBeNull()
    // 勾的时候只和周会重叠；之后又和评审重叠（同一页先确认了别的建议），这次勾选不再算数，请求里不带 acceptOverlap。
    const decision = overlapDecision([meeting], true)
    expect(acceptsOverlap(decision, [meeting])).toBe(true)
    expect(acceptsOverlap(decision, [meeting, review])).toBe(false)
    expect(confirmItem(flagged, decision, [meeting, review])).toEqual({ id: flagged.proposal.id })
    expect(acceptsOverlap(decision, null)).toBe(false)
    expect(acceptsOverlap({}, [meeting])).toBe(false)
  })

  it('确认清单：被时间块依赖的新任务排在最前，没勾也一起列出并标明；同一个任务只列一次', () => {
    const task = view(taskProposal('跑 30 分钟对照'))
    const block = view(blockProposal(null, { dependsOn: task.proposal.id }))
    const second = view(blockProposal(null, { dependsOn: task.proposal.id }))
    const pending = new Map<string, ProposalView>([task, block, second].map(value => [value.proposal.id, value]))
    const plan = planConfirmation([block, second], pending)
    expect(plan.map(entry => [entry.view.proposal.id, entry.pulledIn])).toEqual([
      [task.proposal.id, true], [block.proposal.id, false], [second.proposal.id, false],
    ])
    expect(planConfirmation([task, block], pending).map(entry => entry.pulledIn)).toEqual([false, false])
  })

  it('分批确认：每批不超过上限，时间块和它依赖的新任务总在同一批（审查 #29）；拒绝按上限切块', () => {
    const x = view(taskProposal('甲'))
    const y = view(taskProposal('乙'))
    const task = view(taskProposal('跑对照'))
    const z = view(taskProposal('丙'))
    const block = view(blockProposal(null, { dependsOn: task.proposal.id }))
    const plan = [x, y, task, z, block].map(value => ({ view: value, pulledIn: value === task }))
    const ids = (batches: ReturnType<typeof confirmBatches>): string[][] => batches.map(batch => batch.map(entry => entry.view.proposal.id))
    expect(ids(confirmBatches(plan, 3))).toEqual([
      [x.proposal.id, y.proposal.id], [task.proposal.id, block.proposal.id, z.proposal.id],
    ])
    expect(ids(confirmBatches(plan, 500))).toEqual([[x.proposal.id, y.proposal.id, task.proposal.id, block.proposal.id, z.proposal.id]])
    expect(confirmBatches([], 500)).toEqual([])
    expect(chunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })

  it('还有问题的不发出：自己有问题，或依赖的新任务有问题（任务建不了，块也建不了）', () => {
    const task = view(taskProposal('跑对照'), { flags: ['no-scope'] })
    const block = view(blockProposal(null, { dependsOn: task.proposal.id }))
    const ok = view(entryProposal('先定标准'))
    const pending = new Map<string, ProposalView>([task, block, ok].map(value => [value.proposal.id, value]))
    const prepared = prepareConfirmation([block, ok, invalid], pending, {})
    expect(prepared.items.map(entry => entry.view.proposal.id)).toEqual([ok.proposal.id])
    expect(prepared.skipped.map(entry => [entry.view.proposal.id, entry.blockers])).toEqual([
      [block.proposal.id, ['no-scope']], [invalid.proposal.id, ['invalid-sources']],
    ])
    // 给任务选了项目以后，块和它依赖的任务一起发出，任务在前。
    const decided = prepareConfirmation([block], pending, { [task.proposal.id]: { projectId: PROJECT_ID } })
    expect(decided.items.map(entry => entry.view.proposal.id)).toEqual([task.proposal.id, block.proposal.id])
  })

  it('汇总：失败的和没发出的都算未创建，不报全部完成', () => {
    const outcomes = [
      { id: 'a', ok: true as const, result: [{ type: 'task' as const, id: fid('tsk', 3) }], alreadyDone: false },
      { id: 'b', ok: false as const, error: { code: 'daybook/proposal/needs-decision' } },
    ]
    expect(summarizeOutcomes(outcomes)).toEqual({ created: 1, notCreated: 1 })
    expect(summarizeOutcomes(outcomes, 2)).toEqual({ created: 1, notCreated: 3 })
  })
})

describe('对话记录的状态（design-spec 10.3 第 7 步）', () => {
  it('starting 的记录只有这个窗口在途的请求建的才算「正在开」：范围相同、开始时间不早于请求发出的时刻', () => {
    const sentAt = at('2026-11-11', '10:00')
    const start: CoachStart = { seq: 1, scope: { kind: 'task', taskId: TASK_ID }, sentAt }
    const fresh = conversationSummary({ status: 'starting', startedAt: sentAt })
    expect(conversationState(fresh, [start])).toBe('starting')
    expect(conversationState(fresh, [])).toBe('failed')
    // 之前没开成、留下来的那条：另开一段时仍是「没开成」。
    expect(conversationState(conversationSummary({ status: 'starting', startedAt: sentAt - 60_000 }), [start])).toBe('failed')
    expect(conversationState(conversationSummary({ status: 'starting', startedAt: sentAt, taskId: fid('tsk', 9) }), [start])).toBe('failed')
    expect(conversationState(conversationSummary({ status: 'unknown', startedAt: sentAt }), [start])).toBe('unknown')
    expect(conversationState(conversationSummary({ startedAt: sentAt }), [start])).toBe('active')
    const projectStart: CoachStart = { seq: 2, scope: { kind: 'project', projectId: PROJECT_ID }, sentAt }
    expect(startedBy(projectStart, fresh)).toBe(true)
    expect(startedBy(projectStart, conversationSummary({ startedAt: sentAt, projectId: fid('prj', 9) }))).toBe(false)
  })
})
