import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { ed25519 } from '@noble/curves/ed25519.js'
import { blockTemplate, computeBlockHash } from '../../src/znn/block.ts'
import { addressFromPublicKey, formatAddress, toBase64, toHex, ZNN_ZTS } from '../../src/znn/primitives.ts'
import { BRIDGE } from '../../src/config.ts'

beforeEach(() => { vi.resetModules(); const storage = new Map(); vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) }) })
afterEach(() => vi.unstubAllGlobals())
function fixture(confirmations = 1) {
  // Public deterministic test seed, unrelated to any user or funded account.
  const seed = new Uint8Array(32).fill(1), pub = ed25519.getPublicKey(seed)
  const block = blockTemplate({ toAddress: BRIDGE, amount: 7n, tokenStandard: ZNN_ZTS }, 322)
  block.address = formatAddress(addressFromPublicKey(pub)); block.height = 1
  block.momentumAcknowledged = { hash: 'cd'.repeat(32), height: 10 }
  block.hash = toHex(computeBlockHash(block)); block.publicKey = toBase64(pub); block.signature = toBase64(ed25519.sign(computeBlockHash(block), seed))
  const payload = JSON.stringify({ toAddress: block.toAddress, amount: block.amount, tokenStandard: block.tokenStandard, data: block.data, fromBlockHash: block.fromBlockHash, blockType: block.blockType })
  return { block: { ...block, confirmationDetail: { numConfirmations: confirmations } }, intent: { source: 'zenon' as const, chainId: 322, account: block.address, kind: 'fixture-send', payload } }
}
describe('exact Zenon evidence reconciliation', () => {
  it('validates hash, signature, account, chain and the original chosen fields', async () => {
    const { block, intent } = fixture()
    const { journalSubmission, operations } = await import('../../src/state/operations.ts')
    await journalSubmission(intent, () => {}, async () => block.hash)
    const { reconcileZenon } = await import('../../src/state/reconcile.ts')
    const read = vi.fn(async () => block)
    expect(await reconcileZenon({ c: { callOrNull: read } } as any, operations.entries[0])).toBe(true)
    expect(read).toHaveBeenCalledWith('ledger.getAccountBlockByHash', [block.hash])
    expect(operations.entries[0]).toMatchObject({ state: 'confirmed', hash: block.hash })
  })
  it('keeps an unconfirmed matching block submitted without enabling a replacement', async () => {
    const { block, intent } = fixture(0)
    const { journalSubmission, operations } = await import('../../src/state/operations.ts')
    await journalSubmission(intent, () => {}, async () => block.hash)
    const { reconcileZenon } = await import('../../src/state/reconcile.ts')
    expect(await reconcileZenon({ c: { callOrNull: async () => block } } as any, operations.entries[0])).toBe(false)
    expect(operations.entries[0].state).toBe('submitted')
  })
  it.each(['hash', 'signature', 'amount', 'chain', 'mismatch-state'])('rejects %s evidence without clearing the original operation', async (field) => {
    const { block, intent } = fixture()
    const { journalSubmission, operations } = await import('../../src/state/operations.ts')
    await journalSubmission(intent, () => {}, async () => block.hash)
    const original = block.hash
    if (field === 'hash') block.hash = 'ef'.repeat(32)
    if (field === 'signature') block.signature = toBase64(new Uint8Array(64))
    if (field === 'amount') block.amount = '8'
    if (field === 'chain') block.chainIdentifier = 1
    if (field === 'mismatch-state') operations.entries[0].state = 'mismatch'
    const { reconcileZenon } = await import('../../src/state/reconcile.ts')
    await expect(reconcileZenon({ c: { callOrNull: async () => block } } as any, operations.entries[0])).rejects.toThrow()
    expect(operations.entries[0].hash).toBe(original); expect(operations.entries[0].state).not.toBe('confirmed')
  })
  it('ignores missing or obsolete reads', async () => {
    const { block, intent } = fixture()
    const { journalSubmission, operations } = await import('../../src/state/operations.ts')
    await journalSubmission(intent, () => {}, async () => block.hash)
    const { reconcileZenon } = await import('../../src/state/reconcile.ts')
    expect(await reconcileZenon({ c: { callOrNull: async () => null } } as any, operations.entries[0])).toBe(false)
    expect(await reconcileZenon({ c: { callOrNull: async () => block } } as any, operations.entries[0], block.hash, () => false)).toBe(false)
    expect(operations.entries[0].state).toBe('submitted')
  })
})

