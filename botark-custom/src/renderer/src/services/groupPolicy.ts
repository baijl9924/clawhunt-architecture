export type TeamGroupKind = 'code' | 'video' | 'fleet' | 'general'

export const DEFAULT_SHARED_BOARD_PATH = 'BOARD.md'

const SAFE_BOARD_PATH_RE = /^(?:BOARD(?:-[A-Za-z0-9_-]{1,40})?\.md|boards\/[A-Za-z0-9_-]{1,60}\.md)$/i

/**
 * Validate a relative markdown board filename/path inside the shared workspace.
 * Restricts reads to dedicated board files (`BOARD.md`, `BOARD-*.md`, `boards/*.md`),
 * rejecting traversal, dot-segments, absolute paths, and unrelated workspace files.
 */
export function sanitizeBoardRelativePath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('..') || cleaned.includes('//') || cleaned.includes('\0')) {
    return undefined
  }
  if (/(?:^|\/)\./.test(cleaned)) return undefined
  if (!SAFE_BOARD_PATH_RE.test(cleaned)) return undefined
  if (cleaned.toLowerCase() === 'board.md') return DEFAULT_SHARED_BOARD_PATH
  return cleaned
}

/** Infer semantic team role from a sidebar group's display name. */
export function classifyGroupKindByName(groupName: string | undefined): TeamGroupKind {
  const name = (groupName || '').trim().toLowerCase()
  if (!name) return 'general'
  if (/代码|\bcode\b/.test(name)) return 'code'
  if (/视频|\bvideo\b/.test(name)) return 'video'
  if (/军团|\bfleet\b/.test(name)) return 'fleet'
  return 'general'
}

/**
 * Groups driven by an external gated orchestrator (e.g. ClawHunt Host Judge pipeline)
 * default to Auto-Pilot OFF instead of inheriting global `full`, preventing the
 * aggressive autonomous commander from overriding external precheck/review pauses.
 */
export function isExternalOrchestratedGroupName(groupName: string | undefined): boolean {
  return /\bclawhunt\b/i.test((groupName || '').trim())
}

/** Default per-group markdown board file inside `/srv/muse-shared`. */
export function defaultBoardPathForGroupName(groupName: string | undefined): string {
  switch (classifyGroupKindByName(groupName)) {
    case 'code':
      return 'BOARD-code.md'
    case 'video':
      return 'BOARD-video.md'
    case 'fleet':
      return 'BOARD-fleet.md'
    default:
      return DEFAULT_SHARED_BOARD_PATH
  }
}

/**
 * Resolve the markdown board path for a bot's group:
 * explicit valid per-group override first, otherwise semantic default by group name.
 */
export function resolveGroupBoardPath(
  groupId: string | undefined,
  groupName: string | undefined,
  overrides?: Readonly<Record<string, string>>
): string {
  if (groupId && overrides && Object.hasOwn(overrides, groupId)) {
    const valid = sanitizeBoardRelativePath(overrides[groupId])
    if (valid) return valid
  }
  return defaultBoardPathForGroupName(groupName)
}
