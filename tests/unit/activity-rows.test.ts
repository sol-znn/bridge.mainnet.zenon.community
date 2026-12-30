// What an Activity row says about a send that did not simply land.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'
import { TransactionNotFoundError, TransactionReceiptNotFoundError, encodeAbiParameters, encodeEventTopics } from 'viem'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { formatAddress, toBase64, toHex } from '../../src/znn/primitives.ts'
import { bridgeAbi } from '../../src/evm/abi.ts'

const mock = vi.hoisted(() => ({ reader: {} as any }))
vi.mock('../../src/evm/client.ts', () => ({ readClient: () => mock.reader }))
const zts = 'zts1znnxxxxxxxxxxxxx9z4ulx', token = '0x' + '12'.repeat(20), contract = '0xA98706106F7710d743186031be2245F33AceA106', account = '0x' + '56'.repeat(20)
const recipient = formatAddress(Uint8Array.from([0, ...Array(19).fill(7)]))
const hash = '0x' + 'ab'.repeat(32), other = '0x' + 'ee'.repeat(32), blockHash = '0x' + 'cd'.repeat(32)
const pub = secp256k1.getPublicKey(Uint8Array.from([...Array(31).fill(0), 1]), false)
const tss = publicKeyToAddress(('0x' + toHex(pub)) as `0x${string}`)
const zenon = () => ({
  bridgeInfo: async () => ({ halted: false, allowKeyGen: false, metadata: '{}', decompressedTssECDSAPubKey: toBase64(pub) }),
  orchestratorInfo: async () => ({ estimatedMomentumTime: 10, confirmationsToFinality: 90 }),
  networks: async () => [{ networkClass: 2, chainId: 1, name: 'fixture', contractAddress: contract, metadata: '{}', tokenPairs: [{ tokenStandard: zts, tokenAddress: token, bridgeable: true, redeemable: true, owned: true, feePercentage: 300, redeemDelay: 90, minAmount: 1n, metadata: '{}' }] }],
  token: async () => ({ name: 'Zenon', symbol: 'ZNN', tokenStandard: zts, decimals: 8 }),
  wrapsTo: async () => ({ count: 0, list: [] }), unwrapsTo: async () => ({ count: 0, list: [] }), wrapById: async () => null,
  unwrapByHashAndLog: vi.fn(async () => null),
})
/** Only `mined` is known to this chain: the hash, its nonce, and what it called. */
function chain(mined: { hash: string; nonce: number; to?: string; input?: string; status?: string; from?: string; unwraps?: boolean } | null) {
  const from = mined?.from ?? account, unwraps = mined?.unwraps ?? !mined?.to
  const log = { address: contract, topics: encodeEventTopics({ abi: bridgeAbi, eventName: 'Unwrapped', args: { from: account as `0x${string}`, token: token as `0x${string}` } }),
    data: encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }], [recipient, 97n]), logIndex: 7, blockNumber: 900n, blockHash, transactionHash: mined?.hash, transactionIndex: 0, removed: false }
  mock.reader = {
    getChainId: async () => 1, getBlockNumber: async () => 1000n,
    readContract: async ({ functionName }: any) => ({ symbol: 'wZNN', name: 'Wrapped Zenon', decimals: 8, tokensInfo: [1n, 90n, true, true, true], isHalted: false, tss } as any)[functionName] ?? 12n,
    getTransaction: vi.fn(async (q: any) => {
      if (!mined || q.hash !== mined.hash) throw new TransactionNotFoundError({ hash: q.hash })
      return { hash: mined.hash, from, to: mined.to ?? contract, input: mined.input ?? '0x1234', value: 0n, nonce: mined.nonce, blockNumber: 900n, blockHash }
    }),
    getTransactionReceipt: vi.fn(async (q: any) => {
      if (!mined || q.hash !== mined.hash) throw new TransactionReceiptNotFoundError({ hash: q.hash })
      return { transactionHash: mined.hash, from, to: mined.to ?? contract, status: mined.status ?? 'success', blockNumber: 900n, blockHash, logs: unwraps ? [log] : [] }
    }),
    getTransactionCount: async ({ blockNumber = 1000n }: { blockNumber?: bigint }) => blockNumber >= 900n && mined ? 6 : 5,
    getBlock: async ({ blockNumber = 1000n }: { blockNumber?: bigint } = {}) => ({ hash: blockHash, timestamp: blockNumber * 12n, transactions: mined ? [{ hash: mined.hash, from: account, nonce: mined.nonce }] : [] }),
  }
}
beforeEach(() => {
  vi.resetModules()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fixture.invalid' })
})
afterEach(() => vi.unstubAllGlobals())

