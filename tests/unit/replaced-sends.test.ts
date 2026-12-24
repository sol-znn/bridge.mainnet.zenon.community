// A send whose transaction the wallet replaced after the page stopped waiting:
// what the chain has to show before the account is free again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TransactionNotFoundError, TransactionReceiptNotFoundError } from 'viem'

const account = '0x' + '12'.repeat(20), contract = '0x' + '34'.repeat(20)
const hash = '0x' + 'ab'.repeat(32), other = '0x' + 'ee'.repeat(32)
const intent = { source: 'evm' as const, chainId: 1, account, kind: 'unwrap', payload: JSON.stringify({ to: contract, data: '0x1234', value: '0' }) }
const different = { ...intent, payload: JSON.stringify({ to: contract, data: '0x5678', value: '0' }) }
const blockHash = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')
let storage: Map<string, string>
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
  storage = new Map()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

interface Tx { hash: string; nonce: number; at: bigint | null; to?: string; input?: string; status?: string; from?: string; value?: bigint }
/** A chain at `head` whose account has mined the given transactions, in nonce order. */
function chain(head: bigint, txs: Tx[], keeps = 10_000n, blockSeconds = 12) {
  const full = (t: Tx) => ({ hash: t.hash, from: t.from ?? account, to: t.to ?? contract, input: t.input ?? '0x1234', value: t.value ?? 0n, nonce: t.nonce, blockNumber: t.at, blockHash: t.at === null ? null : blockHash(t.at) })
  // Its head is now.
  const state = { head, txs, startedAt: Math.floor(Date.now() / 1000) - Number(head) * blockSeconds }
  const reader = {
    getChainId: vi.fn(async () => 1), getBlockNumber: vi.fn(async () => state.head),
    getTransaction: vi.fn(async (q: { hash?: string; sender?: string }) => {
      if (q.sender) throw new Error('the method eth_getTransactionBySenderAndNonce does not exist')
      const t = state.txs.find((x) => x.hash === q.hash)
      if (!t) throw new TransactionNotFoundError({ hash: q.hash as `0x${string}` })
      return full(t)
    }),
    getTransactionReceipt: vi.fn(async ({ hash: asked }: { hash: string }) => {
      const t = state.txs.find((x) => x.hash === asked && x.at !== null)
      if (!t) throw new TransactionReceiptNotFoundError({ hash: asked as `0x${string}` })
      return { transactionHash: t.hash, from: t.from ?? account, to: t.to ?? contract, status: t.status ?? 'success', blockNumber: t.at, blockHash: blockHash(t.at!) }
    }),
    getTransactionCount: vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => {
      const at = blockNumber ?? state.head
      if (state.head - at > keeps) throw new Error('Archive requests require a personal token')
      return 5 + state.txs.filter((t) => (t.from ?? account) === account && t.at !== null && t.at <= at).length
    }),
    getBlock: vi.fn(async ({ blockNumber = state.head, includeTransactions }: { blockNumber?: bigint; includeTransactions?: boolean } = {}) =>
      ({ hash: blockHash(blockNumber), timestamp: BigInt(Math.floor(state.startedAt + Number(blockNumber) * blockSeconds)), transactions: includeTransactions ? state.txs.filter((t) => t.at === blockNumber).map(full) : [] })),
  }
  return { reader: reader as any, state }
}
/** A send the page lost track of, with the nonce it had seen or none. */
async function lost(nonce?: number) {
  const journal = await import('../../src/state/operations.ts'), { reconcileEvm, reconcileReplacement } = await import('../../src/state/reconcile.ts')
  await journal.journalSubmission(intent, () => {}, async () => hash)
  const operation = journal.operations.entries[0]
  journal.updateOperation(operation.id, { state: 'unknown' })
  if (nonce !== undefined) journal.noteNonce(operation.id, nonce)
  const held = () => { try { journal.unresolvedOperation('evm', 1, account, different); return !!journal.unresolvedOperation('evm', 1, account, different) } catch { return true } }
  return { ...journal, reconcileEvm, reconcileReplacement, operation, held }
}
const cancel: Tx = { hash: other, nonce: 5, at: 900n, to: account, input: '0x' }

