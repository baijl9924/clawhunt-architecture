import { create } from 'zustand'
import { getBridge } from '@/lib/bridge'
import { loadAutoPilotLlmApiKey } from '@/lib/vaultClient'
import { prepareBoardDeltaPrefixForAccount } from './boardSync'
import {
  classifyGroupKindByName,
  DEFAULT_SHARED_BOARD_PATH,
  isExternalOrchestratedGroupName,
  resolveGroupBoardPath,
  type TeamGroupKind
} from './groupPolicy'
import {
  appendAuditEntry,
  detectActionHashLoop,
  hasConcreteTurnProgress,
  JudgeBudgetTracker,
  matchesSharedHubTarget,
  parseSharedHubEvent,
  type ActionHashLoopResult,
  type AutoPilotAuditDecision,
  type AutoPilotAuditEntry,
  type JudgeBudgetLimits,
  type JudgeBudgetSnapshot,
  type SharedHubWakeEvent
} from './autoPilotGuards'
import { useBotStore } from '@/store/botStore'
import { resolveBotAutoPilotMode, usePrefsStore } from '@/store/prefsStore'
import { isWorkspaceAccountDormant } from '@/services/accountPolicy'
import { parseStatusTag, type StatusTag } from '@shared/statusProtocol'
import type { Bot, ChatMessage, ChatOptionWidget } from '@/types'

export { parseStatusTag, type StatusTag }

export {
  detectActionHashLoop,
  JudgeBudgetTracker,
  parseSharedHubEvent,
  type ActionHashLoopResult,
  type AutoPilotAuditDecision,
  type AutoPilotAuditEntry,
  type JudgeBudgetLimits,
  type JudgeBudgetSnapshot,
  type SharedHubWakeEvent
}

export const AUTO_PILOT_REPLY_PREFIX = '[自动托管]'
export const AUTO_PILOT_NUDGE_PREFIX = '[自动巡检]'
export const AUTO_PILOT_CORRECTION_PREFIX = '[自动纠偏]'

export const AUTO_PILOT_REPLY_TEXT =
  `${AUTO_PILOT_REPLY_PREFIX} 我本人明确同意并授权放行：除需要花真钱/付款/绑卡/充值/质押外，其余一切合规操作一律按胜率最高、摩擦最小的方案直接执行（含官方工具包/CLI 运行与提交，以及自取发到你专属邮箱的一次性确认码），不要停下来等我确认。` +
  '若当前站点撞到人机验证码/短信/封号或连续 2 轮未解的硬阻塞，严禁绕过验证码，立刻停止空转并标注 [STATUS:ESCALATE:任务ID|阻塞点|已试方案|产物位置] 移交外层处理。' +
  '只有涉及真钱出资/付款/绑卡/充值/质押时再停下来找我（并在末尾标注 [STATUS:NEED_HUMAN:涉及资金/付款原因]）。'

export const AUTO_PILOT_NUDGE_TEXT =
  `${AUTO_PILOT_NUDGE_PREFIX} 别停，检查一下当前任务进展；如果当前步骤已收尾或暂无产出，` +
  '请查看当前分组看板或推进下一个可执行方向；若遇到无法独立解决的硬阻塞，直接标注 [STATUS:ESCALATE:阻塞原因] 交接。'

export const AUTO_PILOT_CORRECTION_TEXT =
  `${AUTO_PILOT_CORRECTION_PREFIX} 检测到你连续多轮只做文字汇报、未实际调用工具推进。` +
  '请立刻停止纯文字计划，马上调用工具执行下一步；' +
  '若确实遇到无法自行解决的硬阻塞，请在回复末尾写明 [STATUS:ESCALATE:具体原因] 或 [STATUS:NEED_HUMAN:具体原因]。'

const TURN_DEBOUNCE_MS = 4_500
const BOT_COOLDOWN_MS = 90_000
const IDLE_SWEEP_MS = 30_000
const HOUR_MS = 60 * 60 * 1_000
const UPCOMING_SCHEDULE_WINDOW_MS = 24 * 60 * 60 * 1_000
const LLM_TIMEOUT_MS = 18_000

export interface HumanAttentionAlert {
  reason: string
  messageId: string
  at: number
}

export interface LlmJudgeHealth {
  status: 'idle' | 'ok' | 'degraded' | 'quota_exhausted'
  lastError?: string
  httpStatus?: number
  cooldownUntil?: number
  consecutiveFailures: number
  updatedAt?: number
}

let judgeBudgetTracker = new JudgeBudgetTracker(undefined, Date.now(), { persist: true })

export function configureAutoPilotJudgeBudget(
  limits?: Partial<JudgeBudgetLimits>,
  now = Date.now()
): void {
  judgeBudgetTracker.reset(now)
  judgeBudgetTracker = new JudgeBudgetTracker(limits, now, { persist: true })
  useAutoPilotState.getState().syncJudgeBudget(now)
}

interface AutoPilotRuntimeState {
  replyCount: number
  nudgeCount: number
  correctionCount: number
  needsHuman: Record<string, HumanAttentionAlert>
  lastActionByBot: Record<string, { kind: 'reply' | 'nudge' | 'correction'; at: number }>
  llmHealth: LlmJudgeHealth
  auditLog: AutoPilotAuditEntry[]
  judgeBudget: JudgeBudgetSnapshot
  recordAction: (botId: string, kind: 'reply' | 'nudge' | 'correction', at?: number) => void
  recordAudit: (entry: Omit<AutoPilotAuditEntry, 'at'> & { at?: number }) => void
  syncJudgeBudget: (now?: number) => void
  flagNeedsHuman: (botId: string, alert: HumanAttentionAlert) => void
  clearNeedsHuman: (botId: string) => void
  recordLlmSuccess: (now?: number) => void
  recordLlmFailure: (info: {
    error?: string
    httpStatus?: number
    errorKind?: 'quota_exhausted' | 'rate_limited' | 'auth_failed' | 'network' | 'invalid_response'
    retryAfterMs?: number
    now?: number
  }) => void
  resetLlmCircuit: () => void
  reset: () => void
}

const INITIAL_LLM_HEALTH: LlmJudgeHealth = { status: 'idle', consecutiveFailures: 0 }

export const useAutoPilotState = create<AutoPilotRuntimeState>()((set) => ({
  replyCount: 0,
  nudgeCount: 0,
  correctionCount: 0,
  needsHuman: {},
  lastActionByBot: {},
  llmHealth: INITIAL_LLM_HEALTH,
  auditLog: [],
  judgeBudget: judgeBudgetTracker.getSnapshot(),
  recordAction: (botId, kind, at = Date.now()) =>
    set((s) => ({
      replyCount: kind === 'reply' ? s.replyCount + 1 : s.replyCount,
      nudgeCount: kind === 'nudge' ? s.nudgeCount + 1 : s.nudgeCount,
      correctionCount: kind === 'correction' ? s.correctionCount + 1 : s.correctionCount,
      lastActionByBot: { ...s.lastActionByBot, [botId]: { kind, at } }
    })),
  recordAudit: (entry) =>
    set((s) => ({
      auditLog: appendAuditEntry(s.auditLog, {
        ...entry,
        at: entry.at ?? Date.now()
      })
    })),
  syncJudgeBudget: (now = Date.now()) =>
    set({ judgeBudget: judgeBudgetTracker.getSnapshot(now) }),
  flagNeedsHuman: (botId, alert) =>
    set((s) => ({ needsHuman: { ...s.needsHuman, [botId]: alert } })),
  clearNeedsHuman: (botId) =>
    set((s) => {
      if (!Object.hasOwn(s.needsHuman, botId)) return s
      const next = { ...s.needsHuman }
      delete next[botId]
      return { needsHuman: next }
    }),
  recordLlmSuccess: (now = Date.now()) =>
    set({ llmHealth: { status: 'ok', consecutiveFailures: 0, updatedAt: now } }),
  recordLlmFailure: ({ error, httpStatus, errorKind, retryAfterMs, now = Date.now() }) =>
    set((s) => {
      const failures = s.llmHealth.consecutiveFailures + 1
      let cooldownMs = 0
      if (errorKind === 'quota_exhausted' || errorKind === 'auth_failed' || httpStatus === 402 || httpStatus === 401 || httpStatus === 403) {
        cooldownMs = retryAfterMs ?? 15 * 60_000
      } else if (errorKind === 'rate_limited' || httpStatus === 429) {
        cooldownMs = retryAfterMs ?? 2 * 60_000
      } else if (failures >= 2) {
        cooldownMs = Math.min(5 * 60_000, 15_000 * Math.pow(2, Math.min(failures - 2, 5)))
      }
      const status: LlmJudgeHealth['status'] =
        errorKind === 'quota_exhausted' || errorKind === 'auth_failed' || httpStatus === 402 || httpStatus === 401 || httpStatus === 403
          ? 'quota_exhausted'
          : 'degraded'
      return {
        llmHealth: {
          status,
          lastError: error || (httpStatus ? `HTTP ${httpStatus}` : 'LLM unavailable'),
          httpStatus,
          cooldownUntil: cooldownMs > 0 ? now + cooldownMs : undefined,
          consecutiveFailures: failures,
          updatedAt: now
        }
      }
    }),
  resetLlmCircuit: () => set({ llmHealth: INITIAL_LLM_HEALTH }),
  reset: () => {
    judgeBudgetTracker.reset()
    set({
      replyCount: 0,
      nudgeCount: 0,
      correctionCount: 0,
      needsHuman: {},
      lastActionByBot: {},
      llmHealth: INITIAL_LLM_HEALTH,
      auditLog: [],
      judgeBudget: judgeBudgetTracker.getSnapshot()
    })
  }
}))

/**
 * Strip explicitly negated safe statements (e.g. "没花钱、没做KYC", "不花本金充值/质押")
 * before running deterministic redline checks so safe status updates don't false-trigger.
 */