/** An unwrap sent from this browser, whose wallet answered with `hash`. */
async function sentUnwrap(a = zenon()) {
  const { api, node } = await import('../../src/state/zenon.ts')
  api.value = a as any; node.chainId = 1; node.conn = 'open'; node.timestamp = Math.floor(Date.now() / 1000); node.height = 100
  await (await import('../../src/state/bridge.ts')).loadBridge()
  const journal = await import('../../src/state/operations.ts'), activity = await import('../../src/state/activity.ts')
  await journal.journalSubmission({ source: 'evm', chainId: 1, account, kind: 'unwrap', payload: JSON.stringify({ to: contract, data: '0x1234', value: '0' }) }, () => {}, async () => hash)
  journal.noteNonce(journal.operations.entries[0].id, 5)
  activity.remember({ kind: 'unwrap', txHash: hash, chainId: 1, contract, from: account, toAddress: recipient, tokenAddress: token, amount: '97', createdAt: Math.floor(Date.now() / 1000) - 86_400 })
  return { a, ...journal, ...activity }
}

describe('the row of an unwrap its wallet replaced', () => {
  it('moves to the sped-up transaction, the one the orchestrators see', async () => {
    chain({ hash: other, nonce: 5 })
    const x = await sentUnwrap()
    await x.refreshActivity()
    await vi.waitFor(() => expect(x.activity.loadedOnce && !x.activity.loading).toBe(true))
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'confirmed', replacedBy: other })
    expect(x.activity.local[0]).toMatchObject({ txHash: other, logIndex: 7 })
    expect(x.activity.items).toHaveLength(1)
    expect(x.activity.items[0]).toMatchObject({ sourceTx: other, status: { state: 'signing' } })
    expect(x.a.unwrapByHashAndLog).toHaveBeenLastCalledWith(other, 7)
    expect(JSON.parse(localStorage.getItem('bridge.activity.v2')!)[0]).toMatchObject({ txHash: other })
  })
  it.each([['cancelled', { hash: other, nonce: 5, to: account, input: '0x' }, 'Cancelled'], ['reverted', { hash, nonce: 5, status: 'reverted' }, 'Reverted']] as const)('ends when the send was %s instead of signing for good', async (_name, mined, label) => {
    chain(mined)
    const x = await sentUnwrap()
    await x.refreshActivity()
    await vi.waitFor(() => expect(x.activity.loadedOnce && !x.activity.loading).toBe(true))
    expect(x.activity.items[0]).toMatchObject({ status: { state: 'failed', label } }); expect(x.pendingCount()).toBe(0)
    // Kept as ended: the journal drops old settled sends, the row must not start waiting again.
    x.operations.entries.splice(0); await x.refreshActivity()
    expect(x.activity.items[0]).toMatchObject({ status: { state: 'failed', label } })
  })
  it('is found within half a minute for a send no row shows, such as a swap', async () => {
    chain({ hash: other, nonce: 5 })
    const x = await sentUnwrap(); x.activity.local.splice(0)
    const { node } = await import('../../src/state/zenon.ts'), scope = effectScope(), start = Date.now()
    const tick = async (seconds: number) => { vi.setSystemTime(start + seconds * 1000); node.timestamp = Math.floor(start / 1000) + seconds; node.tick++; await nextTick(); await new Promise((r) => setTimeout(r, 20)) }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      mock.reader.getTransactionReceipt.mockRejectedValue(new Error('busy')); scope.run(x.startActivity); await tick(1)
      expect(x.pendingCount()).toBe(0); expect(x.operations.entries[0].state).toBe('submitted')
      chain({ hash: other, nonce: 5 }); await tick(10); expect(x.operations.entries[0].state).toBe('submitted')
      await tick(32); expect(x.operations.entries[0]).toMatchObject({ state: 'confirmed', replacedBy: other })
    } finally { scope.stop(); vi.useRealTimers() }
  })
  it('keeps waiting while the original may still land', async () => {
    chain(null)
    const x = await sentUnwrap()
    await x.refreshActivity()
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'submitted' })
    expect(x.activity.items[0]).toMatchObject({ sourceTx: hash, status: { state: 'signing' } }); expect(x.pendingCount()).toBe(1)
  })
})

describe('the row of a wrap that never reached Zenon', () => {
  it('waits no longer once its send was dismissed', async () => {
    chain(null); const x = await sentUnwrap(), id = 'ab'.repeat(32), wrap = { toAddress: 'z1qxemdeddedxdrydgexxxxxxxxxxxxxxxmqgr0d', amount: '97', tokenStandard: zts, data: '', fromBlockHash: '00'.repeat(32), blockType: 2 }
    x.operations.entries.splice(0); x.activity.local.splice(0)
    await x.journalSubmission({ source: 'zenon', chainId: 1, account: recipient, kind: 'zenon-send', payload: JSON.stringify(wrap) }, () => {}, async () => id)
    x.remember({ kind: 'wrap', id, chainId: 1, toAddress: account, from: recipient, tokenStandard: zts, amount: '97', createdAt: Math.floor(Date.now() / 1000) - 86_400 })
    await x.refreshActivity(); expect(x.activity.items).toMatchObject([{ status: { state: 'confirming' } }]); expect(x.pendingCount()).toBe(1)
    const sent = x.operationForHash('zenon', 1, id)!; sent.createdAt -= 700; sent.sentAt! -= 700; await x.reviewDroppedOperation(sent.id, true, async () => 'missing'); await x.refreshActivity()
    expect(x.activity.items).toMatchObject([{ status: { state: 'failed', label: 'Dismissed' } }]); expect(x.pendingCount()).toBe(0)
  })
})

