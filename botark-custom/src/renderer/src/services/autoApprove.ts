import { create } from 'zustand'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, PlatformId } from '@adapters/types'
import { selectAutoApproveOption } from '@shared/museApprovals'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'

const RETRY_COOLDOWN_MS = 60_000
const BACKGROUND_POLL_MS = 12_000
const LIST_BACKOFF_BASE_MS = 15_000
const LIST_BACKOFF_MAX_MS = 60_000

const inFlight = new Set<string>()
const lastFailedAt = new Map<string, number>()
const listInFlight = new Set<string>()
const listFailureCount = new Map<string, number>()
const listNextAllowedAt = new Map<string, number>()

interface AutoApproveStatsState {
  count: number
  lastLabel?: string
  record: (label: string) => void
  reset: () => void
}

export const useAutoApproveStats = create<AutoApproveStatsState>()((set) => ({
  count: 0,
  lastLabel: undefined,
  record: (label) => set((s) => ({ count: s.count + 1, lastLabel: label })),
  reset: () => set({ count: 0, lastLabel: undefined })
}))

function approvalKey(platformId: PlatformId, accountId: string, approvalId: string): string {
  return `${platformId}:${accountId}:${approvalId}`
}

/** Reset internal in-flight/cooldown trackers (used in tests and cleanup). */
export function resetAutoApproveState(): void {
  inFlight.clear()
  lastFailedAt.clear()
  listInFlight.clear()
  listFailureCount.clear()
  listNextAllowedAt.clear()
  useAutoApproveStats.getState().reset()
}

/**
 * Inspect pending approvals for an account and auto-decide all safe non-checkout
 * cards when `usePrefsStore.autoApproveMode !== 'off'`.
 */
export function handleAutoApprovals(
  platformId: PlatformId,
  accountId: string,
  pending: readonly MuseApproval[]
): void {
  const mode = usePrefsStore.getState().autoApproveMode
  if (mode === 'off' || pending.length === 0) return

  const account = useBotStore.getState().accounts[accountId]
  if (!account || account.platformId !== platformId || account.status === 'offline') return

  const adapter = adapterRegistry.get(platformId)
  if (!adapter?.decideApproval) return

  const now = Date.now()
  for (const approval of pending) {
    const option = selectAutoApproveOption(approval, mode)
    if (!option) continue

    const key = approvalKey(platformId, accountId, approval.id)
    if (inFlight.has(key)) continue
    const failedAt = lastFailedAt.get(key)
    if (failedAt !== undefined && now - failedAt < RETRY_COOLDOWN_MS) continue

    inFlight.add(key)
    void adapter
      .decideApproval(accountId, approval.id, option.kind, { scope: option.scope })
      .then(() => {
        lastFailedAt.delete(key)
        useAutoApproveStats.getState().record(approval.host || approval.title || approval.id)
      })
      .catch((err) => {
        lastFailedAt.set(key, Date.now())
        console.warn('[auto-approve] decideApproval failed', platformId, accountId, approval.id, err)
      })
      .finally(() => {
        inFlight.delete(key)
      })
  }
}

/**
 * Poll all active background accounts whose adapters support `listApprovals`,
 * so unselected background Muse accounts also get auto-approved promptly.
 */
export function sweepActiveApprovals(): void {
  const mode = usePrefsStore.getState().autoApproveMode
  if (mode === 'off') return

  const now = Date.now()
  const accounts = Object.values(useBotStore.getState().accounts)
  for (const account of accounts) {
    if (account.status === 'offline' || account.status === 'error') continue
    if (account.platformId !== 'meta-muse' && account.status !== 'attention') continue
    if (listInFlight.has(account.id)) continue
    const nextAllowed = listNextAllowedAt.get(account.id)
    if (nextAllowed !== undefined && now < nextAllowed) continue
    const adapter = adapterRegistry.get(account.platformId)
    if (!adapter?.listApprovals) continue
    listInFlight.add(account.id)
    void adapter
      .listApprovals(account.id)
      .then((pending) => {
        listFailureCount.delete(account.id)
        listNextAllowedAt.delete(account.id)
        if (pending.length > 0) {
          handleAutoApprovals(account.platformId, account.id, pending)
        }
      })
      .catch(() => {
        const failures = (listFailureCount.get(account.id) ?? 0) + 1
        listFailureCount.set(account.id, failures)
        const backoff = Math.min(LIST_BACKOFF_MAX_MS, LIST_BACKOFF_BASE_MS * Math.pow(2, failures - 1))
        listNextAllowedAt.set(account.id, Date.now() + backoff)
      })
      .finally(() => {
        listInFlight.delete(account.id)
      })
  }
}

/**
 * Start background multi-account approval polling and react immediately when
 * the user switches `autoApproveMode` from `off` to an active mode.
 */
export function startAutoApproveLoop(): () => void {
  const timer = setInterval(sweepActiveApprovals, BACKGROUND_POLL_MS)
  let prevMode = usePrefsStore.getState().autoApproveMode
  const unsubPrefs = usePrefsStore.subscribe((state) => {
    const nextMode = state.autoApproveMode
    if (nextMode !== prevMode) {
      prevMode = nextMode
      if (nextMode !== 'off') {
        lastFailedAt.clear()
        listFailureCount.clear()
        listNextAllowedAt.clear()
        sweepActiveApprovals()
      }
    }
  })

  return () => {
    clearInterval(timer)
    unsubPrefs()
  }
}
