export interface RuntimeModes {
  /**
   * Optional allowlist of enabled platform IDs (parsed from `BOTARK_ENABLED_PLATFORMS`).
   * Empty means all built-in platforms are enabled.
   */
  readonly enabledPlatforms: readonly string[]
  /**
   * Convenience flag: true when only `meta-muse` is enabled (via `BOTARK_MUSE_ONLY=1`
   * or `BOTARK_ENABLED_PLATFORMS=meta-muse`).
   */
  readonly museOnly: boolean
  /**
   * Safe preview / full sleep: skip auto-connecting ALL accounts on boot.
   * Accounts, cookies, device keys, proxy bindings, groups, and history remain intact.
   */
  readonly dormantAll: boolean
  /**
   * Optional allowlist of group IDs/names (case-insensitive) or account/bot IDs to auto-connect on boot.
   * When non-empty (and `dormantAll` is false), only matching accounts auto-connect on boot.
   */
  readonly activeGroups: readonly string[]
  /**
   * Optional denylist of group IDs/names (case-insensitive) or account/bot IDs kept dormant on boot.
   */
  readonly dormantGroups: readonly string[]
  /** Optional initial Auto-Pilot default for fresh profiles (`BOTARK_DEFAULT_AUTOPILOT_MODE` or `off` when external Muse API is enabled). */
  readonly defaultAutoPilotMode?: 'off' | 'reply_only' | 'full'
  /** Optional initial Auto-Approve default for fresh profiles (`BOTARK_DEFAULT_AUTO_APPROVE_MODE`). */
  readonly defaultAutoApproveMode?: 'off' | 'allow_once' | 'allow_always'
}

const DEFAULT_MUSE_API_HOST = '127.0.0.1'
const DEFAULT_MUSE_API_PORT = 19480

