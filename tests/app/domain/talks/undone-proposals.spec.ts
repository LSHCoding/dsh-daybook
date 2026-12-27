// 写入走的是「建议 → 确认」，撤回以后「已处理」和对话记录页还列着那几条：要写明撤回了，不能还说「已创建」（V0.1.9）。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProposalView } from '../../../../src/shared/types.ts'
import { at, block, createTalkEnv, TODAY, type TalkEnv } from './helpers.ts'

let env: TalkEnv

beforeEach(() => {
  env = createTalkEnv()
})

afterEach(() => {
  env.close()
})

const processed = (): ProposalView[] => env.ai.proposals.list({ tab: 'processed' })
/** 已处理的，从旧到新：类型、名字、撤没撤。 */
const marks = (): string[] => processed().reverse()
  .map(({ proposal, taskTitle }) => `${proposal.kind} ${taskTitle ?? ''}${proposal.result?.some(item => item.undone === true) === true ? ' 撤回了' : ''}`)

describe('撤回过的写入', () => {
  it('整段撤回：新建的任务和时间块两条都记上；时间块还叫得出名字；再写入的是新的两条', () => {
    const { id } = env.fresh('四点到五点改图', { items: [block(1, '改图', '16:00', '17:00')] })
    env.talks.write({ talkId: id })
    expect(marks()).toEqual(['create_task ', 'create_time_block 改图'])
    env.talks.undo({ talkId: id })
    expect(marks()).toEqual(['create_task  撤回了', 'create_time_block 改图 撤回了'])
    env.talks.write({ talkId: id })
    expect(marks()).toEqual(['create_task  撤回了', 'create_time_block 改图 撤回了', 'create_task ', 'create_time_block 改图'])
  })

  it('同一块先后挪了两次，只撤后一次：前一次照旧写「已生效」', () => {
    const task = env.s.tasks.create({ title: '审稿', schedule: { startAt: at('16:00'), endAt: at('17:00'), acceptOverlap: false } })
    const [placed] = env.s.blocks.range({ from: at('00:00'), to: at('23:59') }).blocks
    const move = (n: number, start: string, end: string): string => {
      const { id } = env.fresh('挪一下', { items: [{ n, kind: 'move', blockId: placed?.block.id, start: `${TODAY}T${start}`, end: `${TODAY}T${end}` }] })
      env.talks.write({ talkId: id })
      return id
    }
    move(1, '18:00', '19:00')
    // 隔着一段别的，不并回上一段
    env.fresh('记一下', { items: [{ n: 1, kind: 'note', body: '虚构的想法' }] })
    env.say('写入')
    const second = move(1, '20:00', '21:00')
    env.talks.undo({ talkId: second })
    expect(marks()).toEqual(['update_time_block 审稿', 'update_time_block 审稿 撤回了'])
    expect(env.blocks()).toEqual(['18:00-19:00 审稿'])
    expect(env.task('审稿')?.id).toBe(task.id)
  })

  it('只撤一条：别的不动', () => {
    const { id } = env.fresh('两件', { items: [block(1, '改图', '16:00', '17:00'), block(2, '看稿', '18:00', '19:00')] })
    env.talks.write({ talkId: id })
    env.talks.undo({ talkId: id, n: 1 })
    expect(marks()).toEqual(['create_task  撤回了', 'create_time_block 改图 撤回了', 'create_task ', 'create_time_block 看稿'])
  })
})
