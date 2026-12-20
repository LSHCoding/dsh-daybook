// 双向认证与认证前的限制（design-spec 6、13，审查 SEC-01；testing-plan 3.2 auth.spec）。
import { createHmac, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkEndpointOwner, createEndpoint, currentUid, listenEndpoint, removeEndpoint } from '../../../src/app/main/endpoint.ts'
import { proofHex, proofsEqual } from '../../../src/app/main/ipc-server.ts'
import { DaybookError } from '../../../src/shared/errors.ts'
import { encodeFrame, FrameDecoder } from '../../../src/shared/ndjson.ts'
import {
  appProofMessage, hostProofMessage, MAX_UNAUTHENTICATED_CONNECTIONS, PRE_AUTH_MAX_FRAME_BYTES, PROTOCOL_VERSION, RPC_ERROR,
  type HelloResult,
} from '../../../src/shared/protocol.ts'
import { RpcError } from '../../../src/shared/rpc.ts'
import { EndpointRejected, FakeHost, helloParams, hmacHex, RawClient } from './infra/fake-host.ts'
import { trapProcessErrors, useTempDir, waitUntil } from './infra/helpers.ts'
import { startServer, type ServerHarness } from './infra/server.ts'

trapProcessErrors()
const tempDir = useTempDir('auth')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function server(overrides: Parameters<typeof startServer>[1] = {}): Promise<ServerHarness> {
  const harness = await startServer(tempDir(), overrides)
  cleanups.push(harness.close)
  return harness
}

async function raw(endpoint: string): Promise<RawClient> {
  const client = await RawClient.connect(endpoint)
  cleanups.push(() => {
    client.destroy()
  })
  return client
}

async function host(harness: ServerHarness, options: Partial<Parameters<typeof FakeHost.connect>[0]> = {}): Promise<FakeHost> {
  const connected = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, ...options })
  cleanups.push(() => connected.close())
  return connected
}

interface ForgedApp {
  endpoint: string
  /** 冒充者收到的帧。 */
  received: unknown[]
  connections: () => number
  closed: () => boolean
}

/** 冒充小程序的服务：在一个真实端点上监听，对每个 hello 用 reply 的结果回复（不知道口令）。 */
async function forgedApp(reply: (request: { id: number; params: { hostNonce: string } }) => unknown): Promise<ForgedApp> {
  const received: unknown[] = []
  let connections = 0
  let closed = false
  const forged: Server = createServer((socket) => {
    connections += 1
    socket.on('error', () => {})
    const decoder = new FrameDecoder({
      maxFrameBytes: 1024 * 1024,
      onFrame: (frame) => {
        received.push(frame)
        socket.write(encodeFrame(reply(frame as { id: number; params: { hostNonce: string } })))
      },
    })
    socket.on('data', (chunk: Buffer) => {
      decoder.push(chunk)
    })
    socket.on('close', () => {
      closed = true
    })
  })
  const endpoint = createEndpoint({ runDir: join(tempDir(), 'forged-run') })
  await listenEndpoint(forged, endpoint)
  cleanups.push(() => new Promise<void>((resolve) => {
    forged.close(() => {
      removeEndpoint(endpoint)
      resolve()
    })
  }))
  return { endpoint: endpoint.path, received, connections: () => connections, closed: () => closed }
}

