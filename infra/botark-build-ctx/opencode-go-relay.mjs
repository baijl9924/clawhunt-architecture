// Local OpenCode Go header-adapter relay for BotArk Auto-Pilot.
// Listens on 127.0.0.1:18890 (loopback only) and forwards /v1/* to
// https://opencode.ai/zen/go/v1/* (or configurable UPSTREAM + optional fallback
// upstream on HTTP 402/429) with required User-Agent and stable x-opencode-session
// headers. Never stores API keys; forwards the caller's Authorization header as-is.

import http from 'node:http'

const PORT = Number(process.env.OPENCODE_RELAY_PORT || 18890)
const HOST = '127.0.0.1'
const UPSTREAM = (process.env.OPENCODE_RELAY_UPSTREAM || 'https://opencode.ai/zen/go').replace(/\/+$/, '')
const FALLBACK_UPSTREAM = (process.env.OPENCODE_RELAY_FALLBACK_UPSTREAM || '').trim().replace(/\/+$/, '')
const FALLBACK_API_KEY = (process.env.OPENCODE_RELAY_FALLBACK_KEY || '').trim()
const DEFAULT_UA = 'BotArk/1.0'
const DEFAULT_SESSION = 'botark-autopilot-v1'
const MAX_BODY_BYTES = 10 * 1024 * 1024

let lastStatus = null
let lastError = null
let lastAt = null

async function readBoundedBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 10 MiB limit'), { status: 413 })
    }
    chunks.push(chunk)
  }
  return chunks.length ? Buffer.concat(chunks) : undefined
}

async function forwardOnce(baseUrl, urlPath, method, headers, body, signal) {
  const upstreamRes = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    redirect: 'error',
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
    signal,
  })
  const respBuf = Buffer.from(await upstreamRes.arrayBuffer())
  return {
    status: upstreamRes.status,
    contentType: upstreamRes.headers.get('content-type') || 'application/json',
    retryAfter: upstreamRes.headers.get('retry-after'),
    body: respBuf,
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = req.url || '/'
    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({
        ok: true,
        upstream: UPSTREAM,
        hasFallback: Boolean(FALLBACK_UPSTREAM),
        lastStatus,
        lastError,
        lastAt,
      }))
      return
    }
    if (!urlPath.startsWith('/v1/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Only /v1/* paths are forwarded' }))
      return
    }

    const body = await readBoundedBody(req)
    const headers = {
      'User-Agent': DEFAULT_UA,
      'x-opencode-session': String(req.headers['x-opencode-session'] || DEFAULT_SESSION),
    }
    if (req.headers['authorization']) headers['Authorization'] = String(req.headers['authorization'])
    if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type'])

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      let out = await forwardOnce(UPSTREAM, urlPath, req.method || 'POST', headers, body, controller.signal)
      if ((out.status === 402 || out.status === 429) && FALLBACK_UPSTREAM) {
        const fbHeaders = { ...headers }
        if (FALLBACK_API_KEY) fbHeaders['Authorization'] = `Bearer ${FALLBACK_API_KEY}`
        out = await forwardOnce(FALLBACK_UPSTREAM, urlPath, req.method || 'POST', fbHeaders, body, controller.signal)
      }
      lastStatus = out.status
      lastError = out.status >= 400 ? out.body.toString('utf8').slice(0, 180) : null
      lastAt = Date.now()
      const respHeaders = { 'Content-Type': out.contentType, 'Cache-Control': 'no-store' }
      if (out.retryAfter) respHeaders['Retry-After'] = out.retryAfter
      res.writeHead(out.status, respHeaders)
      res.end(out.body)
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    const code = typeof err?.status === 'number' ? err.status : 502
    lastStatus = code
    lastError = String(err)
    lastAt = Date.now()
    res.writeHead(code, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: String(err) }))
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[opencode-go-relay] listening on http://${HOST}:${PORT} -> ${UPSTREAM}`)
})
