import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  MUSE_CONTROL_REQUEST_CHANNEL,
  MUSE_CONTROL_RESULT_CHANNEL,
  type MuseControlRequest,
  type MuseControlResponse
} from '@shared/museControl'
import {
  evaluateMuseControlApiStartup,
  parseMuseControlApiConfig as parseSharedMuseControlApiConfig,
  parseRuntimeModes,
  type MuseControlApiConfig
} from '@shared/runtimeModes'

export type { MuseControlApiConfig }

const MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_IPC_TIMEOUT_MS = 15_000
const RPC_IPC_TIMEOUT_MS = 60_000
const MAX_WAIT_TIMEOUT_MS = 300_000
const MAX_WAKE_WAIT_MS = 30_000
const MAX_FS_READ_BYTES = 4 * 1024 * 1024
const MCP_PROTOCOL_VERSION = '2025-06-18'

export function parseMuseControlApiConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): MuseControlApiConfig {
  return parseSharedMuseControlApiConfig(env)
}

function clampWakeWaitMs(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.min(MAX_WAKE_WAIT_MS, Math.max(0, Math.floor(raw)))
    : 10_000
}

function clampPromptTimeoutMs(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1_000, Math.floor(raw)))
    : 120_000
}

function clampMessagesLimit(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.min(100, Math.max(1, Math.floor(raw)))
    : 20
}

function computeIpcTimeoutMs(request: MuseControlRequest): number {
  if (request.op === 'wake_muse') {
    return Math.max(DEFAULT_IPC_TIMEOUT_MS, (request.waitOnlineMs ?? 10_000) + 5_000)
  }
  if (request.op === 'send_prompt' && request.wait) {
    return (request.timeoutMs ?? 120_000) + 10_000
  }
  if (
    request.op === 'muse_rpc' ||
    request.op === 'fs_list' ||
    request.op === 'fs_read' ||
    request.op === 'fs_write' ||
    request.op === 'refresh_quota' ||
    request.op === 'set_proxy' ||
    request.op === 'test_proxy_pool' ||
    request.op === 'import_proxy_pool'
  ) {
    return RPC_IPC_TIMEOUT_MS
  }
  return DEFAULT_IPC_TIMEOUT_MS
}

function sha256Buf(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest()
}

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!expectedToken || !authHeader) return false
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
  if (!match) return false
  const provided = match[1]!.trim()
  if (!provided) return false
  return timingSafeEqual(sha256Buf(provided), sha256Buf(expectedToken))
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('JSON body must be an object'), { statusCode: 400 })
  }
  return parsed as Record<string, unknown>
}

export type MuseControlExecutor = (
  request: MuseControlRequest,
  timeoutMs: number
) => Promise<MuseControlResponse>

