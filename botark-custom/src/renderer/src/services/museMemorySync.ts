import { getBridge } from '@/lib/bridge'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import type { MuseRulesTargetFile } from '@/store/prefsStore'

export const TEAM_RULES_START_MARKER = '<!-- BOTARK-TEAM-RULES:START -->'
export const TEAM_RULES_END_MARKER = '<!-- BOTARK-TEAM-RULES:END -->'

export interface AnchorMergeResult {
  merged: string
  action: 'inserted' | 'updated' | 'unchanged'
}

/**
 * Idempotently insert or update a managed anchor block inside an existing
 * SOUL.md / MEMORY.md document without altering any personal memory outside the markers.
 */
export function mergeAnchoredBlock(existing: string, blockBody: string): AnchorMergeResult {
  const normalizedExisting = (existing || '').replace(/\r\n/g, '\n')
  const trimmedBody = blockBody
    .replace(/\r\n/g, '\n')
    .replaceAll(TEAM_RULES_START_MARKER, '')
    .replaceAll(TEAM_RULES_END_MARKER, '')
    .trim()
  const managedBlock = `${TEAM_RULES_START_MARKER}\n${trimmedBody}\n${TEAM_RULES_END_MARKER}`

  const startIdx = normalizedExisting.indexOf(TEAM_RULES_START_MARKER)
  const endIdx =
    startIdx >= 0
      ? normalizedExisting.indexOf(TEAM_RULES_END_MARKER, startIdx + TEAM_RULES_START_MARKER.length)
      : -1

  if (startIdx >= 0 && endIdx > startIdx) {
    const before = normalizedExisting.slice(0, startIdx)
    const after = normalizedExisting.slice(endIdx + TEAM_RULES_END_MARKER.length)
    const merged = `${before}${managedBlock}${after}`
    return {
      merged,
      action: merged === normalizedExisting ? 'unchanged' : 'updated'
    }
  }

  const trimmedExisting = normalizedExisting.trimEnd()
  const merged = trimmedExisting
    ? `${trimmedExisting}\n\n${managedBlock}\n`
    : `${managedBlock}\n`
  return { merged, action: 'inserted' }
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}

function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function extractTextFromRpc(raw: unknown): string | null {
  if (typeof raw === 'string') return raw
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  for (const key of ['content', 'text', 'markdown', 'value']) {
    if (typeof o[key] === 'string') return o[key] as string
  }
  const b64 = o['data_base64'] ?? o['dataBase64']
  if (typeof b64 === 'string') {
    try {
      return decodeBase64Utf8(b64)
    } catch {
      return null
    }
  }
  return null
}

export interface MuseMemorySyncAccountResult {
  accountId: string
  label: string
  path: string
  action: 'inserted' | 'updated' | 'unchanged' | 'error'
  backupPath?: string
  error?: string
}

async function readExistingMuseDoc(
  accountId: string,
  targetFile: MuseRulesTargetFile
): Promise<{ path: string; content: string; existed: boolean }> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) throw new Error('Muse RPC 不可用')

  const candidates = [targetFile, `workspace/${targetFile}`]

  // 1. Primary: native binary preview (`fs.raw`), avoids fs.read schema drift
  if (typeof muse.previewWorkspaceFile === 'function') {
    for (const path of candidates) {
      try {
        const preview = await muse.previewWorkspaceFile(accountId, path)
        if (preview && typeof preview.dataBase64 === 'string') {
          if ((preview as { truncated?: boolean }).truncated === true) {
            throw new Error(`现有 ${preview.path || path} 过大被截断，已中止写入以防丢失内容`)
          }
          return {
            path: preview.path || path,
            content: decodeBase64Utf8(preview.dataBase64),
            existed: true
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('被截断')) throw err
        /* Try next candidate or fs.read fallback */
      }
    }
  }

  // 2. Fallback: fs.read with required offset + len parameters
  for (const path of candidates) {
    try {
      const raw = await muse.rpc({
        accountId,
        method: 'fs.read',
        params: { path, offset: 0, len: 524288 }
      })
      const text = extractTextFromRpc(raw)
      if (text !== null) {
        if (new TextEncoder().encode(text).byteLength >= 524288) {
          throw new Error(`现有 ${path} 超过 512KB 读取上限，已中止写入以防截断丢失`)
        }
        return { path, content: text, existed: true }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('读取上限')) throw err
      /* Try next candidate path */
    }
  }

  // 3. Fallback: memory.get to preserve content even if fs path differs
  try {
    const raw = await muse.rpc({
      accountId,
      method: 'memory.get',
      params: { memory_uri: `memory://${targetFile}` }
    })
    const text = extractTextFromRpc(raw)
    if (text !== null && text.trim()) {
      return { path: targetFile, content: text, existed: true }
    }
  } catch {
    /* File may not exist yet */
  }

  // 4. Anti-wipe safety guard: verify via fs.list that targetFile does not already exist with content
  let listedAtLeastOnce = false
  for (const dir of ['', 'workspace']) {
    try {
      const listed = (await muse.rpc({
        accountId,
        method: 'fs.list',
        params: { path: dir }
      })) as { entries?: Array<{ name?: string; type?: string; size?: number }> } | null
      if (listed && Array.isArray(listed.entries)) listedAtLeastOnce = true
      const hit = listed?.entries?.find(
        (e) => e && e.name === targetFile && e.type !== 'directory' && (e.size ?? 1) > 0
      )
      if (hit) {
        throw new Error(
          `检测到已有 ${dir ? `${dir}/` : ''}${targetFile}（${hit.size ?? '未知'} 字节）但读取失败，为防止覆盖个人记忆已中止写入`
        )
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('防止覆盖个人记忆')) throw err
      /* Ignore directory listing failure for non-existent optional dir */
    }
  }

  if (!listedAtLeastOnce) {
    throw new Error(`无法通过 fs.list 确认 ${targetFile} 是否已存在，为防止覆盖个人记忆已中止写入`)
  }

  return { path: targetFile, content: '', existed: false }
}

