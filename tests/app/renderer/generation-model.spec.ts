// 生成任务在界面上的状态（design-spec 10.7、10.8，需求覆盖审查 11）：gen.jobs 与 gen.progress 的合并、取消后晚到的进度被丢弃、
// 流式正文两种形式都接住、按页面挑出要显示的任务、能不能原样重试；用量的显示规则（输入含缓存，缓存命中另列，合计只在报告时有）。

import { describe, expect, it } from 'vitest'
import {
  applyProgress, canRetry, jobFromView, jobsForPlan, jobsForReview, mergeJobViews, reviewListJobs, streamedText, usageParts, type GenJob,
} from '../../../src/app/renderer/main/ai/generation-model.ts'
import { NOW } from './fixtures.ts'
import { PLAN_ID, REVIEW_ID, jobView, usage } from './review-fixtures.ts'
import { PROJECT_ID } from './ai-fixtures.ts'

const REQUEST = { scope: { kind: 'project' as const, projectId: PROJECT_ID }, exclusions: [], excludeTypes: [], truncate: false }

function job(overrides: Partial<GenJob> = {}): GenJob {
  return { ...jobFromView(jobView()), ...overrides }
}

describe('用量的显示规则（design-spec 10.7、审查 API G-2）', () => {
  it('输入 = 未命中缓存 + 缓存读 + 缓存写，缓存命中另列，输出照原数；没报告合计就没有合计', () => {
    expect(usageParts(usage())).toEqual({ input: 3500, cacheHit: 2000, output: 800, total: null })
  })

  it('服务方报告了合计才显示合计，不自己加', () => {
    expect(usageParts(usage({ totalTokens: 9999 }))?.total).toBe(9999)
  })

  it('没有用量就整行不显示，不估算', () => {
    expect(usageParts(null)).toBeNull()
  })
})

describe('流式正文（契约没写明是全文还是增量，两种都接住）', () => {
  it('字数和正文一样长：是到此为止的全文，直接替换', () => {
    expect(streamedText('ab', 5, 'abcde')).toBe('abcde')
  })

  it('接上已有的正好是这个字数：是新增的一段', () => {
    expect(streamedText('abc', 5, 'de')).toBe('abcde')
  })

  it('页面中途打开、之前的没收到：只能接上收到的部分', () => {
    expect(streamedText('', 120, 'xyz')).toBe('xyz')
  })
})