describe('proof that a replaced original can never land', () => {
  it('holds an original the network still has, and notes its nonce', async () => {
    const x = await lost(), { reader } = chain(1000n, [{ hash, nonce: 5, at: null }])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending')
    expect(x.operation).toMatchObject({ state: 'unknown', nonce: 5 }); expect(x.held()).toBe(true)
  })
  it('waits for two confirmations of the original itself', async () => {
    const x = await lost(), { reader, state } = chain(1000n, [{ hash, nonce: 5, at: 1000n }])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending'); expect(x.held()).toBe(true)
    state.head = 1001n; expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved'); expect(x.operation.state).toBe('confirmed')
  })
  it('holds an original the network dropped while its nonce is still free', async () => {
    const x = await lost(5), { reader } = chain(1000n, [])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('open')
    expect(x.operation.state).toBe('unknown'); expect(x.held()).toBe(true)
  })
  it('finds the transaction that used the nonce and frees the account', async () => {
    const x = await lost(5), { reader } = chain(1000n, [cancel, { hash: '0x' + '77'.repeat(32), nonce: 6, at: 950n }])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved')
    expect(x.operation).toMatchObject({ hash, state: 'replaced', replacedBy: other }); expect(x.held()).toBe(false)
    // Asked near the head first, not from genesis.
    expect(reader.getTransactionCount.mock.calls.length).toBeLessThan(20)
  })
  it('counts a sped-up call as landed, or reverted when it was', async () => {
    for (const status of ['success', 'reverted']) {
      const x = await lost(5), { reader } = chain(1000n, [{ hash: other, nonce: 5, at: 998n, status }])
      expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved')
      expect(x.operation).toMatchObject({ state: status === 'success' ? 'confirmed' : 'reverted', replacedBy: other })
      storage.clear(); vi.resetModules()
    }
  })
  it('waits for the replacement to be deep enough on the canonical chain', async () => {
    const x = await lost(5), { reader, state } = chain(900n, [cancel])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending'); expect(x.held()).toBe(true)
    state.head = 901n
    const block = reader.getBlock.getMockImplementation()
    reader.getBlock.mockImplementation(async (q: any) => ({ ...await block(q), hash: q?.includeTransactions ? blockHash(900n) : blockHash(1n) }))
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending'); expect(x.held()).toBe(true)
    reader.getBlock.mockImplementation(block)
    expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved')
  })
  it('waits twelve seconds of chain where two blocks are one second', async () => {
    // BNB Chain: 0.45 seconds per block. A cancel that is reorganised away would let the original land.
    const x = await lost(5), { reader, state } = chain(1000n, [{ ...cancel, at: 998n }], 10_000n, 0.45)
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending'); expect(x.held()).toBe(true)
    state.head = 1024n; expect(await x.reconcileEvm(reader, x.operation)).toBe('pending')
    state.head = 1026n; expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved'); expect(x.held()).toBe(false)
  })
  it('takes nothing from a reader on another chain, before or after', async () => {
    const x = await lost(5), { reader } = chain(1000n, [cancel])
    reader.getChainId.mockResolvedValue(56)
    await expect(x.reconcileEvm(reader, x.operation)).rejects.toThrow('different send')
    // The wallet changed networks while the replacement was being verified.
    const answers = [1, 1]; reader.getChainId.mockImplementation(async () => answers.shift() ?? 56)
    await expect(x.reconcileEvm(reader, x.operation)).rejects.toThrow('network changed')
    expect(x.operation.state).toBe('unknown'); expect(x.held()).toBe(true)
  })
  it('asks for the hash when the reader no longer keeps the state to find it', async () => {
    const x = await lost(5), { reader } = chain(1000n, [cancel], 10n)
    expect(await x.reconcileEvm(reader, x.operation)).toBe('displaced'); expect(x.held()).toBe(true)
    expect(await x.reconcileReplacement(reader, x.operation, other)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other }); expect(x.held()).toBe(false)
  })
  it('refuses a transaction of another account or nonce as the replacement', async () => {
    const x = await lost(5)
    const { reader } = chain(1000n, [{ ...cancel, nonce: 6 }])
    await expect(x.reconcileReplacement(reader, x.operation, other)).rejects.toThrow('different send')
    await expect(x.reconcileReplacement(chain(1000n, [{ ...cancel, from: contract }]).reader, x.operation, other)).rejects.toThrow('different send')
    await expect(x.reconcileReplacement(reader, x.operation, hash)).rejects.toThrow('new hash')
    expect(await x.reconcileReplacement(chain(1000n, [{ ...cancel, at: null }]).reader, x.operation, other)).toBe('pending')
    expect(x.operation.state).toBe('unknown'); expect(x.held()).toBe(true)
  })
  it('does not take the original for replaced when one reader lags behind another', async () => {
    const x = await lost(5), { reader } = chain(1000n, [{ hash, nonce: 5, at: 990n }])
    reader.getTransaction.mockRejectedValueOnce(new TransactionNotFoundError({ hash: hash as `0x${string}` }))
    reader.getTransactionReceipt.mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash: hash as `0x${string}` }))
    expect(await x.reconcileEvm(reader, x.operation)).toBe('pending'); expect(x.operation.state).toBe('unknown')
    expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'confirmed' }); expect(x.operation.replacedBy).toBeUndefined()
  })
  it('without a recorded nonce accepts only the very same call, once the original is gone', async () => {
    const x = await lost()
    expect(await x.reconcileEvm(chain(1000n, [cancel]).reader, x.operation)).toBe('missing')
    await expect(x.reconcileReplacement(chain(1000n, [cancel]).reader, x.operation, other)).rejects.toThrow("Can't tell")
    expect(x.held()).toBe(true)
    // The same call from three minutes before this one was made is another send.
    await expect(x.reconcileReplacement(chain(1000n, [{ hash: other, nonce: 5, at: 985n }]).reader, x.operation, other)).rejects.toThrow("Can't tell"); expect(x.held()).toBe(true)
    expect(await x.reconcileReplacement(chain(1000n, [{ hash: other, nonce: 5, at: 998n }]).reader, x.operation, other)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'confirmed', replacedBy: other })
  })
  describe('with an RPC that refuses hashes it does not know', () => {
    // BNB Chain's default RPC answers "Archive requests require a personal token" instead of nothing.
    const refusing = (txs: Tx[], keeps?: bigint) => {
      const { reader } = chain(1000n, txs, keeps), known = (h: string) => txs.some((t) => t.hash === h)
      for (const name of ['getTransaction', 'getTransactionReceipt'] as const) {
        const answer = reader[name].getMockImplementation()
        reader[name].mockImplementation((q: any) => q.hash && !known(q.hash) ? Promise.reject(new Error('Archive requests require a personal token')) : answer(q))
      }
      return reader
    }
    it('still settles by the transaction that used the nonce', async () => {
      const x = await lost(5)
      expect(await x.reconcileEvm(refusing([cancel]), x.operation)).toBe('resolved'); expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other })
    })
    it('never takes a refusal for a dropped or displaced send', async () => {
      const x = await lost()
      expect(await x.reconcileEvm(refusing([]), x.operation)).toBe('unsure')
      expect(await x.reconcileReplacement(refusing([{ hash: other, nonce: 5, at: 998n }]), x.operation, other)).toBe('unsure')
      expect(await x.reconcileReplacement(refusing([]), x.operation, other)).toBe('unsure')
      x.noteNonce(x.operation.id, 5)
      expect(await x.reconcileEvm(refusing([]), x.operation)).toBe('pending')
      expect(await x.reconcileEvm(refusing([cancel], 10n), x.operation)).toBe('unsure')
      expect(x.held()).toBe(true); expect(x.operation).toMatchObject({ state: 'unknown' })
    })
    it('says the same of a hash typed for a send that had none', async () => {
      const x = await lost(), blank = { ...x.operation, hash: undefined }
      expect(await x.reconcileEvm(refusing([]), blank, other)).toBe('unsure')
      expect(await x.reconcileEvm(chain(1000n, []).reader, blank, other)).toBe('pending')
    })
    it('waits when it has the original but not its receipt', async () => {
      const x = await lost(), { reader } = chain(1000n, [{ hash, nonce: 5, at: 900n }])
      reader.getTransactionReceipt.mockRejectedValue(new Error('Archive requests require a personal token'))
      expect(await x.reconcileEvm(reader, x.operation)).toBe('unsure'); expect(x.operation.state).toBe('unknown')
    })
  })
  it('uses a nonce lookup where the reader has one', async () => {
    const x = await lost(5), { reader } = chain(1000n, [cancel], 10n)
    const lookUp = reader.getTransaction.getMockImplementation()
    reader.getTransaction.mockImplementation((q: any) => q.sender ? Promise.resolve({ hash: other }) : lookUp(q))
    expect(await x.reconcileEvm(reader, x.operation)).toBe('resolved')
  })
})