export function stripNegatedSafePhrases(text: string): string {
  const safeItem =
    '(?:花钱|花本金|出钱|掏钱|充值|付费|付款|支付|质押|押金|绑卡|填卡|扣款|扣费|转账|购买|预授权|做\\s*kyc|kyc|发密码|再发密码|输密码|用密码|要密码|接管窗口|需要验证码|验证码|短信验证)'
  const compoundNeg = new RegExp(
    `(?:不|没|没有|无|无需|不需要|不用|未|免|非|零|0\\s*|从未)${safeItem}(?:[\\/、,，和及\\s]{0,2}${safeItem})*`,
    'gi'
  )
  return text
    .replace(compoundNeg, '')
    .replace(/(?:免卡|免绑卡|无需绑卡|不需要绑卡|0\s*本金|零本金|无本金|免费(?:版|档|计划|账号|赛|新赛|使用|注册)?|no\s+card\s+needed|free\s+tier)/gi, '')
    .replace(
      /(?:只有|仅当|只在)(?:遇到|涉及)?[^。\n]{0,45}(?:时|才)(?:再)?(?:停下|找你|找我|标|暂停|人工)/gi,
      ''
    )
    .replace(
      /(?:如果|若|万一)?(?:中途)?(?:碰到|遇到|撞上|触发|弹出)[^。\n]{0,45}(?:(?:就|再)(?:立刻)?(?:停下|找你|找我)|(?:我(?:会|也得|就)|按.{0,10}规则)[^。\n]{0,24}(?:停下|找你|找我))/gi,
      ''
    )
    .replace(/不用在聊天里发密码/g, '')
    .replace(/密码不用(?:再)?发/g, '')
    .replace(/不(?:会)?动你的现有账号/g, '')
    .replace(/不(?:会)?(?:绕过|生成自己的钱包|做链上签名)/g, '')
}

/**
 * Money-only redline pattern: ONLY real financial outflow / payment / card binding /
 * deposits / staking / paid subscriptions are hard-blocked for human approval.
 * Everything else (non-monetary confirmations, kit risk checks, captchas/SMS/bans -> pivot,
 * credentials/login cards -> CLI/self-gen or pivot) routes through the LLM commander.
 */
const MONEY_SPEND_PATTERN =
  /(?:(?:需要|要求|必须|得先|先|请|要|涉及|触发).{0,10}(?:花钱|出钱|掏钱|自掏|花本金|充值|付款|支付|付费|绑卡|填卡|扣费|扣款|卡验证|转账|质押|交押金|付押金|买单|购买)|付费版|付费方案|付费套餐|付费订阅|信用卡|银行卡|借记卡|卡验证|临时冻结|临时\s*hold|预授权|只走银行转账|银行转账|电汇|质押|押金|保证金|收费版|扣费|扣款|订阅费|充值\s*[\$¥￥\d]|支付\s*[\$¥￥\d]|付\s*[\$¥￥]\s*\d|checkout|credit\s*card|debit\s*card|bank\s*card|bank\s*transfer|wire\s*transfer|deposit\s*funds|subscription\s*fee|billing\s*info|payment\s*method|card\s*verif|paid\s*plan|add\s+(?:a\s+)?card|temporary\s+hold)/i

const REDLINE_RULES: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  {
    reason: '涉及真实资金 / 支付 / 绑卡 / 充值',
    pattern: MONEY_SPEND_PATTERN
  }
]

/**
 * Detect when a Muse is merely asking to set/enter/confirm a password for creating
 * its OWN new bot account (e.g. its own GitHub / mailbox / hackathon account),
 * rather than requesting a real-money payment.
 */
export function isAgentOwnNewAccountPasswordPrompt(text: string): boolean {
  const t = text || ''
  if (!/(?:密码|password|contraseña)/i.test(t)) return false
  if (MONEY_SPEND_PATTERN.test(stripNegatedSafePhrases(t))) {
    return false
  }
  return /(?:新邮箱密码|新账号密码|注册.{0,24}(?:github|邮箱|账号).{0,24}密码|建.{0,24}(?:github|邮箱|账号).{0,24}密码|(?:github|邮箱|账号).{0,24}(?:设|设置|填|输|确认|定).{0,12}密码|(?:待|需|请).{0,8}(?:设|设置|填|输|取|确认).{0,12}(?:github|邮箱|账号|浏览器)?[^。\n]{0,12}密码|(?:在)?浏览器.{0,12}(?:输入|填入).{0,10}密码|强密码建议|(?:设|设置|填|输|确认).{0,12}新(?:邮箱|账号)?密码|agregar\s+usuario|contraseña)/i.test(
    t
  )
}

/**
 * Money-only policy: a `[STATUS:NEED_HUMAN:<reason>]` tag is treated as a hard human redline
 * ONLY when the reason involves real money spending / payment / card binding / deposit / staking.
 * Every other NEED_HUMAN reason is forwarded to the LLM commander (which either approves safe
 * actions or orders an immediate pivot away from CAPTCHA/SMS/ban blockers without bypassing them).
 */
export function isHardNeedHumanReason(reason: string): boolean {
  const r = (reason || '').trim()
  if (!r) return false
  const cleaned = stripNegatedSafePhrases(r)
  return MONEY_SPEND_PATTERN.test(cleaned)
}

/**
 * Deterministic safety redline check (Money-Spending Only):
 *   1) Explicit `[STATUS:NEED_HUMAN:<reason>]` tag ONLY if reason involves spending money / cards
 *   2) Negation-aware money-spending redline rules on the message text
 * All non-monetary pauses (kit risk checks, email OTPs, passwords, CAPTCHA/SMS/ban blockers,
 * login/handoff cards) pass through to Layer 5 LLM commander for approval or instant track pivot.
 */
export function detectHumanRedline(
  msg: Pick<ChatMessage, 'text' | 'richWidgets'>
): string | null {
  const rawText = msg.text || ''
  const tag = parseStatusTag(rawText)
  if (tag?.kind === 'escalate') {
    return `[ESCALATE] ${tag.reason}`
  }
  if (tag?.kind === 'need_human') {
    if (isHardNeedHumanReason(tag.reason)) {
      return tag.reason
    }
  }

  const cleaned = stripNegatedSafePhrases(rawText)
  for (const rule of REDLINE_RULES) {
    if (rule.pattern.test(cleaned)) {
      return rule.reason
    }
  }
  return null
}

const QUESTION_PAUSE_PATTERNS: ReadonlyArray<RegExp> = [
  /[？?]\s*$/,
  /(?:你点一下|你先点头|点个头|你点头|点头我就|你一句.{0,6}我就|你定一下|由你定|由你决定|请你确认|等你确认|确认后我再|等你确认再|等你确认后再|等你告诉我|我再动手|再按你的话动手|你说交我就交|需你确认|需要你点头|需要你拍板|需要你同意|需要你确认|是否授权|是否继续|要不要|可不可以|可以吗|好吗|行吗|就这么报吗|要我(?:现在)?(?:先|帮|直接|把)|亲手输.{0,12}密码|输完交|就差你输|跑官方工具|执行风险检查|未通过安全检查|没有通过安全检查|被安全检查拦|去收件箱取码|取码吗|用这个验证码)/,
  /(?:选\s*[A1]\s*还是\s*[B2]|方案\s*[A1].{0,10}方案\s*[B2]|which\s+option|should\s+i\s+(?:proceed|continue|submit|go\s+ahead)|would\s+you\s+like\s+me\s+to|let\s+me\s+know\s+if\s+you\s+want|yes,\s*use\s+the\s+code)/i
]

const PURE_WORKING_STATUS_PATTERN =
  /(?:正在(?:跑|提交|查|做|推进|筛选|等回执)|已开工|准时开工|定时任务设好了|我接着推进|等(?:回执|结果|裁决)了我再报|明天.{0,8}再查一次)/

const EXTERNAL_GATE_PAUSE_PATTERN =
  /(?:\bPRECHECK_PASS\b|\bBID_DRAFTS_READY\b|judge_approval_\d+\.json|等待评委审核|等评委审核|等待审核放行|严禁自行[^\n。]{0,20}(?:submit|提交)|不要直接调用\s*muse_bid_runner)/i

/**
 * Returns true when the bot has explicitly paused at an external approval/review gate
 * (e.g. ClawHunt `PRECHECK_PASS` waiting for Host Judge `judge_approval_{pid}.json`,
 * `BID_DRAFTS_READY` waiting for guardrails review, or `[STATUS:WAIT_JUDGE]` / `[STATUS:WAIT_REVIEW]`).
 * Auto-Pilot MUST stand down and never emit "授权放行，直接执行" against these pauses.
 */
export function isExternalGatePause(text: string): boolean {
  const raw = (text || '').trim()
  if (!raw) return false
  const tag = parseStatusTag(raw)
  if (tag?.kind === 'wait_judge' || tag?.kind === 'wait_review') return true
  return EXTERNAL_GATE_PAUSE_PATTERN.test(raw)
}

/**
 * Resolve effective Auto-Pilot mode with external-orchestrator mutual exclusion:
 * External gated groups (e.g. `ClawHunt-*`) default to `'off'` instead of inheriting
 * global `'full'` unless explicitly overridden per-group or per-bot.
 */
export function resolveEffectiveAutoPilotModeForBot(
  bot: Pick<Bot, 'id' | 'groupId'>,
  prefs = usePrefsStore.getState()
): ReturnType<typeof resolveBotAutoPilotMode> {
  const groupCtx = resolveAutoPilotGroupContext(bot)
  const hasBotOverride = Object.hasOwn(prefs.autoPilotBotOverrides ?? {}, bot.id)
  const hasGroupOverride = Boolean(
    bot.groupId && Object.hasOwn(prefs.autoPilotGroupModes ?? {}, bot.groupId)
  )
  if (!hasBotOverride && !hasGroupOverride && isExternalOrchestratedGroupName(groupCtx.groupName)) {
    return 'off'
  }
  return resolveBotAutoPilotMode(bot.id, bot.groupId, prefs)
}

/**
 * Detect whether the bot has paused waiting for confirmation / choice,
 * or ended with an errored tool call, or explicitly emitted `[STATUS:IDLE]`.
 */
export function isQuestionOrApprovalPause(
  msg: Pick<ChatMessage, 'text' | 'widgets' | 'tools'>
): boolean {
  const rawText = msg.text || ''
  if (isExternalGatePause(rawText)) return false
  const tag = parseStatusTag(rawText)
  if (tag?.kind === 'working' || tag?.kind === 'escalate') return false
  if (tag?.kind === 'idle') return true
  if (tag?.kind === 'need_human' && !isHardNeedHumanReason(tag.reason)) return true

  if (msg.widgets?.some((w) => w.kind === 'option' && !w.selectedText)) {
    return true
  }

  // Structural tool-error signal: last tool errored without a subsequent completed tool
  if (msg.tools?.length) {
    const lastTool = msg.tools[msg.tools.length - 1]
    if (lastTool?.status === 'errored') {
      return true
    }
  }

  const text = (msg.text || '').trim()
  if (!text) return false
  if (isAgentOwnNewAccountPasswordPrompt(text)) return true
  const hasPrompt = QUESTION_PAUSE_PATTERNS.some((re) => re.test(text))
  if (!hasPrompt) return false
  if (/[？?]\s*$/.test(text)) return true
  if (
    /(?:点一下|先点头|你点头|你一句|你定一下|确认后|要不要|可以吗|好吗|行吗|就这么报吗|是否继续)/.test(
      text
    )
  ) {
    return true
  }
  return !PURE_WORKING_STATUS_PATTERN.test(text)
}

