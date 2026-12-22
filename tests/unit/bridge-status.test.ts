// What the page says about the bridge, from reads of both chains.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { toBase64, toHex } from '../../src/znn/primitives.ts'

const mock = vi.hoisted(() => ({ reader: {} as any }))
vi.mock('../../src/evm/client.ts', () => ({ readClient: () => mock.reader }))
const zts = 'zts1znnxxxxxxxxxxxxx9z4ulx', token = '0x' + '12'.repeat(20), contract = '0xA98706106F7710d743186031be2245F33AceA106', account = '0x' + '56'.repeat(20)
const pub = secp256k1.getPublicKey(Uint8Array.from([...Array(31).fill(0), 1]), false)
const tss = publicKeyToAddress(('0x' + toHex(pub)) as `0x${string}`)
const zToken = { name: 'Zenon', symbol: 'ZNN', tokenStandard: zts, decimals: 8 }
const NOW = Date.parse('2026-12-22T12:00:00Z') / 1000, HEIGHT = 14_881_000

/** A chain at 12.5 seconds per momentum, whose contract says 10. */
const timeOf = (height: number) => NOW - Math.round((HEIGHT - height) * 12.5)
const wrap = (height: number, change: object = {}) => ({ id: height.toString(16).padStart(64, '0'), networkClass: 2, chainId: 1, toAddress: account, tokenStandard: zts, tokenAddress: token,
  amount: 100n, fee: 3n, signature: '', creationMomentumHeight: height, confirmationsToFinality: 0, token: zToken, ...change })
const zenon = () => ({
  bridgeInfo: vi.fn(async () => ({ halted: false, allowKeyGen: false, metadata: '{}', decompressedTssECDSAPubKey: toBase64(pub) })),
  orchestratorInfo: vi.fn(async () => ({ estimatedMomentumTime: 10, confirmationsToFinality: 90 })),
  networks: vi.fn(async () => [{ networkClass: 2, chainId: 1, name: 'Fixture', contractAddress: contract, metadata: '{}', tokenPairs: [{ tokenStandard: zts, tokenAddress: token, bridgeable: true, redeemable: true, owned: true, feePercentage: 300, redeemDelay: 90, minAmount: 1n, metadata: '{}' }] }]),
  token: vi.fn(async () => zToken), wrapById: vi.fn(async () => null), unwrapByHashAndLog: vi.fn(async (): Promise<any> => null),
  wrapsTo: vi.fn(async () => ({ count: 0, list: [] as any[] })), unwrapsTo: vi.fn(async () => ({ count: 0, list: [] as any[] })),
  unsignedWraps: vi.fn(async () => ({ count: 0, list: [] as any[] })), pillarsByProducer: vi.fn(async () => ({})),
  bridgeBlocks: vi.fn(async () => [{ address: 'z1a', selector: 'd4bb11c0', momentumHeight: HEIGHT - 10, momentumTimestamp: NOW - 125 }]),
  momentumAt: vi.fn(async (height: number): Promise<any> => ({ height, chainIdentifier: 1, timestamp: timeOf(height) })),
})
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW * 1000)
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fixture.invalid' })
  mock.reader = {
    getChainId: vi.fn(async () => 1), getBlockNumber: vi.fn(async () => 1_000_000n),
    readContract: vi.fn(async ({ functionName }: any) => ({ symbol: 'wZNN', name: 'Wrapped Zenon', decimals: 8, tokensInfo: [1n, 600n, true, true, true], isHalted: false, tss, estimatedBlockTime: 3n, confirmationsToFinality: 260n, redeemsInfo: [0n, '0x' + '00'.repeat(32)] } as any)[functionName]),
    // 0.45 seconds per block, as BNB Chain runs; the contract says 3.
    getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: BigInt(Math.round(NOW - Number(1_000_000n - blockNumber) * 0.45)) })),
    getLogs: vi.fn(async (): Promise<any[]> => []),
  }
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
async function prepare(a = zenon()) {
  const { api, node } = await import('../../src/state/zenon.ts')
  api.value = a as any; Object.assign(node, { chainId: 1, conn: 'open', timestamp: NOW, height: HEIGHT, rate: 12.5 })
  const bridge = await import('../../src/state/bridge.ts')
  await bridge.loadBridge()
  return { a, api, node, ...bridge }
}