const MCP_TOOLS = [
  {
    name: 'list_muses',
    description: 'List Meta Muse accounts managed by BotArk, including online/dormant status, group, typing state, and escalation flags.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional status filter: online, offline, busy, error' },
        group: { type: 'string', description: 'Optional group ID or group name filter' },
        dormant: { type: 'boolean', description: 'Optional dormant filter (true = dormant only, false = active only)' }
      }
    }
  },
  {
    name: 'get_muse_messages',
    description: 'Read recent conversation messages and parsed [STATUS:...] tag for a Meta Muse bot or account.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      }
    }
  },
  {
    name: 'wake_muse',
    description: 'Wake a dormant Meta Muse account and connect its Noise gateway without losing cookies or proxy settings.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId or botId' },
        waitOnlineMs: { type: 'integer', minimum: 0, maximum: 30000, default: 10000 }
      }
    }
  },
  {
    name: 'sleep_muse',
    description: 'Put a Meta Muse account into dormant mode (closes Noise WebSocket & timers while preserving cookies, device keys, and proxy bindings).',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId or botId' }
      }
    }
  },
  {
    name: 'send_muse_prompt',
    description: 'Send a prompt to an online Meta Muse bot. Set wait=true to await the final reply and parsed [STATUS:...] tag.',
    inputSchema: {
      type: 'object',
      required: ['target', 'text'],
      properties: {
        target: { type: 'string', description: 'accountId or botId' },
        text: { type: 'string', description: 'Prompt text to send' },
        newSession: { type: 'boolean', description: 'Start a fresh Muse cloud session before sending', default: false },
        wait: { type: 'boolean', description: 'Wait for assistant reply completion', default: false },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: MAX_WAIT_TIMEOUT_MS, default: 120000 }
      }
    }
  },
  {
    name: 'cancel_muse_run',
    description: 'Cancel an in-flight generation on a Meta Muse bot.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId or botId' }
      }
    }
  },
  {
    name: 'list_escalations',
    description: 'List all Meta Muse bots currently flagged with [STATUS:ESCALATE:...] or [STATUS:NEED_HUMAN:...] for Antigravity or human handoff.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'list_groups',
    description: 'List BotArk groups and per-status account counts without CDP access.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'muse_fs_list',
    description: 'List directory entries inside a Meta Muse cloud sandbox via native Noise RPC (zero chat messages).',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' },
        path: { type: 'string', description: 'Relative path inside Muse home (default: .)', default: '.' }
      }
    }
  },
  {
    name: 'muse_fs_read',
    description: 'Read a file from a Meta Muse cloud sandbox via chunked native fs.read RPC (returns base64).',
    inputSchema: {
      type: 'object',
      required: ['target', 'path'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' },
        path: { type: 'string', description: 'Relative path inside Muse home' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        maxBytes: { type: 'integer', minimum: 1, maximum: MAX_FS_READ_BYTES, default: 524288 }
      }
    }
  },
  {
    name: 'muse_fs_write',
    description: 'Write base64 content directly into a Meta Muse cloud sandbox via native fs.write RPC.',
    inputSchema: {
      type: 'object',
      required: ['target', 'path', 'data_base64'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' },
        path: { type: 'string', description: 'Relative path inside Muse home' },
        data_base64: { type: 'string', description: 'Base64-encoded file bytes' },
        overwrite: { type: 'boolean', default: true },
        append: { type: 'boolean', default: false },
        create_parent: { type: 'boolean', default: true }
      }
    }
  },
  {
    name: 'muse_rpc',
    description: 'Invoke a native Meta Muse Noise RPC method on a target account.',
    inputSchema: {
      type: 'object',
      required: ['target', 'method'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' },
        method: { type: 'string', description: 'Native RPC method name (e.g. fs.list, fs.stat)' },
        params: { type: 'object', description: 'Optional JSON parameters object' }
      }
    }
  },
  {
    name: 'refresh_muse_quota',
    description: 'Run a lightweight non-waking quota & liveness probe on a Meta Muse account.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'accountId, botId, or exact bot name' }
      }
    }
  }
] as const

function statusForErrorCode(code: string): number {
  switch (code) {
    case 'not_found':
      return 404
    case 'invalid_request':
      return 400
    case 'offline':
    case 'busy':
      return 409
    case 'timeout':
      return 504
    case 'session_failed':
    case 'send_failed':
      return 502
    case 'unavailable':
      return 503
    default:
      return 500
  }
}

export function shouldStartMuseControlApi(
  env: Readonly<Record<string, string | undefined>> = process.env
): { start: boolean; reason?: string; config: MuseControlApiConfig } {
  return evaluateMuseControlApiStartup(env)
}

export interface MuseControlServerHandle {
  readonly server: Server
  readonly host: string
  readonly port: number
  close(): Promise<void>
}