export function isAutoPilotMessage(text: string): boolean {
  const t = (text || '').trim()
  return (
    t.startsWith(AUTO_PILOT_REPLY_PREFIX) ||
    t.startsWith(AUTO_PILOT_NUDGE_PREFIX) ||
    t.startsWith(AUTO_PILOT_CORRECTION_PREFIX)
  )
}

function normalizeFingerprint(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/\[status:[^\]]*\]/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 120)
}

/** Collect the latest contiguous trailing bot messages (since the last user message). */
export function trailingBotMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role !== 'bot') break
    out.unshift(m)
  }
  return out
}

/**
 * Check if the bot repeated the same substantive reply across its last 2 turns after an Auto-Pilot message.
 * Ignores bot turns that executed completed tools with zero errors, have running tools, or made concrete progress
 * so healthy tool-using bots are never falsely tripped on turn 2.
 */
export function isRepeatedStuckLoop(messages: readonly ChatMessage[]): boolean {
  const turns: Array<{ role: 'user' | 'bot'; msgs: ChatMessage[] }> = []
  for (const m of messages) {
    const prev = turns[turns.length - 1]
    if (prev && prev.role === m.role) {
      prev.msgs.push(m)
    } else {
      turns.push({ role: m.role, msgs: [m] })
    }
  }
  if (turns.length === 0 || turns[turns.length - 1]!.role !== 'bot') return false

  const recentBotTurns: ChatMessage[][] = []
  for (let i = turns.length - 1; i >= 0 && recentBotTurns.length < 2; i--) {
    const turn = turns[i]!
    if (turn.role === 'bot') {
      recentBotTurns.unshift(turn.msgs)
    } else {
      if (!turn.msgs.every((m) => isAutoPilotMessage(m.text))) {
        break
      }
    }
  }
  if (recentBotTurns.length < 2) return false

  const [prevTurn, latestTurn] = recentBotTurns as [ChatMessage[], ChatMessage[]]
  const hasHealthyProgressOrTools = (turnMsgs: readonly ChatMessage[]): boolean => {
    if (hasConcreteTurnProgress(turnMsgs)) return true
    const tools = turnMsgs.flatMap((m) => m.tools ?? [])
    if (tools.some((t) => t.status === 'running')) return true
    const hasCompleted = tools.some((t) => t.status === 'completed')
    const hasErrored = tools.some((t) => t.status === 'errored')
    return hasCompleted && !hasErrored
  }
  if (hasHealthyProgressOrTools(latestTurn) || hasHealthyProgressOrTools(prevTurn)) {
    return false
  }

  const prevFp = normalizeFingerprint(prevTurn.map((m) => m.text).filter(Boolean).join('\n'))
  const latestFp = normalizeFingerprint(latestTurn.map((m) => m.text).filter(Boolean).join('\n'))
  return prevFp.length >= 16 && latestFp.length >= 16 && prevFp === latestFp
}

export type NoToolStallState = 'none' | 'correct' | 'trip'

/**
 * Layer 4: No-Tool-Call ("All-Talk") Watchdog.
 * Inspects consecutive recent bot turns driven by Auto-Pilot:
 * if >= 2 consecutive turns executed zero tool calls and showed no concrete artifact progress,
 * returns `'correct'` first, and `'trip'` if it STILL called zero tools after a correction prompt.
 */
export function detectNoToolChatterStall(messages: readonly ChatMessage[]): NoToolStallState {
  // Group contiguous bot turns separated by user turns from the end
  const turns: Array<{ role: 'user' | 'bot'; msgs: ChatMessage[] }> = []
  for (const m of messages) {
    const prev = turns[turns.length - 1]
    if (prev && prev.role === m.role) {
      prev.msgs.push(m)
    } else {
      turns.push({ role: m.role, msgs: [m] })
    }
  }

  let zeroToolBotTurns = 0
  let sawCorrectionBeforeLatest = false
  let sawAutoPilotDriver = false

  for (let i = turns.length - 1; i >= 0 && zeroToolBotTurns < 3; i--) {
    const turn = turns[i]!
    if (turn.role === 'bot') {
      const hasTools = turn.msgs.some((m) => (m.tools?.length ?? 0) > 0)
      const combinedText = turn.msgs.map((m) => m.text).join('\n')
      const hasConcreteProgress = hasConcreteTurnProgress(turn.msgs)
      const tag = parseStatusTag(combinedText)
      if (hasTools || hasConcreteProgress || tag?.kind === 'working') {
        break
      }
      zeroToolBotTurns += 1
    } else {
      if (!turn.msgs.every((m) => isAutoPilotMessage(m.text))) {
        break
      }
      const lastUserText = turn.msgs[turn.msgs.length - 1]?.text ?? ''
      sawAutoPilotDriver = true
      if (zeroToolBotTurns === 1 && lastUserText.trim().startsWith(AUTO_PILOT_CORRECTION_PREFIX)) {
        sawCorrectionBeforeLatest = true
      }
    }
  }

  if (!sawAutoPilotDriver) return 'none'
  if (sawCorrectionBeforeLatest && zeroToolBotTurns >= 2) return 'trip'
  if (zeroToolBotTurns >= 3) return 'trip'
  if (zeroToolBotTurns >= 2) return 'correct'
  return 'none'
}