describe('ages and countdowns follow the chains, not the contracts', () => {
  it('dates a waiting request by its momentum and reads each one once', async () => {
    const a = zenon(), height = HEIGHT - 700_000
    a.unsignedWraps.mockResolvedValue({ count: 1, list: [wrap(height)] })
    const x = await prepare(a); await x.loadHealth()
    // 101 days; ten seconds per momentum would say 81.
    expect(x.bridge.health!.oldestWaitSeconds).toBe(NOW - timeOf(height)); expect(x.bridge.health!.message).toContain('101 days')
    await x.loadHealth(); expect(a.momentumAt).toHaveBeenCalledTimes(1)
  })
  it('estimates a time it could not read from the measured pace', async () => {
    const a = zenon(); a.unsignedWraps.mockResolvedValue({ count: 1, list: [wrap(HEIGHT - 2_000)] }); a.momentumAt.mockRejectedValue(new Error('node busy'))
    const x = await prepare(a); await x.loadHealth()
    expect(x.bridge.health!.oldestWaitSeconds).toBe(25_000); expect(x.bridge.healthError).toBe('')
  })
  it('takes no time from another node, height or chain', async () => {
    const x = await prepare(), { momentumTimes } = await import('../../src/state/momentums.ts'), height = HEIGHT - 1_000, ask = async () => (await momentumTimes(x.a as any, [height], 12.5))(height)
    // Answers for another height or chain leave the estimate.
    for (const wrong of [{ height: height + 1 }, { chainIdentifier: 3 }]) { x.a.momentumAt.mockResolvedValueOnce({ height, chainIdentifier: 1, timestamp: 5, ...wrong }); expect(await ask()).toBe(NOW - 12_500) }
    x.a.momentumAt.mockResolvedValueOnce({ height, chainIdentifier: 1, timestamp: NOW - 13_000 }); expect(await ask()).toBe(NOW - 13_000)
    x.node.url = 'wss://other.invalid'; x.a.momentumAt.mockResolvedValueOnce({ height, chainIdentifier: 1, timestamp: NOW - 11_000 }); expect(await ask()).toBe(NOW - 11_000)
  })
  it('never makes up a time from nothing', async () => {
    const x = await prepare(), { momentumTimes } = await import('../../src/state/momentums.ts'); x.node.height = 0; x.a.momentumAt.mockRejectedValue(new Error('node busy'))
    expect((await momentumTimes(x.a as any, [HEIGHT], 12.5))(HEIGHT)).toBe(NOW)
  })
  it('dates and counts down Activity rows the same way', async () => {
    const a = zenon(); a.wrapsTo.mockResolvedValue({ count: 2, list: [wrap(HEIGHT - 400_000), wrap(HEIGHT - 10, { confirmationsToFinality: 80 })] })
    await prepare(a)
    const { evm } = await import('../../src/state/evm.ts'); evm.account = account as `0x${string}`
    const { activity, refreshActivity } = await import('../../src/state/activity.ts'); await refreshActivity()
    expect(activity.items.map((i) => i.createdAt)).toEqual([timeOf(HEIGHT - 10), timeOf(HEIGHT - 400_000)])
    expect(activity.items[0].status).toMatchObject({ state: 'confirming', eta: 80 * 12.5 })
  })
  it('measures the pace of an EVM chain and keeps the contract\'s figure beside it', async () => {
    const x = await prepare()
    expect(x.bridge.evmNetworks[1]).toMatchObject({ blockTime: 0.45, statedBlockTime: 3 })
    // A failed measure leaves the last one, and never closes a route.
    mock.reader.getBlock.mockRejectedValue(new Error('block not found')); await x.loadBridge()
    expect(x.bridge.evmNetworks[1]).toMatchObject({ blockTime: 0.45, error: '' }); expect(x.bridge.routes[0].canUnwrap).toBe(true)
  })
  it('uses the contract\'s figure for a chain too short, or too new to the page, to measure', async () => {
    mock.reader.getBlock.mockRejectedValue(new Error('block not found'))
    expect((await prepare()).bridge.evmNetworks[1].blockTime).toBe(3)
    vi.resetModules(); mock.reader.getBlockNumber.mockResolvedValue(900n)
    expect((await prepare()).bridge.evmNetworks[1].blockTime).toBe(3)
  })
})

