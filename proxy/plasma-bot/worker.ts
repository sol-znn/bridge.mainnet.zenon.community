// A tokenless front for zenonhub's plasma bot, as a Cloudflare Worker.
//
// In proxy mode (VITE_PLASMA_BOT_URL) the page posts {"address": "z1…"} here
// with no Authorization header (src/core/plasmaBot.ts). The Worker adds the
// token, which lives only in its PLASMA_BOT_TOKEN secret, and forwards the
// address to zenonhub. The token never reaches a browser, so it cannot be read
// out of the published bundle.
//
// What it checks: the caller's Origin is one of ALLOWED_ORIGINS, the body is
// small JSON naming one Zenon user address, and, when the RATE_LIMITER binding
// is configured, the client is under its limit. The Origin check keeps other
// websites from using the Worker through a visitor's browser; it does not stop
// a script, which can send any Origin. Against scripts use RATE_LIMITER or a
// rate limiting rule on the Worker's route. zenonhub's own text is never passed
// on: the page shows its own words, and an upstream error is a third party's.

import { isUserAddress } from '../../src/znn/primitives.ts'

export const UPSTREAM = 'https://zenonhub.io/api/utilities/plasma-bot/fuse'
export const MAX_BODY_BYTES = 512
const UPSTREAM_TIMEOUT_MS = 8_000

export interface Env {
  /** zenonhub token with the plasma-bot ability. Set with `wrangler secret put`. */
  PLASMA_BOT_TOKEN?: string
  /** Comma-separated origins that may call, e.g. "https://bridge.zenon.foo". Empty allows none. */
  ALLOWED_ORIGINS?: string
  /** Optional Workers rate limiting binding, keyed by client address. */
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

type Headers = Record<string, string>

function reply(status: number, message: string, headers: Headers): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  })
}

function originAllowed(origin: string, env: Env): boolean {
  if (!origin) return false
  return (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean).includes(origin)
}

/** The body as text, or null when it is larger than MAX_BODY_BYTES. */
async function boundedText(request: Request): Promise<string | null> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0, text = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** The one Zenon user address the request names, or null. */
async function requestedAddress(request: Request): Promise<string | null> {
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('Content-Type') ?? '')) return null
  const text = await boundedText(request)
  if (text === null) return null
  try {
    const body = JSON.parse(text) as unknown
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null
    const address = (body as { address?: unknown }).address
    return typeof address === 'string' && isUserAddress(address) ? address : null
  } catch {
    return null
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin') ?? ''
    const allowed = originAllowed(origin, env)
    const cors: Headers = allowed ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' }

    if (request.method === 'OPTIONS') {
      if (!allowed) return reply(403, 'Origin not allowed', cors)
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' },
      })
    }
    if (request.method !== 'POST') return reply(405, 'Use POST', { ...cors, Allow: 'POST, OPTIONS' })
    if (!allowed) return reply(403, 'Origin not allowed', cors)
    if (!env.PLASMA_BOT_TOKEN) return reply(503, 'Plasma bot is not configured', cors)

    if (env.RATE_LIMITER) {
      const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' })
      if (!success) return reply(429, 'Too many requests', cors)
    }

    const address = await requestedAddress(request)
    if (!address) return reply(400, 'Send {"address": "z1…"} for a Zenon account', cors)

    let upstream: Response
    try {
      upstream = await fetch(UPSTREAM, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env.PLASMA_BOT_TOKEN}` },
        body: JSON.stringify({ address }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
    } catch {
      return reply(504, 'Plasma bot did not answer', cors)
    }
    await upstream.body?.cancel().catch(() => undefined)
    if (upstream.ok) return reply(200, 'Plasma requested', cors)
    return reply(upstream.status === 429 ? 429 : 502, 'Plasma bot refused the request', cors)
  },
}
