import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/index'
import { AdapterError, type PlatformAdapter } from '@adapters/types'
import { parseRuntimeModes } from '@shared/runtimeModes'
import { wakeWorkspaceAccount } from '@/services/accountPolicy'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { usePrefsStore } from '@/store/prefsStore'
import {
  handleMuseControlRequest,
  type MuseControlBridgeDeps,
  type MuseControlWorkspaceSnapshot
} from './museControlBridge'

function makeHarness(initial?: Partial<MuseControlWorkspaceSnapshot>) {
  let state: MuseControlWorkspaceSnapshot = {
    bots: [
      {
        id: 'bot_1',
        name: 'Muse-1',
        emoji: '🤖',
        description: '',
        platformId: 'meta-muse',
        groupId: 'grp_a',
        accountIds: ['acc_1'],
        activeAccountId: 'acc_1',
        activeSessionId: 'old_session',
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      },
      {
        id: 'bot_2',
        name: 'Muse-2',
        emoji: '🤖',
        description: '',
        platformId: 'meta-muse',
        groupId: 'grp_b',
        accountIds: ['acc_2'],
        activeAccountId: 'acc_2',
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }
    ],
    groups: [
      { id: 'grp_a', name: 'Alpha' },
      { id: 'grp_b', name: 'Beta' }
    ],
    accounts: {
      acc_1: { id: 'acc_1', platformId: 'meta-muse', displayName: 'M1', handle: 'm1', status: 'online' },
      acc_2: { id: 'acc_2', platformId: 'meta-muse', displayName: 'M2', handle: 'm2', status: 'offline' }
    },
    messages: {
      bot_1: [
        {
          id: 'm1',
          botId: 'bot_1',
          accountId: 'acc_1',
          role: 'bot',
          text: 'Blocked on heavy build\n[STATUS:ESCALATE:task-42|needs docker]',
          createdAt: 1000
        }
      ],
      bot_2: []
    },
    typing: {},
    activity: {},
    needsHuman: {},
    dormantAccountIds: [],
    dormantGroupIds: [],
    awakeAccountIds: [],
    sessionAwakeAccountIds: [],
    modes: parseRuntimeModes({ BOTARK_ENABLED_PLATFORMS: 'meta-muse', BOTARK_ACTIVE_GROUPS: 'acc_1' }),
    ...initial
  }

  const listeners = new Set<() => void>()
  const emit = () => {
    for (const l of listeners) l()
  }

  const deps: MuseControlBridgeDeps = {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setAccountDormant: vi.fn((id, dormant) => {
      state = {
        ...state,
        dormantAccountIds: dormant
          ? [...new Set([...state.dormantAccountIds, id])]
          : state.dormantAccountIds.filter((x) => x !== id)
      }
      emit()
    }),
    setAccountAwakeOverride: vi.fn((id, awake) => {
      state = {
        ...state,
        sessionAwakeAccountIds: awake
          ? [...new Set([...(state.sessionAwakeAccountIds ?? []), id])]
          : (state.sessionAwakeAccountIds ?? []).filter((x) => x !== id),
        awakeAccountIds: awake
          ? [...new Set([...state.awakeAccountIds, id])]
          : state.awakeAccountIds.filter((x) => x !== id)
      }
      emit()
    }),
    connectAccount: vi.fn(async (id) => {
      const acc = state.accounts[id]
      if (acc) {
        state = { ...state, accounts: { ...state.accounts, [id]: { ...acc, status: 'online' } } }
        emit()
      }
    }),
    disconnectAccount: vi.fn(async (id) => {
      const acc = state.accounts[id]
      if (acc) {
        state = { ...state, accounts: { ...state.accounts, [id]: { ...acc, status: 'offline' } } }
        emit()
      }
    }),
    sendMessage: vi.fn(async (botId, text) => {
      const existing = state.messages[botId] ?? []
      state = {
        ...state,
        messages: {
          ...state.messages,
          [botId]: [
            ...existing,
            { id: 'u_sent', botId, accountId: 'acc_1', role: 'user', text, createdAt: 2000 },
            { id: 'b_reply', botId, accountId: 'acc_1', role: 'bot', text: 'Done\n[STATUS:IDLE]', createdAt: 2001 }
          ]
        }
      }
      emit()
      return { ok: true, accepted: true, queued: false, messageId: 'u_sent', sessionId: state.bots[0]?.activeSessionId }
    }),
    startNewSession: vi.fn(async (botId) => {
      state = {
        ...state,
        bots: state.bots.map((b) => (b.id === botId ? { ...b, activeSessionId: 'sess_fresh' } : b)),
        messages: { ...state.messages, [botId]: [] }
      }
      emit()
      return { ok: true, sessionId: 'sess_fresh' }
    }),
    cancelGeneration: vi.fn(async () => undefined)
  }

  return { deps, getState: () => state }
}

