// What the page makes of the bridge from the node's raw answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { formatAddress, toBase64, toHex } from '../../src/znn/primitives.ts'

const mock = vi.hoisted(() => ({ reader: {} as any }))
vi.mock('../../src/evm/client.ts', () => ({ readClient: () => mock.reader, writeClient: () => ({}) }))
const zts = 'zts1znnxxxxxxxxxxxxx9z4ulx', eth = '0x' + '12'.repeat(20), contract = '0xa98706106f7710d743186031be2245f33acea106'
const address = (n: number) => formatAddress(Uint8Array.from([0, ...Array(19).fill(n)])), producer = address(7), other = address(9)
const pub = secp256k1.getPublicKey(Uint8Array.from([...Array(31).fill(0), 1]), false), tss = publicKeyToAddress(('0x' + toHex(pub)) as `0x${string}`)
const token = { name: 'Zenon', symbol: 'ZNN', domain: '', tokenStandard: zts, decimals: 8, totalSupply: '1', maxSupply: '1', owner: producer }
const sign = toBase64(Uint8Array.from([0xd4, 0xbb, 0x11, 0xc0, 1, 2, 3, 4])), wrapCall = toBase64(Uint8Array.from([0x61, 0xd2, 0x24, 0xbc]))
const seconds = () => Math.floor(Date.now() / 1000)
const row = (toAddress: unknown, id = 'ab', height = 99) => ({ networkClass: 2, chainId: 1, id: id.repeat(32), toAddress, tokenStandard: zts, tokenAddress: eth, amount: '100', fee: '3', signature: '', creationMomentumHeight: height, token, confirmationsToFinality: 0 })
const call = (from: string, data: unknown, at = seconds()) => ({ pairedAccountBlock: { address: from, data }, confirmationDetail: { momentumHeight: 99, momentumTimestamp: at } })
let unsigned: any[], calls: any[], info: object
beforeEach(() => {
  vi.resetModules(); unsigned = []; calls = [call(producer, sign)]; info = {}
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fixture.invalid' })
  mock.reader = { getChainId: async () => 1, getBlockNumber: async () => 100n, readContract: async ({ functionName }: any) => ({ symbol: 'wZNN', name: 'Wrapped', decimals: 8, tokensInfo: [1n, 90n, true, true, true], isHalted: false, tss, balanceOf: 10n ** 12n } as any)[functionName] ?? 12n }
})
afterEach(() => vi.unstubAllGlobals())
const answers: Record<string, () => unknown> = {
  'embedded.bridge.getBridgeInfo': () => ({ administrator: producer, compressedTssECDSAPubKey: '', decompressedTssECDSAPubKey: toBase64(pub), allowKeyGen: false, halted: false, unhaltedAt: 0, unhaltDurationInMomentums: 0, tssNonce: 1, metadata: '{}', ...info }),
  'embedded.bridge.getOrchestratorInfo': () => ({ windowSize: 1, keyGenThreshold: 1, confirmationsToFinality: 5, estimatedMomentumTime: 10, allowKeyGenHeight: 0 }),
  'embedded.bridge.getAllNetworks': () => ({ list: [{ networkClass: 2, chainId: 1, name: 'Ethereum', contractAddress: contract, metadata: '{}', tokenPairs: [{ tokenStandard: zts, tokenAddress: eth, bridgeable: true, redeemable: true, owned: true, minAmount: '1', feePercentage: 300, redeemDelay: 90, metadata: '{}' }] }] }),
  'embedded.bridge.getAllUnsignedWrapTokenRequests': () => ({ count: unsigned.length, list: unsigned }),
  'ledger.getAccountBlocksByPage': () => ({ count: calls.length, list: calls }),
  'embedded.pillar.getAll': () => ({ list: [{ name: 'Alpha', producerAddress: producer }] }),
}
async function read(height = 100) {
  const { api, node } = await import('../../src/state/zenon.ts'), { ZenonApi } = await import('../../src/znn/api.ts')
  api.value = new ZenonApi({ call: async (method: string) => { if (!answers[method]) throw new Error(method); return answers[method]() }, callOrNull: async () => token } as any)
  Object.assign(node, { chainId: 1, conn: 'open', timestamp: seconds(), height })
  const state = await import('../../src/state/bridge.ts'); await state.loadBridge(); await state.loadHealth()
  return { ...state, node, blocked: () => state.transferBlocker(state.bridge.routes[0], 'wrap') }
}

describe('health read from the node', () => {
  it('writes a recipient the way the page does, whichever way it came', async () => {
    unsigned = [row(eth), row(eth.slice(2), 'cd', 10)]
    const x = await read(); expect(x.bridge.healthError).toBe(''); expect(x.blocked()).toBe('')
    expect(x.bridge.health!.waiting.map((w) => w.id.slice(0, 2))).toEqual(['cd', 'ab']); expect(x.bridge).toMatchObject({ unsignedCount: 2, healthSampled: false })
  })
  it('never takes a request it can\'t read for one that isn\'t waiting', async () => {
    unsigned = [row(null), row(eth)]; const x = await read()
    expect(x.bridge.health).toBeNull(); expect(x.blocked()).toBe('Bridge health unavailable')
  })
  it.each([['long', sign + 'A'.repeat(40_000)], ['missing', null], ['short', 'AA==']])('needs only the method of a call: %s data', async (_what, data) => {
    calls = [call(producer, data), call(producer, sign)]
    const x = await read(); expect(x.bridge.healthError).toBe(''); expect(x.bridge.health!.state).toBe('online')
  })
  it('still refuses a list that is no list', async () => {
    unsigned = 'nonsense' as any
    expect((await read()).blocked()).toBe('Bridge health unavailable')
  })
  it('takes a sign of life from a pillar\'s producer only', async () => {
    calls = [call(other, sign), call(other, wrapCall)]
    const x = await read(); expect(x.bridge.health).toMatchObject({ state: 'idle', lastAction: null, orchestrators: [{ producer: other, name: null }] })
    calls.push(call(producer, sign, seconds() - 60)); await x.loadHealth()
    expect(x.bridge.health).toMatchObject({ state: 'online', lastAction: { producer } })
  })
})
