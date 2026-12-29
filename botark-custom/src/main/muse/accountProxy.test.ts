import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeAllLocalProxyBridges } from '../localProxyBridge'

const dir = mkdtempSync(join(tmpdir(), 'bothub-proxy-'))
const setProxy = vi.fn(async (_cfg: unknown) => undefined)
const closeAllConnections = vi.fn(async () => undefined)
let encryptionAvailable = true

vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => encryptionAvailable,
    encryptStringAsync: async (plain: string) => Buffer.from(`ok:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => {
      const s = buf.toString('utf8')
      if (!s.startsWith('ok:')) throw new Error('bad key')
      return { result: s.slice(3), shouldReEncrypt: false }
    }
  },
  session: {
    fromPartition: (() => {
      const sessions = new Map<string, { setProxy: typeof setProxy; closeAllConnections: typeof closeAllConnections }>()
      return (partition: string) => {
        if (!sessions.has(partition)) sessions.set(partition, { setProxy, closeAllConnections })
        return sessions.get(partition)
      }
    })()
  }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => `persist:test-${id}` }))

const {
  applyAllStoredProxies,
  applyProxyToPartition,
  assignProxyPoolToAccounts,
  buildAccountProxyUrl,
  importProxyPool,
  isAccountProxyQuarantined,
  listProxyPool,
  loadAccountProxyUrl,
  loadProxyConfig,
  parseProxyLine,
  ProxyConfigUnreadableError,
  proxyQuarantineTracker,
  recordAccountProxyLeaseFailure,
  recordAccountProxySuccess,
  releaseProxyPoolAccount,
  saveProxyConfig,
  testAccountProxy,
  testProxyPoolItems
} = await import('./accountProxy')

afterAll(async () => {
  await closeAllLocalProxyBridges()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  setProxy.mockClear()
  closeAllConnections.mockClear()
  encryptionAvailable = true
  proxyQuarantineTracker.reset()
  writeFileSync(join(dir, 'muse-account-proxy.json'), JSON.stringify({ acc1: { enc: 'AAAA' } }))
  writeFileSync(join(dir, 'muse-proxy-pool.json'), '[]')
})

describe('account proxy fails closed', () => {
  it('does not close active connections on repeated or concurrent proxy preparation', async () => {
    const accountId = 'concurrent-hark-requests'
    await Promise.all([applyProxyToPartition(accountId), applyProxyToPartition(accountId)])
    expect(setProxy).toHaveBeenCalledTimes(1)
    expect(closeAllConnections).toHaveBeenCalledTimes(1)

    await applyProxyToPartition(accountId)
    expect(closeAllConnections).toHaveBeenCalledTimes(1)

    await applyProxyToPartition(accountId, { mode: 'socks5', host: '127.0.0.1', port: 1080 })
    expect(setProxy).toHaveBeenLastCalledWith(expect.objectContaining({ proxyRules: 'socks5://127.0.0.1:1080' }))
    expect(closeAllConnections).toHaveBeenCalledTimes(2)
  })

  it('does not report direct when a stored proxy cannot be decrypted', async () => {
    await expect(loadProxyConfig('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
    encryptionAvailable = false
    await expect(loadProxyConfig('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
  })

  it('blocks the partition instead of going direct', async () => {
    await expect(applyProxyToPartition('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
    expect(setProxy).toHaveBeenCalledWith(expect.objectContaining({ proxyRules: 'http://127.0.0.1:9' }))
  })

  it('accounts without a proxy use system network stack', async () => {
    await expect(loadProxyConfig('nobody')).resolves.toEqual({ mode: 'direct' })
    await applyProxyToPartition('nobody')
    expect(setProxy).toHaveBeenCalledWith({ mode: 'system' })
  })

  it('applies every stored account at startup without throwing', async () => {
    const log = vi.fn()
    await applyAllStoredProxies(log)
    expect(setProxy.mock.calls.length).toBeGreaterThanOrEqual(1)
    for (const [cfg] of setProxy.mock.calls) expect(cfg).toMatchObject({ proxyRules: 'http://127.0.0.1:9' })
    expect(log).toHaveBeenCalledOnce()
  })
})

describe('HTTPS and authenticated proxy support', () => {
  it('preserves https:// scheme in parseProxyLine and buildAccountProxyUrl instead of turning it into http', () => {
    expect(parseProxyLine('https://alice:s3cr3t@proxy.example.com:8443')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: 8443,
      username: 'alice',
      password: 's3cr3t'
    })
    expect(parseProxyLine('https://proxy.example.com')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: 443,
      username: undefined,
      password: undefined
    })
    expect(parseProxyLine('https://gate.provider.com:7000:user1:pass:word')).toEqual({
      mode: 'https',
      host: 'gate.provider.com',
      port: 7000,
      username: 'user1',
      password: 'pass:word'
    })
    expect(parseProxyLine('user:p@ss%99@1.2.3.4:1080', 'socks5')).toEqual({
      mode: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'user',
      password: 'p@ss%99'
    })
    expect(
      buildAccountProxyUrl({
        mode: 'https',
        host: 'proxy.example.com',
        port: 8443,
        username: 'alice',
        password: 'p@ss'
      })
    ).toBe('https://alice:p%40ss@proxy.example.com:8443')
  })

  it('auto-upgrades mode to https when a full https:// URL is saved via host field', async () => {
    const view = await saveProxyConfig('acc_https', {
      mode: 'http',
      host: 'https://u1:p1@tls-proxy.example.com:8443'
    })
    expect(view).toEqual({
      mode: 'https',
      host: 'tls-proxy.example.com',
      port: 8443,
      username: 'u1',
      hasPassword: true
    })
    // Chromium partition gets a loopback bridge URL rather than raw credentials or plain http
    expect(setProxy).toHaveBeenCalledWith({
      proxyRules: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      proxyBypassRules: '<local>'
    })
    expect(closeAllConnections).toHaveBeenCalled()
  })

  it('maps unauthenticated socks5h to socks5:// for Chromium proxyRules', async () => {
    await applyProxyToPartition('acc_s5h', {
      mode: 'socks5h',
      host: '127.0.0.1',
      port: 1080
    })
    expect(setProxy).toHaveBeenCalledWith({
      proxyRules: 'socks5://127.0.0.1:1080',
      proxyBypassRules: '<local>'
    })
  })
})

describe('saved credentials and pool ownership', () => {
  const original = { mode: 'http', host: 'proxy.example.com', port: 8080, username: 'alice', password: 'saved' } as const

  it('keeps a blank password only for the same normalized proxy identity', async () => {
    await saveProxyConfig('credentials', original)
    await expect(saveProxyConfig('credentials', {
      mode: 'socks5', host: ' HTTP://alice@PROXY.EXAMPLE.COM:8080 ', password: ''
    })).resolves.toMatchObject({ hasPassword: true })

    for (const change of [
      { mode: 'socks5' } as const, { host: 'other.example.com' }, { port: 8081 }, { username: 'bob' }, { username: '' }
    ]) {
      await saveProxyConfig('credentials', original)
      const view = await saveProxyConfig('credentials', { ...original, ...change, password: '' })
      expect(view.hasPassword).toBe(false)
      expect((await loadProxyConfig('credentials')).password).toBeUndefined()
    }
  })

  it('serializes release and reassignment through partition setup', async () => {
    await importProxyPool('http://proxy.example.com:8080')
    await assignProxyPoolToAccounts(['pool-owner'])
    let finishRelease!: () => void
    let enteredRelease!: () => void
    const entered = new Promise<void>((resolve) => { enteredRelease = resolve })
    setProxy.mockImplementationOnce(async () => {
      enteredRelease()
      await new Promise<void>((resolve) => { finishRelease = resolve })
    })
    const release = releaseProxyPoolAccount('pool-owner')
    await entered
    const reassign = assignProxyPoolToAccounts(['pool-owner'])
    finishRelease()
    await Promise.all([release, reassign])
    expect(await listProxyPool()).toMatchObject([{ assignedAccountId: 'pool-owner' }])
    expect(await loadProxyConfig('pool-owner')).toMatchObject({ host: 'proxy.example.com', port: 8080 })
    expect(setProxy).toHaveBeenLastCalledWith(expect.objectContaining({ proxyRules: 'http://proxy.example.com:8080' }))
  })

  it('releases a pool slot without deleting a newer manually saved configuration', async () => {
    await importProxyPool('http://proxy.example.com:8080')
    await assignProxyPoolToAccounts(['pool-manual'])
    await saveProxyConfig('pool-manual', { mode: 'http', host: 'manual.example.com', port: 9999 })
    await releaseProxyPoolAccount('pool-manual')
    expect((await listProxyPool())[0]?.assignedAccountId).toBeUndefined()
    expect(await loadProxyConfig('pool-manual')).toMatchObject({ host: 'manual.example.com', port: 9999 })
  })

  it('tests account proxy drafts reusing saved encrypted password and fails closed on unreadable config', async () => {
    await saveProxyConfig('probe-acc', {
      mode: 'http',
      host: 'proxy.example.com',
      port: 8080,
      username: 'alice',
      password: 'saved-secret'
    })
    const seenProxyUrls: Array<string | undefined> = []
    const fetchImpl = vi.fn(async (proxyUrl: string | undefined) => {
      seenProxyUrls.push(proxyUrl)
      return new Response('ip=198.51.100.9\nloc=SG\n', { status: 200 })
    })

    const draftResult = await testAccountProxy(
      'probe-acc',
      { mode: 'http', host: 'proxy.example.com', port: 8080, username: 'alice', password: '' },
      { probeUrls: ['https://www.cloudflare.com/cdn-cgi/trace'], fetchImpl }
    )
    expect(draftResult.ok).toBe(true)
    expect(draftResult.country).toBe('SG')
    expect(draftResult.exitIp).toBe('198.51.100.9')
    expect(seenProxyUrls).toEqual(['http://alice:saved-secret@proxy.example.com:8080'])

    // Unreadable stored proxy fails closed cleanly in testAccountProxy.
    const unreadable = await testAccountProxy('acc1', undefined, { fetchImpl })
    expect(unreadable.ok).toBe(false)
    expect(unreadable.error).toContain('代理配置无法读取')

    // Batch pool probe tests all pool entries with decrypted credentials.
    const imported = await importProxyPool('socks5://u:p@10.0.0.1:1080\nhttp://10.0.0.2:7890')
    const poolRes = await testProxyPoolItems(undefined, {
      probeUrls: ['https://www.cloudflare.com/cdn-cgi/trace'],
      fetchImpl
    })
    expect(Object.keys(poolRes)).toEqual(imported.items.map((i) => i.id))
    expect(Object.values(poolRes).every((r) => r.ok)).toBe(true)
    expect(seenProxyUrls).toContain('socks5://u:p@10.0.0.1:1080')
    expect(seenProxyUrls).toContain('http://10.0.0.2:7890')
  })
})

describe('account proxy read caching', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('decrypts once per stored ciphertext and picks up external file updates immediately', async () => {
    const decryptSpy = vi.spyOn(safeStorage, 'decryptStringAsync')
    await saveProxyConfig('cached-acc', { mode: 'http', host: 'one.example.com', port: 8080 })
    decryptSpy.mockClear()

    expect(await loadAccountProxyUrl('cached-acc')).toBe('http://one.example.com:8080')
    expect(await loadAccountProxyUrl('cached-acc')).toBe('http://one.example.com:8080')
    expect(decryptSpy).toHaveBeenCalledTimes(1)

    // Simulate an external writer replacing the store file (same path, new inode + mtime).
    const replacement = {
      'cached-acc': { enc: Buffer.from(`ok:${JSON.stringify({ mode: 'http', host: 'two.example.com', port: 9090 })}`).toString('base64') }
    }
    const tmp = join(dir, 'external-proxy.json')
    writeFileSync(tmp, JSON.stringify(replacement))
    renameSync(tmp, join(dir, 'muse-account-proxy.json'))

    expect(await loadAccountProxyUrl('cached-acc')).toBe('http://two.example.com:9090')
    expect(decryptSpy).toHaveBeenCalledTimes(2)
  })

  it('still fails closed when encryption becomes unavailable after a cached read', async () => {
    await saveProxyConfig('locked-acc', { mode: 'http', host: 'secure.example.com', port: 8080 })
    expect(await loadProxyConfig('locked-acc')).toMatchObject({ host: 'secure.example.com' })
    encryptionAvailable = false
    await expect(loadProxyConfig('locked-acc')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
  })
})

describe('account proxy quarantine & duplicate exit-IP wiring', () => {
  it('merges duplicateExitIp and sharedWith into testProxyPoolItems results', async () => {
    const imported = await importProxyPool(
      'http://10.1.0.1:8080\nhttp://10.1.0.2:8080\nhttp://10.1.0.3:8080'
    )
    const [id1, id2, id3] = imported.items.map((i) => i.id) as [string, string, string]
    const fetchImpl = vi.fn(async (proxyUrl: string | undefined) => {
      if (proxyUrl?.includes('10.1.0.3')) {
        return new Response('ip=198.51.100.33\nloc=JP\n', { status: 200 })
      }
      // Slots 1 and 2 resolve to the same canonical failover exit IP (including ::ffff: mapped IPv6)
      const ip = proxyUrl?.includes('10.1.0.2') ? '::ffff:198.51.100.136' : '198.51.100.136'
      return new Response(`ip=${ip}\nloc=US\n`, { status: 200 })
    })

    const results = await testProxyPoolItems(undefined, {
      probeUrls: ['https://www.cloudflare.com/cdn-cgi/trace'],
      fetchImpl
    })

    expect(results[id1]).toMatchObject({ ok: true, duplicateExitIp: true, sharedWith: [id2] })
    expect(results[id2]).toMatchObject({ ok: true, duplicateExitIp: true, sharedWith: [id1] })
    expect(results[id3]).toMatchObject({ ok: true, duplicateExitIp: false, sharedWith: [] })
  })

  it('tracks quarantine by credential-free host:port and prefers healthy free pool slots in assignProxyPoolToAccounts', async () => {
    await saveProxyConfig('acc-bad', {
      mode: 'socks5',
      host: 'dirty.proxy.test',
      port: 1080,
      username: 'secret-user',
      password: 'secret-password'
    })

    const now = Date.now()
    await recordAccountProxyLeaseFailure('acc-bad', 'lease_rejected', now)
    await recordAccountProxyLeaseFailure('acc-bad', 'lease_rejected', now + 100)
    const tripped = await recordAccountProxyLeaseFailure('acc-bad', 'lease_rejected', now + 200)
    expect(tripped?.quarantined).toBe(true)
    expect(tripped?.proxyKey).toBe('dirty.proxy.test:1080')
    const snapshotJson = JSON.stringify(proxyQuarantineTracker.getSnapshot(now + 300))
    expect(snapshotJson).not.toContain('secret-user')
    expect(snapshotJson).not.toContain('secret-password')

    // Pool has dirty slot first, healthy slots second & third -> new account must receive healthy slot
    await importProxyPool(
      'socks5://u:p@dirty.proxy.test:1080\nsocks5://u:p@clean1.proxy.test:1080\nsocks5://u:p@clean2.proxy.test:1080'
    )
    const assigned1 = await assignProxyPoolToAccounts(['new-acc-1'])
    expect(assigned1.assignedCount).toBe(1)
    expect(await loadProxyConfig('new-acc-1')).toMatchObject({ host: 'clean1.proxy.test', port: 1080 })

    // When all healthy slots are used, fallback assigns remaining slot gracefully rather than failing
    const assignedAll = await assignProxyPoolToAccounts(['new-acc-1', 'new-acc-2', 'new-acc-3'])
    expect(assignedAll.assignedCount).toBe(3)
    expect(await loadProxyConfig('new-acc-2')).toMatchObject({ host: 'clean2.proxy.test', port: 1080 })
    expect(await loadProxyConfig('new-acc-3')).toMatchObject({ host: 'dirty.proxy.test', port: 1080 })

    // recordAccountProxySuccess clears quarantine cleanly
    await recordAccountProxySuccess('acc-bad')
    expect(proxyQuarantineTracker.isQuarantined('dirty.proxy.test:1080', now + 500)).toBe(false)
    expect(await isAccountProxyQuarantined('acc-bad', now + 500)).toBe(false)
  })

  it('evicts an actively quarantined held slot onto a healthy free slot during assignProxyPoolToAccounts and scrubs credentials in testAccountProxy', async () => {
    await importProxyPool(
      'socks5://u:p@held-dirty.proxy.test:1080\nsocks5://u:p@free-clean.proxy.test:1080'
    )
    // Initially acc-rotate holds held-dirty.proxy.test:1080
    await assignProxyPoolToAccounts(['acc-rotate'])
    expect(await loadProxyConfig('acc-rotate')).toMatchObject({ host: 'held-dirty.proxy.test', port: 1080 })
    expect(await isAccountProxyQuarantined('acc-rotate')).toBe(false)

    // Quarantine held-dirty.proxy.test:1080 with 3 strikes
    const now = Date.now()
    await recordAccountProxyLeaseFailure('acc-rotate', 'lease_rejected', now)
    await recordAccountProxyLeaseFailure('acc-rotate', 'lease_rejected', now + 100)
    const tripped = await recordAccountProxyLeaseFailure('acc-rotate', 'lease_rejected', now + 200)
    expect(tripped?.quarantined).toBe(true)
    expect(await isAccountProxyQuarantined('acc-rotate', now + 300)).toBe(true)

    // Re-running assignProxyPoolToAccounts must evict the quarantined held slot onto free-clean without dropping to direct
    setProxy.mockClear()
    const rotated = await assignProxyPoolToAccounts(['acc-rotate'])
    expect(rotated.assignedCount).toBe(1)
    expect(await loadProxyConfig('acc-rotate')).toMatchObject({ host: 'free-clean.proxy.test', port: 1080 })
    expect(await isAccountProxyQuarantined('acc-rotate')).toBe(false)
    // Must never briefly apply direct/system proxy during rotation
    expect(setProxy.mock.calls.some(([cfg]) => (cfg as { mode?: string })?.mode === 'system')).toBe(false)
    // Old dirty slot is now unassigned in pool
    const poolAfter = await listProxyPool()
    expect(poolAfter.find((i) => i.host === 'held-dirty.proxy.test')?.assignedAccountId).toBeUndefined()
    expect(poolAfter.find((i) => i.host === 'free-clean.proxy.test')?.assignedAccountId).toBe('acc-rotate')

    // testAccountProxy scrubs embedded user:pass@ URLs and Authorization headers from thrown errors
    const leakedRes = await testAccountProxy(
      'acc-rotate',
      { mode: 'http', host: 'proxy.example.com', port: 8080, username: 'alice', password: 'top-secret-password' },
      {
        probeUrls: ['https://www.cloudflare.com/cdn-cgi/trace'],
        fetchImpl: async () => {
          throw new Error(
            'connect failed via http://alice:top-secret-password@proxy.example.com:8080 with Proxy-Authorization: Basic YWxpY2U6dG9wLXNlY3JldA=='
          )
        }
      }
    )
    expect(leakedRes.ok).toBe(false)
    expect(leakedRes.error).not.toContain('top-secret-password')
    expect(leakedRes.error).not.toContain('YWxpY2U6dG9wLXNlY3JldA==')
    expect(leakedRes.error).toContain('http://***@proxy.example.com:8080')
    expect(leakedRes.error).toContain('Proxy-Authorization: ***')
  })
})
