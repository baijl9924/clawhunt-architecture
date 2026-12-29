import { createServer } from 'node:http'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants as fsConstants, realpathSync } from 'node:fs'
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const HUB_VERSION = '2.2'
const CURRENT_DB_VERSION = 2
const MCP_PROTOCOL_VERSION = '2025-06-18'
const MAX_LOGIN_BODY_BYTES = 4 * 1024
const MAX_APPEND_BODY_BYTES = 64 * 1024
const LOGIN_RATE_WINDOW_MS = 5 * 60_000
const LOGIN_RATE_MAX_FAILURES = 10
const MAX_SSE_BACKPRESSURE_BYTES = 256 * 1024
const CI_FAILED_GRACE_TTL_MS = 30 * 60_000
const MAX_CLAIMS_PER_AGENT = 50
const MAX_CLAIMS_GLOBAL = 500
const MAX_RESERVATIONS_PER_AGENT = 50
const MAX_RESERVATIONS_GLOBAL = 500

const SENSITIVE_RE =
  /(?:^|\/)(?:\.state|\.git|\.ssh|\.secrets|tokens\.json|\.env(?:\..+)?|.*\.env(?:\..+)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))(?:\/|$)/i

const CODE_GROUP_MEMBERS = []

const VIDEO_GROUP_MEMBERS = []

const FLEET_GROUP_MEMBERS = [
  { slug: 'worker-fleet-1', role: 'Wave A Task Radar', githubStatus: 'none', accountId: 'acc_fleet_demo01', capabilities: ['radar', 'research', 'shared_hub'] },
  { slug: 'worker-fleet-2', role: 'Wave B Task Radar', githubStatus: 'none', accountId: 'acc_fleet_demo02', capabilities: ['radar', 'research', 'shared_hub'] },
  { slug: 'worker-fleet-3', role: 'Tracker Maintainer', githubStatus: 'none', accountId: 'acc_fleet_demo03', capabilities: ['tracker', 'research', 'shared_hub'] },
  { slug: 'worker-fleet-4', role: 'Code Review Relay', githubStatus: 'none', accountId: 'acc_fleet_demo04', capabilities: ['code_review_relay', 'attribution', 'shared_hub'] },
  { slug: 'worker-fleet-5', role: 'Patrol & Attribution', githubStatus: 'none', accountId: 'acc_fleet_demo05', capabilities: ['attribution', 'patrol', 'shared_hub'] },
]

function buildMemberPatterns(members, extraPatterns = []) {
  const out = new Set(extraPatterns)
  for (const m of members) {
    if (m.slug) {
      out.add(m.slug)
      const tail = m.slug.replace(/^muse\s*[·•\-_.\s]+\s*/i, '').trim()
      if (tail && tail.length >= 4) out.add(tail)
      // Support space-separated display variants like "Muse · Old 5" -> "old 5"
      const spaced = m.slug.replace(/[-_]+/g, ' ').trim()
      if (spaced && spaced !== m.slug) out.add(spaced)
    }
    if (m.accountId) out.add(m.accountId)
    if (m.github) out.add(m.github)
  }
  return [...out]
}

const CODE_AGENT_PATTERNS = buildMemberPatterns(CODE_GROUP_MEMBERS, [
  'worker-code-1', 'worker code 1', 'worker-code-2', 'worker-code-3', 'worker-code-4',
  'acc_code_demo01', 'acc_code_demo02',
])

const VIDEO_AGENT_PATTERNS = buildMemberPatterns(VIDEO_GROUP_MEMBERS, [
  'worker-video-1', 'worker-video-2', 'acc_video_demo01', 'acc_video_demo02',
])

const FLEET_AGENT_PATTERNS = buildMemberPatterns(FLEET_GROUP_MEMBERS, [
  'worker-fleet-legacy-1', 'worker-fleet-legacy-2',
])

function compileAgentPatternRegex(pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const startsAscii = /^[a-z0-9]/i.test(pattern)
  const endsAscii = /[a-z0-9]$/i.test(pattern)
  const prefix = startsAscii ? '(?<![a-z0-9_-])' : ''
  const suffix = endsAscii ? '(?![a-z0-9_-])' : ''
  return new RegExp(`${prefix}${escaped}${suffix}`, 'i')
}

const CODE_AGENT_REGEXES = CODE_AGENT_PATTERNS.map(compileAgentPatternRegex)
const VIDEO_AGENT_REGEXES = VIDEO_AGENT_PATTERNS.map(compileAgentPatternRegex)
const FLEET_AGENT_REGEXES = FLEET_AGENT_PATTERNS.map(compileAgentPatternRegex)

const VALID_GROUP_IDS = new Set(['code', 'video', 'fleet'])
const VALID_CLAIM_STATES = new Set(['claimed', 'in_review', 'approved', 'ci_failed'])
// Waiting for Host Judge review or formal submission is not offline: hold the lease for 24h
const REVIEW_HOLD_TTL_MS = 24 * 60 * 60_000
const VALID_MAIL_PRIORITIES = new Set(['normal', 'high', 'urgent'])
const COMPACTABLE_BOARDS = new Set(['BOARD.md', 'BOARD-code.md', 'BOARD-video.md', 'BOARD-fleet.md'])
const WILDCARD_RE = /[*?[\]{}]/

const GROUP_BOARD_FILES = {
  code: 'BOARD-code.md',
  video: 'BOARD-video.md',
  fleet: 'BOARD-fleet.md',
}

export function normalizeReservationPath(rel) {
  const cleaned = String(rel || '').trim().replace(/\\/g, '/')
  if (!cleaned) return ''
  const norm = posix.normalize(cleaned).replace(/^\/+/, '').replace(/\/+$/, '')
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return ''
  return norm
}

export function pathsOverlap(a, b) {
  const na = normalizeReservationPath(a)
  const nb = normalizeReservationPath(b)
  if (!na || !nb) return false
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`)
}

function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function cleanStr(val, maxLen = 500) {
  return String(val ?? '').trim().slice(0, maxLen)
}

function computeEtag(content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
  const hex = createHash('sha256').update(buf).digest('hex').slice(0, 32)
  return `"sha256-${hex}"`
}

function normalizeEtagValue(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  return s.replace(/^W\//i, '').replace(/^"|"$/g, '').trim()
}

function cleanTailStr(val, maxLen = 2500) {
  const s = String(val ?? '').trim()
  if (s.length <= maxLen) return s
  return s.slice(-maxLen)
}

function cleanTags(tags) {
  if (Array.isArray(tags)) {
    return tags
      .map((t) => cleanStr(t, 40).toLowerCase())
      .filter(Boolean)
      .slice(0, 12)
  }
  if (typeof tags === 'string') {
    return tags
      .split(/[,，\s]+/)
      .map((t) => cleanStr(t, 40).toLowerCase())
      .filter(Boolean)
      .slice(0, 12)
  }
  return []
}

function slugify(text) {
  const s = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return s || 'entry'
}

function escapeMdCell(text) {
  return String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '/')
    .trim()
}

function fmtTime(ts) {
  if (!ts) return '-'
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + 'Z'
}

function fmtStamp(ts) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function resolveGroupBoardFilename(groupId) {
  const g = cleanStr(groupId || '', 20).toLowerCase()
  return Object.hasOwn(GROUP_BOARD_FILES, g) ? GROUP_BOARD_FILES[g] : null
}

function parseGroupFilterParam(raw) {
  const g = cleanStr(raw || '', 20).toLowerCase()
  if (!g || g === 'all') return ''
  if (VALID_GROUP_IDS.has(g)) return g
  throw Object.assign(new Error('Invalid group parameter (expected all|code|video|fleet)'), { status: 400 })
}

function parseExplicitGroupBody(raw) {
  const g = cleanStr(raw || '', 20).toLowerCase()
  if (!g) return ''
  if (VALID_GROUP_IDS.has(g)) return g
  throw Object.assign(new Error('Invalid group value (expected code|video|fleet)'), { status: 400 })
}

function groupInfoById(id) {
  if (id === 'code') return { group: 'code', group_label: '代码组' }
  if (id === 'video') return { group: 'video', group_label: '视频组' }
  if (id === 'all') return { group: 'all', group_label: '全员广播' }
  return { group: 'fleet', group_label: 'Muse 军团' }
}

export function classifyAgentGroup(agentName, item = null) {
  if (item && typeof item === 'object') {
    const explicit = cleanStr(item.group, 20).toLowerCase()
    if (VALID_GROUP_IDS.has(explicit)) return groupInfoById(explicit)
  }
  const primary = String(agentName || '').trim()
  if (primary) {
    if (CODE_AGENT_REGEXES.some((re) => re.test(primary))) return groupInfoById('code')
    if (VIDEO_AGENT_REGEXES.some((re) => re.test(primary))) return groupInfoById('video')
    if (FLEET_AGENT_REGEXES.some((re) => re.test(primary))) return groupInfoById('fleet')
  }

  if (item && typeof item === 'object') {
    const labelText = [
      Array.isArray(item.tags) ? item.tags.join(' ') : '',
      item.title,
      item.subject,
    ]
      .filter(Boolean)
      .join(' ')
    if (labelText) {
      if (/\bcode[-_ ]?group\b|代码组/i.test(labelText)) return groupInfoById('code')
      if (/\bvideo[-_ ]?group\b|视频组/i.test(labelText)) return groupInfoById('video')
      if (/\bfleet[-_ ]?group\b|muse\s*军团/i.test(labelText)) return groupInfoById('fleet')
    }
    const aux = [item.resolved_by, item.claimed_by, labelText].filter(Boolean).join(' ')
    if (aux) {
      if (CODE_AGENT_REGEXES.some((re) => re.test(aux))) return groupInfoById('code')
      if (VIDEO_AGENT_REGEXES.some((re) => re.test(aux))) return groupInfoById('video')
      if (FLEET_AGENT_REGEXES.some((re) => re.test(aux))) return groupInfoById('fleet')
    }
  }
  return groupInfoById('fleet')
}

function buildAgentCapabilityCards(groupFilter = '', capabilityFilter = '') {
  const mkCard = (groupId, m) => ({
    slug: m.slug,
    account_id: m.accountId,
    group: groupId,
    group_label: groupInfoById(groupId).group_label,
    board_path: GROUP_BOARD_FILES[groupId],
    role: m.role || m.scope || '',
    ...(m.github ? { github: m.github } : {}),
    ...(m.schedule ? { schedule: m.schedule } : {}),
    ...(m.videoModel ? { video_model: m.videoModel } : {}),
    ...(m.extraQuota ? { extra_quota: m.extraQuota } : {}),
    ...(m.githubStatus ? { github_status: m.githubStatus } : {}),
    capabilities: m.capabilities || ['shared_hub'],
    protocols: ['http', 'sse', 'mcp'],
  })

  let cards = [
    ...CODE_GROUP_MEMBERS.map((m) => mkCard('code', m)),
    ...VIDEO_GROUP_MEMBERS.map((m) => mkCard('video', m)),
    ...FLEET_GROUP_MEMBERS.map((m) => mkCard('fleet', m)),
  ]
  if (groupFilter) cards = cards.filter((c) => c.group === groupFilter)
  if (capabilityFilter) {
    const cap = capabilityFilter.toLowerCase()
    cards = cards.filter((c) => c.capabilities.some((x) => x.toLowerCase() === cap))
  }
  return cards
}

/**
 * Plan deterministic board compaction while preserving multi-divider pinned sections
 * (roster tables, mission rules, group boundaries) and prior archive pointers.
 */
export function planBoardCompaction(rawText, {
  boardName = 'BOARD.md',
  thresholdBytes = 48 * 1024,
  keepLines = 120,
  maxHeaderBytes = 16 * 1024,
  force = false,
  now = Date.now(),
  archiveRel = '',
} = {}) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (!force && bytes <= thresholdBytes) {
    return { needed: false, bytes }
  }
  const lines = text.split('\n')
  const minRetainedEntries = 10
  if (lines.length <= minRetainedEntries + 2) {
    return { needed: false, bytes }
  }

  // Priority 1: Explicit pin marker `<!-- PINNED-END -->`
  // Priority 2: Explicit log/activity section heading (e.g. `## 三、最新动态`, `## 3. 代码组动态日志`, `## Recent Updates`)
  // Priority 3: Last `---` horizontal rule or first dated bullet within maxHeaderBytes
  const logHeadingRe =
    /^##\s+.*(?:最新动态|动态日志|进展日志|流水|活动记录|Recent\s+(?:Updates|Activity|Log)|Timeline|Activity\s+Log|Changelog|Updates\b)/i
  const pinnedMarkerRe = /<!--\s*PINNED-END\s*-->/i
  const autoCompactLineRe = /^>\s*\[Auto-Compacted\b/i
  const datedBulletRe = /^(?:-\s*)?\[[^\]]+\].*\d{4}-\d{2}-\d{2}\b|^-\s*(?:\[[^\]]+\]\s*)?\d{4}-\d{2}-\d{2}\b/

  let headerEnd = -1
  let scanBytes = 0
  let lastDividerIdx = -1
  let firstDatedBulletIdx = -1

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    const lineBytes = Buffer.byteLength(lines[i] + '\n', 'utf8')
    if (scanBytes + lineBytes > maxHeaderBytes && i > 0) {
      break
    }
    scanBytes += lineBytes
    if (pinnedMarkerRe.test(trimmed)) {
      headerEnd = i + 1
      break
    }
    if (logHeadingRe.test(trimmed)) {
      headerEnd = i + 1
      break
    }
    if (/^---\s*$/.test(trimmed)) {
      lastDividerIdx = i + 1
    }
    if (firstDatedBulletIdx === -1 && datedBulletRe.test(trimmed)) {
      firstDatedBulletIdx = i
    }
  }

  if (headerEnd === -1) {
    if (firstDatedBulletIdx > 0) {
      headerEnd = firstDatedBulletIdx
    } else if (lastDividerIdx > 0) {
      headerEnd = lastDividerIdx
    } else {
      headerEnd = Math.min(lines.length - minRetainedEntries, 1)
    }
  }

  // Extract existing Auto-Compacted pointer lines immediately below header so they stay visible (max 2 previous)
  const rawBodyLines = lines.slice(headerEnd)
  const priorPointers = []
  const bodyLines = []
  for (const line of rawBodyLines) {
    if (autoCompactLineRe.test(line.trim())) {
      priorPointers.push(line.trim())
    } else {
      bodyLines.push(line)
    }
  }

  // Trim blank lines at boundary
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift()
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop()

  if (bodyLines.length <= minRetainedEntries) {
    return { needed: false, bytes }
  }

  const maxTailBytes = Math.max(4 * 1024, Math.floor(thresholdBytes * 0.55))
  const effectiveKeepLines = Math.min(keepLines, Math.max(minRetainedEntries, bodyLines.length - 1))
  let tailStart = Math.max(0, bodyLines.length - effectiveKeepLines)
  let tailBytes = 0
  let chosenStart = bodyLines.length
  for (let i = bodyLines.length - 1; i >= tailStart; i--) {
    const lb = Buffer.byteLength(bodyLines[i] + '\n', 'utf8')
    const keptCount = bodyLines.length - i
    if (keptCount > minRetainedEntries && tailBytes + lb > maxTailBytes) break
    tailBytes += lb
    chosenStart = i
  }
  // Ensure at least 1 line is archived if bytes exceeded threshold (even with long lines)
  if (chosenStart === 0 && (force || bytes > thresholdBytes) && bodyLines.length > minRetainedEntries) {
    chosenStart = bodyLines.length - minRetainedEntries
  }

  const archivedLines = bodyLines.slice(0, chosenStart)
  const keptTailLines = bodyLines.slice(chosenStart)
  if (archivedLines.length === 0) {
    return { needed: false, bytes }
  }

  const stem = boardName.replace(/\.md$/i, '')
  const resolvedArchiveRel =
    archiveRel || `archive/${stem}-${fmtStamp(now)}-${randomBytes(2).toString('hex')}.md`
  const headerBlock = lines.slice(0, headerEnd).join('\n').trimEnd()
  const tailBlock = keptTailLines.join('\n').replace(/^\n+/, '')
  const newPointer = `> [Auto-Compacted ${fmtTime(now)}] Archived ${archivedLines.length} older lines to \`${resolvedArchiveRel}\``
  const pointerBlock = [...priorPointers.slice(-2), newPointer].join('\n')

  const compactedContent = [headerBlock, '', pointerBlock, '', tailBlock]
    .filter((seg, idx) => idx !== 0 || seg.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
  const finalCompacted = compactedContent.endsWith('\n') ? compactedContent : `${compactedContent}\n`
  const bytesAfter = Buffer.byteLength(finalCompacted, 'utf8')

  // Guard against 1-line archive churn when pinned header + minRetainedEntries already sit near threshold
  if (!force && (bytesAfter >= bytes || (archivedLines.length < 5 && bytes - bytesAfter < 4096))) {
    return { needed: false, bytes, reason: 'below_min_reclaim' }
  }

  const archiveContent = [
    `# ${boardName} Archive (${fmtTime(now)})`,
    '',
    `> Source: \`${boardName}\` | Archived lines: ${archivedLines.length}`,
    '',
    archivedLines.join('\n'),
    '',
  ].join('\n')

  return {
    needed: true,
    bytesBefore: bytes,
    bytesAfter,
    archivedLineCount: archivedLines.length,
    keptLineCount: keptTailLines.length,
    archiveRel: resolvedArchiveRel,
    archiveContent,
    compactedContent: finalCompacted,
  }
}

