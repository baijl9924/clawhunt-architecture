import { getBridge } from '@/lib/bridge'
import { DEFAULT_SHARED_BOARD_PATH, sanitizeBoardRelativePath } from './groupPolicy'

const STORAGE_KEY = 'bothub-board-cursors-v1'
const DEFAULT_MAX_LINES = 6
const MAX_LINE_CHARS = 160

export interface BoardCursorEntry {
  hash: string
  seenLines: string[]
  updatedAt: number
}

type CursorMap = Record<string, BoardCursorEntry>

let memoryFallback: CursorMap = {}

function quickHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}

function loadCursors(): CursorMap {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const raw = globalThis.localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as CursorMap
        }
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return { ...memoryFallback }
}

function saveCursors(map: CursorMap): void {
  memoryFallback = { ...map }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
    }
  } catch {
    /* ignore storage errors */
  }
}

export function resetBoardCursors(): void {
  memoryFallback = {}
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    /* ignore */
  }
}

const BOILERPLATE_LINE_RE = /^(?:-\s*格式[:：]|[-*]\s*`(?:BOARD(?:-[a-z0-9_-]+)?\.md|kb\/|ideas\/|help\/|work\/|mail-registry\.md)`)/i

/**
 * Extract substantive task / pitfall / help / idea lines from BOARD.md,
 * ignoring headings, blockquotes, horizontal rules, and static format hints.
 */
export function extractSubstantiveBoardLines(markdown: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawLine of (markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#') || line.startsWith('>') || /^[-*_]{3,}$/.test(line)) continue
    if (BOILERPLATE_LINE_RE.test(line)) continue
    if (!line.startsWith('- ') && !line.startsWith('* ') && !line.startsWith('|')) continue
    if (/^\|\s*:?---/.test(line)) continue
    const clean = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export interface BoardDeltaOptions {
  maxLines?: number
  now?: number
  boardPath?: string
  groupLabel?: string
}

export interface PreparedBoardDelta {
  prefix: string
  commit: () => void
}

function resolveValidatedBoardPath(rawPath: string | undefined): string | null {
  if (rawPath === undefined) return DEFAULT_SHARED_BOARD_PATH
  return sanitizeBoardRelativePath(rawPath) ?? null
}

/**
 * Compute an incremental board digest without immediately mutating persisted cursors.
 * Call `commit()` only after the outbound message has actually been delivered.
 */
export function prepareBoardDeltaPrefix(
  accountId: string,
  boardContent: string,
  opts?: BoardDeltaOptions
): PreparedBoardDelta {
  const noop: PreparedBoardDelta = { prefix: '', commit: () => {} }
  const id = (accountId || '').trim()
  const normalized = (boardContent || '').replace(/\r\n/g, '\n').trim()
  if (!id || !normalized) return noop

  // Fail closed when an explicit boardPath is invalid (never fall back to global BOARD.md)
  const boardPath = resolveValidatedBoardPath(opts?.boardPath)
  if (!boardPath) return noop

  const cursorKey = boardPath === DEFAULT_SHARED_BOARD_PATH ? id : `${id}::${boardPath}`
  const groupLabel = (opts?.groupLabel || '').trim()
  const maxLines = Math.max(1, opts?.maxLines ?? DEFAULT_MAX_LINES)
  const now = opts?.now ?? Date.now()
  const hash = quickHash(normalized)
  const cursors = loadCursors()
  const prev = cursors[cursorKey]

  if (prev && prev.hash === hash) {
    return noop
  }

  const nextLines = extractSubstantiveBoardLines(normalized)
  const prevSet = new Set(prev?.seenLines ?? [])
  const delta = prev
    ? nextLines.filter((line) => !prevSet.has(line))
    : nextLines

  const commit = () => {
    const latest = loadCursors()
    latest[cursorKey] = {
      hash,
      seenLines: nextLines,
      updatedAt: now
    }
    saveCursors(latest)
  }

  if (delta.length === 0) {
    commit()
    return noop
  }

  const shown = delta.slice(0, maxLines)
  const isDefaultBoard = boardPath === DEFAULT_SHARED_BOARD_PATH && !groupLabel
  const more =
    delta.length > maxLines
      ? isDefaultBoard
        ? `\n（另有 ${delta.length - maxLines} 条新增，完整请运行 \`hub board\`）`
        : `\n（另有 ${delta.length - maxLines} 条新增，完整请查看 \`${boardPath}\`）`
      : ''
  const scopeName = groupLabel ? `${groupLabel}黑板` : '团队黑板'
  const title = isDefaultBoard
    ? prev
      ? '[团队黑板新动态（增量推送，完整见 hub board）]'
      : '[团队黑板速报（首次同步，完整见 hub board）]'
    : prev
      ? `[${scopeName}新动态（${boardPath}，增量推送）]`
      : `[${scopeName}速报（${boardPath}，首次同步）]`
  return {
    prefix: `${title}\n${shown.join('\n')}${more}\n\n`,
    commit
  }
}

/**
 * Compute and immediately commit an incremental board digest for a specific account.
 * Returns empty string (0 tokens) if nothing changed or boardPath is invalid.
 */
export function buildBoardDeltaPrefix(
  accountId: string,
  boardContent: string,
  opts?: BoardDeltaOptions
): string {
  const prepared = prepareBoardDeltaPrefix(accountId, boardContent, opts)
  if (prepared.prefix) prepared.commit()
  return prepared.prefix
}

/**
 * Fetch a shared markdown board via main-process IPC and return a prepared incremental
 * prefix + deferred `commit()` callback so callers only advance cursors after send succeeds.
 */
export async function prepareBoardDeltaPrefixForAccount(
  accountId: string,
  opts?: Omit<BoardDeltaOptions, 'now'>
): Promise<PreparedBoardDelta> {
  const noop: PreparedBoardDelta = { prefix: '', commit: () => {} }
  try {
    const readSharedBoard = getBridge()?.vault?.readSharedBoard
    if (typeof readSharedBoard !== 'function') return noop
    const boardPath = resolveValidatedBoardPath(opts?.boardPath)
    if (!boardPath) return noop
    const res =
      boardPath === DEFAULT_SHARED_BOARD_PATH
        ? await readSharedBoard()
        : await readSharedBoard(boardPath)
    if (!res?.ok || !res.content) return noop
    return prepareBoardDeltaPrefix(accountId, res.content, {
      ...opts,
      boardPath
    })
  } catch {
    return noop
  }
}

/**
 * Fetch a shared markdown board via main-process IPC and return an incremental prefix for the
 * account. Fails closed on invalid `boardPath`, and fails open on IPC errors.
 */
export async function fetchBoardDeltaPrefixForAccount(
  accountId: string,
  opts?: Omit<BoardDeltaOptions, 'now'>
): Promise<string> {
  const prepared = await prepareBoardDeltaPrefixForAccount(accountId, opts)
  if (prepared.prefix) prepared.commit()
  return prepared.prefix
}
