import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildBoardDeltaPrefix,
  extractSubstantiveBoardLines,
  fetchBoardDeltaPrefixForAccount,
  resetBoardCursors
} from './boardSync'

const SAMPLE_BOARD_V1 = `# 团队共享协作看板（BOARD.md）

> 自由读写

## 1. 正在做的任务
- 格式：- [进行中/已完成] <代号>
- [已完成] Muse-1 | make.fun 辞职信 | 21 项通过
- [进行中] Muse-3 | make.fun 每日新闻图 | 持续跟进

## 2. 避坑警告
- **Agent Arena**：每小时最多 5 份，超发会降级 restricted
`

const SAMPLE_BOARD_V2 = `${SAMPLE_BOARD_V1}
## 3. 求助区
- [求助] Muse-A2 | Delphi 提交 422 报错 | 已试刷新 token
- [点子] Muse-B1 | 新发现 $2,000 开源赏金 | https://example.com/bounty
`

describe('boardSync incremental cursor push', () => {
  beforeEach(() => {
    resetBoardCursors()
  })

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
    resetBoardCursors()
  })

  it('filters out headings, quotes, and boilerplate format hints', () => {
    const lines = extractSubstantiveBoardLines(SAMPLE_BOARD_V1)
    expect(lines).toHaveLength(3)
    expect(lines.some((l) => l.includes('格式'))).toBe(false)
    expect(lines[0]).toContain('make.fun 辞职信')
  })

  it('sends initial digest once, returns empty (0 tokens) when unchanged, and pushes only delta on update', () => {
    const first = buildBoardDeltaPrefix('acc_m1', SAMPLE_BOARD_V1)
    expect(first).toContain('[团队黑板速报')
    expect(first).toContain('Agent Arena')

    // Unchanged board -> 0 bytes / 0 tokens
    const second = buildBoardDeltaPrefix('acc_m1', SAMPLE_BOARD_V1)
    expect(second).toBe('')

    // Board updated -> pushes ONLY the 2 newly added lines, NOT the old ones
    const third = buildBoardDeltaPrefix('acc_m1', SAMPLE_BOARD_V2)
    expect(third).toContain('[团队黑板新动态')
    expect(third).toContain('Delphi 提交 422')
    expect(third).toContain('新发现 $2,000 开源赏金')
    expect(third).not.toContain('make.fun 辞职信')

    // Subsequent call with V2 -> empty again
    expect(buildBoardDeltaPrefix('acc_m1', SAMPLE_BOARD_V2)).toBe('')
  })

  it('tracks independent cursors per account and caps shown lines', () => {
    const many = Array.from({ length: 10 }, (_, i) => `- 条目 ${i + 1}`).join('\n')
    const out = buildBoardDeltaPrefix('acc_a', many, { maxLines: 3 })
    expect(out).toContain('- 条目 1')
    expect(out).toContain('- 条目 3')
    expect(out).not.toContain('- 条目 4')
    expect(out).toContain('另有 7 条新增')

    // Another account still gets its own initial sync
    const outB = buildBoardDeltaPrefix('acc_b', many, { maxLines: 2 })
    expect(outB).toContain('- 条目 1')
    expect(outB).toContain('另有 8 条新增')
  })

  it('fetches via vault bridge and fails open when bridge is missing or errors', async () => {
    expect(await fetchBoardDeltaPrefixForAccount('acc_none')).toBe('')

    const readSharedBoard = vi.fn(async () => ({ ok: true, content: SAMPLE_BOARD_V1 }))
    ;(globalThis as { window?: unknown }).window = { electron: { vault: { readSharedBoard } } }

    const first = await fetchBoardDeltaPrefixForAccount('acc_live')
    expect(first).toContain('Agent Arena')
    const second = await fetchBoardDeltaPrefixForAccount('acc_live')
    expect(second).toBe('')
  })

  it('isolates cursors per group board path and forwards boardPath to readSharedBoard', async () => {
    const readSharedBoard = vi.fn(async (boardPath?: string) => {
      if (boardPath === 'BOARD-video.md') {
        return { ok: true, content: '# 视频组黑板\n- [视频] 新镜头 V1 渲染完成' }
      }
      if (boardPath === 'BOARD-code.md') {
        return { ok: true, content: '# 代码组黑板\n- [PR] example-target-repo 修复合并' }
      }
      return { ok: true, content: SAMPLE_BOARD_V1 }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { vault: { readSharedBoard } } }

    const videoDigest = await fetchBoardDeltaPrefixForAccount('acc_shared', {
      boardPath: 'BOARD-video.md',
      groupLabel: '视频组'
    })
    expect(readSharedBoard).toHaveBeenCalledWith('BOARD-video.md')
    expect(videoDigest).toContain('[视频组黑板速报（BOARD-video.md，首次同步）]')
    expect(videoDigest).toContain('新镜头 V1 渲染完成')
    expect(videoDigest).not.toContain('Agent Arena')

    // Reading BOARD-code.md for the same account keeps an independent cursor
    const codeDigest = await fetchBoardDeltaPrefixForAccount('acc_shared', {
      boardPath: 'BOARD-code.md',
      groupLabel: '代码组'
    })
    expect(readSharedBoard).toHaveBeenCalledWith('BOARD-code.md')
    expect(codeDigest).toContain('[代码组黑板速报（BOARD-code.md，首次同步）]')
    expect(codeDigest).toContain('example-target-repo')

    // Repeating BOARD-video.md with no changes returns empty
    expect(
      await fetchBoardDeltaPrefixForAccount('acc_shared', {
        boardPath: 'BOARD-video.md',
        groupLabel: '视频组'
      })
    ).toBe('')

    // Invalid explicit boardPath MUST fail closed (never fall back to global BOARD.md)
    readSharedBoard.mockClear()
    expect(
      await fetchBoardDeltaPrefixForAccount('acc_shared', {
        boardPath: '../secret.md',
        groupLabel: '视频组'
      })
    ).toBe('')
    expect(readSharedBoard).not.toHaveBeenCalled()
  })
})
