import type {
  MuseControlBotView,
  MuseControlEscalationView,
  MuseControlGroupView,
  MuseControlMessageView,
  MuseControlReplyStatus,
  MuseControlRequest,
  MuseControlResponse
} from '@shared/museControl'
import { getRuntimeModes } from '@shared/runtimeModes'
import { parseStatusTag } from '@shared/statusProtocol'
import { getBridge } from '@/lib/bridge'
import {
  isWorkspaceAccountDormant,
  isWorkspacePlatformEnabled,
  sleepWorkspaceAccount,
  wakeWorkspaceAccount,
  type AccountPolicyActions,
  type AccountPolicySnapshot
} from '@/services/accountPolicy'
import { useAutoPilotState, type HumanAttentionAlert } from '@/services/autoPilot'
import {
  useBotStore,
  type SendMessageOptions,
  type SendMessageResult,
  type StartNewMuseSessionResult
} from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotGroup, ChatMessage } from '@/types'

export interface MuseControlWorkspaceSnapshot extends AccountPolicySnapshot {
  messages: Record<string, ChatMessage[] | undefined>
  typing: Record<string, boolean | undefined>
  activity: Record<string, { busy?: boolean } | undefined>
  needsHuman: Record<string, HumanAttentionAlert | undefined>
}

export interface MuseControlBridgeDeps extends AccountPolicyActions {
  getSnapshot: () => MuseControlWorkspaceSnapshot
  subscribe: (listener: () => void) => () => void
  sendMessage: (botId: string, text: string, opts?: SendMessageOptions) => Promise<SendMessageResult>
  startNewSession: (botId: string) => Promise<StartNewMuseSessionResult>
  cancelGeneration: (botId: string) => Promise<void>
  museRpc?: (accountId: string, method: string, params?: Record<string, unknown>) => Promise<unknown>
  refreshQuota?: (accountId: string) => Promise<unknown>
  getLiveStatus?: (accountId: string) => Promise<unknown>
  getProxy?: (accountId: string) => Promise<unknown>
  setProxy?: (accountId: string, config: Record<string, unknown>) => Promise<unknown>
  listProxyPool?: () => Promise<unknown[]>
  testProxyPool?: (ids?: string[]) => Promise<Record<string, unknown>>
  importProxyPool?: (rawText: string, defaultMode?: 'http' | 'https' | 'socks5') => Promise<unknown>
  platformId?: string
}

function createDefaultDeps(): MuseControlBridgeDeps {
  return {
    getSnapshot: () => {
      const botState = useBotStore.getState()
      const prefs = usePrefsStore.getState()
      const autoState = useAutoPilotState.getState()
      return {
        bots: botState.bots,
        groups: botState.groups,
        accounts: botState.accounts,
        messages: botState.messages,
        typing: botState.typing,
        activity: botState.activity,
        needsHuman: autoState.needsHuman,
        dormantAccountIds: prefs.dormantAccountIds,
        dormantGroupIds: prefs.dormantGroupIds,
        awakeAccountIds: prefs.awakeAccountIds,
        sessionAwakeAccountIds: prefs.sessionAwakeAccountIds,
        modes: getRuntimeModes()
      }
    },
    subscribe: (listener) => useBotStore.subscribe(() => listener()),
    setAccountDormant: (accountId, dormant) => usePrefsStore.getState().setAccountDormant(accountId, dormant),
    setAccountAwakeOverride: (accountId, awake) => usePrefsStore.getState().setAccountAwakeOverride(accountId, awake),
    connectAccount: (accountId) => useBotStore.getState().connectAccount(accountId),
    disconnectAccount: (accountId) => useBotStore.getState().disconnectAccount(accountId),
    sendMessage: (botId, text, opts) => useBotStore.getState().sendMessage(botId, text, undefined, opts),
    startNewSession: (botId) => useBotStore.getState().startNewMuseSession(botId),
    cancelGeneration: (botId) => useBotStore.getState().cancelGeneration(botId),
    museRpc: (accountId, method, params) => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) throw new Error('Muse RPC bridge is unavailable')
      return muse.rpc({ accountId, method, params: params ?? {} })
    },
    refreshQuota: (accountId) => {
      const muse = getBridge()?.muse
      if (!muse?.refreshQuota) throw new Error('Muse refreshQuota bridge is unavailable')
      return muse.refreshQuota(accountId)
    },
    getLiveStatus: (accountId) => {
      const muse = getBridge()?.muse
      if (!muse?.status) return Promise.resolve(null)
      return muse.status(accountId)
    },
    getProxy: (accountId) => {
      const muse = getBridge()?.muse
      if (!muse?.getProxy) throw new Error('Muse getProxy bridge is unavailable')
      return muse.getProxy(accountId)
    },
    setProxy: (accountId, config) => {
      const muse = getBridge()?.muse
      if (!muse?.setProxy) throw new Error('Muse setProxy bridge is unavailable')
      return muse.setProxy(accountId, config as never)
    },
    listProxyPool: () => {
      const muse = getBridge()?.muse
      if (!muse?.listProxyPool) throw new Error('Muse listProxyPool bridge is unavailable')
      return muse.listProxyPool()
    },
    testProxyPool: (ids) => {
      const muse = getBridge()?.muse
      if (!muse?.testProxyPool) throw new Error('Muse testProxyPool bridge is unavailable')
      return muse.testProxyPool(ids)
    },
    importProxyPool: (rawText, defaultMode) => {
      const muse = getBridge()?.muse
      if (!muse?.importProxyPool) throw new Error('Muse importProxyPool bridge is unavailable')
      return muse.importProxyPool(rawText, defaultMode)
    },
    platformId: 'meta-muse'
  }
}

function validateRelativeSandboxPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  const parts = trimmed.replace(/\\/g, '/').split('/')
  if (parts.some((p) => p === '..')) return null
  return trimmed
}

function concatBase64Chunks(chunks: readonly string[]): { bytes: number; dataBase64: string } {
  const decoded: Uint8Array[] = []
  let total = 0
  for (const b64 of chunks) {
    if (!b64) continue
    const bin = atob(b64)
    const arr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    decoded.push(arr)
    total += arr.length
  }
  const merged = new Uint8Array(total)
  let off = 0
  for (const part of decoded) {
    merged.set(part, off)
    off += part.length
  }
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < merged.length; i += step) {
    binary += String.fromCharCode(...merged.subarray(i, i + step))
  }
  return { bytes: total, dataBase64: btoa(binary) }
}

function findTargetBot(
  target: string,
  bots: readonly Bot[],
  platformFilter: string
): Bot | undefined {
  const trimmed = target.trim()
  if (!trimmed) return undefined
  const scoped = bots.filter((b) => b.platformId === platformFilter)
  return (
    scoped.find((b) => b.activeAccountId === trimmed || b.accountIds.includes(trimmed)) ??
    scoped.find((b) => b.id === trimmed) ??
    scoped.find((b) => b.name.trim().toLowerCase() === trimmed.toLowerCase())
  )
}

function resolveGroupName(groupId: string, groups: readonly BotGroup[]): string {
  return groups.find((g) => g.id === groupId)?.name ?? groupId
}

function waitForAccountOnline(
  accountId: string,
  maxMs: number,
  deps: Pick<MuseControlBridgeDeps, 'getSnapshot' | 'subscribe'>
): Promise<string> {
  const current = deps.getSnapshot().accounts[accountId]?.status ?? 'offline'
  if (current === 'online' || current === 'busy' || current === 'attention' || maxMs <= 0) {
    return Promise.resolve(current)
  }
  return new Promise<string>((resolve) => {
    const done = (status: string) => {
      clearTimeout(timer)
      unsub()
      resolve(status)
    }
    const timer = setTimeout(() => {
      done(deps.getSnapshot().accounts[accountId]?.status ?? 'offline')
    }, maxMs)
    const unsub = deps.subscribe(() => {
      const st = deps.getSnapshot().accounts[accountId]?.status
      if (st === 'online' || st === 'busy' || st === 'attention' || st === 'error') {
        done(st)
      }
    })
  })
}

interface ReplyWaitOutcome {
  reply: string
  replyMessageId?: string
  timedOut: boolean
  sessionChanged: boolean
  cancelled: boolean
}

interface ReplyWaitHandle {
  promise: Promise<ReplyWaitOutcome>
  bindTurn: (binding: { userMessageId?: string; sessionId?: string; sendSettled?: boolean }) => void
  markCancelled: () => void
  cancel: () => void
}

interface ActiveControlTurn {
  cancelled: boolean
  abort: AbortController
  markCancelled: () => void
}

const activeControlTurns = new Map<string, ActiveControlTurn>()

/** Reset module-level in-flight control turn state (for tests). */
export function resetMuseControlBridgeState(): void {
  activeControlTurns.clear()
}

