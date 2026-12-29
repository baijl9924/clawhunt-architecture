import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import {
  classifyAgentGroup,
  createSharedHub,
  normalizeReservationPath,
  pathsOverlap,
  planBoardCompaction,
} from './server.mjs'

const execFileAsync = promisify(execFile)

const MASTER_TOKEN = 'master-secret-token-for-unit-tests-0123456789'
const AGENT_A_TOKEN = 'agent-a-secret-token-for-unit-tests-0123456789'
const AGENT_B_TOKEN = 'agent-b-secret-token-for-unit-tests-0123456789'
const AGENT_V_TOKEN = 'agent-v-secret-token-for-unit-tests-0123456789'
const EMPTY_AGENT_TOKEN = 'empty-agent-secret-token-unit-tests-0123456789'

async function reqJson(baseUrl, path, { method = 'GET', token = MASTER_TOKEN, body, headers = {} } = {}) {
  const init = {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }
  const res = await fetch(`${baseUrl}${path}`, init)
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { status: res.status, data, headers: res.headers }
}

describe('shared-hub v2.2 pure helpers & compaction', () => {
  it('normalizes reservation paths and detects exact/ancestor/descendant overlaps', () => {
    assert.equal(normalizeReservationPath('./work/pr/a.patch'), 'work/pr/a.patch')
    assert.equal(normalizeReservationPath('.'), '')
    assert.equal(normalizeReservationPath('/'), '')
    assert.equal(normalizeReservationPath('../etc/passwd'), '')
    assert.equal(pathsOverlap('./work/pr/a.patch', 'work/pr/a.patch'), true)
    assert.equal(pathsOverlap('work/pr', 'work/pr/a.patch'), true)
    assert.equal(pathsOverlap('work/pr/a.patch', 'work/pr/'), true)
    assert.equal(pathsOverlap('work/pr', 'work/pr2'), false)
    assert.equal(pathsOverlap('work/a', 'work/b'), false)
  })

  it('classifies all roster members including accountIds and space-separated variants', () => {
    assert.equal(classifyAgentGroup('Muse · worker-video-1').group, 'video')
    assert.equal(classifyAgentGroup('acc_video_demo01').group, 'video')
    assert.equal(classifyAgentGroup('acc_code_demo01').group, 'code')
    assert.equal(classifyAgentGroup('Worker Code 1').group, 'code')
    assert.equal(classifyAgentGroup('worker-code-1').group, 'code')
    assert.equal(classifyAgentGroup('worker-fleet-legacy-1').group, 'fleet')
    assert.equal(classifyAgentGroup('acc_fleet_demo01').group, 'fleet')
  })

  it('preserves multi-divider pinned roster & rules in real BOARD*.md layout across 2 consecutive compactions', () => {
    const pinnedHeader = [
      '# 代码组独立协同黑板（BOARD-code.md）',
      '',
      '> 分组范围：6 位 GitHub 主力',
      '',
      '---',
      '',
      '## 1. 代码组成员与分工',
      '| Muse | GitHub |',
      '|---|---|',
      '| worker-code-1 | example-worker-gh1 |',
      '',
      '---',
      '',
      '## 2. 核心边界与规范',
      '- 第一铁律：强改进优先',
      '',
      '---',
      '',
      '## 3. 代码组动态日志',
      '',
    ].join('\n')

    const entries1 = Array.from({ length: 120 }, (_, i) => `- 2026-12-19 round1 entry #${i}: ${'x'.repeat(70)}`).join('\n')
    const pass1 = planBoardCompaction(pinnedHeader + entries1 + '\n', {
      boardName: 'BOARD-code.md',
      thresholdBytes: 4096,
      keepLines: 25,
      now: 1797686400000,
    })
    assert.equal(pass1.needed, true)
    // Pinned sections MUST survive intact!
    assert.ok(pass1.compactedContent.includes('## 1. 代码组成员与分工'))
    assert.ok(pass1.compactedContent.includes('## 2. 核心边界与规范'))
    assert.ok(pass1.compactedContent.includes('## 3. 代码组动态日志'))
    assert.ok(pass1.compactedContent.includes('round1 entry #119'))
    assert.ok(!pass1.compactedContent.includes('round1 entry #0'))
    assert.ok(pass1.archiveContent.includes('round1 entry #0'))

    // Second pass after appending more entries preserves prior archive pointer AND pinned header!
    const entries2 = Array.from({ length: 120 }, (_, i) => `- 2026-12-20 round2 entry #${i}: ${'y'.repeat(70)}`).join('\n')
    const pass2 = planBoardCompaction(pass1.compactedContent + entries2 + '\n', {
      boardName: 'BOARD-code.md',
      thresholdBytes: 4096,
      keepLines: 25,
      now: 1797690000000,
    })
    assert.equal(pass2.needed, true)
    assert.ok(pass2.compactedContent.includes('## 1. 代码组成员与分工'))
    assert.ok(pass2.compactedContent.includes('## 2. 核心边界与规范'))
    assert.ok(pass2.compactedContent.includes(pass1.archiveRel), 'Prior archive pointer must be retained')
    assert.ok(pass2.compactedContent.includes(pass2.archiveRel), 'New archive pointer must be added')
    assert.ok(pass2.compactedContent.includes('round2 entry #119'))
  })

  it('compacts boards with few very long lines exceeding thresholdBytes', () => {
    const raw = '# BOARD.md\n\n## 三、最新动态\n' + Array.from({ length: 18 }, (_, i) => `- line ${i} ${'z'.repeat(400)}`).join('\n') + '\n'
    const plan = planBoardCompaction(raw, {
      boardName: 'BOARD.md',
      thresholdBytes: 4096,
      keepLines: 120,
      now: 1797686400000,
    })
    assert.equal(plan.needed, true)
    assert.equal(plan.keptLineCount, 10)
    assert.equal(plan.archivedLineCount, 8)
  })
})