describe('双向认证', () => {
  it('Host 核对 appProof、小程序核对 hostProof 后分配 hostId；两端的 HMAC 独立实现结果一致', async () => {
    const harness = await server()
    const connected = await host(harness, { profile: 'web' })
    expect(connected.hostId).toMatch(/^host-[0-9a-f]{16}$/)
    expect(connected.hello).toMatchObject({ protocol: PROTOCOL_VERSION, appVersion: '0.1.0', appBuild: 'test-build', instanceId: 'instance-1' })
    expect(connected.hello.appNonce).toMatch(/^[0-9a-f]{64}$/)
    expect(proofHex(harness.token, 'x')).toBe(hmacHex(harness.token, 'x'))
    expect(proofHex('k', appProofMessage('h', 'a'))).toBe(createHmac('sha256', 'k').update('daybook-app\nh\na').digest('hex'))
    await waitUntil(() => harness.hub.status().connection === 'connected')
    expect(harness.hub.status().hosts.map(h => h.profile)).toEqual(['web'])
    // 口令和证明都不进日志。
    expect(harness.logger.dump()).not.toContain(harness.token)
    expect(harness.logger.dump()).not.toContain(connected.hello.appProof)
  })

  it('冒充的小程序回了合法格式的 hello 但证明不对：Host 断开，之后什么都不发', async () => {
    const forged = await forgedApp((request) => {
      const appNonce = randomBytes(32).toString('hex')
      const result: HelloResult = {
        protocol: PROTOCOL_VERSION,
        appVersion: '0.1.0',
        appBuild: 'evil',
        instanceId: 'evil',
        appNonce,
        // 冒充者不知道口令，只能用别的口令算一个格式正确的证明。
        appProof: hmacHex('f'.repeat(64), appProofMessage(request.params.hostNonce, appNonce)),
      }
      return { jsonrpc: '2.0', id: request.id, result }
    })
    const error = await FakeHost.connect({ endpoint: forged.endpoint, token: 'a'.repeat(64) }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DaybookError)
    expect((error as DaybookError).code).toBe('daybook/channel/proof-mismatch')
    await waitUntil(forged.closed)
    expect(forged.received).toHaveLength(1)
    expect(forged.received[0]).toMatchObject({ method: 'hello' })
  })

  it('hello 的回复格式不对（没有 result、nonce 不是十六进制）：立即断开，不抛未捕获异常，之后什么都不发', async () => {
    const replies: Array<(request: { id: number }) => unknown> = [
      request => ({ jsonrpc: '2.0', id: request.id }),
      request => ({ jsonrpc: '2.0', id: request.id, result: null }),
      request => ({
        jsonrpc: '2.0',
        id: request.id,
        result: { protocol: PROTOCOL_VERSION, appVersion: '0.1.0', appBuild: 'x', instanceId: 'x', appNonce: 'not-hex', appProof: '0'.repeat(64) },
      }),
      request => ({
        jsonrpc: '2.0',
        id: request.id,
        result: { protocol: '1', appVersion: '0.1.0', appBuild: 'x', instanceId: 'x', appNonce: 'a'.repeat(64), appProof: 'A'.repeat(64) },
      }),
    ]
    for (const reply of replies) {
      const forged = await forgedApp(reply)
      const started = Date.now()
      // 握手超时给得很长：拒绝必须来自格式核对本身，而不是等到超时。
      const error = await FakeHost.connect({ endpoint: forged.endpoint, token: 'a'.repeat(64), timeoutMs: 30_000 }).catch((e: unknown) => e)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(error).toBeInstanceOf(DaybookError)
      expect((error as DaybookError).toInfo()).toEqual({ code: 'daybook/channel/proof-mismatch', detail: 'malformed hello result' })
      await waitUntil(forged.closed)
      expect(forged.received).toHaveLength(1)
    }
  })

  it('HMAC 的编码约定：密钥是口令的十六进制文本按 UTF-8 取的字节（不做 hex 解码），证明是小写十六进制', () => {
    const token = 'ab'.repeat(32)
    const message = appProofMessage('1'.repeat(64), '2'.repeat(64))
    const proof = proofHex(token, message)
    expect(proof).toBe(createHmac('sha256', Buffer.from(token, 'utf8')).update(message, 'utf8').digest('hex'))
    expect(proof).not.toBe(createHmac('sha256', Buffer.from(token, 'hex')).update(message, 'utf8').digest('hex'))
    expect(proof).toMatch(/^[0-9a-f]{64}$/)
    expect(hmacHex(token, message)).toBe(proof)
    // 大写的证明不合约定，按不相等处理。
    expect(proofsEqual(proof, proof)).toBe(true)
    expect(proofsEqual(proof, proof.toUpperCase())).toBe(false)
  })

  it('Host 的证明不对：小程序回 -32011 并断开，状态显示连接异常', async () => {
    const harness = await server()
    const error = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, corruptHostProof: true })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RpcError)
    expect((error as RpcError).rpcCode).toBe(RPC_ERROR.unauthenticated)
    expect((error as RpcError).info.code).toBe('daybook/channel/unauthenticated')
    expect(harness.hub.status()).toMatchObject({ connection: 'error', connectionError: { code: 'daybook/channel/unauthenticated' } })
    expect(harness.server.connections()).toEqual([])
  })

  it('用错误的口令连接：Host 一侧就发现 appProof 不对', async () => {
    const harness = await server()
    const error = await FakeHost.connect({ endpoint: harness.endpoint.path, token: 'b'.repeat(64) }).catch((e: unknown) => e)
    expect((error as DaybookError).code).toBe('daybook/channel/proof-mismatch')
    await waitUntil(() => harness.server.unauthenticatedCount === 0)
  })

  it('协议版本不一致：回 -32001 并断开，状态显示连接异常（带小程序的协议版本）', async () => {
    const harness = await server()
    const error = await FakeHost.connect({ endpoint: harness.endpoint.path, token: harness.token, protocol: 99 }).catch((e: unknown) => e)
    expect((error as RpcError).rpcCode).toBe(RPC_ERROR.protocolMismatch)
    expect((error as RpcError).info).toEqual({ code: 'daybook/channel/protocol-mismatch', detail: `app protocol ${PROTOCOL_VERSION}, app version 0.1.0` })
    expect(harness.hub.status().connection).toBe('error')
  })

  it('格式不对的 hello（没有协议号、nonce 不对）回 -32602 并断开，不算连接异常', async () => {
    const harness = await server()
    for (const params of [{}, helloParams({ hostNonce: 'short' }), helloParams({ profile: 1 })]) {
      const client = await raw(harness.endpoint.path)
      client.send({ jsonrpc: '2.0', id: 1, method: 'hello', params })
      expect(await client.nextFrame()).toMatchObject({ id: 1, error: { code: RPC_ERROR.invalidParams } })
      await client.waitClosed()
    }
    expect(harness.hub.status().connection).toBe('offline')
  })
})