describe('a send the wallet changed before it went out', () => {
  // An approval whose amount the user edited has the hash the wallet gave, and other calldata.
  const edited: Tx = { hash, nonce: 5, at: 998n, input: '0x9999' }
  const check = (x: Awaited<ReturnType<typeof lost>>, txs: Tx[], head = 1000n) => (o: typeof x.operation) => x.reconcileEvm(chain(head, txs).reader, o)

  it.each([['calldata', {}], ['contract', { input: '0x1234', to: account }], ['account', { input: '0x1234', from: contract }], ['calldata, and reverted', { status: 'reverted' }]] as const)('is named as such once mined with another %s, and stays held', async (_what, change) => {
    const x = await lost()
    expect(await check(x, [{ ...edited, ...change }])(x.operation)).toBe('altered')
    expect(x.operation).toMatchObject({ hash, state: 'unknown' }); expect(x.held()).toBe(true)
  })
  it('waits like any other while it is pending or barely mined', async () => {
    const x = await lost()
    for (const at of [null, 1000n]) {
      expect(await check(x, [{ ...edited, at }])(x.operation)).toBe('pending')
      await expect(x.reviewAlteredOperation(x.operation.id, true, check(x, [{ ...edited, at }]))).rejects.toThrow('Not confirmed yet')
    }
    expect(x.operation.state).toBe('unknown'); expect(x.held()).toBe(true)
  })
  it('closes on the user\'s word without a wait, and the same send may be made again', async () => {
    const x = await lost(), look = vi.fn(check(x, [edited]))
    await expect(x.reviewAlteredOperation(x.operation.id, false, look)).rejects.toThrow('Tick the box'); expect(look).not.toHaveBeenCalled()
    await x.reviewAlteredOperation(x.operation.id, true, look)
    x.restoreOperations(); expect(x.operations.error).toBe('')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'replaced', alteredAt: Math.floor(Date.now() / 1000) }); expect(x.operations.entries[0].replacedBy).toBeUndefined()
    expect(x.held()).toBe(false); expect(x.beginOperation(intent).state).toBe('awaiting-wallet')
  })
  it('closes in every tab, and never while one of them holds a wallet prompt', async () => {
    const here = await lost(); vi.resetModules(); const there = await import('../../src/state/operations.ts')
    vi.stubGlobal('window', {}); vi.stubGlobal('navigator', { locks: { request: vi.fn(async (_name, _options, job) => job(null)) } })
    await expect(here.reviewAlteredOperation(here.operation.id, true, check(here, [edited]))).rejects.toThrow('Another tab')
    vi.stubGlobal('window', undefined); await here.reviewAlteredOperation(here.operation.id, true, check(here, [edited]))
    expect(there.beginOperation(different).state).toBe('awaiting-wallet'); expect(there.operations.entries[0]).toMatchObject({ state: 'replaced', alteredAt: here.operation.alteredAt })
  })
  it('keeps the outcome the check found instead', async () => {
    const x = await lost()
    await x.reviewAlteredOperation(x.operation.id, true, check(x, [{ hash, nonce: 5, at: 998n }]))
    expect(x.operation).toMatchObject({ state: 'confirmed' }); expect(x.operation.alteredAt).toBeUndefined()
    await expect(x.reviewAlteredOperation(x.operation.id, true, check(x, [edited]))).rejects.toThrow("can't be dismissed")
  })
  it('lends its nonce only when it came from the same account', async () => {
    const x = await lost()
    // A relayer's nonce would let a stranger's transaction pass for a replacement.
    await check(x, [{ ...edited, from: contract, nonce: 77 }])(x.operation); expect(x.operation.nonce).toBeUndefined()
    await check(x, [edited])(x.operation); expect(x.operation.nonce).toBe(5)
  })
  it('is no way to pass off another transaction as a send that had no hash', async () => {
    const x = await lost(), blank = { ...x.operation, hash: undefined }
    await expect(x.reconcileEvm(chain(1000n, [{ ...edited, hash: other }]).reader, blank, other)).rejects.toThrow('different send')
    await expect(x.reconcileEvm(chain(1000n, [{ ...edited, hash: other, input: '0x1234', from: contract, at: null }]).reader, blank, other)).rejects.toThrow('different send')
    await expect(x.reconcileReplacement(chain(1000n, [{ ...edited, hash: other, from: contract }]).reader, x.operation, other)).rejects.toThrow('different send')
  })
})

