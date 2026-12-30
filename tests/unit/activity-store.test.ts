// Activity's rows: two tabs that write them down and wraps Zenon refused.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { signTss, wrapMessage } from '../../e2e/lib/messages.ts'
import { formatAddress, toBase64, toHex } from '../../src/znn/primitives.ts'

const mock = vi.hoisted(() => ({ chainId: 1, sent: [] as any[], simulate: async () => ({}) as any }))
vi.mock('../../src/evm/client.ts', () => ({
  readClient: (chainId: number) => ({ getChainId: async () => chainId, getBlockNumber: async () => 1000n, simulateContract: () => mock.simulate(),
    readContract: async ({ functionName }: any) => ({ symbol: 'wZNN', name: 'Wrapped', decimals: 8, tokensInfo: [1n, 90n, true, true, true], isHalted: false, tss, redeemsInfo: [0n, '0x' + '00'.repeat(32)], balanceOf: 10n ** 12n } as any)[functionName] ?? 12n,
    waitForTransactionReceipt: async () => { throw new Error('Timed out') }, getTransaction: async () => { throw new Error('none') }, getTransactionReceipt: async () => { throw new Error('none') } }),
  writeClient: () => ({ writeContract: async (call: any) => { mock.sent.push(call); return '0x' + 'cd'.repeat(32) } }),
}))
const zts = 'zts1znnxxxxxxxxxxxxx9z4ulx', eth = '0x' + '12'.repeat(20), account = '0x' + '56'.repeat(20), contract = '0xa98706106f7710d743186031be2245f33acea106' as const, BRIDGE = 'z1qxemdeddedxdrydgexxxxxxxxxxxxxxxmqgr0d'
const bridgeOn: Record<number, `0x${string}`> = { 1: contract, 56: '0x7293e3ff2f1b5a1e1222a427166e8e83605beccf' }
const from = formatAddress(Uint8Array.from([0, ...Array(19).fill(7)]))
const key = Uint8Array.from([...Array(31).fill(0), 1]), pub = secp256k1.getPublicKey(key, false), tss = publicKeyToAddress(('0x' + toHex(pub)) as `0x${string}`)
const token = { name: 'Zenon', symbol: 'ZNN', domain: '', tokenStandard: zts, decimals: 8, totalSupply: '1', maxSupply: '1', owner: from }
const pair = { tokenStandard: zts, tokenAddress: eth, bridgeable: true, redeemable: true, owned: true, minAmount: '1', feePercentage: 300, redeemDelay: 90, metadata: '{}' }
const id = (n: number) => n.toString(16).padStart(64, '0')
const signed = (n: number, chainId = 1) => ({ networkClass: 2, chainId, id: id(n), toAddress: account, tokenStandard: zts, tokenAddress: eth, amount: '100', fee: '3', signature: signTss(wrapMessage({ networkClass: 2, chainId, bridge: bridgeOn[chainId], id: id(n), to: account as `0x${string}`, token: eth as `0x${string}`, amountMinusFee: 97n }), key), creationMomentumHeight: 50, token, confirmationsToFinality: 0 })
const local = (n: number, more = {}) => ({ kind: 'wrap' as const, id: id(n), chainId: 1, toAddress: account, from, tokenStandard: zts, amount: '100', createdAt: 1_798_000_000 + n, ...more })
const KEY = 'bridge.activity.v2'
let storage: Map<string, string>, requests: any[], blocks: Record<string, unknown>, open: Array<() => Promise<void>> = []
beforeEach(() => {
  vi.resetModules(); storage = new Map(); requests = []; blocks = {}; mock.sent = []; mock.simulate = async () => ({})
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fixture.invalid', hash: '' })
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, _options: object, job: (lock: object) => unknown) => job({}) } })
})
// A read still running would write into the next test's storage.
afterEach(async () => { await Promise.all(open.map((refresh) => refresh())); open = []; vi.unstubAllGlobals() })
const list = (all: any[]) => ({ count: all.length, list: all })
const answers: Record<string, (params: any[]) => unknown> = {
  'embedded.bridge.getBridgeInfo': () => ({ administrator: from, compressedTssECDSAPubKey: '', decompressedTssECDSAPubKey: toBase64(pub), allowKeyGen: false, halted: false, unhaltedAt: 0, unhaltDurationInMomentums: 0, tssNonce: 1, metadata: '{}' }),
  'embedded.bridge.getOrchestratorInfo': () => ({ windowSize: 1, keyGenThreshold: 1, confirmationsToFinality: 5, estimatedMomentumTime: 10, allowKeyGenHeight: 0 }),
  'embedded.bridge.getAllNetworks': () => ({ list: [1, 56].map((chainId) => ({ networkClass: 2, chainId, name: 'fixture', contractAddress: bridgeOn[chainId], metadata: '{}', tokenPairs: [pair] })) }),
  'embedded.bridge.getAllWrapTokenRequestsByToAddress': ([to]) => list(requests.filter((r) => r.toAddress === to)),
  'embedded.bridge.getAllUnwrapTokenRequestsByToAddress': () => list([]),
}
/** A tab of its own on the storage they share. */
async function tab() {
  vi.resetModules(); const own: Array<(event: any) => void> = []
  vi.stubGlobal('window', { addEventListener: (name: string, listener: (event: any) => void) => { if (name === 'storage') own.push(listener) }, removeEventListener() {}, scrollTo() {} })
  const { api, node } = await import('../../src/state/zenon.ts'), { ZenonApi } = await import('../../src/znn/api.ts')
  api.value = new ZenonApi({ call: async (method: string, params: any[]) => { if (!answers[method]) throw new Error(method); return answers[method](params) },
    callOrNull: async (method: string, params: any[]) => method === 'embedded.token.getByZts' ? token : method === 'ledger.getAccountBlockByHash' ? blocks[params[0]] ?? null : requests.find((r) => r.id === params[0]) ?? null } as any)
  Object.assign(node, { chainId: 1, conn: 'open', timestamp: Math.floor(Date.now() / 1000), height: 100 })
  await (await import('../../src/state/bridge.ts')).loadBridge()
  const activity = await import('../../src/state/activity.ts'); open.push(activity.refreshActivity)
  return { ...activity, evm: (await import('../../src/state/evm.ts')).evm, node, heard: (key: string | null) => own.forEach((listener) => listener({ key })), rows: () => activity.activity.local.map((r) => (r as { id: string }).id) }
}
const kept = () => JSON.parse(storage.get(KEY) ?? '[]') as any[]