describe('museControlBridge (decoupled via injected deps)', () => {
  it('lists muses, reports escalations, wakes dormant accounts, and sleeps active accounts without Zustand globals', async () => {
    const { deps } = makeHarness()

    const listed = await handleMuseControlRequest({ op: 'list_muses' }, deps)
    expect(listed.ok).toBe(true)
    if (listed.ok && listed.op === 'list_muses') {
      expect(listed.summary).toEqual({ total: 2, online: 1, dormant: 1, typing: 0 })
    }

    const esc = await handleMuseControlRequest({ op: 'list_escalations' }, deps)
    expect(esc.ok).toBe(true)
    if (esc.ok && esc.op === 'list_escalations') {
      expect(esc.escalations).toHaveLength(1)
      expect(esc.escalations[0]?.kind).toBe('escalate')
      expect(esc.escalations[0]?.reason).toBe('task-42|needs docker')
    }

    const woken = await handleMuseControlRequest({ op: 'wake_muse', target: 'acc_2', waitOnlineMs: 500 }, deps)
    expect(woken).toMatchObject({ ok: true, accountId: 'acc_2', status: 'online', dormant: false })

    const slept = await handleMuseControlRequest({ op: 'sleep_muse', target: 'acc_1' }, deps)
    expect(slept).toMatchObject({ ok: true, accountId: 'acc_1', status: 'offline', dormant: true })
  })

  it('rejects Muse control requests and leaves preferences untouched when meta-muse is disabled in allowlist', async () => {
    const { deps, getState } = makeHarness({
      dormantAccountIds: ['acc_2'],
      awakeAccountIds: [],
      sessionAwakeAccountIds: [],
      modes: parseRuntimeModes({ BOTARK_ENABLED_PLATFORMS: 'hermes' })
    })

    const res = await handleMuseControlRequest({ op: 'wake_muse', target: 'acc_2', waitOnlineMs: 100 }, deps)
    expect(res).toMatchObject({ ok: false, op: 'wake_muse', code: 'unavailable' })
    expect(deps.setAccountDormant).not.toHaveBeenCalled()
    expect(deps.setAccountAwakeOverride).not.toHaveBeenCalled()
    expect(deps.connectAccount).not.toHaveBeenCalled()
    expect(getState().dormantAccountIds).toEqual(['acc_2'])
    expect(getState().awakeAccountIds).toEqual([])
    expect(getState().sessionAwakeAccountIds).toEqual([])
  })

  it('returns empty reply and null statusTag on wait timeout even when history has two older bot replies', async () => {
    const { deps } = makeHarness({
      messages: {
        bot_1: [
          {
            id: 'hist_b1',
            botId: 'bot_1',
            accountId: 'acc_1',
            role: 'bot',
            text: 'Older turn finished\n[STATUS:IDLE]',
            createdAt: 1000
          },
          {
            id: 'hist_b2',
            botId: 'bot_1',
            accountId: 'acc_1',
            role: 'bot',
            text: 'Most recent old reply',
            createdAt: 1100
          }
        ]
      }
    })
    deps.sendMessage = vi.fn(async () => ({
      ok: true,
      accepted: true,
      queued: false,
      messageId: 'u_turn_only',
      sessionId: 'old_session'
    }))

    const res = await handleMuseControlRequest(
      { op: 'send_prompt', target: 'acc_1', text: 'do work', wait: true, timeoutMs: 80 },
      deps
    )
    expect(res.ok).toBe(true)
    if (res.ok && res.op === 'send_prompt') {
      expect(res.accepted).toBe(true)
      expect(res.delivery).toBe('accepted')
      expect(res.timedOut).toBe(true)
      expect(res.reply).toBe('')
      expect(res.statusTag).toBeNull()
      expect(res.replyMessageId).toBeUndefined()
    }
  })

  it('aborts send_prompt with session_failed when startNewSession fails and never calls sendMessage', async () => {
    const { deps } = makeHarness()
    deps.startNewSession = vi.fn(async () => ({
      ok: false,
      kind: 'no-session-id' as const,
      error: 'Muse did not return a new session ID.'
    }))

    const res = await handleMuseControlRequest(
      { op: 'send_prompt', target: 'acc_1', text: 'isolated task', newSession: true },
      deps
    )
    expect(res).toMatchObject({ ok: false, op: 'send_prompt', code: 'session_failed' })
    expect(deps.sendMessage).not.toHaveBeenCalled()
  })
})

