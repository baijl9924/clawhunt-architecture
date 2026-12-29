import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MuseControlRequest, MuseControlResponse } from '@shared/museControl'
import {
  createMuseControlHttpServer,
  parseMuseControlApiConfig,
  shouldStartMuseControlApi,
  verifyBearerToken,
  type MuseControlServerHandle
} from './museControlApi'

const TEST_TOKEN = 'test-secret-token-0123456789abcdef'

describe('museControlApi (REST + MCP JSON-RPC)', () => {
  let handle: MuseControlServerHandle | null = null

  afterEach(async () => {
    if (handle) {
      await handle.close()
      handle = null
    }
  })

  it('parses env config and verifies bearer tokens safely', () => {
    const disabled = parseMuseControlApiConfig({})
    expect(disabled.enabled).toBe(false)

    const enabled = parseMuseControlApiConfig({
      BOTARK_MUSE_API_ENABLED: '1',
      BOTARK_MUSE_API_PORT: '19488',
      BOTARK_MUSE_API_TOKEN: TEST_TOKEN
    })
    expect(enabled).toEqual({
      enabled: true,
      host: '127.0.0.1',
      port: 19488,
      token: TEST_TOKEN
    })

    expect(verifyBearerToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN)).toBe(true)
    expect(verifyBearerToken('Bearer wrong-token', TEST_TOKEN)).toBe(false)
    expect(verifyBearerToken(undefined, TEST_TOKEN)).toBe(false)

    // Refuses to start when meta-muse is excluded from BOTARK_ENABLED_PLATFORMS
    expect(
      shouldStartMuseControlApi({
        BOTARK_MUSE_API_ENABLED: '1',
        BOTARK_MUSE_API_TOKEN: TEST_TOKEN,
        BOTARK_ENABLED_PLATFORMS: 'hermes'
      })
    ).toMatchObject({ start: false, reason: 'platform_disabled' })

    expect(
      shouldStartMuseControlApi({
        BOTARK_MUSE_API_ENABLED: '1',
        BOTARK_MUSE_API_TOKEN: TEST_TOKEN,
        BOTARK_ENABLED_PLATFORMS: 'meta-muse,hermes'
      })
    ).toMatchObject({ start: true })

    // Consistent enablement with port-only and =on values
    expect(
      shouldStartMuseControlApi({
        BOTARK_MUSE_API_PORT: '19488',
        BOTARK_MUSE_API_TOKEN: TEST_TOKEN
      })
    ).toMatchObject({ start: true })
    expect(
      shouldStartMuseControlApi({
        BOTARK_MUSE_API_ENABLED: 'on',
        BOTARK_MUSE_API_TOKEN: TEST_TOKEN
      })
    ).toMatchObject({ start: true })
    expect(
      shouldStartMuseControlApi({
        BOTARK_MUSE_API_ENABLED: 'off',
        BOTARK_MUSE_API_PORT: '19488',
        BOTARK_MUSE_API_TOKEN: TEST_TOKEN
      })
    ).toMatchObject({ start: false, reason: 'disabled' })
  })

  it('serves /healthz without auth and enforces Bearer auth on /v1/* and /mcp', async () => {
    const execute = vi.fn(async (req: MuseControlRequest): Promise<MuseControlResponse> => {
      if (req.op === 'list_muses') {
        return {
          op: 'list_muses',
          ok: true,
          muses: [
            {
              botId: 'bot_1',
              accountId: 'acc_1',
              name: 'Muse-1',
              groupId: 'g1',
              groupName: '代码组',
              status: 'online',
              dormant: false,
              typing: false,
              busy: false,
              messageCount: 2
            }
          ],
          summary: { total: 1, online: 1, dormant: 0, typing: 0 }
        }
      }
      if (req.op === 'send_prompt') {
        return {
          op: 'send_prompt',
          ok: true,
          botId: 'bot_1',
          accountId: 'acc_1',
          messageId: 'm_1',
          delivery: 'accepted',
          accepted: true,
          queued: false,
          replyStatus: 'completed',
          waited: Boolean(req.wait),
          timedOut: false,
          reply: 'OK\n[STATUS:IDLE]',
          statusTag: { kind: 'idle' },
          durationMs: 120
        }
      }
      if (req.op === 'wake_muse') {
        return { op: 'wake_muse', ok: true, botId: 'bot_1', accountId: 'acc_1', status: 'online', dormant: false }
      }
      if (req.op === 'sleep_muse') {
        return { op: 'sleep_muse', ok: true, botId: 'bot_1', accountId: 'acc_1', status: 'offline', dormant: true }
      }
      if (req.op === 'list_escalations') {
        return {
          op: 'list_escalations',
          ok: true,
          escalations: [
            {
              botId: 'bot_1',
              accountId: 'acc_1',
              name: 'Muse-1',
              groupId: 'g1',
              groupName: '代码组',
              kind: 'escalate',
              reason: 'Docker build requires heavy host',
              at: 1_700_000_000_000
            }
          ]
        }
      }
      if (req.op === 'list_groups') {
        return {
          op: 'list_groups',
          ok: true,
          groups: [{ id: 'g1', name: 'ClawHunt-Wave1', count: 1, statuses: { online: 1 } }]
        }
      }
      if (req.op === 'fs_list') {
        return { op: 'fs_list', ok: true, accountId: 'acc_1', path: req.path ?? '.', data: { entries: ['SOUL.md'] } }
      }
      if (req.op === 'fs_read') {
        return { op: 'fs_read', ok: true, accountId: 'acc_1', path: req.path, bytes: 5, eof: true, data_base64: Buffer.from('hello').toString('base64') }
      }
      if (req.op === 'fs_write') {
        return { op: 'fs_write', ok: true, accountId: 'acc_1', path: req.path, data: { written: 5 } }
      }
      if (req.op === 'muse_rpc') {
        return { op: 'muse_rpc', ok: true, accountId: 'acc_1', method: req.method, data: { pong: true } }
      }
      if (req.op === 'refresh_quota') {
        return { op: 'refresh_quota', ok: true, accountId: 'acc_1', quota: { remaining: 100 } }
      }
      if (req.op === 'get_proxy' || req.op === 'set_proxy') {
        return { op: req.op, ok: true, accountId: 'acc_1', proxy: { mode: 'http', host: 'proxy-hub', port: 20001 } }
      }
      if (req.op === 'list_proxy_pool') {
        return { op: 'list_proxy_pool', ok: true, items: [{ id: 'p1', host: 'proxy-hub', port: 20001 }] }
      }
      if (req.op === 'test_proxy_pool') {
        return { op: 'test_proxy_pool', ok: true, results: { p1: { ok: true, latencyMs: 42 } } }
      }
      if (req.op === 'import_proxy_pool') {
        return { op: 'import_proxy_pool', ok: true, result: { added: 1, total: 1 } }
      }
      return { op: req.op, ok: false, code: 'not_found', message: 'not found' }
    })

    handle = await createMuseControlHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: TEST_TOKEN,
      version: '0.29.0',
      execute,
      env: { BOTARK_MUSE_ONLY: '1', BOTARK_DORMANT_ALL: '0' }
    })

    const base = `http://127.0.0.1:${handle.port}`

    // 1. /healthz works without auth
    const healthRes = await fetch(`${base}/healthz`)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as Record<string, unknown>
    expect(health['ok']).toBe(true)
    expect(health['museOnly']).toBe(true)

    // 2. Unauthorized /v1/muses rejected with 401
    const unauth = await fetch(`${base}/v1/muses`)
    expect(unauth.status).toBe(401)

    const authHeaders = {
      Authorization: `Bearer ${TEST_TOKEN}`,
      'Content-Type': 'application/json'
    }

    // 3. REST /v1/muses, /v1/muses/:id/send, /v1/muses/:id/sleep, /v1/muses/:id/wake, /v1/escalations
    const listRes = await fetch(`${base}/v1/muses?status=online`, { headers: authHeaders })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { ok: boolean; summary: { online: number } }
    expect(listJson.ok).toBe(true)
    expect(listJson.summary.online).toBe(1)

    const sendRes = await fetch(`${base}/v1/muses/acc_1/send`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'ping', wait: true, timeoutMs: 5000 })
    })
    expect(sendRes.status).toBe(200)
    const sendJson = (await sendRes.json()) as { ok: boolean; reply?: string; statusTag?: { kind: string } }
    expect(sendJson.ok).toBe(true)
    expect(sendJson.reply).toContain('OK')
    expect(sendJson.statusTag?.kind).toBe('idle')

    const sleepRes = await fetch(`${base}/v1/muses/acc_1/sleep`, { method: 'POST', headers: authHeaders })
    expect(sleepRes.status).toBe(200)
    expect(((await sleepRes.json()) as { dormant: boolean }).dormant).toBe(true)

    const wakeRes = await fetch(`${base}/v1/muses/acc_1/wake`, { method: 'POST', headers: authHeaders })
    expect(wakeRes.status).toBe(200)
    expect(((await wakeRes.json()) as { dormant: boolean }).dormant).toBe(false)

    const escRes = await fetch(`${base}/v1/escalations`, { headers: authHeaders })
    expect(escRes.status).toBe(200)
    expect(((await escRes.json()) as { escalations: unknown[] }).escalations).toHaveLength(1)

    // 3b. REST /v1/groups, /v1/muses/:id/fs/{list,read,write}, /rpc, /refresh-quota, /proxy, /v1/proxy-pool*
    const grpRes = await fetch(`${base}/v1/groups`, { headers: authHeaders })
    expect(grpRes.status).toBe(200)
    expect(((await grpRes.json()) as { groups: Array<{ name: string }> }).groups[0]?.name).toBe('ClawHunt-Wave1')

    const flsRes = await fetch(`${base}/v1/muses/acc_1/fs/list?path=.`, { headers: authHeaders })
    expect(flsRes.status).toBe(200)
    expect(((await flsRes.json()) as { ok: boolean }).ok).toBe(true)

    const frdRes = await fetch(`${base}/v1/muses/acc_1/fs/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: 'SOUL.md', offset: 0, maxBytes: 1024 })
    })
    expect(frdRes.status).toBe(200)
    const frdJson = (await frdRes.json()) as { ok: boolean; data_base64: string }
    expect(frdJson.ok).toBe(true)
    expect(Buffer.from(frdJson.data_base64, 'base64').toString('utf8')).toBe('hello')

    const fwrRes = await fetch(`${base}/v1/muses/acc_1/fs/write`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: 'work/test.txt', data_base64: Buffer.from('hello').toString('base64') })
    })
    expect(fwrRes.status).toBe(200)

    const rpcRes = await fetch(`${base}/v1/muses/acc_1/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ method: 'fs.stat', params: { path: '.' } })
    })
    expect(rpcRes.status).toBe(200)

    const rqRes = await fetch(`${base}/v1/muses/acc_1/refresh-quota`, { method: 'POST', headers: authHeaders })
    expect(rqRes.status).toBe(200)

    const gpRes = await fetch(`${base}/v1/muses/acc_1/proxy`, { headers: authHeaders })
    expect(gpRes.status).toBe(200)
    const spRes = await fetch(`${base}/v1/muses/acc_1/proxy`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'http', host: 'proxy-hub', port: 20001, disconnectFirst: true })
    })
    expect(spRes.status).toBe(200)

    const poolRes = await fetch(`${base}/v1/proxy-pool`, { headers: authHeaders })
    expect(poolRes.status).toBe(200)
    const poolTestRes = await fetch(`${base}/v1/proxy-pool/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ ids: ['p1'] })
    })
    expect(poolTestRes.status).toBe(200)
    const poolImpRes = await fetch(`${base}/v1/proxy-pool/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rawText: 'http://proxy-hub:20001', defaultMode: 'http' })
    })
    expect(poolImpRes.status).toBe(200)

    // 4. MCP JSON-RPC initialize + tools/list + tools/call
    const initRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    })
    expect(initRes.status).toBe(200)
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } }
    expect(initJson.result.serverInfo.name).toBe('botark-muse-control')

    const toolsRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    })
    const toolsJson = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(toolsJson.result.tools.map((t) => t.name)).toContain('send_muse_prompt')
    expect(toolsJson.result.tools.map((t) => t.name)).toContain('list_escalations')
    expect(toolsJson.result.tools.map((t) => t.name)).toContain('list_groups')
    expect(toolsJson.result.tools.map((t) => t.name)).toContain('muse_fs_read')
    expect(toolsJson.result.tools.map((t) => t.name)).toContain('refresh_muse_quota')

    const callRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_muses', arguments: { status: 'online' } }
      })
    })
    const callJson = (await callRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(callJson.result.isError).toBe(false)
    expect(callJson.result.content[0]?.text).toContain('Muse-1')
  })
})