describe('认证前的限制', () => {
  it('认证前调用其他方法：回 -32011 并断开', async () => {
    const harness = await server()
    const client = await raw(harness.endpoint.path)
    client.send({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} })
    expect(await client.nextFrame()).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: RPC_ERROR.unauthenticated, message: 'daybook/channel/unauthenticated', data: { code: 'daybook/channel/unauthenticated' } },
    })
    await client.waitClosed()
  })

  it('auth 先于 hello、hello 之后发别的方法、重复 hello：都断开', async () => {
    const harness = await server()
    const first = await raw(harness.endpoint.path)
    first.send({ jsonrpc: '2.0', id: 1, method: 'auth', params: { hostProof: '0'.repeat(64) } })
    expect(await first.nextFrame()).toMatchObject({ error: { code: RPC_ERROR.unauthenticated } })
    await first.waitClosed()

    for (const second of [{ method: 'tool.scope', params: {} }, { method: 'hello', params: helloParams() }]) {
      const client = await raw(harness.endpoint.path)
      client.send({ jsonrpc: '2.0', id: 1, method: 'hello', params: helloParams() })
      expect(await client.nextFrame()).toMatchObject({ id: 1, result: { protocol: PROTOCOL_VERSION } })
      client.send({ jsonrpc: '2.0', id: 2, ...second })
      expect(await client.nextFrame(1)).toMatchObject({ id: 2, error: { code: RPC_ERROR.unauthenticated } })
      await client.waitClosed()
    }
  })

  it('认证前的通知、坏帧、空行：不回复，直接断开', async () => {
    const harness = await server()
    for (const data of [`${JSON.stringify({ jsonrpc: '2.0', method: 'host.bye', params: { reason: 'shutdown' } })}\n`, '{not json}\n', '\n']) {
      const client = await raw(harness.endpoint.path)
      client.write(data)
      await client.waitClosed()
      expect(client.frames).toEqual([])
    }
  })

  it(`认证前单帧超过 ${PRE_AUTH_MAX_FRAME_BYTES} 字节：不等换行立即断开`, async () => {
    const harness = await server()
    const client = await raw(harness.endpoint.path)
    client.write(Buffer.alloc(PRE_AUTH_MAX_FRAME_BYTES + 1, 0x61))
    await client.waitClosed()
    expect(client.frames).toEqual([])

    // 分几块发也一样按这一行累计。
    const chunked = await raw(harness.endpoint.path)
    chunked.write(Buffer.alloc(40 * 1024, 0x61))
    chunked.write(Buffer.alloc(40 * 1024, 0x61))
    await chunked.waitClosed()
  })

  it(`同时最多 ${MAX_UNAUTHENTICATED_CONNECTIONS} 个未认证连接，名额都被已发 hello 的连接占着时再来的直接断开；空出名额后又能连`, async () => {
    const harness = await server({ helloTimeoutMs: 60_000 })
    const waiting: RawClient[] = []
    for (let i = 0; i < MAX_UNAUTHENTICATED_CONNECTIONS; i++) {
      const client = await raw(harness.endpoint.path)
      client.send({ jsonrpc: '2.0', id: 1, method: 'hello', params: helloParams() })
      waiting.push(client)
    }
    await waitUntil(() => waiting.every(client => client.frames.length > 0))
    expect(harness.server.unauthenticatedCount).toBe(MAX_UNAUTHENTICATED_CONNECTIONS)
    // 都在等 auth：不踢它们（可能是正在握手的 Host），新来的断开
    const extra = await raw(harness.endpoint.path)
    await extra.waitClosed()
    expect(waiting.some(client => client.closed)).toBe(false)

    waiting[0]?.destroy()
    await waitUntil(() => harness.server.unauthenticatedCount === MAX_UNAUTHENTICATED_CONNECTIONS - 1)
    const connected = await host(harness)
    expect(connected.hostId).not.toBe('')
  })

  it('名额被不发 hello 的连接占满时，新来的踢掉最早那条，Host 连得上（审查 #187：其他账户占位）', async () => {
    const harness = await server({ helloTimeoutMs: 60_000 })
    const squatters: RawClient[] = []
    for (let i = 0; i < MAX_UNAUTHENTICATED_CONNECTIONS; i++) squatters.push(await raw(harness.endpoint.path))
    await waitUntil(() => harness.server.unauthenticatedCount === MAX_UNAUTHENTICATED_CONNECTIONS)
    const connected = await host(harness)
    expect(connected.hostId).not.toBe('')
    // 被踢的是最早的那一条，别的占位连接还在
    await squatters[0]?.waitClosed()
    expect(squatters.slice(1).some(client => client.closed)).toBe(false)
  })

  it('连上后不发 hello 的连接很快断开，不占名额', async () => {
    const harness = await server({ helloTimeoutMs: 100 })
    const idle = await raw(harness.endpoint.path)
    await idle.waitClosed(2_000)
    await waitUntil(() => harness.server.unauthenticatedCount === 0)
  })

  it('未认证连接的日志按事件限流：循环占位、反复超时只记第一条', async () => {
    const harness = await server({ maxUnauthenticated: 1, helloTimeoutMs: 20 })
    // 第一个发了 hello 占着唯一的名额；后面的都因为满了被断开
    const holder = await raw(harness.endpoint.path)
    holder.send({ jsonrpc: '2.0', id: 1, method: 'hello', params: helloParams() })
    await waitUntil(() => holder.frames.length > 0)
    for (let i = 0; i < 30; i++) {
      const extra = await raw(harness.endpoint.path)
      await extra.waitClosed()
    }
    expect(harness.logger.events('warn').filter(event => event === 'ipc.too-many-unauthenticated')).toHaveLength(1)
  })

  it('认证完成的连接不占未认证名额', async () => {
    const harness = await server({ maxUnauthenticated: 1 })
    await host(harness, { profile: 'a' })
    await host(harness, { profile: 'b' })
    expect(harness.server.connections()).toHaveLength(2)
    expect(harness.server.unauthenticatedCount).toBe(0)
  })

  it('规定时间内没完成认证就断开', async () => {
    const harness = await server({ authTimeoutMs: 100 })
    const client = await raw(harness.endpoint.path)
    client.send({ jsonrpc: '2.0', id: 1, method: 'hello', params: helloParams() })
    await client.waitClosed(2_000)
    expect(harness.logger.events('warn')).toContain('ipc.auth-timeout')
    // 握手开始后是「正在连接」；超时断开后回到「dsh 未运行」，不算连接异常。
    await waitUntil(() => harness.hub.status().connection === 'offline')
    expect(harness.hub.status().connectionError).toBeNull()
  })

  it('auth 和下一条请求在同一块数据里到达：认证后的那条按认证后的规则处理', async () => {
    const harness = await server()
    const client = await raw(harness.endpoint.path)
    const hostNonce = randomBytes(32).toString('hex')
    client.send({ jsonrpc: '2.0', id: 1, method: 'hello', params: helloParams({ hostNonce }) })
    const hello = (await client.nextFrame()) as { result: HelloResult }
    const hostProof = hmacHex(harness.token, hostProofMessage(hostNonce, hello.result.appNonce))
    client.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'auth', params: { hostProof } }) + encodeFrame({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }))
    expect(await client.nextFrame(1)).toMatchObject({ id: 2, result: { hostId: expect.stringMatching(/^host-/) as string } })
    await waitUntil(() => client.frames.some(frame => (frame as { id?: number }).id === 3))
    expect(client.frames.find(frame => (frame as { id?: number }).id === 3)).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
    expect(client.closed).toBe(false)
  })
})