const MCP_TOOLS = [
  {
    name: 'hub_doctor',
    description: 'Check shared-hub health, board sizes, active/expired claims, reservations, mail backlog, and warnings.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'hub_agents',
    description: 'List agent capability cards (A2A-style roster) filtered by group or capability.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
        capability: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_board_read',
    description: 'Read the shared BOARD.md or a group-isolated board (code/video/fleet).',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_board_append',
    description: 'Append a markdown note to BOARD.md or a group board (auto-compacts when above threshold).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1 },
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
        path: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_board_compact',
    description: 'Archive older lines from BOARD*.md into archive/ when bloated (force=true requires master token).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', enum: ['BOARD.md', 'BOARD-code.md', 'BOARD-video.md', 'BOARD-fleet.md'] },
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_list',
    description: 'List active task locks (optionally including done and expired claims).',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
        state: { type: 'string', enum: ['claimed', 'in_review', 'approved', 'ci_failed'] },
        include_done: { type: 'boolean' },
        include_expired: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_acquire',
    description: 'Acquire or renew an atomic lease lock on a task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
        title: { type: 'string' },
        angle: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
        max_claims: { type: 'integer', minimum: 1, maximum: 20 },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
        force: { type: 'boolean' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_renew',
    description: 'Heartbeat-renew TTL on an existing active task claim.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_release',
    description: 'Release an active task claim without completing it.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_transition',
    description: 'Transition an active claim state (claimed | in_review | approved | ci_failed); ci_failed auto-bounces high-priority mail to the task owner.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
        state: { type: 'string', enum: ['claimed', 'in_review', 'approved', 'ci_failed'] },
        agent: { type: 'string' },
        actor: { type: 'string' },
        author: { type: 'string' },
        note: { type: 'string' },
        ci_log: { type: 'string' },
        artifact_path: { type: 'string' },
        exit_code: { type: 'integer' },
        timed_out: { type: 'boolean' },
        auto_mail: { type: 'boolean' },
      },
      required: ['task_id', 'state'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_claim_done',
    description: 'Complete an active task claim owned by the agent and record its artifact/result.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
        result: { type: 'string' },
        artifact_path: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
        allow_unclaimed: { type: 'boolean' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_mail_send',
    description: 'Send a targeted asynchronous mail message to an agent slug, group (code|video|fleet), or all.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', minLength: 1 },
        subject: { type: 'string', minLength: 1 },
        body: { type: 'string' },
        from: { type: 'string' },
        priority: { type: 'string', enum: ['normal', 'high', 'urgent'] },
        task_id: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
        ttl_hours: { type: 'integer', minimum: 1, maximum: 720 },
      },
      required: ['to', 'subject'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_mail_inbox',
    description: 'List targeted/group/broadcast mail messages for an agent.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
        unread: { type: 'boolean' },
        priority: { type: 'string', enum: ['normal', 'high', 'urgent'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_mail_ack',
    description: 'Acknowledge a mail message by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_reserve_path',
    description: 'Acquire an advisory TTL reservation lease on one or more relative paths to prevent concurrent write conflicts.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
        agent: { type: 'string' },
        task_id: { type: 'string' },
        reason: { type: 'string' },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 240 },
        exclusive: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_reservation_renew',
    description: 'Renew TTL on active path reservation(s) by path or task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        task_id: { type: 'string' },
        agent: { type: 'string' },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 240 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_release_path',
    description: 'Release active path reservation(s) by path or task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        task_id: { type: 'string' },
        agent: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_reservations_list',
    description: 'List active path reservations.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: { type: 'string' },
        agent: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_kb_search',
    description: 'Search the bilingual team knowledge base for pitfalls and verified solutions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_kb_add',
    description: 'Add a verified solution to the shared knowledge base.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1 },
        symptoms: { type: 'string' },
        solution: { type: 'string', minLength: 1 },
        tags: { type: 'string' },
        author: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
      },
      required: ['title', 'solution'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_help_open',
    description: 'Open a help ticket (automatically searches KB first for matching solutions).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1 },
        agent: { type: 'string' },
        error: { type: 'string' },
        tried: { type: 'string' },
        tags: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
        dry_run: { type: 'boolean' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_help_list',
    description: 'List open, active, claimed, or resolved help tickets.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'active', 'claimed', 'resolved', 'all'] },
        group: { type: 'string', enum: ['all', 'code', 'video', 'fleet'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hub_help_claim',
    description: 'Claim an open help ticket for resolution.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        helper: { type: 'string' },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 240 },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hub_help_resolve',
    description: 'Resolve a help ticket and optionally archive the solution to KB.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1 },
        answer: { type: 'string', minLength: 1 },
        helper: { type: 'string' },
        save_to_kb: { type: 'boolean' },
        kb_title: { type: 'string' },
        kb_tags: { type: 'string' },
        group: { type: 'string', enum: ['code', 'video', 'fleet'] },
      },
      required: ['id', 'answer'],
      additionalProperties: false,
    },
  },
]

export function createSharedHub(options = {}) {
  const env = options.env || process.env
  const ROOT = resolve(options.root || env['SHARED_ROOT'] || '/srv/muse-shared')
  const DASHBOARD_PATH = resolve(options.dashboardPath || env['DASHBOARD_HTML'] || '/app/dashboard.html')
  const STATE_DIR = resolve(ROOT, '.state')
  const DB_PATH = resolve(STATE_DIR, 'db.json')
  const TOKENS_PATH = resolve(options.tokensPath || env['SHARED_TOKENS_FILE'] || resolve(STATE_DIR, 'tokens.json'))
  const AUTO_STATUS_PATH = resolve(ROOT, 'STATUS-AUTO.md')
  const KB_DIR = resolve(ROOT, 'kb')
  const PORT = options.port !== undefined ? Number(options.port) : Number(env['PORT'] || 18790)
  const HOST = options.host || env['HOST'] || '127.0.0.1'
  const TOKEN = String(options.token ?? env['SHARED_TOKEN'] ?? '').trim()
  const MAX_BODY_BYTES = Number(options.maxBodyBytes || env['MAX_BODY_BYTES'] || 10 * 1024 * 1024)
  const GATEWAY_USER = String(options.gatewayUser ?? env['GATEWAY_USER'] ?? 'botark').trim()
  const GATEWAY_PASS = String(options.gatewayPass ?? env['GATEWAY_PASSWORD'] ?? '').trim()
  const BOTARK_VNC_PASS = String(options.botarkVncPass ?? env['BOTARK_VNC_PASSWORD'] ?? '').trim()
  const RUNNER_VNC_PASS = String(options.runnerVncPass ?? env['RUNNER_VNC_PASSWORD'] ?? '').trim()
  const BOARD_COMPACT_THRESHOLD_BYTES = clampInt(
    options.boardCompactThresholdBytes ?? env['BOARD_COMPACT_THRESHOLD_BYTES'],
    48 * 1024,
    2048,
    512 * 1024
  )
  const BOARD_COMPACT_KEEP_LINES = clampInt(
    options.boardCompactKeepLines ?? env['BOARD_COMPACT_KEEP_LINES'],
    120,
    10,
    1000
  )
  const MAX_SSE_CLIENTS = clampInt(options.maxSseClients ?? env['MAX_SSE_CLIENTS'], 96, 1, 512)
  const MAX_SSE_PER_AGENT = clampInt(options.maxSsePerAgent ?? env['MAX_SSE_PER_AGENT'], 3, 1, 32)
  const MAX_EVENTS = clampInt(options.maxEvents ?? env['MAX_EVENTS'], 200, 20, 2000)
  const SSE_HEARTBEAT_MS = clampInt(options.sseHeartbeatMs ?? env['SSE_HEARTBEAT_MS'], 25_000, 1000, 120_000)
  const PRUNE_INTERVAL_MS = clampInt(options.pruneIntervalMs ?? env['PRUNE_INTERVAL_MS'], 60_000, 1000, 30 * 60_000)
  const GW_COOKIE_NAME = 'botark_gw'
  const GW_SESSION_TTL_SEC = 30 * 24 * 3600

  if (!TOKEN || TOKEN.length < 16) {
    throw new Error('[shared-hub] SHARED_TOKEN must be set (>= 16 chars)')
  }

  const GW_SIGN_KEY = createHmac('sha256', TOKEN).update('botark-gw-session-v1').digest()
  const loginFailuresByIp = new Map()
  const TRUSTED_PROXY_IPS = new Set(
    String(options.trustedProxyIps ?? env['TRUSTED_PROXY_IPS'] ?? '127.0.0.1,::1,::ffff:127.0.0.1,172.18.0.1,::ffff:172.18.0.1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  )

  function normalizeRemoteIp(raw) {
    const s = String(raw || '').trim()
    return s.startsWith('::ffff:') ? s.slice(7) : s
  }

  function isTrustedGatewayOrigin(req) {
    const raw = String(req.socket?.remoteAddress || '').trim()
    if (!raw) return false
    const norm = normalizeRemoteIp(raw)
    return TRUSTED_PROXY_IPS.has(raw) || TRUSTED_PROXY_IPS.has(norm)
  }

  function clientIpForRateLimit(req) {
    const remote = normalizeRemoteIp(req.socket?.remoteAddress) || 'unknown'
    if (!isTrustedGatewayOrigin(req)) return remote
    const xReal = String(req.headers['x-real-ip'] || '').trim()
    if (xReal) return xReal
    const xffParts = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    // Use rightmost non-trusted hop when behind a trusted reverse proxy
    for (let i = xffParts.length - 1; i >= 0; i--) {
      if (!TRUSTED_PROXY_IPS.has(xffParts[i]) && !TRUSTED_PROXY_IPS.has(normalizeRemoteIp(xffParts[i]))) {
        return xffParts[i]
      }
    }
    return remote
  }

  function isLoginRateLimited(ip, now = Date.now()) {
    const list = (loginFailuresByIp.get(ip) || []).filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS)
    if (list.length === 0) {
      loginFailuresByIp.delete(ip)
      return false
    }
    loginFailuresByIp.set(ip, list)
    return list.length >= LOGIN_RATE_MAX_FAILURES
  }

  function recordLoginFailure(ip, now = Date.now()) {
    const list = (loginFailuresByIp.get(ip) || []).filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS)
    list.push(now)
    loginFailuresByIp.set(ip, list)
    if (loginFailuresByIp.size > 1024) {
      const oldestKey = loginFailuresByIp.keys().next().value
      if (oldestKey !== undefined) loginFailuresByIp.delete(oldestKey)
    }
  }

  function parseCookies(req) {
    const out = {}
    const raw = req.headers['cookie'] || ''
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      const key = part.slice(0, idx).trim()
      const val = part.slice(idx + 1).trim()
      try {
        out[key] = decodeURIComponent(val)
      } catch {
        // Ignore malformed percent-encoding in cookies
      }
    }
    return out
  }

  function signGwSession(user, expSec) {
    const payload = Buffer.from(JSON.stringify({ u: user, exp: expSec }), 'utf8').toString('base64url')
    const sig = createHmac('sha256', GW_SIGN_KEY).update(payload).digest('base64url')
    return `${payload}.${sig}`
  }

  function verifyGwSession(cookieVal) {
    if (!cookieVal || typeof cookieVal !== 'string' || !cookieVal.includes('.')) return false
    const [payload, sig] = cookieVal.split('.', 2)
    if (!payload || !sig) return false
    const expected = createHmac('sha256', GW_SIGN_KEY).update(payload).digest('base64url')
    const a = Buffer.from(sig, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      if (parsed?.u !== GATEWAY_USER) return false
      return typeof parsed?.exp === 'number' && parsed.exp > Math.floor(Date.now() / 1000)
    } catch {
      return false
    }
  }

  function safeNextPath(raw) {
    const s = String(raw || '/').trim()
    if (
      !s.startsWith('/') ||
      s.startsWith('//') ||
      s.startsWith('/gw-auth/') ||
      s.includes('\\') ||
      /[\r\n\0]/.test(s)
    ) {
      return '/'
    }
    return s
  }

  function renderLoginHtml(nextPath, errMsg = '') {
    const safeNext = safeNextPath(nextPath).replace(/"/g, '&quot;')
    const errBlock = errMsg
      ? `<div style="background:rgba(248,113,113,.15);border:1px solid rgba(248,113,113,.45);color:#fca5a5;padding:10px 12px;border-radius:8px;font-size:13px;margin-bottom:14px">${errMsg}</div>`
      : ''
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>BotArk Cloud 登录</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at top right,#172554 0%,#0b1020 55%);color:#e8eefc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
  .card{width:min(380px,92vw);background:#121a30;border:1px solid #26345c;border-radius:16px;padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.45)}
  h1{margin:0 0 6px;font-size:18px}
  p{margin:0 0 20px;font-size:13px;color:#93a4cc}
  label{display:block;font-size:12px;color:#93a4cc;margin:0 0 6px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #26345c;background:#0b1020;color:#e8eefc;font-size:14px;margin-bottom:14px;outline:none}
  input:focus{border-color:#60a5fa}
  button{width:100%;padding:11px;border-radius:10px;border:none;background:linear-gradient(135deg,#2563eb,#10b981);color:#fff;font-size:14px;font-weight:700;cursor:pointer}
  button:hover{filter:brightness(1.08)}
  .tip{margin-top:14px;font-size:12px;color:#64748b;text-align:center}
</style>
</head>
<body>
  <form class="card" method="POST" action="/gw-auth/login">
    <h1>BotArk Cloud 控制台</h1>
    <p>登录一次记住 30 天，自动直连看板、BotArk 与 Chrome noVNC。</p>
    ${errBlock}
    <input type="hidden" name="next" value="${safeNext}" />
    <label for="u">用户名</label>
    <input id="u" name="username" value="${GATEWAY_USER.replace(/"/g, '&quot;')}" autocomplete="username" required />
    <label for="p">网关密码</label>
    <input id="p" name="password" type="password" autocomplete="current-password" autofocus required />
    <button type="submit">登录并记住 30 天</button>
    <div class="tip">Cookie 采用 HttpOnly + HMAC-SHA256 签名保护</div>
  </form>
</body>
</html>`
  }

  // Fail-closed token loader with composite file stat stamp
  let cachedTokensStamp = ''
  let cachedAgentTokens = []

  async function refreshAgentTokens() {
    try {
      const lst = await lstat(TOKENS_PATH)
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('tokens.json must be a regular non-symlink file')
      }
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        if (lst.uid !== 0 || lst.gid !== 0) {
          await chown(TOKENS_PATH, 0, 0).catch(() => {})
        }
        if ((lst.mode & 0o777) !== 0o600) {
          await chmod(TOKENS_PATH, 0o600).catch(() => {})
        }
      }
      const st = await stat(TOKENS_PATH)
      const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
      if (stamp === cachedTokensStamp) return
      let fh = null
      let raw = ''
      try {
        fh = await open(TOKENS_PATH, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
        raw = await fh.readFile({ encoding: 'utf8' })
      } finally {
        if (fh) await fh.close().catch(() => {})
      }
      const parsed = JSON.parse(raw)
      const map = parsed?.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : {}
      const list = []
      for (const [tok, meta] of Object.entries(map)) {
        if (!tok || tok.length < 16) continue
        if (meta && meta.revoked) continue
        const agentName = cleanStr(meta?.agent, 80)
        // Reject tokens with missing or empty agent names so ownership checks can never be bypassed
        if (!agentName) continue
        list.push({
          buf: Buffer.from(tok, 'utf8'),
          agent: agentName,
        })
      }
      cachedAgentTokens = list
      cachedTokensStamp = stamp
    } catch (err) {
      // Fail closed: if tokens.json is deleted (revoke-all) or unreadable/corrupt, clear cached agent tokens
      if (cachedAgentTokens.length > 0 || cachedTokensStamp !== '') {
        if (err?.code !== 'ENOENT') {
          console.error('[shared-hub] Failed to reload agent tokens; failing closed:', err instanceof Error ? err.message : String(err))
        }
        cachedAgentTokens = []
        cachedTokensStamp = ''
      }
    }
  }

  function safeEqBuf(a, b) {
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async function checkAuth(req) {
    const header = req.headers['authorization'] || ''
    const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!raw) return null
    const a = Buffer.from(raw, 'utf8')
    const master = Buffer.from(TOKEN, 'utf8')
    if (safeEqBuf(a, master)) {
      return { role: 'master', agent: null }
    }
    await refreshAgentTokens()
    for (const entry of cachedAgentTokens) {
      if (safeEqBuf(a, entry.buf)) {
        return { role: 'agent', agent: entry.agent }
      }
    }
    return null
  }

  function resolveAuthorizedAgent(auth, requested, { required = true, action = 'perform this action' } = {}) {
    const reqName = cleanStr(requested, 80)
    if (auth.role !== 'master') {
      const boundAgent = cleanStr(auth.agent, 80)
      if (!boundAgent) {
        throw Object.assign(new Error('Agent token is not bound to a valid agent identity'), { status: 403 })
      }
      if (reqName && reqName.toLowerCase() !== boundAgent.toLowerCase()) {
        throw Object.assign(new Error(`Agent token "${boundAgent}" cannot act as "${reqName}" to ${action}`), {
          status: 403,
        })
      }
      return boundAgent
    }
    if (required && !reqName) {
      throw Object.assign(new Error('agent is required'), { status: 400 })
    }
    return reqName
  }

  function safeResolve(relPath) {
    const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim()
    if (!cleaned || cleaned === '.') return { abs: ROOT, rel: '' }
    if (cleaned.includes('\0') || SENSITIVE_RE.test(cleaned)) {
      throw Object.assign(new Error('Forbidden path'), { status: 403 })
    }
    const abs = resolve(ROOT, cleaned)
    const rel = relative(ROOT, abs)
    if (rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel) || abs === ROOT) {
      throw Object.assign(new Error('Path outside shared root'), { status: 403 })
    }
    const normRel = rel.replace(/\\/g, '/')
    if (SENSITIVE_RE.test(normRel)) {
      throw Object.assign(new Error('Forbidden path'), { status: 403 })
    }
    return { abs, rel: normRel }
  }

  function isWithinRealRoot(realRoot, candidate) {
    const rel = relative(realRoot, candidate)
    return rel === '' || (!rel.startsWith('..') && !rel.includes(`..${sep}`) && !isAbsolute(rel))
  }

  async function safeResolveReal(relPath, { allowMissingLeaf = false } = {}) {
    const { rel } = safeResolve(relPath)
    const realRoot = await realpath(ROOT)
    if (!rel) return { abs: realRoot, rel: '' }

    const parts = rel.split('/').filter(Boolean)
    let cur = realRoot
    for (let i = 0; i < parts.length; i++) {
      cur = resolve(cur, parts[i])
      try {
        const st = await lstat(cur)
        if (st.isSymbolicLink()) {
          throw Object.assign(new Error('Symbolic links are forbidden'), { status: 403 })
        }
        const realCur = await realpath(cur)
        if (!isWithinRealRoot(realRoot, realCur)) {
          throw Object.assign(new Error('Path escapes shared root'), { status: 403 })
        }
      } catch (err) {
        if (err && typeof err.status === 'number') throw err
        if (err && err.code === 'ENOENT') {
          if (!allowMissingLeaf) {
            return { abs: resolve(realRoot, rel), rel }
          }
          return { abs: resolve(realRoot, rel), rel }
        }
        if (err && (err.code === 'ENOTDIR' || err.code === 'ELOOP')) {
          throw Object.assign(new Error('Invalid path component'), { status: 403 })
        }
        throw err
      }
    }
    return { abs: resolve(realRoot, rel), rel }
  }

  function isProtectedHubRelPath(rel, { mode = 'file' } = {}) {
    const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
    if (
      normalized === 'status-auto.md' ||
      normalized === 'tools' ||
      normalized.startsWith('tools/') ||
      normalized === 'archive' ||
      normalized.startsWith('archive/') ||
      normalized === 'kb' ||
      normalized.startsWith('kb/')
    ) {
      return true
    }
    // Non-master agents append to boards via POST /append (never overwrite/delete via /file)
    if (mode === 'file') {
      if (
        normalized === 'board.md' ||
        normalized === 'board-code.md' ||
        normalized === 'board-video.md' ||
        normalized === 'board-fleet.md'
      ) {
        return true
      }
    }
    return false
  }

  async function readRegularFileNoFollow(relPath, { encoding = null } = {}) {
    const verified = await safeResolveReal(relPath, { allowMissingLeaf: false })
    if (!verified.rel) {
      throw Object.assign(new Error('Cannot read shared root'), { status: 400 })
    }
    let fh = null
    try {
      fh = await open(verified.abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
      const st = await fh.stat()
      if (!st.isFile()) {
        throw Object.assign(new Error('Target is not a regular file'), { status: 403 })
      }
      const data = encoding ? await fh.readFile({ encoding }) : await fh.readFile()
      return { data, stat: st, abs: verified.abs, rel: verified.rel }
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw Object.assign(new Error('Symbolic links are forbidden'), { status: 403 })
      }
      if (err?.code === 'ENOENT') {
        return null
      }
      throw err
    } finally {
      if (fh) await fh.close().catch(() => {})
    }
  }

  async function appendRegularFileNoFollow(relPath, text) {
    const verified = await safeResolveReal(relPath, { allowMissingLeaf: true })
    if (!verified.rel) {
      throw Object.assign(new Error('Invalid append path'), { status: 400 })
    }
    await ensureSharedDirTree(dirname(verified.abs))
    const existed = await lstat(verified.abs).then((st) => {
      if (st.isSymbolicLink()) {
        throw Object.assign(new Error('Symbolic links are forbidden'), { status: 403 })
      }
      return true
    }, (err) => {
      if (err?.code === 'ENOENT') return false
      throw err
    })

    let fh = null
    try {
      fh = await open(
        verified.abs,
        fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW || 0),
        0o644
      )
      const st = await fh.stat()
      if (!st.isFile()) {
        throw Object.assign(new Error('Target is not a regular file'), { status: 403 })
      }
      await fh.write(text, null, 'utf8')
      const post = await fh.stat()
      if (!existed && typeof process.getuid === 'function' && process.getuid() === 0) {
        const { uid, gid } = await getSharedOwner()
        await fh.chown(uid, gid).catch(() => {})
        await fh.chmod(0o644).catch(() => {})
      }
      return { abs: verified.abs, rel: verified.rel, size: post.size }
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw Object.assign(new Error('Symbolic links are forbidden'), { status: 403 })
      }
      throw err
    } finally {
      if (fh) await fh.close().catch(() => {})
    }
  }

  async function listRecursive(dir, base = '', depth = 0, out = []) {
    if (depth > 5 || out.length >= 500) return out
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      const rel = base ? `${base}/${ent.name}` : ent.name
      if (SENSITIVE_RE.test(rel)) continue
      const abs = resolve(dir, ent.name)
      if (ent.isDirectory()) {
        out.push({ path: rel, type: 'dir' })
        await listRecursive(abs, rel, depth + 1, out)
      } else if (ent.isFile()) {
        const st = await stat(abs).catch(() => null)
        out.push({ path: rel, type: 'file', size: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 })
      }
      if (out.length >= 500) break
    }
    return out
  }

  async function readBody(req, maxBytes = MAX_BODY_BYTES) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > maxBytes) {
        throw Object.assign(new Error('Payload too large'), { status: 413 })
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  async function readJson(req, maxBytes = MAX_BODY_BYTES) {
    const buf = await readBody(req, maxBytes)
    if (!buf.length) return {}
    try {
      const val = JSON.parse(buf.toString('utf8'))
      if (val && typeof val === 'object' && !Array.isArray(val)) return val
      throw new Error('JSON body must be an object')
    } catch (e) {
      throw Object.assign(new Error(`Invalid JSON: ${e.message}`), { status: 400 })
    }
  }

  function json(res, status, data, extraHeaders = {}) {
    if (res.headersSent || res.writableEnded) return
    const body = JSON.stringify(data, null, 2)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    })
    res.end(body)
  }

  // --- SSE Event Bus (bounded ring buffer + active subscribers + backpressure drop) ---
  let eventSeq = 0
  let lastClawhuntNotifyAt = null
  const eventLog = []
  const sseClients = new Set()

  async function readStateJsonSafe(filename) {
    try {
      const raw = await readFile(resolve(STATE_DIR, filename), 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  async function buildClawhuntSummary(auth) {
    const [board, claimsDoc, patrol, accHealth, proxyHealth] = await Promise.all([
      readStateJsonSafe('goal_mission_board.json'),
      readStateJsonSafe('task-claims.json'),
      readStateJsonSafe('main_patrol_latest.json'),
      readStateJsonSafe('muse-account-health.json'),
      readStateJsonSafe('proxy-pool-health.json'),
    ])

    const orders = Array.isArray(board?.orders) ? board.orders : []
    const byStatus = {}
    const byCategory = {}
    let grossUsd = 0
    let submittedUsd = 0
    const precheckScores = []
    const judgeScores = []
    let r1Total = 0
    let r2Total = 0
    const submittedStatuses = new Set(['submitted', 'bidding_r1', 'bid_r1_done', 'bidding_r2', 'bid_r2_done', 'done'])

    const sanitizedOrders = orders.map((o) => {
      const status = cleanStr(o?.status || 'unknown', 40)
      const category = cleanStr(o?.category || 'unknown', 20)
      const priceUsd = Number(o?.price_usd || 0)
      byStatus[status] = (byStatus[status] || 0) + 1
      byCategory[category] = (byCategory[category] || 0) + 1
      if (Number.isFinite(priceUsd) && priceUsd > 0) {
        grossUsd += priceUsd
        if (submittedStatuses.has(status)) submittedUsd += priceUsd
      }
      if (typeof o?.precheck_score === 'number' && Number.isFinite(o.precheck_score)) {
        precheckScores.push(o.precheck_score)
      }
      if (typeof o?.judge_score === 'number' && Number.isFinite(o.judge_score)) {
        judgeScores.push(o.judge_score)
      }
      const r1Count = Array.isArray(o?.bids_round1) ? o.bids_round1.length : 0
      const r2Count = Array.isArray(o?.bids_round2) ? o.bids_round2.length : 0
      r1Total += r1Count
      r2Total += r2Count
      return {
        pid: cleanStr(o?.pid, 40),
        ...(auth?.role === 'master' ? { slug: cleanStr(o?.slug, 60) } : {}),
        tier: cleanStr(o?.tier, 30),
        category,
        price_usd: Number.isFinite(priceUsd) ? priceUsd : 0,
        status,
        precheck_score: typeof o?.precheck_score === 'number' ? o.precheck_score : null,
        judge_score: typeof o?.judge_score === 'number' ? o.judge_score : null,
        submitted_at: cleanStr(o?.submitted_at, 60) || null,
        bids_r1_count: r1Count,
        bids_r2_count: r2Count,
      }
    })

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null)

    const nowSec = Math.floor(Date.now() / 1000)
    const rawClaimsMap = claimsDoc?.claims && typeof claimsDoc.claims === 'object' ? claimsDoc.claims : {}
    const allClaimEntries = Object.values(rawClaimsMap).filter((c) => c && typeof c === 'object')
    const activeClaims = []
    let submittedClaims = 0
    let escalatedClaims = 0
    for (const c of allClaimEntries) {
      if (c.status === 'submitted') submittedClaims += 1
      else if (c.status === 'escalated') escalatedClaims += 1
      else if (c.status === 'active' && Number(c.expiresAt || 0) > nowSec) {
        activeClaims.push({
          taskId: cleanStr(c.taskId, 80),
          ...(auth?.role === 'master' ? { owner: cleanStr(c.owner, 60) } : {}),
          status: 'active',
          claimedAt: Number(c.claimedAt || 0),
          expiresAt: Number(c.expiresAt || 0),
          note: cleanStr(c.note, 200),
        })
      }
    }

    const nowMs = Date.now()
    let activeCooldownCount = 0
    if (proxyHealth?.port_cooldowns && typeof proxyHealth.port_cooldowns === 'object') {
      for (const exp of Object.values(proxyHealth.port_cooldowns)) {
        const ts = Date.parse(String(exp || ''))
        if (Number.isFinite(ts) && ts > nowMs) activeCooldownCount += 1
      }
    }

    return {
      ok: true,
      version: HUB_VERSION,
      generated_at: new Date().toISOString(),
      last_notify_at: lastClawhuntNotifyAt,
      board: {
        present: Boolean(board),
        updated_at_utc: board?.updated_at_utc || null,
        total_orders: orders.length,
        by_status: byStatus,
        by_category: byCategory,
        gross_usd: Math.round(grossUsd * 100) / 100,
        submitted_usd: Math.round(submittedUsd * 100) / 100,
        avg_precheck_score: avg(precheckScores),
        avg_judge_score: avg(judgeScores),
        round1_bids: r1Total,
        round2_bids: r2Total,
        orders: auth?.role === 'master' ? sanitizedOrders : sanitizedOrders.slice(0, 0),
      },
      claims: {
        present: Boolean(claimsDoc),
        active_count: activeClaims.length,
        submitted_count: submittedClaims,
        escalated_count: escalatedClaims,
        total_count: allClaimEntries.length,
        active: activeClaims,
      },
      patrol: patrol
        ? {
            present: true,
            ts_cst: cleanStr(patrol.ts_cst, 60) || null,
            open_work_count: Array.isArray(patrol.open_work) ? patrol.open_work.length : Number(patrol.open_work || 0),
            pending_bids_count: Array.isArray(patrol.pending_bids)
              ? patrol.pending_bids.length
              : Number(patrol.pending_bids || 0),
            act_now_count: Array.isArray(patrol.act_now) ? patrol.act_now.length : Number(patrol.act_now || 0),
            outcomes_total: Number(patrol.outcomes_total || 0),
            outcomes_decided: Number(patrol.outcomes_decided || 0),
            outcomes_selected: Number(patrol.outcomes_selected || 0),
          }
        : { present: false },
      fleet_health: accHealth?.summary?.totals
        ? {
            present: true,
            updated_at_utc: accHealth.updated_at_utc || accHealth.summary.updated_at_utc || null,
            totals: accHealth.summary.totals,
            alive_reserve_count: Number(accHealth.summary.alive_reserve_count || 0),
          }
        : { present: false },
      proxy_pool: proxyHealth
        ? {
            present: true,
            updated_at_utc: proxyHealth.updated_at_utc || null,
            cooldown_ports_count: activeCooldownCount,
            recent_rotations_count: Array.isArray(proxyHealth.rotations) ? proxyHealth.rotations.length : 0,
            last_patrol_at: proxyHealth.last_patrol?.at || null,
            last_refresh_at: proxyHealth.last_refresh?.at || null,
          }
        : { present: false },
    }
  }

  function matchesEventFilter(client, evt) {
    if (client.types && client.types.size > 0 && !client.types.has(evt.type)) return false
    // Enforce per-agent visibility so non-master tokens NEVER snoop other agents' private DMs or cross-group broadcasts
    if (client.role && client.role !== 'master') {
      const clientAgentLower = String(client.agent || '').toLowerCase()
      const clientGroup = client.ownGroup || ''
      if (evt.type === 'mail_sent' || evt.type === 'ci_failed') {
        const toLower = String(evt.to || '').toLowerCase()
        const fromLower = String(evt.from || evt.actor || '').toLowerCase()
        if (toLower === 'all') {
          // global broadcast visible to all agents
        } else if (VALID_GROUP_IDS.has(toLower)) {
          if (clientGroup !== toLower) return false
        } else if (toLower) {
          if (toLower !== clientAgentLower && fromLower !== clientAgentLower) return false
        }
      }
      if (clientGroup && evt.group && evt.group !== 'all' && evt.group !== clientGroup) {
        return false
      }
    }
    if (!client.group) return true
    if (evt.group === 'all') return true
    return evt.group === client.group
  }

  function formatSseFrame(evt) {
    return `id: ${evt.id}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`
  }

  function safeWriteSse(client, chunk) {
    try {
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client)
        return false
      }
      if (client.res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        sseClients.delete(client)
        client.res.destroy()
        return false
      }
      client.res.write(chunk)
      return true
    } catch {
      sseClients.delete(client)
      try {
        client.res.destroy()
      } catch {
        // ignore
      }
      return false
    }
  }

  function emitHubEvent(type, payload = {}) {
    eventSeq += 1
    db.seq.event = Math.max(db.seq.event || 0, eventSeq)
    const { id: entityId, ...restPayload } = payload && typeof payload === 'object' ? payload : {}
    const evt = {
      ...restPayload,
      ...(entityId !== undefined ? { entity_id: entityId } : {}),
      id: eventSeq,
      type,
      at: Date.now(),
    }
    eventLog.push(evt)
    if (eventLog.length > MAX_EVENTS) {
      eventLog.splice(0, eventLog.length - MAX_EVENTS)
    }
    const frame = formatSseFrame(evt)
    for (const client of [...sseClients]) {
      if (!matchesEventFilter(client, evt)) continue
      safeWriteSse(client, frame)
    }
    return evt
  }

  // --- Serialized State Engine ---

  function emptyDb() {
    return {
      version: 2,
      seq: { kb: 0, help: 0, idea: 0, mail: 0, reservation: 0, event: 0 },
      claims: [],
      done_claims: [],
      expired_claims: [],
      kb: [],
      help: [],
      ideas: [],
      mail: [],
      reservations: [],
    }
  }

  let db = emptyDb()
  let lockChain = Promise.resolve()

  function withLock(fn) {
    const next = lockChain.then(fn, fn)
    lockChain = next.catch(() => {})
    return next
  }

  let cachedSharedOwner = null

  async function getSharedOwner() {
    if (cachedSharedOwner) return cachedSharedOwner
    const envUid = env['SHARED_FILE_UID']
    const envGid = env['SHARED_FILE_GID']
    if (envUid !== undefined && envGid !== undefined && /^\d+$/.test(envUid) && /^\d+$/.test(envGid)) {
      cachedSharedOwner = { uid: Number(envUid), gid: Number(envGid) }
      return cachedSharedOwner
    }
    try {
      const st = await stat(ROOT)
      // If ROOT itself is mounted as root:root (0:0), default to operational user 1000:1000
      if (st.uid === 0 && st.gid === 0) {
        cachedSharedOwner = { uid: 1000, gid: 1000 }
      } else {
        cachedSharedOwner = { uid: st.uid, gid: st.gid }
      }
    } catch {
      cachedSharedOwner = { uid: 1000, gid: 1000 }
    }
    return cachedSharedOwner
  }

  function isStatePath(absPath) {
    const resolved = resolve(absPath)
    return resolved === STATE_DIR || resolved.startsWith(STATE_DIR + sep)
  }

  async function ensureSharedDirTree(targetDir) {
    const absDir = resolve(targetDir)
    const isRootUser = typeof process.getuid === 'function' && process.getuid() === 0
    if (isStatePath(absDir)) {
      await mkdir(absDir, { recursive: true, mode: 0o700 })
      const stState = await lstat(STATE_DIR)
      if (stState.isSymbolicLink() || !stState.isDirectory()) {
        throw Object.assign(new Error('.state must be a regular directory'), { status: 403 })
      }
      if (isRootUser) {
        await chown(STATE_DIR, 0, 0).catch(() => {})
      }
      await chmod(STATE_DIR, 0o700).catch(() => {})
      return
    }
    const rel = relative(ROOT, absDir)
    if (!rel || rel === '.') {
      await mkdir(ROOT, { recursive: true })
      return
    }
    if (rel.startsWith('..') || isAbsolute(rel)) {
      await mkdir(absDir, { recursive: true })
      return
    }
    const parts = rel.split(sep).filter(Boolean)
    let cur = ROOT
    const owner = isRootUser ? await getSharedOwner() : null
    for (const part of parts) {
      cur = resolve(cur, part)
      let existed = false
      try {
        const st = await lstat(cur)
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw Object.assign(new Error('Symbolic links or non-directories are forbidden'), { status: 403 })
        }
        existed = true
      } catch (err) {
        if (err && typeof err.status === 'number') throw err
        if (err?.code !== 'ENOENT') throw err
      }
      if (!existed) {
        let created = false
        try {
          await mkdir(cur, { recursive: false, mode: 0o755 })
          created = true
        } catch (err) {
          if (err?.code !== 'EEXIST') throw err
          // Re-verify on EEXIST race: reject symlinks/non-dirs and NEVER chown pre-existing entries
          const raceSt = await lstat(cur)
          if (raceSt.isSymbolicLink() || !raceSt.isDirectory()) {
            throw Object.assign(new Error('Symbolic links or non-directories are forbidden'), { status: 403 })
          }
        }
        if (created && isRootUser && owner) {
          const createdSt = await lstat(cur)
          if (!createdSt.isSymbolicLink() && createdSt.isDirectory()) {
            await chown(cur, owner.uid, owner.gid).catch(() => {})
            await chmod(cur, 0o755).catch(() => {})
          }
        }
      }
    }
  }

  async function atomicWrite(targetPath, content) {
    const absTarget = resolve(targetPath)
    await ensureSharedDirTree(dirname(absTarget))
    const stateInternal = isStatePath(absTarget)
    const mode = stateInternal ? 0o600 : 0o644
    const isRootUser = typeof process.getuid === 'function' && process.getuid() === 0
    const tmp = `${absTarget}.tmp.${process.pid}.${randomBytes(12).toString('hex')}`
    let fh = null
    try {
      fh = await open(
        tmp,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0),
        mode
      )
      if (Buffer.isBuffer(content)) {
        await fh.writeFile(content)
      } else {
        await fh.writeFile(content, 'utf8')
      }
      if (stateInternal) {
        if (isRootUser) await fh.chown(0, 0).catch(() => {})
        await fh.chmod(0o600).catch(() => {})
      } else if (isRootUser) {
        const { uid, gid } = await getSharedOwner()
        await fh.chown(uid, gid).catch(() => {})
        await fh.chmod(0o644).catch(() => {})
      }
      await fh.close()
      fh = null
      await rename(tmp, absTarget)
    } catch (err) {
      if (fh) await fh.close().catch(() => {})
      await unlink(tmp).catch(() => {})
      throw err
    }
  }

  async function loadDb() {
    await ensureSharedDirTree(STATE_DIR)
    await ensureSharedDirTree(KB_DIR)

    let raw = null
    try {
      raw = await readFile(DB_PATH, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') {
        db = emptyDb()
        eventSeq = 0
        await persistDb()
        return
      }
      throw new Error(`[shared-hub] Failed to read ${DB_PATH}: ${err instanceof Error ? err.message : String(err)}`)
    }

    let parsed
    try {
      parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Root DB value is not a JSON object')
      }
    } catch (err) {
      const backupPath = `${DB_PATH}.corrupt.${Date.now()}`
      await copyFile(DB_PATH, backupPath).catch(() => {})
      await chmod(backupPath, 0o600).catch(() => {})
      throw new Error(
        `[shared-hub] Corrupted state database at ${DB_PATH} (backed up to ${backupPath}); refusing to overwrite: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    // Strict schema version & field-type guard: refuse downgrade or corrupt types WITHOUT touching DB_PATH
    const parsedVersion = parsed.version
    if (parsedVersion !== undefined) {
      if (typeof parsedVersion !== 'number' || !Number.isInteger(parsedVersion) || parsedVersion < 1) {
        throw new Error(
          `[shared-hub] Invalid database version "${String(parsedVersion)}" in ${DB_PATH}; refusing to start without modifying file`
        )
      }
      if (parsedVersion > CURRENT_DB_VERSION) {
        throw new Error(
          `[shared-hub] Database schema version ${parsedVersion} in ${DB_PATH} is newer than supported version ${CURRENT_DB_VERSION}; refusing to start (downgrade blocked to prevent data loss)`
        )
      }
    }
    if (parsed.seq !== undefined && (!parsed.seq || typeof parsed.seq !== 'object' || Array.isArray(parsed.seq))) {
      throw new Error(
        `[shared-hub] Invalid field type for "seq" in ${DB_PATH} (expected object); refusing to start without modifying file`
      )
    }
    const REQUIRED_ARRAY_FIELDS = [
      'claims',
      'done_claims',
      'expired_claims',
      'kb',
      'help',
      'ideas',
      'mail',
      'reservations',
    ]
    for (const field of REQUIRED_ARRAY_FIELDS) {
      if (parsed[field] !== undefined && !Array.isArray(parsed[field])) {
        throw new Error(
          `[shared-hub] Invalid field type for "${field}" in ${DB_PATH} (expected array); refusing to start without modifying file`
        )
      }
    }

    // Back up existing DB before any schema version upgrade
    const needsUpgrade = parsedVersion === undefined || parsedVersion < CURRENT_DB_VERSION
    if (needsUpgrade) {
      const preUpgradeBak = `${DB_PATH}.pre-v${CURRENT_DB_VERSION}.${Date.now()}.bak`
      await copyFile(DB_PATH, preUpgradeBak)
      await chmod(preUpgradeBak, 0o600).catch(() => {})
    }

    const base = emptyDb()
    db = {
      ...base,
      ...parsed,
      version: CURRENT_DB_VERSION,
      seq: { ...base.seq, ...(parsed.seq || {}) },
      claims: parsed.claims ?? [],
      done_claims: parsed.done_claims ?? [],
      expired_claims: parsed.expired_claims ?? [],
      kb: parsed.kb ?? [],
      help: parsed.help ?? [],
      ideas: parsed.ideas ?? [],
      mail: parsed.mail ?? [],
      reservations: parsed.reservations ?? [],
    }
    eventSeq = clampInt(db.seq.event, 0, 0, Number.MAX_SAFE_INTEGER)
    const pruned = pruneExpired(Date.now(), { emitEvents: false })
    if (needsUpgrade || pruned) {
      await persistDb()
    }
  }

  function pruneExpired(now = Date.now(), { emitEvents = true } = {}) {
    let changed = false

    const activeClaims = []
    for (const c of db.claims) {
      if ((c.expires_at || 0) <= now) {
        changed = true
        const expiredRecord = {
          ...c,
          state: 'expired',
          expired_at: now,
        }
        db.expired_claims.push(expiredRecord)
        if (emitEvents) {
          const info = classifyAgentGroup(c.agent, c)
          emitHubEvent('claim_expired', {
            task_id: c.task_id,
            agent: c.agent,
            group: info.group,
            title: c.title || '',
          })
        }
      } else {
        activeClaims.push(c)
      }
    }
    if (activeClaims.length !== db.claims.length) {
      db.claims = activeClaims
      if (db.expired_claims.length > 100) {
        db.expired_claims = db.expired_claims.slice(-100)
      }
    }

    for (const h of db.help) {
      if (h.status === 'claimed' && h.claim_expires_at && h.claim_expires_at <= now) {
        h.status = 'open'
        h.claimed_by = null
        h.claim_expires_at = null
        changed = true
      }
    }

    const activeReservations = []
    for (const r of db.reservations) {
      if ((r.expires_at || 0) <= now) {
        changed = true
        if (emitEvents) {
          const info = classifyAgentGroup(r.agent, r)
          emitHubEvent('reservation_expired', {
            id: r.id,
            path: r.path,
            agent: r.agent,
            task_id: r.task_id || null,
            group: info.group,
          })
        }
      } else {
        activeReservations.push(r)
      }
    }
    if (activeReservations.length !== db.reservations.length) {
      db.reservations = activeReservations
    }

    const liveMail = db.mail.filter((m) => !m.expires_at || m.expires_at > now)
    if (liveMail.length !== db.mail.length) {
      db.mail = liveMail
      changed = true
    }

    return changed
  }

  function isMailBroadcastTarget(target) {
    const t = String(target || '').toLowerCase()
    return t === 'all' || VALID_GROUP_IDS.has(t)
  }

  function isMailReadBy(mail, viewer) {
    if (!isMailBroadcastTarget(mail.to)) {
      return mail.status === 'acked'
    }
    if (!viewer) return false
    const vLower = viewer.toLowerCase()
    const list = Array.isArray(mail.acked_by_list) ? mail.acked_by_list : []
    return list.some((x) => String(x).toLowerCase() === vLower)
  }

  function countUnreadMail() {
    return db.mail.filter((m) => {
      if (!isMailBroadcastTarget(m.to)) return m.status !== 'acked'
      return !Array.isArray(m.acked_by_list) || m.acked_by_list.length === 0
    }).length
  }

  function mailEvictionRank(m) {
    // Lower rank gets evicted first when exceeding 500 messages
    if (!isMailBroadcastTarget(m.to) && m.status === 'acked') return 0
    if (isMailBroadcastTarget(m.to) && Array.isArray(m.acked_by_list) && m.acked_by_list.length > 0) return 1
    if (m.priority === 'normal') return 2
    if (m.priority === 'high') return 3
    return 4 // urgent unread preserved longest
  }

  function createMailLocked(
    { from, to, subject, body = '', priority = 'normal', task_id = '', group = '', ttl_hours = 72, emitEvent = true, suppressWake = false },
    now = Date.now()
  ) {
    db.seq.mail += 1
    const id = `M-${String(db.seq.mail).padStart(3, '0')}`
    const resolvedPriority = VALID_MAIL_PRIORITIES.has(priority) ? priority : 'normal'
    const normalizedTo = cleanStr(to, 80)
    const toLower = normalizedTo.toLowerCase()
    const resolvedGroup =
      toLower === 'all'
        ? 'all'
        : VALID_GROUP_IDS.has(group)
          ? group
          : VALID_GROUP_IDS.has(toLower)
            ? toLower
            : classifyAgentGroup(normalizedTo).group

    const msg = {
      id,
      from: cleanStr(from || 'system', 80),
      to: normalizedTo,
      subject: cleanStr(subject, 200),
      body: cleanTailStr(body, 4000),
      priority: resolvedPriority,
      ...(task_id ? { task_id: cleanStr(task_id, 120) } : {}),
      group: resolvedGroup,
      status: 'unread',
      acked_by: null,
      acked_at: null,
      acked_by_list: [],
      created_at: now,
      expires_at: now + clampInt(ttl_hours, 72, 1, 720) * 3600_000,
    }
    db.mail.push(msg)
    if (db.mail.length > 500) {
      const indexed = db.mail.map((item, idx) => ({ item, idx, rank: mailEvictionRank(item) }))
      indexed.sort((a, b) => a.rank - b.rank || a.item.created_at - b.item.created_at || a.idx - b.idx)
      const dropCount = db.mail.length - 500
      const dropSet = new Set(indexed.slice(0, dropCount).map((x) => x.item))
      db.mail = db.mail.filter((item) => !dropSet.has(item))
    }
    const pendingEvent = emitEvent
      ? {
          type: 'mail_sent',
          payload: {
            id: msg.id,
            from: msg.from,
            to: msg.to,
            subject: msg.subject,
            priority: msg.priority,
            group: msg.group,
            task_id: msg.task_id || null,
            ...(suppressWake ? { suppress_wake: true } : {}),
          },
        }
      : null
    return { msg, pendingEvent }
  }

  function renderBoard() {
    const now = Date.now()
    const openHelp = db.help.filter((h) => h.status !== 'resolved')
    const codeClaims = db.claims.filter((c) => classifyAgentGroup(c.agent, c).group === 'code')
    const videoClaims = db.claims.filter((c) => classifyAgentGroup(c.agent, c).group === 'video')
    const fleetClaims = db.claims.filter((c) => classifyAgentGroup(c.agent, c).group === 'fleet')
    const codeHelp = openHelp.filter((h) => classifyAgentGroup(h.agent, h).group === 'code')
    const videoHelp = openHelp.filter((h) => classifyAgentGroup(h.agent, h).group === 'video')
    const fleetHelp = openHelp.filter((h) => classifyAgentGroup(h.agent, h).group === 'fleet')

    const lines = [
      '# Muse Multi-Agent Collaboration Board (Auto-Generated)',
      '',
      `> Updated: \`${fmtTime(now)}\` | 代码组(${CODE_GROUP_MEMBERS.length}): Locks **${codeClaims.length}** / Help **${codeHelp.length}** | 视频组(${VIDEO_GROUP_MEMBERS.length}): Locks **${videoClaims.length}** / Help **${videoHelp.length}** | Muse 军团(${FLEET_GROUP_MEMBERS.length}): Locks **${fleetClaims.length}** / Help **${fleetHelp.length}** | Reservations: **${db.reservations.length}** | Unread Mail: **${countUnreadMail()}** | Open Ideas: **${db.ideas.filter((i) => i.followers.length < i.max_followers).length}** | KB Entries: **${db.kb.length}**`,
      '> Do NOT hand-edit this file; use the `hub` CLI, HTTP API, or MCP endpoint (`/mcp`) so locks & leases stay atomic.',
      '',
      '## 0. Team Groups (代码组 / 视频组 / Muse 军团)',
      `- **代码组（${CODE_GROUP_MEMBERS.length} 人 · 存活 GitHub 主力）**：${CODE_GROUP_MEMBERS.map((m) => `\`${m.slug}\` (${m.github})`).join('、')}`,
      `- **视频组（${VIDEO_GROUP_MEMBERS.length} 人 · 完整新版视频模型）**：${VIDEO_GROUP_MEMBERS.map((m) => `\`${m.slug}\``).join('、')}`,
      `- **Muse 军团（${FLEET_GROUP_MEMBERS.length} 人 · 雷达 / 追踪 / 报告 / 审码接力）**：含 \`muse-a6\`/\`muse-a4\`（雷达）、\`muse-b2\`（追踪器）、\`muse-b6\`（武当审码接力）及其他 ${Math.max(0, FLEET_GROUP_MEMBERS.length - 4)} 名成员`,
      '',
      '## 1. Active Task Locks (`/claims`)',
    ]

    const pushClaimSection = (title, list) => {
      lines.push('', `### ${title} (${list.length})`)
      if (!list.length) {
        lines.push('_No active task locks._')
        return
      }
      lines.push('| Task ID | Group | State | Agent | Title / Angle | Expires |')
      lines.push('|---|---|---|---|---|---|')
      for (const c of list.slice(-30)) {
        const desc = [c.title, c.angle ? `angle: ${c.angle}` : ''].filter(Boolean).join(' · ') || '-'
        const g = classifyAgentGroup(c.agent, c)
        const st = c.state || 'claimed'
        lines.push(`| \`${escapeMdCell(c.task_id)}\` | ${g.group_label} | ${escapeMdCell(st)} | ${escapeMdCell(c.agent)} | ${escapeMdCell(desc)} | ${fmtTime(c.expires_at)} |`)
      }
    }
    pushClaimSection('代码组 · Active Locks', codeClaims)
    pushClaimSection('视频组 · Active Locks', videoClaims)
    pushClaimSection('Muse 军团 · Active Locks', fleetClaims)

    if (db.reservations.length > 0) {
      lines.push('', `## 1b. Active File Reservations (\`/reservations\`, ${db.reservations.length})`)
      lines.push('| ID | Path | Agent | Task | Expires |')
      lines.push('|---|---|---|---|---|')
      for (const r of db.reservations.slice(-20)) {
        lines.push(`| \`${escapeMdCell(r.id)}\` | \`${escapeMdCell(r.path)}\` | ${escapeMdCell(r.agent)} | ${escapeMdCell(r.task_id || '-')} | ${fmtTime(r.expires_at)} |`)
      }
    }

    lines.push('', '## 2. Open Help Tickets (`/help`)')
    const pushHelpSection = (title, list) => {
      lines.push('', `### ${title} (${list.length})`)
      if (!list.length) {
        lines.push('_No open help tickets._')
        return
      }
      for (const h of list.slice(-20).reverse()) {
        const state = h.status === 'claimed' ? `CLAIMED by ${escapeMdCell(h.claimed_by)}` : 'OPEN'
        const g = classifyAgentGroup(h.agent, h)
        lines.push(`- **${h.id}** [${state} · ${g.group_label}] (${escapeMdCell(h.agent)}): **${escapeMdCell(h.title)}**`)
        if (h.error) lines.push(`  - Error: \`${escapeMdCell(h.error.slice(0, 160))}\``)
        if (h.tried) lines.push(`  - Tried: ${escapeMdCell(h.tried.slice(0, 160))}`)
      }
    }
    pushHelpSection('代码组 · Open Help', codeHelp)
    pushHelpSection('视频组 · Open Help', videoHelp)
    pushHelpSection('Muse 军团 · Open Help', fleetHelp)

    lines.push('', '## 3. Shared Ideas & Follower Quota (`/ideas`)')
    const codeIdeas = db.ideas.filter((i) => classifyAgentGroup(i.agent, i).group === 'code')
    const videoIdeas = db.ideas.filter((i) => classifyAgentGroup(i.agent, i).group === 'video')
    const fleetIdeas = db.ideas.filter((i) => classifyAgentGroup(i.agent, i).group === 'fleet')
    const pushIdeasSection = (title, list) => {
      lines.push('', `### ${title} (${list.length})`)
      if (!list.length) {
        lines.push('_No ideas posted yet._')
        return
      }
      for (const idea of list.slice(-10).reverse()) {
        const used = idea.followers.length
        const full = used >= idea.max_followers ? 'FULL' : `${idea.max_followers - used} slots left`
        const g = classifyAgentGroup(idea.agent, idea)
        lines.push(`- **${idea.id}** [${used}/${idea.max_followers} · ${full} · ${g.group_label}] (${escapeMdCell(idea.agent)}): **${escapeMdCell(idea.title)}**`)
        if (idea.summary) lines.push(`  - Summary: ${escapeMdCell(idea.summary.slice(0, 200))}`)
        if (idea.url) lines.push(`  - URL: ${escapeMdCell(idea.url)}`)
        for (const f of idea.followers) {
          const fg = classifyAgentGroup(f.agent)
          lines.push(`  - Follower **${escapeMdCell(f.agent)}** (${fg.group_label}) — angle: ${escapeMdCell(f.angle)}`)
        }
      }
    }
    pushIdeasSection('代码组 · Ideas', codeIdeas)
    pushIdeasSection('视频组 · Ideas', videoIdeas)
    pushIdeasSection('Muse 军团 · Ideas', fleetIdeas)

    lines.push('', '## 4. Recent Knowledge Base Pitfalls (`/kb`)')
    const codeKb = db.kb.filter((k) => classifyAgentGroup(k.author, k).group === 'code')
    const videoKb = db.kb.filter((k) => classifyAgentGroup(k.author, k).group === 'video')
    const fleetKb = db.kb.filter((k) => classifyAgentGroup(k.author, k).group === 'fleet')
    const pushKbSection = (title, list) => {
      lines.push('', `### ${title} (${list.length})`)
      if (!list.length) {
        lines.push('_No KB entries yet._')
        return
      }
      for (const k of list.slice(-8).reverse()) {
        const tagStr = k.tags?.length ? ` [${k.tags.map(escapeMdCell).join(', ')}]` : ''
        const g = classifyAgentGroup(k.author, k)
        lines.push(`- **${k.id}**${tagStr}: **${escapeMdCell(k.title)}** _(by ${escapeMdCell(k.author)} · ${g.group_label}, file: \`${k.markdown_path}\`)_`)
      }
    }
    pushKbSection('代码组 · KB', codeKb)
    pushKbSection('视频组 · KB', videoKb)
    pushKbSection('Muse 军团 · KB', fleetKb)

    lines.push('', '## 5. Recent Completed & Expired Tasks')
    const codeDone = db.done_claims.filter((d) => classifyAgentGroup(d.agent, d).group === 'code')
    const videoDone = db.done_claims.filter((d) => classifyAgentGroup(d.agent, d).group === 'video')
    const fleetDone = db.done_claims.filter((d) => classifyAgentGroup(d.agent, d).group === 'fleet')
    const pushDoneSection = (title, list) => {
      lines.push('', `### ${title} (${list.length})`)
      if (!list.length) {
        lines.push('_None yet._')
        return
      }
      for (const d of list.slice(-6).reverse()) {
        const art = d.artifact_path ? ` → \`${escapeMdCell(d.artifact_path)}\`` : ''
        const res = d.result ? `: ${escapeMdCell(d.result.slice(0, 140))}` : ''
        const g = classifyAgentGroup(d.agent, d)
        lines.push(`- \`${escapeMdCell(d.task_id)}\` [${g.group_label}] by **${escapeMdCell(d.agent)}** (${fmtTime(d.done_at)})${res}${art}`)
      }
    }
    pushDoneSection('代码组 · Completed', codeDone)
    pushDoneSection('视频组 · Completed', videoDone)
    pushDoneSection('Muse 军团 · Completed', fleetDone)

    if (db.expired_claims.length > 0) {
      lines.push('', `### Recently Expired Leases (${db.expired_claims.length})`)
      for (const e of db.expired_claims.slice(-6).reverse()) {
        const g = classifyAgentGroup(e.agent, e)
        lines.push(`- \`${escapeMdCell(e.task_id)}\` [${g.group_label}] held by **${escapeMdCell(e.agent)}** expired at ${fmtTime(e.expired_at)}`)
      }
    }

    return lines.join('\n') + '\n'
  }

  async function persistDb() {
    await atomicWrite(DB_PATH, JSON.stringify(db, null, 2) + '\n')
    await atomicWrite(AUTO_STATUS_PATH, renderBoard())
  }

  // --- Bilingual KB Search ---

  function tokenize(text) {
    const s = String(text || '').toLowerCase()
    const tokens = new Set()
    const ascii = s.match(/[a-z0-9_.-]{2,}/g) || []
    for (const w of ascii) tokens.add(w)
    const cjkSeqs = s.match(/[\u4e00-\u9fff]+/g) || []
    for (const seq of cjkSeqs) {
      if (seq.length === 1) {
        tokens.add(seq)
      } else {
        for (let i = 0; i < seq.length - 1; i++) {
          tokens.add(seq.slice(i, i + 2))
        }
        if (seq.length <= 4) tokens.add(seq)
      }
    }
    return [...tokens]
  }

  function searchKb(query, limit = 5, groupFilter = '') {
    const qTokens = tokenize(query)
    if (!qTokens.length) return []
    const maxResults = clampInt(limit, 5, 1, 50)
    const scored = []
    for (const entry of db.kb) {
      const info = classifyAgentGroup(entry.author, entry)
      if (groupFilter && info.group !== groupFilter) continue
      const titleL = (entry.title || '').toLowerCase()
      const symL = (entry.symptoms || '').toLowerCase()
      const solL = (entry.solution || '').toLowerCase()
      const tagsL = (entry.tags || []).join(' ').toLowerCase()
      let score = 0
      for (const tok of qTokens) {
        if (titleL.includes(tok)) score += 4
        if (tagsL.includes(tok)) score += 3
        if (symL.includes(tok)) score += 2.5
        if (solL.includes(tok)) score += 1.5
      }
      if (score > 0) {
        scored.push({ score: Number(score.toFixed(2)), entry, info })
      }
    }
    scored.sort((a, b) => b.score - a.score || b.entry.created_at - a.entry.created_at)
    return scored.slice(0, maxResults).map((x) => ({
      ...x.entry,
      ...x.info,
      score: x.score,
    }))
  }

  async function addKbEntry({ title, symptoms, solution, tags, author, source_help_id, group }) {
    const nextKbSeq = db.seq.kb + 1
    const id = `kb-${String(nextKbSeq).padStart(3, '0')}`
    const filename = `${id}-${slugify(title)}.md`
    const markdown_path = `kb/${filename}`
    const explicitGroup = cleanStr(group || '', 20).toLowerCase()
    const entry = {
      id,
      title: cleanStr(title, 200),
      symptoms: cleanStr(symptoms, 2000),
      solution: cleanStr(solution, 4000),
      tags: cleanTags(tags),
      author: cleanStr(author || 'unknown', 80),
      ...(VALID_GROUP_IDS.has(explicitGroup) ? { group: explicitGroup } : {}),
      source_help_id: source_help_id || null,
      markdown_path,
      created_at: Date.now(),
    }

    // Perform ALL path checks and disk writes BEFORE mutating in-memory db.seq.kb / db.kb
    const verifiedTarget = await safeResolveReal(markdown_path, { allowMissingLeaf: true })

    const resolvedInfo = classifyAgentGroup(entry.author, entry)
    const md = [
      `# ${entry.id}: ${entry.title}`,
      '',
      `- **Author**: ${entry.author}`,
      `- **Group**: ${resolvedInfo.group_label} (\`${resolvedInfo.group}\`)`,
      `- **Created**: ${fmtTime(entry.created_at)}`,
      `- **Tags**: ${entry.tags.join(', ') || '-'}`,
      entry.source_help_id ? `- **Source Help Ticket**: ${entry.source_help_id}` : null,
      '',
      '## Symptoms / Error',
      entry.symptoms || '-',
      '',
      '## Verified Solution',
      entry.solution || '-',
      '',
    ]
      .filter((x) => x !== null)
      .join('\n')

    await atomicWrite(verifiedTarget.abs, md)
    db.seq.kb = nextKbSeq
    db.kb.push(entry)
    return entry
  }

  async function compactBoardLocked(relBoardName, { force = false } = {}) {
    if (!COMPACTABLE_BOARDS.has(relBoardName)) {
      throw Object.assign(new Error(`Board not eligible for compaction: ${relBoardName}`), { status: 400 })
    }
    const readRes = await readRegularFileNoFollow(relBoardName, { encoding: 'utf8' })
    if (!readRes) {
      throw Object.assign(new Error(`Board file not found: ${relBoardName}`), { status: 404 })
    }
    const plan = planBoardCompaction(readRes.data, {
      boardName: relBoardName,
      thresholdBytes: BOARD_COMPACT_THRESHOLD_BYTES,
      keepLines: BOARD_COMPACT_KEEP_LINES,
      force,
    })
    if (!plan.needed) {
      return {
        compacted: false,
        path: relBoardName,
        bytes: plan.bytes,
        threshold_bytes: BOARD_COMPACT_THRESHOLD_BYTES,
      }
    }
    const archiveTarget = await safeResolveReal(plan.archiveRel, { allowMissingLeaf: true })
    await atomicWrite(archiveTarget.abs, plan.archiveContent)
    await atomicWrite(readRes.abs, plan.compactedContent)
    const groupMatch = /^BOARD-(code|video|fleet)\.md$/i.exec(relBoardName)
    emitHubEvent('board_compacted', {
      path: relBoardName,
      archive_path: plan.archiveRel,
      bytes_before: plan.bytesBefore,
      bytes_after: plan.bytesAfter,
      archived_lines: plan.archivedLineCount,
      group: groupMatch ? groupMatch[1].toLowerCase() : 'all',
    })
    return {
      compacted: true,
      path: relBoardName,
      archive_path: plan.archiveRel,
      bytes_before: plan.bytesBefore,
      bytes_after: plan.bytesAfter,
      archived_lines: plan.archivedLineCount,
      kept_lines: plan.keptLineCount,
    }
  }

  // --- Reusable Domain Actions (shared by HTTP REST & MCP endpoints) ---

  async function doDoctor(auth) {
    await refreshAgentTokens()
    const boardNames = ['BOARD.md', 'BOARD-code.md', 'BOARD-video.md', 'BOARD-fleet.md', 'STATUS-AUTO.md']
    const boards = {}
    const warnings = []
    for (const name of boardNames) {
      let readRes = null
      try {
        readRes = await readRegularFileNoFollow(name, { encoding: 'utf8' })
      } catch (err) {
        boards[name] = { exists: false, bytes: 0, lines: 0, error: err instanceof Error ? err.message : String(err) }
        warnings.push(`Invalid board file ${name}: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      if (!readRes) {
        boards[name] = { exists: false, bytes: 0, lines: 0 }
        warnings.push(`Missing board file: ${name}`)
        continue
      }
      const lines = readRes.data ? readRes.data.split('\n').length : 0
      boards[name] = {
        exists: true,
        bytes: readRes.stat.size,
        lines,
        mtime: Math.round(readRes.stat.mtimeMs),
        bloated: readRes.stat.size > BOARD_COMPACT_THRESHOLD_BYTES,
      }
      if (readRes.stat.size > BOARD_COMPACT_THRESHOLD_BYTES) {
        warnings.push(`${name} is ${(readRes.stat.size / 1024).toFixed(1)} KB (> ${(BOARD_COMPACT_THRESHOLD_BYTES / 1024).toFixed(0)} KB); run compact`)
      }
    }
    const dbStats = await withLock(async () => {
      if (pruneExpired()) await persistDb()
      return {
        active_claims: db.claims.length,
        done_claims: db.done_claims.length,
        expired_claims: db.expired_claims.length,
        active_reservations: db.reservations.length,
        mail_total: db.mail.length,
        mail_unread: countUnreadMail(),
        open_help: db.help.filter((h) => h.status !== 'resolved').length,
        resolved_help: db.help.filter((h) => h.status === 'resolved').length,
        kb_entries: db.kb.length,
        ideas: db.ideas.length,
      }
    })
    if (dbStats.mail_unread > 50) {
      warnings.push(`High unread mail backlog: ${dbStats.mail_unread} unread messages`)
    }
    return {
      ok: true,
      version: HUB_VERSION,
      role: auth.role,
      agent: auth.agent,
      uptime_sec: Math.round(process.uptime()),
      agent_tokens: cachedAgentTokens.length,
      sse_clients: sseClients.size,
      compaction_threshold_bytes: BOARD_COMPACT_THRESHOLD_BYTES,
      boards,
      db: dbStats,
      warnings,
    }
  }

  async function doClaimAcquire(auth, body) {
    const task_id = cleanStr(body.task_id, 120)
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'acquire claims' })
    const title = cleanStr(body.title, 200)
    const angle = cleanStr(body.angle, 200)
    const max_claims = clampInt(body.max_claims, 1, 1, 20)
    const ttl_minutes = clampInt(body.ttl_minutes, 120, 5, 1440)
    const force = Boolean(body.force)
    const explicitGroup = parseExplicitGroupBody(body.group)

    if (!task_id) {
      return { status: 400, data: { ok: false, error: 'task_id and agent are required' } }
    }
    if (force && auth.role !== 'master') {
      return { status: 403, data: { ok: false, error: 'Only master token may force re-claiming completed tasks' } }
    }

    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)

      const existingMine = db.claims.find(
        (c) => c.task_id === task_id && c.agent.toLowerCase() === agent.toLowerCase()
      )
      if (existingMine) {
        existingMine.expires_at = now + ttl_minutes * 60_000
        existingMine.renewals = (existingMine.renewals || 0) + 1
        existingMine.last_renewed_at = now
        if (!existingMine.state) existingMine.state = 'claimed'
        if (title) existingMine.title = title
        if (angle) existingMine.angle = angle
        if (explicitGroup) existingMine.group = explicitGroup
        const info = classifyAgentGroup(existingMine.agent, existingMine)
        await persistDb()
        emitHubEvent('claim_renewed', {
          task_id,
          agent: existingMine.agent,
          group: info.group,
          expires_at: existingMine.expires_at,
        })
        return { status: 200, data: { ok: true, renewed: true, claim: existingMine } }
      }

      const holders = db.claims.filter((c) => c.task_id === task_id)
      const doneForTask = db.done_claims.filter((d) => d.task_id === task_id)
      const lastDone = doneForTask[doneForTask.length - 1]
      // Authoritative multi-slot cap inherited from active holders or prior completions
      const effectiveCap = holders.length
        ? (holders[0].max_claims || 1)
        : lastDone
          ? (lastDone.max_claims || 1)
          : max_claims

      if (!force) {
        const mineDone = doneForTask.find((d) => d.agent.toLowerCase() === agent.toLowerCase())
        if (mineDone) {
          if (pruned) await persistDb()
          return {
            status: 409,
            data: { ok: false, error: 'Agent already completed this task', task_id, done: mineDone },
          }
        }
        if (doneForTask.length + holders.length >= effectiveCap) {
          if (pruned) await persistDb()
          return {
            status: 409,
            data:
              doneForTask.length > 0 && holders.length === 0
                ? { ok: false, error: 'Task already completed', task_id, max_claims: effectiveCap, done: lastDone }
                : { ok: false, error: 'Task already claimed', task_id, max_claims: effectiveCap, holders, completed_count: doneForTask.length },
          }
        }
      } else if (holders.length >= effectiveCap) {
        if (pruned) await persistDb()
        return {
          status: 409,
          data: { ok: false, error: 'Task already claimed', task_id, max_claims: effectiveCap, holders },
        }
      }

      // Enforce per-agent and global active claim caps to prevent DB bloat DoS
      const agentActiveCount = db.claims.filter((c) => c.agent.toLowerCase() === agent.toLowerCase()).length
      if (agentActiveCount >= MAX_CLAIMS_PER_AGENT || db.claims.length >= MAX_CLAIMS_GLOBAL) {
        if (pruned) await persistDb()
        return {
          status: 429,
          data: { ok: false, error: 'Active claim limit exceeded', agent_active: agentActiveCount, total_active: db.claims.length },
        }
      }

      const claim = {
        task_id,
        agent,
        title,
        angle,
        state: 'claimed',
        renewals: 0,
        ...(explicitGroup ? { group: explicitGroup } : {}),
        max_claims: effectiveCap,
        claimed_at: now,
        expires_at: now + ttl_minutes * 60_000,
      }
      db.claims.push(claim)
      const info = classifyAgentGroup(claim.agent, claim)
      await persistDb()
      emitHubEvent('claim_created', {
        task_id,
        agent,
        group: info.group,
        title: claim.title,
        expires_at: claim.expires_at,
      })
      return { status: 200, data: { ok: true, renewed: false, claim } }
    })
  }

  async function doClaimRenew(auth, body) {
    const task_id = cleanStr(body.task_id, 120)
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'renew claims' })
    const ttl_minutes = clampInt(body.ttl_minutes, 120, 5, 1440)
    if (!task_id) {
      return { status: 400, data: { ok: false, error: 'task_id and agent are required' } }
    }
    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const existing = db.claims.find(
        (c) => c.task_id === task_id && c.agent.toLowerCase() === agent.toLowerCase()
      )
      if (!existing) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Active claim not found for task_id and agent', task_id, agent } }
      }
      existing.expires_at = now + ttl_minutes * 60_000
      existing.renewals = (existing.renewals || 0) + 1
      existing.last_renewed_at = now
      const info = classifyAgentGroup(existing.agent, existing)
      emitHubEvent('claim_renewed', {
        task_id,
        agent: existing.agent,
        group: info.group,
        expires_at: existing.expires_at,
        renewals: existing.renewals,
      })
      await persistDb()
      return { status: 200, data: { ok: true, claim: existing } }
    })
  }

  // Silently extend all active leases owned by an agent without emitting SSE events,
  // so routine liveness heartbeats never push real state changes out of the bounded event ring buffer.
  async function doClaimHeartbeat(auth, body) {
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'renew claims' })
    const ttl_minutes = clampInt(body.ttl_minutes, 60, 5, 1440)
    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const mine = db.claims.filter((c) => c.agent.toLowerCase() === agent.toLowerCase())
      const nextExpiry = now + ttl_minutes * 60_000
      for (const c of mine) {
        c.expires_at = Math.max(c.expires_at || 0, nextExpiry)
        c.last_renewed_at = now
      }
      if (pruned || mine.length > 0) await persistDb()
      return { status: 200, data: { ok: true, agent, renewed: mine.length } }
    })
  }

  async function doClaimRelease(auth, params) {
    const task_id = cleanStr(params.task_id, 120)
    if (!task_id) return { status: 400, data: { ok: false, error: 'task_id is required' } }
    const targetAgent = resolveAuthorizedAgent(auth, params.agent, {
      required: auth.role !== 'master',
      action: 'release claims',
    })
    return withLock(async () => {
      const pruned = pruneExpired()
      const removed = []
      db.claims = db.claims.filter((c) => {
        const match =
          c.task_id === task_id &&
          (!targetAgent || c.agent.toLowerCase() === targetAgent.toLowerCase())
        if (match) removed.push(c)
        return !match
      })
      for (const c of removed) {
        const info = classifyAgentGroup(c.agent, c)
        emitHubEvent('claim_released', { task_id: c.task_id, agent: c.agent, group: info.group })
      }
      if (removed.length > 0 || pruned) await persistDb()
      return { status: 200, data: { ok: true, released: removed.length } }
    })
  }

  async function doClaimTransition(auth, body) {
    const task_id = cleanStr(body.task_id, 120)
    const nextState = cleanStr(body.state, 40).toLowerCase()
    const note = cleanStr(body.note, 1000)
    // Preserve the TAIL of CI output where the actual error/stack trace lives
    const ciLog = cleanTailStr(body.ci_log, 2500)
    const artifactPath = cleanStr(body.artifact_path, 300)
    const authorHint = cleanStr(body.author, 80)
    const actor = auth.role === 'master'
      ? cleanStr(body.actor || body.agent || 'master', 80)
      : resolveAuthorizedAgent(auth, body.actor || body.agent, { required: false, action: 'transition claim' })
    const autoMail = body.auto_mail !== false

    if (!task_id || !VALID_CLAIM_STATES.has(nextState)) {
      return {
        status: 400,
        data: { ok: false, error: 'task_id and valid state (claimed|in_review|approved|ci_failed) are required' },
      }
    }

    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const matches = db.claims.filter((c) => c.task_id === task_id)
      let claim = null
      if (authorHint) {
        claim = matches.find((c) => c.agent.toLowerCase() === authorHint.toLowerCase()) || null
      } else if (matches.length === 1) {
        claim = matches[0]
      } else if (matches.length > 1) {
        claim = matches.find((c) => c.agent.toLowerCase() === actor.toLowerCase()) || null
        if (!claim) {
          if (pruned) await persistDb()
          return {
            status: 400,
            data: { ok: false, error: 'Multiple active holders for task_id; specify author', holders: matches.map((m) => m.agent) },
          }
        }
      }

      if (!claim) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Active claim not found', task_id } }
      }

      const isOwner = auth.role === 'master' || claim.agent.toLowerCase() === actor.toLowerCase()
      const prevState = claim.state || 'claimed'

      if (!isOwner) {
        // Non-owner agents may bounce back to ci_failed ONLY after the owner submitted for review (`in_review`)
        if (nextState !== 'ci_failed' || prevState !== 'in_review') {
          if (pruned) await persistDb()
          return {
            status: 403,
            data: {
              ok: false,
              error:
                nextState === 'ci_failed'
                  ? `Only master or owner may mark non-in_review claim "${prevState}" as ci_failed`
                  : `Only owner "${claim.agent}" or master may transition claim to ${nextState}`,
            },
          }
        }
      }

      claim.state = nextState
      claim.state_updated_at = now
      claim.state_updated_by = actor
      if (note) claim.state_note = note
      if (artifactPath && isOwner) claim.artifact_path = artifactPath

      if (nextState === 'ci_failed') {
        if (ciLog) claim.ci_log = ciLog
        if (body.exit_code !== undefined) claim.ci_exit_code = Number(body.exit_code)
        if (body.timed_out !== undefined) claim.ci_timed_out = Boolean(body.timed_out)
        // Guarantee a minimum grace TTL so the author can receive & fix CI failures before lease expiry
        claim.expires_at = Math.max(claim.expires_at || 0, now + CI_FAILED_GRACE_TTL_MS)
      } else {
        delete claim.ci_log
        delete claim.ci_exit_code
        delete claim.ci_timed_out
        if (nextState === 'in_review' || nextState === 'approved') {
          claim.expires_at = Math.max(claim.expires_at || 0, now + REVIEW_HOLD_TTL_MS)
        }
      }

      const info = classifyAgentGroup(claim.agent, claim)
      let bounceMail = null
      let pendingMailEvent = null
      if (nextState === 'ci_failed' && autoMail) {
        const headerLines = [
          `Task \`${task_id}\` transitioned from \`${prevState}\` to \`ci_failed\` by **${actor}**.`,
          note ? `Note: ${note}` : null,
          body.exit_code !== undefined ? `Exit code: ${body.exit_code}${body.timed_out ? ' (timed out)' : ''}` : null,
        ].filter(Boolean)
        const mailBody = ciLog
          ? `${headerLines.join('\n')}\n\nCI Log (tail):\n\`\`\`\n${ciLog}\n\`\`\``
          : headerLines.join('\n')
        // Mark auto-bounce mail with suppressWake so dedicated `ci_failed` SSE wake is never shadowed by generic `mail_sent`
        const created = createMailLocked(
          {
            from: actor,
            to: claim.agent,
            subject: `[CI Failed] ${task_id}`,
            body: mailBody,
            priority: 'high',
            task_id,
            group: info.group,
            suppressWake: true,
          },
          now
        )
        bounceMail = created.msg
        pendingMailEvent = created.pendingEvent
      }

      await persistDb()
      // Emit ci_failed FIRST so wake subscribers receive the specialized CI failure event before generic mail_sent
      if (nextState === 'ci_failed') {
        emitHubEvent('ci_failed', {
          task_id,
          to: claim.agent,
          actor,
          group: info.group,
          priority: 'high',
        })
      }
      if (pendingMailEvent) {
        emitHubEvent(pendingMailEvent.type, pendingMailEvent.payload)
      }
      emitHubEvent('claim_transitioned', {
        task_id,
        agent: claim.agent,
        actor,
        from_state: prevState,
        to_state: nextState,
        group: info.group,
      })
      return {
        status: 200,
        data: {
          ok: true,
          claim,
          auto_notified: Boolean(bounceMail),
          mail: bounceMail,
        },
      }
    })
  }

  async function doClaimDone(auth, body) {
    const task_id = cleanStr(body.task_id, 120)
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'complete claims' })
    const resultText = cleanStr(body.result, 1000)
    const artifact_path = cleanStr(body.artifact_path, 300)
    const requestedGroup = parseExplicitGroupBody(body.group)
    const allowUnclaimed = Boolean(body.allow_unclaimed) && auth.role === 'master'
    if (!task_id) {
      return { status: 400, data: { ok: false, error: 'task_id and agent are required' } }
    }
    return withLock(async () => {
      const now = Date.now()
      // Prune expired claims FIRST so expired leases cannot simultaneously emit claim_expired AND claim_done
      const pruned = pruneExpired(now)
      const existingClaim = db.claims.find(
        (c) => c.task_id === task_id && c.agent.toLowerCase() === agent.toLowerCase()
      )

      if (!existingClaim) {
        // Idempotent replay by the same agent who already completed this task
        const prevMine = [...db.done_claims]
          .reverse()
          .find((d) => d.task_id === task_id && d.agent.toLowerCase() === agent.toLowerCase())
        if (prevMine) {
          if (pruned) await persistDb()
          return { status: 200, data: { ok: true, already_done: true, done: prevMine } }
        }
        const otherHolders = db.claims.filter((c) => c.task_id === task_id)
        if (otherHolders.length > 0 && !allowUnclaimed) {
          if (pruned) await persistDb()
          return {
            status: 409,
            data: {
              ok: false,
              error: `Task "${task_id}" is actively claimed by another agent`,
              holders: otherHolders.map((h) => h.agent),
            },
          }
        }
        if (!allowUnclaimed) {
          if (pruned) await persistDb()
          return {
            status: 404,
            data: { ok: false, error: `No active claim held by "${agent}" for task "${task_id}"` },
          }
        }
      }

      const explicitGroup = requestedGroup || (VALID_GROUP_IDS.has(existingClaim?.group) ? existingClaim.group : '')
      db.claims = db.claims.filter(
        (c) => !(c.task_id === task_id && c.agent.toLowerCase() === agent.toLowerCase())
      )
      const record = {
        task_id,
        agent,
        result: resultText,
        artifact_path,
        ...(existingClaim?.max_claims ? { max_claims: existingClaim.max_claims } : {}),
        ...(explicitGroup ? { group: explicitGroup } : {}),
        done_at: now,
      }
      db.done_claims.push(record)
      if (db.done_claims.length > 200) db.done_claims = db.done_claims.slice(-200)
      const info = classifyAgentGroup(record.agent, record)
      await persistDb()
      emitHubEvent('claim_done', {
        task_id,
        agent,
        group: info.group,
        artifact_path,
      })
      return { status: 200, data: { ok: true, done: record } }
    })
  }

  async function doMailSend(auth, body) {
    const from = resolveAuthorizedAgent(auth, body.from || (auth.role === 'master' ? 'master' : auth.agent), {
      required: true,
      action: 'send mail',
    })
    const to = cleanStr(body.to, 80)
    const subject = cleanStr(body.subject, 200)
    const textBody = cleanTailStr(body.body, 4000)
    const priority = cleanStr(body.priority || 'normal', 20).toLowerCase()
    const task_id = cleanStr(body.task_id, 120)
    const explicitGroup = parseExplicitGroupBody(body.group)
    const ttl_hours = clampInt(body.ttl_hours, 72, 1, 720)

    if (!to || !subject) {
      return { status: 400, data: { ok: false, error: 'to and subject are required' } }
    }
    if (!VALID_MAIL_PRIORITIES.has(priority)) {
      return { status: 400, data: { ok: false, error: 'Invalid priority (expected normal|high|urgent)' } }
    }
    // Restrict global `all` broadcasts and `urgent` group broadcasts to master token to prevent wake storms
    const toLower = to.toLowerCase()
    if (auth.role !== 'master') {
      if (toLower === 'all') {
        return { status: 403, data: { ok: false, error: 'Only master token may send fleet-wide mail to "all"' } }
      }
      if (VALID_GROUP_IDS.has(toLower)) {
        const ownGroup = classifyAgentGroup(from).group
        if (toLower !== ownGroup) {
          return { status: 403, data: { ok: false, error: `Agent "${from}" (${ownGroup}) cannot broadcast to group "${toLower}"` } }
        }
        if (priority === 'urgent') {
          return { status: 403, data: { ok: false, error: 'Only master token may send urgent group broadcasts' } }
        }
      }
    }

    return withLock(async () => {
      const now = Date.now()
      pruneExpired(now)
      const { msg: message, pendingEvent } = createMailLocked(
        { from, to, subject, body: textBody, priority, task_id, group: explicitGroup, ttl_hours },
        now
      )
      await persistDb()
      if (pendingEvent) emitHubEvent(pendingEvent.type, pendingEvent.payload)
      return { status: 200, data: { ok: true, message } }
    })
  }

  async function doMailList(auth, params) {
    const requestedTo = cleanStr(params.to, 80)
    const unreadOnly = params.unread === true || params.unread === '1' || params.unread === 'true'
    const priorityFilter = cleanStr(params.priority, 20).toLowerCase()
    const groupFilter = parseGroupFilterParam(params.group)
    const limit = clampInt(params.limit, 50, 1, 200)

    if (priorityFilter && !VALID_MAIL_PRIORITIES.has(priorityFilter)) {
      return { status: 400, data: { ok: false, error: 'Invalid priority filter (expected normal|high|urgent)' } }
    }

    let viewer = requestedTo
    if (auth.role !== 'master') {
      const boundAgent = cleanStr(auth.agent, 80)
      if (!boundAgent) {
        return { status: 403, data: { ok: false, error: 'Invalid agent token identity' } }
      }
      const ownGroup = classifyAgentGroup(boundAgent).group
      if (requestedTo) {
        const reqLower = requestedTo.toLowerCase()
        const allowed =
          reqLower === boundAgent.toLowerCase() ||
          reqLower === ownGroup ||
          reqLower === 'all'
        if (!allowed) {
          return {
            status: 403,
            data: { ok: false, error: `Agent "${boundAgent}" may not read mail addressed to "${requestedTo}"` },
          }
        }
      }
      viewer = requestedTo || boundAgent
    }

    const out = await withLock(async () => {
      if (pruneExpired()) await persistDb()
      const viewerLower = viewer.toLowerCase()
      const viewerGroup = viewer
        ? VALID_GROUP_IDS.has(viewerLower)
          ? viewerLower
          : viewerLower === 'all'
            ? ''
            : classifyAgentGroup(viewer).group
        : ''

      let list = db.mail.filter((m) => {
        if (viewer) {
          const toLower = m.to.toLowerCase()
          const matchesDirect = toLower === viewerLower
          const matchesAll = toLower === 'all'
          const matchesGroup = viewerGroup && toLower === viewerGroup
          if (viewerLower === 'all') {
            if (!matchesAll) return false
          } else if (VALID_GROUP_IDS.has(viewerLower)) {
            if (toLower !== viewerLower && !matchesAll) return false
          } else if (!matchesDirect && !matchesAll && !matchesGroup) {
            return false
          }
        }
        if (groupFilter && m.group !== groupFilter && m.group !== 'all') return false
        if (priorityFilter && m.priority !== priorityFilter) return false
        if (unreadOnly && isMailReadBy(m, auth.role !== 'master' ? auth.agent : viewer)) return false
        return true
      })

      const readPerspective = auth.role !== 'master' ? auth.agent : viewer
      list = list
        .slice(-limit)
        .reverse()
        .map((m) => ({
          ...m,
          read_by_viewer: readPerspective ? isMailReadBy(m, readPerspective) : m.status === 'acked',
        }))

      return { ok: true, count: list.length, viewer: viewer || null, messages: list }
    })
    return { status: 200, data: out }
  }

  async function doMailAck(auth, body) {
    const id = cleanStr(body.id, 40)
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'acknowledge mail' })
    if (!id) {
      return { status: 400, data: { ok: false, error: 'id and agent are required' } }
    }

    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const msg = db.mail.find((m) => m.id === id)
      if (!msg) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Mail message not found', id } }
      }
      const toLower = msg.to.toLowerCase()
      if (!isMailBroadcastTarget(msg.to)) {
        if (auth.role !== 'master' && toLower !== agent.toLowerCase()) {
          if (pruned) await persistDb()
          return { status: 403, data: { ok: false, error: 'Cannot acknowledge direct mail addressed to another agent' } }
        }
        msg.status = 'acked'
        msg.acked_by = agent
        msg.acked_at = now
      } else {
        if (auth.role !== 'master' && VALID_GROUP_IDS.has(toLower)) {
          const ownGroup = classifyAgentGroup(agent).group
          if (ownGroup !== toLower) {
            if (pruned) await persistDb()
            return {
              status: 403,
              data: { ok: false, error: `Agent "${agent}" (${ownGroup}) cannot acknowledge broadcast for group "${toLower}"` },
            }
          }
        }
        if (!Array.isArray(msg.acked_by_list)) msg.acked_by_list = []
        const normAgent = agent.toLowerCase()
        if (!msg.acked_by_list.some((x) => String(x).toLowerCase() === normAgent)) {
          msg.acked_by_list.push(agent)
        }
      }
      await persistDb()
      return { status: 200, data: { ok: true, message: msg } }
    })
  }

  function validateReservationTargetPath(raw, auth) {
    const str = String(raw ?? '').trim()
    if (WILDCARD_RE.test(str)) {
      throw Object.assign(new Error('Wildcard/glob patterns are not supported in reservations; reserve exact files or directories'), { status: 400 })
    }
    const { rel } = safeResolve(str)
    const norm = normalizeReservationPath(rel)
    if (!norm) {
      throw Object.assign(new Error('Cannot reserve or target shared root or empty path'), { status: 400 })
    }
    if (auth.role !== 'master' && isProtectedHubRelPath(norm)) {
      throw Object.assign(new Error(`Forbidden protected path: ${norm}`), { status: 403 })
    }
    return norm
  }

  async function doReservationAcquire(auth, body) {
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'reserve paths' })
    const rawPaths = Array.isArray(body.paths)
      ? body.paths
      : body.path !== undefined
        ? [body.path]
        : []
    if (rawPaths.length === 0 || rawPaths.length > 20) {
      return { status: 400, data: { ok: false, error: 'Provide path or paths (1..20 entries)' } }
    }

    const normalizedPaths = []
    const seen = new Set()
    for (const p of rawPaths) {
      const norm = validateReservationTargetPath(p, auth)
      if (!seen.has(norm)) {
        seen.add(norm)
        normalizedPaths.push(norm)
      }
    }

    const reason = cleanStr(body.reason, 300)
    const task_id = cleanStr(body.task_id, 120)
    const ttl_minutes = clampInt(body.ttl_minutes, 30, 5, 240)
    const exclusive = body.exclusive !== false

    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)

      const conflicts = []
      for (const reqPath of normalizedPaths) {
        for (const existing of db.reservations) {
          if (existing.agent.toLowerCase() === agent.toLowerCase()) continue
          if (!pathsOverlap(reqPath, existing.path)) continue
          if (exclusive || existing.exclusive) {
            conflicts.push({
              requested_path: reqPath,
              held_path: existing.path,
              holder: existing.agent,
              id: existing.id,
              task_id: existing.task_id || null,
              expires_at: existing.expires_at,
            })
          }
        }
      }

      if (conflicts.length > 0) {
        if (pruned) await persistDb()
        const info = classifyAgentGroup(agent)
        emitHubEvent('reservation_conflict', {
          agent,
          group: info.group,
          paths: normalizedPaths,
          conflicts,
        })
        return {
          status: 409,
          data: {
            ok: false,
            error: 'Path reservation conflict',
            paths: normalizedPaths,
            conflicts,
          },
        }
      }

      const newCount = normalizedPaths.filter(
        (p) => !db.reservations.some((r) => r.path === p && r.agent.toLowerCase() === agent.toLowerCase())
      ).length
      const agentResvCount = db.reservations.filter((r) => r.agent.toLowerCase() === agent.toLowerCase()).length
      if (agentResvCount + newCount > MAX_RESERVATIONS_PER_AGENT || db.reservations.length + newCount > MAX_RESERVATIONS_GLOBAL) {
        if (pruned) await persistDb()
        return {
          status: 429,
          data: { ok: false, error: 'Active reservation limit exceeded', agent_active: agentResvCount, total_active: db.reservations.length },
        }
      }

      const acquired = []
      let renewedCount = 0
      for (const reqPath of normalizedPaths) {
        const existingMine = db.reservations.find(
          (r) => r.path === reqPath && r.agent.toLowerCase() === agent.toLowerCase()
        )
        if (existingMine) {
          existingMine.expires_at = now + ttl_minutes * 60_000
          existingMine.exclusive = exclusive
          if (reason) existingMine.reason = reason
          if (task_id) existingMine.task_id = task_id
          acquired.push(existingMine)
          renewedCount += 1
          continue
        }
        db.seq.reservation += 1
        const rec = {
          id: `R-${String(db.seq.reservation).padStart(3, '0')}`,
          path: reqPath,
          agent,
          ...(task_id ? { task_id } : {}),
          reason,
          exclusive,
          created_at: now,
          expires_at: now + ttl_minutes * 60_000,
        }
        db.reservations.push(rec)
        acquired.push(rec)
      }

      const info = classifyAgentGroup(agent)
      await persistDb()
      emitHubEvent('reservation_created', {
        agent,
        group: info.group,
        paths: normalizedPaths,
        task_id: task_id || null,
      })
      return {
        status: 200,
        data: {
          ok: true,
          renewed: renewedCount === acquired.length,
          reservation: acquired.length === 1 ? acquired[0] : undefined,
          reservations: acquired,
        },
      }
    })
  }

  async function doReservationRenew(auth, body) {
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'renew reservations' })
    const rawPath = cleanStr(body.path, 300)
    const task_id = cleanStr(body.task_id, 120)
    const ttl_minutes = clampInt(body.ttl_minutes, 30, 5, 240)
    if (!rawPath && !task_id) {
      return { status: 400, data: { ok: false, error: 'path or task_id is required' } }
    }
    const targetPath = rawPath ? validateReservationTargetPath(rawPath, auth) : ''

    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const matched = db.reservations.filter(
        (r) =>
          r.agent.toLowerCase() === agent.toLowerCase() &&
          (!targetPath || r.path === targetPath) &&
          (!task_id || r.task_id === task_id)
      )
      if (matched.length === 0) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Active reservation not found' } }
      }
      for (const r of matched) {
        r.expires_at = now + ttl_minutes * 60_000
      }
      await persistDb()
      return { status: 200, data: { ok: true, count: matched.length, reservations: matched } }
    })
  }

  async function doReservationRelease(auth, params) {
    const rawPath = cleanStr(params.path, 300)
    const task_id = cleanStr(params.task_id, 120)
    if (!rawPath && !task_id) {
      return { status: 400, data: { ok: false, error: 'path or task_id is required' } }
    }
    const targetAgent = resolveAuthorizedAgent(auth, params.agent, {
      required: auth.role !== 'master',
      action: 'release reservations',
    })
    const targetPath = rawPath ? validateReservationTargetPath(rawPath, auth) : ''

    return withLock(async () => {
      const pruned = pruneExpired()
      const releasedItems = []
      db.reservations = db.reservations.filter((r) => {
        const pathMatches = !targetPath || r.path === targetPath
        const taskMatches = !task_id || r.task_id === task_id
        const agentMatches = !targetAgent || r.agent.toLowerCase() === targetAgent.toLowerCase()
        if (pathMatches && taskMatches && agentMatches) {
          releasedItems.push(r)
          return false
        }
        return true
      })
      for (const r of releasedItems) {
        const info = classifyAgentGroup(r.agent, r)
        emitHubEvent('reservation_released', {
          id: r.id,
          path: r.path,
          agent: r.agent,
          task_id: r.task_id || null,
          group: info.group,
        })
      }
      if (releasedItems.length > 0 || pruned) await persistDb()
      return { status: 200, data: { ok: true, released: releasedItems.length } }
    })
  }

  async function doReservationList(params) {
    const rawPrefix = cleanStr(params.prefix, 300)
    const agentFilter = cleanStr(params.agent, 80)
    const normPrefix = rawPrefix ? normalizeReservationPath(safeResolve(rawPrefix).rel) : ''
    if (rawPrefix && !normPrefix) {
      return { status: 400, data: { ok: false, error: 'Invalid reservation prefix path' } }
    }
    const out = await withLock(async () => {
      if (pruneExpired()) await persistDb()
      let list = db.reservations
      if (agentFilter) list = list.filter((r) => r.agent.toLowerCase() === agentFilter.toLowerCase())
      if (normPrefix) list = list.filter((r) => pathsOverlap(r.path, normPrefix))
      return { ok: true, count: list.length, reservations: list }
    })
    return { status: 200, data: out }
  }

  function findAdvisoryReservationConflictsLocked(relPath, actorAgent) {
    const norm = normalizeReservationPath(relPath)
    if (!norm) return []
    const actorLower = String(actorAgent || '').toLowerCase()
    return db.reservations
      .filter((r) => r.exclusive && r.agent.toLowerCase() !== actorLower && pathsOverlap(norm, r.path))
      .map((r) => ({ id: r.id, path: r.path, holder: r.agent, expires_at: r.expires_at }))
  }

  function resolveFileWriteActor(auth, req) {
    if (auth.role === 'master') {
      return cleanStr(req.headers['x-agent-name'], 80)
    }
    return cleanStr(auth.agent, 80)
  }

  async function doKbAdd(auth, body) {
    const title = cleanStr(body.title, 200)
    const solution = cleanStr(body.solution, 4000)
    const explicitGroup = parseExplicitGroupBody(body.group)
    const author = resolveAuthorizedAgent(auth, body.author || body.agent || (auth.role === 'master' ? 'master' : auth.agent), {
      required: true,
      action: 'add KB entries',
    })
    if (!title || !solution) {
      return { status: 400, data: { ok: false, error: 'title and solution are required' } }
    }
    const entry = await withLock(async () => {
      const created = await addKbEntry({
        title,
        symptoms: body.symptoms || '',
        solution,
        tags: body.tags,
        author,
        group: explicitGroup,
      })
      await persistDb()
      return created
    })
    return { status: 200, data: { ok: true, entry } }
  }

  async function doHelpOpen(auth, body) {
    const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'open help tickets' })
    const title = cleanStr(body.title, 200)
    const errorStr = cleanStr(body.error, 2000)
    const tried = cleanStr(body.tried, 1500)
    const tags = cleanTags(body.tags)
    const dryRun = Boolean(body.dry_run)
    const explicitGroup = parseExplicitGroupBody(body.group)
    if (!title) {
      return { status: 400, data: { ok: false, error: 'agent and title are required' } }
    }
    const out = await withLock(async () => {
      const suggested = searchKb(`${title} ${errorStr} ${tags.join(' ')}`, 3, explicitGroup)
      if (dryRun) {
        return { ok: true, ticket: null, suggested_solutions: suggested }
      }
      db.seq.help += 1
      const id = `H-${String(db.seq.help).padStart(3, '0')}`
      const ticket = {
        id,
        agent,
        title,
        error: errorStr,
        tried,
        tags,
        ...(explicitGroup ? { group: explicitGroup } : {}),
        status: 'open',
        claimed_by: null,
        claim_expires_at: null,
        answer: null,
        resolved_by: null,
        created_at: Date.now(),
        resolved_at: null,
      }
      db.help.push(ticket)
      if (db.help.length > 300) db.help = db.help.slice(-300)
      const info = classifyAgentGroup(ticket.agent, ticket)
      emitHubEvent('help_opened', { id: ticket.id, agent: ticket.agent, title: ticket.title, group: info.group })
      await persistDb()
      return { ok: true, ticket, suggested_solutions: suggested }
    })
    return { status: 200, data: out }
  }

  async function doHelpClaim(auth, body) {
    const id = cleanStr(body.id, 40)
    const helper = resolveAuthorizedAgent(auth, body.helper || body.agent, {
      required: true,
      action: 'claim help tickets',
    })
    const ttl_minutes = clampInt(body.ttl_minutes, 45, 5, 240)
    if (!id) {
      return { status: 400, data: { ok: false, error: 'id and helper are required' } }
    }
    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const ticket = db.help.find((h) => h.id === id)
      if (!ticket) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Ticket not found' } }
      }
      if (ticket.status === 'resolved') {
        if (pruned) await persistDb()
        return { status: 409, data: { ok: false, error: 'Ticket already resolved', ticket } }
      }
      if (ticket.status === 'claimed' && ticket.claimed_by?.toLowerCase() !== helper.toLowerCase()) {
        if (pruned) await persistDb()
        return {
          status: 409,
          data: { ok: false, error: `Already claimed by ${ticket.claimed_by}`, ticket },
        }
      }
      ticket.status = 'claimed'
      ticket.claimed_by = helper
      ticket.claim_expires_at = now + ttl_minutes * 60_000
      await persistDb()
      return { status: 200, data: { ok: true, ticket } }
    })
  }

  async function doHelpResolve(auth, body) {
    const id = cleanStr(body.id, 40)
    const helper = resolveAuthorizedAgent(auth, body.helper || body.agent, {
      required: true,
      action: 'resolve help tickets',
    })
    const answer = cleanStr(body.answer, 4000)
    const save_to_kb = body.save_to_kb !== false
    const explicitGroup = parseExplicitGroupBody(body.group)
    if (!id || !answer) {
      return { status: 400, data: { ok: false, error: 'id, helper, and answer are required' } }
    }
    return withLock(async () => {
      const now = Date.now()
      const pruned = pruneExpired(now)
      const ticket = db.help.find((h) => h.id === id)
      if (!ticket) {
        if (pruned) await persistDb()
        return { status: 404, data: { ok: false, error: 'Ticket not found' } }
      }
      if (ticket.status === 'resolved') {
        if (pruned) await persistDb()
        return { status: 409, data: { ok: false, error: 'Ticket already resolved', ticket } }
      }
      if (
        auth.role !== 'master' &&
        ticket.status === 'claimed' &&
        ticket.claimed_by &&
        ticket.claimed_by.toLowerCase() !== helper.toLowerCase()
      ) {
        if (pruned) await persistDb()
        return {
          status: 409,
          data: { ok: false, error: `Ticket is actively claimed by ${ticket.claimed_by}`, ticket },
        }
      }
      const ticketGroup = explicitGroup || ticket.group || classifyAgentGroup(ticket.agent, ticket).group

      // Write KB file BEFORE mutating in-memory ticket state so I/O errors never leave partial state
      let kb_entry = null
      if (save_to_kb) {
        kb_entry = await addKbEntry({
          title: body.kb_title || ticket.title,
          symptoms: ticket.error || ticket.tried || ticket.title,
          solution: answer,
          tags: body.kb_tags || ticket.tags,
          author: helper,
          source_help_id: ticket.id,
          group: ticketGroup,
        })
      }

      ticket.status = 'resolved'
      ticket.resolved_by = helper
      ticket.answer = answer
      ticket.resolved_at = now
      ticket.claim_expires_at = null

      await persistDb()
      emitHubEvent('help_resolved', {
        id: ticket.id,
        agent: ticket.agent,
        resolved_by: helper,
        group: ticketGroup,
      })
      return { status: 200, data: { ok: true, ticket, kb_entry } }
    })
  }

  // --- MCP JSON-RPC 2.0 Handler ---

  function rpcError(res, id, code, message, data = undefined) {
    return json(res, 200, {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    })
  }

  async function executeMcpTool(auth, name, args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw Object.assign(new Error('Tool arguments must be an object'), { rpcCode: -32602 })
    }
    switch (name) {
      case 'hub_doctor':
        return { ok: true, data: await doDoctor(auth) }
      case 'hub_agents': {
        const gf = parseGroupFilterParam(args.group)
        const cap = cleanStr(args.capability, 60)
        const agents = buildAgentCapabilityCards(gf, cap)
        return { ok: true, data: { ok: true, count: agents.length, agents } }
      }
      case 'hub_board_read': {
        const gp = cleanStr(args.group || '', 20).toLowerCase()
        const gFile = resolveGroupBoardFilename(gp)
        if (gp && gp !== 'all' && !gFile) {
          return { ok: false, data: { ok: false, error: 'Invalid group parameter' } }
        }
        const targetRel = gFile || 'BOARD.md'
        const readRes = await readRegularFileNoFollow(targetRel, { encoding: 'utf8' })
        if (!readRes) {
          if (!gFile) {
            const fallback = await withLock(async () => {
              if (pruneExpired()) await persistDb()
              return renderBoard()
            })
            return { ok: true, data: { ok: true, path: 'BOARD.md', content: fallback } }
          }
          return { ok: false, data: { ok: false, error: `Board not found: ${gFile}` } }
        }
        return { ok: true, data: { ok: true, path: targetRel, content: readRes.data } }
      }
      case 'hub_board_append': {
        const text = String(args.text ?? '')
        if (!text.trim()) return { ok: false, data: { ok: false, error: 'text is required' } }
        const explicitPath = cleanStr(args.path, 300)
        const gp = cleanStr(args.group, 20).toLowerCase()
        if (explicitPath && gp) {
          return { ok: false, data: { ok: false, error: 'Cannot specify both path and group' } }
        }
        const gFile = resolveGroupBoardFilename(gp)
        if (!explicitPath && gp && gp !== 'all' && !gFile) {
          return { ok: false, data: { ok: false, error: 'Invalid group parameter' } }
        }
        const relParam = explicitPath || gFile || 'BOARD.md'
        const { rel } = await safeResolveReal(relParam, { allowMissingLeaf: true })
        if (!rel) return { ok: false, data: { ok: false, error: 'Invalid append path' } }
        if (auth.role !== 'master' && isProtectedHubRelPath(rel, { mode: 'append' })) {
          return { ok: false, data: { ok: false, error: 'Forbidden protected hub path' } }
        }
        const line = text.endsWith('\n') ? text : `${text}\n`
        if (Buffer.byteLength(line, 'utf8') > MAX_APPEND_BODY_BYTES) {
          return { ok: false, data: { ok: false, error: `Append payload too large (max ${MAX_APPEND_BODY_BYTES} bytes)` } }
        }
        const resData = await withLock(async () => {
          if (pruneExpired()) await persistDb()
          const advisoryConflicts = findAdvisoryReservationConflictsLocked(rel, auth.agent || '')
          const appended = await appendRegularFileNoFollow(relParam, line)
          let compaction = null
          if (COMPACTABLE_BOARDS.has(appended.rel) && appended.size > BOARD_COMPACT_THRESHOLD_BYTES) {
            compaction = await compactBoardLocked(appended.rel, { force: false })
          }
          return {
            ok: true,
            path: appended.rel,
            appendedBytes: Buffer.byteLength(line, 'utf8'),
            ...(advisoryConflicts.length > 0 ? { reservation_warning: advisoryConflicts } : {}),
            ...(compaction?.compacted ? { compacted: compaction } : {}),
          }
        })
        return { ok: true, data: resData }
      }
      case 'hub_board_compact': {
        const target = cleanStr(args.path || 'BOARD.md', 80)
        const force = Boolean(args.force)
        if (force && auth.role !== 'master') {
          return { ok: false, data: { ok: false, error: 'Only master token may force board compaction' } }
        }
        const out = await withLock(() => compactBoardLocked(target, { force }))
        return { ok: true, data: { ok: true, ...out } }
      }
      case 'hub_claim_list': {
        const gf = parseGroupFilterParam(args.group)
        const stateFilter = cleanStr(args.state, 30).toLowerCase()
        if (stateFilter && !VALID_CLAIM_STATES.has(stateFilter)) {
          return { ok: false, data: { ok: false, error: 'Invalid claim state filter' } }
        }
        const out = await withLock(async () => {
          if (pruneExpired()) await persistDb()
          const enrich = (item) => ({ ...item, ...classifyAgentGroup(item.agent, item) })
          let active = db.claims.map(enrich)
          let done = args.include_done ? db.done_claims.map(enrich) : undefined
          let expired = args.include_expired ? db.expired_claims.map(enrich) : undefined
          if (gf) {
            active = active.filter((c) => c.group === gf)
            if (done) done = done.filter((d) => d.group === gf)
            if (expired) expired = expired.filter((e) => e.group === gf)
          }
          if (stateFilter) {
            active = active.filter((c) => (c.state || 'claimed') === stateFilter)
          }
          return {
            ok: true,
            active,
            ...(done ? { done: done.slice(-50) } : {}),
            ...(expired ? { expired: expired.slice(-50) } : {}),
          }
        })
        return { ok: true, data: out }
      }
      case 'hub_claim_acquire': {
        const r = await doClaimAcquire(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_claim_renew': {
        const r = await doClaimRenew(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_claim_release': {
        const r = await doClaimRelease(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_claim_transition': {
        const r = await doClaimTransition(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_claim_done': {
        const r = await doClaimDone(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_mail_send': {
        const r = await doMailSend(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_mail_inbox': {
        const r = await doMailList(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_mail_ack': {
        const r = await doMailAck(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_reserve_path': {
        const r = await doReservationAcquire(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_reservation_renew': {
        const r = await doReservationRenew(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_release_path': {
        const r = await doReservationRelease(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_reservations_list': {
        const r = await doReservationList(args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_kb_search': {
        const q = cleanStr(args.query, 300)
        const gf = parseGroupFilterParam(args.group)
        const limit = clampInt(args.limit, q ? 5 : 20, 1, 50)
        const out = await withLock(async () => {
          if (!q) {
            let list = db.kb.map((e) => ({ ...e, ...classifyAgentGroup(e.author, e) })).reverse()
            if (gf) list = list.filter((e) => e.group === gf)
            return { ok: true, count: list.length, results: list.slice(0, limit) }
          }
          const results = searchKb(q, limit, gf)
          return { ok: true, query: q, count: results.length, results }
        })
        return { ok: true, data: out }
      }
      case 'hub_kb_add': {
        const r = await doKbAdd(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_help_open': {
        const r = await doHelpOpen(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_help_list': {
        const statusFilter = cleanStr(args.status || 'open', 20).toLowerCase()
        const gf = parseGroupFilterParam(args.group)
        const out = await withLock(async () => {
          if (pruneExpired()) await persistDb()
          let items = db.help
          if (statusFilter === 'open') items = db.help.filter((h) => h.status === 'open')
          else if (statusFilter === 'active') items = db.help.filter((h) => h.status !== 'resolved')
          else if (statusFilter !== 'all') items = db.help.filter((h) => h.status === statusFilter)
          let enriched = items.map((h) => ({ ...h, ...classifyAgentGroup(h.agent, h) }))
          if (gf) enriched = enriched.filter((h) => h.group === gf)
          return { ok: true, count: enriched.length, tickets: enriched.slice(-50).reverse() }
        })
        return { ok: true, data: out }
      }
      case 'hub_help_claim': {
        const r = await doHelpClaim(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      case 'hub_help_resolve': {
        const r = await doHelpResolve(auth, args)
        return { ok: r.status < 400, data: r.data }
      }
      default:
        // Per MCP 2025-03-26 spec, unknown tool name returns -32602 (Invalid params)
        throw Object.assign(new Error(`Unknown MCP tool: ${name}`), { rpcCode: -32602 })
    }
  }

  // --- HTTP Server ---

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
        const html = await readFile(DASHBOARD_PATH, 'utf8').catch(() => null)
        if (!html) return json(res, 404, { ok: false, error: 'Dashboard not mounted' })
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
        res.end(html)
        return
      }
      if (url.pathname === '/health') {
        return json(res, 200, { ok: true, version: HUB_VERSION })
      }

      // ---- Gateway One-Time Session Cookie Auth (/gw-auth/*) ----
      if (req.method === 'GET' && url.pathname === '/gw-auth/verify') {
        const cookies = parseCookies(req)
        if (verifyGwSession(cookies[GW_COOKIE_NAME])) {
          res.writeHead(200, { 'Cache-Control': 'no-store' })
          res.end('ok')
        } else {
          res.writeHead(401, { 'Cache-Control': 'no-store' })
          res.end('unauthorized')
        }
        return
      }

      if (url.pathname === '/gw-auth/login') {
        if (req.method === 'GET') {
          const nextPath = safeNextPath(url.searchParams.get('next'))
          const cookies = parseCookies(req)
          if (verifyGwSession(cookies[GW_COOKIE_NAME])) {
            res.writeHead(302, { Location: nextPath })
            res.end()
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(renderLoginHtml(nextPath))
          return
        }
        if (req.method === 'POST') {
          const ip = clientIpForRateLimit(req)
          if (isLoginRateLimited(ip)) {
            res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '300' })
            res.end(renderLoginHtml('/', '登录尝试过于频繁，请 5 分钟后再试。'))
            return
          }
          const raw = (await readBody(req, MAX_LOGIN_BODY_BYTES)).toString('utf8')
          const form = new URLSearchParams(raw)
          const u = (form.get('username') || '').trim()
          const p = (form.get('password') || '').trim()
          const nextPath = safeNextPath(form.get('next'))
          const okUser = GATEWAY_USER.length > 0 && safeEqBuf(Buffer.from(u, 'utf8'), Buffer.from(GATEWAY_USER, 'utf8'))
          const okPass = GATEWAY_PASS.length > 0 && safeEqBuf(Buffer.from(p, 'utf8'), Buffer.from(GATEWAY_PASS, 'utf8'))
          if (!okUser || !okPass) {
            recordLoginFailure(ip)
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(renderLoginHtml(nextPath, '用户名或密码错误，请重试。'))
            return
          }
          loginFailuresByIp.delete(ip)
          const expSec = Math.floor(Date.now() / 1000) + GW_SESSION_TTL_SEC
          const cookieVal = signGwSession(GATEWAY_USER, expSec)
          const isHttps = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
          const attrs = [
            `${GW_COOKIE_NAME}=${encodeURIComponent(cookieVal)}`,
            'Path=/',
            'HttpOnly',
            'SameSite=Lax',
            `Max-Age=${GW_SESSION_TTL_SEC}`,
            ...(isHttps ? ['Secure'] : []),
          ]
          res.writeHead(302, {
            'Set-Cookie': attrs.join('; '),
            Location: nextPath,
            'Cache-Control': 'no-store',
          })
          res.end()
          return
        }
      }

      if (req.method === 'GET' && url.pathname === '/gw-auth/logout') {
        res.writeHead(302, {
          'Set-Cookie': `${GW_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
          Location: '/gw-auth/login',
        })
        res.end()
        return
      }

      const auth = await checkAuth(req)
      if (!auth) {
        return json(res, 401, { ok: false, error: 'Unauthorized' })
      }

      // ---- Master/Gateway-only noVNC auto-login redirects (blocked from sibling containers) ----
      if (req.method === 'GET' && (url.pathname === '/gw-auth/open/botark' || url.pathname === '/gw-auth/open/chrome')) {
        const cookies = parseCookies(req)
        const hasValidGwCookie = verifyGwSession(cookies[GW_COOKIE_NAME])
        const allowedVncOpen = hasValidGwCookie || (auth.role === 'master' && isTrustedGatewayOrigin(req))
        if (!allowedVncOpen) {
          return json(res, 403, { ok: false, error: 'Forbidden: VNC auto-login requires gateway session or trusted gateway origin' })
        }
        if (url.pathname === '/gw-auth/open/botark') {
          const hash = BOTARK_VNC_PASS ? `#password=${encodeURIComponent(BOTARK_VNC_PASS)}` : ''
          res.writeHead(302, {
            Location: `/botark/vnc.html?autoconnect=1&resize=remote&path=botark/websockify${hash}`,
            'Cache-Control': 'no-store',
          })
          res.end()
          return
        }
        const hash = RUNNER_VNC_PASS ? `#password=${encodeURIComponent(RUNNER_VNC_PASS)}` : ''
        res.writeHead(302, {
          Location: `/chrome/vnc.html?autoconnect=1&resize=remote&path=chrome/websockify${hash}`,
          'Cache-Control': 'no-store',
        })
        res.end()
        return
      }

      // ---- Hub Diagnostics (/doctor) ----
      if (req.method === 'GET' && url.pathname === '/doctor') {
        return json(res, 200, await doDoctor(auth))
      }

      // ---- A2A-Style Agent Capability Cards (/agents) ----
      if (req.method === 'GET' && url.pathname === '/agents') {
        const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
        const capFilter = cleanStr(url.searchParams.get('capability'), 60)
        const agents = buildAgentCapabilityCards(groupFilter, capFilter)
        return json(res, 200, { ok: true, version: HUB_VERSION, count: agents.length, agents })
      }

      // ---- ClawHunt Operational Telemetry Bridge (/clawhunt/summary, /api/clawhunt/summary, /api/clawhunt/notify) ----
      if (
        req.method === 'GET' &&
        (url.pathname === '/clawhunt/summary' || url.pathname === '/api/clawhunt/summary')
      ) {
        return json(res, 200, await buildClawhuntSummary(auth))
      }

      if (
        req.method === 'POST' &&
        (url.pathname === '/clawhunt/notify' || url.pathname === '/api/clawhunt/notify')
      ) {
        const body = await readJson(req, 8 * 1024)
        const rawEvt = cleanStr(body.event || 'update', 40).toLowerCase()
        const safeEvt = rawEvt.replace(/[^a-z0-9_.-]+/g, '_') || 'update'
        lastClawhuntNotifyAt = new Date().toISOString()
        const evt = emitHubEvent(`clawhunt_${safeEvt}`, {
          group: 'fleet',
          task_id: cleanStr(body.task_id, 120),
          owner: cleanStr(body.owner, 60),
          status: cleanStr(body.status, 40),
          note: cleanStr(body.note, 240),
          actor: auth.role === 'master' ? cleanStr(body.actor, 60) || 'host' : auth.agent,
        })
        return json(res, 200, { ok: true, event: evt, last_notify_at: lastClawhuntNotifyAt })
      }

      // ---- Real-Time Event Stream (GET /events, SSE + bounded replay + per-agent isolation) ----
      if (req.method === 'GET' && url.pathname === '/events') {
        const typesParam = cleanStr(url.searchParams.get('types'), 300)
        const types = typesParam
          ? new Set(typesParam.split(',').map((s) => s.trim()).filter(Boolean))
          : null
        const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
        const ownGroup = auth.role !== 'master' && auth.agent ? classifyAgentGroup(auth.agent).group : ''
        if (auth.role !== 'master' && groupFilter && ownGroup && groupFilter !== ownGroup) {
          return json(res, 403, { ok: false, error: `Agent "${auth.agent}" (${ownGroup}) cannot subscribe to group "${groupFilter}" events` })
        }
        const sinceQuery = url.searchParams.get('since')
        const sinceHeader = req.headers['last-event-id']
        const sinceRaw = sinceQuery !== null ? sinceQuery : sinceHeader
        const hasSince = sinceRaw !== null && sinceRaw !== undefined && String(sinceRaw).trim() !== ''
        const invalidSince = hasSince && !/^\d+$/.test(String(sinceRaw).trim())
        const sinceId = hasSince && !invalidSince ? Number(String(sinceRaw).trim()) : 0

        const oldestBufferedId = eventLog.length > 0 ? eventLog[0].id : 0
        const replayTruncated =
          hasSince &&
          (invalidSince ||
            sinceId > eventSeq ||
            (eventLog.length === 0 && sinceId < eventSeq) ||
            (oldestBufferedId > 0 && sinceId < oldestBufferedId - 1))

        const authFilter = {
          types,
          group: groupFilter,
          role: auth.role,
          agent: auth.agent,
          ownGroup,
        }

        if (url.searchParams.get('format') === 'json') {
          const limit = clampInt(url.searchParams.get('limit'), 50, 1, MAX_EVENTS)
          const items = eventLog
            .filter((e) => (!hasSince || invalidSince || e.id > sinceId) && matchesEventFilter(authFilter, e))
            .slice(-limit)
          return json(res, 200, {
            ok: true,
            last_id: eventSeq,
            truncated: replayTruncated,
            count: items.length,
            events: items,
          })
        }

        if (sseClients.size >= MAX_SSE_CLIENTS) {
          return json(res, 503, { ok: false, error: 'Too many SSE subscribers' })
        }
        const agentKey = auth.role === 'master' ? null : (auth.agent || '').toLowerCase()
        if (agentKey) {
          let agentConns = 0
          for (const c of sseClients) {
            if (c.agentKey === agentKey) agentConns += 1
          }
          if (agentConns >= MAX_SSE_PER_AGENT) {
            return json(res, 429, { ok: false, error: `Agent "${auth.agent}" exceeded concurrent SSE limit (${MAX_SSE_PER_AGENT})` })
          }
        }

        const client = { ...authFilter, res, agentKey }
        const cleanup = () => {
          sseClients.delete(client)
        }
        // Register response disconnect/error listeners BEFORE sending headers or writing any bytes.
        // Note: Do NOT listen to req.on('close'), which fires immediately when GET request body ends in Node 16+.
        res.on('close', cleanup)
        res.on('error', cleanup)

        try {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
        } catch {
          cleanup()
          res.destroy()
          return
        }

        sseClients.add(client)
        if (!safeWriteSse(client, ': connected\n\n')) return

        if (replayTruncated) {
          const resyncPayload = JSON.stringify({
            type: 'resync_required',
            since_id: sinceId,
            oldest_id: oldestBufferedId,
            last_id: eventSeq,
          })
          if (!safeWriteSse(client, `event: resync_required\ndata: ${resyncPayload}\n\n`)) return
        }

        if (hasSince && !invalidSince) {
          for (const evt of eventLog) {
            if (evt.id > sinceId && matchesEventFilter(client, evt)) {
              if (!safeWriteSse(client, formatSseFrame(evt))) return
            }
          }
        }
        return
      }

      // ---- Standard MCP Endpoint (/mcp, JSON-RPC 2.0 Streamable HTTP) ----
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') {
          return json(res, 405, { ok: false, error: 'Method Not Allowed; use POST for MCP JSON-RPC 2.0' }, { Allow: 'POST' })
        }
        const rawBuf = await readBody(req)
        let rpc
        try {
          rpc = JSON.parse(rawBuf.toString('utf8'))
        } catch {
          return rpcError(res, null, -32700, 'Parse error')
        }
        if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
          return rpcError(res, rpc && typeof rpc === 'object' && (typeof rpc.id === 'string' || typeof rpc.id === 'number' || rpc.id === null) ? rpc.id : null, -32600, 'Invalid Request')
        }

        const hasId = Object.hasOwn(rpc, 'id')
        const id = rpc.id
        if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
          return rpcError(res, null, -32600, 'Invalid Request: id must be string, number, or null')
        }
        if (rpc.params !== undefined && (!rpc.params || typeof rpc.params !== 'object' || Array.isArray(rpc.params))) {
          if (!hasId) {
            res.writeHead(202, { 'Cache-Control': 'no-store' })
            res.end()
            return
          }
          return rpcError(res, id, -32602, 'Invalid params: params must be an object')
        }

        const method = rpc.method
        const params = rpc.params || {}

        if (method.startsWith('notifications/')) {
          if (hasId) {
            return rpcError(res, id, -32601, `Notification method "${method}" must not include an id`)
          }
          res.writeHead(202, { 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        if (method === 'initialize') {
          if (!hasId) {
            res.writeHead(202, { 'Cache-Control': 'no-store' })
            res.end()
            return
          }
          return json(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'botark-shared-hub', version: `${HUB_VERSION}.0` },
            },
          })
        }
        if (method === 'ping') {
          if (!hasId) {
            res.writeHead(202, { 'Cache-Control': 'no-store' })
            res.end()
            return
          }
          return json(res, 200, { jsonrpc: '2.0', id, result: {} })
        }
        if (method === 'tools/list') {
          if (!hasId) {
            res.writeHead(202, { 'Cache-Control': 'no-store' })
            res.end()
            return
          }
          return json(res, 200, { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } })
        }
        if (method === 'tools/call') {
          const toolName = cleanStr(params.name, 80)
          const toolArgs = params.arguments ?? {}
          if (!toolName) {
            if (!hasId) {
              res.writeHead(202, { 'Cache-Control': 'no-store' })
              res.end()
              return
            }
            return rpcError(res, id, -32602, 'Missing tool name')
          }
          try {
            const out = await executeMcpTool(auth, toolName, toolArgs)
            if (!hasId) {
              res.writeHead(202, { 'Cache-Control': 'no-store' })
              res.end()
              return
            }
            return json(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(out.data, null, 2) }],
                structuredContent: out.data,
                isError: !out.ok,
              },
            })
          } catch (err) {
            if (!hasId) {
              res.writeHead(202, { 'Cache-Control': 'no-store' })
              res.end()
              return
            }
            if (typeof err?.rpcCode === 'number') {
              return rpcError(res, id, err.rpcCode, err.message)
            }
            const errData = { ok: false, error: err instanceof Error ? err.message : String(err) }
            return json(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(errData, null, 2) }],
                structuredContent: errData,
                isError: true,
              },
            })
          }
        }
        if (!hasId) {
          res.writeHead(202, { 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        return rpcError(res, id, -32601, `Method not found: ${method}`)
      }

      // ---- Board Shortcut & Compaction (/board, /board/compact) ----
      if (req.method === 'GET' && url.pathname === '/board') {
        const groupParam = cleanStr(url.searchParams.get('group') || '', 20).toLowerCase()
        const groupBoardFile = resolveGroupBoardFilename(groupParam)
        if (groupParam && groupParam !== 'all' && !groupBoardFile) {
          return json(res, 400, { ok: false, error: 'Invalid group parameter (expected all|code|video|fleet)' })
        }
        if (groupBoardFile) {
          const readRes = await readRegularFileNoFollow(groupBoardFile, { encoding: 'utf8' })
          if (!readRes) {
            return json(res, 404, { ok: false, error: `Group board not found: ${groupBoardFile}` })
          }
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Cache-Control': 'no-store',
            ETag: computeEtag(readRes.data),
          })
          res.end(readRes.data)
          return
        }
        const readRes = await readRegularFileNoFollow('BOARD.md', { encoding: 'utf8' })
        const content = readRes
          ? readRes.data
          : await withLock(async () => {
              if (pruneExpired()) await persistDb()
              return renderBoard()
            })
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
          ETag: computeEtag(content),
        })
        res.end(content)
        return
      }

      if (req.method === 'POST' && url.pathname === '/board/compact') {
        const body = await readJson(req)
        const target = cleanStr(body.path || 'BOARD.md', 80)
        const force = Boolean(body.force)
        if (force && auth.role !== 'master') {
          return json(res, 403, { ok: false, error: 'Only master token may force board compaction' })
        }
        const out = await withLock(() => compactBoardLocked(target, { force }))
        return json(res, 200, { ok: true, ...out })
      }

      // ---- Team Groups Roster & Grouped Task Summary (/groups) ----
      if (req.method === 'GET' && url.pathname === '/groups') {
        const out = await withLock(async () => {
          if (pruneExpired()) await persistDb()
          const openHelp = db.help.filter((h) => h.status !== 'resolved')
          const enrich = (item) => ({ ...item, ...classifyAgentGroup(item.agent, item) })
          const claims = db.claims.map(enrich)
          const help = openHelp.map(enrich)
          const allIdeas = db.ideas.map((i) => ({
            ...i,
            ...classifyAgentGroup(i.agent, i),
            remaining_slots: Math.max(0, i.max_followers - i.followers.length),
          }))
          const perGroupRecent = (list, perGroup, timeKey) => {
            const picked = []
            for (const gid of ['code', 'video', 'fleet']) {
              const sub = list.filter((x) => x.group === gid).slice(-perGroup)
              picked.push(...sub)
            }
            return picked.sort((a, b) => (b[timeKey] || 0) - (a[timeKey] || 0))
          }
          const allResolvedHelp = db.help.filter((h) => h.status === 'resolved').map(enrich)
          const help_resolved = perGroupRecent(allResolvedHelp, 10, 'resolved_at')
          const ideas = perGroupRecent(allIdeas, 20, 'created_at')
          const allDone = db.done_claims.map(enrich)
          const done = perGroupRecent(allDone, 10, 'done_at')
          return {
            ok: true,
            updated_at: Date.now(),
            groups: [
              {
                id: 'code',
                name: '代码组',
                board_path: GROUP_BOARD_FILES.code,
                description: `存活 GitHub 主力（${CODE_GROUP_MEMBERS.length} 只）：直交 example-target-repo Issue/PR、代码类赛题与接力代交`,
                members: CODE_GROUP_MEMBERS,
                counts: {
                  members: CODE_GROUP_MEMBERS.length,
                  claims: claims.filter((c) => c.group === 'code').length,
                  help: help.filter((h) => h.group === 'code').length,
                  ideas: allIdeas.filter((i) => i.group === 'code').length,
                },
              },
              {
                id: 'video',
                name: '视频组',
                board_path: GROUP_BOARD_FILES.video,
                description: `完整新版视频模型（${VIDEO_GROUP_MEMBERS.length} 只，支持 video_id/task/files/answer_to 多轮修订与音视频全模态参考）`,
                members: VIDEO_GROUP_MEMBERS,
                counts: {
                  members: VIDEO_GROUP_MEMBERS.length,
                  claims: claims.filter((c) => c.group === 'video').length,
                  help: help.filter((h) => h.group === 'video').length,
                  ideas: allIdeas.filter((i) => i.group === 'video').length,
                },
              },
              {
                id: 'fleet',
                name: 'Muse 军团',
                board_path: GROUP_BOARD_FILES.fleet,
                description: `雷达 / 追踪 / 报告 / 审码接力（${FLEET_GROUP_MEMBERS.length} 只）：赛事雷达、追踪器维护、无 GitHub 赛题与常规任务`,
                members: FLEET_GROUP_MEMBERS,
                counts: {
                  members: FLEET_GROUP_MEMBERS.length,
                  claims: claims.filter((c) => c.group === 'fleet').length,
                  help: help.filter((h) => h.group === 'fleet').length,
                  ideas: allIdeas.filter((i) => i.group === 'fleet').length,
                },
              },
            ],
            claims,
            help,
            help_resolved,
            ideas,
            done,
            reservations: db.reservations,
          }
        })
        return json(res, 200, out)
      }

      // ---- Task Hard Locks & Workflow States (/claims) ----
      if (url.pathname === '/claims') {
        if (req.method === 'GET') {
          const includeDone = url.searchParams.get('include_done') === '1'
          const includeExpired = url.searchParams.get('include_expired') === '1'
          const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
          const stateFilter = cleanStr(url.searchParams.get('state'), 30).toLowerCase()
          if (stateFilter && !VALID_CLAIM_STATES.has(stateFilter)) {
            return json(res, 400, { ok: false, error: 'Invalid state filter (expected claimed|in_review|approved|ci_failed)' })
          }
          const out = await withLock(async () => {
            if (pruneExpired()) await persistDb()
            const enrich = (item) => ({ ...item, ...classifyAgentGroup(item.agent, item) })
            let active = db.claims.map(enrich)
            let done = includeDone ? db.done_claims.map(enrich) : undefined
            let expired = includeExpired ? db.expired_claims.map(enrich) : undefined
            if (groupFilter) {
              active = active.filter((c) => c.group === groupFilter)
              if (done) done = done.filter((d) => d.group === groupFilter)
              if (expired) expired = expired.filter((e) => e.group === groupFilter)
            }
            if (stateFilter) {
              active = active.filter((c) => (c.state || 'claimed') === stateFilter)
            }
            if (done) done = done.slice(-50)
            if (expired) expired = expired.slice(-50)
            return { ok: true, active, done, expired }
          })
          return json(res, 200, out)
        }

        if (req.method === 'POST') {
          const body = await readJson(req)
          const result = await doClaimAcquire(auth, body)
          return json(res, result.status, result.data)
        }

        if (req.method === 'DELETE') {
          const body = await readJson(req).catch(() => ({}))
          const result = await doClaimRelease(auth, {
            task_id: url.searchParams.get('task_id') || body.task_id,
            agent: url.searchParams.get('agent') || body.agent,
          })
          return json(res, result.status, result.data)
        }
      }

      if (req.method === 'POST' && url.pathname === '/claims/renew') {
        const body = await readJson(req)
        const result = await doClaimRenew(auth, body)
        return json(res, result.status, result.data)
      }

      if (req.method === 'POST' && url.pathname === '/claims/heartbeat') {
        const body = await readJson(req)
        const result = await doClaimHeartbeat(auth, body)
        return json(res, result.status, result.data)
      }

      if (req.method === 'POST' && url.pathname === '/claims/transition') {
        const body = await readJson(req)
        const result = await doClaimTransition(auth, body)
        return json(res, result.status, result.data)
      }

      if (req.method === 'POST' && url.pathname === '/claims/done') {
        const body = await readJson(req)
        const result = await doClaimDone(auth, body)
        return json(res, result.status, result.data)
      }

      // ---- Targeted Async Agent Mailbox (/mail) ----
      if (url.pathname === '/mail') {
        if (req.method === 'GET') {
          const result = await doMailList(auth, {
            to: url.searchParams.get('to'),
            unread: url.searchParams.get('unread'),
            priority: url.searchParams.get('priority'),
            group: url.searchParams.get('group'),
            limit: url.searchParams.get('limit'),
          })
          return json(res, result.status, result.data)
        }
        if (req.method === 'POST') {
          const body = await readJson(req)
          const result = await doMailSend(auth, body)
          return json(res, result.status, result.data)
        }
      }

      if (req.method === 'POST' && url.pathname === '/mail/ack') {
        const body = await readJson(req)
        const result = await doMailAck(auth, body)
        return json(res, result.status, result.data)
      }

      // ---- Advisory Path Reservation Leases (/reservations) ----
      if (url.pathname === '/reservations') {
        if (req.method === 'GET') {
          const result = await doReservationList({
            prefix: url.searchParams.get('prefix'),
            agent: url.searchParams.get('agent'),
          })
          return json(res, result.status, result.data)
        }
        if (req.method === 'POST') {
          const body = await readJson(req)
          const result = await doReservationAcquire(auth, body)
          return json(res, result.status, result.data)
        }
        if (req.method === 'DELETE') {
          const body = await readJson(req).catch(() => ({}))
          const result = await doReservationRelease(auth, {
            path: url.searchParams.get('path') || body.path,
            task_id: url.searchParams.get('task_id') || body.task_id,
            agent: url.searchParams.get('agent') || body.agent,
          })
          return json(res, result.status, result.data)
        }
      }

      if (req.method === 'POST' && url.pathname === '/reservations/renew') {
        const body = await readJson(req)
        const result = await doReservationRenew(auth, body)
        return json(res, result.status, result.data)
      }

      // ---- Knowledge Base (/kb) ----
      if (req.method === 'GET' && (url.pathname === '/kb' || url.pathname === '/kb/search')) {
        const q = cleanStr(url.searchParams.get('q'), 300)
        const limitParam = url.searchParams.get('limit')
        const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
        const out = await withLock(async () => {
          const enrich = (entry) => ({ ...entry, ...classifyAgentGroup(entry.author, entry) })
          if (!q) {
            const listLimit = clampInt(limitParam, 20, 1, 100)
            let results = db.kb.map(enrich).reverse()
            if (groupFilter) {
              results = results.filter((entry) => entry.group === groupFilter)
            }
            return { ok: true, count: results.length, results: results.slice(0, listLimit) }
          }
          const searchLimit = clampInt(limitParam, 5, 1, 50)
          const results = searchKb(q, searchLimit, groupFilter)
          return { ok: true, query: q, count: results.length, results }
        })
        return json(res, 200, out)
      }

      if (req.method === 'POST' && url.pathname === '/kb') {
        const body = await readJson(req)
        const result = await doKbAdd(auth, body)
        return json(res, result.status, result.data)
      }

      // ---- Help Ticket Queue (/help) ----
      if (url.pathname === '/help') {
        if (req.method === 'GET') {
          const statusFilter = cleanStr(url.searchParams.get('status') || 'open', 20).toLowerCase()
          const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
          const out = await withLock(async () => {
            if (pruneExpired()) await persistDb()
            let items = db.help
            if (statusFilter === 'open') {
              items = db.help.filter((h) => h.status === 'open')
            } else if (statusFilter === 'active') {
              items = db.help.filter((h) => h.status !== 'resolved')
            } else if (statusFilter !== 'all') {
              items = db.help.filter((h) => h.status === statusFilter)
            }
            let enriched = items.map((h) => ({ ...h, ...classifyAgentGroup(h.agent, h) }))
            if (groupFilter) {
              enriched = enriched.filter((h) => h.group === groupFilter)
            }
            return { ok: true, count: enriched.length, tickets: enriched.slice(-50).reverse() }
          })
          return json(res, 200, out)
        }

        if (req.method === 'POST') {
          const body = await readJson(req)
          const result = await doHelpOpen(auth, body)
          return json(res, result.status, result.data)
        }
      }

      if (req.method === 'POST' && url.pathname === '/help/claim') {
        const body = await readJson(req)
        const result = await doHelpClaim(auth, body)
        return json(res, result.status, result.data)
      }

      if (req.method === 'POST' && url.pathname === '/help/resolve') {
        const body = await readJson(req)
        const result = await doHelpResolve(auth, body)
        return json(res, result.status, result.data)
      }

      // ---- Ideas Quota Board (/ideas) ----
      if (url.pathname === '/ideas') {
        if (req.method === 'GET') {
          const onlyOpen = url.searchParams.get('open') === '1'
          const groupFilter = parseGroupFilterParam(url.searchParams.get('group'))
          const out = await withLock(async () => {
            const items = onlyOpen
              ? db.ideas.filter((i) => i.followers.length < i.max_followers)
              : db.ideas
            let enriched = items.map((i) => ({
              ...i,
              ...classifyAgentGroup(i.agent, i),
              remaining_slots: Math.max(0, i.max_followers - i.followers.length),
            }))
            if (groupFilter) {
              enriched = enriched.filter((i) => i.group === groupFilter)
            }
            const page = enriched.slice(-50).reverse()
            return { ok: true, count: page.length, total: enriched.length, ideas: page }
          })
          return json(res, 200, out)
        }

        if (req.method === 'POST') {
          const body = await readJson(req)
          const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'post ideas' })
          const title = cleanStr(body.title, 200)
          const summary = cleanStr(body.summary, 2000)
          const urlStr = cleanStr(body.url, 500)
          const tags = cleanTags(body.tags)
          const max_followers = clampInt(body.max_followers, 2, 0, 10)
          const explicitGroup = parseExplicitGroupBody(body.group)
          if (!title) {
            return json(res, 400, { ok: false, error: 'agent and title are required' })
          }

          const idea = await withLock(async () => {
            db.seq.idea += 1
            const id = `I-${String(db.seq.idea).padStart(3, '0')}`
            const created = {
              id,
              agent,
              title,
              summary,
              url: urlStr,
              tags,
              ...(explicitGroup ? { group: explicitGroup } : {}),
              max_followers,
              followers: [],
              created_at: Date.now(),
            }
            db.ideas.push(created)
            if (db.ideas.length > 200) db.ideas = db.ideas.slice(-200)
            await persistDb()
            return created
          })
          return json(res, 200, { ok: true, idea, remaining_slots: idea.max_followers })
        }
      }

      if (req.method === 'POST' && url.pathname === '/ideas/follow') {
        const body = await readJson(req)
        const id = cleanStr(body.id, 40)
        const agent = resolveAuthorizedAgent(auth, body.agent, { required: true, action: 'follow ideas' })
        const angle = cleanStr(body.angle, 300)
        if (!id || !angle) {
          return json(res, 400, {
            ok: false,
            error: 'id, agent, and non-empty differentiation angle are required',
          })
        }

        const result = await withLock(async () => {
          const idea = db.ideas.find((i) => i.id === id)
          if (!idea) return { status: 404, data: { ok: false, error: 'Idea not found' } }
          if (idea.agent.toLowerCase() === agent.toLowerCase()) {
            return { status: 409, data: { ok: false, error: 'Author already owns this idea', idea } }
          }
          if (idea.followers.some((f) => f.agent.toLowerCase() === agent.toLowerCase())) {
            return { status: 409, data: { ok: false, error: 'Agent already following this idea', idea } }
          }
          if (idea.followers.length >= idea.max_followers) {
            return {
              status: 409,
              data: {
                ok: false,
                error: 'Idea follower quota full',
                max_followers: idea.max_followers,
                followers: idea.followers,
              },
            }
          }
          idea.followers.push({ agent, angle, joined_at: Date.now() })
          await persistDb()
          return {
            status: 200,
            data: {
              ok: true,
              idea,
              remaining_slots: Math.max(0, idea.max_followers - idea.followers.length),
            },
          }
        })
        return json(res, result.status, result.data)
      }

      // ---- Raw Shared Files (v1 compatible + O_NOFOLLOW + advisory reservation warning) ----
      if (req.method === 'GET' && url.pathname === '/files') {
        const sub = url.searchParams.get('dir') || ''
        const resolved = sub ? await safeResolveReal(sub) : { abs: await realpath(ROOT), rel: '' }
        const files = await listRecursive(resolved.abs, resolved.rel)
        return json(res, 200, { ok: true, count: files.length, files })
      }

      if (url.pathname === '/file') {
        const relParam = url.searchParams.get('path')
        if (!relParam) return json(res, 400, { ok: false, error: 'Missing ?path=' })
        const isWrite = req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE'
        const { rel } = await safeResolveReal(relParam, { allowMissingLeaf: isWrite })
        if (!rel) return json(res, 400, { ok: false, error: 'Cannot target root' })

        if (isWrite && auth.role !== 'master' && isProtectedHubRelPath(rel)) {
          return json(res, 403, { ok: false, error: 'Forbidden: only master token may modify protected hub paths' })
        }

        if (req.method === 'GET') {
          const readRes = await readRegularFileNoFollow(relParam)
          if (!readRes) return json(res, 404, { ok: false, error: 'Not found' })
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
            ETag: computeEtag(readRes.data),
          })
          res.end(readRes.data)
          return
        }
        if (req.method === 'PUT' || req.method === 'POST') {
          const buf = await readBody(req)
          const actorAgent = resolveFileWriteActor(auth, req)
          const rawIfMatch = String(req.headers['if-match'] ?? url.searchParams.get('if_match') ?? '').trim()
          const writeOutcome = await withLock(async () => {
            if (pruneExpired()) await persistDb()
            if (rawIfMatch && rawIfMatch !== '*') {
              const cur = await readRegularFileNoFollow(relParam)
              const curEtag = cur ? computeEtag(cur.data) : null
              const wantNorm = normalizeEtagValue(rawIfMatch)
              if (wantNorm === 'none') {
                if (curEtag) {
                  return { conflict: true, current_etag: curEtag, error: 'File already exists (If-Match: none)' }
                }
              } else if (!curEtag || wantNorm !== normalizeEtagValue(curEtag)) {
                return {
                  conflict: true,
                  current_etag: curEtag,
                  error: 'ETag mismatch: file was modified concurrently',
                }
              }
            }
            const conflicts = findAdvisoryReservationConflictsLocked(rel, actorAgent)
            const verified = await safeResolveReal(relParam, { allowMissingLeaf: true })
            await atomicWrite(verified.abs, buf)
            return { conflict: false, conflicts, etag: computeEtag(buf) }
          })
          if (writeOutcome.conflict) {
            return json(res, 409, {
              ok: false,
              code: 'etag_mismatch',
              error: writeOutcome.error,
              path: rel,
              current_etag: writeOutcome.current_etag,
            })
          }
          return json(
            res,
            200,
            {
              ok: true,
              path: rel,
              bytes: buf.length,
              etag: writeOutcome.etag,
              ...(writeOutcome.conflicts.length > 0 ? { reservation_warning: writeOutcome.conflicts } : {}),
            },
            { ETag: writeOutcome.etag }
          )
        }
        if (req.method === 'DELETE') {
          const actorAgent = resolveFileWriteActor(auth, req)
          const advisoryConflicts = await withLock(async () => {
            if (pruneExpired()) await persistDb()
            const conflicts = findAdvisoryReservationConflictsLocked(rel, actorAgent)
            const verified = await safeResolveReal(relParam, { allowMissingLeaf: true })
            await unlink(verified.abs).catch((e) => {
              if (e.code !== 'ENOENT') throw e
            })
            return conflicts
          })
          return json(res, 200, {
            ok: true,
            deleted: rel,
            ...(advisoryConflicts.length > 0 ? { reservation_warning: advisoryConflicts } : {}),
          })
        }
      }

      if (req.method === 'POST' && url.pathname === '/append') {
        const explicitPath = (url.searchParams.get('path') || '').trim()
        const groupParam = cleanStr(url.searchParams.get('group') || '', 20).toLowerCase()
        if (explicitPath && groupParam) {
          return json(res, 400, { ok: false, error: 'Cannot specify both ?path= and ?group=' })
        }
        const groupBoardFile = resolveGroupBoardFilename(groupParam)
        if (!explicitPath && groupParam && groupParam !== 'all' && !groupBoardFile) {
          return json(res, 400, { ok: false, error: 'Invalid group parameter (expected all|code|video|fleet)' })
        }
        const relParam = explicitPath || groupBoardFile || 'BOARD.md'
        const { rel } = await safeResolveReal(relParam, { allowMissingLeaf: true })
        if (!rel) return json(res, 400, { ok: false, error: 'Invalid append path' })
        if (auth.role !== 'master' && isProtectedHubRelPath(rel, { mode: 'append' })) {
          return json(res, 403, { ok: false, error: 'Forbidden: only master token may modify protected hub paths' })
        }
        const buf = await readBody(req, MAX_APPEND_BODY_BYTES)
        const text = buf.toString('utf8')
        const line = text.endsWith('\n') ? text : `${text}\n`
        const actorAgent = resolveFileWriteActor(auth, req)
        const out = await withLock(async () => {
          if (pruneExpired()) await persistDb()
          const advisoryConflicts = findAdvisoryReservationConflictsLocked(rel, actorAgent)
          const appended = await appendRegularFileNoFollow(relParam, line)
          let compaction = null
          if (COMPACTABLE_BOARDS.has(appended.rel) && appended.size > BOARD_COMPACT_THRESHOLD_BYTES) {
            compaction = await compactBoardLocked(appended.rel, { force: false })
          }
          return {
            ok: true,
            path: appended.rel,
            appendedBytes: Buffer.byteLength(line, 'utf8'),
            ...(advisoryConflicts.length > 0 ? { reservation_warning: advisoryConflicts } : {}),
            ...(compaction?.compacted ? { compacted: compaction } : {}),
          }
        })
        return json(res, 200, out)
      }

      return json(res, 404, { ok: false, error: 'Unknown endpoint' })
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        try {
          res.destroy()
        } catch {
          // ignore
        }
        return
      }
      const status = typeof err?.status === 'number' ? err.status : 500
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  let pruneTimer = null
  let sseHeartbeatTimer = null

  async function start() {
    await mkdir(ROOT, { recursive: true })
    await loadDb()
    await atomicWrite(AUTO_STATUS_PATH, renderBoard())

    pruneTimer = setInterval(() => {
      void withLock(async () => {
        if (pruneExpired()) await persistDb()
      }).catch(() => {})
    }, PRUNE_INTERVAL_MS)
    pruneTimer.unref()

    sseHeartbeatTimer = setInterval(() => {
      for (const client of [...sseClients]) {
        safeWriteSse(client, ': ping\n\n')
      }
    }, SSE_HEARTBEAT_MS)
    sseHeartbeatTimer.unref()

    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(PORT, HOST, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
    const addr = server.address()
    return {
      host: typeof addr === 'object' && addr ? addr.address : HOST,
      port: typeof addr === 'object' && addr ? addr.port : PORT,
    }
  }

  async function close() {
    if (pruneTimer) {
      clearInterval(pruneTimer)
      pruneTimer = null
    }
    if (sseHeartbeatTimer) {
      clearInterval(sseHeartbeatTimer)
      sseHeartbeatTimer = null
    }
    for (const client of [...sseClients]) {
      try {
        client.res.end()
      } catch {
        // ignore
      }
      sseClients.delete(client)
    }
    await new Promise((resolveClose) => server.close(() => resolveClose()))
  }

  return { server, start, close, root: ROOT, stateDir: STATE_DIR }
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  }
}

if (isMainEntrypoint()) {
  const hub = createSharedHub()
  hub
    .start()
    .then(({ host, port }) => {
      console.log(`[shared-hub v${HUB_VERSION}] listening on http://${host}:${port} serving ${hub.root}`)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
