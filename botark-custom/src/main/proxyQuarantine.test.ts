import { describe, expect, it, vi } from 'vitest'
import { MuseControlPlane, MuseControlPlaneError } from './muse-native/controlPlane'
import { detectDuplicateExitIps } from './proxyHealthCheck'
import {
  annotateDuplicateExitIps,
  canonicalizeExitIp,
  isLeaseRejectedError,
  normalizeProxyKey,
  ProxyQuarantineTracker
} from './proxyQuarantine'

const MIN = 60_000
const HOUR = 60 * MIN

describe('proxyQuarantine — isLeaseRejectedError & MuseControlPlane integration', () => {
  it('detects MuseControlPlaneError lease_rejected and HTTP 503 lease-vm/lease_rejected errors without false positives', () => {
    expect(
      isLeaseRejectedError(new MuseControlPlaneError('/api/hatch/lease-vm: HTTP 503', 503, 'lease_rejected'))
    ).toBe(true)
    expect(
      isLeaseRejectedError(new MuseControlPlaneError('/api/hatch/lease-vm: HTTP 503', 503, 'http'))
    ).toBe(true)
    expect(
      isLeaseRejectedError(Object.assign(new Error('lease_rejected by upstream'), { status: 503 }))
    ).toBe(true)
    expect(
      isLeaseRejectedError(new Error('/api/hatch/lease-vm: HTTP 503 lease_rejected'))
    ).toBe(true)
    expect(
      isLeaseRejectedError(
        new Error('connect failed', {
          cause: new MuseControlPlaneError('lease rejected', 503, 'lease_rejected')
        })
      )
    ).toBe(true)

    // Explicit lease_rejected text matches even when HTTP status is not 503 (e.g. 429/502 or unwrapped)
    expect(
      isLeaseRejectedError(Object.assign(new Error('upstream lease_rejected'), { status: 429 }))
    ).toBe(true)
    expect(
      isLeaseRejectedError(Object.assign(new Error('lease rejected'), { status: 502 }))
    ).toBe(true)
    expect(isLeaseRejectedError(new Error('lease_rejected'))).toBe(true)
    expect(isLeaseRejectedError({ error: { code: 'lease_rejected', message: 'denied' } })).toBe(true)

    // Non-matching errors must return false (including signed_out even if message mentions lease_rejected)
    expect(
      isLeaseRejectedError(new MuseControlPlaneError('/api/hatch/lease-vm: not signed in (403)', 403, 'signed_out'))
    ).toBe(false)
    expect(
      isLeaseRejectedError(new MuseControlPlaneError('lease_rejected signed out', 401, 'signed_out'))
    ).toBe(false)
    expect(
      isLeaseRejectedError(new MuseControlPlaneError('/api/hatch/token: HTTP 503', 503, 'http'))
    ).toBe(false)
    expect(isLeaseRejectedError(new Error('HTTP 503 Service Unavailable'))).toBe(false)
    expect(isLeaseRejectedError(null)).toBe(false)
  })

  it('MuseControlPlane short-circuits explicit nested/plaintext lease_rejected and preserves hatch_vm fallback on opaque 503', async () => {
    // 1a. Explicit top-level JSON lease_rejected short-circuits immediately (1 fetch call, no wasted retries)
    const explicitFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'lease_rejected' }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    )
    const cpExplicit = new MuseControlPlane(explicitFetch)
    await expect(cpExplicit.leaseVm()).rejects.toMatchObject({
      name: 'MuseControlPlaneError',
      status: 503,
      code: 'lease_rejected',
      explicitLeaseRejected: true
    })
    expect(explicitFetch).toHaveBeenCalledTimes(1)

    // 1b. Nested error.code / error.message AND plaintext body short-circuit immediately even on 429/502
    const nestedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'lease_rejected', message: 'dirty egress' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' }
      })
    )
    await expect(new MuseControlPlane(nestedFetch).leaseVm()).rejects.toMatchObject({
      name: 'MuseControlPlaneError',
      status: 429,
      code: 'lease_rejected',
      explicitLeaseRejected: true
    })
    expect(nestedFetch).toHaveBeenCalledTimes(1)

    const plaintextFetch = vi.fn(async () => new Response('upstream error: lease_rejected', { status: 503 }))
    await expect(new MuseControlPlane(plaintextFetch).leaseVm()).rejects.toMatchObject({
      name: 'MuseControlPlaneError',
      status: 503,
      code: 'lease_rejected',
      explicitLeaseRejected: true
    })
    expect(plaintextFetch).toHaveBeenCalledTimes(1)

    // 2. Transient 503 on attempt 0 still retries and recovers cleanly on attempt 1
    let attempt = 0
    const transientFetch = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) {
        return new Response('temporarily busy', { status: 503 })
      }
      return Response.json({
        status: 'assigned',
        vmId: 'vm-ok',
        vmName: 'vm-ok',
        gatewayUrl: 'wss://vm-ok.metaaivm.com/'
      })
    })
    const cpTransient = new MuseControlPlane(transientFetch)
    const leased = await cpTransient.leaseVm()
    expect(leased.vmId).toBe('vm-ok')
    expect(transientFetch).toHaveBeenCalledTimes(2)

    // 3. Opaque 503 on 'standard' STILL falls back to 'hatch_vm' and succeeds when hatch_vm assigns
    const seenVmTypes: string[] = []
    const fallbackFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { vmType?: string }
      seenVmTypes.push(parsed.vmType ?? '')
      if (parsed.vmType === 'standard') {
        return new Response('temporarily unavailable', { status: 503 })
      }
      return Response.json({
        status: 'assigned',
        vmId: 'vm-hatch',
        vmName: 'vm-hatch',
        gatewayUrl: 'wss://vm-hatch.metaaivm.com/'
      })
    })
    const fallbackLeased = await new MuseControlPlane(fallbackFetch).leaseVm()
    expect(fallbackLeased.vmId).toBe('vm-hatch')
    expect(seenVmTypes).toEqual(['standard', 'standard', 'standard', 'hatch_vm'])

    // 4. Persistent opaque 503 across BOTH standard (3) + hatch_vm (3) = 6 calls, then throws lease_rejected
    const persistentFetch = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const cpPersistent = new MuseControlPlane(persistentFetch)
    await expect(cpPersistent.leaseVm()).rejects.toMatchObject({
      name: 'MuseControlPlaneError',
      status: 503,
      code: 'lease_rejected',
      explicitLeaseRejected: false
    })
    expect(persistentFetch).toHaveBeenCalledTimes(6)

    // 5. HTTP 200 OK with no valid VM lease and explicit lease_rejected throws lease_rejected (not vm_unavailable)
    const ok200RejectedFetch = vi.fn(async () =>
      Response.json({ status: 'lease_rejected', error: { code: 'lease_rejected', message: 'proxy rejected' } })
    )
    await expect(new MuseControlPlane(ok200RejectedFetch).leaseVm()).rejects.toMatchObject({
      name: 'MuseControlPlaneError',
      status: 200,
      code: 'lease_rejected',
      explicitLeaseRejected: true
    })
    expect(ok200RejectedFetch).toHaveBeenCalledTimes(1)
  })
})