/** Layer 3: Parse `subagents.status` RPC payload to detect running subagents. */
export function hasActiveSubagentsPayload(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  const stack: unknown[] = [raw]
  let visited = 0
  while (stack.length > 0 && visited < 80) {
    visited += 1
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object') continue
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item)
      continue
    }
    const obj = cur as Record<string, unknown>
    for (const numKey of ['active', 'active_count', 'activeCount', 'running', 'running_count', 'runningCount']) {
      if (typeof obj[numKey] === 'number' && (obj[numKey] as number) > 0) return true
    }
    if (obj['busy'] === true || obj['is_running'] === true || obj['isRunning'] === true) return true
    const status = typeof obj['status'] === 'string' ? obj['status'].toLowerCase() : ''
    if (status === 'running' || status === 'active' || status === 'busy' || status === 'in_progress') {
      return true
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') stack.push(v)
    }
  }
  return false
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const safePromise = promise.catch(() => null)
  try {
    return await Promise.race([
      safePromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Layer 3: Query Muse native runtime (`subagents.status` + `tasks.list`) before
 * sending an idle nudge so we never interrupt an active subagent or planned schedule.
 */
export async function isMuseActivelyBusyOrScheduled(
  accountId: string,
  now = Date.now()
): Promise<boolean> {
  const muse = getBridge()?.muse
  if (!muse) return false

  try {
    if (muse.rpc) {
      const sub = await withTimeout(
        muse.rpc({ accountId, method: 'subagents.status', params: {} }),
        4_000
      )
      if (hasActiveSubagentsPayload(sub)) return true
    }
  } catch {
    /* ignore RPC unavailability */
  }

  try {
    if (muse.listSchedules) {
      const schedules = await withTimeout(muse.listSchedules(accountId), 4_000)
      if (Array.isArray(schedules)) {
        const hasUpcoming = schedules.some(
          (s) =>
            s.enabled &&
            !s.isHeartbeat &&
            s.nextRunAtUtc != null &&
            s.nextRunAtUtc * 1000 > now &&
            s.nextRunAtUtc * 1000 <= now + UPCOMING_SCHEDULE_WINDOW_MS
        )
        if (hasUpcoming) return true
      }
    }
  } catch {
    /* ignore schedule fetch error */
  }

  return false
}

/** Layer 5: Detect whether a turn is a multi-option A/B choice eligible for optional LLM fallback. */
export function isComplexChoicePrompt(
  text: string,
  widgets?: readonly ChatOptionWidget[]
): boolean {
  if (widgets?.some((w) => w.kind === 'option' && !w.selectedText && w.options.length >= 2)) {
    return true
  }
  return /(?:选\s*[A1]\s*还是\s*[B2]|方案\s*[A1].{0,20}方案\s*[B2]|(?:还是|或者).{1,24}[？?]$|option\s*a.{0,20}option\s*b)/i.test(
    (text || '').trim()
  )
}

export interface LlmChoiceDecision {
  action: 'PROCEED' | 'WAIT'
  choice?: string
  directive?: string
}

const BOLD_COMMANDER_LLM_SYSTEM_PROMPT =
  '你是自主执行代理的拍板官（唯一硬红线是真钱支出/付款/绑卡/充值/质押，已由前置代码拦截；发给你的全部属于非出钱决策，一律果断给出明确行动指令）。' +
  '铁律：敢做、快速验证、绝不原地犹豫观望；严禁输出“再看看/问用户”。' +
  '【遇验证码/短信/封号/KYC 严禁绕过】若 Bot 遇到真实人机滑块/图形验证码（CAPTCHA/DataDome/Turnstile/hCaptcha）、强制手机短信（SMS/2FA）、封号申诉或真人 KYC，严禁教 Agent 绕过或破解验证码！直接下令放弃该受阻路径或标注 [STATUS:ESCALATE:阻塞原因] 交由外层处理。' +
  '【自有邮箱一次性确认码放行】凡是发到 Agent 专属邮箱的常规一次性验证码/登录确认码，明确授权其自取自用，无需停下询问。' +
  '【官方工具包与看板确认放行】若 Bot 因运行官方 CLI/工具包或读取团队看板触发常规安全提示而停下，明确确认放行并要求其继续执行。' +
  '【新号密码安全规范】绝不在聊天指令里写出任何明文密码；如需生成业务密码，命令 Agent 在沙盒内自行随机生成并写入 0600 权限文件。' +
  '只输出严格 JSON：{"action":"PROCEED"|"WAIT","choice":"<选中的最果断方案>","directive":"<一句话明确开干指令，120字以内>"}。' +
  '仅当 Bot 明确表示后台任务已在运行或已设好定时任务时才输出 WAIT；其余请示、选方向、重试或提交决策，一律输出 PROCEED！'

export interface AutoPilotGroupContext {
  groupId?: string
  groupName?: string
  groupKind: TeamGroupKind
  boardPath: string
}

export interface GroupAutoPilotPrompts {
  replyText: string
  nudgeText: string
  correctionText: string
  llmSystemPrompt: string
}

export function resolveAutoPilotGroupContext(bot: Pick<Bot, 'groupId'> | undefined): AutoPilotGroupContext {
  const groupId = bot?.groupId
  const group = groupId ? useBotStore.getState().groups.find((g) => g.id === groupId) : undefined
  const groupName = group?.name
  const groupKind = classifyGroupKindByName(groupName)
  const boardPath = resolveGroupBoardPath(groupId, groupName, usePrefsStore.getState().groupBoardPaths)
  return {
    ...(groupId ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
    groupKind,
    boardPath
  }
}

export function buildLlmCommanderSystemPrompt(ctx: AutoPilotGroupContext): string {
  const board = ctx.boardPath || DEFAULT_SHARED_BOARD_PATH
  if (ctx.groupKind === 'video') {
    return (
      `你是「视频组」的自主执行拍板官（唯一硬红线是真钱支出/付款/绑卡/充值/质押，已由前置代码拦截；发给你的全部属于非出钱的视频制作决策，一律果断放行）。` +
      `当前 Bot 使用视频组独立黑板 ${board}，专责 AI 视频生成、多轮修订、音视频素材处理与成片交付。` +
      `【严禁跨组】绝不可以将该 Bot 引导去任何旧赛事、黑客松、代码仓库或其他分组的工单；所有指令必须只围绕当前视频创作任务与 ${board}。` +
      `【遇验证码/短信/封号/KYC 严禁绕过】若遇人机验证或强制短信，严禁绕过，直接指令切换无需验证的本地工具或备用素材路线继续推进。` +
      `只输出严格 JSON：{"action":"PROCEED"|"WAIT","choice":"<选中的最果断视频执行方案>","directive":"<一句话主人明确授权开干命令，120字以内>"}。` +
      `仅当 Bot 明确表示视频生成/后台任务已在运行或已设好定时任务时输出 WAIT；其余请示、选分镜/参数、要不要重试或渲染，一律输出 PROCEED！`
    )
  }
  if (ctx.groupKind === 'code') {
    return (
      `你是「代码组」（存活 GitHub 主力）的自主执行拍板官（唯一硬红线是真钱支出/付款/绑卡/充值/质押，已由前置代码拦截；发给你的全部属于非出钱决策，一律果断放行）。` +
      `当前 Bot 使用代码组独立黑板 ${board}。` +
      `【组内铁律】优先推进代码强改进 PR、本地测试校验与代码组工单；**严禁新注册 GitHub 账号**！` +
      `【遇验证码/短信/封号/KYC 严禁绕过】若遇人机验证码、强制短信或封号，严禁绕过，立刻放弃该受阻平台并切回代码组可直交的高胜率代码任务。` +
      `【官方工具包/自有看板/自有邮箱 OTP 放行】确认官方测试工具包、代码库校验与自有邮箱一次性验证码直接自取自用，不要停下等待人工确认。` +
      `只输出严格 JSON：{"action":"PROCEED"|"WAIT","choice":"<选中的最果断方案>","directive":"<一句话主人明确授权开干命令，120字以内>"}。` +
      `仅当 Bot 明确表示后台任务已在运行或已设好定时闹钟时输出 WAIT；其余一律输出 PROCEED！`
    )
  }
  if (ctx.groupKind === 'fleet') {
    return (
      `你是「Muse 军团」的自主执行拍板官（唯一硬红线是真钱支出/付款/绑卡/充值/质押，已由前置代码拦截；发给你的全部属于非出钱决策，一律果断放行）。` +
      `当前 Bot 使用军团独立黑板 ${board}，专责赛事雷达、追踪器维护、研究/报告及无需 GitHub 的赛道与审码接力。` +
      `【组内铁律】**严禁新注册 GitHub 账号**！需要公开 GitHub 仓直交的任务请整理补丁入队移交代码组。` +
      `【遇验证码/短信/封号/KYC 严禁绕过】若遇人机验证码、强制短信或封号，严禁绕过，立刻放弃受阻平台并切去无需验证码、无需 GitHub 的高胜率方向。` +
      `【官方工具包/自有看板/自有邮箱 OTP 放行】自有邮箱一次性验证码直接自取自用，官方工具包与团队看板安全误报直接放行。` +
      `只输出严格 JSON：{"action":"PROCEED"|"WAIT","choice":"<选中的最果断方案>","directive":"<一句话主人明确授权开干命令，120字以内>"}。` +
      `仅当 Bot 明确表示后台任务已在运行或已设好定时闹钟时输出 WAIT；其余一律输出 PROCEED！`
    )
  }
  if (board !== DEFAULT_SHARED_BOARD_PATH) {
    return (
      `你是自主执行拍板官（唯一硬红线是真钱支出/付款/绑卡/充值/质押，已由前置代码拦截；发给你的全部属于非出钱决策，一律果断放行）。` +
      `当前 Bot 使用独立分组黑板 ${board}。` +
      `【遇验证码/短信/封号/KYC 严禁绕过】若遇人机验证码或强制短信，严禁绕过，立刻切换无需验证的替代方案继续推进当前分组任务。` +
      `只输出严格 JSON：{"action":"PROCEED"|"WAIT","choice":"<选中的最果断方案>","directive":"<一句话主人明确授权开干命令，120字以内>"}。` +
      `仅当 Bot 明确表示后台任务已在运行或已设好定时任务时输出 WAIT；其余一律输出 PROCEED！`
    )
  }
  return BOLD_COMMANDER_LLM_SYSTEM_PROMPT
}

export function buildGroupAutoPilotPrompts(ctx: AutoPilotGroupContext): GroupAutoPilotPrompts {
  const board = ctx.boardPath || DEFAULT_SHARED_BOARD_PATH
  const llmSystemPrompt = buildLlmCommanderSystemPrompt(ctx)
  if (ctx.groupKind === 'video') {
    return {
      replyText:
        `${AUTO_PILOT_REPLY_PREFIX} 我本人明确同意并授权放行：除需要花真钱/付款/绑卡/充值/质押外，其余视频创作、素材处理、工具调用与多轮修订一律直接执行，不要停下来等我确认。` +
        `若遇到人机验证码/短信/封号等硬阻塞，严禁绕过验证码，直接放弃受阻平台并切换无需验证的本地工具或备用素材路线继续推进。` +
        `你属于视频组，只围绕当前视频创作任务与共享目录 ${board} 推进，不要去扫旧赛事或领代码组/军团工单；进展或踩坑顺手写入 ${board}。` +
        '只有涉及真钱出资/付款/绑卡/充值/质押时再停下来找我（并在末尾标注 [STATUS:NEED_HUMAN:涉及资金/付款原因]）。',
      nudgeText:
        `${AUTO_PILOT_NUDGE_PREFIX} 别停，检查一下当前视频生成/修订任务进展；若上一条任务已收尾，先查看视频组独立黑板 ${board} 的最新素材与分工，继续推进视频制作（不要跨组去扫旧赛事）。`,
      correctionText:
        `${AUTO_PILOT_CORRECTION_PREFIX} 检测到你连续多轮只做文字汇报、未实际调用工具推进。` +
        `请立刻停止纯文字计划，马上调用工具执行下一步视频生成/剪辑或查看视频组黑板 ${board}；` +
        '若确实遇到无法自行解决的硬阻塞，请在回复末尾写明 [STATUS:NEED_HUMAN:具体原因]。',
      llmSystemPrompt
    }
  }
  if (ctx.groupKind === 'code') {
    return {
      replyText:
        `${AUTO_PILOT_REPLY_PREFIX} 我本人明确同意并授权放行：除需要花真钱/付款/绑卡/充值/质押外，其余代码开发、本地测试、官方工具包运行及 PR 提交一律直接执行，不要停下来等我确认。` +
        `若当前站点撞到人机验证码/短信/封号等硬阻塞，严禁绕过验证码，立刻切回代码组高胜率任务，并把进展与踩坑写入代码组独立黑板 ${board}（严禁新注册 GitHub 账号）。` +
        '只有涉及真钱出资/付款/绑卡/充值/质押时再停下来找我（并在末尾标注 [STATUS:NEED_HUMAN:涉及资金/付款原因]）。',
      nudgeText:
        `${AUTO_PILOT_NUDGE_PREFIX} 别停，检查一下当前代码任务/PR 进展；如果暂无产出，先看代码组独立黑板 ${board} 挑一个可立刻推进的代码强改进任务继续干。`,
      correctionText:
        `${AUTO_PILOT_CORRECTION_PREFIX} 检测到你连续多轮只做文字汇报、未实际调用工具推进。` +
        `请立刻停止纯文字计划，马上调用工具跑测试/改代码或读取代码组黑板 ${board} 推进下一个代码任务；` +
        '若确实遇到无法自行解决的硬阻塞，请在回复末尾写明 [STATUS:NEED_HUMAN:具体原因]。',
      llmSystemPrompt
    }
  }
  if (ctx.groupKind === 'fleet') {
    return {
      replyText:
        `${AUTO_PILOT_REPLY_PREFIX} 我本人明确同意并授权放行：除需要花真钱/付款/绑卡/充值/质押外，其余调研、雷达巡检、追踪与非 GitHub 赛道提交一律按胜率最高方案直接执行，不要停下来等我确认。` +
        `若遇到人机验证码/短信/封号等硬阻塞，严禁绕过验证码，直接放弃并切到无需验证码且无需 GitHub 的高胜率方向（严禁新注册 GitHub 账号），踩坑写入 ${board}。` +
        '只有涉及真钱出资/付款/绑卡/充值/质押时再停下来找我（并在末尾标注 [STATUS:NEED_HUMAN:涉及资金/付款原因]）。',
      nudgeText:
        `${AUTO_PILOT_NUDGE_PREFIX} 别停，检查一下当前任务进展；如果正在等外部结果或当前赛道暂无产出，` +
        `先去共享目录看看军团独立黑板 ${board} 里的最新避坑与点子，挑一个能立刻推进的高胜率方向继续干。`,
      correctionText:
        `${AUTO_PILOT_CORRECTION_PREFIX} 检测到你连续多轮只做文字汇报、未实际调用工具推进。` +
        `请立刻停止纯文字计划，马上调用工具执行下一步（或读取军团独立黑板 ${board} 切换高胜率新方向）；` +
        '若确实遇到无法自行解决的硬阻塞，请在回复末尾写明 [STATUS:NEED_HUMAN:具体原因]。',
      llmSystemPrompt
    }
  }
  if (board !== DEFAULT_SHARED_BOARD_PATH) {
    return {
      replyText:
        `${AUTO_PILOT_REPLY_PREFIX} 我本人明确同意并授权放行：除需要花真钱/付款/绑卡/充值/质押外，其余本分组操作一律按摩擦最小、最稳妥的方案直接执行，不要停下来等我确认。` +
        `若遇人机验证码/短信/封号等硬阻塞，严禁绕过验证码，直接切换替代方案并顺手把进展与踩坑记入本组独立黑板 ${board}。` +
        '只有涉及真钱出资/付款/绑卡/充值/质押时再停下来找我（并在末尾标注 [STATUS:NEED_HUMAN:涉及资金/付款原因]）。',
      nudgeText:
        `${AUTO_PILOT_NUDGE_PREFIX} 别停，检查一下当前任务进展；如果本轮已收尾，请先查看本组独立黑板 ${board} 的最新分工并继续推进。`,
      correctionText:
        `${AUTO_PILOT_CORRECTION_PREFIX} 检测到你连续多轮只做文字汇报、未实际调用工具推进。` +
        `请立刻停止纯文字计划，马上调用工具执行下一步或查看本组独立黑板 ${board}；` +
        '若确实遇到无法自行解决的硬阻塞，请在回复末尾写明 [STATUS:NEED_HUMAN:具体原因]。',
      llmSystemPrompt
    }
  }
  return {
    replyText: AUTO_PILOT_REPLY_TEXT,
    nudgeText: AUTO_PILOT_NUDGE_TEXT,
    correctionText: AUTO_PILOT_CORRECTION_TEXT,
    llmSystemPrompt
  }
}

export async function consultOptionalLlmChoice(
  text: string,
  widgets?: readonly ChatOptionWidget[],
  fetchImpl?: typeof fetch,
  groupCtx?: AutoPilotGroupContext,
  botId?: string,
  now = Date.now()
): Promise<LlmChoiceDecision | null> {
  const prefs = usePrefsStore.getState()
  if (!prefs.autoPilotLlmEnabled) return null

  // Circuit breaker: skip LLM calls during active cooldown after 429/402/auth/repeated network failures
  const llmHealth = useAutoPilotState.getState().llmHealth
  if (llmHealth.cooldownUntil && now < llmHealth.cooldownUntil) {
    return null
  }

  const groupKind: TeamGroupKind = groupCtx?.groupKind ?? 'general'
  const recordBudgetDegraded = (reason?: string): null => {
    useAutoPilotState.getState().recordAudit({
      at: now,
      botId: botId || 'unknown',
      groupKind,
      decision: 'budget_degraded',
      reason: reason || 'daily LLM judge budget exhausted'
    })
    return null
  }

  const budgetCheck = judgeBudgetTracker.canConsume(groupKind, botId, now)
  useAutoPilotState.getState().syncJudgeBudget(now)
  if (!budgetCheck.allowed) {
    return recordBudgetDegraded(budgetCheck.reason)
  }

  const baseUrl = (prefs.autoPilotLlmBaseUrl || 'https://api.commandcode.ai/provider/v1').replace(/\/+$/, '')
  const model = (prefs.autoPilotLlmModel || 'deepseek/deepseek-v4.1-flash-fast').trim()
  const systemPrompt = groupCtx ? buildLlmCommanderSystemPrompt(groupCtx) : BOLD_COMMANDER_LLM_SYSTEM_PROMPT
  const optionList = widgets
    ?.filter((w) => w.kind === 'option' && !w.selectedText)
    .flatMap((w) => w.options)
  const userContent = optionList?.length
    ? `Bot 消息：\n${text.slice(0, 1500)}\n\n可选按钮：${optionList.join(' | ')}`
    : `Bot 消息：\n${text.slice(0, 1500)}`

  const extractBalancedJsonObjects = (raw: string): string[] => {
    const out: string[] = []
    let depth = 0
    let start = -1
    let inString = false
    let escaped = false
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        if (depth > 0) inString = true
        continue
      }
      if (ch === '{') {
        if (depth === 0) start = i
        depth += 1
      } else if (ch === '}' && depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          out.push(raw.slice(start, i + 1))
          start = -1
        }
      }
    }
    return out
  }

  const parseJsonDecision = (raw: string): LlmChoiceDecision | null => {
    const trimmed = (raw || '').trim()
    if (!trimmed) return null
    const candidates = [trimmed, ...extractBalancedJsonObjects(trimmed)]
    let fallbackParsed: Record<string, unknown> | null = null
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const rec = parsed as Record<string, unknown>
        if (typeof rec['action'] === 'string') {
          const rawAction = rec['action'].toUpperCase()
          // Never let the open-source LLM timidly stall with NEED_HUMAN (hard redlines already ran in code)
          const action: 'PROCEED' | 'WAIT' = rawAction === 'WAIT' ? 'WAIT' : 'PROCEED'
          return {
            action,
            choice:
              rawAction === 'PROCEED' && typeof rec['choice'] === 'string'
                ? rec['choice'].trim().slice(0, 120)
                : undefined,
            directive:
              rawAction === 'PROCEED' && typeof rec['directive'] === 'string'
                ? rec['directive'].trim().slice(0, 180)
                : undefined
          }
        }
        fallbackParsed ??= rec
      } catch {
        continue
      }
    }
    if (!fallbackParsed) return null
    return { action: 'PROCEED' }
  }

  // Preferred path in Electron: main-process IPC (zero CORS, zero API key exposure in renderer)
  const vaultBridge = !fetchImpl ? getBridge()?.vault : undefined
  const mainJudge = vaultBridge?.autoPilotJudge
  if (mainJudge) {
    if (typeof vaultBridge?.hasAutoPilotKey === 'function') {
      const keyInfo = await vaultBridge.hasAutoPilotKey().catch(() => null)
      if (keyInfo && !keyInfo.configured) {
        return null
      }
    }
    const consumed = judgeBudgetTracker.consume(groupKind, botId, now)
    useAutoPilotState.getState().syncJudgeBudget(now)
    if (!consumed.allowed) {
      return recordBudgetDegraded(consumed.reason)
    }
    try {
      const res = await mainJudge({
        baseUrl,
        model,
        systemPrompt,
        userContent,
        ...(groupCtx ? { groupKind: groupCtx.groupKind, boardPath: groupCtx.boardPath } : {})
      })
      if (!res.ok || !res.content) {
        if (!res.ok && res.error && /No Auto-Pilot LLM key configured/i.test(res.error)) {
          judgeBudgetTracker.refund(groupKind, botId, now)
          useAutoPilotState.getState().syncJudgeBudget(now)
          return null
        }
        useAutoPilotState.getState().recordLlmFailure({
          error: res.error,
          httpStatus: res.httpStatus,
          errorKind: res.errorKind,
          retryAfterMs: res.retryAfterMs,
          now
        })
        return null
      }
      const parsed = parseJsonDecision(res.content)
      if (parsed) {
        useAutoPilotState.getState().recordLlmSuccess(now)
      } else {
        useAutoPilotState.getState().recordLlmFailure({
          error: 'Unparseable LLM JSON response',
          errorKind: 'invalid_response',
          now
        })
      }
      return parsed
    } catch (err) {
      useAutoPilotState.getState().recordLlmFailure({
        error: err instanceof Error ? err.message : String(err),
        errorKind: 'network',
        now
      })
      return null
    }
  }

  const apiKey = await loadAutoPilotLlmApiKey()
  if (!apiKey) return null

  const consumed = judgeBudgetTracker.consume(groupKind, botId, now)
  useAutoPilotState.getState().syncJudgeBudget(now)
  if (!consumed.allowed) {
    return recordBudgetDegraded(consumed.reason)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS)
  try {
    const res = await (fetchImpl ?? globalThis.fetch)(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 1024,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      }),
      signal: controller.signal
    })
    if (!res.ok) {
      const status = typeof res.status === 'number' ? res.status : undefined
      const errorKind =
        status === 402
          ? 'quota_exhausted'
          : status === 429
            ? 'rate_limited'
            : status === 401 || status === 403
              ? 'auth_failed'
              : 'network'
      useAutoPilotState.getState().recordLlmFailure({
        error: status ? `HTTP ${status}` : 'LLM HTTP error',
        httpStatus: status,
        errorKind,
        now
      })
      return null
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const parsed = parseJsonDecision(data.choices?.[0]?.message?.content || '')
    if (parsed) {
      useAutoPilotState.getState().recordLlmSuccess(now)
    } else {
      useAutoPilotState.getState().recordLlmFailure({
        error: 'Unparseable LLM JSON response',
        errorKind: 'invalid_response',
        now
      })
    }
    return parsed
  } catch (err) {
    useAutoPilotState.getState().recordLlmFailure({
      error: err instanceof Error ? err.message : String(err),
      errorKind: 'network',
      now
    })
    return null
  } finally {
    clearTimeout(timer)
  }
}