describe('two tabs', () => {
  it('keep each other\'s transfers, whichever saves last', async () => {
    const a = await tab(), b = await tab()
    b.remember(local(2)); await b.refreshActivity(); await a.refreshActivity()
    expect(kept().map((r) => r.id)).toEqual([id(2)])
    a.remember(local(1)); expect(kept().map((r) => r.id)).toEqual([id(2), id(1)])
    expect((await tab()).rows()).toEqual([id(2), id(1)])
  })
  it('show the other\'s transfer at once, and settle down', async () => {
    const a = await tab(), b = await tab(); requests = [signed(2)]; await a.refreshActivity(); expect(a.activity.items).toHaveLength(0)
    b.remember(local(2)); const written = storage.get(KEY)
    a.heard(KEY); expect(a.rows()).toEqual([id(2)]); await a.refreshActivity(); expect(a.activity).toMatchObject({ loading: false, error: '' }); expect(a.activity.items).toMatchObject([{ sourceTx: id(2) }])
    const reads = vi.spyOn(localStorage, 'setItem'); a.heard(KEY); expect(reads).not.toHaveBeenCalled(); expect(kept()).toHaveLength(1); expect(JSON.parse(written!)).toHaveLength(1)
  })
  it('take over what the other found out, and nothing older', async () => {
    storage.set(KEY, JSON.stringify([{ ...local(1), znn: 1 }])); const a = await tab(), b = await tab()
    Object.assign(b.activity.local[0], { terminal: true, outcome: 'returned' }); b.remember(local(2)); a.remember(local(3))
    expect(kept().find((r) => r.id === id(1))).toMatchObject({ terminal: true, outcome: 'returned' })
  })
  it('know an unwrap that got another hash from its wallet', async () => {
    const unwrap = { kind: 'unwrap', txHash: '0x' + 'ab'.repeat(32), logIndex: 4, chainId: 1, contract, from: account, toAddress: from, tokenAddress: eth, amount: '5', createdAt: 1_798_000_000, znn: 1 }
    storage.set(KEY, JSON.stringify([unwrap])); const a = await tab(), spedUp = '0x' + 'ef'.repeat(32), own = a.activity.local[0] as any
    own.txHash = spedUp; delete own.logIndex; a.remember(local(3))
    expect(kept().filter((r) => r.kind === 'unwrap')).toEqual([expect.objectContaining({ txHash: spedUp })]); expect(kept().find((r) => r.kind === 'unwrap')).not.toHaveProperty('logIndex')
  })
  it('follow the addresses watched in the other', async () => {
    const a = await tab(), b = await tab(); b.setWatched([account]); a.heard('bridge.watch'); expect(a.activity.watched).toEqual([account])
  })
  it('leave rows alone that they can\'t read', async () => {
    const a = await tab(); storage.set(KEY, '[{"kind":"later"}]'); a.remember(local(1)); a.heard(KEY)
    expect(storage.get(KEY)).toBe('[{"kind":"later"}]'); expect(a.activity.storageError).toContain('unreadable'); expect(a.rows()).toEqual([id(1)])
  })
  it('keep every open transfer and the newest two hundred finished ones', async () => {
    storage.set(KEY, JSON.stringify(Array.from({ length: 200 }, (_, n) => ({ ...local(n + 10), znn: 1, terminal: true })))); const a = await tab()
    storage.set(KEY, JSON.stringify([{ ...local(500), znn: 1, terminal: true }, { ...local(1), znn: 1 }])); a.remember(local(2))
    const ids = kept().map((r) => r.id); expect(ids).toHaveLength(202); expect(ids.slice(0, 3)).toEqual([id(2), id(1), id(500)]); expect(ids).not.toContain(id(10))
  })
})