export async function createMuseControlHttpServer(opts: {
  host: string
  port: number
  token: string
  version?: string
  execute: MuseControlExecutor
  isRendererReady?: () => boolean
  env?: Readonly<Record<string, string | undefined>>
}): Promise<MuseControlServerHandle> {
  if (!opts.token || opts.token.length < 16) {
    throw new Error('Muse control API requires a token of at least 16 characters')
  }
  const startedAt = Date.now()
  const modes = parseRuntimeModes(opts.env ?? process.env)

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400
      sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON' } })
      return
    }
    const id = body['id'] ?? null
    const method = typeof body['method'] === 'string' ? body['method'] : ''
    const params = (body['params'] && typeof body['params'] === 'object' && !Array.isArray(body['params'])
      ? body['params']
      : {}) as Record<string, unknown>

    if (method === 'notifications/initialized') {
      res.writeHead(204)
      res.end()
      return
    }
    if (method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'botark-muse-control', version: opts.version ?? '0.29.0' }
        }
      })
      return
    }
    if (method === 'tools/list') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } })
      return
    }
    if (method === 'tools/call') {
      const toolName = typeof params['name'] === 'string' ? params['name'] : ''
      const args = (params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? params['arguments']
        : {}) as Record<string, unknown>
      let request: MuseControlRequest | null = null
      let ipcTimeout = DEFAULT_IPC_TIMEOUT_MS
      if (toolName === 'list_muses') {
        request = {
          op: 'list_muses',
          ...(typeof args['status'] === 'string' ? { status: args['status'] } : {}),
          ...(typeof args['group'] === 'string' ? { group: args['group'] } : {}),
          ...(typeof args['dormant'] === 'boolean' ? { dormant: args['dormant'] } : {})
        }
      } else if (toolName === 'get_muse_messages') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = {
          op: 'get_messages',
          target: args['target'].trim(),
          limit: clampMessagesLimit(args['limit'])
        }
      } else if (toolName === 'wake_muse') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = { op: 'wake_muse', target: args['target'].trim(), waitOnlineMs: clampWakeWaitMs(args['waitOnlineMs']) }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'sleep_muse') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = { op: 'sleep_muse', target: args['target'].trim() }
      } else if (toolName === 'send_muse_prompt') {
        if (typeof args['target'] !== 'string' || !args['target'].trim() || typeof args['text'] !== 'string' || !args['text'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required arguments: target, text' }] } })
          return
        }
        const wait = args['wait'] === true
        request = {
          op: 'send_prompt',
          target: args['target'].trim(),
          text: args['text'],
          newSession: args['newSession'] === true,
          wait,
          timeoutMs: clampPromptTimeoutMs(args['timeoutMs'])
        }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'cancel_muse_run') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = { op: 'cancel_run', target: args['target'].trim() }
      } else if (toolName === 'list_escalations') {
        request = { op: 'list_escalations' }
      } else if (toolName === 'list_groups') {
        request = { op: 'list_groups' }
      } else if (toolName === 'muse_fs_list') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = {
          op: 'fs_list',
          target: args['target'].trim(),
          path: typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : '.'
        }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'muse_fs_read') {
        if (typeof args['target'] !== 'string' || !args['target'].trim() || typeof args['path'] !== 'string' || !args['path'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required arguments: target, path' }] } })
          return
        }
        request = {
          op: 'fs_read',
          target: args['target'].trim(),
          path: args['path'].trim(),
          offset: typeof args['offset'] === 'number' && Number.isFinite(args['offset']) ? Math.max(0, Math.floor(args['offset'])) : 0,
          maxBytes: typeof args['maxBytes'] === 'number' && Number.isFinite(args['maxBytes'])
            ? Math.min(MAX_FS_READ_BYTES, Math.max(1, Math.floor(args['maxBytes'])))
            : 524288
        }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'muse_fs_write') {
        if (
          typeof args['target'] !== 'string' || !args['target'].trim() ||
          typeof args['path'] !== 'string' || !args['path'].trim() ||
          typeof args['data_base64'] !== 'string'
        ) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required arguments: target, path, data_base64' }] } })
          return
        }
        request = {
          op: 'fs_write',
          target: args['target'].trim(),
          path: args['path'].trim(),
          data_base64: args['data_base64'],
          overwrite: args['overwrite'] !== false,
          append: args['append'] === true,
          create_parent: args['create_parent'] !== false
        }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'muse_rpc') {
        if (typeof args['target'] !== 'string' || !args['target'].trim() || typeof args['method'] !== 'string' || !args['method'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required arguments: target, method' }] } })
          return
        }
        const rpcParams = args['params'] && typeof args['params'] === 'object' && !Array.isArray(args['params'])
          ? (args['params'] as Record<string, unknown>)
          : {}
        request = { op: 'muse_rpc', target: args['target'].trim(), method: args['method'].trim(), params: rpcParams }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else if (toolName === 'refresh_muse_quota') {
        if (typeof args['target'] !== 'string' || !args['target'].trim()) {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] } })
          return
        }
        request = { op: 'refresh_quota', target: args['target'].trim() }
        ipcTimeout = computeIpcTimeoutMs(request)
      } else {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } })
        return
      }

      const result = await opts.execute(request, ipcTimeout)
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          isError: !result.ok,
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        }
      })
      return
    }

    sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const pathname = url.pathname.replace(/\/+$/, '') || '/'
      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          service: 'botark-muse-control',
          version: opts.version ?? '0.29.0',
          museOnly: modes.museOnly,
          dormantAll: modes.dormantAll,
          rendererReady: opts.isRendererReady ? opts.isRendererReady() : true,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
        })
        return
      }

      if (!verifyBearerToken(req.headers.authorization, opts.token)) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', message: 'Valid Bearer token required' })
        return
      }

      if (method === 'POST' && pathname === '/mcp') {
        await handleMcp(req, res)
        return
      }

      if (method === 'GET' && pathname === '/v1/muses') {
        const statusParam = url.searchParams.get('status')?.trim() || undefined
        const groupParam = url.searchParams.get('group')?.trim() || undefined
        const dormantRaw = url.searchParams.get('dormant')?.trim().toLowerCase()
        const dormantParam = dormantRaw === 'true' ? true : dormantRaw === 'false' ? false : undefined
        const result = await opts.execute(
          {
            op: 'list_muses',
            ...(statusParam ? { status: statusParam } : {}),
            ...(groupParam ? { group: groupParam } : {}),
            ...(dormantParam !== undefined ? { dormant: dormantParam } : {})
          },
          DEFAULT_IPC_TIMEOUT_MS
        )
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      if (method === 'GET' && pathname === '/v1/escalations') {
        const result = await opts.execute({ op: 'list_escalations' }, DEFAULT_IPC_TIMEOUT_MS)
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      if (method === 'GET' && pathname === '/v1/groups') {
        const result = await opts.execute({ op: 'list_groups' }, DEFAULT_IPC_TIMEOUT_MS)
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      if (method === 'GET' && pathname === '/v1/proxy-pool') {
        const result = await opts.execute({ op: 'list_proxy_pool' }, DEFAULT_IPC_TIMEOUT_MS)
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      if (method === 'POST' && pathname === '/v1/proxy-pool/test') {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
        const ids = Array.isArray(body['ids']) ? body['ids'].filter((x): x is string => typeof x === 'string') : undefined
        const reqMsg: MuseControlRequest = { op: 'test_proxy_pool', ...(ids ? { ids } : {}) }
        const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      if (method === 'POST' && pathname === '/v1/proxy-pool/import') {
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode ?? 400
          sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
          return
        }
        const rawText = typeof body['rawText'] === 'string' ? body['rawText'] : ''
        if (!rawText.trim()) {
          sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Field "rawText" is required' })
          return
        }
        const dm = body['defaultMode']
        const defaultMode = dm === 'http' || dm === 'https' || dm === 'socks5' ? dm : undefined
        const reqMsg: MuseControlRequest = { op: 'import_proxy_pool', rawText, ...(defaultMode ? { defaultMode } : {}) }
        const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
        sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
        return
      }

      const fsMatch = /^\/v1\/muses\/([^/]+)\/fs\/(list|read|write)$/.exec(pathname)
      if (fsMatch) {
        const target = decodeURIComponent(fsMatch[1]!)
        const fsAction = fsMatch[2]!
        if (method === 'GET' && fsAction === 'list') {
          const relPath = url.searchParams.get('path')?.trim() || '.'
          const reqMsg: MuseControlRequest = { op: 'fs_list', target, path: relPath }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && fsAction === 'read') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400
            sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
            return
          }
          const relPath = typeof body['path'] === 'string' ? body['path'].trim() : ''
          if (!relPath) {
            sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Field "path" is required' })
            return
          }
          const offset = typeof body['offset'] === 'number' && Number.isFinite(body['offset']) ? Math.max(0, Math.floor(body['offset'])) : 0
          const maxBytes = typeof body['maxBytes'] === 'number' && Number.isFinite(body['maxBytes'])
            ? Math.min(MAX_FS_READ_BYTES, Math.max(1, Math.floor(body['maxBytes'])))
            : 524288
          const chunkSize = typeof body['chunkSize'] === 'number' && Number.isFinite(body['chunkSize'])
            ? Math.min(131072, Math.max(4096, Math.floor(body['chunkSize'])))
            : 65536
          const reqMsg: MuseControlRequest = { op: 'fs_read', target, path: relPath, offset, maxBytes, chunkSize }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && fsAction === 'write') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400
            sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
            return
          }
          const relPath = typeof body['path'] === 'string' ? body['path'].trim() : ''
          const dataB64 = typeof body['data_base64'] === 'string' ? body['data_base64'] : ''
          if (!relPath || typeof body['data_base64'] !== 'string') {
            sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Fields "path" and "data_base64" are required' })
            return
          }
          const reqMsg: MuseControlRequest = {
            op: 'fs_write',
            target,
            path: relPath,
            data_base64: dataB64,
            overwrite: body['overwrite'] !== false,
            append: body['append'] === true,
            create_parent: body['create_parent'] !== false
          }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
      }

      const museMatch = /^\/v1\/muses\/([^/]+)\/(messages|wake|sleep|send|cancel|rpc|refresh-quota|proxy)$/.exec(pathname)
      if (museMatch) {
        const target = decodeURIComponent(museMatch[1]!)
        const action = museMatch[2]!
        if (method === 'POST' && action === 'rpc') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400
            sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
            return
          }
          const rpcMethod = typeof body['method'] === 'string' ? body['method'].trim() : ''
          if (!rpcMethod) {
            sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Field "method" is required' })
            return
          }
          const rpcParams = body['params'] && typeof body['params'] === 'object' && !Array.isArray(body['params'])
            ? (body['params'] as Record<string, unknown>)
            : {}
          const reqMsg: MuseControlRequest = { op: 'muse_rpc', target, method: rpcMethod, params: rpcParams }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'refresh-quota') {
          const reqMsg: MuseControlRequest = { op: 'refresh_quota', target }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'GET' && action === 'proxy') {
          const reqMsg: MuseControlRequest = { op: 'get_proxy', target }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'proxy') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400
            sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
            return
          }
          const cfg = body['config'] && typeof body['config'] === 'object' && !Array.isArray(body['config'])
            ? (body['config'] as Record<string, unknown>)
            : body
          const reqMsg: MuseControlRequest = {
            op: 'set_proxy',
            target,
            config: cfg,
            disconnectFirst: body['disconnectFirst'] === true
          }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'GET' && action === 'messages') {
          const limit = clampMessagesLimit(Number(url.searchParams.get('limit') ?? '20'))
          const reqMsg: MuseControlRequest = { op: 'get_messages', target, limit }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'wake') {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>))
          const reqMsg: MuseControlRequest = { op: 'wake_muse', target, waitOnlineMs: clampWakeWaitMs(body['waitOnlineMs']) }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'sleep') {
          const reqMsg: MuseControlRequest = { op: 'sleep_muse', target }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'send') {
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(req)
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400
            sendJson(res, status, { ok: false, code: 'invalid_request', message: err instanceof Error ? err.message : 'Invalid JSON' })
            return
          }
          const text = typeof body['text'] === 'string' ? body['text'] : ''
          if (!text.trim()) {
            sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Field "text" is required' })
            return
          }
          const reqMsg: MuseControlRequest = {
            op: 'send_prompt',
            target,
            text,
            newSession: body['newSession'] === true,
            wait: body['wait'] === true,
            timeoutMs: clampPromptTimeoutMs(body['timeoutMs'])
          }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
        if (method === 'POST' && action === 'cancel') {
          const reqMsg: MuseControlRequest = { op: 'cancel_run', target }
          const result = await opts.execute(reqMsg, computeIpcTimeoutMs(reqMsg))
          sendJson(res, result.ok ? 200 : statusForErrorCode(result.code), result)
          return
        }
      }

      sendJson(res, 404, { ok: false, code: 'not_found', message: `No route for ${method} ${pathname}` })
    })().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Internal server error'
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'error', message })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port

  return {
    server,
    host: opts.host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

/* -------------------------------------------------------------------------- */
/* Main-process singleton & IPC bridge to primary BrowserWindow               */
/* -------------------------------------------------------------------------- */

let activeHandle: MuseControlServerHandle | null = null
let ipcRegistered = false
const pendingIpc = new Map<
  string,
  { contents: WebContents; finish: (res: MuseControlResponse) => void }
>()

function resolvePrimaryContents(getWindow: () => BrowserWindow | null): WebContents | undefined {
  const win = getWindow()
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) return win.webContents
  const all = typeof BrowserWindow.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []
  return all.find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())?.webContents
}