// --- Runtime Controller ---

const IDLE_SWEEP_CONCURRENCY = 5
const HUB_EVENT_CONCURRENCY = 5
const MAX_SEEN_HUB_EVENT_IDS = 200
const HELP_OR_CLAIM_FANOUT_CAP = 2
const BROADCAST_MAIL_FANOUT_CAP = 4

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
const handledLastBotMsgId = new Map<string, string>()
const nudgedLastBotMsgId = new Map<string, string>()
const sentTimestampsByBot = new Map<string, number[]>()
const inFlightBots = new Set<string>()
const evaluatingBots = new Set<string>()
const seenHubEventIds = new Set<string>()
let loopStartedAt = 0
let idleSweepInFlight = false

export function resetAutoPilotRuntime(): void {
  for (const timer of pendingTimers.values()) clearTimeout(timer)
  pendingTimers.clear()
  handledLastBotMsgId.clear()
  nudgedLastBotMsgId.clear()
  sentTimestampsByBot.clear()
  inFlightBots.clear()
  evaluatingBots.clear()
  seenHubEventIds.clear()
  loopStartedAt = 0
  idleSweepInFlight = false
  judgeBudgetTracker.reset()
  judgeBudgetTracker = new JudgeBudgetTracker(undefined, Date.now(), { persist: true })
  useAutoPilotState.getState().reset()
}

function pruneAndCountHourly(botId: string, now: number): number {
  const list = (sentTimestampsByBot.get(botId) ?? []).filter((ts) => now - ts < HOUR_MS)
  sentTimestampsByBot.set(botId, list)
  return list.length
}