describe('a refresh another one has overtaken', () => {
  it('does not write its answer over the newer one', async () => {
    chain({ hash: other, nonce: 5, input: '0x9999' }); const x = await sentUnwrap(), id = x.operations.entries[0].id
    const { evm } = await import('../../src/state/evm.ts'), answer = mock.reader.getTransaction.getMockImplementation()
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve })
    mock.reader.getTransaction.mockImplementationOnce(async (q: any) => { await gate; return answer(q) })
    const slow = x.refreshActivity(); await vi.waitFor(() => expect(mock.reader.getTransaction).toHaveBeenCalled())
    evm.account = account as `0x${string}`; await x.refreshActivity(); expect(x.activity.checks[id]).toBe('superseded')
    release(); await slow; expect(x.activity.checks[id]).toBe('superseded')
  })
})

describe('the row of an unwrap the wallet changed', () => {
  async function closed(mined: Parameters<typeof chain>[0]) {
    chain(mined); const x = await sentUnwrap(), { reconcileEvm } = await import('../../src/state/reconcile.ts')
    await x.refreshActivity(); const id = x.operations.entries[0].id
    expect(x.activity.checks[id]).toBe('altered'); expect(x.activity.items[0]).toMatchObject({ status: { state: 'signing' } })
    await x.reviewAlteredOperation(id, true, (o) => reconcileEvm(mock.reader, o)); await x.refreshActivity()
    return x
  }
  it.each([{ status: 'success' }, { status: 'reverted' }])('ends when its receipt has no such unwrap: %o', async (how) => {
    const x = await closed({ hash, nonce: 5, input: '0x9999', unwraps: false, ...how })
    expect(x.activity.items[0]).toMatchObject({ status: { state: 'failed', label: 'Changed' } }); expect(x.pendingCount()).toBe(0)
    expect(JSON.parse(localStorage.getItem('bridge.activity.v2')!)[0]).toMatchObject({ txHash: hash, outcome: 'altered' })
  })
  // The wallet changed the unwrap, and then sped that one up.
  it.each([[false, { state: 'failed', label: 'Changed' }], [true, { state: 'signing' }]] as const)('moves to the hash that took its place and lets its receipt decide: holds an unwrap %s', async (unwraps, status) => {
    chain({ hash: other, nonce: 5, input: '0x9999', unwraps }); const x = await sentUnwrap(), { reconcileEvm } = await import('../../src/state/reconcile.ts')
    await x.refreshActivity(); const id = x.operations.entries[0].id
    expect(x.activity.checks[id]).toBe('superseded'); expect(x.activity.items[0]).toMatchObject({ sourceTx: hash, status: { state: 'signing' } })
    await x.reviewAlteredOperation(id, true, (o) => reconcileEvm(mock.reader, o)); await x.refreshActivity()
    await vi.waitFor(() => expect(x.activity.loading).toBe(false))
    expect(x.activity.local[0]).toMatchObject({ txHash: other, ...(unwraps ? { logIndex: 7 } : { outcome: 'altered' }) })
    expect(x.activity.items[0]).toMatchObject({ sourceTx: other, status })
  })
  it('goes on when a relayer made that very unwrap for the account', async () => {
    const x = await closed({ hash, nonce: 77, from: '0x' + '99'.repeat(20), to: '0x' + '88'.repeat(20), input: '0x9999', unwraps: true })
    expect(x.activity.local[0]).toMatchObject({ logIndex: 7 }); expect(x.activity.local[0]).not.toHaveProperty('outcome')
    expect(x.activity.items[0]).toMatchObject({ status: { state: 'signing' } }); expect(x.a.unwrapByHashAndLog).toHaveBeenLastCalledWith(hash, 7)
  })
})

describe('a history that could not be read', () => {
  it.each([[[102, 101], 'History changed while reading. Refresh.'], [[102, 102], 'History unavailable']] as const)('says what to do about counts of %o', async (counts, shown) => {
    chain(null)
    const x = await sentUnwrap({ ...zenon(), unwrapsTo: async (_address?: string, index = 0) => ({ count: counts[index], list: index ? [] : Array(100).fill({}) }) } as any)
    await x.refreshActivity()
    expect(x.activity.error).toBe(shown); expect(x.activity.readAt).toBe(0)
  })
})