export interface MuseControlApiConfig {
  enabled: boolean
  host: string
  port: number
  token: string
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

function isFalsyEnv(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off'
}

function parseCsvEnv(value: string | undefined): readonly string[] {
  if (!value) return []
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * Single source of truth for parsing Muse Control API enablement and bind config,
 * shared by both main process startup and renderer default policy resolution.
 */
export function parseMuseControlApiConfig(
  env: Readonly<Record<string, string | undefined>> = {}
): MuseControlApiConfig {
  const explicitEnabled = env['BOTARK_MUSE_API_ENABLED']
  const rawPort = env['BOTARK_MUSE_API_PORT']?.trim()
  const parsedPort = rawPort ? Number(rawPort) : DEFAULT_MUSE_API_PORT
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : DEFAULT_MUSE_API_PORT
  const host = env['BOTARK_MUSE_API_HOST']?.trim() || DEFAULT_MUSE_API_HOST
  const token = (env['BOTARK_MUSE_API_TOKEN'] || '').trim()
  const enabled = isTruthyEnv(explicitEnabled) || (!isFalsyEnv(explicitEnabled) && !explicitEnabled?.trim() && Boolean(rawPort))
  return { enabled, host, port, token }
}

export function evaluateMuseControlApiStartup(
  env: Readonly<Record<string, string | undefined>> = {}
): { start: boolean; reason?: 'disabled' | 'platform_disabled' | 'missing_token'; config: MuseControlApiConfig } {
  const config = parseMuseControlApiConfig(env)
  if (!config.enabled) return { start: false, reason: 'disabled', config }
  const explicitPlatforms = parseCsvEnv(env['BOTARK_ENABLED_PLATFORMS'])
  const museOnlyFlag = isTruthyEnv(env['BOTARK_MUSE_ONLY'])
  const enabledPlatforms =
    explicitPlatforms.length > 0 ? explicitPlatforms : museOnlyFlag ? ['meta-muse'] : []
  const museEnabled =
    enabledPlatforms.length === 0 ||
    enabledPlatforms.some((p) => p.toLowerCase() === 'meta-muse')
  if (!museEnabled) {
    return { start: false, reason: 'platform_disabled', config }
  }
  if (config.token.length < 16) {
    return { start: false, reason: 'missing_token', config }
  }
  return { start: true, config }
}

function parseAutoPilotDefault(
  source: Readonly<Record<string, string | undefined>>
): 'off' | 'reply_only' | 'full' | undefined {
  const raw = source['BOTARK_DEFAULT_AUTOPILOT_MODE']?.trim().toLowerCase()
  if (raw === 'off' || raw === 'reply_only' || raw === 'full') return raw
  // When external Muse Control API will actually start and no explicit default is set,
  // avoid racing the external orchestrator on fresh profiles.
  if (evaluateMuseControlApiStartup(source).start) return 'off'
  return undefined
}

function parseAutoApproveDefault(
  source: Readonly<Record<string, string | undefined>>
): 'off' | 'allow_once' | 'allow_always' | undefined {
  const raw = source['BOTARK_DEFAULT_AUTO_APPROVE_MODE']?.trim().toLowerCase()
  if (raw === 'off' || raw === 'allow_once' || raw === 'allow_always') return raw
  return undefined
}

export function parseRuntimeModes(
  env?: Readonly<Record<string, string | undefined>>
): RuntimeModes {
  const source = env ?? {}
  const explicitPlatforms = parseCsvEnv(source['BOTARK_ENABLED_PLATFORMS'])
  const museOnlyFlag = isTruthyEnv(source['BOTARK_MUSE_ONLY'])
  const enabledPlatforms =
    explicitPlatforms.length > 0
      ? explicitPlatforms
      : museOnlyFlag
        ? ['meta-muse']
        : []
  const museOnly =
    enabledPlatforms.length === 1 && enabledPlatforms[0]!.toLowerCase() === 'meta-muse'
  const defaultAutoPilotMode = parseAutoPilotDefault(source)
  const defaultAutoApproveMode = parseAutoApproveDefault(source)
  return {
    enabledPlatforms,
    museOnly,
    dormantAll: isTruthyEnv(source['BOTARK_DORMANT_ALL']),
    activeGroups: parseCsvEnv(source['BOTARK_ACTIVE_GROUPS']),
    dormantGroups: parseCsvEnv(source['BOTARK_DORMANT_GROUPS']),
    ...(defaultAutoPilotMode ? { defaultAutoPilotMode } : {}),
    ...(defaultAutoApproveMode ? { defaultAutoApproveMode } : {})
  }
}

export function getRuntimeModes(): RuntimeModes {
  try {
    const win = (globalThis as { window?: { electron?: { runtimeModes?: RuntimeModes } } }).window
    if (win?.electron?.runtimeModes) return win.electron.runtimeModes
  } catch {
    /* ignore in non-DOM contexts */
  }
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    if (env) return parseRuntimeModes(env)
  } catch {
    /* ignore */
  }
  return { enabledPlatforms: [], museOnly: false, dormantAll: false, activeGroups: [], dormantGroups: [] }
}

export function isPlatformEnabled(
  platformId: string,
  modes: RuntimeModes = getRuntimeModes()
): boolean {
  if (modes.enabledPlatforms.length === 0) return true
  const norm = platformId.trim().toLowerCase()
  return modes.enabledPlatforms.some((allowed) => allowed.toLowerCase() === norm)
}

function matchesSelector(
  selectors: readonly string[],
  candidates: readonly (string | undefined)[]
): boolean {
  if (selectors.length === 0) return false
  const lowered = selectors.map((s) => s.toLowerCase())
  for (const candidate of candidates) {
    if (!candidate) continue
    const norm = candidate.trim().toLowerCase()
    if (norm && lowered.includes(norm)) return true
  }
  return false
}

export interface DormantCheckInput {
  accountId: string
  platformId: string
  botId?: string
  groupId?: string
  groupName?: string
  dormantAccountIds?: readonly string[]
  dormantGroupIds?: readonly string[]
  /**
   * Persisted/runtime wake overrides that allow waking an account outside
   * `activeGroups` / `dormantGroups`. Ignored when `modes.dormantAll` is true
   * so startup global dormancy cannot be bypassed by prior persisted wakes.
   */
  awakeAccountIds?: readonly string[]
  /**
   * Explicit in-session manual wake overrides (never persisted across restarts)
   * that allow waking a specific account after startup even under `BOTARK_DORMANT_ALL=1`.
   */
  sessionAwakeAccountIds?: readonly string[]
  modes?: RuntimeModes
}

export function isAccountDormant(input: DormantCheckInput): boolean {
  const modes = input.modes ?? getRuntimeModes()
  if (input.dormantAccountIds?.includes(input.accountId)) return true
  if (modes.dormantAll) {
    return !input.sessionAwakeAccountIds?.includes(input.accountId)
  }
  if (input.sessionAwakeAccountIds?.includes(input.accountId)) return false
  if (input.awakeAccountIds?.includes(input.accountId)) return false
  if (input.groupId && input.dormantGroupIds?.includes(input.groupId)) return true

  const candidates = [input.groupId, input.groupName, input.accountId, input.botId]
  if (modes.dormantGroups.length > 0 && matchesSelector(modes.dormantGroups, candidates)) {
    return true
  }
  if (modes.activeGroups.length > 0 && !matchesSelector(modes.activeGroups, candidates)) {
    return true
  }
  return false
}

export function shouldAutoConnectAccount(input: DormantCheckInput): boolean {
  const modes = input.modes ?? getRuntimeModes()
  if (!isPlatformEnabled(input.platformId, modes)) return false
  if (isAccountDormant({ ...input, modes })) return false
  return true
}