describe('proxyQuarantine — ProxyQuarantineTracker', () => {
  it('quarantines after 3 strikes inside sliding 10m window and expires stale strikes outside window', () => {
    const t0 = 1_700_000_000_000
    const tracker = new ProxyQuarantineTracker()

    // 2 strikes at t0 and t0+2m -> not yet quarantined
    expect(tracker.recordFailure('1.2.3.4:8080', 'lease_rejected', t0)).toMatchObject({
      quarantined: false,
      trippedNow: false,
      strikesInWindow: 1
    })
    expect(tracker.recordFailure('1.2.3.4:8080', 'lease_rejected', t0 + 2 * MIN)).toMatchObject({
      quarantined: false,
      trippedNow: false,
      strikesInWindow: 2
    })
    expect(tracker.isQuarantined('1.2.3.4:8080', t0 + 2 * MIN)).toBe(false)

    // 3rd strike at t0+11m -> first strike (t0) expired outside 10m window, so only 2 strikes in window
    expect(tracker.recordFailure('1.2.3.4:8080', 'lease_rejected', t0 + 11 * MIN)).toMatchObject({
      quarantined: false,
      trippedNow: false,
      strikesInWindow: 2
    })

    // 4th strike at t0+12m -> strikes at 2m, 11m, 12m are all within 10m -> TRIPS 30m quarantine!
    const tripped = tracker.recordFailure('1.2.3.4:8080', 'lease_rejected', t0 + 12 * MIN)
    expect(tripped).toMatchObject({
      quarantined: true,
      trippedNow: true,
      quarantineCount: 1,
      cooldownMs: 30 * MIN,
      quarantinedUntil: t0 + 42 * MIN
    })
    expect(tracker.isQuarantined('1.2.3.4:8080', t0 + 41 * MIN)).toBe(true)
    expect(tracker.isQuarantined('1.2.3.4:8080', t0 + 42 * MIN)).toBe(false)
  })

  it('escalates cooldown exponentially (30m -> 60m -> 120m -> 4h max) and resets on recordSuccess', () => {
    const tracker = new ProxyQuarantineTracker()
    let now = 1_700_000_000_000

    const tripOnce = () => {
      tracker.recordFailure('9.9.9.9:1080', 'lease_rejected', now)
      tracker.recordFailure('9.9.9.9:1080', 'lease_rejected', now + 1_000)
      return tracker.recordFailure('9.9.9.9:1080', 'lease_rejected', now + 2_000)
    }

    const r1 = tripOnce()
    expect(r1.cooldownMs).toBe(30 * MIN)
    now += 31 * MIN

    const r2 = tripOnce()
    expect(r2.cooldownMs).toBe(60 * MIN)
    now += 61 * MIN

    const r3 = tripOnce()
    expect(r3.cooldownMs).toBe(120 * MIN)
    now += 121 * MIN

    const r4 = tripOnce()
    expect(r4.cooldownMs).toBe(4 * HOUR)
    now += 4 * HOUR + MIN

    // Capped at 4 hours on 5th trip
    const r5 = tripOnce()
    expect(r5.cooldownMs).toBe(4 * HOUR)
    expect(r5.quarantineCount).toBe(5)

    // Snapshot reflects active quarantine
    const snap = tracker.getSnapshot(now + 10_000)
    expect(snap.quarantinedCount).toBe(1)
    expect(snap.entries['9.9.9.9:1080']?.quarantined).toBe(true)
    expect(snap.entries['9.9.9.9:1080']?.quarantineCount).toBe(5)

    // recordSuccess clears quarantine and resets escalation back to 30m
    tracker.recordSuccess('9.9.9.9:1080')
    expect(tracker.isQuarantined('9.9.9.9:1080', now + 10_000)).toBe(false)
    expect(tracker.getSnapshot(now + 10_000).quarantinedCount).toBe(0)

    const rAfterReset = tripOnce()
    expect(rAfterReset.cooldownMs).toBe(30 * MIN)
    expect(rAfterReset.quarantineCount).toBe(1)
  })

  it('filterHealthySlots excludes quarantined proxies without mutating the input list', () => {
    const t0 = 1_700_000_000_000
    const tracker = new ProxyQuarantineTracker({ strikeThreshold: 2 })
    tracker.recordFailure('bad.proxy:8000', 'lease_rejected', t0)
    tracker.recordFailure('bad.proxy:8000', 'lease_rejected', t0 + 1000)

    const slots = [
      { id: 's1', host: 'good1.proxy', port: 8000 },
      { id: 's2', host: 'bad.proxy', port: 8000 },
      { id: 's3', host: 'good2.proxy', port: 8001 }
    ]
    const healthy = tracker.filterHealthySlots(slots, (s) => `${s.host}:${s.port}`, t0 + 5_000)
    expect(healthy.map((s) => s.id)).toEqual(['s1', 's3'])
    expect(healthy.fleetOutageFallback).toBe(false)
    expect(slots).toHaveLength(3)
  })

  it('strips URL schemes and credentials in normalizeProxyKey so secrets never enter keys or snapshots', () => {
    expect(normalizeProxyKey('http://alice:s3cr3t@PROXY.Example.com:8080/path?q=1')).toBe('proxy.example.com:8080')
    expect(normalizeProxyKey('https://bob:pass@tls.example.com')).toBe('tls.example.com:443')
    expect(normalizeProxyKey('http://bob:pass@plain.example.com')).toBe('plain.example.com:80')
    expect(normalizeProxyKey('https://proxy:80')).toBe('proxy:80')
    expect(normalizeProxyKey('socks5://proxy:80')).toBe('proxy:80')
    expect(normalizeProxyKey('socks5h://user:pw@[2001:0db8::1]:1080')).toBe('[2001:db8::1]:1080')
    expect(normalizeProxyKey('user:p@ss@10.0.0.5:9000')).toBe('10.0.0.5:9000')
    expect(normalizeProxyKey('10.0.0.5:9000:user:secretpass')).toBe('10.0.0.5:9000')

    const tracker = new ProxyQuarantineTracker({ strikeThreshold: 1 })
    const res = tracker.recordFailure('http://alice:super-secret@1.2.3.4:8080', 'lease_rejected', 10_000)
    expect(res.proxyKey).toBe('1.2.3.4:8080')
    const serialized = JSON.stringify(tracker.getSnapshot(10_000))
    expect(serialized).not.toContain('alice')
    expect(serialized).not.toContain('super-secret')
    expect(tracker.isQuarantined('1.2.3.4:8080', 10_001)).toBe(true)
    expect(tracker.isQuarantined('socks5://other:pw@1.2.3.4:8080', 10_001)).toBe(true)
  })

  it('tolerates backward NTP clock steps in pruneStrikes, decays quarantineCount, and bounds/evicts records', () => {
    const t0 = 1_700_000_000_000
    const tracker = new ProxyQuarantineTracker({ strikeThreshold: 3, maxRecords: 512 })

    // Backward NTP clock step of 25s does NOT wipe earlier strikes
    tracker.recordFailure('ntp.proxy:8080', 'lease_rejected', t0)
    tracker.recordFailure('ntp.proxy:8080', 'lease_rejected', t0 + 1_000)
    const afterBackwardStep = tracker.recordFailure('ntp.proxy:8080', 'lease_rejected', t0 - 25_000)
    expect(afterBackwardStep.quarantined).toBe(true)
    expect(afterBackwardStep.trippedNow).toBe(true)

    // Decay quarantineCount after cooldown (30m) + grace window (30m)
    const afterCooldownAndGrace = t0 + 30 * MIN + 35 * MIN
    const snapDecayed = tracker.getSnapshot(afterCooldownAndGrace)
    expect(snapDecayed.entries['ntp.proxy:8080']).toBeUndefined()

    // Evicts records idle past 2 * maxCooldownMs (8h)
    expect(tracker.getSnapshot(t0 + 9 * HOUR).entries).toEqual({})
    expect(tracker.recordCount).toBe(0)

    // Bounds total records at maxRecords (512)
    for (let i = 0; i < 550; i++) {
      tracker.recordFailure(`10.0.${Math.floor(i / 250)}.${i % 250}:8080`, 'lease_rejected', t0 + i)
    }
    expect(tracker.recordCount).toBeLessThanOrEqual(512)
  })

  it('activates fleet-outage floor in filterHealthySlots when >= 80% or 100% of slots are quarantined', () => {
    const t0 = 1_700_000_000_000
    const tracker = new ProxyQuarantineTracker({ strikeThreshold: 1 })
    const slots = [
      { id: 's1', host: 'p1.test', port: 8000 },
      { id: 's2', host: 'p2.test', port: 8000 },
      { id: 's3', host: 'p3.test', port: 8000 },
      { id: 's4', host: 'p4.test', port: 8000 },
      { id: 's5', host: 'p5.test', port: 8000 }
    ]

    // Quarantine 4 out of 5 slots (ratio = 0.8 >= 0.8) with distinct failure timestamps
    tracker.recordFailure('p2.test:8000', 'lease_rejected', t0 + 400)
    tracker.recordFailure('p3.test:8000', 'lease_rejected', t0 + 100)
    tracker.recordFailure('p4.test:8000', 'lease_rejected', t0 + 300)
    tracker.recordFailure('p5.test:8000', 'lease_rejected', t0 + 200)

    const fallback80 = tracker.filterHealthySlots(slots, (s) => `${s.host}:${s.port}`, t0 + 1_000)
    expect(fallback80.fleetOutageFallback).toBe(true)
    expect(fallback80.quarantinedRatio).toBe(0.8)
    // Healthy slot first, then quarantined slots sorted least-recently-failed first
    expect(fallback80.map((s) => s.id)).toEqual(['s1', 's3', 's5', 's4', 's2'])

    // Quarantine 5th slot (100% quarantined) -> still returns all slots sorted least-recently-failed first
    tracker.recordFailure('p1.test:8000', 'lease_rejected', t0 + 500)
    const fallback100 = tracker.filterHealthySlots(slots, (s) => `${s.host}:${s.port}`, t0 + 1_000)
    expect(fallback100.fleetOutageFallback).toBe(true)
    expect(fallback100.quarantinedRatio).toBe(1)
    expect(fallback100.map((s) => s.id)).toEqual(['s3', 's5', 's4', 's2', 's1'])
  })
})