describe('gen.progress 事件', () => {
  it('不认识的任务（页面重新打开后才开始推进度）补进表里', () => {
    const result = applyProgress([], { jobId: 'job-9', kind: 'plan', state: 'streaming', chars: 3, text: 'abc' }, NOW)
    expect(result.jobs).toHaveLength(1)
    expect(result.job).toMatchObject({ jobId: 'job-9', kind: 'plan', state: 'streaming', chars: 3, text: 'abc', origin: null })
    expect(result.finished).toBe(false)
  })

  it('完成时记下复盘与版本，报告任务结束', () => {
    const result = applyProgress([job()], { jobId: 'job-1', kind: 'review', state: 'done', reviewId: REVIEW_ID, versionId: 'rvv_x' }, NOW)
    expect(result.finished).toBe(true)
    expect(result.job?.target).toEqual({ id: REVIEW_ID, versionId: 'rvv_x' })
  })

  it('解析失败时保留原文；失败时带上原因', () => {
    const parsed = applyProgress([job()], { jobId: 'job-1', kind: 'review', state: 'parse-failed', raw: 'not json' }, NOW)
    expect(parsed.job).toMatchObject({ state: 'parse-failed', text: 'not json' })
    const failed = applyProgress([job()], { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/auth' } }, NOW)
    expect(failed.job).toMatchObject({ state: 'error', error: { code: 'daybook/llm/auth' } })
  })

  it('任务结束后晚到的进度、重复的结束事件一律丢弃（取消后不能再显示成进行中）', () => {
    const cancelled = job({ state: 'cancelled' })
    const late = applyProgress([cancelled], { jobId: 'job-1', kind: 'review', state: 'streaming', chars: 10, text: 'late' }, NOW)
    expect(late.job).toBeNull()
    expect(late.jobs).toEqual([cancelled])
    const again = applyProgress([job({ state: 'done' })], { jobId: 'job-1', kind: 'review', state: 'error', error: { code: 'daybook/llm/failed' } }, NOW)
    expect(again.finished).toBe(false)
  })
})

describe('gen.jobs 的合并（页面重新打开时据此恢复显示）', () => {
  it('主进程列出的以它为准，本地的来历和收到的正文保留；本地已结束的不被更早的列表改回进行中', () => {
    const origin = { kind: 'review' as const, reviewId: null, request: REQUEST, label: '方案验证' }
    const local = [job({ jobId: 'a', text: 'hello', origin }), job({ jobId: 'b', state: 'done' })]
    const merged = mergeJobViews(local, [jobView({ jobId: 'a', chars: 50 }), jobView({ jobId: 'b', state: 'streaming' }), jobView({ jobId: 'c' })])
    expect(merged.map(item => item.jobId)).toEqual(['a', 'b', 'c'])
    expect(merged[0]).toMatchObject({ chars: 50, text: 'hello', origin })
    expect(merged[1]?.state).toBe('done')
  })

  it('解析失败的原文从 gen.jobs 恢复（保留到用户看过为止）', () => {
    const merged = mergeJobViews([], [jobView({ state: 'parse-failed', raw: '{"broken"' })])
    expect(merged[0]).toMatchObject({ state: 'parse-failed', text: '{"broken"' })
  })
})

describe('按页面挑任务、能不能重试', () => {
  const reviewOrigin = { kind: 'review' as const, reviewId: REVIEW_ID, request: REQUEST, label: 'x' }
  const planRequest = {
    horizon: 'day' as const, startDate: '2026-11-11', windows: [], taskIds: [], includeEntries: false, exclusions: [], truncate: false,
  }

  it('复盘页：这份复盘的重新生成、完成后指向它的；看过的不再显示', () => {
    const jobs = [
      job({ jobId: 'regen', origin: reviewOrigin }),
      job({ jobId: 'done', state: 'done', target: { id: REVIEW_ID, versionId: 'v' } }),
      job({ jobId: 'other' }),
      job({ jobId: 'seen', origin: reviewOrigin, seen: true }),
    ]
    expect(jobsForReview(jobs, REVIEW_ID).map(item => item.jobId)).toEqual(['regen', 'done'])
    expect(reviewListJobs(jobs).map(item => item.jobId)).toEqual(['regen', 'done', 'other'])
  })

  it('规划页：没有指定规划时是新建的和不知道属于哪份的，指定了时是那一份的', () => {
    const jobs = [
      job({ jobId: 'new', kind: 'plan', origin: { kind: 'plan', planId: null, request: planRequest, note: '' } }),
      job({ jobId: 'unknown', kind: 'plan' }),
      job({ jobId: 'revise', kind: 'plan', origin: { kind: 'plan', planId: PLAN_ID, request: planRequest, note: '改一下' } }),
    ]
    expect(jobsForPlan(jobs, null).map(item => item.jobId)).toEqual(['new', 'unknown'])
    expect(jobsForPlan(jobs, PLAN_ID).map(item => item.jobId)).toEqual(['revise'])
  })

  it('只有这个窗口发起、已经失败或取消的才能原样重试', () => {
    expect(canRetry(job({ state: 'error', origin: reviewOrigin }))).toBe(true)
    expect(canRetry(job({ state: 'cancelled', origin: reviewOrigin }))).toBe(true)
    expect(canRetry(job({ state: 'parse-failed', origin: reviewOrigin }))).toBe(true)
    expect(canRetry(job({ state: 'error' }))).toBe(false)
    expect(canRetry(job({ state: 'streaming', origin: reviewOrigin }))).toBe(false)
  })
})
