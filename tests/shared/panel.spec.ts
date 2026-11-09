import { describe, expect, it } from 'vitest'

import {
  checkClientState,
  checkCompanionAction,
  checkConfigPatch,
  checkRuntimeAction,
  MATERIAL_BUDGET,
  parseSessionScopeQuery,
  parseStatusQuery,
  routePath,
  ROUTE_NAMES,
} from '../../src/shared/panel.ts'

describe('panel routes', () => {
  it('builds exact route paths under the plugin prefix', () => {
    expect(ROUTE_NAMES.map(routePath)).toContain('/api/dsh-daybook/session-scope')
    expect(new Set(ROUTE_NAMES.map(routePath)).size).toBe(ROUTE_NAMES.length)
  })

  it('accepts valid config fields and reports invalid or unknown ones', () => {
    expect(checkConfigPatch({ materialBudget: 30_000, runtimeSource: 'mirror' })).toEqual({
      patch: { materialBudget: 30_000, runtimeSource: 'mirror' }, errors: {}, unknownKeys: [],
    })
    const bad = checkConfigPatch({ materialBudget: MATERIAL_BUDGET.max + 1, runtimeSource: 'ftp', extra: 1 })
    expect(bad.patch).toEqual({})
    expect(bad.errors).toEqual({ materialBudget: 'value-invalid', runtimeSource: 'value-invalid' })
    expect(bad.unknownKeys).toEqual(['extra'])
    expect(checkConfigPatch({ materialBudget: 2_000.5 }).errors).toEqual({ materialBudget: 'value-invalid' })
    expect(checkConfigPatch(null).unknownKeys).toEqual(['(root)'])
  })

  it('validates companion and runtime actions', () => {
    expect(checkCompanionAction({ action: 'restart' }).ok).toBe(true)
    expect(checkCompanionAction({ action: 'open-conversation', conversationId: `cnv_${'a'.repeat(32)}` }).ok).toBe(true)
    expect(checkCompanionAction({ action: 'open-conversation', conversationId: '../x' })).toEqual({ ok: false, path: 'conversationId' })
    expect(checkCompanionAction({ action: 'kill' })).toEqual({ ok: false, path: 'action' })
    expect(checkCompanionAction({ action: 'start', extra: true })).toEqual({ ok: false, path: 'extra' })
    expect(checkRuntimeAction({ action: 'delete' }).ok).toBe(true)
    expect(checkRuntimeAction({ action: 'wipe' }).ok).toBe(false)
  })

  it('validates client state reports', () => {
    expect(checkClientState({ clientId: 'p-1_a', locale: 'zh-CN', visible: true }).ok).toBe(true)
    expect(checkClientState({ clientId: 'p 1', locale: 'zh-CN', visible: true })).toEqual({ ok: false, path: 'clientId' })
    expect(checkClientState({ clientId: 'p1', locale: 'zh-CN' })).toEqual({ ok: false, path: 'visible' })
  })

  it('parses query parameters defensively', () => {
    expect(parseStatusQuery(new URLSearchParams('since=12&clientId=abc'))).toEqual({ since: 12, clientId: 'abc' })
    expect(parseStatusQuery(new URLSearchParams('since=-1&clientId=a%20b'))).toEqual({ since: 0, clientId: null })
    expect(parseSessionScopeQuery(new URLSearchParams('sessionId=ses_01H.x:1'))).toBe('ses_01H.x:1')
    expect(parseSessionScopeQuery(new URLSearchParams('sessionId=a%2Fb'))).toBeNull()
    expect(parseSessionScopeQuery(new URLSearchParams(''))).toBeNull()
  })
})
