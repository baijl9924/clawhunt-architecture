import { describe, expect, it } from 'vitest'
import {
  classifyGroupKindByName,
  DEFAULT_SHARED_BOARD_PATH,
  defaultBoardPathForGroupName,
  resolveGroupBoardPath,
  sanitizeBoardRelativePath
} from './groupPolicy'

describe('groupPolicy board path validation and semantic defaults', () => {
  it('accepts safe relative markdown board paths and rejects traversal or sensitive paths', () => {
    expect(sanitizeBoardRelativePath('BOARD-video.md')).toBe('BOARD-video.md')
    expect(sanitizeBoardRelativePath('boards/team-a.md')).toBe('boards/team-a.md')
    expect(sanitizeBoardRelativePath('  board.md  ')).toBe('BOARD.md')

    expect(sanitizeBoardRelativePath('')).toBeUndefined()
    expect(sanitizeBoardRelativePath('../secrets.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('/etc/passwd.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('.state/db.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('.env.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('mail-registry.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('boards/./video.md')).toBeUndefined()
    expect(sanitizeBoardRelativePath('BOARD-video.txt')).toBeUndefined()
    expect(sanitizeBoardRelativePath('boards//double.md')).toBeUndefined()
  })

  it('infers semantic group kinds and dedicated board defaults from group names', () => {
    expect(classifyGroupKindByName('代码组')).toBe('code')
    expect(classifyGroupKindByName('Code Team')).toBe('code')
    expect(classifyGroupKindByName('视频组')).toBe('video')
    expect(classifyGroupKindByName('Video Creators')).toBe('video')
    expect(classifyGroupKindByName('Muse 军团')).toBe('fleet')
    expect(classifyGroupKindByName('Workspace')).toBe('general')

    expect(defaultBoardPathForGroupName('代码组')).toBe('BOARD-code.md')
    expect(defaultBoardPathForGroupName('视频组')).toBe('BOARD-video.md')
    expect(defaultBoardPathForGroupName('Muse 军团')).toBe('BOARD-fleet.md')
    expect(defaultBoardPathForGroupName('Workspace')).toBe(DEFAULT_SHARED_BOARD_PATH)
  })

  it('prefers valid explicit per-group overrides and falls back cleanly on invalid ones', () => {
    expect(
      resolveGroupBoardPath('grp_video', '视频组', { grp_video: 'boards/custom-video.md' })
    ).toBe('boards/custom-video.md')
    expect(
      resolveGroupBoardPath('grp_video', '视频组', { grp_video: '../escape.md' })
    ).toBe('BOARD-video.md')
    expect(resolveGroupBoardPath('grp_video', '视频组', {})).toBe('BOARD-video.md')
  })
})
