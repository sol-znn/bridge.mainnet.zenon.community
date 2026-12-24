import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const account = '0x' + '12'.repeat(20), contract = '0x' + '34'.repeat(20), hash = '0x' + 'ab'.repeat(32), blockHash = '0x' + 'cd'.repeat(32)
beforeEach(() => {
  vi.resetModules()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) })
  vi.stubGlobal('window', {})
  vi.stubGlobal('navigator', { locks: { request: vi.fn(async (_name, _options, job) => job({ name: 'fixture-owned-lock' })) } })
})
afterEach(() => vi.unstubAllGlobals())
async function submitted() {
  const tx = await import('../../src/evm/transactions.ts'), journal = await import('../../src/state/operations.ts')
  const payload = JSON.stringify({ to: contract, data: '0x1234', value: '0' })
  const send = vi.fn(async () => hash as `0x${string}`), guard = vi.fn()
  await tx.submitTransaction({ chainId: 1, account, kind: 'fixture', payload }, guard, send)
  const receipt = { transactionHash: hash, status: 'success', from: account, to: contract, blockNumber: 10n, blockHash }
  const reader: any = { getChainId: vi.fn(async () => 1), waitForTransactionReceipt: vi.fn(async () => receipt),
    getTransactionReceipt: vi.fn(async () => receipt), getTransaction: vi.fn(async () => ({ hash, from: account, to: contract, input: '0x1234', value: 0n, blockNumber: 10n, blockHash })),
    getBlockNumber: vi.fn(async () => 11n), getBlock: vi.fn(async () => ({ hash: blockHash })),
  }
  return { ...tx, ...journal, send, guard, receipt, reader }
}
describe('original EVM transaction and confirmation orchestration', () => {
  it('encodes the exact contract/data/value and authenticates the original canonical receipt', async () => {
    const x = await submitted()
    expect(x.transactionPayload(contract as `0x${string}`, [{ name: 'approve', type: 'function', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }], 'approve', [account, 7n], 5n)).toContain('"value":"5"')
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).resolves.toEqual(x.receipt)
    expect(x.operations.entries[0].state).toBe('confirmed'); expect(x.send).toHaveBeenCalledTimes(1)
  })
  it.each(['chain', 'hash', 'missing', 'transport'])('retains the original operation after a %s receipt failure', async (failure) => {
    const x = await submitted()
    if (failure === 'chain') x.reader.getChainId.mockResolvedValue(56)
    if (failure === 'hash') x.reader.waitForTransactionReceipt.mockResolvedValue({ ...x.receipt, transactionHash: '0x' + 'ee'.repeat(32) })
    if (failure === 'missing') x.operations.entries.splice(0)
    if (failure === 'transport') x.reader.waitForTransactionReceipt.mockRejectedValue(new Error('connection lost'))
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow()
    if (failure !== 'missing') expect(x.operations.entries[0]).toMatchObject({ hash, state: 'unknown' })
    expect(x.send).toHaveBeenCalledTimes(1)
  })
  it('does not accept an orphaned receipt or fabricate success from a reverted original', async () => {
    const x = await submitted(); x.reader.getBlock.mockResolvedValue({ hash: '0x' + 'ef'.repeat(32) })
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('canonical')
    expect(x.operations.entries[0].state).toBe('unknown')
    x.reader.getBlock.mockResolvedValue({ hash: blockHash }); x.receipt.status = 'reverted'
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('reverted')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'reverted' }); expect(x.send).toHaveBeenCalledTimes(1)
  })
})

describe('a transaction the wallet changed', () => {
  it('is said to be so and kept for the user to look at', async () => {
    const x = await submitted()
    x.reader.getTransaction.mockResolvedValue({ hash, from: account, to: contract, input: '0x9999', value: 0n, nonce: 5, blockNumber: 10n, blockHash })
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('changed the details')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'unknown' })
  })
  it('notes no nonce of a relayer\'s transaction that was replaced', async () => {
    const x = await submitted()
    x.reader.getTransaction.mockRejectedValue(new Error('gone'))
    x.reader.waitForTransactionReceipt.mockImplementation(async ({ onReplaced }: any) => { onReplaced({ replacedTransaction: { from: contract, nonce: 77 } }); throw new Error('Timed out') })
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('Timed out')
    expect(x.operations.entries[0].nonce).toBeUndefined()
  })
})