describe('museControlBridge integrated regressions with real botStore & prefsStore', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  const originalBotState = useBotStore.getState()
  const originalPrefsState = usePrefsStore.getState()

  const stubMuseAdapter = (adapter: Partial<PlatformAdapter> | undefined) => {
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'meta-muse' ? (adapter as PlatformAdapter | undefined) : undefined
    )
  }

  const seedStore = (opts?: {
    botStatus?: 'online' | 'offline'
    dormantAccountIds?: string[]
    messages?: Array<{ id: string; role: 'user' | 'bot'; text: string; createdAt: number }>
  }) => {
    usePrefsStore.setState({
      dormantAccountIds: opts?.dormantAccountIds ?? [],
      dormantGroupIds: [],
      awakeAccountIds: [],
      sessionAwakeAccountIds: []
    })
    useBotStore.setState({
      bots: [
        {
          id: 'bot_muse_reg',
          name: 'Muse-Reg',
          emoji: '🤖',
          description: '',
          platformId: 'meta-muse',
          groupId: 'grp_reg',
          accountIds: ['acc_muse_reg'],
          activeAccountId: 'acc_muse_reg',
          activeSessionId: 'old_session',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      groups: [{ id: 'grp_reg', name: 'RegGroup' }],
      accounts: {
        acc_muse_reg: {
          id: 'acc_muse_reg',
          platformId: 'meta-muse',
          displayName: 'Muse Reg',
          handle: 'muse_reg',
          status: opts?.botStatus ?? 'online'
        }
      },
      messages: {
        bot_muse_reg: (opts?.messages ?? []).map((m) => ({
          ...m,
          botId: 'bot_muse_reg',
          accountId: 'acc_muse_reg'
        }))
      },
      typing: {},
      activity: {},
      selectedBotId: null,
      webSessionOpen: false,
      webSessionByBot: {}
    })
  }

  beforeEach(() => {
    ;(globalThis as { window?: unknown }).window = {
      electron: {
        runtimeModes: parseRuntimeModes({ BOTARK_ENABLED_PLATFORMS: 'meta-muse' }),
        muse: {
          startSession: vi.fn(async () => ({ sessionId: '' }))
        }
      }
    }
  })

  afterEach(() => {
    ;(globalThis as { window?: unknown }).window = originalWindow
    useBotStore.setState({
      bots: originalBotState.bots,
      groups: originalBotState.groups,
      accounts: originalBotState.accounts,
      messages: originalBotState.messages,
      typing: originalBotState.typing,
      activity: originalBotState.activity,
      selectedBotId: originalBotState.selectedBotId,
      webSessionOpen: originalBotState.webSessionOpen,
      webSessionByBot: originalBotState.webSessionByBot
    })
    usePrefsStore.setState({
      dormantAccountIds: originalPrefsState.dormantAccountIds,
      dormantGroupIds: originalPrefsState.dormantGroupIds,
      awakeAccountIds: originalPrefsState.awakeAccountIds,
      sessionAwakeAccountIds: originalPrefsState.sessionAwakeAccountIds
    })
    vi.restoreAllMocks()
  })

  it('scenario 1: does not send to old_session when real startNewMuseSession receives an empty sessionId', async () => {
    seedStore()
    const sendSpy = vi.fn(async () => ({ messageId: 'ack', acceptedAt: Date.now() }))
    stubMuseAdapter({
      id: 'meta-muse',
      connect: vi.fn(async () => 'online' as const),
      disconnect: vi.fn(async () => undefined),
      sendMessage: sendSpy,
      onMessage: () => () => undefined
    })

    const res = await handleMuseControlRequest({
      op: 'send_prompt',
      target: 'acc_muse_reg',
      text: 'should not hit old_session',
      newSession: true
    })
    expect(res).toMatchObject({ ok: false, op: 'send_prompt', code: 'session_failed' })
    expect(sendSpy).not.toHaveBeenCalled()
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('old_session')
  })

  it('scenario 2: distinguishes adapter unavailable (send_failed), outbox queued, and accepted delivery', async () => {
    // 2a: adapter unavailable
    seedStore()
    stubMuseAdapter(undefined)
    const unavailableRes = await handleMuseControlRequest({
      op: 'send_prompt',
      target: 'acc_muse_reg',
      text: 'no adapter'
    })
    expect(unavailableRes).toMatchObject({ ok: false, op: 'send_prompt', code: 'send_failed' })
    if (!unavailableRes.ok) {
      expect(unavailableRes.messageId).toBeTruthy()
    }
    const storedMsg = useBotStore.getState().messages['bot_muse_reg']?.at(-1)
    expect(storedMsg?.delivery).toBe('failed')

    // 2b: busy-offline -> queued in outbox (accepted=false, queued=true, delivery='queued')
    seedStore()
    vi.spyOn(useOutboxStore.getState(), 'enqueue').mockResolvedValue(undefined as never)
    stubMuseAdapter({
      id: 'meta-muse',
      connect: vi.fn(async () => 'online' as const),
      disconnect: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => {
        throw new AdapterError('not-connected', 'Account is temporarily disconnected')
      }),
      onMessage: () => () => undefined
    })

    const queuedRes = await handleMuseControlRequest({
      op: 'send_prompt',
      target: 'acc_muse_reg',
      text: 'queue me'
    })
    expect(queuedRes).toMatchObject({
      ok: true,
      op: 'send_prompt',
      delivery: 'queued',
      accepted: false,
      queued: true
    })

    // 2c: normal accepted delivery
    seedStore()
    stubMuseAdapter({
      id: 'meta-muse',
      connect: vi.fn(async () => 'online' as const),
      disconnect: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => ({ messageId: 'ack_ok', acceptedAt: Date.now(), sessionId: 'old_session' })),
      onMessage: () => () => undefined
    })

    const okRes = await handleMuseControlRequest({
      op: 'send_prompt',
      target: 'acc_muse_reg',
      text: 'normal send'
    })
    expect(okRes).toMatchObject({
      ok: true,
      op: 'send_prompt',
      delivery: 'accepted',
      accepted: true,
      queued: false,
      sessionId: 'old_session'
    })
    if (okRes.ok && okRes.op === 'send_prompt') {
      expect(okRes.messageId).toBeTruthy()
    }
  })

  it('scenario 3: wait timeout with two historical bot replies never leaks the second-to-last reply or its statusTag', async () => {
    seedStore({
      messages: [
        { id: 'old_b1', role: 'bot', text: 'History #1\n[STATUS:IDLE]', createdAt: 1000 },
        { id: 'old_b2', role: 'bot', text: 'History #2', createdAt: 1100 }
      ]
    })
    stubMuseAdapter({
      id: 'meta-muse',
      connect: vi.fn(async () => 'online' as const),
      disconnect: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => ({ messageId: 'ack', acceptedAt: Date.now(), sessionId: 'old_session' })),
      onMessage: () => () => undefined
    })

    const res = await handleMuseControlRequest({
      op: 'send_prompt',
      target: 'acc_muse_reg',
      text: 'silent turn',
      wait: true,
      timeoutMs: 80
    })
    expect(res.ok).toBe(true)
    if (res.ok && res.op === 'send_prompt') {
      expect(res.timedOut).toBe(true)
      expect(res.reply).toBe('')
      expect(res.statusTag).toBeNull()
    }
  })

  it('scenario 4: selectBot does not connect a dormant account while browsing history; explicit wake connects once', async () => {
    seedStore({ botStatus: 'offline', dormantAccountIds: ['acc_muse_reg'] })
    const connectSpy = vi.fn(async () => 'online' as const)
    stubMuseAdapter({
      id: 'meta-muse',
      connect: connectSpy,
      disconnect: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => ({ messageId: 'ack', acceptedAt: Date.now() })),
      onMessage: () => () => undefined
    })

    useBotStore.getState().selectBot('bot_muse_reg')
    await Promise.resolve()
    expect(useBotStore.getState().selectedBotId).toBe('bot_muse_reg')
    expect(connectSpy).toHaveBeenCalledTimes(0)

    await wakeWorkspaceAccount('acc_muse_reg', {
      setAccountDormant: (id, d) => usePrefsStore.getState().setAccountDormant(id, d),
      setAccountAwakeOverride: (id, a) => usePrefsStore.getState().setAccountAwakeOverride(id, a),
      connectAccount: (id) => useBotStore.getState().connectAccount(id),
      disconnectAccount: (id) => useBotStore.getState().disconnectAccount(id)
    })
    expect(connectSpy).toHaveBeenCalledTimes(1)
  })

  it('handles list_groups, chunked fs_read/fs_write, path traversal guard, quota and proxy ops without CDP', async () => {
    const h = makeHarness()
    const rpcSpy = vi.fn(async (_aid: string, method: string, params?: Record<string, unknown>) => {
      if (method === 'fs.list') return { entries: ['SOUL.md', 'work'] }
      if (method === 'fs.read') {
        const off = Number(params?.['offset'] ?? 0)
        if (off === 0) return { data_base64: Buffer.from('hello ').toString('base64'), len: 6, eof: false }
        return { data_base64: Buffer.from('world').toString('base64'), len: 5, eof: true }
      }
      if (method === 'fs.write') return { ok: true }
      return { echoed: method }
    })
    const deps: MuseControlBridgeDeps = {
      ...h.deps,
      museRpc: rpcSpy,
      refreshQuota: vi.fn(async () => ({ remaining: 999 })),
      getProxy: vi.fn(async () => ({ mode: 'http', host: 'proxy-hub', port: 20001 })),
      setProxy: vi.fn(async (_aid, cfg) => cfg),
      listProxyPool: vi.fn(async () => [{ id: 'slot-1', host: 'proxy-hub', port: 20001 }]),
      testProxyPool: vi.fn(async () => ({ 'slot-1': { ok: true } })),
      importProxyPool: vi.fn(async () => ({ added: 1, total: 1 }))
    }

    const grp = await handleMuseControlRequest({ op: 'list_groups' }, deps)
    expect(grp.ok).toBe(true)
    if (grp.ok && grp.op === 'list_groups') {
      expect(grp.groups).toHaveLength(2)
      expect(grp.groups[0]?.statuses['online']).toBe(1)
    }

    const badPath = await handleMuseControlRequest({ op: 'fs_read', target: 'acc_1', path: '../etc/passwd' }, deps)
    expect(badPath.ok).toBe(false)
    if (!badPath.ok) expect(badPath.code).toBe('invalid_request')

    const rd = await handleMuseControlRequest({ op: 'fs_read', target: 'acc_1', path: 'SOUL.md', maxBytes: 1024 }, deps)
    expect(rd.ok).toBe(true)
    if (rd.ok && rd.op === 'fs_read') {
      expect(rd.bytes).toBe(11)
      expect(rd.eof).toBe(true)
      expect(Buffer.from(rd.data_base64, 'base64').toString('utf8')).toBe('hello world')
    }

    const wr = await handleMuseControlRequest(
      { op: 'fs_write', target: 'acc_1', path: 'work/a.txt', data_base64: Buffer.from('ok').toString('base64') },
      deps
    )
    expect(wr.ok).toBe(true)

    const rq = await handleMuseControlRequest({ op: 'refresh_quota', target: 'acc_1' }, deps)
    expect(rq.ok).toBe(true)

    const sp = await handleMuseControlRequest(
      { op: 'set_proxy', target: 'acc_1', config: { mode: 'http', host: 'proxy-hub', port: 20002 }, disconnectFirst: true },
      deps
    )
    expect(sp.ok).toBe(true)
    expect(h.deps.disconnectAccount).toHaveBeenCalledWith('acc_1')

    const pool = await handleMuseControlRequest({ op: 'list_proxy_pool' }, deps)
    expect(pool.ok).toBe(true)
  })
})