describe('a transaction that took the place of a send without being the same call or a cancel', () => {
  // The user lowers an approval's amount, then speeds that up: the new hash has the lowered amount too.
  const edited: Tx = { hash, nonce: 5, at: null, input: '0x9999' }, spedUp: Tx = { hash: other, nonce: 5, at: 900n, input: '0x9999' }
  const check = (x: Awaited<ReturnType<typeof lost>>, txs: Tx[], keeps?: bigint) => (o: typeof x.operation) => x.reconcileEvm(chain(1000n, txs, keeps).reader, o)

  it('is never called cancelled: the changed send landed, and the user has to see it', async () => {
    const x = await lost()
    expect(await check(x, [edited])(x.operation)).toBe('pending')
    expect(await check(x, [spedUp])(x.operation)).toBe('superseded')
    expect(x.operation).toMatchObject({ hash, state: 'unknown', holder: other }); expect(x.operation.replacedBy).toBeUndefined()
    expect(x.held()).toBe(true); expect(() => x.beginOperation(intent)).toThrow('unconfirmed')
  })
  it.each([['reverted', { status: 'reverted' }], ['to another contract', { to: account }], ['a plain payment', { input: '0x', value: 7n }]] as const)('nor when it is %s', async (_what, change) => {
    const x = await lost(5)
    expect(await check(x, [{ ...spedUp, ...change }])(x.operation)).toBe('superseded'); expect(x.held()).toBe(true)
  })
  it('waits until it is as deep as any other replacement', async () => {
    const x = await lost(5)
    expect(await check(x, [{ ...spedUp, at: 1000n }])(x.operation)).toBe('pending'); expect(x.operation.holder).toBeUndefined()
  })
  it('closes on the user\'s word, names it, and then allows the same send again', async () => {
    const x = await lost(5)
    await expect(x.reviewAlteredOperation(x.operation.id, false, check(x, [spedUp]))).rejects.toThrow('Tick the box')
    await x.reviewAlteredOperation(x.operation.id, true, check(x, [spedUp]))
    x.restoreOperations(); expect(x.operations.error).toBe('')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'replaced', replacedBy: other, alteredAt: Math.floor(Date.now() / 1000) })
    expect(x.held()).toBe(false); expect(x.beginOperation(intent).state).toBe('awaiting-wallet')
  })
  it('is still known when the RPC can no longer say what used the nonce, and checked again', async () => {
    const x = await lost(5)
    expect(await check(x, [spedUp], 10n)(x.operation)).toBe('displaced')
    // Pasted from the wallet, or found while the RPC still could.
    expect(await x.reconcileReplacement(chain(1000n, [spedUp], 10n).reader, x.operation, other)).toBe('superseded')
    x.restoreOperations(); const again = x.operations.entries[0]
    expect(await check(x, [spedUp], 10n)(again)).toBe('superseded')
    // Off the chain again, with something unnamed in its place: it may be dismissed like any other.
    expect(await check(x, [{ hash: '0x' + '77'.repeat(32), nonce: 5, at: 900n }], 10n)(again)).toBe('displaced')
    expect(again.state).toBe('unknown'); expect(x.held()).toBe(true)
  })
  it('is looked for once: later checks ask about that very transaction', async () => {
    const x = await lost(5), { reader } = chain(1000n, [spedUp])
    expect(await x.reconcileEvm(reader, x.operation)).toBe('superseded'); expect(reader.getTransactionCount.mock.calls.length).toBeGreaterThan(5)
    reader.getTransactionCount.mockClear()
    expect(await x.reconcileEvm(reader, x.operation)).toBe('superseded'); expect(reader.getTransactionCount).toHaveBeenCalledTimes(1)
  })
  it('says nothing about it when the page has moved on meanwhile', async () => {
    const x = await lost(5); await check(x, [spedUp])(x.operation)
    const { reader } = chain(1000n, [spedUp], 10n), answers = [true, false]
    expect(await x.reconcileEvm(reader, x.operation, hash, () => answers.shift() ?? false)).toBe('pending')
  })
  it('gives way to the original when that is what landed after all', async () => {
    const x = await lost(5); await check(x, [spedUp])(x.operation)
    expect(await check(x, [{ hash, nonce: 5, at: 900n }])(x.operation)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'confirmed' }); expect(x.operation.replacedBy).toBeUndefined()
    x.restoreOperations(); expect(x.operations.error).toBe('')
  })
  it('closes a send that was dismissed before anything could name it', async () => {
    const x = await lost(5); vi.setSystemTime(Date.now() + 600_000)
    await x.reviewDroppedOperation(x.operation.id, true, check(x, [spedUp], 10n)); expect(x.dismissed(x.operation)).toBe(true)
    await x.reviewAlteredOperation(x.operation.id, true, check(x, [spedUp]))
    expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other, alteredAt: expect.any(Number) }); expect(x.beginOperation(intent).state).toBe('awaiting-wallet')
  })
  it('is no reason to dismiss: the user is told to look', async () => {
    const x = await lost(5); vi.setSystemTime(Date.now() + 600_000)
    await expect(x.reviewDroppedOperation(x.operation.id, true, check(x, [spedUp]))).rejects.toThrow('Look at it first'); expect(x.held()).toBe(true)
  })
  it('reaches the other tabs', async () => {
    const here = await lost(5); vi.resetModules(); const there = await import('../../src/state/operations.ts')
    await check(here, [spedUp])(here.operation)
    expect(() => there.beginOperation(different)).toThrow('unconfirmed'); expect(there.operations.entries[0]).toMatchObject({ holder: other, state: 'unknown' })
  })
})

