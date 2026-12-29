import type { ChatMessage, ChatToolCall } from '@/types'
import { classifyGroupKindByName, type TeamGroupKind } from './groupPolicy'

const AUTO_PILOT_TURN_PREFIXES = ['[自动托管]', '[自动巡检]', '[自动纠偏]'] as const

function isAutoPilotTurnMessage(text: string): boolean {
  const trimmed = (text || '').trim()
  return AUTO_PILOT_TURN_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

/** Deterministic 32-bit FNV-1a hash formatted as 8-char lowercase hex. */
export function fnv1a32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Strip volatile tokens (timestamps, hex hashes, line numbers, percentages, numbers,
 * and `[STATUS:*]` protocol tags) to extract a stable prose stem for loop detection.
 */
export function normalizeActionProseStem(text: string): string {
  return (text || '')
    .replace(/\[STATUS:[^\]]*\]/gi, ' ')
    .replace(
      /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi,
      ' '
    )
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|cst|gmt))?\b/gi, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\b0x[0-9a-f]+\b/gi, ' ')
    .replace(
      /\b(?=[0-9a-f]{7,64}\b)(?:(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,64}|[0-9a-f]{12,64})\b/gi,
      ' '
    )
    .replace(/(?:line|ln|col|column)\s*[:#]?\s*\d+(?:[:,-]\d+)*/gi, ' ')
    .replace(/:\d+(?::\d+)?\b/g, ' ')
    .replace(/\bL\d+(?:-L?\d+)?\b/g, ' ')
    .replace(/第\s*\d+\s*行/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*%/g, ' ')
    .replace(/\d+(?:\.\d+)?/g, ' ')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 240)
}

function normalizeRawProse(turnMessages: readonly ChatMessage[]): string {
  return turnMessages
    .map((m) =>
      (m.text || '')
        .replace(/\[STATUS:[^\]]*\]/gi, ' ')
        .replace(
          /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi,
          ' '
        )
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|cst|gmt))?\b/gi, ' ')
    )
    .join('\n')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 400)
}

const NEGATED_PROGRESS_RE =
  /(?:未|没|没有|无法|未能|不能|拒绝|跳过|禁止|尝试|准备|打算|计划|拟|待|即将|想要|试着|failed\s+to|could\s+not|unable\s+to|cannot|not\s+yet)\s*(?:成功|顺利)?\s*(?:提交|合并|推送|写入|更新|追加|保存|生成|发布|部署|commit|push|merge|submit|write|update|append|save|create)/i

const FAILED_PROGRESS_RE =
  /(?:提交|合并|推送|写入|更新|追加|保存|渲染|发布|部署|commit|push|merge|submission|submit)\s*(?:失败|报错|出错|异常|被拒|未通过|failed|error|rejected)/i

