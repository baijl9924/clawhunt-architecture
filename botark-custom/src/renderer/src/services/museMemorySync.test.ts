import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import {
  mergeAnchoredBlock,
  syncAllOnlineMuseRules,
  syncMuseAccountRules,
  TEAM_RULES_END_MARKER,
  TEAM_RULES_START_MARKER
} from './museMemorySync'

describe('museMemorySync anchor-merge engine', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it('appends managed block while preserving 100% of existing personal SOUL.md content', () => {
    const personal = '# My Personal Muse\n\n- GitHub: example-team2026\n- Prefer make.fun bounties\n'
    const res = mergeAnchoredBlock(personal, '## Team Rules\n- Read BOARD.md first')
    expect(res.action).toBe('inserted')
    expect(res.merged).toContain('# My Personal Muse')
    expect(res.merged).toContain('example-team2026')
    expect(res.merged).toContain(TEAM_RULES_START_MARKER)
    expect(res.merged).toContain('Read BOARD.md first')
    expect(res.merged).toContain(TEAM_RULES_END_MARKER)
  })

  it('idempotently updates ONLY the anchored block and preserves content before and after it', () => {
    const existing = [
      '# Top Personal Notes',
      '',
      TEAM_RULES_START_MARKER,
      'OLD RULE v1',
      TEAM_RULES_END_MARKER,
      '',
      '## Bottom Personal Memories',
      '- Secret lesson learned'
    ].join('\n')

    const updated = mergeAnchoredBlock(existing, 'NEW RULE v2')
    expect(updated.action).toBe('updated')
    expect(updated.merged).toContain('# Top Personal Notes')
    expect(updated.merged).toContain('NEW RULE v2')
    expect(updated.merged).not.toContain('OLD RULE v1')
    expect(updated.merged).toContain('- Secret lesson learned')

    const second = mergeAnchoredBlock(updated.merged, 'NEW RULE v2')
    expect(second.action).toBe('unchanged')
  })

  it('backs up existing SOUL.md, writes merged base64 via fs.write, and triggers memory.reindex', async () => {
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'fs.read' && req.params?.['path'] === 'SOUL.md') {
        return { content: '# Existing Personal Soul\nKeep me!' }
      }
      return { ok: true }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { muse: { rpc } } }

    const res = await syncMuseAccountRules('acc_1', 'Muse 1', '## Shared Rules\n- Check BOARD.md', 'SOUL.md')
    expect(res.action).toBe('inserted')
    expect(res.path).toBe('SOUL.md')
    expect(res.backupPath).toMatch(/^\.botark-backups\/SOUL\.md\..*\.bak$/)

    const writeCalls = rpc.mock.calls.filter(([r]) => r.method === 'fs.write')
    expect(writeCalls).toHaveLength(2)
    // 1st write is the backup of original content
    expect(writeCalls[0]![0].params?.['path']).toBe(res.backupPath)
    // 2nd write is the merged SOUL.md with base64 payload
    expect(writeCalls[1]![0].params?.['path']).toBe('SOUL.md')
    const written = Buffer.from(String(writeCalls[1]![0].params?.['data_base64']), 'base64').toString('utf8')
    expect(written).toContain('# Existing Personal Soul')
    expect(written).toContain('Keep me!')
    expect(written).toContain('Check BOARD.md')

    expect(rpc.mock.calls.some(([r]) => r.method === 'memory.reindex')).toBe(true)
  })

  it('prefers previewWorkspaceFile (fs.raw) and returns unchanged on repeated sync', async () => {
    const existing = [
      '# Personal Soul',
      '',
      TEAM_RULES_START_MARKER,
      '## Shared Rules',
      TEAM_RULES_END_MARKER,
      ''
    ].join('\n')
    const previewWorkspaceFile = vi.fn(async () => ({
      path: 'SOUL.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from(existing, 'utf8').toString('base64'),
      byteLength: Buffer.byteLength(existing, 'utf8'),
      truncated: false
    }))
    const rpc = vi.fn(async () => ({ ok: true }))
    ;(globalThis as { window?: unknown }).window = {
      electron: { muse: { rpc, previewWorkspaceFile } }
    }

    const res = await syncMuseAccountRules('acc_2', 'Muse 2', '## Shared Rules', 'SOUL.md')
    expect(res.action).toBe('unchanged')
    expect(previewWorkspaceFile).toHaveBeenCalledWith('acc_2', 'SOUL.md')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('aborts without writing if fs.list detects existing non-empty SOUL.md but all reads fail', async () => {
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'fs.read' || req.method === 'memory.get') {
        throw new Error('HTTP 422 missing field')
      }
      if (req.method === 'fs.list' && req.params?.['path'] === '') {
        return { entries: [{ name: 'SOUL.md', type: 'file', size: 795 }] }
      }
      return { ok: true }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { muse: { rpc } } }

    const res = await syncMuseAccountRules('acc_3', 'Muse 3', '## Shared Rules', 'SOUL.md')
    expect(res.action).toBe('error')
    expect(res.error).toContain('防止覆盖个人记忆')
    expect(rpc.mock.calls.some(([r]) => r.method === 'fs.write')).toBe(false)
  })

  it('scopes syncAllOnlineMuseRules to a single sidebar group when groupId is provided', async () => {
    const rpc = vi.fn(async (req: { accountId?: string; method: string }) => {
      if (req.method === 'fs.read') return { content: '# Existing\n' }
      return { ok: true }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { muse: { rpc } } }

    useBotStore.setState({
      bots: [
        {
          id: 'b_code',
          name: 'Code Bot',
          emoji: '💻',
          description: '',
          platformId: 'meta-muse',
          groupId: 'grp_code',
          accountIds: ['acc_code'],
          activeAccountId: 'acc_code',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        },
        {
          id: 'b_video',
          name: 'Video Bot',
          emoji: '🎬',
          description: '',
          platformId: 'meta-muse',
          groupId: 'grp_video',
          accountIds: ['acc_video'],
          activeAccountId: 'acc_video',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      accounts: {
        acc_code: { id: 'acc_code', platformId: 'meta-muse', handle: '@c', displayName: 'Code', status: 'online' },
        acc_video: { id: 'acc_video', platformId: 'meta-muse', handle: '@v', displayName: 'Video', status: 'online' }
      }
    })

    const results = await syncAllOnlineMuseRules('## Video Rules', 'SOUL.md', { groupId: 'grp_video' })
    expect(results.map((r) => r.accountId)).toEqual(['acc_video'])
    expect(rpc.mock.calls.some(([r]) => r.accountId === 'acc_code')).toBe(false)

    // Shared account across 2 groups MUST be skipped with an error instead of overwriting across groups
    rpc.mockClear()
    useBotStore.setState((s) => ({
      bots: [
        ...s.bots,
        {
          id: 'b_shared_code',
          name: 'Shared Code',
          emoji: '💻',
          description: '',
          platformId: 'meta-muse',
          groupId: 'grp_code',
          accountIds: ['acc_video'],
          activeAccountId: 'acc_video',
          memory: [],
          notes: '',
          createdAt: 2,
          unread: 0
        }
      ]
    }))
    const sharedResults = await syncAllOnlineMuseRules('## Video Rules', 'SOUL.md', { groupId: 'grp_video' })
    expect(sharedResults).toHaveLength(1)
    expect(sharedResults[0]?.action).toBe('error')
    expect(sharedResults[0]?.error).toContain('多个分组共享')
    expect(rpc).not.toHaveBeenCalled()
  })
})
