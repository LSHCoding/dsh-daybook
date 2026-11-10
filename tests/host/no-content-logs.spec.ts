// 日志不含内容（design-spec 14、第 13 节；testing-plan 第 3 节 tests/host/no-content-logs.spec.ts 及 3.2 的补充行）：
// 哨兵字符串走一遍 Host 会碰到用户内容、模型输出、请求内容的路径——配置错误、失败的 coach.start、失败的生成、工具调用、
// 页面上报、会话芯片、打开 dsh——dsh 的日志（cordis exporter 收到的全部消息，按 printf 展开）和 host.log 里都不能出现哨兵；
// 口令、nonce、HMAC 证明、带口令的 dsh 地址同样不能出现。

import { afterEach, describe, expect, it } from 'vitest'
import { DaybookError } from '../../src/shared/errors.ts'
import type { GenEvent } from '../../src/shared/protocol.ts'
import { fakeExec, FakeTools } from '../tools/fakes.ts'
import { trapUnexpectedErrors } from '../web/fixtures.ts'
import { cleanupHarnesses, connected, setup, waitFor, type Harness } from './harness.ts'

trapUnexpectedErrors()

afterEach(async () => {
  await cleanupHarnesses()
})

const SENTINEL = 'SENTINEL-7f3a9c'
const CONVERSATION_ID = `cnv_${'2'.repeat(32)}`

function startParams(firstMessage: string) {
  return { conversationId: CONVERSATION_ID, firstMessage, requestId: `daybook-${CONVERSATION_ID}`, clientTimeZone: 'Asia/Shanghai' }
}

/** 握手时 Host 发出的 hostNonce、hostProof（从模拟小程序收到的原始帧里取）。 */
function hostSecrets(h: Harness): string[] {
  const secrets: string[] = []
  for (const connection of h.app.connections) {
    for (const frame of connection.frames) {
      const params = (frame as { params?: { hostNonce?: unknown; hostProof?: unknown } }).params
      for (const value of [params?.hostNonce, params?.hostProof]) if (typeof value === 'string') secrets.push(value)
    }
  }
  return secrets
}