const CONCRETE_PROGRESS_CLAUSE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bcommit\s+[`"']?[a-f0-9]{7,40}[`"']?\b/i,
  /\b(?:committed|pushed\s+(?:to|branch|commit)|merged\s+(?:pr|pull|branch|#\d+))\b/i,
  /(?:已提交\s*PR|PR\s*#\d+\s*(?:已创建|已提交|已合并|opened|created|merged)|已合并\s*PR|已推送至|已\s*commit)/i,
  /\bsubmission\s+(?:id\s*[:=]?\s*)?[`"']?[a-z0-9_-]{6,}[`"']?/i,
  /(?:已提交|提交成功|已交付|已发布|已部署|已建好|定时任务设好了|已生成成片|渲染完成|submitted\s+successfully|successfully\s+submitted)/i,
  /(?:已|已完成|成功|顺利)(?:成功|顺利)?\s*(?:写入|追加|提交|commit|push|保存)/i,
  /(?:已(?:将|把)[^，。\n]{0,16}(?:写入|追加|更新|保存|记录)|已写|已写入|写入了|更新了|已更新|追加了|已追加|记录了|已记录|新建了|已创建|保存了|已保存|wrote|written|updated|appended|saved|created|recorded)\s*[^。\n]{0,32}(?:BOARD(?:-[a-z0-9_-]+)?\.md|kb\/[^\s`"'，。]+|work\/[^\s`"'，。]+|artifacts?\/[^\s`"'，。]+)/i,
  /(?:BOARD(?:-[a-z0-9_-]+)?\.md|kb\/[^\s`"'，。]+)\s*(?:已更新|已写入|已追加|已保存|已新建|updated|written|saved|created)/i
]

const ARTIFACT_WRITE_TOOL_NAME_RE =
  /(?:write|edit|patch|append|commit|push|submit|publish|create_file|fs\.write)/i

const ARTIFACT_TOOL_SUMMARY_RE =
  /(?:BOARD(?:-[a-z0-9_-]+)?\.md|kb\/|work\/|artifacts?\/|\bcommit\b|\bpr\s*#|\bsubmission\b)/i

/**
 * Determine whether a bot turn demonstrates concrete, non-failed progress
 * (commits, submissions, completed writes/appends to KB/BOARD artifacts).
 */
export function hasConcreteTurnProgress(turnMessages: readonly ChatMessage[]): boolean {
  for (const m of turnMessages) {
    const text = m.text || ''
    if (text) {
      const clauses = text.split(/[\n。！？!?；;，,]+/)
      for (const rawClause of clauses) {
        const clause = rawClause.trim()
        if (!clause) continue
        if (NEGATED_PROGRESS_RE.test(clause) || FAILED_PROGRESS_RE.test(clause)) continue
        if (CONCRETE_PROGRESS_CLAUSE_PATTERNS.some((re) => re.test(clause))) {
          return true
        }
      }
    }
    if (m.tools?.length) {
      for (const tool of m.tools) {
        if (
          tool.status === 'completed' &&
          ARTIFACT_WRITE_TOOL_NAME_RE.test(tool.name || '') &&
          tool.summary &&
          ARTIFACT_TOOL_SUMMARY_RE.test(tool.summary)
        ) {
          return true
        }
      }
    }
  }
  return false
}

function normalizeCompletedToolOutcome(tool: ChatToolCall): string {
  const name = (tool.name || '').trim().toLowerCase()
  const toolType = (tool.toolType || '').trim().toLowerCase()
  const summary = (tool.summary || '')
    .replace(
      /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi,
      ''
    )
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|cst|gmt))?\b/gi, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds?)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 160)
  return `${name}|${toolType}|${summary}`
}

export interface TurnActionFingerprint {
  fingerprint: string
  toolKey: string
  completedToolOutcomeKey: string
  erroredToolKey: string
  rawProseKey: string
  hasCompletedTool: boolean
  hasErroredTool: boolean
  hasRunningTool: boolean
  hasConcreteProgress: boolean
  substantive: boolean
}

/**
 * Compute a deterministic FNV-1a action/turn fingerprint combining normalized tool-call
 * names, statuses/errors, message error text, and stripped prose stem.
 */
export function computeTurnActionFingerprint(
  turnMessages: readonly ChatMessage[]
): TurnActionFingerprint {
  const tools = turnMessages.flatMap((m) => m.tools ?? [])
  const toolParts = tools.map((tool) => {
    const name = (tool.name || '').trim().toLowerCase()
    const toolType = (tool.toolType || '').trim().toLowerCase()
    const status = tool.status
    const summaryStem = normalizeActionProseStem(tool.summary || '').slice(0, 80)
    return `${name}${toolType ? `/${toolType}` : ''}:${status}:${summaryStem}`
  })
  const errorParts = turnMessages
    .map((m) => normalizeActionProseStem(m.error || '').slice(0, 80))
    .filter(Boolean)

  const proseStem = normalizeActionProseStem(turnMessages.map((m) => m.text || '').join('\n'))
  const rawProseKey = normalizeRawProse(turnMessages)
  const toolKey = toolParts.join(';')
  const completedTools = tools.filter((t) => t.status === 'completed')
  const erroredTools = tools.filter((t) => t.status === 'errored')
  const completedToolOutcomeKey = completedTools.map(normalizeCompletedToolOutcome).join(';')
  const hasCompletedTool = completedTools.length > 0
  const hasErroredTool = erroredTools.length > 0
  const hasRunningTool = tools.some((t) => t.status === 'running')
  const hasConcreteProgress = hasConcreteTurnProgress(turnMessages)
  const substantive = tools.length > 0 || errorParts.length > 0 || proseStem.length >= 6

  const erroredToolParts = erroredTools.map((tool) => {
    const name = (tool.name || '').trim().toLowerCase()
    const toolType = (tool.toolType || '').trim().toLowerCase()
    const summaryStem = normalizeActionProseStem(tool.summary || '').slice(0, 80)
    return `${name}${toolType ? `/${toolType}` : ''}:errored:${summaryStem}`
  })
  const erroredToolKey =
    hasErroredTool && !hasConcreteProgress
      ? fnv1a32(`errored=[${erroredToolParts.join(';')}]`)
      : ''

  const canonical = `tools=[${toolKey}]|err=[${errorParts.join(';')}]|prose=[${proseStem}]`
  return {
    fingerprint: substantive ? fnv1a32(canonical) : '',
    toolKey,
    completedToolOutcomeKey,
    erroredToolKey,
    rawProseKey,
    hasCompletedTool,
    hasErroredTool,
    hasRunningTool,
    hasConcreteProgress,
    substantive
  }
}

export type ActionHashLoopResult =
  | { tripped: false }
  | {
      tripped: true
      kind: 'repeat' | 'ping_pong'
      fingerprint: string
      reason: string
    }

/**
 * Detect Auto-Pilot-driven turn stagnation or alternating ping-pong loops via deterministic
 * FNV-1a action/turn fingerprints:
 *   (a) 3-in-a-row stagnation (`A -> A -> A`) or identical 3-turn errored-tool loop
 *   (b) 4-turn alternating ping-pong (`A -> B -> A -> B`)
 * Never trips when the latest turn shows concrete progress, when a human message breaks the
 * sequence, or when healthy completed-tool turns advance across distinct prose/outcomes.
 */
export function detectActionHashLoop(messages: readonly ChatMessage[]): ActionHashLoopResult {
  if (messages.length < 3) return { tripped: false }

  const turns: Array<{ role: 'user' | 'bot'; msgs: ChatMessage[] }> = []
  for (const m of messages) {
    const prev = turns[turns.length - 1]
    if (prev && prev.role === m.role) {
      prev.msgs.push(m)
    } else {
      turns.push({ role: m.role, msgs: [m] })
    }
  }

  if (turns.length === 0 || turns[turns.length - 1]!.role !== 'bot') {
    return { tripped: false }
  }

  // Walk backwards collecting up to 4 recent bot turns separated exclusively by Auto-Pilot prompts
  const recentBotTurns: TurnActionFingerprint[] = []
  for (let i = turns.length - 1; i >= 0 && recentBotTurns.length < 4; i--) {
    const turn = turns[i]!
    if (turn.role === 'bot') {
      recentBotTurns.unshift(computeTurnActionFingerprint(turn.msgs))
    } else {
      if (!turn.msgs.every((m) => isAutoPilotTurnMessage(m.text))) {
        break
      }
    }
  }

  if (recentBotTurns.length < 3) return { tripped: false }

  const latest = recentBotTurns[recentBotTurns.length - 1]!
  if (latest.hasRunningTool) return { tripped: false }

  // (a) Check 3-in-a-row stagnation: A -> A -> A
  const lastThree = recentBotTurns.slice(-3)
  const [t0, t1, t2] = lastThree as [
    TurnActionFingerprint,
    TurnActionFingerprint,
    TurnActionFingerprint
  ]
  if (
    t0.substantive &&
    t1.substantive &&
    t2.substantive &&
    t0.fingerprint === t1.fingerprint &&
    t1.fingerprint === t2.fingerprint
  ) {
    if (!t2.hasConcreteProgress) {
      const allHealthyCompletedTools =
        t0.hasCompletedTool &&
        t1.hasCompletedTool &&
        t2.hasCompletedTool &&
        !t0.hasErroredTool &&
        !t1.hasErroredTool &&
        !t2.hasErroredTool

      if (allHealthyCompletedTools) {
        const rawProseIdentical =
          t0.rawProseKey === t1.rawProseKey && t1.rawProseKey === t2.rawProseKey
        const outcomesIdentical =
          t0.completedToolOutcomeKey === t1.completedToolOutcomeKey &&
          t1.completedToolOutcomeKey === t2.completedToolOutcomeKey
        if (rawProseIdentical && outcomesIdentical) {
          return {
            tripped: true,
            kind: 'repeat',
            fingerprint: t2.fingerprint,
            reason: `连续 3 轮动作与输出高度重复（hash:${t2.fingerprint}），疑似原地空转，已暂停自动推进`
          }
        }
      } else {
        const distinctCompletedOutcomes =
          t0.hasCompletedTool &&
          t1.hasCompletedTool &&
          t2.hasCompletedTool &&
          new Set([
            t0.completedToolOutcomeKey,
            t1.completedToolOutcomeKey,
            t2.completedToolOutcomeKey
          ]).size >= 2

        if (!distinctCompletedOutcomes) {
          return {
            tripped: true,
            kind: 'repeat',
            fingerprint: t2.fingerprint,
            reason: `连续 3 轮动作与输出高度重复（hash:${t2.fingerprint}），疑似原地空转，已暂停自动推进`
          }
        }
      }
    }
  }

  // (a2) Secondary errored-tool-only fingerprint: catches paraphrased prose over the exact same
  // failing tool loop for 3 consecutive turns with zero concrete progress.
  if (
    t0.erroredToolKey &&
    t0.erroredToolKey === t1.erroredToolKey &&
    t1.erroredToolKey === t2.erroredToolKey &&
    !t2.hasConcreteProgress
  ) {
    return {
      tripped: true,
      kind: 'repeat',
      fingerprint: t2.erroredToolKey,
      reason: `连续 3 轮触发相同失败工具调用（hash:${t2.erroredToolKey}），疑似原地空转，已暂停自动推进`
    }
  }

  // (b) Check 4-turn alternating ping-pong: A -> B -> A -> B
  if (recentBotTurns.length === 4) {
    const [a1, b1, a2, b2] = recentBotTurns as [
      TurnActionFingerprint,
      TurnActionFingerprint,
      TurnActionFingerprint,
      TurnActionFingerprint
    ]
    if (
      a1.substantive &&
      b1.substantive &&
      a2.substantive &&
      b2.substantive &&
      a1.fingerprint === a2.fingerprint &&
      b1.fingerprint === b2.fingerprint &&
      a1.fingerprint !== b1.fingerprint
    ) {
      if (!b2.hasConcreteProgress) {
        const allHealthyCompletedTools =
          a1.hasCompletedTool &&
          b1.hasCompletedTool &&
          a2.hasCompletedTool &&
          b2.hasCompletedTool &&
          !a1.hasErroredTool &&
          !b1.hasErroredTool &&
          !a2.hasErroredTool &&
          !b2.hasErroredTool

        const distinctCompletedCycle =
          (a2.hasCompletedTool &&
            a1.hasCompletedTool &&
            a2.completedToolOutcomeKey !== a1.completedToolOutcomeKey) ||
          (b2.hasCompletedTool &&
            b1.hasCompletedTool &&
            b2.completedToolOutcomeKey !== b1.completedToolOutcomeKey)

        const rawProseMatchesPair =
          a1.rawProseKey === a2.rawProseKey && b1.rawProseKey === b2.rawProseKey

        if (!distinctCompletedCycle && (!allHealthyCompletedTools || rawProseMatchesPair)) {
          const pairFp = `${a1.fingerprint}:${b1.fingerprint}`
          return {
            tripped: true,
            kind: 'ping_pong',
            fingerprint: pairFp,
            reason: `连续 4 轮在两种状态间交替震荡（A↔B 乒乓死循环，hash:${pairFp}），已暂停自动推进`
          }
        }
      }
    }
  }

  return { tripped: false }
}

// --- Daily LLM Judge Budget Tracker ---

export interface JudgeBudgetLimits {
  globalPerDay: number
  perGroupPerDay: number
  perBotPerDay: number
}

export const DEFAULT_JUDGE_BUDGET_LIMITS: Readonly<JudgeBudgetLimits> = {
  globalPerDay: 200,
  perGroupPerDay: 80,
  perBotPerDay: 24
}

export const JUDGE_BUDGET_STORAGE_KEY = 'bothub-autopilot-budget-v1'
const ANONYMOUS_BOT_KEY = '__anonymous__'

export interface JudgeBudgetTrackerOptions {
  /** Persist daily counters to localStorage under `storageKey` when available. */
  persist?: boolean
  /** Override localStorage key (default `bothub-autopilot-budget-v1`). */
  storageKey?: string
}

export interface JudgeBudgetRemaining {
  global: number
  group: number
  bot: number
}

export interface JudgeBudgetDecision {
  allowed: boolean
  reason?: string
  remaining: JudgeBudgetRemaining
}

export interface JudgeBudgetSnapshot {
  utcDay: string
  limits: JudgeBudgetLimits
  globalUsed: number
  globalRemaining: number
  byGroup: Record<string, number>
  byBot: Record<string, number>
}

export function utcDayKey(now = Date.now()): string {
  const safeNow = Number.isFinite(now) ? now : Date.now()
  return new Date(safeNow).toISOString().slice(0, 10)
}

function clampLimit(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.max(0, Math.floor(val))
}

function getSafeLocalStorage(): Storage | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls
    }
  } catch {
    /* ignore restricted storage environments */
  }
  return null
}

/**
 * UTC-day LLM judge call budget tracker enforcing global, per-group, and per-bot daily caps
 * with forward-only midnight UTC rollover, refund support, and optional localStorage persistence.
 */
export class JudgeBudgetTracker {
  private readonly limits: JudgeBudgetLimits
  private readonly persist: boolean
  private readonly storageKey: string
  private currentUtcDay: string
  private globalUsed = 0
  private readonly groupUsed = new Map<string, number>()
  private readonly botUsed = new Map<string, number>()

  constructor(
    limits?: Partial<JudgeBudgetLimits>,
    now = Date.now(),
    opts?: JudgeBudgetTrackerOptions
  ) {
    this.limits = {
      globalPerDay: clampLimit(limits?.globalPerDay, DEFAULT_JUDGE_BUDGET_LIMITS.globalPerDay),
      perGroupPerDay: clampLimit(limits?.perGroupPerDay, DEFAULT_JUDGE_BUDGET_LIMITS.perGroupPerDay),
      perBotPerDay: clampLimit(limits?.perBotPerDay, DEFAULT_JUDGE_BUDGET_LIMITS.perBotPerDay)
    }
    this.persist = opts?.persist === true
    this.storageKey = opts?.storageKey || JUDGE_BUDGET_STORAGE_KEY
    this.currentUtcDay = utcDayKey(now)
    if (this.persist) {
      this.hydrateFromStorage()
    }
  }

  private hydrateFromStorage(): void {
    const ls = getSafeLocalStorage()
    if (!ls) return
    try {
      const raw = ls.getItem(this.storageKey)
      if (!raw) return
      const parsed = JSON.parse(raw) as {
        utcDay?: unknown
        globalUsed?: unknown
        byGroup?: Record<string, unknown>
        byBot?: Record<string, unknown>
      }
      if (typeof parsed?.utcDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.utcDay)) return
      if (parsed.utcDay !== this.currentUtcDay) return
      if (typeof parsed.globalUsed === 'number' && Number.isFinite(parsed.globalUsed) && parsed.globalUsed >= 0) {
        this.globalUsed = Math.floor(parsed.globalUsed)
      }
      if (parsed.byGroup && typeof parsed.byGroup === 'object') {
        for (const [k, v] of Object.entries(parsed.byGroup)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            this.groupUsed.set(k, Math.floor(v))
          }
        }
      }
      if (parsed.byBot && typeof parsed.byBot === 'object') {
        for (const [k, v] of Object.entries(parsed.byBot)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            this.botUsed.set(k, Math.floor(v))
          }
        }
      }
    } catch {
      /* ignore corrupt storage */
    }
  }

  private saveToStorage(): void {
    if (!this.persist) return
    const ls = getSafeLocalStorage()
    if (!ls) return
    try {
      ls.setItem(
        this.storageKey,
        JSON.stringify({
          utcDay: this.currentUtcDay,
          globalUsed: this.globalUsed,
          byGroup: Object.fromEntries(this.groupUsed.entries()),
          byBot: Object.fromEntries(this.botUsed.entries())
        })
      )
    } catch {
      /* ignore quota/security errors */
    }
  }

  private clearStorage(): void {
    if (!this.persist) return
    const ls = getSafeLocalStorage()
    if (!ls) return
    try {
      ls.removeItem(this.storageKey)
    } catch {
      /* ignore storage errors */
    }
  }

  private ensureDay(now: number): void {
    const day = utcDayKey(now)
    // Forward-only rollover: never wipe daily usage on backward NTP/clock skew or stale `now`
    if (day > this.currentUtcDay) {
      this.currentUtcDay = day
      this.globalUsed = 0
      this.groupUsed.clear()
      this.botUsed.clear()
      this.saveToStorage()
    }
  }

  private normalizeGroup(groupKind: TeamGroupKind | string): string {
    const g = (groupKind || '').trim().toLowerCase()
    return g || 'general'
  }

  private normalizeBot(botId?: string): string {
    const b = (botId || '').trim()
    return b || ANONYMOUS_BOT_KEY
  }

  canConsume(
    groupKind: TeamGroupKind | string,
    botId?: string,
    now = Date.now()
  ): JudgeBudgetDecision {
    this.ensureDay(now)
    const groupKey = this.normalizeGroup(groupKind)
    const botKey = this.normalizeBot(botId)

    const groupCount = this.groupUsed.get(groupKey) ?? 0
    const botCount = this.botUsed.get(botKey) ?? 0

    const remGlobal = Math.max(0, this.limits.globalPerDay - this.globalUsed)
    const remGroup = Math.max(0, this.limits.perGroupPerDay - groupCount)
    const remBot = Math.max(0, this.limits.perBotPerDay - botCount)

    if (this.globalUsed >= this.limits.globalPerDay) {
      return {
        allowed: false,
        reason: `daily global LLM judge budget exhausted (${this.globalUsed}/${this.limits.globalPerDay})`,
        remaining: { global: 0, group: remGroup, bot: remBot }
      }
    }
    if (groupCount >= this.limits.perGroupPerDay) {
      return {
        allowed: false,
        reason: `daily group LLM judge budget exhausted for ${groupKey} (${groupCount}/${this.limits.perGroupPerDay})`,
        remaining: { global: remGlobal, group: 0, bot: remBot }
      }
    }
    if (botCount >= this.limits.perBotPerDay) {
      return {
        allowed: false,
        reason: `daily bot LLM judge budget exhausted for ${botKey} (${botCount}/${this.limits.perBotPerDay})`,
        remaining: { global: remGlobal, group: remGroup, bot: 0 }
      }
    }
    return {
      allowed: true,
      remaining: { global: remGlobal, group: remGroup, bot: remBot }
    }
  }

  consume(
    groupKind: TeamGroupKind | string,
    botId?: string,
    now = Date.now()
  ): JudgeBudgetDecision {
    const check = this.canConsume(groupKind, botId, now)
    if (!check.allowed) return check

    const groupKey = this.normalizeGroup(groupKind)
    const botKey = this.normalizeBot(botId)

    this.globalUsed += 1
    const nextGroup = (this.groupUsed.get(groupKey) ?? 0) + 1
    this.groupUsed.set(groupKey, nextGroup)

    const nextBot = (this.botUsed.get(botKey) ?? 0) + 1
    this.botUsed.set(botKey, nextBot)

    this.saveToStorage()

    return {
      allowed: true,
      remaining: {
        global: Math.max(0, this.limits.globalPerDay - this.globalUsed),
        group: Math.max(0, this.limits.perGroupPerDay - nextGroup),
        bot: Math.max(0, this.limits.perBotPerDay - nextBot)
      }
    }
  }

  refund(
    groupKind: TeamGroupKind | string,
    botId?: string,
    now = Date.now()
  ): void {
    const day = utcDayKey(now)
    if (day !== this.currentUtcDay) return

    const groupKey = this.normalizeGroup(groupKind)
    const botKey = this.normalizeBot(botId)

    const curGroup = this.groupUsed.get(groupKey) ?? 0
    const curBot = this.botUsed.get(botKey) ?? 0
    if (curGroup <= 0 || curBot <= 0) return

    if (this.globalUsed > 0) this.globalUsed -= 1
    if (curGroup <= 1) this.groupUsed.delete(groupKey)
    else this.groupUsed.set(groupKey, curGroup - 1)

    if (curBot <= 1) this.botUsed.delete(botKey)
    else this.botUsed.set(botKey, curBot - 1)

    this.saveToStorage()
  }

  getSnapshot(now = Date.now()): JudgeBudgetSnapshot {
    this.ensureDay(now)
    return {
      utcDay: this.currentUtcDay,
      limits: { ...this.limits },
      globalUsed: this.globalUsed,
      globalRemaining: Math.max(0, this.limits.globalPerDay - this.globalUsed),
      byGroup: Object.fromEntries(this.groupUsed.entries()),
      byBot: Object.fromEntries(this.botUsed.entries())
    }
  }

  reset(now = Date.now()): void {
    this.currentUtcDay = utcDayKey(now)
    this.globalUsed = 0
    this.groupUsed.clear()
    this.botUsed.clear()
    this.clearStorage()
  }
}

// --- Bounded Decision Audit Ring ---

export type AutoPilotAuditDecision =
  | 'reply'
  | 'nudge'
  | 'correction'
  | 'skip'
  | 'trip'
  | 'wait'
  | 'budget_degraded'
  | 'sse_wake'

export interface AutoPilotAuditEntry {
  at: number
  botId: string
  groupKind: TeamGroupKind
  decision: AutoPilotAuditDecision
  reason: string
  detail?: string
}

export const MAX_AUDIT_LOG_ENTRIES = 200

/** Append an entry to a bounded FIFO audit ring without mutating the input array. */
export function appendAuditEntry(
  ring: readonly AutoPilotAuditEntry[],
  entry: AutoPilotAuditEntry,
  maxEntries = MAX_AUDIT_LOG_ENTRIES
): AutoPilotAuditEntry[] {
  const cap = Math.max(1, Math.floor(maxEntries))
  const sanitized: AutoPilotAuditEntry = {
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    botId: (entry.botId || '').trim() || 'unknown',
    groupKind: entry.groupKind,
    decision: entry.decision,
    reason: (entry.reason || '').trim().slice(0, 200),
    ...(entry.detail && entry.detail.trim() ? { detail: entry.detail.trim().slice(0, 300) } : {})
  }
  const next = ring.length >= cap ? ring.slice(ring.length - cap + 1) : ring.slice()
  next.push(sanitized)
  return next
}

// --- Shared-Hub Event Normalization ---

export const SHARED_HUB_WAKE_EVENT_TYPES = [
  'mail_sent',
  'help_opened',
  'claim_expired',
  'ci_failed',
  'resync_required'
] as const

export type SharedHubWakeEventType = (typeof SHARED_HUB_WAKE_EVENT_TYPES)[number]
export type SharedHubEventPriority = 'low' | 'normal' | 'high' | 'urgent'
export type SharedHubEventGroup = TeamGroupKind | 'all'

export interface SharedHubWakeEvent {
  type: SharedHubWakeEventType
  id?: string
  group?: SharedHubEventGroup
  to?: string
  actor?: string
  priority?: SharedHubEventPriority
  task_id?: string
  summary?: string
  from?: string
  at?: number
}

const WAKE_EVENT_TYPE_SET = new Set<string>(SHARED_HUB_WAKE_EVENT_TYPES)

function parseEventGroup(raw: unknown): SharedHubEventGroup | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'all' || lower === '*') return 'all'
  if (lower === 'code' || lower === 'video' || lower === 'fleet' || lower === 'general') {
    return lower
  }
  const classified = classifyGroupKindByName(trimmed)
  if (classified !== 'general') return classified
  if (/^(?:default|通用|默认)$/i.test(trimmed)) return 'general'
  return undefined
}

function parseEventPriority(raw: unknown): SharedHubEventPriority | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'low' || lower === 'normal' || lower === 'high' || lower === 'urgent') {
    return lower
  }
  if (lower === 'critical' || lower === 'p0' || lower === 'p1') return 'urgent'
  if (lower === 'medium' || lower === 'p2') return 'normal'
  if (lower === 'p3') return 'low'
  return undefined
}

function readShortString(obj: Record<string, unknown>, keys: readonly string[], maxLen: number): string | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string') {
      const cleaned = val.trim()
      if (cleaned) return cleaned.slice(0, maxLen)
    }
  }
  return undefined
}

function readEventId(obj: Record<string, unknown>): string | undefined {
  for (const key of ['id', 'event_id', 'eventId']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 120)
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return undefined
}

function parseEventTimestamp(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * Parse and validate high-priority Shared-Hub SSE/webhook wake events
 * (`mail_sent`, `help_opened`, `claim_expired`, `ci_failed`).
 * Supports both flat payloads and `{ event, data }` SSE envelopes, as well as JSON strings.
 *
 * Wire contract invariants:
 * - `agent` / `from` / `actor` map to `actor` (NEVER into `to`)
 * - `to` strictly reads `to` / `target` / `recipient`
 * - `to: 'code' | 'video' | 'fleet'` promotes into `group` (if unset) and clears `to`
 * - `to: 'all' | '*'` or `group: 'all'` sets `group: 'all'` and clears `to`
 */
export function parseSharedHubEvent(raw: unknown): SharedHubWakeEvent | null {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  const top = obj as Record<string, unknown>
  const nestedRaw = top['data'] ?? top['payload']
  const nested =
    nestedRaw && typeof nestedRaw === 'object' && !Array.isArray(nestedRaw)
      ? (nestedRaw as Record<string, unknown>)
      : undefined
  const merged: Record<string, unknown> = nested ? { ...nested, ...top } : top

  if (merged['suppress_wake'] === true || nested?.['suppress_wake'] === true) return null

  const rawType = readShortString(merged, ['type', 'event', 'event_type', 'kind'], 40)?.toLowerCase()
  if (!rawType || !WAKE_EVENT_TYPE_SET.has(rawType)) return null

  const id = readEventId(merged) ?? (nested ? readEventId(nested) : undefined)
  let group = parseEventGroup(merged['group'] ?? nested?.['group'])
  const rawTo = readShortString(merged, ['to', 'target', 'recipient'], 80)
  const lowerTo = rawTo?.toLowerCase()
  let to: string | undefined

  if (lowerTo === 'all' || lowerTo === '*') {
    group = 'all'
    to = undefined
  } else if (lowerTo === 'code' || lowerTo === 'video' || lowerTo === 'fleet') {
    if (!group) group = lowerTo
    to = undefined
  } else {
    to = rawTo
  }

  const priority = parseEventPriority(merged['priority'] ?? nested?.['priority'])
  const task_id = readShortString(merged, ['task_id', 'taskId', 'entity_id', 'entityId'], 120)
  const summary = readShortString(merged, ['summary', 'subject', 'title', 'message'], 200)
  const from = readShortString(merged, ['from', 'sender', 'author'], 80)
  const actor = readShortString(merged, ['actor', 'agent', 'from', 'sender', 'author'], 80)
  const at = parseEventTimestamp(merged['at'] ?? merged['timestamp'] ?? merged['created_at'])

  return {
    type: rawType as SharedHubWakeEventType,
    ...(id ? { id } : {}),
    ...(group ? { group } : {}),
    ...(to ? { to } : {}),
    ...(actor ? { actor } : {}),
    ...(priority ? { priority } : {}),
    ...(task_id ? { task_id } : {}),
    ...(summary ? { summary } : {}),
    ...(from ? { from } : {}),
    ...(at !== undefined ? { at } : {})
  }
}

/** Normalize an agent slug/display name for deterministic matching (without loose substring matching). */
export function normalizeAgentSlug(raw: string): string {
  return (raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[\s·._/]+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/** Check whether any bot/account identifier matches a Shared-Hub `to` agent slug. */
export function matchesSharedHubTarget(
  candidates: readonly (string | undefined)[],
  targetSlug: string
): boolean {
  const rawTarget = (targetSlug || '').trim().toLowerCase().replace(/^@+/, '')
  const normTarget = normalizeAgentSlug(targetSlug)
  const compactTarget = normTarget.replace(/-/g, '')
  if (!normTarget) return false

  for (const cand of candidates) {
    if (!cand) continue
    const rawCand = cand.trim().toLowerCase().replace(/^@+/, '')
    if (!rawCand) continue
    if (rawCand === rawTarget) return true
    const normCand = normalizeAgentSlug(cand)
    if (!normCand) continue
    if (normCand === normTarget) return true
    if (compactTarget.length >= 2 && normCand.replace(/-/g, '') === compactTarget) return true
    // Also match email local-part when handle is an email address (e.g. "muse-c1@example.com")
    const atIdx = rawCand.indexOf('@')
    if (atIdx > 0) {
      const localPart = rawCand.slice(0, atIdx)
      const normLocal = normalizeAgentSlug(localPart)
      if (
        localPart === rawTarget ||
        normLocal === normTarget ||
        (compactTarget.length >= 2 && normLocal.replace(/-/g, '') === compactTarget)
      ) {
        return true
      }
    }
  }
  return false
}
