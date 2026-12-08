import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker, { MAX_BODY_BYTES, UPSTREAM, type Env } from '../../proxy/plasma-bot/worker.ts'
import { requestPlasma } from '../../src/core/plasmaBot.ts'
import { BRIDGE } from '../../src/config.ts'
import { formatAddress } from '../../src/znn/primitives.ts'

const page = 'https://bridge.fixture.invalid'
const proxy = 'https://plasma.fixture.invalid/'
const secret = 'fixture-token'
const account = formatAddress(Uint8Array.from([0, ...Array(19).fill(7)]))
const env = (extra: Partial<Env> = {}): Env => ({ PLASMA_BOT_TOKEN: secret, ALLOWED_ORIGINS: `https://other.invalid, ${page}`, ...extra })

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(proxy, {
    method: 'POST',
    headers: { Origin: page, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

let upstream: ReturnType<typeof vi.fn>
beforeEach(() => {
  upstream = vi.fn(async () => new Response(JSON.stringify({ message: 'zenonhub words' }), { status: 200 }))
  vi.stubGlobal('fetch', upstream)
})
afterEach(() => vi.unstubAllGlobals())

describe('plasma bot proxy', () => {
  it('forwards a Zenon account with the secret token and answers in its own words', async () => {
    const res = await worker.fetch(post({ address: account }), env())
    expect(res.status).toBe(200)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(page)
    const text = await res.text()
    expect(JSON.parse(text)).toEqual({ message: 'Plasma requested' })
    expect(text).not.toContain(secret)
    expect(upstream).toHaveBeenCalledTimes(1)
    const [url, init] = upstream.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(UPSTREAM)
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`)
    expect(JSON.parse(init.body as string)).toEqual({ address: account })
  })

  it('answers a preflight only for an allowed origin', async () => {
    const ok = await worker.fetch(new Request(proxy, { method: 'OPTIONS', headers: { Origin: page } }), env())
    expect(ok.status).toBe(204)
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(page)
    expect(ok.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type')
    const refused = await worker.fetch(new Request(proxy, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.invalid' } }), env())
    expect(refused.status).toBe(403)
    expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it.each([
    ['another origin', post({ address: account }, { Origin: 'https://elsewhere.invalid' }), env(), 403],
    ['no origin', new Request(proxy, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: account }) }), env(), 403],
    ['no allowed origins', post({ address: account }), env({ ALLOWED_ORIGINS: '' }), 403],
    ['no token', post({ address: account }), env({ PLASMA_BOT_TOKEN: '' }), 503],
    ['GET', new Request(proxy, { headers: { Origin: page } }), env(), 405],
  ])('refuses %s without calling zenonhub', async (_name, request, config, status) => {
    const res = await worker.fetch(request, config)
    expect(res.status).toBe(status)
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each([
    ['an embedded contract', { address: BRIDGE }],
    ['not an address', { address: 'z1x' }],
    ['a list', [account]],
    ['no address', {}],
    ['malformed JSON', '{"address":'],
    ['an oversized body', { address: account, pad: 'x'.repeat(MAX_BODY_BYTES) }],
  ])('refuses %s', async (_name, body) => {
    const res = await worker.fetch(post(body), env())
    expect(res.status).toBe(400)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('refuses a body that is not JSON', async () => {
    const res = await worker.fetch(post({ address: account }, { 'Content-Type': 'text/plain' }), env())
    expect(res.status).toBe(400)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('keeps zenonhub refusals and failures in its own words', async () => {
    upstream.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Unauthenticated. account details' }), { status: 401 }))
    const refused = await worker.fetch(post({ address: account }), env())
    expect(refused.status).toBe(502)
    expect(await refused.text()).not.toContain('account details')
    upstream.mockResolvedValueOnce(new Response('', { status: 429 }))
    expect((await worker.fetch(post({ address: account }), env())).status).toBe(429)
    upstream.mockRejectedValueOnce(new Error('timeout'))
    expect((await worker.fetch(post({ address: account }), env())).status).toBe(504)
  })

  it('applies the rate limiter per client before calling zenonhub', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    const res = await worker.fetch(post({ address: account }, { 'CF-Connecting-IP': '192.0.2.1' }), env({ RATE_LIMITER: { limit } }))
    expect(res.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ key: '192.0.2.1' })
    expect(upstream).not.toHaveBeenCalled()
  })

  it('serves the page in proxy mode with no token in the browser', async () => {
    const browserFetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(proxy)
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined()
      return worker.fetch(new Request(url, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: page } }), env())
    })
    const result = await requestPlasma(account, { url: proxy, token: '', page: '', mode: 'proxy' }, browserFetch as unknown as typeof fetch)
    expect(result).toEqual({ ok: true, message: 'Plasma requested' })
    expect(upstream).toHaveBeenCalledTimes(1)
  })
})
