import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { VAULT_CHANNELS } from '@shared/ipc'

const dir = mkdtempSync(join(tmpdir(), 'bothub-vault-'))
let encryptionAvailable = true
let useFixedKey = false

const encrypt = vi.fn(async (plain: string): Promise<Buffer> => Buffer.from(`enc:${plain}`, 'utf8'))
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  app: {
    getPath: () => dir,
    isPackaged: false
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler)
  },
  safeStorage: {
    isEncryptionAvailable: () => encryptionAvailable,
    isAsyncEncryptionAvailable: async () => encryptionAvailable,
    getSelectedStorageBackend: () => useFixedKey ? 'basic_text' : 'gnome_libsecret',
    encryptStringAsync: encrypt,
    decryptStringAsync: async (buf: Buffer) => {
      const str = buf.toString('utf8')
      if (!str.startsWith('enc:')) throw new Error('corrupt ciphertext')
      return { result: str.slice(4), shouldReEncrypt: false }
    }
  },
  session: {
    fromPartition: () => ({ setProxy: vi.fn(async () => undefined) })
  }
}))

vi.mock('./webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:bothub-account-${id}`
}))

const {
  buildAutoPilotStandingPolicy,
  clearAllVaultSecrets,
  deleteVaultSecret,
  getSecurityVaultStatus,
  getVaultSecret,
  hardenVaultFilePermissions,
  normalizeSharedBoardPath,
  registerVaultIpc,
  setVaultSecret,
  startSharedHubEventBridge
} = await import('./securityVault')
registerVaultIpc()

afterAll(() => rmSync(dir, { recursive: true, force: true }))

beforeEach(async () => {
  encryptionAvailable = true
  useFixedKey = false
  encrypt.mockClear()
  await clearAllVaultSecrets()
})