function ensureIpcResultListener(getWindow: () => BrowserWindow | null): void {
  if (ipcRegistered) return
  ipcRegistered = true
  ipcMain.on(MUSE_CONTROL_RESULT_CHANNEL, (event, requestId: unknown, response: unknown) => {
    if (typeof requestId !== 'string') return
    const primary = resolvePrimaryContents(getWindow)
    if (!primary || !event.senderFrame || event.sender !== primary || event.senderFrame !== primary.mainFrame) return
    const entry = pendingIpc.get(requestId)
    if (!entry) return
    pendingIpc.delete(requestId)
    entry.finish(response as MuseControlResponse)
  })
}

function sendToRenderer(
  getWindow: () => BrowserWindow | null,
  request: MuseControlRequest,
  timeoutMs: number
): Promise<MuseControlResponse> {
  const contents = resolvePrimaryContents(getWindow)
  if (!contents) {
    return Promise.resolve({
      op: request.op,
      ok: false,
      code: 'unavailable',
      message: 'Desktop renderer is not ready yet'
    })
  }
  const requestId = randomUUID()
  return new Promise<MuseControlResponse>((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingIpc.delete(requestId)) return
      resolve({
        op: request.op,
        ok: false,
        code: 'timeout',
        message: `Renderer did not answer "${request.op}" within ${timeoutMs}ms`
      })
    }, timeoutMs)
    timer.unref?.()
    pendingIpc.set(requestId, {
      contents,
      finish: (response) => {
        clearTimeout(timer)
        resolve(response)
      }
    })
    contents.send(MUSE_CONTROL_REQUEST_CHANNEL, requestId, request)
  })
}