function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
describe('a refresh is not an outage', () => {
  async function refreshing() {
    const x = await prepare(); await x.loadHealth()
    const networks = await x.a.networks(), gate = deferred<typeof networks>()
    x.a.networks.mockReturnValue(gate.promise)
    return { ...x, networks, gate, route: x.bridge.routes[0], said: () => [x.transferBlocker(), x.transferHealthWarning(), x.transferBlocker(x.bridge.routes[0], 'wrap'), x.bridge.loaded, x.bridgeDown()] }
  }
  const well = ['', '', '', true, false]
  it('keeps the last read in force until the new one arrives', async () => {
    const x = await refreshing(), readAt = x.bridge.readAt; expect(x.said()).toEqual(well)
    vi.setSystemTime((NOW + 90) * 1000); x.node.timestamp = NOW + 90
    const pending = x.loadBridge(); await nextTick(); expect(x.said()).toEqual(well); expect(x.bridge.readAt).toBe(readAt)
    x.gate.resolve(x.networks); await pending; expect(x.said()).toEqual(well); expect(x.bridge.readAt).toBe(readAt + 90_000)
  })
  it('closes when the refresh fails, or when the last read has had its time', async () => {
    const x = await refreshing(), pending = x.loadBridge()
    vi.setSystemTime((NOW + 181) * 1000); x.node.timestamp = NOW + 181
    expect(x.transferBlocker(x.route, 'wrap', true)).toBe('Bridge configuration unavailable')
    vi.setSystemTime((NOW + 5) * 1000); x.node.timestamp = NOW + 5; expect(x.said()).toEqual(well)
    x.gate.reject(new Error('no answer')); await pending
    expect(x.transferBlocker(x.route, 'wrap', true)).toBe('Bridge configuration unavailable'); expect(x.bridgeDown()).toBe(true); expect(x.stillChecking()).toBe(false)
  })
  it('never carries a read over to another node', async () => {
    const x = await refreshing()
    x.node.epoch++; void x.loadBridge()
    expect(x.bridge.loaded).toBe(false); expect(x.transferBlocker()).toBe('Bridge configuration unavailable')
    x.gate.resolve(x.networks)
  })
  it('leaves Activity as it was read', async () => {
    const x = await refreshing()
    const { activity, refreshActivity, startActivity } = await import('../../src/state/activity.ts'), scope = effectScope()
    scope.run(startActivity); await refreshActivity(); const readAt = activity.readAt; expect(readAt).toBeGreaterThan(0)
    const pending = x.loadBridge(); await nextTick(); expect(activity.readAt).toBe(readAt); expect(activity.loading).toBe(false)
    x.gate.resolve(x.networks); await pending; expect(activity.readAt).toBe(readAt); scope.stop()
  })
})

describe('the first read', () => {
  async function starting(a = zenon()) {
    const { api, node } = await import('../../src/state/zenon.ts'), bridge = await import('../../src/state/bridge.ts'), scope = effectScope()
    expect(bridge.stillChecking()).toBe(true)
    api.value = a as any; Object.assign(node, { chainId: 1, conn: 'open', timestamp: NOW, height: HEIGHT })
    scope.run(bridge.startBridge)
    return { a, node, scope, ...bridge }
  }
  it('reads as checking, not as an outage, until health is known', async () => {
    const a = zenon(), blocks = await a.bridgeBlocks(), gate = deferred<typeof blocks>(); a.bridgeBlocks.mockReturnValue(gate.promise)
    const x = await starting(a)
    expect(x.stillChecking()).toBe(true); expect(x.bridgeDown()).toBe(false)
    await vi.waitFor(() => expect(x.bridge.healthLoading).toBe(true))
    // Loaded, health not yet: a transfer stays blocked, the page says it is checking.
    expect(x.transferBlocker()).toBe('Bridge health unavailable'); expect(x.stillChecking()).toBe(true)
    gate.resolve(blocks); await vi.waitFor(() => expect(x.transferBlocker()).toBe('')); expect(x.bridge.checking).toBe(false); x.scope.stop()
  })
  it.each(['bridgeInfo', 'bridgeBlocks'] as const)('says so at once when %s fails', async (read) => {
    const a = zenon(); a[read].mockRejectedValue(new Error('no answer'))
    const x = await starting(a); await vi.waitFor(() => expect(x.bridge.checking).toBe(false))
    expect(x.stillChecking()).toBe(false); expect(x.bridgeDown()).toBe(true); x.scope.stop()
  })
  it('gives up checking after 20 seconds, however often the node reconnects', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW * 1000)
    const a = zenon(); a.bridgeInfo.mockReturnValue(new Promise(() => {}))
    const x = await starting(a)
    for (let i = 0; i < 3; i++) { await vi.advanceTimersByTimeAsync(6_000); x.node.epoch++; expect(x.stillChecking()).toBe(true) }
    await vi.advanceTimersByTimeAsync(2_001); expect(x.stillChecking()).toBe(false); expect(x.bridgeDown()).toBe(true); x.scope.stop()
  })
  it('still says halted while the rest is being read', async () => {
    const a = zenon(), info = await a.bridgeInfo(); a.bridgeInfo.mockResolvedValue({ ...info, halted: true }); a.bridgeBlocks.mockReturnValue(new Promise(() => {}))
    const x = await starting(a); await vi.waitFor(() => expect(x.bridge.loaded).toBe(true))
    expect(x.bridge.checking).toBe(true); expect(x.stillChecking()).toBe(false); expect(x.bridgeDown()).toBe(true); x.scope.stop()
  })
  it('reads each part once, and again only when it is due', async () => {
    const x = await starting(); await vi.waitFor(() => expect(x.bridge.checking).toBe(false))
    const tick = async (seconds: number) => { vi.setSystemTime((NOW + seconds) * 1000); x.node.timestamp = NOW + seconds; x.node.tick++; await nextTick(); await new Promise((r) => setTimeout(r, 5)) }
    const reads = () => [x.a.networks.mock.calls.length, x.a.unsignedWraps.mock.calls.length], [n, h] = reads()
    await tick(12); await tick(60); expect(reads()).toEqual([n, h])
    await tick(91); expect(reads()).toEqual([n + 1, h + 1]); x.scope.stop()
  })
})