describe('two sends of this page that look alike', () => {
  const landed: Tx = { hash: other, nonce: 5, at: 998n }
  /** An identical send, already confirmed under `other`, then the one the page lost track of. */
  async function twins(nonce?: number) {
    const journal = await import('../../src/state/operations.ts')
    await journal.journalSubmission(intent, () => {}, async () => other); journal.updateOperation(journal.operations.entries[0].id, { state: 'confirmed' })
    await journal.journalSubmission(intent, () => {}, async () => hash); const operation = journal.operations.entries[1]
    if (nonce !== undefined) journal.noteNonce(operation.id, nonce)
    return { ...journal, ...await import('../../src/state/reconcile.ts'), operation }
  }
  it('are not taken for one another when the nonce was never seen', async () => {
    const x = await twins()
    await expect(x.reconcileReplacement(chain(1000n, [landed]).reader, x.operation, other)).rejects.toThrow("Can't tell")
    expect(x.operation.state).toBe('submitted'); expect(() => x.beginOperation(different)).toThrow('unconfirmed')
  })
  it('nor when the second has no hash at all', async () => {
    const x = await twins(); x.operation.hash = undefined; x.operation.state = 'unknown'
    await expect(x.reconcileEvm(chain(1000n, [landed]).reader, x.operation, other)).rejects.toThrow('belongs to another send')
  })
  it('end the first when a different one of this page used its nonce', async () => {
    const x = await lost(5); vi.setSystemTime(Date.now() + 600_000)
    await x.reviewDroppedOperation(x.operation.id, true, async () => 'displaced')
    await x.journalSubmission(different, () => {}, async () => other)
    expect(await x.reconcileEvm(chain(1000n, [{ ...landed, input: '0x5678' }]).reader, x.operation)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other }); expect(x.operation.holder).toBeUndefined()
  })
  it('keep a sped-up one from being called cancelled because the user closed the other with its hash', async () => {
    // Two on one nonce: the first was dismissed before the network showed it, the second was sped up.
    const x = await lost(), spedUp = '0x' + 'dd'.repeat(32), mined = chain(1000n, [{ hash: spedUp, nonce: 5, at: 900n, input: '0x5678' }]).reader
    vi.setSystemTime(Date.now() + 600_000); await x.reviewDroppedOperation(x.operation.id, true, async () => 'missing')
    await x.journalSubmission(different, () => {}, async () => other); const second = x.operations.entries[1]
    for (const operation of [x.operation, second]) x.noteNonce(operation.id, 5)
    await x.reviewAlteredOperation(x.operation.id, true, (o) => x.reconcileEvm(mined, o)); expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: spedUp })
    expect(await x.reconcileEvm(mined, second)).toBe('resolved'); expect(second).toMatchObject({ state: 'confirmed', replacedBy: spedUp })
  })
  it('count once when a later one used the nonce of the first', async () => {
    const x = await twins(5)
    expect(await x.reconcileEvm(chain(1000n, [landed]).reader, x.operation)).toBe('resolved')
    expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other })
  })
})

