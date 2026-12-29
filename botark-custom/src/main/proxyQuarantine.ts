/**
 * Proxy quarantine & exit-IP collision detection for Muse control-plane slots.
 * Automatically cools down proxies repeatedly rejected by `/api/hatch/lease-vm`
 * and flags shared failover exit IPs across proxy pool batch probes.
 */
import { isIP } from 'node:net'
import { MuseControlPlaneError } from './muse-native/controlPlane'

const DEFAULT_STRIKE_WINDOW_MS = 10 * 60_000
const DEFAULT_STRIKE_THRESHOLD = 3
const DEFAULT_BASE_COOLDOWN_MS = 30 * 60_000
const DEFAULT_MAX_COOLDOWN_MS = 4 * 60 * 60_000
const DEFAULT_MAX_RECORDS = 512
const CLOCK_SKEW_TOLERANCE_MS = 60_000
const FLEET_OUTAGE_RATIO_FLOOR = 0.8

const EXPLICIT_LEASE_REJECTED_RE = /lease[_ -]?rejected/i
const LEASE_VM_PATH_RE = /(?:\/api\/hatch\/lease-vm\b|lease[- ]vm\b)/i

function collectErrorChain(err: unknown): { codes: string[]; statuses: number[]; text: string } {
  const codes: string[] = []
  const statuses: number[] = []
  const parts: string[] = []
  let cur: unknown = err

  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth += 1) {
    if (cur instanceof MuseControlPlaneError) {
      if (cur.code) codes.push(cur.code)
      if (typeof cur.status === 'number') statuses.push(cur.status)
      if (cur.message) parts.push(cur.message)
      cur = cur.cause
      continue
    }
    if (cur instanceof Error) {
      const rec = cur as Error & { code?: unknown; status?: unknown; statusCode?: unknown }
      if (typeof rec.code === 'string' && rec.code) codes.push(rec.code)
      if (typeof rec.status === 'number') statuses.push(rec.status)
      if (typeof rec.statusCode === 'number') statuses.push(rec.statusCode)
      if (cur.message) parts.push(cur.message)
      cur = cur.cause
      continue
    }
    if (typeof cur === 'object') {
      const rec = cur as {
        code?: unknown
        status?: unknown
        statusCode?: unknown
        message?: unknown
        error?: unknown
        cause?: unknown
      }
      if (typeof rec.code === 'string' && rec.code) codes.push(rec.code)
      if (typeof rec.status === 'number') statuses.push(rec.status)
      if (typeof rec.statusCode === 'number') statuses.push(rec.statusCode)
      if (typeof rec.message === 'string' && rec.message) parts.push(rec.message)
      if (typeof rec.error === 'string' && rec.error) {
        parts.push(rec.error)
      } else if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
        const nested = rec.error as { code?: unknown; message?: unknown }
        if (typeof nested.code === 'string' && nested.code) {
          codes.push(nested.code)
          parts.push(nested.code)
        }
        if (typeof nested.message === 'string' && nested.message) {
          parts.push(nested.message)
        }
      }
      cur = rec.cause
      continue
    }
    if (typeof cur === 'string' && cur.trim()) {
      parts.push(cur)
    }
    break
  }

  return { codes, statuses, text: parts.join(' | ') }
}

/**
 * Detect whether an error indicates a Muse control-plane VM lease rejection:
 * - `code === 'lease_rejected'` (never `signed_out`)
 * - explicit `lease_rejected` text regardless of HTTP status (e.g. 429/502/503 or unwrapped error)
 * - HTTP 503 mentioning `/api/hatch/lease-vm` or `lease-vm`
 */
export function isLeaseRejectedError(err: unknown): boolean {
  if (!err) return false
  const { codes, statuses, text } = collectErrorChain(err)
  if (codes.includes('signed_out')) return false
  if (codes.includes('lease_rejected')) return true
  if (EXPLICIT_LEASE_REJECTED_RE.test(text)) return true

  const has503 = statuses.includes(503) || /\b503\b/.test(text)
  if (!has503) return false
  return LEASE_VM_PATH_RE.test(text)
}

/**
 * Normalize a proxy identifier or URL into a credential-free `host:port` key so
 * schemes, usernames, passwords, and query strings never enter quarantine maps or snapshots.
 */