function startReplyWaiter(opts: {
  botId: string
  accountId: string
  baselineIds: ReadonlySet<string>
  expectedSessionId?: string
  timeoutMs: number
  deps: Pick<MuseControlBridgeDeps, 'getSnapshot' | 'subscribe'>
}): ReplyWaitHandle {
  let settled = false
  let cancelled = false
  let sawActivity = false
  let sendSettled = false
  let sawUserMessageInTranscript = false
  let sessionChanged = false
  let lastTargetSignature: string | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let boundUserMessageId: string | undefined
  let boundSessionId: string | undefined = opts.expectedSessionId
  let unsub: () => void = () => undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let resolvePromise: (val: ReplyWaitOutcome) => void = () => undefined

  const settleDelayMs = Math.min(400, Math.max(50, Math.floor(opts.timeoutMs / 4)))

  const inspectTurnState = (state: MuseControlWorkspaceSnapshot): {
    sessionChanged: boolean
    typing: boolean
    turnBots: ChatMessage[]
    latestBot: ChatMessage | undefined
    signature: string
  } => {
    const currentBot = state.bots.find((b) => b.id === opts.botId)
    const msgs = state.messages[opts.botId] ?? []
    const sessionMismatch = Boolean(
      boundSessionId &&
      currentBot?.activeSessionId &&
      currentBot.activeSessionId !== boundSessionId
    )
    let userIdx = -1
    if (boundUserMessageId) {
      userIdx = msgs.findIndex((m) => m.id === boundUserMessageId)
      if (userIdx >= 0) sawUserMessageInTranscript = true
    }
    const transcriptReplaced = Boolean(boundUserMessageId && sawUserMessageInTranscript && userIdx < 0)
    if (sessionMismatch || transcriptReplaced) {
      sessionChanged = true
    }

    if (sessionChanged) {
      return {
        sessionChanged: true,
        typing: false,
        turnBots: [],
        latestBot: undefined,
        signature: `CHANGED|${currentBot?.activeSessionId ?? ''}`
      }
    }

    // Strict turn boundary: slice strictly AFTER this turn's user message and BEFORE
    // any subsequent user message so a previous waiter can NEVER steal a later turn's reply.
    let window: ChatMessage[]
    if (boundUserMessageId && userIdx >= 0) {
      const afterUser = msgs.slice(userIdx + 1)
      const nextUserIdx = afterUser.findIndex((m) => m.role === 'user')
      window = nextUserIdx >= 0 ? afterUser.slice(0, nextUserIdx) : afterUser
    } else {
      let startIdx = 0
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (opts.baselineIds.has(msgs[i]!.id)) {
          startIdx = i + 1
          break
        }
      }
      const afterBaseline = msgs.slice(startIdx)
      const foreignUserIdx = afterBaseline.findIndex(
        (m) => m.role === 'user' && m.id !== boundUserMessageId
      )
      window = foreignUserIdx >= 0 ? afterBaseline.slice(0, foreignUserIdx) : afterBaseline
    }

    // Strict invariant: NEVER return any message that existed before this turn started,
    // and never read messages after the active session or transcript switched away.
    const turnBots = window.filter(
      (m) =>
        m.role === 'bot' &&
        !opts.baselineIds.has(m.id) &&
        (!m.accountId || m.accountId === opts.accountId)
    )
    const latestBot = turnBots.at(-1)
    const typing = state.typing[opts.botId] === true
    const signature = [
      'OK',
      sendSettled ? 'S1' : 'S0',
      typing ? '1' : '0',
      String(turnBots.length),
      latestBot?.id ?? '',
      latestBot?.delivery ?? '',
      String(latestBot?.text.length ?? 0),
      latestBot?.text ?? ''
    ].join('|')

    return { sessionChanged: false, typing, turnBots, latestBot, signature }
  }

  const extractReply = (): { reply: string; replyMessageId?: string } => {
    if (cancelled) return { reply: '' }
    const view = inspectTurnState(opts.deps.getSnapshot())
    if (view.sessionChanged) return { reply: '' }
    const latest = view.turnBots.filter((m) => m.text.trim().length > 0).at(-1)
    if (!latest) return { reply: '' }
    return { reply: latest.text, replyMessageId: latest.id }
  }

  const cleanup = () => {
    if (deadline) clearTimeout(deadline)
    if (settleTimer) clearTimeout(settleTimer)
    unsub()
  }

  const finish = (timedOut: boolean) => {
    if (settled) return
    settled = true
    cleanup()
    if (cancelled) {
      resolvePromise({ reply: '', timedOut: false, sessionChanged, cancelled: true })
      return
    }
    const { reply, replyMessageId } = extractReply()
    resolvePromise({
      reply,
      ...(replyMessageId ? { replyMessageId } : {}),
      timedOut: sessionChanged ? false : timedOut,
      sessionChanged,
      cancelled: false
    })
  }

  const check = (force = false) => {
    if (settled || cancelled) return
    const view = inspectTurnState(opts.deps.getSnapshot())

    if (view.sessionChanged) {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = undefined
      }
      lastTargetSignature = view.signature
      if (sendSettled) finish(false)
      return
    }

    // Ignore unrelated store mutations so other bots or UI toggles never starve settleTimer.
    if (view.signature === lastTargetSignature) {
      if (!force || settleTimer) return
    }
    lastTargetSignature = view.signature

    const hasNewText = Boolean(view.latestBot && view.latestBot.text.trim().length > 0)
    const streaming = Boolean(view.latestBot?.delivery === 'sending')

    if (view.typing || streaming || hasNewText) sawActivity = true

    // While the underlying send/stream is still running (multi-bubble turns, tool execution,
    // or in-flight cancel_run), never prematurely settle as completed; only deadline timeout,
    // explicit cancel, or send settlement can complete the wait.
    if (!sendSettled || view.typing || streaming) {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = undefined
      }
      return
    }

    if (sawActivity && hasNewText) {
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = setTimeout(() => {
        if (settled || cancelled) return
        const cur = inspectTurnState(opts.deps.getSnapshot())
        if (cur.sessionChanged) {
          if (sendSettled) finish(false)
          return
        }
        if (sendSettled && !cur.typing && cur.latestBot?.delivery !== 'sending') finish(false)
      }, settleDelayMs)
    }
  }

  const promise = new Promise<ReplyWaitOutcome>((resolve) => {
    resolvePromise = resolve
    deadline = setTimeout(() => {
      if (settled || cancelled) return
      // If send already settled and a completed reply is merely finishing its debounce window,
      // settle cleanly rather than falsely marking a completed reply as timed_out.
      if (sendSettled && settleTimer) {
        const cur = inspectTurnState(opts.deps.getSnapshot())
        if (!cur.sessionChanged && !cur.typing && cur.latestBot?.delivery !== 'sending' && cur.latestBot?.text.trim()) {
          finish(false)
          return
        }
      }
      finish(true)
    }, opts.timeoutMs)
    unsub = opts.deps.subscribe(() => check(false))
    check(true)
  })

  return {
    promise,
    bindTurn: ({ userMessageId, sessionId, sendSettled: didSettle }) => {
      if (userMessageId) boundUserMessageId = userMessageId
      if (sessionId && !boundSessionId) boundSessionId = sessionId
      if (didSettle) sendSettled = true
      check(true)
    },
    markCancelled: () => {
      if (settled) return
      cancelled = true
      finish(false)
    },
    cancel: () => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({ reply: '', timedOut: false, sessionChanged, cancelled })
    }
  }
}