describe('dismissing a send the network lost', () => {
  const wait = () => vi.setSystemTime(Date.now() + 600_000)
  it('needs the tick and ten minutes', async () => {
    const x = await lost(), check = vi.fn(async () => 'missing' as const)
    await expect(x.reviewDroppedOperation(x.operation.id, true, check)).rejects.toThrow('Too early')
    wait()
    await expect(x.reviewDroppedOperation(x.operation.id, false, check)).rejects.toThrow('Tick the box')
    expect(check).not.toHaveBeenCalled(); expect(x.held()).toBe(true)
  })
  it.each(['pending', 'open', 'unsure'] as const)('is refused while the send is %s, whatever is ticked', async (outcome) => {
    const x = await lost(); wait()
    await expect(x.reviewDroppedOperation(x.operation.id, true, async () => outcome)).rejects.toThrow('may still land'); expect(x.held()).toBe(true)
  })
  it.each(['missing', 'displaced'] as const)('frees the account for other sends only when it is %s, keeps the record and survives a reload', async (outcome) => {
    const x = await lost(); wait()
    await x.reviewDroppedOperation(x.operation.id, true, async () => outcome)
    x.restoreOperations()
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'unknown', droppedAt: Math.floor(Date.now() / 1000) })
    expect(x.held()).toBe(false)
    expect(() => x.beginOperation(intent)).toThrow('unconfirmed')
    expect(x.beginOperation(different).state).toBe('awaiting-wallet')
  })
  it('waits for a tab that still holds a wallet prompt', async () => {
    const x = await lost(), check = vi.fn(async () => 'missing' as const); wait()
    vi.stubGlobal('window', {}); vi.stubGlobal('navigator', { locks: { request: vi.fn(async (_name, _options, job) => job(null)) } })
    await expect(x.reviewDroppedOperation(x.operation.id, true, check)).rejects.toThrow('Another tab'); expect(check).not.toHaveBeenCalled()
  })
  it('ends in every tab when the original turns up after all, and can be repeated', async () => {
    const here = await lost(); wait(); await here.reviewDroppedOperation(here.operation.id, true, async () => 'missing')
    // Another tab, with its own copy of the journal that knows of the dismissal.
    vi.resetModules(); const there = await import('../../src/state/operations.ts'), other_ = there.operations.entries[0]; expect(there.dismissed(other_)).toBe(true)
    vi.setSystemTime(Date.now() + 5_000)
    expect(await here.reconcileEvm(chain(1000n, [{ hash, nonce: 5, at: null }]).reader, here.operation)).toBe('pending'); expect(here.held()).toBe(true)
    expect(() => there.beginOperation(different)).toThrow('unconfirmed'); expect(there.dismissed(other_)).toBe(false)
    expect(here.held()).toBe(true); expect(JSON.parse(storage.get('bridge.operations.v1')!)).toHaveLength(1)
    // Dropped once more: the later look counts, in both.
    await here.reviewDroppedOperation(here.operation.id, true, async () => 'displaced'); expect(here.held()).toBe(false)
    expect(there.beginOperation(different).state).toBe('awaiting-wallet')
  })
  it('keeps what the check found instead of the dismissal', async () => {
    const x = await lost(5); wait()
    const { reader } = chain(1000n, [cancel])
    await x.reviewDroppedOperation(x.operation.id, true, (o) => x.reconcileEvm(reader, o))
    expect(x.operation).toMatchObject({ state: 'replaced', replacedBy: other }); expect(x.operation.droppedAt).toBeUndefined()
  })
  it('refuses a send that has no hash or is already settled', async () => {
    const x = await lost(5); wait()
    x.updateOperation(x.operation.id, { state: 'replaced', replacedBy: other })
    await expect(x.reviewDroppedOperation(x.operation.id, true, async () => 'missing')).rejects.toThrow("can't be dismissed")
  })
})