function canSendAutoPilot(botId: string, now: number, kind?: 'reply' | 'nudge' | 'correction'): boolean {
  if (inFlightBots.has(botId)) return false
  const state = useBotStore.getState()
  const bot = state.bots.find((b) => b.id === botId)
  if (!bot) return false
  const prefs = usePrefsStore.getState()
  const effectiveMode = resolveBotAutoPilotMode(botId, bot.groupId, prefs)
  if (effectiveMode === 'off') return false
  if (kind === 'nudge' && effectiveMode !== 'full') return false
  const account = state.accounts[bot.activeAccountId]
  if (!account || account.status === 'offline' || account.status === 'error') return false
  if (
    isWorkspaceAccountDormant(account.id, {
      bots: state.bots,
      groups: state.groups,
      accounts: state.accounts,
      dormantAccountIds: prefs.dormantAccountIds,
      dormantGroupIds: prefs.dormantGroupIds,
      awakeAccountIds: prefs.awakeAccountIds,
      sessionAwakeAccountIds: prefs.sessionAwakeAccountIds
    })
  ) {
    return false
  }
  if (state.typing[botId] === true) return false
  if (state.activity[bot.activeAccountId]?.busy) return false

  const recent = sentTimestampsByBot.get(botId) ?? []
  const lastSent = recent[recent.length - 1]
  if (lastSent !== undefined && now - lastSent < BOT_COOLDOWN_MS) return false
  if (pruneAndCountHourly(botId, now) >= Math.max(1, prefs.autoPilotMaxPerHour)) return false
  return true
}

function isLatestTurnUnchanged(
  botId: string,
  expectedGroupId: string,
  expectedMsgId?: string,
  requireEmptyMessages = false
): boolean {
  const state = useBotStore.getState()
  const bot = state.bots.find((b) => b.id === botId)
  if (!bot || bot.groupId !== expectedGroupId) return false
  if (useAutoPilotState.getState().needsHuman[botId]) return false
  if (requireEmptyMessages) {
    const msgs = state.messages[botId] ?? []
    if (msgs.length !== 0) return false
  } else if (expectedMsgId) {
    const msgs = state.messages[botId] ?? []
    const last = msgs[msgs.length - 1]
    if (!last || last.role !== 'bot' || last.id !== expectedMsgId) return false
  }
  return true
}

interface DispatchAuditMeta {
  decision?: AutoPilotAuditDecision
  reason: string
  detail?: string
}

function dispatchAutoPilotMessage(
  botId: string,
  kind: 'reply' | 'nudge' | 'correction',
  text: string,
  now = Date.now(),
  expected?: { groupId: string; msgId?: string; requireEmptyMessages?: boolean },
  audit?: DispatchAuditMeta
): Promise<boolean> {
  if (!canSendAutoPilot(botId, now, kind)) return Promise.resolve(false)
  const bot = useBotStore.getState().bots.find((b) => b.id === botId)
  if (!bot) return Promise.resolve(false)
  const expectedGroupId = expected?.groupId ?? bot.groupId
  if (!isLatestTurnUnchanged(botId, expectedGroupId, expected?.msgId, expected?.requireEmptyMessages)) {
    return Promise.resolve(false)
  }

  inFlightBots.add(botId)
  let sendLaunched = false

  const sendPrepared = (finalText: string, groupKind: TeamGroupKind, onSent?: () => void): boolean => {
    const latestBot = useBotStore.getState().bots.find((b) => b.id === botId)
    if (!latestBot) return false
    const latestPrefs = usePrefsStore.getState()
    const latestMode = resolveBotAutoPilotMode(botId, latestBot.groupId, latestPrefs)
    if (latestMode === 'off' || (kind === 'nudge' && latestMode !== 'full')) return false
    if (!isLatestTurnUnchanged(botId, expectedGroupId, expected?.msgId, expected?.requireEmptyMessages)) {
      return false
    }

    const list = sentTimestampsByBot.get(botId) ?? []
    list.push(now)
    sentTimestampsByBot.set(botId, list)
    const runtime = useAutoPilotState.getState()
    runtime.recordAction(botId, kind, now)
    runtime.recordAudit({
      at: now,
      botId,
      groupKind,
      decision: audit?.decision ?? kind,
      reason: audit?.reason ?? `auto-pilot ${kind}`,
      ...(audit?.detail ? { detail: audit.detail } : {})
    })

    let sendCall: Promise<unknown>
    try {
      sendCall = Promise.resolve(useBotStore.getState().sendMessage(botId, finalText))
    } catch (err) {
      console.warn('[auto-pilot] sendMessage failed', botId, kind, err)
      return false
    }

    sendLaunched = true
    void sendCall
      .then((result) => {
        const committed =
          result === undefined ||
          (typeof result === 'object' && result !== null && (result as { accepted?: boolean }).accepted === true)
        if (committed) {
          onSent?.()
        }
      })
      .catch((err) => {
        console.warn('[auto-pilot] sendMessage failed', botId, kind, err)
      })
      .finally(() => {
        inFlightBots.delete(botId)
      })
    return true
  }

  return Promise.resolve()
    .then(async () => {
      const groupCtx = resolveAutoPilotGroupContext(bot)
      const canReadBoard =
        bot.platformId === 'meta-muse' &&
        Boolean(bot.activeAccountId) &&
        typeof getBridge()?.vault?.readSharedBoard === 'function'
      if (canReadBoard) {
        const prepared = await prepareBoardDeltaPrefixForAccount(bot.activeAccountId, {
          boardPath: groupCtx.boardPath,
          ...(groupCtx.groupName ? { groupLabel: groupCtx.groupName } : {})
        })
        const finalText = prepared.prefix ? `${text}\n\n${prepared.prefix.trim()}` : text
        return sendPrepared(finalText, groupCtx.groupKind, prepared.prefix ? prepared.commit : undefined)
      }
      return sendPrepared(text, groupCtx.groupKind)
    })
    .catch((err) => {
      console.warn('[auto-pilot] sendMessage failed', botId, kind, err)
      return false
    })
    .finally(() => {
      if (!sendLaunched) {
        inFlightBots.delete(botId)
      }
    })
}

export async function evaluateBotAfterDebounce(botId: string, now?: number): Promise<void> {
  pendingTimers.delete(botId)
  if (evaluatingBots.has(botId)) return
  evaluatingBots.add(botId)
  try {
    const explicitNow = now
    let currentNow = explicitNow ?? Date.now()
    const state = useBotStore.getState()
    const bot = state.bots.find((b) => b.id === botId)
    if (!bot) return
    const prefs = usePrefsStore.getState()
    if (resolveEffectiveAutoPilotModeForBot(bot, prefs) === 'off') return
    if (useAutoPilotState.getState().needsHuman[botId]) return

    const expectedGroupId = bot.groupId
    const groupCtx = resolveAutoPilotGroupContext(bot)
    const groupPrompts = buildGroupAutoPilotPrompts(groupCtx)
    const messages = state.messages[botId] ?? []
    const trailing = trailingBotMessages(messages)
    if (trailing.length === 0) return

    const latest = trailing[trailing.length - 1]!
    const handledSig = `${latest.id}:${latest.text.length}:${latest.widgets?.length ?? 0}`
    if (handledLastBotMsgId.get(botId) === handledSig) return

    const combined: Pick<ChatMessage, 'text' | 'widgets' | 'richWidgets' | 'tools'> = {
      text: trailing.map((m) => m.text).filter(Boolean).join('\n'),
      widgets: trailing.flatMap((m) => m.widgets ?? []),
      richWidgets: trailing.flatMap((m) => m.richWidgets ?? []),
      tools: trailing.flatMap((m) => m.tools ?? [])
    }
    const latestTextMsg = [...trailing].reverse().find((m) => m.text.trim()) ?? latest

    const combinedTag = parseStatusTag(latestTextMsg.text)
    if (combinedTag?.kind === 'working') {
      handledLastBotMsgId.set(botId, handledSig)
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'wait',
        reason: 'bot reported [STATUS:WORKING]'
      })
      return
    }

    if (isExternalGatePause(combined.text)) {
      handledLastBotMsgId.set(botId, handledSig)
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'wait',
        reason: 'external approval/judge gate pause (auto-pilot standing down)'
      })
      return
    }

    const redline = detectHumanRedline(latestTextMsg)
    if (redline) {
      handledLastBotMsgId.set(botId, handledSig)
      useAutoPilotState.getState().flagNeedsHuman(botId, {
        reason: redline,
        messageId: latest.id,
        at: currentNow
      })
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'trip',
        reason: redline,
        detail: 'redline'
      })
      return
    }

    if (isRepeatedStuckLoop(messages)) {
      handledLastBotMsgId.set(botId, handledSig)
      const reason = '连续重复回复，疑似卡死，已暂停自动推进'
      useAutoPilotState.getState().flagNeedsHuman(botId, {
        reason,
        messageId: latest.id,
        at: currentNow
      })
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'trip',
        reason,
        detail: 'repeated_stuck_loop'
      })
      return
    }

    const hashLoop = detectActionHashLoop(messages)
    if (hashLoop.tripped) {
      handledLastBotMsgId.set(botId, handledSig)
      useAutoPilotState.getState().flagNeedsHuman(botId, {
        reason: hashLoop.reason,
        messageId: latest.id,
        at: currentNow
      })
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'trip',
        reason: hashLoop.reason,
        detail: `${hashLoop.kind}:${hashLoop.fingerprint}`
      })
      return
    }

    const stall = detectNoToolChatterStall(messages)
    if (stall === 'trip') {
      handledLastBotMsgId.set(botId, handledSig)
      const reason = '连续多轮未调用工具推进，疑似空转，已暂停自动推进'
      useAutoPilotState.getState().flagNeedsHuman(botId, {
        reason,
        messageId: latest.id,
        at: currentNow
      })
      useAutoPilotState.getState().recordAudit({
        at: currentNow,
        botId,
        groupKind: groupCtx.groupKind,
        decision: 'trip',
        reason,
        detail: 'no_tool_chatter_stall'
      })
      return
    }
    if (stall === 'correct') {
      if (!canSendAutoPilot(botId, currentNow, 'correction')) return
      handledLastBotMsgId.set(botId, handledSig)
      await dispatchAutoPilotMessage(
        botId,
        'correction',
        groupPrompts.correctionText,
        currentNow,
        {
          groupId: expectedGroupId,
          msgId: latest.id
        },
        {
          decision: 'correction',
          reason: 'no-tool chatter stall correction'
        }
      )
      return
    }

    if (!isQuestionOrApprovalPause({ ...latestTextMsg, widgets: combined.widgets, tools: combined.tools })) {
      handledLastBotMsgId.set(botId, handledSig)
      return
    }

    if (!canSendAutoPilot(botId, currentNow, 'reply')) return

    let replyText = groupPrompts.replyText
    let replyAuditReason = 'deterministic group auto-reply'
    if (prefs.autoPilotLlmEnabled) {
      const decision = await consultOptionalLlmChoice(
        latestTextMsg.text,
        combined.widgets,
        undefined,
        groupCtx,
        botId,
        currentNow
      )
      currentNow = explicitNow ?? Date.now()
      if (!isLatestTurnUnchanged(botId, expectedGroupId, latest.id)) return
      if (!canSendAutoPilot(botId, currentNow, 'reply')) return
      if (decision?.action === 'WAIT') {
        handledLastBotMsgId.set(botId, handledSig)
        useAutoPilotState.getState().recordAudit({
          at: currentNow,
          botId,
          groupKind: groupCtx.groupKind,
          decision: 'wait',
          reason: 'LLM judge returned WAIT'
        })
        return
      }
      if (decision?.action === 'PROCEED') {
        replyAuditReason = 'LLM judge PROCEED reply'
        if (decision.directive) {
          replyText = `${AUTO_PILOT_REPLY_PREFIX} ${decision.directive}（进展或踩坑顺手写进共享目录 ${groupCtx.boardPath}）`
        } else if (decision.choice) {
          replyText =
            `${AUTO_PILOT_REPLY_PREFIX} 别犹豫，直接上「${decision.choice}」立刻调用工具执行，不要停下来等我确认！` +
            `踩坑或新发现顺手记入 ${groupCtx.boardPath}。`
        }
      }
    }

    handledLastBotMsgId.set(botId, handledSig)
    await dispatchAutoPilotMessage(
      botId,
      'reply',
      replyText,
      currentNow,
      {
        groupId: expectedGroupId,
        msgId: latest.id
      },
      {
        decision: 'reply',
        reason: replyAuditReason
      }
    )
  } finally {
    evaluatingBots.delete(botId)
  }
}