describe('proxyQuarantine — annotateDuplicateExitIps / detectDuplicateExitIps', () => {
  it('flags shared failover exit IPs (>= 2 successful slots) without mutating inputs', () => {
    const input = {
      slot_a: { ok: true, exitIp: '198.51.100.136', latencyMs: 120 },
      slot_b: { ok: true, exitIp: '198.51.100.136', latencyMs: 145 },
      slot_c: { ok: true, exitIp: '198.51.100.7', latencyMs: 88 },
      slot_d: { ok: false, exitIp: '198.51.100.136', error: 'timeout' },
      slot_e: { ok: true, latencyMs: 90 }
    }
    const frozenSnapshot = JSON.stringify(input)

    const report = annotateDuplicateExitIps(input)
    expect(JSON.stringify(input)).toBe(frozenSnapshot)

    expect(report.duplicateIps).toEqual({
      '198.51.100.136': ['slot_a', 'slot_b']
    })
    expect(report.annotations).toEqual({
      slot_a: { duplicateExitIp: true, sharedWith: ['slot_b'] },
      slot_b: { duplicateExitIp: true, sharedWith: ['slot_a'] },
      slot_c: { duplicateExitIp: false, sharedWith: [] },
      slot_d: { duplicateExitIp: false, sharedWith: [] },
      slot_e: { duplicateExitIp: false, sharedWith: [] }
    })
    expect(report.results['slot_a']).toMatchObject({
      ok: true,
      exitIp: '198.51.100.136',
      duplicateExitIp: true,
      sharedWith: ['slot_b']
    })

    // Re-export via proxyHealthCheck.ts works identically
    expect(detectDuplicateExitIps(input)).toEqual(report)
  })

  it('canonicalizes IPv6 and ::ffff:-mapped IPv4 addresses and ignores invalid non-IP strings', () => {
    expect(canonicalizeExitIp('2001:0DB8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1')
    expect(canonicalizeExitIp('::ffff:198.51.100.136')).toBe('198.51.100.136')
    expect(canonicalizeExitIp('not-an-ip')).toBeNull()

    const report = annotateDuplicateExitIps({
      v6_full: { ok: true, exitIp: '2001:0DB8:0000:0000:0000:0000:0000:0001' },
      v6_short: { ok: true, exitIp: '2001:db8::1' },
      v4_plain: { ok: true, exitIp: '198.51.100.136' },
      v4_mapped: { ok: true, exitIp: '::ffff:198.51.100.136' },
      bad_a: { ok: true, exitIp: 'unknown' },
      bad_b: { ok: true, exitIp: 'unknown' }
    })

    expect(report.duplicateIps).toEqual({
      '2001:db8::1': ['v6_full', 'v6_short'],
      '198.51.100.136': ['v4_plain', 'v4_mapped']
    })
    expect(report.annotations['v6_full']).toEqual({ duplicateExitIp: true, sharedWith: ['v6_short'] })
    expect(report.annotations['v4_mapped']).toEqual({ duplicateExitIp: true, sharedWith: ['v4_plain'] })
    expect(report.annotations['bad_a']).toEqual({ duplicateExitIp: false, sharedWith: [] })
    expect(report.annotations['bad_b']).toEqual({ duplicateExitIp: false, sharedWith: [] })
  })
})