describe('the lock that every send needs', () => {
  /** What navigator.locks does with ifAvailable: refuse while the lock is held. */
  function locks() {
    let taken = false
    const request = vi.fn(async (_name: string, _options: object, job: (lock: object | null) => unknown) => {
      if (taken) return job(null)
      taken = true
      try { return await job({}) } finally { taken = false }
    })
    vi.stubGlobal('window', {}); vi.stubGlobal('navigator', { locks: { request } })
    return request
  }
  const elsewhere = { ...intent, chainId: 56 }
  const reviews = [['reviewDroppedOperation', 'missing', { droppedAt: expect.any(Number) }], ['reviewAlteredOperation', 'altered', { state: 'replaced' }]] as const

  it.each(reviews)('is free while %s waits for a wallet to answer', async (review, found, closed) => {
    const x = await lost(); vi.setSystemTime(Date.now() + 600_000); locks()
    let answer!: (outcome: typeof found) => void
    const reviewing = x[review](x.operation.id, true, () => new Promise((resolve) => { answer = resolve }))
    await vi.waitFor(() => expect(answer).toBeDefined())
    await expect(x.journalSubmission(elsewhere, () => {}, async () => other)).resolves.toMatchObject({ hash: other })
    expect(x.operation.droppedAt).toBeUndefined(); expect(x.held()).toBe(true)
    answer(found); await reviewing; expect(x.operation).toMatchObject(closed); expect(x.held()).toBe(false)
  })
  it.each(reviews)('is needed again to write down %s', async (review, found) => {
    const x = await lost(); vi.setSystemTime(Date.now() + 600_000); locks()
    let decline!: (error: Error) => void, sending: Promise<unknown>
    // A wallet prompt opens while the network is asked, and is still open when it has answered.
    await expect(x[review](x.operation.id, true, async () => {
      sending = x.journalSubmission(elsewhere, () => {}, () => new Promise((_, reject) => { decline = reject })).catch(() => {})
      await vi.waitFor(() => expect(decline).toBeDefined()); return found
    })).rejects.toThrow('Another tab')
    expect(x.operation).toMatchObject({ state: 'unknown' }); expect(x.operation.droppedAt).toBeUndefined(); expect(x.held()).toBe(true)
    decline(new Error('declined')); await sending!
  })
  it('lets another tab settle the send while this one asks', async () => {
    const here = await lost(5); vi.setSystemTime(Date.now() + 600_000); vi.resetModules(); const there = await import('../../src/state/operations.ts')
    await here.reviewDroppedOperation(here.operation.id, true, async () => { there.updateOperation(there.operations.entries[0].id, { state: 'replaced', replacedBy: other }); return 'displaced' })
    expect(here.operation).toMatchObject({ state: 'replaced', replacedBy: other }); expect(here.operation.droppedAt).toBeUndefined()
  })
  it('dismisses nothing that another tab saw on the network while this one asked', async () => {
    const here = await lost(); vi.setSystemTime(Date.now() + 600_000); vi.resetModules(); const there = await import('../../src/state/operations.ts')
    await expect(here.reviewDroppedOperation(here.operation.id, true, async () => { there.noteNonce(there.operations.entries[0].id, 5); return 'missing' })).rejects.toThrow('may still land')
    expect(here.operation).toMatchObject({ nonce: 5 }); expect(here.operation.droppedAt).toBeUndefined()
    // Dismissed over there and seen again since: that sighting is the newer one.
    await expect(here.reviewDroppedOperation(here.operation.id, true, async () => {
      await there.reviewDroppedOperation(there.operations.entries[0].id, true, async () => 'displaced'); vi.setSystemTime(Date.now() + 5_000); there.noteSeen(there.operations.entries[0].id); return 'displaced'
    })).rejects.toThrow('may still land')
    expect(here.held()).toBe(true)
  })
})