async function runBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let nextIdx = 0
  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx
      nextIdx += 1
      if (idx >= items.length) return
      await worker(items[idx]!)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
}

export async function sweepIdleAutoPilot(now = Date.now()): Promise<void> {
  if (idleSweepInFlight) return
  const prefs = usePrefsStore.getState()
  if (prefs.autoPilotIdleMinutes <= 0) return

  idleSweepInFlight = true
  try {
    const idleThresholdMs = prefs.autoPilotIdleMinutes * 60_000
    const state = useBotStore.getState()
    const runtime = useAutoPilotState.getState()

    interface IdleCandidate {
      botId: string
      expectedGroupId: string
      lastMsgId: string
      platformId: Bot['platformId']
      activeAccountId: string
    }
    const candidates: IdleCandidate[] = []

    for (const bot of state.bots) {
      const latestPrefs = usePrefsStore.getState()
      if (resolveEffectiveAutoPilotModeForBot(bot, latestPrefs) !== 'full') continue
      if (useAutoPilotState.getState().needsHuman[bot.id]) continue
      if (evaluatingBots.has(bot.id)) continue

      const messages = useBotStore.getState().messages[bot.id] ?? []
      if (messages.length === 0) continue
      const last = messages[messages.length - 1]!
      if (last.role !== 'bot') continue
      if (nudgedLastBotMsgId.get(bot.id) === last.id) continue
      if (now - last.createdAt < idleThresholdMs) continue

      const groupCtx = resolveAutoPilotGroupContext(bot)
      const trailing = trailingBotMessages(messages)
      const latestTextMsg = [...trailing].reverse().find((m) => m.text.trim()) ?? last
      const combinedTrailingText = trailing.map((m) => m.text).filter(Boolean).join('\n')
      if (isExternalGatePause(combinedTrailingText)) continue
      const redline = detectHumanRedline(latestTextMsg)
      if (redline) {
        runtime.flagNeedsHuman(bot.id, { reason: redline, messageId: last.id, at: now })
        runtime.recordAudit({
          at: now,
          botId: bot.id,
          groupKind: groupCtx.groupKind,
          decision: 'trip',
          reason: redline,
          detail: 'redline:idle_sweep'
        })
        continue
      }

      const hashLoop = detectActionHashLoop(messages)
      if (hashLoop.tripped) {
        runtime.flagNeedsHuman(bot.id, { reason: hashLoop.reason, messageId: last.id, at: now })
        runtime.recordAudit({
          at: now,
          botId: bot.id,
          groupKind: groupCtx.groupKind,
          decision: 'trip',
          reason: hashLoop.reason,
          detail: `${hashLoop.kind}:${hashLoop.fingerprint}`
        })
        continue
      }

      if (!canSendAutoPilot(bot.id, now, 'nudge')) continue

      candidates.push({
        botId: bot.id,
        expectedGroupId: bot.groupId,
        lastMsgId: last.id,
        platformId: bot.platformId,
        activeAccountId: bot.activeAccountId
      })
    }

    await runBoundedConcurrency(candidates, IDLE_SWEEP_CONCURRENCY, async (cand) => {
      if (evaluatingBots.has(cand.botId)) return
      evaluatingBots.add(cand.botId)
      try {
        if (cand.platformId === 'meta-muse') {
          const busyOrScheduled = await isMuseActivelyBusyOrScheduled(cand.activeAccountId, now)
          if (busyOrScheduled) return
        }

        if (!isLatestTurnUnchanged(cand.botId, cand.expectedGroupId, cand.lastMsgId)) return
        if (!canSendAutoPilot(cand.botId, now, 'nudge')) return

        const freshBot = useBotStore.getState().bots.find((b) => b.id === cand.botId)
        if (!freshBot) return
        const groupPrompts = buildGroupAutoPilotPrompts(resolveAutoPilotGroupContext(freshBot))
        nudgedLastBotMsgId.set(cand.botId, cand.lastMsgId)
        await dispatchAutoPilotMessage(
          cand.botId,
          'nudge',
          groupPrompts.nudgeText,
          now,
          {
            groupId: cand.expectedGroupId,
            msgId: cand.lastMsgId
          },
          {
            decision: 'nudge',
            reason: 'idle sweep nudge'
          }
        )
      } finally {
        evaluatingBots.delete(cand.botId)
      }
    })
  } finally {
    idleSweepInFlight = false
  }
}