export function normalizeProxyKey(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return ''

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    const rest = schemeMatch[2]!
    try {
      // Use a non-special dummy scheme so explicit default ports like `:80` on https/socks5 are preserved.
      const parsed = new URL(`proxy://${rest}`)
      const host = parsed.hostname.toLowerCase()
      const port = parsed.port || (scheme === 'https' ? '443' : scheme === 'http' ? '80' : '')
      if (host) {
        const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
        return port ? `${formattedHost}:${port}` : formattedHost
      }
    } catch {
      /* fall through to manual stripping */
    }
  }

  let clean = schemeMatch ? schemeMatch[2]! : trimmed
  clean = clean.replace(/[/?#].*$/, '')
  const atIdx = clean.lastIndexOf('@')
  if (atIdx >= 0) clean = clean.slice(atIdx + 1)
  clean = clean.trim()
  if (!clean) return ''

  if (clean.startsWith('[')) {
    const closeIdx = clean.indexOf(']')
    if (closeIdx > 1) {
      const rawHost = clean.slice(1, closeIdx).toLowerCase()
      const rest = clean.slice(closeIdx + 1)
      let canonicalHost = rawHost
      if (isIP(rawHost) === 6) {
        try {
          canonicalHost = new URL(`http://[${rawHost}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase()
        } catch {
          /* keep rawHost */
        }
      }
      if (rest.startsWith(':')) {
        const port = rest.slice(1).split(':')[0]?.trim()
        if (port && /^\d+$/.test(port)) return `[${canonicalHost}]:${port}`
      }
      return `[${canonicalHost}]`
    }
  }

  const parts = clean.split(':')
  if (parts.length >= 2 && /^\d+$/.test(parts[1]!.trim())) {
    const host = parts[0]!.trim().toLowerCase()
    const port = parts[1]!.trim()
    if (host) return `${host}:${port}`
  }

  return clean.toLowerCase()
}

export interface ProxyQuarantineOptions {
  /** Sliding window in ms for counting consecutive strikes (default 10 min). */
  strikeWindowMs?: number
  /** Consecutive failures within window required to quarantine (default 3). */
  strikeThreshold?: number
  /** Base quarantine cooldown in ms on first trip (default 30 min). */
  baseCooldownMs?: number
  /** Maximum quarantine cooldown in ms after exponential backoff (default 4 hours). */
  maxCooldownMs?: number
  /** Maximum number of tracked proxy records kept in memory (default 512). */
  maxRecords?: number
}

export interface ProxyQuarantineFailureResult {
  proxyKey: string
  quarantined: boolean
  trippedNow: boolean
  strikesInWindow: number
  quarantineCount: number
  quarantinedUntil?: number
  cooldownMs?: number
}

export interface ProxyQuarantineEntryView {
  proxyKey: string
  quarantined: boolean
  quarantinedUntil?: number
  remainingMs: number
  strikesInWindow: number
  quarantineCount: number
  lastReason?: string
  lastFailureAt?: number
}

export interface ProxyQuarantineSnapshot {
  at: number
  quarantinedCount: number
  entries: Record<string, ProxyQuarantineEntryView>
}

export type FilteredHealthySlots<T> = T[] & {
  /** True when the fleet-outage floor activated (quarantinedRatio >= 0.8 or all slots quarantined). */
  readonly fleetOutageFallback: boolean
  /** Fraction of input slots currently quarantined (0..1). */
  readonly quarantinedRatio: number
}

interface ProxyQuarantineRecord {
  strikes: number[]
  quarantineCount: number
  quarantinedUntil: number
  lastReason?: string
  lastFailureAt?: number
}

function clampPositiveMs(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return fallback
  return Math.floor(val)
}

function attachFilterMeta<T>(
  list: T[],
  fleetOutageFallback: boolean,
  quarantinedRatio: number
): FilteredHealthySlots<T> {
  Object.defineProperties(list, {
    fleetOutageFallback: { value: fleetOutageFallback, enumerable: false },
    quarantinedRatio: { value: quarantinedRatio, enumerable: false }
  })
  return list as FilteredHealthySlots<T>
}

/**
 * Tracks per-proxy-key (`host:port`) consecutive `lease_rejected` strikes inside a sliding
 * window and quarantines dirty proxies with exponential cooldown (30m -> 60m -> 120m -> 4h max).
 */
export class ProxyQuarantineTracker {
  private readonly strikeWindowMs: number
  private readonly strikeThreshold: number
  private readonly baseCooldownMs: number
  private readonly maxCooldownMs: number
  private readonly maxRecords: number
  private readonly records = new Map<string, ProxyQuarantineRecord>()

  constructor(opts: ProxyQuarantineOptions = {}) {
    this.strikeWindowMs = clampPositiveMs(opts.strikeWindowMs, DEFAULT_STRIKE_WINDOW_MS)
    this.strikeThreshold = Math.max(
      1,
      typeof opts.strikeThreshold === 'number' && Number.isFinite(opts.strikeThreshold)
        ? Math.floor(opts.strikeThreshold)
        : DEFAULT_STRIKE_THRESHOLD
    )
    this.baseCooldownMs = clampPositiveMs(opts.baseCooldownMs, DEFAULT_BASE_COOLDOWN_MS)
    this.maxCooldownMs = Math.max(
      this.baseCooldownMs,
      clampPositiveMs(opts.maxCooldownMs, DEFAULT_MAX_COOLDOWN_MS)
    )
    this.maxRecords = Math.max(1, clampPositiveMs(opts.maxRecords, DEFAULT_MAX_RECORDS))
  }

  private pruneStrikes(strikes: number[], now: number): number[] {
    return strikes.filter(
      (ts) => ts >= now - this.strikeWindowMs && ts <= now + CLOCK_SKEW_TOLERANCE_MS
    )
  }

  private effectiveQuarantineCount(rec: ProxyQuarantineRecord, now: number): number {
    if (rec.quarantineCount <= 0 || rec.quarantinedUntil > now) {
      return rec.quarantineCount
    }
    const lastActivity = Math.max(rec.quarantinedUntil, rec.lastFailureAt ?? 0)
    const idleAfterCooldown = now - lastActivity
    if (idleAfterCooldown < this.baseCooldownMs) {
      return rec.quarantineCount
    }
    const decaySteps = Math.floor(idleAfterCooldown / this.baseCooldownMs)
    return Math.max(0, rec.quarantineCount - decaySteps)
  }

  private evictExpiredAndBound(now: number): void {
    const idleEvictMs = 2 * this.maxCooldownMs
    for (const [key, rec] of this.records.entries()) {
      const quarantined = rec.quarantinedUntil > now
      if (quarantined) continue
      const activeStrikes = this.pruneStrikes(rec.strikes, now)
      const lastActivity = Math.max(rec.quarantinedUntil, rec.lastFailureAt ?? 0)
      if (activeStrikes.length === 0 && now - lastActivity >= idleEvictMs) {
        this.records.delete(key)
      }
    }

    if (this.records.size <= this.maxRecords) return

    const ranked = [...this.records.entries()].sort(([, a], [, b]) => {
      const aQuarantined = a.quarantinedUntil > now ? 1 : 0
      const bQuarantined = b.quarantinedUntil > now ? 1 : 0
      if (aQuarantined !== bQuarantined) return aQuarantined - bQuarantined
      const aLast = Math.max(a.quarantinedUntil, a.lastFailureAt ?? 0)
      const bLast = Math.max(b.quarantinedUntil, b.lastFailureAt ?? 0)
      return aLast - bLast
    })
    const toDrop = this.records.size - this.maxRecords
    for (let i = 0; i < toDrop && i < ranked.length; i++) {
      this.records.delete(ranked[i]![0])
    }
  }

  recordFailure(
    proxyKey: string,
    reason = 'lease_rejected',
    now = Date.now()
  ): ProxyQuarantineFailureResult {
    const key = normalizeProxyKey(proxyKey)
    if (!key) {
      return {
        proxyKey: '',
        quarantined: false,
        trippedNow: false,
        strikesInWindow: 0,
        quarantineCount: 0
      }
    }

    this.evictExpiredAndBound(now)

    let rec = this.records.get(key)
    if (!rec) {
      rec = { strikes: [], quarantineCount: 0, quarantinedUntil: 0 }
      this.records.set(key, rec)
    } else if (rec.quarantinedUntil <= now && rec.quarantineCount > 0) {
      rec.quarantineCount = this.effectiveQuarantineCount(rec, now)
      if (rec.quarantineCount === 0) rec.quarantinedUntil = 0
    }

    rec.lastReason = (reason || 'lease_rejected')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi, '$1***@')
      .replace(/((?:Proxy-)?Authorization\s*:\s*)[^\r\n]+/gi, '$1***')
      .trim()
      .slice(0, 200)
    rec.lastFailureAt = now

    // If already in an active quarantine, preserve existing cooldown without double-escalating
    if (rec.quarantinedUntil > now) {
      rec.strikes = this.pruneStrikes(rec.strikes, now)
      return {
        proxyKey: key,
        quarantined: true,
        trippedNow: false,
        strikesInWindow: rec.strikes.length,
        quarantineCount: rec.quarantineCount,
        quarantinedUntil: rec.quarantinedUntil,
        cooldownMs: rec.quarantinedUntil - now
      }
    }

    rec.strikes = this.pruneStrikes(rec.strikes, now)
    rec.strikes.push(now)

    if (rec.strikes.length >= this.strikeThreshold) {
      rec.quarantineCount += 1
      const exponent = Math.min(rec.quarantineCount - 1, 16)
      const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, exponent))
      rec.quarantinedUntil = now + cooldownMs
      rec.strikes = []
      this.evictExpiredAndBound(now)
      return {
        proxyKey: key,
        quarantined: true,
        trippedNow: true,
        strikesInWindow: 0,
        quarantineCount: rec.quarantineCount,
        quarantinedUntil: rec.quarantinedUntil,
        cooldownMs
      }
    }

    this.evictExpiredAndBound(now)
    return {
      proxyKey: key,
      quarantined: false,
      trippedNow: false,
      strikesInWindow: rec.strikes.length,
      quarantineCount: rec.quarantineCount,
      ...(rec.quarantinedUntil > 0 ? { quarantinedUntil: rec.quarantinedUntil } : {})
    }
  }

  recordSuccess(proxyKey: string): void {
    const key = normalizeProxyKey(proxyKey)
    if (!key) return
    this.records.delete(key)
  }

  isQuarantined(proxyKey: string, now = Date.now()): boolean {
    const key = normalizeProxyKey(proxyKey)
    if (!key) return false
    const rec = this.records.get(key)
    return Boolean(rec && rec.quarantinedUntil > now)
  }

  getLastFailureAt(proxyKey: string): number {
    const key = normalizeProxyKey(proxyKey)
    if (!key) return 0
    return this.records.get(key)?.lastFailureAt ?? 0
  }

  get recordCount(): number {
    return this.records.size
  }

  getSnapshot(now = Date.now()): ProxyQuarantineSnapshot {
    this.evictExpiredAndBound(now)
    const entries: Record<string, ProxyQuarantineEntryView> = {}
    let quarantinedCount = 0

    for (const [key, rec] of this.records.entries()) {
      const activeStrikes = this.pruneStrikes(rec.strikes, now)
      const quarantined = rec.quarantinedUntil > now
      const effectiveCount = this.effectiveQuarantineCount(rec, now)
      if (!quarantined && activeStrikes.length === 0 && effectiveCount === 0) {
        continue
      }
      if (quarantined) quarantinedCount += 1
      entries[key] = {
        proxyKey: key,
        quarantined,
        ...(rec.quarantinedUntil > 0 && (quarantined || effectiveCount > 0)
          ? { quarantinedUntil: rec.quarantinedUntil }
          : {}),
        remainingMs: quarantined ? rec.quarantinedUntil - now : 0,
        strikesInWindow: activeStrikes.length,
        quarantineCount: effectiveCount,
        ...(rec.lastReason ? { lastReason: rec.lastReason } : {}),
        ...(rec.lastFailureAt !== undefined ? { lastFailureAt: rec.lastFailureAt } : {})
      }
    }

    return {
      at: now,
      quarantinedCount,
      entries
    }
  }

  filterHealthySlots<T>(
    slots: readonly T[],
    keyOf: (slot: T) => string,
    now = Date.now()
  ): FilteredHealthySlots<T> {
    if (slots.length === 0) {
      return attachFilterMeta([], false, 0)
    }

    const healthy: T[] = []
    const quarantined: Array<{ slot: T; lastFailureAt: number; idx: number }> = []

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      const key = normalizeProxyKey(keyOf(slot))
      if (key && this.isQuarantined(key, now)) {
        quarantined.push({ slot, lastFailureAt: this.getLastFailureAt(key), idx: i })
      } else {
        healthy.push(slot)
      }
    }

    const quarantinedRatio = quarantined.length / slots.length
    // Fleet-outage floor: if >= 80% (or 100%) of slots are quarantined, fall back safely
    // (healthy first, then least-recently-failed quarantined slots) so a temporary upstream
    // Muse outage can never lock out the entire healthy proxy pool.
    if (quarantined.length > 0 && (healthy.length === 0 || quarantinedRatio >= FLEET_OUTAGE_RATIO_FLOOR)) {
      quarantined.sort((a, b) => a.lastFailureAt - b.lastFailureAt || a.idx - b.idx)
      return attachFilterMeta(
        [...healthy, ...quarantined.map((q) => q.slot)],
        true,
        quarantinedRatio
      )
    }

    return attachFilterMeta(healthy, false, quarantinedRatio)
  }

  reset(): void {
    this.records.clear()
  }
}

// --- Shared / Failover Exit-IP Collision Detection ---

/**
 * Canonicalize an IPv4/IPv6 exit address for deterministic collision detection:
 * validates via `isIP`, lowercases, compresses IPv6 via WHATWG `URL`, and strips
 * IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`) prefixes.
 */
export function canonicalizeExitIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let cleaned = raw.trim().toLowerCase()
  if (!cleaned) return null
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  const version = isIP(cleaned)
  if (version === 0) return null
  if (version === 4) return cleaned

  let canonical = cleaned
  try {
    canonical = new URL(`http://[${cleaned}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return null
  }

  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(canonical)
  if (mappedDotted && isIP(mappedDotted[1]!) === 4) {
    return mappedDotted[1]!
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(canonical)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16)
    const lo = parseInt(mappedHex[2]!, 16)
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    if (isIP(ipv4) === 4) return ipv4
  }
  return canonical
}

export interface DuplicateExitIpAnnotation {
  duplicateExitIp: boolean
  sharedWith: string[]
}

export interface DuplicateExitIpReport<T extends { ok: boolean; exitIp?: string }> {
  duplicateIps: Record<string, string[]>
  annotations: Record<string, DuplicateExitIpAnnotation>
  results: Record<string, T & DuplicateExitIpAnnotation>
}

/**
 * Identify all successful proxy probe results whose canonical `exitIp` appears across >= 2 distinct
 * slots (e.g. provider failover IPs such as `198.51.100.136`) and return both the duplicate IP
 * map and per-slot annotations without mutating input objects.
 */
export function annotateDuplicateExitIps<T extends { ok: boolean; exitIp?: string }>(
  results: Record<string, T>
): DuplicateExitIpReport<T> {
  const slotsByIp = new Map<string, string[]>()
  const slotToNormIp = new Map<string, string>()

  for (const [slotId, res] of Object.entries(results)) {
    if (!res || !res.ok) continue
    const canonical = canonicalizeExitIp(res.exitIp)
    if (!canonical) continue
    slotToNormIp.set(slotId, canonical)
    const bucket = slotsByIp.get(canonical)
    if (bucket) {
      bucket.push(slotId)
    } else {
      slotsByIp.set(canonical, [slotId])
    }
  }

  const duplicateIps: Record<string, string[]> = {}
  const duplicateSlotMap = new Map<string, string[]>()

  for (const [canonical, slotIds] of slotsByIp.entries()) {
    if (slotIds.length >= 2) {
      duplicateIps[canonical] = [...slotIds]
      duplicateSlotMap.set(canonical, slotIds)
    }
  }

  const annotations: Record<string, DuplicateExitIpAnnotation> = {}
  const annotatedResults: Record<string, T & DuplicateExitIpAnnotation> = {}

  for (const [slotId, res] of Object.entries(results)) {
    const norm = slotToNormIp.get(slotId)
    const peers = norm ? duplicateSlotMap.get(norm) : undefined
    const annotation: DuplicateExitIpAnnotation = peers
      ? {
          duplicateExitIp: true,
          sharedWith: peers.filter((id) => id !== slotId)
        }
      : {
          duplicateExitIp: false,
          sharedWith: []
        }
    annotations[slotId] = annotation
    annotatedResults[slotId] = {
      ...res,
      duplicateExitIp: annotation.duplicateExitIp,
      sharedWith: [...annotation.sharedWith]
    }
  }

  return {
    duplicateIps,
    annotations,
    results: annotatedResults
  }
}
