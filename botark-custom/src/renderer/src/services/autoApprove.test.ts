import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, PlatformAdapter } from '@adapters/types'
import { mapMuseApproval } from '@shared/museApprovals'
import {
  handleAutoApprovals,
  resetAutoApproveState,
  startAutoApproveLoop,
  sweepActiveApprovals,
  useAutoApproveStats
} from '@/services/autoApprove'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'

describe('autoApprove service', () => {
  let decideApproval: ReturnType<typeof vi.fn>
  let listApprovals: ReturnType<typeof vi.fn>
  let stopLoop: (() => void) | undefined

  beforeEach(() => {
    resetAutoApproveState()
    usePrefsStore.setState({ autoApproveMode: 'allow_always' })
    useBotStore.setState({
      accounts: {
        acc_muse_1: {
          id: 'acc_muse_1',
          platformId: 'meta-muse',
          displayName: 'Muse 1',
          handle: 'muse1@example.com',
          status: 'online'
        }
      }
    })
    decideApproval = vi.fn().mockResolvedValue(undefined)
    listApprovals = vi.fn().mockResolvedValue([])
    const stubAdapter = {
      id: 'meta-muse',
      name: 'Meta Muse',
      listAccounts: async () => [],
      connect: async () => 'online' as const,
      disconnect: async () => undefined,
      getStatus: () => 'online' as const,
      subscribe: () => () => undefined,
      onMessage: () => () => undefined,
      sendMessage: async () => ({ messageId: 'm1', acceptedAt: 1 }),
      listApprovals,
      decideApproval
    } as unknown as PlatformAdapter
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'meta-muse' ? stubAdapter : undefined
    )
  })

  afterEach(() => {
    stopLoop?.()
    stopLoop = undefined
    resetAutoApproveState()
    vi.restoreAllMocks()
  })

  it('auto-approves safe Sentinel cards, skips checkout cards, and deduplicates in-flight calls', async () => {
    const safeCard: MuseApproval = mapMuseApproval({
      approval_id: 'appr_1',
      status: 'pending',
      approval_type: 'network',
      payload: { network_payload: { host: 'github.com' } },
      decision_options: [
        { kind: 'allow_once' },
        { kind: 'allow_always', label: { scope: 'destination_domain' } },
        { kind: 'deny' }
      ]
    })
    const checkoutCard: MuseApproval = mapMuseApproval({
      approval_id: 'appr_pay',
      status: 'pending',
      payload: { browser_checkout_payload: { total: '$99' } },
      decision_options: [{ kind: 'allow_once' }, { kind: 'deny' }]
    })

    // Fire twice concurrently to verify in-flight deduplication
    handleAutoApprovals('meta-muse', 'acc_muse_1', [safeCard, checkoutCard])
    handleAutoApprovals('meta-muse', 'acc_muse_1', [safeCard, checkoutCard])

    await vi.waitFor(() => {
      expect(decideApproval).toHaveBeenCalledTimes(1)
    })
    expect(decideApproval).toHaveBeenCalledWith('acc_muse_1', 'appr_1', 'allow_always', {
      scope: 'destination_domain'
    })
    expect(useAutoApproveStats.getState().count).toBe(1)
  })

  it('does nothing when autoApproveMode is off, and sweeps immediately when turned back on', async () => {
    const pendingCard: MuseApproval = mapMuseApproval({
      approval_id: 'appr_bg_1',
      status: 'pending',
      approval_type: 'network',
      payload: { network_payload: { host: 'api.github.com' } }
    })
    listApprovals.mockResolvedValue([pendingCard])

    usePrefsStore.setState({ autoApproveMode: 'off' })
    stopLoop = startAutoApproveLoop()
    sweepActiveApprovals()
    expect(listApprovals).not.toHaveBeenCalled()
    expect(decideApproval).not.toHaveBeenCalled()

    usePrefsStore.getState().setAutoApproveMode('allow_once')
    await vi.waitFor(() => {
      expect(decideApproval).toHaveBeenCalledWith('acc_muse_1', 'appr_bg_1', 'allow_once', {
        scope: undefined
      })
    })
  })

  it('backs off failing listApprovals calls per account and deduplicates in-flight sweeps', async () => {
    listApprovals.mockRejectedValue(new Error('HTTP 502 service unavailable'))
    sweepActiveApprovals()
    await vi.waitFor(() => {
      expect(listApprovals).toHaveBeenCalledTimes(1)
    })
    // Immediate follow-up sweep should be skipped during failure backoff
    sweepActiveApprovals()
    expect(listApprovals).toHaveBeenCalledTimes(1)
  })
})
