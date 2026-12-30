import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readClient } from '../../src/evm/client.ts'
import { inTime } from '../../src/core/in-time.ts'
import { userMessage } from '../../src/core/errors.ts'
import { reconcileEvm } from '../../src/state/reconcile.ts'
import { bridgeAbi } from '../../src/evm/abi.ts'

beforeEach(() => vi.useFakeTimers())
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const never = () => new Promise<never>(() => {})
/** As walletForReads hands it over. */
const own = (request: (...args: any[]) => Promise<unknown>) => ({ provider: { request }, chainId: 1, limitMs: 10_000 })

describe('reads through a wallet', () => {
  it('use its own provider on its own chain only', async () => {
    const request = vi.fn(async () => '0x38'), fetched = vi.fn(async () => { throw new Error('offline') }); vi.stubGlobal('fetch', fetched)
    await expect(readClient(56, { provider: { request }, chainId: 56 }).getChainId()).resolves.toBe(56)
    expect(request).toHaveBeenCalledTimes(1); expect(fetched).not.toHaveBeenCalled()
    const elsewhere = expect(readClient(1, { provider: { request }, chainId: 56 }).getChainId()).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(60_000); await elsewhere
    expect(request).toHaveBeenCalledTimes(1); expect(fetched).toHaveBeenCalled()
  })
  it('end when a locked wallet never answers, without asking it again, and say what to do', async () => {
    const request = vi.fn(never), reader = readClient(1, own(request))
    const failures: unknown[] = []
    void reader.getChainId().catch((error) => failures.push(error))
    void reader.readContract({ address: '0xA98706106F7710d743186031be2245F33AceA106', abi: bridgeAbi, functionName: 'isHalted' }).catch((error) => failures.push(error))
    await vi.advanceTimersByTimeAsync(9_999); expect(failures).toEqual([])
    await vi.advanceTimersByTimeAsync(1); expect(failures).toHaveLength(2); expect(request).toHaveBeenCalledTimes(2)
    for (const error of failures) expect(userMessage(error)).toEqual({ text: "Your wallet doesn't answer. Unlock it and try again.", declined: false })
    await vi.advanceTimersByTimeAsync(60_000); expect(request).toHaveBeenCalledTimes(2)
  })
  it('have ten seconds each, not together: a slow answer is still an answer', async () => {
    const request = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve('0x1'), 9_000))), reader = readClient(1, own(request))
    let last = 0
    void (async () => { for (let i = 0; i < 5; i++) last = await reader.getChainId() })()
    await vi.advanceTimersByTimeAsync(44_000); expect(last).toBe(1); expect(request).toHaveBeenCalledTimes(5)
  })
  it('wait as long as it takes for a send the user is making', async () => {
    const request = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve('0x1'), 3_600_000))), chainId = readClient(1, { provider: { request }, chainId: 1 }).getChainId()
    await vi.advanceTimersByTimeAsync(3_600_000); await expect(chainId).resolves.toBe(1); expect(request).toHaveBeenCalledTimes(1)
  })
  it('let the check of a send end too', async () => {
    const operation = { id: 'a', source: 'evm' as const, chainId: 1, account: '0x' + '12'.repeat(20), kind: 'unwrap', payload: JSON.stringify({ to: '0x' + '34'.repeat(20), data: '0x', value: '0' }), state: 'submitted' as const, createdAt: 1, hash: '0x' + 'ab'.repeat(32) }
    const check = expect(reconcileEvm(readClient(1, own(never)), operation)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(10_000); await check
  })
})

describe('an answer that may never come', () => {
  it('passes on what arrives in time and stops the clock', async () => {
    await expect(inTime(Promise.resolve(7), 1000)).resolves.toBe(7)
    await expect(inTime(Promise.reject(new Error('refused')), 1000)).rejects.toThrow('refused')
    await vi.advanceTimersByTimeAsync(0); expect(vi.getTimerCount()).toBe(0)
  })
  it('gives up after the limit', async () => {
    const late = expect(inTime(never(), 1000)).rejects.toThrow('RPC did not answer')
    await vi.advanceTimersByTimeAsync(1000); await late
  })
})
