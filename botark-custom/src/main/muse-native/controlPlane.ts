/**
 * muse.ai HTTPS control plane: wake / lease / token / notary.
 * Uses the account partition's own cookies via `session.fetch` — this module
 * never reads, stores or logs cookie or token values.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { buildChromeClientHints, chromeVersionFromUserAgent, cleanChromeUserAgentForGoogle, inferPlatformFromUa } from '../googleOAuthUaGuard'

const ORIGIN = 'https://muse.ai'

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

export interface GatewayCreds {
  vmId: string
  vmName: string
  gatewayUrl: string
  authToken: string
  notaryToken?: string
}

export type MuseControlPlaneErrorCode = 'signed_out' | 'vm_unavailable' | 'cvm_required' | 'lease_rejected' | 'http'

export class MuseControlPlaneError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: MuseControlPlaneErrorCode,
    readonly explicitLeaseRejected?: boolean
  ) {
    super(message)
    this.name = 'MuseControlPlaneError'
  }
}

const LEASE_REJECTED_RE = /lease[_ -]?rejected/i

function extractControlPlaneErrorInfo(
  json: Record<string, unknown>,
  rawText: string
): { summary: string; explicitLeaseRejected: boolean } {
  const errObj =
    json['error'] && typeof json['error'] === 'object' && !Array.isArray(json['error'])
      ? (json['error'] as Record<string, unknown>)
      : undefined
  const candidates = [
    typeof errObj?.['code'] === 'string' ? errObj['code'] : '',
    typeof errObj?.['message'] === 'string' ? errObj['message'] : '',
    typeof json['error'] === 'string' ? json['error'] : '',
    typeof json['code'] === 'string' ? json['code'] : '',
    typeof json['message'] === 'string' ? json['message'] : '',
    typeof json['status'] === 'string' ? json['status'] : ''
  ]
  const rawSlice = rawText.slice(0, 4096)
  const explicitLeaseRejected =
    candidates.some((c) => Boolean(c) && LEASE_REJECTED_RE.test(c)) || LEASE_REJECTED_RE.test(rawSlice)
  const primary =
    (typeof json['error'] === 'string' && json['error'].trim()) ||
    (typeof errObj?.['message'] === 'string' && errObj['message'].trim()) ||
    (typeof errObj?.['code'] === 'string' && errObj['code'].trim()) ||
    (typeof json['message'] === 'string' && json['message'].trim()) ||
    (typeof json['code'] === 'string' && json['code'].trim()) ||
    (typeof json['status'] === 'string' && LEASE_REJECTED_RE.test(json['status']) ? json['status'].trim() : '') ||
    ''
  return {
    summary: primary.slice(0, 120),
    explicitLeaseRejected
  }
}

function vmIdFromGateway(url: string): string | null {
  const m = /^wss:\/\/([a-z0-9-]{8,64})\.metaaivm\.com\/?/i.exec(url.trim())
  return m ? m[1]!.toLowerCase() : null
}

function extractValidVmLease(
  d: Record<string, unknown>
): { vmId: string; vmName: string; gatewayUrl: string } | null {
  const gatewayUrl = typeof d['gatewayUrl'] === 'string' ? (d['gatewayUrl'] as string) : ''
  const vmName = typeof d['vmName'] === 'string' ? (d['vmName'] as string) : ''
  const vmId = (typeof d['vmId'] === 'string' && d['vmId']) || vmIdFromGateway(gatewayUrl) || vmName
  if (d['status'] === 'assigned' && gatewayUrl && vmId) {
    return { vmId: String(vmId), vmName: vmName || String(vmId), gatewayUrl }
  }
  return null
}

export interface MuseControlPlaneOptions {
  userAgent?: string
}

export class MuseControlPlane {
  private lease: { vmId: string; vmName: string; gatewayUrl: string } | null = null
  private wakeRetry = 0
  private readonly userAgent: string
  private readonly clientHints: ReturnType<typeof buildChromeClientHints>

  constructor(private readonly fetchFn: FetchFn, opts: MuseControlPlaneOptions = {}) {
    this.userAgent = opts.userAgent || cleanChromeUserAgentForGoogle('')
    this.clientHints = buildChromeClientHints(chromeVersionFromUserAgent(this.userAgent), inferPlatformFromUa(this.userAgent))
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    let lastErr: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await delay(300 * attempt, undefined, { signal })
      signal?.throwIfAborted()
      try {
        const res = await this.fetchFn(ORIGIN + path, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
            Origin: ORIGIN,
            Referer: ORIGIN + '/',
            'User-Agent': this.userAgent,
            'Sec-Ch-Ua': this.clientHints.secChUa,
            'Sec-Ch-Ua-Mobile': '?0',
            'Sec-Ch-Ua-Platform': this.clientHints.secChUaPlatform,
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty'
          },
          body: JSON.stringify(body ?? {}),
          signal
        })
        let rawText = ''
        try {
          rawText = await res.text()
        } catch {
          /* unreadable body */
        }
        let json: Record<string, unknown> = {}
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              json = parsed as Record<string, unknown>
            }
          } catch {
            /* non-JSON */
          }
        }
        signal?.throwIfAborted()
        if (res.status === 401 || res.status === 403) {
          throw new MuseControlPlaneError(`${path}: not signed in (${res.status})`, res.status, 'signed_out')
        }
        const { summary: err, explicitLeaseRejected } = extractControlPlaneErrorInfo(json, rawText)
        const isLeaseVmPath = path === '/api/hatch/lease-vm'
        if (isLeaseVmPath && !res.ok && explicitLeaseRejected) {
          const detail = err
            ? LEASE_REJECTED_RE.test(err)
              ? err
              : `lease_rejected: ${err}`
            : 'lease_rejected'
          throw new MuseControlPlaneError(
            `${path}: HTTP ${res.status} ${detail}`,
            res.status,
            'lease_rejected',
            true
          )
        }
        if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < 2) {
          lastErr = new MuseControlPlaneError(
            `${path}: HTTP ${res.status}`,
            res.status,
            isLeaseVmPath && res.status === 503 ? 'lease_rejected' : 'http',
            false
          )
          continue
        }
        if (!res.ok) {
          const code: MuseControlPlaneErrorCode =
            isLeaseVmPath && res.status === 503 ? 'lease_rejected' : 'http'
          throw new MuseControlPlaneError(
            `${path}: HTTP ${res.status}${err ? ` ${err}` : ''}`,
            res.status,
            code,
            false
          )
        }
        if (isLeaseVmPath && !extractValidVmLease(json) && explicitLeaseRejected) {
          const detail = err
            ? LEASE_REJECTED_RE.test(err)
              ? err
              : `lease_rejected: ${err}`
            : 'lease_rejected'
          throw new MuseControlPlaneError(
            `${path}: HTTP ${res.status} ${detail}`,
            res.status,
            'lease_rejected',
            true
          )
        }
        return json
      } catch (err) {
        signal?.throwIfAborted()
        lastErr = err
        if (err instanceof MuseControlPlaneError) throw err
        if (attempt >= 2) throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new MuseControlPlaneError(`${path}: failed`, undefined, 'http')
  }

  async authCheck(): Promise<{ ok: boolean; viewerId: string }> {
    const d = await this.post('/api/auth/check', {})
    return { ok: d['ok'] === true, viewerId: String(d['viewer_id'] ?? '') }
  }

  async wake(signal?: AbortSignal): Promise<void> {
    try {
      await this.post('/api/hatch/vm/wake', { vm_id: this.lease?.vmId, retry_count: this.wakeRetry++ }, signal)
    } catch {
      signal?.throwIfAborted()
    }
  }

  async leaseVm(signal?: AbortSignal): Promise<{ vmId: string; vmName: string; gatewayUrl: string }> {
    let last: unknown
    for (const vmType of ['standard', 'hatch_vm']) {
      try {
        const d = await this.post('/api/hatch/lease-vm', { vmType }, signal)
        signal?.throwIfAborted()
        const leased = extractValidVmLease(d)
        if (leased) {
          this.lease = leased
          return this.lease
        }
        last = new MuseControlPlaneError(`lease-vm: status ${String(d['status'] ?? 'unknown')}`, undefined, 'vm_unavailable')
      } catch (e) {
        signal?.throwIfAborted()
        if (
          e instanceof MuseControlPlaneError &&
          (e.code === 'signed_out' || (e.code === 'lease_rejected' && e.explicitLeaseRejected === true))
        ) {
          throw e
        }
        last = e
      }
    }
    throw last instanceof Error ? last : new MuseControlPlaneError('lease-vm failed', undefined, 'vm_unavailable')
  }

  /** Full credential fetch for a Noise connect. */
  async credentials(opts: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<GatewayCreds> {
    const { signal } = opts
    await this.wake(signal)
    const lease = this.lease && !opts.forceRefresh ? this.lease : await this.leaseVm(signal)
    const body: Record<string, unknown> = { vmAddress: lease.gatewayUrl, vmName: lease.vmName }
    if (opts.forceRefresh) body['force_refresh'] = true
    const t = await this.post('/api/hatch/token', body, signal)
    const authToken = typeof t['token'] === 'string' ? (t['token'] as string) : ''
    if (!authToken) throw new MuseControlPlaneError('hatch/token: no token', undefined, 'http')
    let notaryToken = typeof t['notary_token'] === 'string' ? (t['notary_token'] as string) : undefined
    if (!notaryToken) {
      try {
        const n = await this.post('/api/hatch/noise-notary-token', { vmName: lease.vmName }, signal)
        const v = n['notaryToken'] ?? n['notary_token']
        if (typeof v === 'string' && v.trim()) notaryToken = v.trim()
      } catch {
        signal?.throwIfAborted()
      }
    }
    // delegation.* notary tokens need a client-side endorsement (CVM path); skip them.
    if (notaryToken?.startsWith('delegation.')) notaryToken = undefined
    return { ...lease, authToken, notaryToken }
  }
}