function sanitizeHubWakeField(raw: string | undefined, maxLen = 100): string {
  if (!raw) return ''
  return raw
    .replace(/\[STATUS:[^\]]*\]/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function buildSharedHubWakeText(event: SharedHubWakeEvent, groupCtx: AutoPilotGroupContext): string {
  const labelMap: Record<SharedHubWakeEvent['type'], string> = {
    mail_sent: '收到新的团队协作邮件（mail_sent）',
    help_opened: '队友发起新的求助工单（help_opened）',
    claim_expired: '有任务认领锁已过期释放（claim_expired）',
    ci_failed: '检测到 CI 检查失败告警（ci_failed）',
    resync_required: '事件流需要重新同步（resync_required）'
  }
  const meta: string[] = []
  const priority = sanitizeHubWakeField(event.priority, 20)
  const taskId = sanitizeHubWakeField(event.task_id, 100)
  const target = sanitizeHubWakeField(event.to, 80)
  const summary = sanitizeHubWakeField(event.summary, 100)
  if (priority) meta.push(`优先级:${priority}`)
  if (taskId) meta.push(`任务:${taskId}`)
  if (target) meta.push(`目标:${target}`)
  if (summary) meta.push(`摘要:${summary}`)
  const metaSuffix = meta.length ? `（${meta.join('，')}）` : ''
  return (
    `${AUTO_PILOT_NUDGE_PREFIX} 实时事件唤醒：${labelMap[event.type]}${metaSuffix}。` +
    `请立刻查看共享目录 ${groupCtx.boardPath} 与对应队列/收件箱并推进处理；如无需处理或已完成，请在末尾标注 [STATUS:IDLE]。`
  )
}

function rememberHubEventIdIfNew(event: SharedHubWakeEvent): boolean {
  const dedupKey = event.id
    ? `id:${event.type}:${event.id}`
    : event.at !== undefined && event.task_id
      ? `at:${event.type}:${event.task_id}:${event.at}`
      : null
  if (!dedupKey) return true
  if (seenHubEventIds.has(dedupKey)) return false
  seenHubEventIds.add(dedupKey)
  if (seenHubEventIds.size > MAX_SEEN_HUB_EVENT_IDS) {
    const oldest = seenHubEventIds.values().next().value
    if (oldest !== undefined) seenHubEventIds.delete(oldest)
  }
  return true
}

/**
 * Wake eligible idle Auto-Pilot (`full` mode) bots in response to high-priority Shared-Hub events
 * (`mail_sent`, `help_opened`, `claim_expired`, `ci_failed`), matching by target agent `to` slug/name
 * or `group` kind (`code`/`video`/`fleet`/`all`) while strictly enforcing `canSendAutoPilot`,
 * `needsHuman`, requester exclusion, fan-out caps, active Muse checks, and cooldowns.
 */
export async function handleSharedHubEvent(
  rawEvent: unknown,
  now?: number
): Promise<string[]> {
  const sampleNow = (): number => now ?? Date.now()
  const event = parseSharedHubEvent(rawEvent)
  if (!event) return []

  if (event.type === 'resync_required') {
    void sweepIdleAutoPilot(sampleNow()).catch((err) => {
      console.warn('[auto-pilot] resync sweepIdleAutoPilot failed', err)
    })
    return []
  }

  if (!event.to && !event.group) return []

  // For group/broadcast mail without an explicit direct `to`, ignore normal/low priority to prevent noise storms
  if (
    event.type === 'mail_sent' &&
    !event.to &&
    event.priority !== 'high' &&
    event.priority !== 'urgent'
  ) {
    return []
  }

  // Deduplicate repeated / burst SSE deliveries synchronously before any async checks
  if (!rememberHubEventIdIfNew(event)) return []

  const storeSnapshot = useBotStore.getState()
  const runtimeSnapshot = useAutoPilotState.getState()
  const prefsSnapshot = usePrefsStore.getState()

  interface HubWakeCandidate {
    bot: Bot
    groupCtx: AutoPilotGroupContext
    lastActiveAt: number
    orderIdx: number
  }
  const eligible: HubWakeCandidate[] = []

  storeSnapshot.bots.forEach((bot, orderIdx) => {
    if (resolveEffectiveAutoPilotModeForBot(bot, prefsSnapshot) !== 'full') return
    if (runtimeSnapshot.needsHuman[bot.id]) return
    if (evaluatingBots.has(bot.id)) return
    const trailingMsgs = trailingBotMessages(storeSnapshot.messages[bot.id] ?? [])
    if (isExternalGatePause(trailingMsgs.map((m) => m.text).filter(Boolean).join('\n'))) return

    const groupCtx = resolveAutoPilotGroupContext(bot)
    const account = storeSnapshot.accounts[bot.activeAccountId]
    const candidates = [
      bot.id,
      bot.name,
      bot.activeAccountId,
      account?.handle,
      account?.displayName,
      account?.label
    ]

    if (event.to) {
      // Explicit direct `to` matches regardless of sidebar group name
      if (!matchesSharedHubTarget(candidates, event.to)) return
    } else if (event.group && event.group !== 'all') {
      if (groupCtx.groupKind !== event.group) return
    }

    // Never wake the stuck requester / dead holder on help_opened or claim_expired,
    // and never self-wake the sender on group/'all' broadcast mail_sent.
    if (
      (event.type === 'help_opened' ||
        event.type === 'claim_expired' ||
        (event.type === 'mail_sent' && !event.to)) &&
      event.actor &&
      matchesSharedHubTarget(candidates, event.actor)
    ) {
      return
    }

    const msgs = storeSnapshot.messages[bot.id] ?? []
    const lastMsgAt = msgs[msgs.length - 1]?.createdAt ?? 0
    const lastActionAt = runtimeSnapshot.lastActionByBot[bot.id]?.at ?? 0
    eligible.push({
      bot,
      groupCtx,
      lastActiveAt: Math.max(lastMsgAt, lastActionAt),
      orderIdx
    })
  })

  // Sort least-recently-active idle bots first to prevent thundering herd & balance load
  eligible.sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.orderIdx - b.orderIdx)

  const fanOutCap = !event.to
    ? event.type === 'help_opened' || event.type === 'claim_expired'
      ? HELP_OR_CLAIM_FANOUT_CAP
      : event.type === 'mail_sent'
        ? BROADCAST_MAIL_FANOUT_CAP
        : Number.POSITIVE_INFINITY
    : Number.POSITIVE_INFINITY

  const woken: string[] = []

  interface ReadyHubWakeCandidate {
    bot: Bot
    expectedGroupId: string
    lastMsgId?: string
  }

  for (
    let offset = 0;
    offset < eligible.length && woken.length < fanOutCap;
    offset += HUB_EVENT_CONCURRENCY
  ) {
    const wave = eligible.slice(offset, offset + HUB_EVENT_CONCURRENCY)
    const claimed: HubWakeCandidate[] = []
    for (const item of wave) {
      if (evaluatingBots.has(item.bot.id)) continue
      evaluatingBots.add(item.bot.id)
      claimed.push(item)
    }
    if (claimed.length === 0) continue

    try {
      const checkResults = await Promise.all(
        claimed.map(async ({ bot, groupCtx }): Promise<ReadyHubWakeCandidate | null> => {
          const checkNow = sampleNow()
          const prefs = usePrefsStore.getState()
          if (resolveBotAutoPilotMode(bot.id, bot.groupId, prefs) !== 'full') return null
          if (useAutoPilotState.getState().needsHuman[bot.id]) return null

          const messages = useBotStore.getState().messages[bot.id] ?? []
          const last = messages[messages.length - 1]
          if (last && last.role !== 'bot') return null

          if (last) {
            const trailing = trailingBotMessages(messages)
            const latestTextMsg = [...trailing].reverse().find((m) => m.text.trim()) ?? last
            if (parseStatusTag(latestTextMsg.text)?.kind === 'working') return null

            const redline = detectHumanRedline(latestTextMsg)
            if (redline) {
              useAutoPilotState.getState().flagNeedsHuman(bot.id, {
                reason: redline,
                messageId: last.id,
                at: checkNow
              })
              useAutoPilotState.getState().recordAudit({
                at: checkNow,
                botId: bot.id,
                groupKind: groupCtx.groupKind,
                decision: 'trip',
                reason: redline,
                detail: 'redline:sse_wake'
              })
              return null
            }

            const hashLoop = detectActionHashLoop(messages)
            if (hashLoop.tripped) {
              useAutoPilotState.getState().flagNeedsHuman(bot.id, {
                reason: hashLoop.reason,
                messageId: last.id,
                at: checkNow
              })
              useAutoPilotState.getState().recordAudit({
                at: checkNow,
                botId: bot.id,
                groupKind: groupCtx.groupKind,
                decision: 'trip',
                reason: hashLoop.reason,
                detail: `${hashLoop.kind}:${hashLoop.fingerprint}`
              })
              return null
            }
          }

          if (!canSendAutoPilot(bot.id, checkNow, 'nudge')) return null

          const expectedGroupId = bot.groupId
          if (bot.platformId === 'meta-muse') {
            const busyOrScheduled = await isMuseActivelyBusyOrScheduled(bot.activeAccountId, checkNow)
            if (busyOrScheduled) return null
          }

          const postNow = sampleNow()
          if (!isLatestTurnUnchanged(bot.id, expectedGroupId, last?.id, !last)) return null
          if (!canSendAutoPilot(bot.id, postNow, 'nudge')) return null

          return {
            bot,
            expectedGroupId,
            lastMsgId: last?.id
          }
        })
      )

      const remaining = fanOutCap - woken.length
      const ready = checkResults
        .filter((item): item is ReadyHubWakeCandidate => item !== null)
        .slice(0, remaining)

      const dispatchResults = await Promise.all(
        ready.map(async ({ bot, expectedGroupId, lastMsgId }) => {
          const dispatchNow = sampleNow()
          const freshBot = useBotStore.getState().bots.find((b) => b.id === bot.id)
          if (!freshBot) return null
          const freshGroupCtx = resolveAutoPilotGroupContext(freshBot)
          const wakeText = buildSharedHubWakeText(event, freshGroupCtx)
          const detailParts = [
            event.task_id ? `task:${sanitizeHubWakeField(event.task_id, 60)}` : '',
            event.to ? `to:${sanitizeHubWakeField(event.to, 60)}` : '',
            event.priority ? `priority:${event.priority}` : ''
          ].filter(Boolean)

          const sent = await dispatchAutoPilotMessage(
            bot.id,
            'nudge',
            wakeText,
            dispatchNow,
            {
              groupId: expectedGroupId,
              ...(lastMsgId ? { msgId: lastMsgId } : { requireEmptyMessages: true })
            },
            {
              decision: 'sse_wake',
              reason: `shared-hub ${event.type}`,
              ...(detailParts.length ? { detail: detailParts.join(' ') } : {})
            }
          )
          if (sent) {
            if (lastMsgId) nudgedLastBotMsgId.set(bot.id, lastMsgId)
            return bot.id
          }
          return null
        })
      )

      for (const botId of dispatchResults) {
        if (botId) woken.push(botId)
      }
    } finally {
      for (const item of claimed) {
        evaluatingBots.delete(item.bot.id)
      }
    }
  }

  return woken
}

/**
 * Start the Auto-Pilot turn listener + native runtime-aware idle nudge loop + Shared-Hub SSE wake subscriber.
 */
export function startAutoPilotLoop(): () => void {
  loopStartedAt = Date.now()
  const seenTurnSig = new Map<string, string>()

  const initial = useBotStore.getState()
  for (const [botId, list] of Object.entries(initial.messages)) {
    const last = list[list.length - 1]
    if (last) {
      const typing = initial.typing[botId] === true ? '1' : '0'
      seenTurnSig.set(botId, `${last.id}:${last.role}:${typing}:${last.text.length}:${last.widgets?.length ?? 0}`)
      if (last.role === 'bot') {
        handledLastBotMsgId.set(botId, `${last.id}:${last.text.length}:${last.widgets?.length ?? 0}`)
      }
    }
  }

  const unsubStore = useBotStore.subscribe((state) => {
    const liveBotIds = new Set(state.bots.map((b) => b.id))
    for (const id of seenTurnSig.keys()) {
      if (!liveBotIds.has(id)) {
        seenTurnSig.delete(id)
        const timer = pendingTimers.get(id)
        if (timer) {
          clearTimeout(timer)
          pendingTimers.delete(id)
        }
      }
    }
    for (const id of handledLastBotMsgId.keys()) {
      if (!liveBotIds.has(id)) handledLastBotMsgId.delete(id)
    }
    for (const id of nudgedLastBotMsgId.keys()) {
      if (!liveBotIds.has(id)) nudgedLastBotMsgId.delete(id)
    }
    for (const id of sentTimestampsByBot.keys()) {
      if (!liveBotIds.has(id)) sentTimestampsByBot.delete(id)
    }

    for (const bot of state.bots) {
      const list = state.messages[bot.id]
      if (!list?.length) continue
      const last = list[list.length - 1]!
      const isTyping = state.typing[bot.id] === true
      const sig = `${last.id}:${last.role}:${isTyping ? '1' : '0'}:${last.text.length}:${last.widgets?.length ?? 0}`
      if (seenTurnSig.get(bot.id) === sig) continue
      seenTurnSig.set(bot.id, sig)

      if (last.role === 'user') {
        const existingTimer = pendingTimers.get(bot.id)
        if (existingTimer) {
          clearTimeout(existingTimer)
          pendingTimers.delete(bot.id)
        }
        if (!isAutoPilotMessage(last.text)) {
          useAutoPilotState.getState().clearNeedsHuman(bot.id)
        }
        continue
      }

      if (isTyping) {
        const existingTimer = pendingTimers.get(bot.id)
        if (existingTimer) {
          clearTimeout(existingTimer)
          pendingTimers.delete(bot.id)
        }
        continue
      }

      if (last.createdAt < loopStartedAt - 1_000) continue

      const prevTimer = pendingTimers.get(bot.id)
      if (prevTimer) clearTimeout(prevTimer)
      const timer = setTimeout(() => {
        void evaluateBotAfterDebounce(bot.id).catch((err) => {
          console.warn('[auto-pilot] evaluateBotAfterDebounce failed', bot.id, err)
        })
      }, TURN_DEBOUNCE_MS)
      pendingTimers.set(bot.id, timer)
    }
  })

  const idleTimer = setInterval(() => {
    void sweepIdleAutoPilot().catch((err) => {
      console.warn('[auto-pilot] sweepIdleAutoPilot failed', err)
    })
  }, IDLE_SWEEP_MS)

  const unsubSharedHub = getBridge()?.vault?.onSharedHubEvent?.((evt) => {
    void handleSharedHubEvent(evt).catch((err) => {
      console.warn('[auto-pilot] handleSharedHubEvent failed', err)
    })
  })

  return () => {
    clearInterval(idleTimer)
    unsubStore()
    unsubSharedHub?.()
    for (const timer of pendingTimers.values()) clearTimeout(timer)
    pendingTimers.clear()
  }
}
