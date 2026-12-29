import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import {
  appendAuditEntry,
  computeTurnActionFingerprint,
  detectActionHashLoop,
  fnv1a32,
  hasConcreteTurnProgress,
  JUDGE_BUDGET_STORAGE_KEY,
  JudgeBudgetTracker,
  matchesSharedHubTarget,
  MAX_AUDIT_LOG_ENTRIES,
  normalizeActionProseStem,
  normalizeAgentSlug,
  parseSharedHubEvent,
  utcDayKey,
  type AutoPilotAuditEntry
} from './autoPilotGuards'

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'role' | 'text'>): ChatMessage {
  return {
    id: partial.id ?? `m_${Math.random().toString(36).slice(2)}`,
    botId: partial.botId ?? 'bot_1',
    accountId: partial.accountId ?? 'acc_1',
    createdAt: partial.createdAt ?? 1_700_000_000_000,
    ...partial
  }
}

const AP_REPLY = '[自动托管] 继续执行'
const AP_NUDGE = '[自动巡检] 别停，继续推进'

describe('autoPilotGuards — action/turn hash ring (detectActionHashLoop)', () => {
  it('computes deterministic FNV-1a hashes and strips timestamps, hex hashes, line numbers, percentages, and STATUS tags', () => {
    const a = normalizeActionProseStem(
      '2026-12-19T15:30:01Z 执行失败 line 42 (进度 35.5%, commit a1b2c3d4, uuid 550e8400-e29b-41d4-a716-446655440000) [STATUS:IDLE]'
    )
    const b = normalizeActionProseStem(
      '2026-12-19T16:45:59Z 执行失败 line 99 (进度 42%, commit 9f8e7d6c, uuid 11111111-2222-3333-4444-555555555555) [STATUS:NEED_HUMAN:retry]'
    )
    expect(a).toBe(b)
    expect(fnv1a32(a)).toBe(fnv1a32(b))
    expect(fnv1a32(a)).toMatch(/^[0-9a-f]{8}$/)
  })

  it('detects 3-in-a-row stagnation (A -> A -> A) even when timestamps/numbers/line numbers drift', () => {
    const messages: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '10:01:02 部署脚本报错 line 42（进度 10%，req a1b2c3d4），准备重试。[STATUS:IDLE]',
        tools: [{ id: 't1', name: 'bash', status: 'errored', summary: 'exit 1 at foo.ts:42 (10:01)' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '10:05:19 部署脚本报错 line 48（进度 15%，req f9e8d7c6），准备重试。[STATUS:IDLE]',
        tools: [{ id: 't2', name: 'bash', status: 'errored', summary: 'exit 1 at foo.ts:48 (10:05)' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '10:09:44 部署脚本报错 line 55（进度 20%，req 11aa22bb），准备重试。[STATUS:IDLE]',
        tools: [{ id: 't3', name: 'bash', status: 'errored', summary: 'exit 1 at foo.ts:55 (10:09)' }]
      })
    ]

    const res = detectActionHashLoop(messages)
    expect(res.tripped).toBe(true)
    if (res.tripped) {
      expect(res.kind).toBe('repeat')
      expect(res.fingerprint).toMatch(/^[0-9a-f]{8}$/)
      expect(res.reason).toContain('连续 3 轮')
    }
  })

  it('detects identical failing tool loops even with minimal prose', () => {
    const messages: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '失败',
        tools: [{ id: 't1', name: 'runner', status: 'errored', summary: 'ECONNREFUSED 127.0.0.1:9222' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '失败',
        tools: [{ id: 't2', name: 'runner', status: 'errored', summary: 'ECONNREFUSED 127.0.0.1:9222' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '失败',
        tools: [{ id: 't3', name: 'runner', status: 'errored', summary: 'ECONNREFUSED 127.0.0.1:9222' }]
      })
    ]

    const res = detectActionHashLoop(messages)
    expect(res.tripped).toBe(true)
    if (res.tripped) {
      expect(res.kind).toBe('repeat')
    }
  })

  it('detects 4-turn alternating ping-pong loops (A -> B -> A -> B) driven by Auto-Pilot', () => {
    const messages: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '方案 A：通过 runner 拉取接口超时，尝试切浏览器检查。',
        tools: [{ id: 't1', name: 'runner', status: 'errored', summary: 'timeout 10s' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '方案 B：浏览器打开被风控拦截，尝试切回 runner 命令行。',
        tools: [{ id: 't2', name: 'browser', status: 'errored', summary: 'blocked 403' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '方案 A：通过 runner 拉取接口超时，尝试切浏览器检查。',
        tools: [{ id: 't3', name: 'runner', status: 'errored', summary: 'timeout 12s' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '方案 B：浏览器打开被风控拦截，尝试切回 runner 命令行。',
        tools: [{ id: 't4', name: 'browser', status: 'errored', summary: 'blocked 403' }]
      })
    ]

    const res = detectActionHashLoop(messages)
    expect(res.tripped).toBe(true)
    if (res.tripped) {
      expect(res.kind).toBe('ping_pong')
      expect(res.fingerprint).toMatch(/^[0-9a-f]{8}:[0-9a-f]{8}$/)
      expect(res.reason).toContain('A↔B')
    }
  })

  it('does NOT trip when a manual human message breaks the Auto-Pilot sequence', () => {
    const messages: ChatMessage[] = [
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' }),
      msg({ role: 'user', text: '手动指令：再试一次看看' }),
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' })
    ]
    expect(detectActionHashLoop(messages)).toEqual({ tripped: false })
  })

  it('does NOT false-trigger when turns contain concrete progress (commits, submissions, newly written KB/BOARD)', () => {
    const commitProgress: ChatMessage[] = [
      msg({ role: 'bot', text: '完成修复并提交 commit 1a2b3c4，继续下一项。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '完成修复并提交 commit 5d6e7f8，继续下一项。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '完成修复并提交 commit 9a0b1c2，继续下一项。' })
    ]
    expect(detectActionHashLoop(commitProgress)).toEqual({ tripped: false })

    const kbProgress: ChatMessage[] = [
      msg({ role: 'bot', text: '已将最新发现写入 kb/track-1.md，继续排查。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '已将最新发现写入 BOARD-code.md，继续排查。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: 'submission sub_20261219_ok 已提交，继续排查。' })
    ]
    expect(detectActionHashLoop(kbProgress)).toEqual({ tripped: false })

    // Failed/negated/tentative mentions of BOARD or submit must NOT count as concrete progress
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '提交失败，读取 BOARD.md 报错超时。' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '未能写入 BOARD-code.md，权限不足。' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '准备执行 hub append 到 BOARD.md' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '已尝试提交 PR' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '已完成分析，准备提交' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '已完成分析，打算写入 BOARD.md' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '拟提交新补丁，待保存结果' })])).toBe(false)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '已更新 BOARD-code.md 并记录新方案。' })])).toBe(true)
    expect(hasConcreteTurnProgress([msg({ role: 'bot', text: '已成功追加记录到团队黑板。' })])).toBe(true)

    // Tentative phrasing MUST NOT bypass detectActionHashLoop
    const tentativeLoop: ChatMessage[] = [
      msg({ role: 'bot', text: '已尝试提交 PR，已完成分析，准备提交。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '已尝试提交 PR，已完成分析，准备提交。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '已尝试提交 PR，已完成分析，准备提交。' })
    ]
    expect(detectActionHashLoop(tentativeLoop).tripped).toBe(true)

    // Timestamped read-only polling loop with completed tools MUST trip detectActionHashLoop
    const timestampedPollingLoop: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '10:01 无变化',
        tools: [{ id: 'poll1', name: 'bash', status: 'completed', summary: 'poll ok 10:01' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '10:31 无变化',
        tools: [{ id: 'poll2', name: 'bash', status: 'completed', summary: 'poll ok 10:31' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '11:01 无变化',
        tools: [{ id: 'poll3', name: 'bash', status: 'completed', summary: 'poll ok 11:01' }]
      })
    ]
    expect(detectActionHashLoop(timestampedPollingLoop).tripped).toBe(true)
  })

  it('does NOT grant 3-turn immunity from older turn t0 and breaks when manual human message mixes with Auto-Pilot message', () => {
    // t0 had concrete progress via write tool, but t1 & t2 repeated the same errored bash loop with no progress
    const progressOnlyInT0: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '第一次写入后执行测试失败',
        tools: [
          { id: 'w1', name: 'fs.write', status: 'completed', summary: 'kb/note.md' },
          { id: 'e1', name: 'bash', status: 'errored', summary: 'exit 1 EACCES /opt/run.sh' }
        ]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '第二次重新运行依然失败',
        tools: [{ id: 'e2', name: 'bash', status: 'errored', summary: 'exit 1 EACCES /opt/run.sh' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '第三次再次运行还是同样的错误',
        tools: [{ id: 'e3', name: 'bash', status: 'errored', summary: 'exit 1 EACCES /opt/run.sh' }]
      })
    ]
    // t0 has hasConcreteProgress=true so t0.erroredToolKey is empty; but if t0 had non-progress text/tool and later t0->t1->t2 stall:
    expect(detectActionHashLoop(progressOnlyInT0)).toEqual({ tripped: false })

    // If t0 had concrete progress ONLY via an older turn while t0/t1/t2 match full fingerprint (e.g. t0 had commit hash stripped by prose stem, t1/t2 had no commit):
    const staleT0Progress: ChatMessage[] = [
      msg({ role: 'bot', text: '执行结束 commit a1b2c3d4，等待确认。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '执行结束 commit ，等待确认。' }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({ role: 'bot', text: '执行结束 commit ，等待确认。' })
    ]
    expect(detectActionHashLoop(staleT0Progress).tripped).toBe(true)

    // Mixed user turn: human message followed by Auto-Pilot message in the SAME contiguous user turn MUST break sequence
    const mixedUserTurn: ChatMessage[] = [
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' }),
      msg({ role: 'user', text: '人类插话：换个参数再试' }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({ role: 'bot', text: '接口返回错误，等待进一步指令。' })
    ]
    expect(detectActionHashLoop(mixedUserTurn)).toEqual({ tripped: false })
  })

  it('does NOT false-trip healthy iterative video 3-shot and 3-PR coding cycles with completed tools & zero errors', () => {
    const videoShots: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '镜头 1 生成完毕，画面质量合格，准备生成下一段。',
        tools: [{ id: 'v1', name: 'video_render', status: 'completed', summary: 'render ok' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '镜头 2 生成完毕，画面质量合格，准备生成下一段。',
        tools: [{ id: 'v2', name: 'video_render', status: 'completed', summary: 'render ok' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '镜头 3 生成完毕，画面质量合格，准备生成下一段。',
        tools: [{ id: 'v3', name: 'video_render', status: 'completed', summary: 'render ok' }]
      })
    ]
    expect(detectActionHashLoop(videoShots)).toEqual({ tripped: false })

    const prCycles: ChatMessage[] = [
      msg({
        role: 'bot',
        text: 'PR #141 通过全部单元测试，继续处理下一个。',
        tools: [{ id: 'p1', name: 'bash', status: 'completed', summary: 'vitest ok' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: 'PR #142 通过全部单元测试，继续处理下一个。',
        tools: [{ id: 'p2', name: 'bash', status: 'completed', summary: 'vitest ok' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: 'PR #143 通过全部单元测试，继续处理下一个。',
        tools: [{ id: 'p3', name: 'bash', status: 'completed', summary: 'vitest ok' }]
      })
    ]
    expect(detectActionHashLoop(prCycles)).toEqual({ tripped: false })
  })

  it('catches paraphrased 3-turn identical errored-tool loops via erroredToolKey even when prose varies completely', () => {
    const paraphrasedErroredLoop: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '第一轮尝试跑部署脚本撞了权限拒绝，我换个思路看看。',
        tools: [{ id: 'e1', name: 'bash', status: 'errored', summary: 'EACCES /opt/deploy.sh line 12' }]
      }),
      msg({ role: 'user', text: AP_REPLY }),
      msg({
        role: 'bot',
        text: '刚检查了环境变量再重跑，还是没权限打开目标脚本。',
        tools: [{ id: 'e2', name: 'bash', status: 'errored', summary: 'EACCES /opt/deploy.sh line 18' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '第三次复测依旧卡死在相同的执行权限报错上。',
        tools: [{ id: 'e3', name: 'bash', status: 'errored', summary: 'EACCES /opt/deploy.sh line 25' }]
      })
    ]
    const res = detectActionHashLoop(paraphrasedErroredLoop)
    expect(res.tripped).toBe(true)
    if (res.tripped) {
      expect(res.kind).toBe('repeat')
      expect(res.fingerprint).toMatch(/^[0-9a-f]{8}$/)
    }
  })

  it('does NOT false-trigger on distinct successful tool calls that changed outcome', () => {
    const distinctTools: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '已检查完当前文件，准备继续下一个。',
        tools: [{ id: 't1', name: 'bash', status: 'completed', summary: 'pytest tests/test_alpha.py passed' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '已检查完当前文件，准备继续下一个。',
        tools: [{ id: 't2', name: 'bash', status: 'completed', summary: 'pytest tests/test_beta.py passed' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '已检查完当前文件，准备继续下一个。',
        tools: [{ id: 't3', name: 'bash', status: 'completed', summary: 'pytest tests/test_gamma.py passed' }]
      })
    ]
    expect(detectActionHashLoop(distinctTools)).toEqual({ tripped: false })

    // Healthy alternating edit -> test -> edit -> test across DIFFERENT targets must not trigger ping_pong
    const healthyCycle: ChatMessage[] = [
      msg({
        role: 'bot',
        text: '已修改目标文件。',
        tools: [{ id: 't1', name: 'edit_file', status: 'completed', summary: 'src/mod_1.ts' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '单测运行完成。',
        tools: [{ id: 't2', name: 'bash', status: 'completed', summary: 'vitest mod_1.test.ts' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '已修改目标文件。',
        tools: [{ id: 't3', name: 'edit_file', status: 'completed', summary: 'src/mod_2.ts' }]
      }),
      msg({ role: 'user', text: AP_NUDGE }),
      msg({
        role: 'bot',
        text: '单测运行完成。',
        tools: [{ id: 't4', name: 'bash', status: 'completed', summary: 'vitest mod_2.test.ts' }]
      })
    ]
    expect(detectActionHashLoop(healthyCycle)).toEqual({ tripped: false })

    const fp = computeTurnActionFingerprint([healthyCycle[0]!])
    expect(fp.hasCompletedTool).toBe(true)
    expect(fp.substantive).toBe(true)
  })
})

describe('autoPilotGuards — JudgeBudgetTracker', () => {
  it('enforces per-bot, per-group, and global daily caps and returns accurate remaining counts', () => {
    const day1 = Date.UTC(2026, 11, 19, 10, 0, 0)
    const tracker = new JudgeBudgetTracker(
      { globalPerDay: 5, perGroupPerDay: 3, perBotPerDay: 2 },
      day1
    )

    expect(tracker.canConsume('code', 'bot_a', day1)).toEqual({
      allowed: true,
      remaining: { global: 5, group: 3, bot: 2 }
    })

    // Consume 2 calls for bot_a -> hits per-bot limit (2)
    expect(tracker.consume('code', 'bot_a', day1)).toEqual({
      allowed: true,
      remaining: { global: 4, group: 2, bot: 1 }
    })
    expect(tracker.consume('code', 'bot_a', day1)).toEqual({
      allowed: true,
      remaining: { global: 3, group: 1, bot: 0 }
    })
    const botBlocked = tracker.consume('code', 'bot_a', day1)
    expect(botBlocked.allowed).toBe(false)
    expect(botBlocked.reason).toContain('bot')
    expect(botBlocked.remaining).toEqual({ global: 3, group: 1, bot: 0 })

    // bot_b in same group 'code' gets 1 call -> hits per-group limit (3)
    expect(tracker.consume('code', 'bot_b', day1)).toEqual({
      allowed: true,
      remaining: { global: 2, group: 0, bot: 1 }
    })
    const groupBlocked = tracker.consume('code', 'bot_b', day1)
    expect(groupBlocked.allowed).toBe(false)
    expect(groupBlocked.reason).toContain('group')
    expect(groupBlocked.remaining).toEqual({ global: 2, group: 0, bot: 1 })

    // bot_c in another group 'fleet' gets 2 calls -> hits global limit (5)
    expect(tracker.consume('fleet', 'bot_c', day1).allowed).toBe(true)
    expect(tracker.consume('fleet', 'bot_c', day1).allowed).toBe(true)
    const globalBlocked = tracker.consume('video', 'bot_d', day1)
    expect(globalBlocked.allowed).toBe(false)
    expect(globalBlocked.reason).toContain('global')
    expect(globalBlocked.remaining.global).toBe(0)
  })

  it('auto-resets counts cleanly on UTC day rollover', () => {
    const day1Late = Date.UTC(2026, 11, 19, 23, 59, 50)
    const day2Early = Date.UTC(2026, 11, 20, 0, 0, 5)
    expect(utcDayKey(day1Late)).toBe('2026-12-19')
    expect(utcDayKey(day2Early)).toBe('2026-12-20')

    const tracker = new JudgeBudgetTracker(
      { globalPerDay: 2, perGroupPerDay: 2, perBotPerDay: 1 },
      day1Late
    )
    expect(tracker.consume('code', 'bot_1', day1Late).allowed).toBe(true)
    expect(tracker.consume('code', 'bot_1', day1Late).allowed).toBe(false)

    // Rollover to next UTC day resets all counters automatically
    const afterRollover = tracker.canConsume('code', 'bot_1', day2Early)
    expect(afterRollover).toEqual({
      allowed: true,
      remaining: { global: 2, group: 2, bot: 1 }
    })
    expect(tracker.getSnapshot(day2Early)).toMatchObject({
      utcDay: '2026-12-20',
      globalUsed: 0,
      globalRemaining: 2,
      byGroup: {},
      byBot: {}
    })
  })

  it('resists backward clock skew, enforces perBotPerDay for empty botId, supports refund, and persists optionally to localStorage', () => {
    const day2 = Date.UTC(2026, 11, 20, 12, 0, 0)
    const day1Backward = Date.UTC(2026, 11, 19, 23, 59, 0)
    const tracker = new JudgeBudgetTracker(
      { globalPerDay: 10, perGroupPerDay: 5, perBotPerDay: 1 },
      day2
    )

    // Empty/whitespace botId normalizes to '__anonymous__' and cannot bypass perBotPerDay
    expect(tracker.consume('code', '', day2).allowed).toBe(true)
    expect(tracker.consume('code', '   ', day2).allowed).toBe(false)
    expect(tracker.getSnapshot(day2).byBot['__anonymous__']).toBe(1)

    // Backward clock skew MUST NOT wipe today's counters
    expect(tracker.canConsume('code', undefined, day1Backward).allowed).toBe(false)
    expect(tracker.getSnapshot(day1Backward).utcDay).toBe('2026-12-20')
    expect(tracker.getSnapshot(day1Backward).globalUsed).toBe(1)

    // refund() restores counters cleanly on same day
    tracker.refund('code', '', day2)
    expect(tracker.getSnapshot(day2).globalUsed).toBe(0)
    expect(tracker.canConsume('code', '', day2).allowed).toBe(true)

    // Optional localStorage persistence round-trip + reset() cleanup
    const storageMap = new Map<string, string>()
    const prevLs = (globalThis as { localStorage?: Storage }).localStorage
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k)
    }
    try {
      const persisted1 = new JudgeBudgetTracker(
        { globalPerDay: 10, perGroupPerDay: 5, perBotPerDay: 2 },
        day2,
        { persist: true }
      )
      expect(persisted1.consume('code', 'bot_p', day2).allowed).toBe(true)
      expect(storageMap.has(JUDGE_BUDGET_STORAGE_KEY)).toBe(true)

      const persisted2 = new JudgeBudgetTracker(
        { globalPerDay: 10, perGroupPerDay: 5, perBotPerDay: 2 },
        day2,
        { persist: true }
      )
      expect(persisted2.getSnapshot(day2).globalUsed).toBe(1)
      expect(persisted2.getSnapshot(day2).byBot['bot_p']).toBe(1)

      persisted2.reset(day2)
      expect(storageMap.has(JUDGE_BUDGET_STORAGE_KEY)).toBe(false)

      // Future-dated poisoned localStorage entry (parsed.utcDay > currentUtcDay) MUST be rejected
      storageMap.set(
        JUDGE_BUDGET_STORAGE_KEY,
        JSON.stringify({ utcDay: '2099-01-01', globalUsed: 99, byGroup: { code: 99 }, byBot: { bot_p: 99 } })
      )
      const hydrated = new JudgeBudgetTracker(
        { globalPerDay: 10, perGroupPerDay: 5, perBotPerDay: 2 },
        day2,
        { persist: true }
      )
      expect(hydrated.getSnapshot(day2).utcDay).toBe('2026-12-20')
      expect(hydrated.getSnapshot(day2).globalUsed).toBe(0)

      // refund() MUST NOT decrement globalUsed when the refunded group or bot has 0 consumption
      expect(hydrated.consume('code', 'bot_real', day2).allowed).toBe(true)
      hydrated.refund('code', 'bot_never_consumed', day2)
      hydrated.refund('video', 'bot_real', day2)
      expect(hydrated.getSnapshot(day2).globalUsed).toBe(1)
      expect(hydrated.getSnapshot(day2).byBot['bot_real']).toBe(1)
      hydrated.refund('code', 'bot_real', day2)
      expect(hydrated.getSnapshot(day2).globalUsed).toBe(0)
    } finally {
      if (prevLs === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
      else (globalThis as { localStorage?: Storage }).localStorage = prevLs
    }
  })
})

describe('autoPilotGuards — bounded audit ring & Shared-Hub event parsing', () => {
  it('enforces bounded FIFO ring cap (default 200 entries) without mutating inputs', () => {
    let ring: AutoPilotAuditEntry[] = []
    for (let i = 0; i < MAX_AUDIT_LOG_ENTRIES + 35; i++) {
      const prev = ring
      ring = appendAuditEntry(ring, {
        at: 1000 + i,
        botId: `bot_${i}`,
        groupKind: 'code',
        decision: 'reply',
        reason: `entry-${i}`
      })
      expect(ring).not.toBe(prev)
    }
    expect(ring).toHaveLength(MAX_AUDIT_LOG_ENTRIES)
    expect(ring[0]?.reason).toBe('entry-35')
    expect(ring[ring.length - 1]?.reason).toBe(`entry-${MAX_AUDIT_LOG_ENTRIES + 34}`)
  })

  it('parses valid high-priority Shared-Hub wake events (flat, SSE envelope, and JSON string) and rejects noise', () => {
    expect(
      parseSharedHubEvent({
        type: 'mail_sent',
        group: 'code',
        to: 'worker-code-1',
        priority: 'urgent',
        task_id: 'pr-42',
        summary: 'Review requested'
      })
    ).toEqual({
      type: 'mail_sent',
      group: 'code',
      to: 'worker-code-1',
      priority: 'urgent',
      task_id: 'pr-42',
      summary: 'Review requested'
    })

    // SSE envelope form + Chinese group name + P0 priority + JSON string input
    expect(
      parseSharedHubEvent(
        JSON.stringify({
          event: 'ci_failed',
          data: {
            group: '代码组',
            taskId: 'ci-run-99',
            priority: 'p0'
          }
        })
      )
    ).toEqual({
      type: 'ci_failed',
      group: 'code',
      task_id: 'ci-run-99',
      priority: 'urgent'
    })

    expect(parseSharedHubEvent({ type: 'help_opened', group: 'fleet', task_id: 'h1' })?.type).toBe(
      'help_opened'
    )
    expect(parseSharedHubEvent({ type: 'claim_expired', group: 'video', task_id: 'c1' })?.type).toBe(
      'claim_expired'
    )

    // Unrelated / malformed events return null
    expect(parseSharedHubEvent({ type: 'heartbeat' })).toBeNull()
    expect(parseSharedHubEvent('not-json')).toBeNull()
    expect(parseSharedHubEvent(null)).toBeNull()
    expect(parseSharedHubEvent([])).toBeNull()
  })

  it('enforces real server.mjs SSE wire contracts (agent->actor never to, group/all promotion)', () => {
    // help_opened with `agent` maps into `actor` and NEVER into `to`
    expect(
      parseSharedHubEvent({
        id: 101,
        type: 'help_opened',
        agent: 'muse-c1',
        group: 'code',
        task_id: 'help-9',
        summary: 'blocked on build'
      })
    ).toEqual({
      type: 'help_opened',
      id: '101',
      group: 'code',
      actor: 'muse-c1',
      task_id: 'help-9',
      summary: 'blocked on build'
    })

    // claim_expired with `agent` maps into `actor` and NEVER into `to`
    expect(
      parseSharedHubEvent({
        type: 'claim_expired',
        agent: 'muse-c2',
        group: 'code',
        task_id: 'claim-7'
      })
    ).toEqual({
      type: 'claim_expired',
      group: 'code',
      actor: 'muse-c2',
      task_id: 'claim-7'
    })

    // Group mail `to: 'code' | 'video' | 'fleet'` promotes into `group` and clears `to`
    expect(
      parseSharedHubEvent({
        type: 'mail_sent',
        from: 'muse-c1',
        to: 'code',
        priority: 'high',
        summary: 'PR ready'
      })
    ).toEqual({
      type: 'mail_sent',
      group: 'code',
      from: 'muse-c1',
      actor: 'muse-c1',
      priority: 'high',
      summary: 'PR ready'
    })
    expect(parseSharedHubEvent({ type: 'mail_sent', to: 'video', priority: 'urgent' })).toEqual({
      type: 'mail_sent',
      group: 'video',
      priority: 'urgent'
    })
    expect(parseSharedHubEvent({ type: 'mail_sent', to: 'fleet', priority: 'high' })).toEqual({
      type: 'mail_sent',
      group: 'fleet',
      priority: 'high'
    })

    // Global broadcast `to: 'all' | '*'` or `group: 'all'` promotes to `group: 'all'` and clears `to`
    expect(parseSharedHubEvent({ type: 'mail_sent', to: 'all', priority: 'urgent' })).toEqual({
      type: 'mail_sent',
      group: 'all',
      priority: 'urgent'
    })
    expect(parseSharedHubEvent({ type: 'mail_sent', to: '*', priority: 'high' })).toEqual({
      type: 'mail_sent',
      group: 'all',
      priority: 'high'
    })
    expect(parseSharedHubEvent({ type: 'help_opened', group: 'all', agent: 'muse-1' })).toEqual({
      type: 'help_opened',
      group: 'all',
      actor: 'muse-1'
    })

    // resync_required is recognized
    expect(parseSharedHubEvent({ event: 'resync_required', data: { reason: 'gap' } })).toEqual({
      type: 'resync_required'
    })

    // suppress_wake: true is ignored (returns null)
    expect(
      parseSharedHubEvent({
        type: 'mail_sent',
        to: 'muse-c1',
        priority: 'urgent',
        suppress_wake: true
      })
    ).toBeNull()
    expect(
      parseSharedHubEvent({
        event: 'ci_failed',
        data: { group: 'code', suppress_wake: true }
      })
    ).toBeNull()

    // help_opened falls back to entity_id (e.g. H-001) when task_id/taskId is absent
    expect(
      parseSharedHubEvent({
        type: 'help_opened',
        group: 'code',
        agent: 'muse-c1',
        entity_id: 'H-001',
        summary: 'need help'
      })
    ).toEqual({
      type: 'help_opened',
      group: 'code',
      actor: 'muse-c1',
      task_id: 'H-001',
      summary: 'need help'
    })
  })

  it('matches agent slugs accurately without false prefix collisions', () => {
    expect(normalizeAgentSlug('Muse · Old 5')).toBe('worker-code-1')
    expect(matchesSharedHubTarget(['bot_c_1', 'worker-code-1', '@c'], 'worker-code-1')).toBe(true)
    expect(matchesSharedHubTarget(['bot_1', 'Muse 1', '@muse1'], 'muse-1')).toBe(true)
    expect(matchesSharedHubTarget(['bot_10', 'Muse 10', '@muse10'], 'muse-1')).toBe(false)
    expect(matchesSharedHubTarget(['bot_x', 'muse-c1@example-mail.test'], 'muse-c1')).toBe(true)
  })
})
