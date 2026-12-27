// 在临时数据目录里起一个真实的 socket 服务（真实的单实例锁凭证、口令、端点、HostHub），给通道测试用。

import { join } from 'node:path'
import { generateToken } from '../../../../src/app/main/discovery.ts'
import { createEndpoint, type Endpoint } from '../../../../src/app/main/endpoint.ts'
import { HostHub, type PreferredProfileStore } from '../../../../src/app/main/host-hub.ts'
import { IpcServer, type IpcServerOptions } from '../../../../src/app/main/ipc-server.ts'
import { NO_PICK } from '../../../../src/shared/model-pick.ts'
import { acquireTestLock, MemoryLogger } from './helpers.ts'

export interface ServerHarness {
  home: string
  token: string
  endpoint: Endpoint
  server: IpcServer
  hub: HostHub
  logger: MemoryLogger
  preferred: PreferredProfileStore
  close: () => Promise<void>
}

export type ServerOverrides = Partial<Omit<IpcServerOptions, 'lock' | 'endpoint' | 'token' | 'hub' | 'logger'>>

export async function startServer(home: string, overrides: ServerOverrides = {}): Promise<ServerHarness> {
  const logger = new MemoryLogger()
  let preferredProfile: string | null = null
  const preferred: PreferredProfileStore = {
    get: () => preferredProfile,
    set: (profile) => {
      preferredProfile = profile
    },
  }
  const hub = new HostHub({ app: { version: '0.1.0', build: 'test-build' }, preferred, modelPick: () => NO_PICK, logger })
  const token = generateToken()
  const endpoint = createEndpoint({ runDir: join(home, 'run') })
  const server = new IpcServer({
    lock: acquireTestLock(home),
    endpoint,
    token,
    app: { version: '0.1.0', build: 'test-build', instanceId: 'instance-1' },
    mode: null,
    defaultHome: false,
    hub,
    logger,
    ...overrides,
  })
  await server.listen()
  return {
    home,
    token,
    endpoint,
    server,
    hub,
    logger,
    preferred,
    close: () => server.close(200),
  }
}