describe('shared-hub v2.2 fail-safe startup & token revocation', () => {
  it('refuses to silently wipe corrupted db.json and creates a backup instead', async () => {
    const corruptRoot = await mkdtemp(join(tmpdir(), 'shared-hub-corrupt-'))
    try {
      await mkdir(join(corruptRoot, '.state'), { recursive: true })
      await writeFile(join(corruptRoot, '.state', 'db.json'), '{not-valid-json', 'utf8')
      const badHub = createSharedHub({
        root: corruptRoot,
        host: '127.0.0.1',
        port: 0,
        token: MASTER_TOKEN,
      })
      await assert.rejects(() => badHub.start(), /Corrupted state database/)
      // Original corrupt file was NOT overwritten with empty DB
      const afterRaw = await readFile(join(corruptRoot, '.state', 'db.json'), 'utf8')
      assert.equal(afterRaw, '{not-valid-json')
    } finally {
      await rm(corruptRoot, { recursive: true, force: true })
    }
  })

  it('fails closed when tokens.json is removed and rejects empty-agent tokens', async () => {
    const revRoot = await mkdtemp(join(tmpdir(), 'shared-hub-revoke-'))
    const revHub = createSharedHub({
      root: revRoot,
      host: '127.0.0.1',
      port: 0,
      token: MASTER_TOKEN,
    })
    try {
      const { port } = await revHub.start()
      const url = `http://127.0.0.1:${port}`
      const tokPath = join(revRoot, '.state', 'tokens.json')
      await writeFile(
        tokPath,
        JSON.stringify({
          tokens: {
            [AGENT_A_TOKEN]: { agent: 'worker-code-1' },
            [EMPTY_AGENT_TOKEN]: { agent: '' },
          },
        }),
        { mode: 0o600 }
      )

      // Valid agent works; empty-agent token is rejected with 401
      assert.equal((await reqJson(url, '/doctor', { token: AGENT_A_TOKEN })).status, 200)
      assert.equal((await reqJson(url, '/doctor', { token: EMPTY_AGENT_TOKEN })).status, 401)

      // Deleting tokens.json immediately revokes cached agent tokens (fail-closed!)
      await unlink(tokPath)
      assert.equal((await reqJson(url, '/doctor', { token: AGENT_A_TOKEN })).status, 401)
      // Master token still works
      assert.equal((await reqJson(url, '/doctor', { token: MASTER_TOKEN })).status, 200)
    } finally {
      await revHub.close()
      await rm(revRoot, { recursive: true, force: true })
    }
  })
})