describe('Host 的日志里没有内容', () => {
  it('哨兵走一遍配置、coach.start、生成、工具、页面上报、会话芯片和打开 dsh，两份日志里都没有它', async () => {
    const h = await setup()
    const fiber = h.start()
    await connected(h)
    const peer = h.connection().peer
    if (peer === null) throw new Error('no peer')

    // 配置：未知字段、非法值、不是 JSON 的请求体、dsh 设置写入失败（错误信息带哨兵）。
    await h.post('/api/dsh-daybook/config', { patch: { [SENTINEL]: 1 } })
    await h.post('/api/dsh-daybook/config', { patch: { materialBudget: SENTINEL, runtimeSource: SENTINEL } })
    await h.call('/api/dsh-daybook/config', { method: 'POST', body: `{"patch": ${SENTINEL}` })
    h.settings.failUpdate = new Error(`profile write failed near ${SENTINEL}`)
    expect((await h.post('/api/dsh-daybook/config', { patch: { materialBudget: 3_000 } })).status).toBe(409)

    // coach.start：建会话失败、绑定被小程序拒绝（detail 带哨兵）、prompt 失败（错误信息带哨兵），第一条消息里都有哨兵。
    h.sessions.failCreate = new Error(`create failed for ${SENTINEL}`)
    await expect(peer.request('coach.start', startParams(`/daybook-coach\n${SENTINEL}`))).rejects.toMatchObject({ info: { code: 'daybook/coach/create-failed' } })
    h.sessions.failCreate = null
    let rejectBind = true
    peer.handle('conversation.bindSession', () => {
      if (rejectBind) throw new DaybookError('daybook/invalid-params', `conversation ${SENTINEL}`)
      return {}
    })
    await expect(peer.request('coach.start', startParams(SENTINEL))).rejects.toMatchObject({ info: { code: 'daybook/invalid-params' } })
    rejectBind = false
    h.sessions.failPrompt = new Error(`prompt failed: ${SENTINEL}`)
    await expect(peer.request('coach.start', startParams(SENTINEL))).rejects.toMatchObject({ info: { code: 'daybook/coach/prompt-failed' } })
    await expect(peer.request('coach.start', { ...startParams(SENTINEL), clientTimeZone: `${SENTINEL} zone` })).rejects
      .toMatchObject({ info: { code: 'daybook/invalid-params' } })

    // 生成：提示词里有哨兵，模型先吐出哨兵再以带哨兵原文的错误结束；还有一次 jobId 不合法的请求。
    h.llm.chunks = [
      { type: 'text-delta', index: 0, text: SENTINEL },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: `upstream said ${SENTINEL}` } } },
    ]
    await peer.request('gen.start', { jobId: 'job-sentinel', purpose: 'daybook-review', system: SENTINEL, user: SENTINEL })
    await waitFor(() => (h.app.calls('gen.event') as GenEvent[]).some(event => event.jobId === 'job-sentinel' && event.type === 'error'), 'gen error')
    await expect(peer.request('gen.start', { jobId: `${SENTINEL} job`, purpose: 'daybook-plan', system: 's', user: 'u' })).rejects
      .toMatchObject({ info: { code: 'daybook/invalid-params' } })
    h.llm.stream = () => {
      throw new Error(`adapter crashed on ${SENTINEL}`)
    }
    await peer.request('gen.start', { jobId: 'job-throw', purpose: 'daybook-review', system: SENTINEL, user: SENTINEL }).catch(() => undefined)

    // 工具：参数里有哨兵，小程序以带哨兵 detail 的业务错误拒绝（detail 只给模型看）。
    peer.handle('tool.search', () => {
      throw new DaybookError('daybook/invalid-params', `query: ${SENTINEL}`)
    })
    const search = FakeTools.registered.get('daybook_search')
    await expect(search?.execute({ query: SENTINEL }, fakeExec({ agent: { id: 'session-x' } }))).rejects.toThrow(SENTINEL)

    // 页面上报、会话芯片、配置页的小程序操作、打开 dsh（带口令的地址）。
    await h.post('/api/dsh-daybook/client-state', { clientId: 'page-1', locale: SENTINEL, visible: true })
    await h.post('/api/dsh-daybook/client-state', { clientId: SENTINEL.repeat(10), locale: 'en', visible: true })
    await h.get(`/api/dsh-daybook/session-scope?sessionId=${SENTINEL}`)
    await h.get(`/api/dsh-daybook/session-scope?sessionId=${SENTINEL}%20x`)
    await h.post('/api/dsh-daybook/companion', { action: 'open-conversation', conversationId: SENTINEL })
    await peer.request('dsh.open', { target: 'plugin-page' })
    await expect(peer.request('dsh.open', { target: 'session', sessionId: `${SENTINEL} x` })).rejects.toMatchObject({ info: { code: 'daybook/invalid-params' } })

    await fiber.dispose()
    const logs = `${h.logText()}\n${await h.hostLog()}`
    // 确实走到了这些路径（日志里有它们的错误码），日志只是不含内容。
    expect(logs).toContain('daybook/coach/create-failed')
    expect(logs).toContain('daybook/coach/prompt-failed')
    expect(logs).toContain('daybook/settings/unavailable')
    expect(logs).toContain('daybook tool daybook_search failed')
    expect(logs).not.toContain(SENTINEL)
    expect(logs).not.toContain('secret-web-token')
    expect(logs).not.toContain(h.app.token)
    const secrets = [...h.app.secrets, ...hostSecrets(h)]
    expect(secrets.length).toBeGreaterThanOrEqual(4)
    for (const secret of secrets) expect(logs).not.toContain(secret)
  })
})