/**
 * Safely read an online Muse account's SOUL.md / MEMORY.md, back up original
 * content to `.botark-backups/`, anchor-merge the team rules block, write back
 * via native `fs.write`, and trigger `memory.reindex`.
 */
export async function syncMuseAccountRules(
  accountId: string,
  label: string,
  rulesBody: string,
  targetFile: MuseRulesTargetFile = 'SOUL.md'
): Promise<MuseMemorySyncAccountResult> {
  const muse = getBridge()?.muse
  if (!muse?.rpc) {
    return { accountId, label, path: targetFile, action: 'error', error: 'Muse 原生 RPC 不可用' }
  }

  try {
    const existing = await readExistingMuseDoc(accountId, targetFile)
    const { merged, action } = mergeAnchoredBlock(existing.content, rulesBody)
    if (action === 'unchanged') {
      return { accountId, label, path: existing.path, action: 'unchanged' }
    }

    let backupPath: string | undefined
    if (existing.existed && existing.content.trim()) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      backupPath = `.botark-backups/${targetFile}.${ts}.bak`
      await muse.rpc({
        accountId,
        method: 'fs.write',
        params: {
          path: backupPath,
          data_base64: encodeUtf8Base64(existing.content),
          overwrite: true,
          append: false,
          create_parent: true
        }
      })
    }

    await muse.rpc({
      accountId,
      method: 'fs.write',
      params: {
        path: existing.path,
        data_base64: encodeUtf8Base64(merged),
        overwrite: true,
        append: false,
        create_parent: true
      }
    })

    // Best-effort memory reindex so Muse immediately picks up updated rules
    await muse.rpc({ accountId, method: 'memory.reindex', params: {} }).catch(() => undefined)

    return { accountId, label, path: existing.path, action, backupPath }
  } catch (err) {
    return {
      accountId,
      label,
      path: targetFile,
      action: 'error',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Sync the anchored team rules block to currently online Meta Muse accounts
 * (optionally restricted to a single sidebar group).
 */
export async function syncAllOnlineMuseRules(
  rulesBody: string,
  targetFile: MuseRulesTargetFile = 'SOUL.md',
  options?: { groupId?: string }
): Promise<MuseMemorySyncAccountResult[]> {
  const state = useBotStore.getState()
  const scopedGroupId = options?.groupId && options.groupId !== 'all' ? options.groupId : undefined

  const botNameByAccount = new Map<string, string>()
  const groupsByAccount = new Map<string, Set<string>>()
  const targetAccountIds = scopedGroupId ? new Set<string>() : undefined

  for (const bot of state.bots) {
    if (bot.platformId !== 'meta-muse') continue
    const boundIds = new Set<string>(bot.accountIds)
    if (bot.activeAccountId) boundIds.add(bot.activeAccountId)
    for (const accId of boundIds) {
      if (!accId) continue
      let gset = groupsByAccount.get(accId)
      if (!gset) {
        gset = new Set<string>()
        groupsByAccount.set(accId, gset)
      }
      gset.add(bot.groupId)
    }
    if (!scopedGroupId || bot.groupId === scopedGroupId) {
      if (bot.activeAccountId) {
        botNameByAccount.set(bot.activeAccountId, bot.name)
        targetAccountIds?.add(bot.activeAccountId)
      }
      if (scopedGroupId) {
        for (const accId of bot.accountIds) {
          if (accId) {
            if (!botNameByAccount.has(accId)) botNameByAccount.set(accId, bot.name)
            targetAccountIds?.add(accId)
          }
        }
      }
    }
  }

  const onlineAccounts = Object.values(state.accounts).filter(
    (acc) =>
      acc.platformId === 'meta-muse' &&
      isOnlineAccountStatus(acc.status) &&
      (!targetAccountIds || targetAccountIds.has(acc.id))
  )
  if (onlineAccounts.length === 0) return []

  return Promise.all(
    onlineAccounts.map((acc) => {
      const label = botNameByAccount.get(acc.id) || acc.label || acc.displayName || acc.id
      if (scopedGroupId) {
        const owners = groupsByAccount.get(acc.id)
        if (owners && owners.size > 1) {
          return Promise.resolve<MuseMemorySyncAccountResult>({
            accountId: acc.id,
            label,
            path: targetFile,
            action: 'error',
            error: '该账号被多个分组共享，为防止跨组覆盖记忆已跳过同步'
          })
        }
      }
      return syncMuseAccountRules(acc.id, label, rulesBody, targetFile)
    })
  )
}