describe('shared-hub v2.2 HTTP, Security, SSE, MCP, and CLI integration', () => {
  let rootDir
  let hub
  let baseUrl

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'shared-hub-v22-'))
    await writeFile(join(rootDir, 'BOARD.md'), '# BOARD.md\n\n> Rules\n\n---\n\n## 三、最新动态\n- initial line\n')
    await writeFile(join(rootDir, 'BOARD-code.md'), '# BOARD-code.md\n\n> Code rules\n\n---\n\n## 1. 成员\n- worker-code-1\n\n---\n\n## 3. 代码组动态日志\n- code init\n')
    await writeFile(join(rootDir, 'BOARD-video.md'), '# BOARD-video.md\n\n> Video rules\n\n---\n\n## 3. 视频组动态日志\n- video init\n')
    await writeFile(join(rootDir, 'BOARD-fleet.md'), '# BOARD-fleet.md\n\n> Fleet rules\n\n---\n\n## 3. Muse 军团动态日志\n- fleet init\n')

    hub = createSharedHub({
      root: rootDir,
      host: '127.0.0.1',
      port: 0,
      token: MASTER_TOKEN,
      gatewayPass: 'correct-gw-password',
      boardCompactThresholdBytes: 4096,
      boardCompactKeepLines: 25,
      maxSseClients: 3,
      maxSsePerAgent: 2,
      pruneIntervalMs: 60_000,
      sseHeartbeatMs: 60_000,
    })
    const { port } = await hub.start()
    baseUrl = `http://127.0.0.1:${port}`

    await writeFile(
      join(rootDir, '.state', 'tokens.json'),
      JSON.stringify({
        tokens: {
          [AGENT_A_TOKEN]: { agent: 'worker-code-1' },
          [AGENT_B_TOKEN]: { agent: 'worker-code-2' },
          [AGENT_V_TOKEN]: { agent: 'Muse · worker-video-1' },
        },
      }),
      { mode: 0o600 }
    )
  })

  after(async () => {
    await hub.close()
    await rm(rootDir, { recursive: true, force: true })
  })

  it('enforces 0700 .state dir and 0600 db.json privacy permissions', async () => {
    const stDir = await stat(join(rootDir, '.state'))
    const stDb = await stat(join(rootDir, '.state', 'db.json'))
    assert.equal(stDir.mode & 0o777, 0o700)
    assert.equal(stDb.mode & 0o777, 0o600)
  })

  it('blocks symlink root-file-read escalation on /board, MCP hub_board_read, /doctor, and /file', async () => {
    // Replace BOARD-fleet.md with a symlink to .state/tokens.json
    const fleetPath = join(rootDir, 'BOARD-fleet.md')
    await unlink(fleetPath)
    await symlink(join(rootDir, '.state', 'tokens.json'), fleetPath)

    const httpRes = await reqJson(baseUrl, '/board?group=fleet', { token: AGENT_A_TOKEN })
    assert.equal(httpRes.status, 403)

    const mcpRes = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'hub_board_read', arguments: { group: 'fleet' } } },
    })
    assert.equal(mcpRes.status, 200)
    assert.equal(mcpRes.data.result.isError, true)

    const docRes = await reqJson(baseUrl, '/doctor', { token: MASTER_TOKEN })
    assert.equal(docRes.status, 200)
    assert.equal(docRes.data.boards['BOARD-fleet.md'].exists, false)
    assert.ok(docRes.data.warnings.some((w) => w.includes('BOARD-fleet.md')))

    // Restore valid BOARD-fleet.md
    await unlink(fleetPath)
    await writeFile(fleetPath, '# BOARD-fleet.md\n\n---\n\n## 3. Muse 军团动态日志\n- fleet restored\n')
    const okRes = await reqJson(baseUrl, '/board?group=fleet', { token: AGENT_A_TOKEN })
    assert.equal(okRes.status, 200)
  })

  it('enforces claim ownership, multi-slot joining, strict ci_failed review guard, tail ci_log, and idempotent done', async () => {
    // Multi-slot claim: Agent A sets max_claims=3, Agent B joins without specifying max_claims
    const multiA = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'multi-1', title: 'Parallel audit', max_claims: 3 },
    })
    assert.equal(multiA.status, 200)
    const multiB = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'multi-1', angle: 'security' },
    })
    assert.equal(multiB.status, 200)
    assert.equal(multiB.data.claim.max_claims, 3)

    // Single-slot claim pr-101
    const acq = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'pr-101', title: 'Fix shader pipeline', ttl_minutes: 30 },
    })
    assert.equal(acq.status, 200)

    // Non-owner CANNOT sabotage a 'claimed' task directly to ci_failed before in_review!
    const earlySabotage = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'pr-101', state: 'ci_failed', ci_log: 'fake' },
    })
    assert.equal(earlySabotage.status, 403)

    // Non-owner CANNOT mark another agent's active claim done!
    const hijackDone = await reqJson(baseUrl, '/claims/done', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'pr-101', result: 'hijacked' },
    })
    assert.equal(hijackDone.status, 409)

    // Non-owner CANNOT complete an unclaimed task either
    const ghostDone = await reqJson(baseUrl, '/claims/done', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'nonexistent-task', result: 'ghost' },
    })
    assert.equal(ghostDone.status, 404)

    // Owner submits to in_review -> now reviewer CAN bounce back ci_failed with a long log whose TAIL is preserved!
    const rev = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'pr-101', state: 'in_review', artifact_path: 'work/pr-101.patch' },
    })
    assert.equal(rev.status, 200)

    const longLog = `${'OLD_NOISE '.repeat(500)}\nFATAL_TAIL_ASSERTION: expected 42 got 0`
    const fail = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'pr-101', state: 'ci_failed', ci_log: longLog, exit_code: 1, artifact_path: 'evil/overwrite' },
    })
    assert.equal(fail.status, 200)
    assert.ok(fail.data.claim.ci_log.includes('FATAL_TAIL_ASSERTION'), 'Must preserve TAIL of ci_log')
    assert.equal(fail.data.claim.artifact_path, 'work/pr-101.patch', 'Non-owner must NOT overwrite artifact_path')
    assert.equal(fail.data.auto_notified, true)
    assert.ok(fail.data.mail.body.includes('FATAL_TAIL_ASSERTION'))

    // Moving back to claimed clears stale ci_log
    const back = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'pr-101', state: 'claimed' },
    })
    assert.equal(back.status, 200)
    assert.equal(back.data.claim.ci_log, undefined)

    // Owner completes pr-101 (idempotent on second call)
    const done1 = await reqJson(baseUrl, '/claims/done', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'pr-101', result: 'Fixed' },
    })
    assert.equal(done1.status, 200)
    const done2 = await reqJson(baseUrl, '/claims/done', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { task_id: 'pr-101', result: 'Fixed' },
    })
    assert.equal(done2.status, 200)
    assert.equal(done2.data.already_done, true)

    // Non-master CANNOT bypass alreadyDone with force: true or max_claims: 2!
    const forceBypass = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'pr-101', force: true },
    })
    assert.equal(forceBypass.status, 403)
    const maxBypass = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { task_id: 'pr-101', max_claims: 2 },
    })
    assert.equal(maxBypass.status, 409)
  })

  it('prevents cross-agent DM snooping, cross-group broadcast ack poisoning, and supports global to=all broadcasts', async () => {
    // Private DM to worker-code-1
    const dm = await reqJson(baseUrl, '/mail', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { from: 'coordinator', to: 'worker-code-1', subject: 'Private DM', body: 'Top secret note' },
    })
    assert.equal(dm.status, 200)

    // worker-code-2 CANNOT read worker-code-1's inbox
    const snoop = await reqJson(baseUrl, '/mail?to=worker-code-1', { token: AGENT_B_TOKEN })
    assert.equal(snoop.status, 403)

    // worker-code-1 sees case-insensitive DM and can ack it
    const inboxA = await reqJson(baseUrl, '/mail?unread=1', { token: AGENT_A_TOKEN })
    assert.ok(inboxA.data.messages.some((m) => m.id === dm.data.message.id))
    const ackA = await reqJson(baseUrl, '/mail/ack', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { id: dm.data.message.id },
    })
    assert.equal(ackA.status, 200)

    // Video group broadcast CANNOT be acked by code group agent worker-code-2
    const vMail = await reqJson(baseUrl, '/mail', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { from: 'coordinator', to: 'video', subject: 'Video notice' },
    })
    const crossAck = await reqJson(baseUrl, '/mail/ack', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { id: vMail.data.message.id },
    })
    assert.equal(crossAck.status, 403)

    // Global broadcast (to: 'all') has group='all' and is visible to BOTH code & video filters
    const allMail = await reqJson(baseUrl, '/mail', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { from: 'coordinator', to: 'all', subject: 'Fleet-wide alert', priority: 'urgent' },
    })
    assert.equal(allMail.status, 200)
    assert.equal(allMail.data.message.group, 'all')

    const codeView = await reqJson(baseUrl, '/mail?group=code&unread=1', { token: AGENT_A_TOKEN })
    const videoView = await reqJson(baseUrl, '/mail?group=video&unread=1', { token: AGENT_V_TOKEN })
    assert.ok(codeView.data.messages.some((m) => m.id === allMail.data.message.id))
    assert.ok(videoView.data.messages.some((m) => m.id === allMail.data.message.id))
  })

  it('prevents reservation wipe via path=. or wildcards, tests /reservations/renew, and blocks X-Agent-Name spoofing', async () => {
    const r1 = await reqJson(baseUrl, '/reservations', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { paths: ['work/queue/pr-1.patch'], task_id: 'pr-1', ttl_minutes: 30 },
    })
    assert.equal(r1.status, 200)

    // path=. MUST return 400 and NEVER wipe all reservations!
    const wipeAttempt = await reqJson(baseUrl, '/reservations?path=.', {
      method: 'DELETE',
      token: MASTER_TOKEN,
    })
    assert.equal(wipeAttempt.status, 400)

    // Wildcards rejected with 400
    const globAttempt = await reqJson(baseUrl, '/reservations', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { path: 'work/queue/*.patch' },
    })
    assert.equal(globAttempt.status, 400)

    // POST /reservations/renew works and rejects path=.
    const badRenew = await reqJson(baseUrl, '/reservations/renew', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { path: '.' },
    })
    assert.equal(badRenew.status, 400)

    const okRenew = await reqJson(baseUrl, '/reservations/renew', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { path: 'work/queue/pr-1.patch', ttl_minutes: 60 },
    })
    assert.equal(okRenew.status, 200)
    assert.equal(okRenew.data.count, 1)

    // Agent B spoofing X-Agent-Name: worker-code-1 STILL receives reservation_warning on PUT/append/DELETE
    const putSpoof = await reqJson(baseUrl, '/file?path=work/queue/pr-1.patch', {
      method: 'PUT',
      token: AGENT_B_TOKEN,
      headers: { 'X-Agent-Name': 'worker-code-1' },
      body: 'data',
    })
    assert.equal(putSpoof.status, 200)
    assert.ok(putSpoof.data.reservation_warning?.[0]?.holder === 'worker-code-1')

    const appSpoof = await reqJson(baseUrl, '/append?path=work/queue/pr-1.patch', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      headers: { 'X-Agent-Name': 'worker-code-1' },
      body: 'more',
    })
    assert.equal(appSpoof.status, 200)
    assert.ok(appSpoof.data.reservation_warning?.[0]?.holder === 'worker-code-1')

    // Cleanup
    const del = await reqJson(baseUrl, '/reservations?task_id=pr-1', {
      method: 'DELETE',
      token: AGENT_A_TOKEN,
    })
    assert.equal(del.status, 200)
    assert.equal(del.data.released, 1)
  })

  it('blocks impersonation on REST /help, /kb, /ideas and enforces login body cap + rate limit', async () => {
    const spoofHelp = await reqJson(baseUrl, '/help', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { agent: 'worker-code-1', title: 'Forged ticket' },
    })
    assert.equal(spoofHelp.status, 403)

    const spoofKb = await reqJson(baseUrl, '/kb', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { author: 'worker-code-1', title: 'Forged', solution: 'Nope' },
    })
    assert.equal(spoofKb.status, 403)

    const spoofIdea = await reqJson(baseUrl, '/ideas', {
      method: 'POST',
      token: AGENT_B_TOKEN,
      body: { agent: 'worker-code-1', title: 'Forged idea' },
    })
    assert.equal(spoofIdea.status, 403)

    // Oversized unauthenticated login body rejected with 413
    const hugeLogin = await reqJson(baseUrl, '/gw-auth/login', {
      method: 'POST',
      token: null,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=botark&password=' + 'x'.repeat(6000),
    })
    assert.equal(hugeLogin.status, 413)

    // Brute-force login rate limiter triggers 429 after 10 failures
    let lastStatus = 0
    for (let i = 0; i < 11; i++) {
      const r = await reqJson(baseUrl, '/gw-auth/login', {
        method: 'POST',
        token: null,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': '10.9.9.9' },
        body: 'username=botark&password=wrong',
      })
      lastStatus = r.status
    }
    assert.equal(lastStatus, 429)
  })

  it('verifies real SSE Last-Event-ID & ?since=0 replay, per-agent cap (429), and global cap (503)', async () => {
    const beforeSnap = await reqJson(baseUrl, '/events?format=json&since=0&limit=5')
    assert.equal(beforeSnap.status, 200)
    const idBefore = beforeSnap.data.last_id

    // Emit an event BEFORE connecting so we truly test Last-Event-ID replay!
    await reqJson(baseUrl, '/mail', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { from: 'coordinator', to: 'worker-code-1', subject: 'Replay-Target-Event' },
    })

    const ac1 = new AbortController()
    const sseReplay = await fetch(`${baseUrl}/events?types=mail_sent`, {
      headers: { Authorization: `Bearer ${AGENT_A_TOKEN}`, 'Last-Event-ID': String(idBefore) },
      signal: ac1.signal,
    })
    assert.equal(sseReplay.status, 200)
    const reader = sseReplay.body.getReader()
    const dec = new TextDecoder()
    let text = ''
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read()
      if (done) break
      text += dec.decode(value, { stream: true })
      if (text.includes('Replay-Target-Event')) break
    }
    assert.ok(text.includes('Replay-Target-Event'), 'Last-Event-ID must replay pre-emitted event')

    // Open 2nd connection for AGENT_A (maxSsePerAgent=2) -> 200; 3rd for AGENT_A -> 429!
    const ac2 = new AbortController()
    const sse2 = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${AGENT_A_TOKEN}` },
      signal: ac2.signal,
    })
    assert.equal(sse2.status, 200)

    const sseAgentCap = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${AGENT_A_TOKEN}` },
    })
    assert.equal(sseAgentCap.status, 429)

    // Open 3rd global connection with MASTER (maxSseClients=3) -> 200; 4th -> 503!
    const ac3 = new AbortController()
    const sse3 = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
      signal: ac3.signal,
    })
    assert.equal(sse3.status, 200)

    const sseGlobalCap = await fetch(`${baseUrl}/events`, {
      headers: { Authorization: `Bearer ${AGENT_B_TOKEN}` },
    })
    assert.equal(sseGlobalCap.status, 503)

    ac1.abort()
    ac2.abort()
    ac3.abort()
    // Give server a tick to process close events
    await new Promise((r) => setTimeout(r, 30))
  })

  it('conforms to MCP JSON-RPC 2.0 spec (-32700 parse error, -32602 unknown tool, 202 notifications, 405 GET)', async () => {
    const getMcp = await reqJson(baseUrl, '/mcp', { method: 'GET', token: AGENT_A_TOKEN })
    assert.equal(getMcp.status, 405)

    const parseErr = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      headers: { 'Content-Type': 'application/json' },
      body: '{malformed',
    })
    assert.equal(parseErr.status, 200)
    assert.equal(parseErr.data.error.code, -32700)

    const notif = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} },
    })
    assert.equal(notif.status, 202)

    const unknownTool = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'hub_does_not_exist', arguments: {} } },
    })
    assert.equal(unknownTool.data.error.code, -32602)

    const list = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: 10, method: 'tools/list' },
    })
    assert.ok(list.data.result.tools.length >= 22)
    const transTool = list.data.result.tools.find((t) => t.name === 'hub_claim_transition')
    assert.ok(transTool.inputSchema.properties.exit_code)
    assert.ok(transTool.inputSchema.properties.artifact_path)
  })

  it('works with Python hub CLI v2.2 even when AGENT_NAME is UNSET (per-agent token auto-identity)', async () => {
    const envNoAgent = {
      PATH: process.env.PATH,
      HOME: rootDir,
      USER: 'agent', // intentionally mismatched from token identity 'worker-code-1'!
      HUB_URL: baseUrl,
      HUB_TOKEN: AGENT_A_TOKEN,
    }
    const runHub = async (...args) => {
      const { stdout } = await execFileAsync('python3', ['/opt/botark-cloud/client-tools/hub', ...args], { env: envNoAgent })
      return JSON.parse(stdout)
    }
    assert.equal((await runHub('doctor')).version, '2.2')
    assert.equal((await runHub('claim', 'cli-auto-1', 'Auto identity')).claim.agent, 'worker-code-1')
    assert.equal((await runHub('reserve', 'work/auto.txt', '--task-id', 'cli-auto-1')).ok, true)
    assert.equal((await runHub('reserve-renew', '--task-id', 'cli-auto-1', '--ttl', '45')).count, 1)
    assert.equal((await runHub('unreserve', '--task-id', 'cli-auto-1')).released, 1)
    assert.equal((await runHub('mail', '--group', 'all')).ok, true)
    assert.equal((await runHub('done', 'cli-auto-1', '--result', 'ok')).ok, true)
  })

  it('prevents cross-agent DM metadata snooping on /events, protects boards/archives/KB on /file, and enforces strict MCP & broadcast guards', async () => {
    // 1. Direct mail to worker-code-1 must NOT leak into worker-code-2 /events?format=json&types=mail_sent
    const dmRes = await reqJson(baseUrl, '/mail', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { from: 'coordinator', to: 'worker-code-1', subject: 'PRIVATE_SECRET_SUBJECT_991' },
    })
    assert.equal(dmRes.status, 200)

    const eventsB = await reqJson(baseUrl, '/events?format=json&types=mail_sent&limit=50', { token: AGENT_B_TOKEN })
    assert.equal(eventsB.status, 200)
    assert.ok(
      !eventsB.data.events.some((e) => e.subject === 'PRIVATE_SECRET_SUBJECT_991'),
      'Agent B must NEVER see Agent A private DM metadata via /events'
    )
    const eventsA = await reqJson(baseUrl, '/events?format=json&types=mail_sent&limit=50', { token: AGENT_A_TOKEN })
    assert.ok(eventsA.data.events.some((e) => e.subject === 'PRIVATE_SECRET_SUBJECT_991'))

    // Non-master cross-group SSE subscription rejected with 403
    const crossGrpEvt = await reqJson(baseUrl, '/events?format=json&group=video', { token: AGENT_A_TOKEN })
    assert.equal(crossGrpEvt.status, 403)

    // 2. Non-master cannot DELETE/PUT BOARD*.md, archive/*, or kb/* via /file, yet CAN append to BOARD-code.md
    assert.equal((await reqJson(baseUrl, '/file?path=BOARD.md', { method: 'DELETE', token: AGENT_A_TOKEN })).status, 403)
    assert.equal((await reqJson(baseUrl, '/file?path=BOARD-code.md', { method: 'PUT', token: AGENT_A_TOKEN, body: 'wiped' })).status, 403)
    assert.equal((await reqJson(baseUrl, '/file?path=archive/old.md', { method: 'DELETE', token: AGENT_A_TOKEN })).status, 403)
    assert.equal((await reqJson(baseUrl, '/file?path=kb/kb-001-x.md', { method: 'PUT', token: AGENT_A_TOKEN, body: 'tamper' })).status, 403)
    assert.equal((await reqJson(baseUrl, '/append?group=code', { method: 'POST', token: AGENT_A_TOKEN, body: '- valid code log' })).status, 200)
    // Oversized append (> 64 KiB) rejected with 413
    assert.equal((await reqJson(baseUrl, '/append?group=code', { method: 'POST', token: AGENT_A_TOKEN, body: 'x'.repeat(70_000) })).status, 413)

    // 3. Non-master cannot send fleet-wide `to: 'all'` or urgent group broadcasts
    assert.equal((await reqJson(baseUrl, '/mail', { method: 'POST', token: AGENT_A_TOKEN, body: { to: 'all', subject: 'Spam all' } })).status, 403)
    assert.equal((await reqJson(baseUrl, '/mail', { method: 'POST', token: AGENT_A_TOKEN, body: { to: 'code', subject: 'Urgent spam', priority: 'urgent' } })).status, 403)

    // 4. Multi-slot claim: Agent A completes slot 1/2, Agent B joins without explicit max_claims -> 200; once B finishes, Agent V cannot re-open with max_claims: 2 -> 409
    assert.equal((await reqJson(baseUrl, '/claims', { method: 'POST', token: AGENT_A_TOKEN, body: { task_id: 'multi-slot-2', max_claims: 2 } })).status, 200)
    assert.equal((await reqJson(baseUrl, '/claims/done', { method: 'POST', token: AGENT_A_TOKEN, body: { task_id: 'multi-slot-2', result: 'slot 1 done' } })).status, 200)
    const joinSlot2 = await reqJson(baseUrl, '/claims', { method: 'POST', token: AGENT_B_TOKEN, body: { task_id: 'multi-slot-2' } })
    assert.equal(joinSlot2.status, 200, 'Second agent must be allowed to join remaining slot without explicit max_claims')
    assert.equal((await reqJson(baseUrl, '/claims/done', { method: 'POST', token: AGENT_B_TOKEN, body: { task_id: 'multi-slot-2', result: 'slot 2 done' } })).status, 200)
    const reopenSlot = await reqJson(baseUrl, '/claims', { method: 'POST', token: AGENT_V_TOKEN, body: { task_id: 'multi-slot-2', max_claims: 2 } })
    assert.equal(reopenSlot.status, 409, 'Completed multi-slot task must NOT reopen indefinitely')

    // 5. ci_failed emits ci_failed BEFORE mail_sent and marks bounce mail with suppress_wake: true
    assert.equal((await reqJson(baseUrl, '/claims', { method: 'POST', token: AGENT_A_TOKEN, body: { task_id: 'ci-order-1' } })).status, 200)
    assert.equal((await reqJson(baseUrl, '/claims/transition', { method: 'POST', token: AGENT_A_TOKEN, body: { task_id: 'ci-order-1', state: 'in_review' } })).status, 200)
    const preEvt = await reqJson(baseUrl, '/events?format=json&limit=1', { token: MASTER_TOKEN })
    const sinceId = preEvt.data.last_id
    assert.equal((await reqJson(baseUrl, '/claims/transition', { method: 'POST', token: AGENT_B_TOKEN, body: { task_id: 'ci-order-1', state: 'ci_failed', ci_log: 'err' } })).status, 200)
    const postEvt = await reqJson(baseUrl, `/events?format=json&since=${sinceId}`, { token: MASTER_TOKEN })
    const ciIdx = postEvt.data.events.findIndex((e) => e.type === 'ci_failed' && e.task_id === 'ci-order-1')
    const mailIdx = postEvt.data.events.findIndex((e) => e.type === 'mail_sent' && e.task_id === 'ci-order-1')
    assert.ok(ciIdx >= 0 && mailIdx > ciIdx, 'ci_failed event must precede auto-bounce mail_sent')
    assert.equal(postEvt.data.events[mailIdx].suppress_wake, true)

    // 6. Strict MCP JSON-RPC 2.0 validation: non-object params (-32602), invalid id (-32600), notification with id (-32601)
    const badParams = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: 21, method: 'tools/list', params: [1, 2] },
    })
    assert.equal(badParams.data.error.code, -32602)

    const badId = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: { bad: true }, method: 'ping' },
    })
    assert.equal(badId.data.error.code, -32600)

    const notifWithId = await reqJson(baseUrl, '/mcp', {
      method: 'POST',
      token: AGENT_A_TOKEN,
      body: { jsonrpc: '2.0', id: 22, method: 'notifications/initialized' },
    })
    assert.equal(notifWithId.data.error.code, -32601)

    // 7. Anti-1-line-churn compaction guard
    const hugeLines = '# BOARD.md\n\n## 三、最新动态\n' + Array.from({ length: 12 }, (_, i) => `- 2026-12-19 line ${i} ${'q'.repeat(350)}`).join('\n') + '\n'
    const noChurn = planBoardCompaction(hugeLines, { boardName: 'BOARD.md', thresholdBytes: 4096, keepLines: 10 })
    assert.equal(noChurn.needed, false)
    assert.equal(noChurn.reason, 'below_min_reclaim')
  })

  it('bridges ClawHunt .state summary (zero-secret) and /api/clawhunt/notify SSE events', async () => {
    const emptyRes = await reqJson(baseUrl, '/api/clawhunt/summary', { token: MASTER_TOKEN })
    assert.equal(emptyRes.status, 200)
    assert.equal(emptyRes.data.ok, true)
    assert.equal(emptyRes.data.board.present, false)

    const stateDir = join(rootDir, '.state')
    await writeFile(
      join(stateDir, 'goal_mission_board.json'),
      JSON.stringify({
        updated_at_utc: '2026-12-29T05:00:00Z',
        orders: [
          {
            slug: 'demo-worker-1',
            tier: 'wave1',
            accountId: 'acc_secret_should_never_leak',
            github_user: 'gh_secret_handle',
            pid: 'p-1001',
            category: 'B5',
            price_usd: 180,
            status: 'submitted',
            precheck_score: 94,
            judge_score: 96,
            bids_round1: [{ pid: 'p-2001' }],
            bids_round2: [],
          },
          {
            slug: 'demo-worker-2',
            tier: 'wave2',
            accountId: 'acc_secret_2',
            github_user: 'gh_secret_2',
            pid: 'p-1002',
            category: 'B4',
            price_usd: 120,
            status: 'working',
            precheck_score: 88,
            bids_round1: [],
            bids_round2: [],
          },
        ],
      })
    )
    const nowSec = Math.floor(Date.now() / 1000)
    await writeFile(
      join(stateDir, 'task-claims.json'),
      JSON.stringify({
        claims: {
          'p-1001': { taskId: 'p-1001', owner: 'demo-worker-1', status: 'submitted', claimedAt: nowSec - 600, expiresAt: nowSec + 3600 },
          'p-1002': { taskId: 'p-1002', owner: 'demo-worker-2', status: 'active', claimedAt: nowSec - 60, expiresAt: nowSec + 3600, note: 'delivering' },
        },
      })
    )

    const summaryRes = await reqJson(baseUrl, '/api/clawhunt/summary', { token: MASTER_TOKEN })
    assert.equal(summaryRes.status, 200)
    assert.equal(summaryRes.data.board.present, true)
    assert.equal(summaryRes.data.board.total_orders, 2)
    assert.equal(summaryRes.data.board.gross_usd, 300)
    assert.equal(summaryRes.data.board.submitted_usd, 180)
    assert.equal(summaryRes.data.board.avg_precheck_score, 91)
    assert.equal(summaryRes.data.board.avg_judge_score, 96)
    assert.equal(summaryRes.data.board.round1_bids, 1)
    assert.equal(summaryRes.data.claims.active_count, 1)
    assert.equal(summaryRes.data.claims.submitted_count, 1)

    const rawStr = JSON.stringify(summaryRes.data)
    assert.ok(!rawStr.includes('acc_secret_should_never_leak'))
    assert.ok(!rawStr.includes('gh_secret_handle'))

    const notifyRes = await reqJson(baseUrl, '/api/clawhunt/notify', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { event: 'board_updated', task_id: 'p-1002', status: 'ready_for_judge', note: 'monitor sync' },
    })
    assert.equal(notifyRes.status, 200)
    assert.equal(notifyRes.data.event.type, 'clawhunt_board_updated')
    assert.ok(notifyRes.data.last_notify_at)

    const aliasRes = await reqJson(baseUrl, '/clawhunt/summary', { token: MASTER_TOKEN })
    assert.equal(aliasRes.status, 200)
    assert.equal(aliasRes.data.last_notify_at, notifyRes.data.last_notify_at)
  })

  it('enforces optimistic concurrency on /file and /board via ETag and If-Match (409 on stale write)', async () => {
    const createRes = await reqJson(baseUrl, '/file?path=notes/etag-test.md', {
      method: 'PUT',
      token: MASTER_TOKEN,
      headers: { 'If-Match': 'none' },
      body: 'v1 content\n',
    })
    assert.equal(createRes.status, 200)
    assert.ok(createRes.data.etag)

    const dupCreate = await reqJson(baseUrl, '/file?path=notes/etag-test.md', {
      method: 'PUT',
      token: MASTER_TOKEN,
      headers: { 'If-Match': 'none' },
      body: 'overwrite attempt\n',
    })
    assert.equal(dupCreate.status, 409)

    const r1 = await fetch(`${baseUrl}/file?path=notes/etag-test.md`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
    })
    assert.equal(r1.status, 200)
    const etag1 = r1.headers.get('etag')
    assert.ok(etag1 && etag1.startsWith('"sha256-'))

    const saveA = await reqJson(baseUrl, '/file?path=notes/etag-test.md', {
      method: 'PUT',
      token: MASTER_TOKEN,
      headers: { 'If-Match': etag1 },
      body: 'v2 from editor A\n',
    })
    assert.equal(saveA.status, 200)
    const etag2 = saveA.data.etag
    assert.notEqual(etag2, etag1)

    const saveB = await reqJson(baseUrl, '/file?path=notes/etag-test.md', {
      method: 'PUT',
      token: MASTER_TOKEN,
      headers: { 'If-Match': etag1 },
      body: 'stale write from editor B\n',
    })
    assert.equal(saveB.status, 409)
    assert.equal(saveB.data.code, 'etag_mismatch')
    assert.equal(saveB.data.current_etag, etag2)

    const verifyAfterConflict = await fetch(`${baseUrl}/file?path=notes/etag-test.md`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
    })
    assert.equal(await verifyAfterConflict.text(), 'v2 from editor A\n')

    const boardRes = await fetch(`${baseUrl}/board`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
    })
    assert.equal(boardRes.status, 200)
    assert.ok(boardRes.headers.get('etag')?.startsWith('"sha256-'))
  })

  it('refuses newer DB version or wrong field types without changing a single byte, and backs up on version upgrade', async () => {
    const dirFuture = await mkdtemp(join(tmpdir(), 'shared-hub-ver-future-'))
    try {
      await mkdir(join(dirFuture, '.state'), { recursive: true })
      const futureRaw = JSON.stringify({ version: 99, seq: { event: 5 }, claims: [], future_table: [1, 2, 3] }, null, 2) + '\n'
      const dbPath = join(dirFuture, '.state', 'db.json')
      await writeFile(dbPath, futureRaw, { mode: 0o600 })
      const h = createSharedHub({ root: dirFuture, host: '127.0.0.1', port: 0, token: MASTER_TOKEN })
      await assert.rejects(() => h.start(), /newer than supported version/i)
      assert.equal(await readFile(dbPath, 'utf8'), futureRaw)
    } finally {
      await rm(dirFuture, { recursive: true, force: true })
    }

    const dirBadType = await mkdtemp(join(tmpdir(), 'shared-hub-ver-badtype-'))
    try {
      await mkdir(join(dirBadType, '.state'), { recursive: true })
      const badRaw = JSON.stringify({ version: 2, seq: { event: 1 }, claims: { not: 'an-array' } }, null, 2) + '\n'
      const dbPath = join(dirBadType, '.state', 'db.json')
      await writeFile(dbPath, badRaw, { mode: 0o600 })
      const h = createSharedHub({ root: dirBadType, host: '127.0.0.1', port: 0, token: MASTER_TOKEN })
      await assert.rejects(() => h.start(), /Invalid field type for "claims"/i)
      assert.equal(await readFile(dbPath, 'utf8'), badRaw)
    } finally {
      await rm(dirBadType, { recursive: true, force: true })
    }

    const dirUpgrade = await mkdtemp(join(tmpdir(), 'shared-hub-ver-upgrade-'))
    try {
      await mkdir(join(dirUpgrade, '.state'), { recursive: true })
      const v1Raw = JSON.stringify({ version: 1, seq: { kb: 1 }, claims: [], kb: [{ id: 'kb-1', title: 'legacy' }] }) + '\n'
      const dbPath = join(dirUpgrade, '.state', 'db.json')
      await writeFile(dbPath, v1Raw, { mode: 0o600 })
      const h = createSharedHub({ root: dirUpgrade, host: '127.0.0.1', port: 0, token: MASTER_TOKEN })
      await h.start()
      try {
        const files = await readdir(join(dirUpgrade, '.state'))
        assert.ok(files.some((f) => f.startsWith('db.json.pre-v2.') && f.endsWith('.bak')), `Missing pre-upgrade backup: ${files}`)
        const upgraded = JSON.parse(await readFile(dbPath, 'utf8'))
        assert.equal(upgraded.version, 2)
        assert.equal(upgraded.kb.length, 1)
      } finally {
        await h.close()
      }
    } finally {
      await rm(dirUpgrade, { recursive: true, force: true })
    }
  })

  it('supports approved claim state, 24h review-hold TTL, and silent /claims/heartbeat without event-log bloat', async () => {
    const t0 = Date.now()
    const acq = await reqJson(baseUrl, '/claims', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { task_id: 'deliver-hb-1', agent: 'demo-worker-5', ttl_minutes: 15, group: 'fleet' },
    })
    assert.equal(acq.status, 200)
    const initialExp = acq.data.claim.expires_at

    const beforeEvt = await reqJson(baseUrl, '/events?format=json&limit=1', { token: MASTER_TOKEN })
    const seqBefore = beforeEvt.data.last_id

    const hb = await reqJson(baseUrl, '/claims/heartbeat', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { agent: 'demo-worker-5', ttl_minutes: 90 },
    })
    assert.equal(hb.status, 200)
    assert.equal(hb.data.ok, true)
    assert.ok(hb.data.renewed >= 1)

    const afterEvt = await reqJson(baseUrl, '/events?format=json&limit=1', { token: MASTER_TOKEN })
    assert.equal(afterEvt.data.last_id, seqBefore, 'Heartbeat must NOT emit SSE events or advance eventSeq')

    const listAfterHb = await reqJson(baseUrl, '/claims', { token: MASTER_TOKEN })
    const clHb = listAfterHb.data.active.find((c) => c.task_id === 'deliver-hb-1')
    assert.ok(clHb.expires_at > initialExp + 60 * 60_000, 'Heartbeat must extend lease expiry')

    const toReview = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { task_id: 'deliver-hb-1', author: 'demo-worker-5', actor: 'monitor_goal', state: 'in_review', note: 'precheck=9' },
    })
    assert.equal(toReview.status, 200)
    assert.ok(toReview.data.claim.expires_at >= t0 + 23.5 * 3600_000)

    const toApproved = await reqJson(baseUrl, '/claims/transition', {
      method: 'POST',
      token: MASTER_TOKEN,
      body: { task_id: 'deliver-hb-1', author: 'demo-worker-5', actor: 'judge', state: 'approved', note: 'judge_score=9.2' },
    })
    assert.equal(toApproved.status, 200)
    assert.equal(toApproved.data.claim.state, 'approved')
    assert.ok(toApproved.data.claim.expires_at >= t0 + 23.5 * 3600_000)

    const approvedList = await reqJson(baseUrl, '/claims?state=approved', { token: MASTER_TOKEN })
    assert.equal(approvedList.status, 200)
    assert.ok(approvedList.data.active.some((c) => c.task_id === 'deliver-hb-1'))
  })
})