export async function startMuseControlApiFromEnv(
  getWindow: () => BrowserWindow | null,
  version?: string
): Promise<void> {
  const check = shouldStartMuseControlApi(process.env)
  if (!check.start) {
    if (check.reason === 'platform_disabled') {
      console.info('[muse-control-api] skipped: meta-muse platform is disabled by BOTARK_ENABLED_PLATFORMS')
    } else if (check.reason === 'missing_token') {
      console.warn('[muse-control-api] skipped: set BOTARK_MUSE_API_TOKEN >= 16 chars')
    }
    return
  }
  const cfg = check.config
  if (activeHandle) return
  ensureIpcResultListener(getWindow)
  try {
    activeHandle = await createMuseControlHttpServer({
      host: cfg.host,
      port: cfg.port,
      token: cfg.token,
      version,
      isRendererReady: () => Boolean(resolvePrimaryContents(getWindow)),
      execute: (request, timeoutMs) => sendToRenderer(getWindow, request, timeoutMs)
    })
    console.info(`[muse-control-api] listening on http://${activeHandle.host}:${activeHandle.port} (REST + /mcp)`)
  } catch (error) {
    console.error('[muse-control-api] failed to start:', error instanceof Error ? error.message : String(error))
  }
}

export async function stopMuseControlApi(): Promise<void> {
  for (const [id, entry] of pendingIpc.entries()) {
    pendingIpc.delete(id)
    entry.finish({ op: 'list_muses', ok: false, code: 'unavailable', message: 'Server shutting down' })
  }
  const handle = activeHandle
  activeHandle = null
  if (handle) await handle.close()
}