// A wallet replaces a pending transaction by mining another one on its nonce.
describe('a transaction the wallet replaced', () => {
  const other = '0x' + 'ee'.repeat(32), next = { chainId: 1, account, kind: 'fixture', payload: JSON.stringify({ to: contract, data: '0x5678', value: '0' }) }
  async function replaced(change: object = {}, status = 'success', nonce = 7) {
    const x = await submitted()
    const { TransactionNotFoundError, TransactionReceiptNotFoundError } = await import('viem')
    const receipt = { ...x.receipt, transactionHash: other, status, to: (change as { to?: string }).to ?? contract }
    x.reader.getTransaction.mockImplementation(async ({ hash: asked }: { hash: string }) => {
      if (asked === hash) throw new TransactionNotFoundError({ hash: hash as `0x${string}` })
      return { hash: other, from: account, to: contract, input: '0x1234', value: 0n, nonce, blockNumber: 10n, blockHash, ...change }
    })
    x.reader.getTransactionReceipt.mockImplementation(async ({ hash: asked }: { hash: string }) => {
      if (asked === hash) throw new TransactionReceiptNotFoundError({ hash: hash as `0x${string}` })
      return receipt
    })
    const now = Math.floor(Date.now() / 1000)
    x.reader.getBlock.mockImplementation(async (q?: { blockNumber: bigint }) => ({ hash: blockHash, timestamp: BigInt(q ? now - 12 : now) }))
    x.reader.waitForTransactionReceipt.mockImplementation(async ({ onReplaced }: any) => {
      onReplaced({ reason: 'fixture', replacedTransaction: { from: account, nonce: 7 }, transaction: {}, transactionReceipt: receipt })
      return receipt
    })
    return { ...x, landed: receipt }
  }
  it('follows a sped-up call to the receipt it landed with and frees the account', async () => {
    const x = await replaced()
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).resolves.toEqual(x.landed)
    expect(x.operations.entries[0]).toMatchObject({ hash, nonce: 7, state: 'confirmed', replacedBy: other })
    expect(x.beginOperation({ ...next, source: 'evm' }).state).toBe('awaiting-wallet')
  })
  it('waits on for a replacement that is not deep enough where blocks are fast', async () => {
    const x = await replaced(), start = Math.floor(Date.now() / 1000)
    vi.useFakeTimers(); vi.setSystemTime(start * 1000)
    try {
      // Mined just now; two blocks later is under a second on BNB Chain.
      x.reader.getBlock.mockImplementation(async (q?: { blockNumber: bigint }) => ({ hash: blockHash, timestamp: BigInt(q ? start : Math.floor(Date.now() / 1000)) }))
      const receipt = x.successfulReceipt(x.reader, 1, hash as `0x${string}`)
      await vi.advanceTimersByTimeAsync(9_000); expect(x.operations.entries[0].state).toBe('submitted')
      await vi.advanceTimersByTimeAsync(3_001); await expect(receipt).resolves.toEqual(x.landed); expect(x.operations.entries[0].state).toBe('confirmed')
    } finally { vi.useRealTimers() }
  })
  it('ends a cancelled send and allows the same one again, also after a reload', async () => {
    const x = await replaced({ to: account, input: '0x' })
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('Cancelled')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'replaced', replacedBy: other })
    x.restoreOperations()
    expect(x.operations.error).toBe('')
    expect(x.beginOperation({ source: 'evm', chainId: 1, account, kind: 'fixture', payload: JSON.stringify({ to: contract, data: '0x1234', value: '0' }) }).state).toBe('awaiting-wallet')
  })
  it('does not call a sped-up send cancelled when the wallet had changed it', async () => {
    const x = await replaced({ input: '0x9999' })
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('changed the details')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'unknown', holder: other })
    expect(() => x.beginOperation({ ...next, source: 'evm' })).toThrow('unconfirmed')
  })
  it('reports a sped-up call that reverted as reverted', async () => {
    const x = await replaced({}, 'reverted')
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('reverted')
    expect(x.operations.entries[0]).toMatchObject({ state: 'reverted', replacedBy: other })
  })
  it('keeps the original held when the other transaction used another nonce', async () => {
    const x = await replaced({}, 'success', 8)
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('different send')
    expect(x.operations.entries[0]).toMatchObject({ hash, state: 'unknown' })
    expect(() => x.beginOperation({ ...next, source: 'evm' })).toThrow('unconfirmed')
  })
  it('notes the nonce while the network still has the transaction', async () => {
    const x = await submitted()
    x.reader.getTransaction.mockResolvedValue({ hash, from: account, to: contract, input: '0x1234', value: 0n, nonce: 41, blockNumber: null, blockHash: null })
    x.reader.waitForTransactionReceipt.mockRejectedValue(new Error('Timed out'))
    await expect(x.successfulReceipt(x.reader, 1, hash as `0x${string}`)).rejects.toThrow('Timed out')
    expect(x.operations.entries[0]).toMatchObject({ state: 'unknown', nonce: 41 })
    x.restoreOperations()
    expect(x.operations.entries[0]).toMatchObject({ state: 'unknown', nonce: 41 })
  })
})
