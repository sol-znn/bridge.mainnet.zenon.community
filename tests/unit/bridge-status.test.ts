// What the page says about the bridge, from reads of both chains.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { toBase64, toHex } from '../../src/znn/primitives.ts'

const mock = vi.hoisted(() => ({ reader: {} as any }))
vi.mock('../../src/evm/client.ts', () => ({ readClient: () => mock.reader }))
const zts = 'zts1znnxxxxxxxxxxxxx9z4ulx', token = '0x' + '12'.repeat(20), contract = '0x' + '34'.repeat(20), account = '0x' + '56'.repeat(20)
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
