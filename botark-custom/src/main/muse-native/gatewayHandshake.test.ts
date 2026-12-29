import { afterEach, describe, expect, it, vi } from 'vitest'

type FakeWsHandle = { emit: (event: string, ...args: unknown[]) => boolean }

const wsMock = vi.hoisted(() => ({
  instances: [] as Array<{
    url: string
    opts: { headers?: Record<string, string> }
    send: ReturnType<typeof vi.fn>
    terminate: ReturnType<typeof vi.fn>
  }>,
  onCreate: undefined as undefined | ((ws: FakeWsHandle) => void)
}))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1
    readyState = 1
    binaryType = 'nodebuffer'
    readonly send = vi.fn()
    readonly terminate = vi.fn()

    constructor(readonly url: string, readonly opts: { headers?: Record<string, string> }) {
      super()
      wsMock.instances.push({ url, opts, send: this.send, terminate: this.terminate })
      queueMicrotask(() => wsMock.onCreate?.(this as unknown as FakeWsHandle))
    }
  }
  return { default: FakeWebSocket }
})

import { MuseNativeGateway } from './gateway'

const WIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'

function controlPlaneFetch() {
  return vi.fn(async (url: string) => {
    if (url.endsWith('/vm/wake')) return Response.json({ status: 'wake_requested' })
    if (url.endsWith('/lease-vm')) {
      return Response.json({ status: 'assigned', vmId: 'vm-test', vmName: 'vm-test', gatewayUrl: 'wss://vm-test.metaaivm.com/' })
    }
    return Response.json({ token: 's0:redacted', notary_token: 'endorsement.v1.redacted' })
  })
}

afterEach(() => {
  wsMock.instances.length = 0
  wsMock.onCreate = undefined
})

describe('MuseNativeGateway WSS handshake headers and error codes', () => {
  it.each([401, 403])('sends UA-derived Client Hints and preserves signed_out on WSS HTTP %i rejection', async (status) => {
    wsMock.onCreate = (ws) => {
      ws.emit('unexpected-response', {}, { statusCode: status })
    }
    const gw = new MuseNativeGateway({ fetch: controlPlaneFetch(), userAgent: WIN_UA })

    await expect(gw.connect()).rejects.toMatchObject({ code: 'signed_out', status })
    expect(gw.lastErrorCode).toBe('signed_out')
    expect(gw.lastErrorStatus).toBe(status)

    const ws = wsMock.instances[0]!
    expect(ws.opts.headers).toEqual({
      Origin: 'https://muse.ai',
      'User-Agent': WIN_UA,
      'Sec-Ch-Ua': '"Chromium";v="142", "Google Chrome";v="142", "Not-A.Brand";v="99"',
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': '"Windows"'
    })
    gw.close()
  })

  it('preserves coded MuseGatewayError codes such as cvm_required from the Noise handshake', async () => {
    const { MuseGatewayError } = await import('./gateway')
    wsMock.onCreate = (ws) => ws.emit('open')
    const gw = new MuseNativeGateway({ fetch: controlPlaneFetch(), userAgent: WIN_UA })
    vi.spyOn(gw as unknown as { handshake: () => Promise<never> }, 'handshake').mockRejectedValueOnce(
      new MuseGatewayError('Owner RV challenge', 'cvm_required')
    )

    await expect(gw.connect()).rejects.toMatchObject({ code: 'cvm_required' })
    expect(gw.lastErrorCode).toBe('cvm_required')
    gw.close()
  })

  it('preserves lease_rejected code and attaches original MuseControlPlaneError cause when lease-vm rejects', async () => {
    const { MuseControlPlaneError } = await import('./controlPlane')
    const fetchReject = vi.fn(async (url: string) => {
      if (url.endsWith('/vm/wake')) return Response.json({ status: 'wake_requested' })
      return new Response(JSON.stringify({ error: { code: 'lease_rejected', message: 'proxy banned' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    })
    const gw = new MuseNativeGateway({ fetch: fetchReject, userAgent: WIN_UA })

    let caught: unknown
    try {
      await gw.connect()
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({
      name: 'MuseGatewayError',
      code: 'lease_rejected',
      status: 503
    })
    expect((caught as Error).cause).toBeInstanceOf(MuseControlPlaneError)
    expect((caught as { cause?: { code?: string } }).cause?.code).toBe('lease_rejected')
    expect(gw.lastErrorCode).toBe('lease_rejected')
    expect(gw.lastErrorStatus).toBe(503)
    gw.close()
  })

  it('clears stale lease_rejected lastErrorCode on reconnectWithProxyAgent and uses >=30s exponential backoff on lease_rejected', async () => {
    vi.useFakeTimers()
    try {
      const { MuseGatewayError } = await import('./gateway')
      const fetchReject = vi.fn(async (url: string) => {
        if (url.endsWith('/vm/wake')) return Response.json({ status: 'wake_requested' })
        return new Response(JSON.stringify({ error: { code: 'lease_rejected', message: 'proxy banned' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' }
        })
      })
      const gw = new MuseNativeGateway({ fetch: fetchReject, userAgent: WIN_UA, keepAlive: false })
      await expect(gw.connect()).rejects.toMatchObject({ code: 'lease_rejected' })
      expect(gw.lastErrorCode).toBe('lease_rejected')

      // Switching proxy via reconnectWithProxyAgent clears stale lease_rejected error code before emitting 'reconnecting'
      const seenPhases: Array<{ phase: string; code: string | null; err: string | null }> = []
      gw.on('phase', (phase: string, err: string | null) => {
        seenPhases.push({ phase, code: gw.lastErrorCode, err })
      })
      gw.reconnectWithProxyAgent(undefined)
      expect(seenPhases).toEqual([{ phase: 'reconnecting', code: null, err: 'gateway proxy updated' }])
      expect(gw.lastErrorCode).toBeNull()
      expect(gw.lastErrorStatus).toBeUndefined()

      // Even when gateway was previously `trusted`, scheduleReconnect(lease_rejected) MUST back off >= 30s (30s -> 60s -> 120s -> 300s)
      const internals = gw as unknown as {
        trusted: boolean
        scheduleReconnect: (reason?: unknown) => void
        connect: () => Promise<void>
      }
      internals.trusted = true
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      const connectSpy = vi.spyOn(internals, 'connect').mockResolvedValue(undefined)

      const delays: number[] = []
      for (let i = 0; i < 5; i++) {
        setTimeoutSpy.mockClear()
        internals.scheduleReconnect(new MuseGatewayError('lease rejected', 'lease_rejected', 503))
        const scheduledDelay = Number(setTimeoutSpy.mock.calls[0]?.[1])
        delays.push(scheduledDelay)
        await vi.advanceTimersByTimeAsync(scheduledDelay)
      }
      expect(delays).toEqual([30_000, 60_000, 120_000, 300_000, 300_000])
      expect(connectSpy).toHaveBeenCalledTimes(5)

      setTimeoutSpy.mockRestore()
      gw.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