describe('a Zenon send whose block the network never got', () => {
  const lacks = { c: { callOrNull: async () => null } } as any
  async function lost(amount = '7') {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
    const { block, intent } = fixture(), sent = { ...intent, payload: JSON.stringify({ ...JSON.parse(intent.payload), amount }) }, other = { ...intent, payload: JSON.stringify({ ...JSON.parse(intent.payload), amount: '8' }) }
    const journal = await import('../../src/state/operations.ts'), { checkZenon } = await import('../../src/state/reconcile.ts')
    await journal.journalSubmission(sent, () => {}, async () => block.hash)
    return { ...journal, checkZenon, block, sent, other, operation: journal.operations.entries[0], later: () => vi.setSystemTime(Date.now() + 600_000) }
  }
  afterEach(() => { vi.useRealTimers() })
  it('frees its account for other sends once the user has looked, and only after ten minutes', async () => {
    const x = await lost(), check = vi.fn((o: typeof x.operation) => x.checkZenon(lacks, o))
    expect(await x.checkZenon(lacks, x.operation)).toBe('missing'); expect(() => x.beginOperation(x.other)).toThrow('unconfirmed')
    await expect(x.reviewDroppedOperation(x.operation.id, true, check)).rejects.toThrow('Too early'); x.later()
    await expect(x.reviewDroppedOperation(x.operation.id, false, check)).rejects.toThrow('Tick the box'); expect(check).not.toHaveBeenCalled()
    await x.reviewDroppedOperation(x.operation.id, true, check); x.restoreOperations()
    expect(x.operations.error).toBe(''); expect(x.operations.entries[0]).toMatchObject({ hash: x.block.hash, state: 'submitted', droppedAt: Math.floor(Date.now() / 1000) })
    expect(() => x.beginOperation(x.sent)).toThrow('unconfirmed'); expect(x.beginOperation(x.other).state).toBe('awaiting-wallet')
  })
  it('counts the ten minutes from the hash, however long the wallet took before it', async () => {
    const x = await lost(), entry = x.operations.entries[0]; expect(entry.sentAt).toBe(entry.createdAt)
    vi.resetModules(); const journal = await import('../../src/state/operations.ts'); let answer!: (hash: string) => void
    const sending = journal.journalSubmission({ ...x.other, chainId: 1 }, () => {}, () => new Promise((resolve) => { answer = resolve })); await vi.waitFor(() => expect(answer).toBeDefined())
    x.later(); answer('ef'.repeat(32)); await sending; const slow = journal.operations.entries.at(-1)!; expect(slow.sentAt).toBe(slow.createdAt + 600)
    await expect(journal.reviewDroppedOperation(slow.id, true, async () => 'missing')).rejects.toThrow('Too early')
    x.later(); await journal.reviewDroppedOperation(slow.id, true, async () => 'missing'); journal.restoreOperations(); expect(journal.operations.error).toBe(''); expect(journal.dismissed(journal.operations.entries.at(-1)!)).toBe(true)
  })
  it('stays held while its block waits for a momentum', async () => {
    const x = await lost(); x.later()
    const read = vi.fn(async (method: string) => method === 'ledger.getUnconfirmedBlocksByAddress' ? { count: 1, list: [{ hash: x.block.hash }] } : null)
    expect(await x.checkZenon({ c: { callOrNull: read } } as any, x.operation)).toBe('pending'); expect(read).toHaveBeenLastCalledWith('ledger.getUnconfirmedBlocksByAddress', [x.operation.account, 0, 50])
    await expect(x.reviewDroppedOperation(x.operation.id, true, (o) => x.checkZenon({ c: { callOrNull: read } } as any, o))).rejects.toThrow('may still land')
  })
  it('stays held while the node has it, or can\'t be asked', async () => {
    const x = await lost(); x.later(); x.block.confirmationDetail.numConfirmations = 0
    await expect(x.reviewDroppedOperation(x.operation.id, true, (o) => x.checkZenon({ c: { callOrNull: async () => x.block } } as any, o))).rejects.toThrow('may still land')
    await expect(x.reviewDroppedOperation(x.operation.id, true, (o) => x.checkZenon({ c: { callOrNull: async () => { throw new Error('busy') } } } as any, o))).rejects.toThrow('busy')
    expect(x.operation.droppedAt).toBeUndefined(); expect(() => x.beginOperation(x.other)).toThrow('unconfirmed')
  })
  it('holds it again when the block turns up after all, and counts it when it is confirmed', async () => {
    const x = await lost(); x.later(); await x.reviewDroppedOperation(x.operation.id, true, (o) => x.checkZenon(lacks, o)); expect(x.dismissed(x.operation)).toBe(true)
    const has = { c: { callOrNull: async () => x.block } } as any; x.block.confirmationDetail.numConfirmations = 0
    expect(await x.checkZenon(has, x.operation)).toBe('pending'); expect(x.dismissed(x.operation)).toBe(false); expect(() => x.beginOperation(x.other)).toThrow('unconfirmed')
    x.block.confirmationDetail.numConfirmations = 1; expect(await x.checkZenon(has, x.operation)).toBe('resolved'); expect(x.operation.state).toBe('confirmed'); expect(x.beginOperation(x.other).state).toBe('awaiting-wallet')
  })
  it('may be made again when it carries no amount, such as a redeem', async () => {
    const x = await lost('0'); x.later(); await x.reviewDroppedOperation(x.operation.id, true, (o) => x.checkZenon(lacks, o)); expect(x.beginOperation(x.sent).state).toBe('awaiting-wallet')
  })
})
