export type StatusTag =
  | { kind: 'working' }
  | { kind: 'idle' }
  | { kind: 'need_human'; reason: string }
  | { kind: 'escalate'; reason: string }

/**
 * Parse explicit structured protocol tags emitted at the end of assistant turns:
 *   `[STATUS:WORKING]`
 *   `[STATUS:IDLE]`
 *   `[STATUS:ESCALATE:<reason>]`
 *   `[STATUS:NEED_HUMAN:<reason>]`
 *
 * Uses the LAST match so quoting protocol rules earlier in a reply never shadows
 * the actual terminal status.
 */
export function parseStatusTag(text: string): StatusTag | null {
  const matches = [
    ...(text || '').matchAll(/\[STATUS:(WORKING|IDLE|NEED_HUMAN|ESCALATE)(?::([^\]]*))?\]/gi)
  ]
  if (matches.length === 0) return null
  const last = matches[matches.length - 1]!
  const kind = last[1]!.toUpperCase()
  const detail = (last[2] ?? '').trim()
  if (kind === 'WORKING') return { kind: 'working' }
  if (kind === 'IDLE') return { kind: 'idle' }
  if (kind === 'ESCALATE') return { kind: 'escalate', reason: detail || 'Escalated for external handoff' }
  return { kind: 'need_human', reason: detail || 'Human intervention requested' }
}