describe('securityVault', () => {
  it('encrypts secrets via safeStorage with 0600 permissions and never writes plaintext', async () => {
    const secret = 'sensitive-dot-memory-snapshot-markdown'
    const res = await setVaultSecret('dot.memory.draft', secret)
    expect(res.ok).toBe(true)
    expect(res.encrypted).toBe(true)

    const diskRaw = readFileSync(join(dir, 'bothub-vault.json'), 'utf8')
    expect(diskRaw).not.toContain(secret)

    if (process.platform !== 'win32') {
      const mode = statSync(join(dir, 'bothub-vault.json')).mode & 0o777
      expect(mode).toBe(0o600)
    }

    await expect(getVaultSecret('dot.memory.draft')).resolves.toBe(secret)
    await deleteVaultSecret('dot.memory.draft')
    await expect(getVaultSecret('dot.memory.draft')).resolves.toBeNull()
  })

  it('fails closed when safeStorage is unavailable', async () => {
    encryptionAvailable = false
    await expect(setVaultSecret('dot.memory.draft', 'secret')).rejects.toThrow(/safeStorage/)
  })

  it('reports the Linux fixed-key fallback as unavailable and refuses to store secrets with it', async () => {
    const path = join(dir, 'bothub-vault.json')
    writeFileSync(path, JSON.stringify({ 'legacy.secret': { enc: Buffer.from('enc:saved').toString('base64'), updatedAtMs: 1 } }))
    useFixedKey = true
    expect((await getSecurityVaultStatus()).keychainAvailable).toBe(false)
    await expect(setVaultSecret('dot.memory.draft', 'secret')).rejects.toThrow(/safeStorage/)
    expect(encrypt).not.toHaveBeenCalled()
    await expect(getVaultSecret('legacy.secret')).resolves.toBe('saved')
  })

  it('clears only public keys through renderer IPC', async () => {
    await setVaultSecret('internal.slack.tokens', 'private')
    await setVaultSecret('dot.memory.draft', 'public')

    await expect(handlers.get(VAULT_CHANNELS.clearAll)!(undefined)).resolves.toEqual({ ok: true })
    await expect(getVaultSecret('dot.memory.draft')).resolves.toBeNull()
    await expect(getVaultSecret('internal.slack.tokens')).resolves.toBe('private')
    await expect(handlers.get(VAULT_CHANNELS.deleteSecret)!(undefined, ' internal.slack.tokens ')).rejects.toThrow('Private vault key')

    await clearAllVaultSecrets()
    await expect(getVaultSecret('internal.slack.tokens')).resolves.toBeNull()
  })

  it('serializes set, delete and clear before starting asynchronous encryption', async () => {
    let resolveFirst!: (value: Buffer) => void
    const first = new Promise<Buffer>((resolve) => { resolveFirst = resolve })
    encrypt.mockImplementationOnce(() => first)
    const set = setVaultSecret('pending.secret', 'first')
    const del = deleteVaultSecret('pending.secret')
    const clear = handlers.get(VAULT_CHANNELS.clearAll)!(undefined)
    const replace = setVaultSecret('pending.secret', 'latest')
    try {
      await vi.waitFor(() => expect(encrypt).toHaveBeenCalledWith('first'))
      expect(encrypt).toHaveBeenCalledTimes(1)
    } finally {
      resolveFirst(Buffer.from('enc:first'))
      await Promise.all([set, del, clear, replace])
    }
    await expect(getVaultSecret('pending.secret')).resolves.toBe('latest')
  })

  it('rejects unsafe vault keys', async () => {
    await expect(setVaultSecret('../escape', 'x')).rejects.toBeInstanceOf(TypeError)
  })

  it('audits and repairs loose file permissions to 0600', async () => {
    const looseFile = join(dir, 'dot-accounts.json')
    writeFileSync(looseFile, JSON.stringify({ acc_1: { encTokens: 'abc' } }), { mode: 0o644 })
    if (process.platform !== 'win32') {
      chmodSync(looseFile, 0o644)
      const before = await getSecurityVaultStatus({ accountId: 'acc_1', platformId: 'dot' })
      const dotStore = before.stores.find((s) => s.id === 'dot-tokens')
      expect(dotStore?.ownerOnly).toBe(false)

      const repaired = hardenVaultFilePermissions()
      expect(repaired).toBeGreaterThanOrEqual(1)

      const after = await getSecurityVaultStatus({ accountId: 'acc_1', platformId: 'dot' })
      expect(after.stores.find((s) => s.id === 'dot-tokens')?.ownerOnly).toBe(true)
      expect(after.accountAudit?.partition).toBe('persist:bothub-account-acc_1')
      expect(after.accountAudit?.failClosedGuard).toBe(true)
    }
  })

  it('validates per-group shared board paths and refuses path traversal or cross-board leakage', async () => {
    expect(normalizeSharedBoardPath(undefined)).toBe('BOARD.md')
    expect(normalizeSharedBoardPath('')).toBeNull()
    expect(normalizeSharedBoardPath('BOARD-video.md')).toBe('BOARD-video.md')
    expect(normalizeSharedBoardPath('boards/team-v.md')).toBe('boards/team-v.md')
    expect(normalizeSharedBoardPath('../secret.md')).toBeNull()
    expect(normalizeSharedBoardPath('/etc/passwd.md')).toBeNull()
    expect(normalizeSharedBoardPath('.state/db.md')).toBeNull()
    expect(normalizeSharedBoardPath('mail-registry.md')).toBeNull()
    expect(normalizeSharedBoardPath('boards/./video.md')).toBeNull()
    expect(normalizeSharedBoardPath('BOARD-video.txt')).toBeNull()

    // Standing policy per groupKind must never leak competition instructions into video group
    const videoPolicy = buildAutoPilotStandingPolicy('video', 'boards/custom-video.md')
    expect(videoPolicy).toContain('boards/custom-video.md')
    expect(videoPolicy).not.toMatch(/make\.fun|Apart|Delphi|example-target-repo/i)
    const codePolicy = buildAutoPilotStandingPolicy('code', 'BOARD-code.md')
    expect(codePolicy).toContain('严禁新注册 GitHub')
    expect(codePolicy).toContain('BOARD-code.md')

    const prevBoardEnv = process.env['BOTARK_SHARED_BOARD_PATH']
    const boardMain = join(dir, 'BOARD.md')
    const boardVideo = join(dir, 'BOARD-video.md')
    writeFileSync(boardMain, '# Global Board\n- old competition\n', 'utf8')
    writeFileSync(boardVideo, '# Video Board\n- new render\n', 'utf8')
    process.env['BOTARK_SHARED_BOARD_PATH'] = boardMain
    try {
      const readBoard = handlers.get(VAULT_CHANNELS.readSharedBoard)!
      const mainRes = (await readBoard(undefined)) as { ok: boolean; path?: string; content?: string }
      expect(mainRes.ok).toBe(true)
      expect(mainRes.content).toContain('old competition')

      const videoRes = (await readBoard(undefined, 'BOARD-video.md')) as { ok: boolean; path?: string; content?: string }
      expect(videoRes.ok).toBe(true)
      expect(videoRes.path).toBe('BOARD-video.md')
      expect(videoRes.content).toContain('new render')
      expect(videoRes.content).not.toContain('old competition')

      // Missing group board MUST NOT leak global BOARD.md
      const missingRes = (await readBoard(undefined, 'BOARD-missing.md')) as { ok: boolean; content?: string }
      expect(missingRes.ok).toBe(false)
      expect(missingRes.content).toBeUndefined()

      // Traversal path rejected immediately
      const badRes = (await readBoard(undefined, '../outside.md')) as { ok: boolean; error?: string }
      expect(badRes.ok).toBe(false)
      expect(badRes.error).toContain('Invalid')

      // Oversized board (>128 KiB) returns clean newest TAIL lines rather than silently dropping bottom appends
      const hugeBoard = join(dir, 'BOARD-huge.md')
      const oldPadding = Array.from({ length: 2400 }, (_, i) => `- [old-${i}] ${'x'.repeat(60)}`).join('\n')
      writeFileSync(hugeBoard, `${oldPadding}\n- [LATEST-TAIL-MARKER] newest entry preserved\n`, 'utf8')
      const hugeRes = (await readBoard(undefined, 'BOARD-huge.md')) as { ok: boolean; content?: string }
      expect(hugeRes.ok).toBe(true)
      expect(hugeRes.content).toContain('LATEST-TAIL-MARKER')
      expect(hugeRes.content).not.toContain('[old-0]')
    } finally {
      if (prevBoardEnv === undefined) delete process.env['BOTARK_SHARED_BOARD_PATH']
      else process.env['BOTARK_SHARED_BOARD_PATH'] = prevBoardEnv
    }
  })

  it('opt-in Shared-Hub SSE bridge stays idle when unconfigured and streams/reconnects with Last-Event-ID when configured', async () => {
    const prevHub = process.env['BOTARK_SHARED_HUB_URL']
    const prevHubAlt = process.env['HUB_URL']
    const prevTok = process.env['BOTARK_SHARED_TOKEN']
    const prevTokAlt = process.env['SHARED_TOKEN']
    delete process.env['BOTARK_SHARED_HUB_URL']
    delete process.env['HUB_URL']
    delete process.env['BOTARK_SHARED_TOKEN']
    delete process.env['SHARED_TOKEN']

    try {
      const noOpFetch = vi.fn()
      const inactive = startSharedHubEventBridge(undefined, { fetchImpl: noOpFetch as unknown as typeof fetch })
      expect(inactive.active).toBe(false)
      expect(noOpFetch).not.toHaveBeenCalled()
      inactive.dispose()

      const sentEvents: Array<{ channel: string; payload: unknown }> = []
      const fakeWindow = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (channel: string, payload: unknown) => {
            sentEvents.push({ channel, payload })
          }
        }
      }

      const requests: Array<{ url: string; headers: Record<string, string> }> = []
      let callCount = 0
      const sseFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        callCount += 1
        requests.push({
          url: String(url),
          headers: (init?.headers as Record<string, string>) ?? {}
        })
        const encoder = new TextEncoder()
        if (callCount === 1) {
          // Split across two chunks with comment keepalive + CRLF + id + event + data
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': keepalive\r\nid: evt-41\r\nevent: help_opened\r\ndata: {"agent":"muse-1",'))
              controller.enqueue(encoder.encode('"group":"code","summary":"need review"}\r\n\r\n'))
              controller.close()
            }
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (callCount === 2) {
          return new Response('unavailable', { status: 503 })
        }
        // Third call: stay open until aborted via dispose()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('id: evt-42\ndata: {"type":"mail_sent","to":"code","priority":"urgent"}\n\n')
            )
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close()
              } catch {
                /* already closed */
              }
            })
          }
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      })

      const handle = startSharedHubEventBridge(() => fakeWindow as never, {
        hubUrl: 'https://hub.example.test/',
        token: 'tok-secret-123',
        fetchImpl: sseFetch as unknown as typeof fetch,
        backoffScheduleMs: [10, 20, 40]
      })
      expect(handle.active).toBe(true)

      await vi.waitFor(() => expect(sentEvents).toHaveLength(2), { timeout: 2000 })
      handle.dispose()

      expect(requests[0]?.url).toBe(
        'https://hub.example.test/events?types=mail_sent,help_opened,claim_expired,ci_failed'
      )
      expect(requests[0]?.headers['Authorization']).toBe('Bearer tok-secret-123')
      expect(requests[0]?.headers['Last-Event-ID']).toBeUndefined()
      // Reconnect after first event sends Last-Event-ID
      expect(requests[1]?.headers['Last-Event-ID']).toBe('evt-41')
      expect(requests[2]?.headers['Last-Event-ID']).toBe('evt-41')

      expect(sentEvents[0]).toEqual({
        channel: VAULT_CHANNELS.sharedHubEvent,
        payload: {
          id: 'evt-41',
          event: 'help_opened',
          agent: 'muse-1',
          group: 'code',
          summary: 'need review'
        }
      })
      expect(sentEvents[1]).toEqual({
        channel: VAULT_CHANNELS.sharedHubEvent,
        payload: {
          id: 'evt-42',
          type: 'mail_sent',
          to: 'code',
          priority: 'urgent'
        }
      })
    } finally {
      if (prevHub !== undefined) process.env['BOTARK_SHARED_HUB_URL'] = prevHub
      if (prevHubAlt !== undefined) process.env['HUB_URL'] = prevHubAlt
      if (prevTok !== undefined) process.env['BOTARK_SHARED_TOKEN'] = prevTok
      if (prevTokAlt !== undefined) process.env['SHARED_TOKEN'] = prevTokAlt
    }
  })

  it('SSE bridge enforces strict blank-line framing (no EOF flush), 256 KiB overflow discard, resync_required reset, and read-idle watchdog', async () => {
    const sentEvents: Array<{ channel: string; payload: unknown }> = []
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel: string, payload: unknown) => {
          sentEvents.push({ channel, payload })
        }
      }
    }

    const requests: Array<{ headers: Record<string, string> }> = []
    const encoder = new TextEncoder()
    let callCount = 0
    const sseFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1
      requests.push({ headers: (init?.headers as Record<string, string>) ?? {} })

      if (callCount === 1) {
        // Call 1: valid frame evt-10, followed by mid-frame TCP reset (EOF without blank line) for evt-11
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'id: evt-10\ndata: {"type":"mail_sent","to":"code","priority":"high"}\n\n' +
                  'id: evt-11\ndata: {"type":"mail_sent","to":"code","priority":"urgent"}'
              )
            )
            controller.close()
          }
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }

      if (callCount === 2) {
        // Call 2: >256 KiB overflow frame (should be discarded until blank line, NOT advancing lastEventId),
        // followed by a valid resync_required event (which resets lastEventId to '')
        const huge = 'x'.repeat(260 * 1024)
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `id: evt-huge\ndata: {"type":"mail_sent","summary":"${huge}"}\n` +
                  `data: {"type":"mail_sent","to":"code","priority":"urgent"}\n\n` +
                  'id: evt-resync\nevent: resync_required\ndata: {"reason":"gap"}\n\n'
              )
            )
            controller.close()
          }
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }

      if (callCount === 3) {
        // Call 3: half-open stream that sends one `: ping\n\n` chunk then hangs silently -> read-idle watchdog aborts & reconnects!
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': ping\n\n'))
          }
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }

      // Call 4: after watchdog reconnect, deliver final event and wait for dispose()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('id: evt-final\ndata: {"type":"ci_failed","group":"code","task_id":"ci-1"}\n\n')
          )
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.close()
            } catch {
              /* already closed */
            }
          })
        }
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })

    const handle = startSharedHubEventBridge(() => fakeWindow as never, {
      hubUrl: 'https://hub.example.test',
      token: 'tok-watchdog',
      fetchImpl: sseFetch as unknown as typeof fetch,
      backoffScheduleMs: [10, 15, 20],
      connectTimeoutMs: 200,
      readIdleTimeoutMs: 60
    })

    try {
      await vi.waitFor(() => expect(sentEvents).toHaveLength(3), { timeout: 3000 })
    } finally {
      handle.dispose()
    }

    // Call 2 must resume from evt-10 (NOT truncated mid-frame evt-11!)
    expect(requests[1]?.headers['Last-Event-ID']).toBe('evt-10')
    // Call 3 after resync_required MUST omit Last-Event-ID (reset to '')
    expect(requests[2]?.headers['Last-Event-ID']).toBeUndefined()
    // Call 4 happened because Call 3's silent half-open stream was aborted by read-idle watchdog
    expect(requests.length).toBeGreaterThanOrEqual(4)

    expect(sentEvents.map((e) => e.payload)).toEqual([
      { id: 'evt-10', type: 'mail_sent', to: 'code', priority: 'high' },
      { event: 'resync_required', reason: 'gap' },
      { id: 'evt-final', type: 'ci_failed', group: 'code', task_id: 'ci-1' }
    ])
  })
})