describe('a dismissed send that moves nothing twice', () => {
  const zenon = { toAddress: 'z1qxemdeddedxdrydgexxxxxxxxxxxxxxxmqgr0d', amount: '0', tokenStandard: 'zts1znnxxxxxxxxxxxxx9z4ulx', data: 'aGk=', fromBlockHash: '00'.repeat(32), blockType: 2 }
  const call = { source: 'zenon' as const, chainId: 1, account: 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d', kind: 'zenon-send', payload: JSON.stringify(zenon) }
  const redeem = { ...intent, kind: 'redeem' }
  it('lets a redeem on the EVM side be made again, before and after a reload', async () => {
    const x = await import('../../src/state/operations.ts')
    await x.journalSubmission(redeem, () => {}, async () => hash); const id = x.operations.entries[0].id
    expect(() => x.beginOperation(redeem)).toThrow('unconfirmed')
    vi.setSystemTime(Date.now() + 600_000); await x.reviewDroppedOperation(id, true, async () => 'missing')
    x.restoreOperations()
    await expect(x.journalSubmission(redeem, () => {}, async () => other)).resolves.toMatchObject({ hash: other })
    // The one just sent holds the next, as any does.
    expect(() => x.beginOperation(redeem)).toThrow('unconfirmed')
    expect(x.operations.entries.map((r) => r.hash)).toEqual([hash, other])
  })
  it('lets one without a hash be made again, on either side', async () => {
    for (const again of [redeem, call]) {
      const x = await import('../../src/state/operations.ts')
      await expect(x.journalSubmission(again, () => {}, async () => { throw new Error('Lost') })).rejects.toThrow('Lost')
      vi.setSystemTime(Date.now() + 60_000); expect(() => x.beginOperation(again)).toThrow('unconfirmed')
      await x.reviewHashlessOperation(x.operations.entries[0].id, true); expect(x.beginOperation(again).state).toBe('awaiting-wallet')
      storage.clear(); vi.resetModules()
    }
  })
  it('keeps every other one back', async () => {
    const amount = { ...call, payload: JSON.stringify({ ...zenon, amount: '1' }) }
    for (const once of [intent, { ...intent, kind: 'approve' }, { ...intent, kind: 'swap' }, { ...intent, kind: 'add-liquidity' }, amount]) {
      const x = await import('../../src/state/operations.ts')
      await expect(x.journalSubmission(once, () => {}, async () => { throw new Error('Lost') })).rejects.toThrow('Lost')
      vi.setSystemTime(Date.now() + 60_000); await x.reviewHashlessOperation(x.operations.entries[0].id, true)
      expect(() => x.beginOperation(once)).toThrow('unconfirmed')
      // The label of a call does not make it another one.
      if (once.source === 'evm') expect(() => x.beginOperation({ ...once, kind: 'redeem' })).toThrow('unconfirmed')
      storage.clear(); vi.resetModules()
    }
  })
})

describe('the journal keeps replacements honest', () => {
  it('refuses a replaced state that names nothing, or names the original', async () => {
    const x = await lost(5)
    expect(() => x.updateOperation(x.operation.id, { state: 'replaced' })).toThrow('took its place')
    expect(() => x.updateOperation(x.operation.id, { state: 'replaced', replacedBy: hash })).toThrow('took its place')
    expect(() => x.updateOperation(x.operation.id, { state: 'unknown', replacedBy: other })).toThrow('took its place')
    expect(x.operation.state).toBe('unknown')
  })
  it('takes the nonce and the dismissal another tab recorded', async () => {
    const x = await lost(); vi.setSystemTime(Date.now() + 600_000)
    const stored = JSON.parse(storage.get('bridge.operations.v1')!)
    storage.set('bridge.operations.v1', JSON.stringify([{ ...stored[0], nonce: 5, droppedAt: Math.floor(Date.now() / 1000) }]))
    expect(x.beginOperation(different).state).toBe('awaiting-wallet')
    expect(x.operation).toMatchObject({ nonce: 5, state: 'unknown' })
  })
  it.each([{ nonce: -1 }, { nonce: 1.5 }, { state: 'replaced' }, { replacedBy: other }, { droppedAt: 1 }, { seenAt: 1 },
    { alteredAt: 2_000_000_000 }, { state: 'replaced', alteredAt: 1 }, { state: 'replaced', alteredAt: 2_000_000_000, replacedBy: hash }, { holder: hash }, { holder: '0x12' }])('reads a malformed record as unreadable: %o', async (change) => {
    const x = await lost(5)
    const stored = JSON.parse(storage.get('bridge.operations.v1')!)
    storage.set('bridge.operations.v1', JSON.stringify([{ ...stored[0], ...change }]))
    x.restoreOperations()
    expect(x.operations.error).toContain("can't be read")
  })
})