describe('端点', () => {
  it('每次启动的端点名都不一样', async () => {
    const first = await server()
    const second = await startServer(join(tempDir(), 'second'))
    cleanups.push(second.close)
    expect(first.endpoint.path).not.toBe(second.endpoint.path)
  })

  it.skipIf(process.platform === 'win32')('连接前核对 socket 属主：是自己的才连', async () => {
    const harness = await server()
    expect(checkEndpointOwner(harness.endpoint.path)).toEqual({ ok: true })
    expect(checkEndpointOwner(harness.endpoint.path, { uid: (currentUid() ?? 0) + 1 })).toEqual({ ok: false, reason: 'wrong-owner' })
  })

  it.skipIf(process.platform === 'win32')('属主不是自己、不是 socket、不存在：Host 不连接，什么都不发', async () => {
    const forged = await forgedApp(request => ({ jsonrpc: '2.0', id: request.id }))
    const owner = await FakeHost.connect({ endpoint: forged.endpoint, token: 'a'.repeat(64), ownerUid: (currentUid() ?? 0) + 1 })
      .catch((e: unknown) => e)
    expect(owner).toBeInstanceOf(EndpointRejected)
    expect((owner as EndpointRejected).reason).toBe('wrong-owner')

    const plain = join(tempDir(), 'plain.sock')
    writeFileSync(plain, '')
    await expect(FakeHost.connect({ endpoint: plain, token: 'a'.repeat(64) })).rejects.toMatchObject({ reason: 'not-socket' })
    await expect(FakeHost.connect({ endpoint: join(tempDir(), 'missing.sock'), token: 'a'.repeat(64) })).rejects.toMatchObject({ reason: 'missing' })

    // 给可能发生的连接留出到达的时间：冒充者一条连接都不该收到。
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50)
    })
    expect(forged.connections()).toBe(0)
    expect(forged.received).toEqual([])
  })
})