export async function handleMuseControlRequest(
  request: MuseControlRequest,
  deps: MuseControlBridgeDeps = createDefaultDeps()
): Promise<MuseControlResponse> {
  const platformFilter = deps.platformId ?? 'meta-muse'
  const snap = deps.getSnapshot()

  // Respect platform allowlist before exposing state or mutating preferences.
  if (!isWorkspacePlatformEnabled(platformFilter, snap.modes)) {
    return {
      op: request.op,
      ok: false,
      code: 'unavailable',
      message: `Platform "${platformFilter}" is disabled by runtime configuration`
    }
  }

  if (request.op === 'list_muses') {
    const groupFilter = request.group?.trim().toLowerCase()
    const statusFilter = request.status?.trim().toLowerCase()

    const allMuses: MuseControlBotView[] = snap.bots
      .filter((b) => b.platformId === platformFilter)
      .map((bot) => {
        const account = snap.accounts[bot.activeAccountId]
        const groupName = resolveGroupName(bot.groupId, snap.groups)
        const dormant = isWorkspaceAccountDormant(bot.activeAccountId, snap)
        const msgs = snap.messages[bot.id] ?? []
        const lastMsg = msgs.at(-1)
        const lastBotMsg = [...msgs].reverse().find((m) => m.role === 'bot' && m.text.trim())
        const lastStatusTag = lastBotMsg ? parseStatusTag(lastBotMsg.text) : null
        const needsHuman = snap.needsHuman[bot.id] ?? null
        return {
          botId: bot.id,
          accountId: bot.activeAccountId,
          name: bot.name,
          groupId: bot.groupId,
          groupName,
          status: account?.status ?? 'offline',
          ...(account?.statusDetail ? { statusDetail: account.statusDetail } : {}),
          dormant,
          typing: snap.typing[bot.id] === true,
          busy: snap.activity[bot.activeAccountId]?.busy === true,
          messageCount: msgs.length,
          ...(lastMsg?.createdAt ? { lastMessageAt: lastMsg.createdAt } : {}),
          ...(lastMsg ? { lastRole: lastMsg.role, lastTextPreview: lastMsg.text.slice(0, 240) } : {}),
          lastStatusTag,
          needsHuman
        }
      })

    const filtered = allMuses.filter((m) => {
      if (statusFilter && m.status.toLowerCase() !== statusFilter) return false
      if (request.dormant !== undefined && m.dormant !== request.dormant) return false
      if (groupFilter && m.groupId.toLowerCase() !== groupFilter && m.groupName.toLowerCase() !== groupFilter) {
        return false
      }
      return true
    })

    return {
      op: 'list_muses',
      ok: true,
      muses: filtered,
      summary: {
        total: allMuses.length,
        online: allMuses.filter((m) => m.status === 'online' || m.status === 'busy' || m.status === 'attention').length,
        dormant: allMuses.filter((m) => m.dormant).length,
        typing: allMuses.filter((m) => m.typing).length
      }
    }
  }

  if (request.op === 'list_escalations') {
    const escalations: MuseControlEscalationView[] = []

    for (const bot of snap.bots) {
      if (bot.platformId !== platformFilter) continue
      const msgs = snap.messages[bot.id] ?? []
      const lastBotMsg = [...msgs].reverse().find((m) => m.role === 'bot' && m.text.trim())
      const parsed = lastBotMsg ? parseStatusTag(lastBotMsg.text) : null
      const flagged = snap.needsHuman[bot.id]

      if (parsed && (parsed.kind === 'escalate' || parsed.kind === 'need_human')) {
        escalations.push({
          botId: bot.id,
          accountId: bot.activeAccountId,
          name: bot.name,
          groupId: bot.groupId,
          groupName: resolveGroupName(bot.groupId, snap.groups),
          kind: parsed.kind,
          reason: parsed.reason,
          ...(lastBotMsg ? { messageId: lastBotMsg.id, lastReply: lastBotMsg.text.slice(0, 1200) } : {}),
          at: lastBotMsg?.createdAt ?? flagged?.at ?? Date.now()
        })
      } else if (flagged) {
        escalations.push({
          botId: bot.id,
          accountId: bot.activeAccountId,
          name: bot.name,
          groupId: bot.groupId,
          groupName: resolveGroupName(bot.groupId, snap.groups),
          kind: 'need_human',
          reason: flagged.reason,
          messageId: flagged.messageId,
          at: flagged.at,
          ...(lastBotMsg ? { lastReply: lastBotMsg.text.slice(0, 1200) } : {})
        })
      }
    }
    return { op: 'list_escalations', ok: true, escalations }
  }

  if (request.op === 'list_groups') {
    const groups: MuseControlGroupView[] = snap.groups.map((g) => {
      const bots = snap.bots.filter((b) => b.platformId === platformFilter && b.groupId === g.id)
      const statuses: Record<string, number> = {}
      for (const b of bots) {
        const st = snap.accounts[b.activeAccountId]?.status ?? 'unknown'
        statuses[st] = (statuses[st] ?? 0) + 1
      }
      return { id: g.id, name: g.name, count: bots.length, statuses }
    })
    return { op: 'list_groups', ok: true, groups }
  }

  if (request.op === 'list_proxy_pool') {
    try {
      if (!deps.listProxyPool) {
        return { op: 'list_proxy_pool', ok: false, code: 'unavailable', message: 'Proxy pool bridge is unavailable' }
      }
      const items = await deps.listProxyPool()
      return { op: 'list_proxy_pool', ok: true, items }
    } catch (error) {
      return { op: 'list_proxy_pool', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'test_proxy_pool') {
    try {
      if (!deps.testProxyPool) {
        return { op: 'test_proxy_pool', ok: false, code: 'unavailable', message: 'Proxy pool test bridge is unavailable' }
      }
      const results = await deps.testProxyPool(request.ids)
      return { op: 'test_proxy_pool', ok: true, results }
    } catch (error) {
      return { op: 'test_proxy_pool', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'import_proxy_pool') {
    try {
      if (!deps.importProxyPool) {
        return { op: 'import_proxy_pool', ok: false, code: 'unavailable', message: 'Proxy pool import bridge is unavailable' }
      }
      const result = await deps.importProxyPool(request.rawText, request.defaultMode)
      return { op: 'import_proxy_pool', ok: true, result }
    } catch (error) {
      return { op: 'import_proxy_pool', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  const bot = findTargetBot(request.target, snap.bots, platformFilter)
  if (!bot) {
    return {
      op: request.op,
      ok: false,
      code: 'not_found',
      message: `No bot/account found for target "${request.target}"`
    }
  }

  const accountId = bot.activeAccountId

  if (request.op === 'muse_rpc') {
    try {
      if (!deps.museRpc) {
        return { op: 'muse_rpc', ok: false, code: 'unavailable', message: 'Muse RPC bridge is unavailable' }
      }
      const data = await deps.museRpc(accountId, request.method, request.params ?? {})
      return { op: 'muse_rpc', ok: true, accountId, method: request.method, data }
    } catch (error) {
      return { op: 'muse_rpc', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'fs_list') {
    const safePath = validateRelativeSandboxPath(request.path ?? '.')
    if (!safePath) {
      return { op: 'fs_list', ok: false, code: 'invalid_request', message: 'Path must be relative with no ".." traversal' }
    }
    try {
      if (!deps.museRpc) {
        return { op: 'fs_list', ok: false, code: 'unavailable', message: 'Muse RPC bridge is unavailable' }
      }
      const data = await deps.museRpc(accountId, 'fs.list', { path: safePath })
      return { op: 'fs_list', ok: true, accountId, path: safePath, data }
    } catch (error) {
      return { op: 'fs_list', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'fs_read') {
    const safePath = validateRelativeSandboxPath(request.path)
    if (!safePath) {
      return { op: 'fs_read', ok: false, code: 'invalid_request', message: 'Path must be relative with no ".." traversal' }
    }
    try {
      if (!deps.museRpc) {
        return { op: 'fs_read', ok: false, code: 'unavailable', message: 'Muse RPC bridge is unavailable' }
      }
      let off = Math.max(0, Math.floor(request.offset ?? 0))
      const maxBytes = Math.min(4 * 1024 * 1024, Math.max(1, Math.floor(request.maxBytes ?? 524288)))
      const chunkSize = Math.min(131072, Math.max(4096, Math.floor(request.chunkSize ?? 65536)))
      const chunks: string[] = []
      let total = 0
      let eof = false
      while (total < maxBytes) {
        const want = Math.min(chunkSize, maxBytes - total)
        const r = (await deps.museRpc(accountId, 'fs.read', { path: safePath, offset: off, len: want })) as {
          data_base64?: string
          len?: number
          eof?: boolean
        } | null
        const b64 = r?.data_base64 ?? ''
        if (b64) chunks.push(b64)
        const got = Number(r?.len ?? 0)
        total += got
        off += got
        eof = Boolean(r?.eof)
        if (eof || got <= 0) break
      }
      const merged = concatBase64Chunks(chunks)
      return {
        op: 'fs_read',
        ok: true,
        accountId,
        path: safePath,
        bytes: merged.bytes,
        eof,
        data_base64: merged.dataBase64
      }
    } catch (error) {
      return { op: 'fs_read', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'fs_write') {
    const safePath = validateRelativeSandboxPath(request.path)
    if (!safePath) {
      return { op: 'fs_write', ok: false, code: 'invalid_request', message: 'Path must be relative with no ".." traversal' }
    }
    try {
      if (!deps.museRpc) {
        return { op: 'fs_write', ok: false, code: 'unavailable', message: 'Muse RPC bridge is unavailable' }
      }
      const data = await deps.museRpc(accountId, 'fs.write', {
        path: safePath,
        data_base64: request.data_base64,
        overwrite: request.overwrite !== false,
        append: request.append === true,
        create_parent: request.create_parent !== false
      })
      return { op: 'fs_write', ok: true, accountId, path: safePath, data }
    } catch (error) {
      return { op: 'fs_write', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'refresh_quota') {
    try {
      if (!deps.refreshQuota) {
        return { op: 'refresh_quota', ok: false, code: 'unavailable', message: 'Muse refreshQuota bridge is unavailable' }
      }
      const quota = await deps.refreshQuota(accountId)
      const liveStatus = deps.getLiveStatus ? await deps.getLiveStatus(accountId).catch(() => null) : null
      return {
        op: 'refresh_quota',
        ok: true,
        accountId,
        quota,
        ...(liveStatus !== null && liveStatus !== undefined ? { liveStatus } : {})
      }
    } catch (error) {
      return { op: 'refresh_quota', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'get_proxy') {
    try {
      if (!deps.getProxy) {
        return { op: 'get_proxy', ok: false, code: 'unavailable', message: 'Muse getProxy bridge is unavailable' }
      }
      const proxy = await deps.getProxy(accountId)
      return { op: 'get_proxy', ok: true, accountId, proxy }
    } catch (error) {
      return { op: 'get_proxy', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'set_proxy') {
    try {
      if (!deps.setProxy) {
        return { op: 'set_proxy', ok: false, code: 'unavailable', message: 'Muse setProxy bridge is unavailable' }
      }
      if (request.disconnectFirst) {
        await deps.disconnectAccount(accountId).catch(() => undefined)
      }
      const proxy = await deps.setProxy(accountId, request.config)
      return { op: 'set_proxy', ok: true, accountId, proxy }
    } catch (error) {
      return { op: 'set_proxy', ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  if (request.op === 'get_messages') {
    const account = snap.accounts[accountId]
    const raw = snap.messages[bot.id] ?? []
    const limit = Math.min(100, Math.max(1, request.limit ?? 20))
    const slice = raw.slice(-limit)
    const messages: MuseControlMessageView[] = slice.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
      ...(m.delivery === 'sending' ? { streaming: true } : {}),
      ...(m.delivery === 'failed' || m.error ? { failed: true } : {}),
      ...(m.role === 'bot' ? { statusTag: parseStatusTag(m.text) } : {})
    }))
    const lastBot = [...raw].reverse().find((m) => m.role === 'bot' && m.text.trim())
    return {
      op: 'get_messages',
      ok: true,
      botId: bot.id,
      accountId,
      name: bot.name,
      status: account?.status ?? 'offline',
      dormant: isWorkspaceAccountDormant(accountId, snap),
      typing: snap.typing[bot.id] === true,
      messages,
      lastStatusTag: lastBot ? parseStatusTag(lastBot.text) : null
    }
  }

  if (request.op === 'wake_muse') {
    void wakeWorkspaceAccount(accountId, deps)
    const finalStatus = await waitForAccountOnline(accountId, request.waitOnlineMs ?? 10_000, deps)
    const afterSnap = deps.getSnapshot()
    return {
      op: 'wake_muse',
      ok: true,
      botId: bot.id,
      accountId,
      status: finalStatus,
      dormant: isWorkspaceAccountDormant(accountId, afterSnap)
    }
  }

  if (request.op === 'sleep_muse') {
    const activeTurn = activeControlTurns.get(bot.id)
    if (activeTurn) {
      activeTurn.markCancelled()
    }
    await sleepWorkspaceAccount(accountId, deps)
    const afterSnap = deps.getSnapshot()
    return {
      op: 'sleep_muse',
      ok: true,
      botId: bot.id,
      accountId,
      status: afterSnap.accounts[accountId]?.status ?? 'offline',
      dormant: isWorkspaceAccountDormant(accountId, afterSnap)
    }
  }

  if (request.op === 'cancel_run') {
    const activeTurn = activeControlTurns.get(bot.id)
    const wasRunning = Boolean(activeTurn) || snap.typing[bot.id] === true || snap.activity[accountId]?.busy === true
    if (activeTurn) {
      activeTurn.markCancelled()
    }
    if (wasRunning) {
      await deps.cancelGeneration(bot.id)
    }
    return { op: 'cancel_run', ok: true, botId: bot.id, accountId, cancelled: wasRunning }
  }

  if (request.op === 'send_prompt') {
    const startedAt = Date.now()
    const account = snap.accounts[accountId]
    if (!account || (account.status !== 'online' && account.status !== 'attention' && account.status !== 'busy')) {
      return {
        op: 'send_prompt',
        ok: false,
        code: 'offline',
        message: `Account "${accountId}" is currently ${account?.status ?? 'offline'}. Call wake_muse first.`
      }
    }
    if (snap.typing[bot.id] === true || activeControlTurns.has(bot.id)) {
      return {
        op: 'send_prompt',
        ok: false,
        code: 'busy',
        message: `Bot "${bot.id}" is currently generating a reply.`
      }
    }

    const sendAbort = new AbortController()
    let activeWaiter: ReplyWaitHandle | undefined
    const turnControl: ActiveControlTurn = {
      cancelled: false,
      abort: sendAbort,
      markCancelled: () => {
        if (turnControl.cancelled) return
        turnControl.cancelled = true
        sendAbort.abort(new DOMException('Muse control request cancelled', 'AbortError'))
        activeWaiter?.markCancelled()
      }
    }
    activeControlTurns.set(bot.id, turnControl)
    const releaseTurnLock = () => {
      if (activeControlTurns.get(bot.id) === turnControl) {
        activeControlTurns.delete(bot.id)
      }
    }

    let expectedSessionId = bot.activeSessionId
    if (request.newSession) {
      let sessionResult: StartNewMuseSessionResult
      try {
        sessionResult = await deps.startNewSession(bot.id)
      } catch (error) {
        releaseTurnLock()
        return {
          op: 'send_prompt',
          ok: false,
          code: 'session_failed',
          message: error instanceof Error ? error.message : `Failed to create a new Muse session for "${bot.id}".`
        }
      }
      const createdId = sessionResult?.sessionId?.trim()
      if (!sessionResult?.ok || !createdId) {
        releaseTurnLock()
        return {
          op: 'send_prompt',
          ok: false,
          code: 'session_failed',
          message: sessionResult?.error || `Failed to create a new Muse session for "${bot.id}".`
        }
      }
      if (turnControl.cancelled) {
        releaseTurnLock()
        return {
          op: 'send_prompt',
          ok: false,
          code: 'send_failed',
          message: 'Send was cancelled before dispatch.'
        }
      }
      expectedSessionId = createdId
    }

    const beforeSnap = deps.getSnapshot()
    const beforeMsgs = beforeSnap.messages[bot.id] ?? []
    const baselineIds = new Set(beforeMsgs.map((m) => m.id))

    let acceptedInfo: { messageId: string; sessionId?: string } | undefined

    // Non-waiting dispatch: return immediately once platform acknowledges acceptance
    // (or once send settles as queued/failed) so slow generation streams never trigger 15s IPC timeouts.
    if (!request.wait) {
      let resolveAccepted!: (info: { messageId: string; sessionId?: string }) => void
      const acceptedPromise = new Promise<{ messageId: string; sessionId?: string }>((resolve) => {
        resolveAccepted = resolve
      })
      const sendPromise = Promise.resolve().then(() =>
        deps.sendMessage(bot.id, request.text, {
          signal: sendAbort.signal,
          onAccepted: (info) => {
            if (!acceptedInfo) {
              acceptedInfo = info
              resolveAccepted(info)
            }
          }
        })
      )
      // Release per-bot concurrency lock once the underlying send completes, and
      // prevent unhandled rejections if the stream fails after returning early on acceptance.
      void sendPromise.catch(() => undefined).finally(releaseTurnLock)

      type NonWaitRace =
        | { kind: 'accepted'; info: { messageId: string; sessionId?: string } }
        | { kind: 'settled'; result: SendMessageResult }
        | { kind: 'threw'; error: unknown }

      const raceResult = await Promise.race<NonWaitRace>([
        acceptedPromise.then((info) => ({ kind: 'accepted' as const, info })),
        sendPromise.then(
          (result) => ({ kind: 'settled' as const, result }),
          (error) => ({ kind: 'threw' as const, error })
        )
      ])

      if (raceResult.kind === 'accepted') {
        const resolvedSessionId = raceResult.info.sessionId ?? expectedSessionId
        return {
          op: 'send_prompt',
          ok: true,
          botId: bot.id,
          accountId,
          messageId: raceResult.info.messageId,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          delivery: 'accepted',
          accepted: true,
          queued: false,
          replyStatus: 'pending',
          waited: false,
          timedOut: false,
          durationMs: Date.now() - startedAt
        }
      }

      releaseTurnLock()
      if (raceResult.kind === 'threw') {
        return {
          op: 'send_prompt',
          ok: false,
          code: 'send_failed',
          message: raceResult.error instanceof Error ? raceResult.error.message : 'Failed to deliver message to Muse.'
        }
      }

      const sendResult = raceResult.result
      if (!sendResult || (!sendResult.accepted && !sendResult.queued)) {
        return {
          op: 'send_prompt',
          ok: false,
          code: 'send_failed',
          ...(sendResult?.messageId ? { messageId: sendResult.messageId } : {}),
          message: sendResult?.error || 'Message was not accepted by the platform adapter.'
        }
      }

      const resolvedSessionId = sendResult.sessionId ?? expectedSessionId
      if (sendResult.queued && !sendResult.accepted) {
        return {
          op: 'send_prompt',
          ok: true,
          botId: bot.id,
          accountId,
          ...(sendResult.messageId ? { messageId: sendResult.messageId } : {}),
          ...(sendResult.outboxItemId ? { outboxItemId: sendResult.outboxItemId } : {}),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          delivery: 'queued',
          accepted: false,
          queued: true,
          replyStatus: 'pending',
          waited: false,
          timedOut: false,
          durationMs: Date.now() - startedAt
        }
      }

      const replyStatus: MuseControlReplyStatus = sendResult.ok
        ? 'completed'
        : sendResult.failureKind === 'stopped' || turnControl.cancelled
          ? 'cancelled'
          : sendResult.noReply
            ? 'no_reply'
            : 'error'
      return {
        op: 'send_prompt',
        ok: true,
        botId: bot.id,
        accountId,
        ...(sendResult.messageId ? { messageId: sendResult.messageId } : {}),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        delivery: 'accepted',
        accepted: true,
        queued: false,
        replyStatus,
        ...(!sendResult.ok && sendResult.error ? { replyError: sendResult.error } : {}),
        waited: false,
        timedOut: false,
        durationMs: Date.now() - startedAt
      }
    }

    // Waiting dispatch: track delivery acceptance and reply completion separately,
    // bound strictly to this turn's user message and session.
    const replyWaiter = startReplyWaiter({
      botId: bot.id,
      accountId,
      baselineIds,
      expectedSessionId,
      timeoutMs: request.timeoutMs ?? 120_000,
      deps
    })
    activeWaiter = replyWaiter

    const sendPromise = Promise.resolve().then(() =>
      deps.sendMessage(bot.id, request.text, {
        signal: sendAbort.signal,
        onAccepted: (info) => {
          if (sendAbort.signal.aborted) return
          if (!acceptedInfo) {
            acceptedInfo = info
          }
          replyWaiter.bindTurn({
            userMessageId: info.messageId,
            sessionId: info.sessionId ?? expectedSessionId
          })
        }
      })
    )
    void sendPromise.catch(() => undefined).finally(releaseTurnLock)

    type WaitRace =
      | { kind: 'send_settled'; result: SendMessageResult }
      | { kind: 'send_threw'; error: unknown }
      | { kind: 'wait_done'; outcome: ReplyWaitOutcome }

    const first = await Promise.race<WaitRace>([
      sendPromise.then(
        (result) => ({ kind: 'send_settled' as const, result }),
        (error) => ({ kind: 'send_threw' as const, error })
      ),
      replyWaiter.promise.then((outcome) => ({ kind: 'wait_done' as const, outcome }))
    ])

    if (first.kind === 'wait_done') {
      const waitRes = first.outcome
      if (waitRes.cancelled || turnControl.cancelled) {
        releaseTurnLock()
        if (!acceptedInfo) {
          return {
            op: 'send_prompt',
            ok: false,
            code: 'send_failed',
            message: 'Send was cancelled before platform acceptance.'
          }
        }
        const resolvedSessionId = acceptedInfo.sessionId ?? expectedSessionId
        return {
          op: 'send_prompt',
          ok: true,
          botId: bot.id,
          accountId,
          messageId: acceptedInfo.messageId,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          delivery: 'accepted',
          accepted: true,
          queued: false,
          replyStatus: 'cancelled',
          waited: true,
          timedOut: false,
          reply: '',
          statusTag: null,
          durationMs: Date.now() - startedAt
        }
      }
      if (!acceptedInfo && waitRes.timedOut && !waitRes.reply) {
        // Abort the in-flight send so it cannot later enqueue into outbox or double-send
        // when the caller retries after this pre-ACK timeout.
        sendAbort.abort(new DOMException('Muse control request timed out before acceptance', 'AbortError'))
        releaseTurnLock()
        return {
          op: 'send_prompt',
          ok: false,
          code: 'timeout',
          message: 'Timed out before platform accepted the message.'
        }
      }
      const resolvedSessionId = acceptedInfo?.sessionId ?? expectedSessionId
      const replyStatus: MuseControlReplyStatus = waitRes.sessionChanged
        ? 'session_changed'
        : waitRes.timedOut
          ? 'timed_out'
          : 'completed'
      return {
        op: 'send_prompt',
        ok: true,
        botId: bot.id,
        accountId,
        ...(acceptedInfo?.messageId ? { messageId: acceptedInfo.messageId } : {}),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        delivery: 'accepted',
        accepted: true,
        queued: false,
        replyStatus,
        waited: true,
        timedOut: waitRes.timedOut,
        ...(waitRes.replyMessageId ? { replyMessageId: waitRes.replyMessageId } : {}),
        reply: waitRes.reply,
        statusTag: waitRes.reply ? parseStatusTag(waitRes.reply) : null,
        durationMs: Date.now() - startedAt
      }
    }

    if (first.kind === 'send_threw') {
      replyWaiter.cancel()
      releaseTurnLock()
      if (acceptedInfo) {
        const resolvedSessionId = acceptedInfo.sessionId ?? expectedSessionId
        const isCancelled =
          turnControl.cancelled ||
          (first.error instanceof Error && first.error.name === 'AbortError')
        return {
          op: 'send_prompt',
          ok: true,
          botId: bot.id,
          accountId,
          messageId: acceptedInfo.messageId,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          delivery: 'accepted',
          accepted: true,
          queued: false,
          replyStatus: isCancelled ? 'cancelled' : 'error',
          replyError: first.error instanceof Error ? first.error.message : 'Reply stream failed after acceptance.',
          waited: true,
          timedOut: false,
          reply: '',
          statusTag: null,
          durationMs: Date.now() - startedAt
        }
      }
      return {
        op: 'send_prompt',
        ok: false,
        code: 'send_failed',
        message: first.error instanceof Error ? first.error.message : 'Failed to deliver message to Muse.'
      }
    }

    const sendResult = first.result
    if (!sendResult || (!sendResult.accepted && !sendResult.queued)) {
      replyWaiter.cancel()
      releaseTurnLock()
      return {
        op: 'send_prompt',
        ok: false,
        code: 'send_failed',
        ...(sendResult?.messageId ? { messageId: sendResult.messageId } : {}),
        message: sendResult?.error || 'Message was not accepted by the platform adapter.'
      }
    }

    const resolvedSessionId = sendResult.sessionId ?? acceptedInfo?.sessionId ?? expectedSessionId
    const resolvedMessageId = sendResult.messageId ?? acceptedInfo?.messageId

    if (sendResult.queued && !sendResult.accepted) {
      replyWaiter.cancel()
      releaseTurnLock()
      return {
        op: 'send_prompt',
        ok: true,
        botId: bot.id,
        accountId,
        ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
        ...(sendResult.outboxItemId ? { outboxItemId: sendResult.outboxItemId } : {}),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        delivery: 'queued',
        accepted: false,
        queued: true,
        replyStatus: 'pending',
        waited: false,
        timedOut: false,
        durationMs: Date.now() - startedAt
      }
    }

    // Platform accepted the message, but reply failed, was cancelled, or no reply arrived:
    // preserve `accepted: true` and `messageId` so callers do not blind-retry.
    if (!sendResult.ok || turnControl.cancelled) {
      replyWaiter.cancel()
      releaseTurnLock()
      const isCancelled = turnControl.cancelled || sendResult.failureKind === 'stopped'
      return {
        op: 'send_prompt',
        ok: true,
        botId: bot.id,
        accountId,
        ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        delivery: 'accepted',
        accepted: true,
        queued: false,
        replyStatus: isCancelled ? 'cancelled' : sendResult.noReply ? 'no_reply' : 'error',
        ...(sendResult.error ? { replyError: sendResult.error } : {}),
        waited: true,
        timedOut: false,
        reply: '',
        statusTag: null,
        durationMs: Date.now() - startedAt
      }
    }

    replyWaiter.bindTurn({
      userMessageId: resolvedMessageId,
      sessionId: resolvedSessionId,
      sendSettled: true
    })

    const waitRes = await replyWaiter.promise
    releaseTurnLock()
    const replyStatus: MuseControlReplyStatus =
      waitRes.cancelled || turnControl.cancelled
        ? 'cancelled'
        : waitRes.sessionChanged
          ? 'session_changed'
          : waitRes.timedOut
            ? 'timed_out'
            : 'completed'
    const cleanReply = replyStatus === 'cancelled' || replyStatus === 'session_changed' ? '' : waitRes.reply
    return {
      op: 'send_prompt',
      ok: true,
      botId: bot.id,
      accountId,
      ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      delivery: 'accepted',
      accepted: true,
      queued: false,
      replyStatus,
      waited: true,
      timedOut: waitRes.timedOut,
      ...(cleanReply && waitRes.replyMessageId ? { replyMessageId: waitRes.replyMessageId } : {}),
      reply: cleanReply,
      statusTag: cleanReply ? parseStatusTag(cleanReply) : null,
      durationMs: Date.now() - startedAt
    }
  }

  return {
    op: 'list_muses',
    ok: false,
    code: 'invalid_request',
    message: 'Unsupported control request'
  }
}

export function startMuseControlBridge(deps?: MuseControlBridgeDeps): () => void {
  const bridge = getBridge()?.museControl
  if (!bridge?.onRequest) return () => undefined
  return bridge.onRequest((request) => handleMuseControlRequest(request, deps))
}