describe('a wrap that is no request', () => {
  const back = { toAddress: from, tokenStandard: zts, amount: '100' }
  // As the node answers for a wrap that was refused on mainnet.
  const refused = (more = {}) => ({ address: from, tokenStandard: zts, amount: '100', pairedAccountBlock: { address: BRIDGE, fromBlockHash: id(1), data: 'AAAAAAAAAAI=', confirmationDetail: { numConfirmations: 9 }, descendantBlocks: [back], ...more } })
  async function shown(block: unknown) {
    storage.set(KEY, JSON.stringify([{ ...local(1), znn: 1 }])); if (block) blocks[id(1)] = block
    const a = await tab(); await a.refreshActivity(); return a
  }
  it('was refused and sent back, and says so for good', async () => {
    const a = await shown(refused()); await a.refreshActivity()
    expect(a.activity.items).toMatchObject([{ status: { state: 'failed', label: 'Refused and returned' } }]); expect(a.pendingCount()).toBe(0)
    expect(kept()).toMatchObject([{ outcome: 'returned', terminal: true }]); blocks = {}
    const later = await tab(); await later.refreshActivity(); expect(later.activity.items).toMatchObject([{ status: { label: 'Refused and returned' } }])
  })
  it.each([['is not on the chain yet', null], ['was not received yet', { address: from, tokenStandard: zts, amount: '100', pairedAccountBlock: null }], ['was received and accepted', refused({ data: 'AAAAAAAAAAE=', descendantBlocks: [] })],
    ['is not final', refused({ confirmationDetail: null })], ['came back to somebody else', refused({ descendantBlocks: [{ ...back, toAddress: BRIDGE }] })], ['came back in part', refused({ descendantBlocks: [{ ...back, amount: '99' }] })],
    ['was received by another contract', refused({ address: from })], ['can\'t be read', { pairedAccountBlock: 7 }]])('goes on confirming when it %s', async (_why, block) => {
    const a = await shown(block); expect(a.activity).toMatchObject({ error: '', items: [{ status: { state: 'confirming' } }] }); expect(kept()[0]).not.toHaveProperty('outcome')
  })
})
