import { ed25519 } from '@noble/curves/ed25519.js'
import { TransactionNotFoundError, TransactionReceiptNotFoundError, type PublicClient } from 'viem'
import type { ZenonApi } from '../znn/api.ts'
import { computeBlockHash } from '../znn/block.ts'
import { addressFromPublicKey, formatAddress, fromBase64, fromHex, toHex } from '../znn/primitives.ts'
import { heldByAnother, noteHolder, noteNonce, noteSeen, updateOperation, validHash, type Operation } from './operations.ts'

/**
 * Exact original hash only. No address-history search, nonce discovery or
 * replacement signing. `missing` is what this node says: a block that never
 * reached the network looks the same as one that has yet to reach the node.
 * One it holds that is in no momentum yet is listed with its account only.
 */
export async function checkZenon(a: ZenonApi, operation: Operation, hash = operation.hash, current: () => boolean = () => true): Promise<'resolved' | 'pending' | 'missing'> {
  if (operation.source !== 'zenon' || operation.state === 'mismatch') throw new Error('Wallet sent different details. Contact wallet support.')
  if (!validHash('zenon', hash)) throw new Error('Paste the hash from your wallet')
  const block = await a.c.callOrNull<Parameters<typeof computeBlockHash>[0] & { hash: string; signature: string; publicKey: string; confirmationDetail?: { numConfirmations: number } }>('ledger.getAccountBlockByHash', [hash])
  if (!current()) return 'pending'
  if (!block) {
    const waiting = await a.c.callOrNull<{ list: Array<{ hash?: unknown }> | null }>('ledger.getUnconfirmedBlocksByAddress', [operation.account, 0, 50])
    return waiting?.list?.some((b) => String(b.hash).toLowerCase() === hash.toLowerCase()) ? 'pending' : 'missing'
  }
  const payload = JSON.parse(operation.payload) as Record<string, unknown>
  const publicKey = fromBase64(block.publicKey)
  if (block.hash.toLowerCase() !== hash.toLowerCase() || toHex(computeBlockHash(block)) !== hash.toLowerCase() || block.chainIdentifier !== operation.chainId ||
    block.address !== operation.account || formatAddress(addressFromPublicKey(publicKey)) !== operation.account ||
    !ed25519.verify(fromBase64(block.signature), fromHex(hash), publicKey) ||
    Object.entries(payload).some(([key, value]) => String(block[key as keyof typeof block]) !== String(value))) throw new Error('That transaction is a different send')
  if (!current()) return 'pending'
  const confirmed = (block.confirmationDetail?.numConfirmations ?? 0) > 0
  updateOperation(operation.id, { hash, state: confirmed ? 'confirmed' : 'submitted' })
  noteSeen(operation.id)
  return confirmed ? 'resolved' : 'pending'
}
export const reconcileZenon = async (...check: Parameters<typeof checkZenon>): Promise<boolean> => await checkZenon(...check) === 'resolved'

/**
 * What a check of an EVM send found.
 *
 *   resolved    its outcome is recorded
 *   pending     the network has it, or can't tell yet
 *   open        the network dropped it, but its nonce is unused: it may still land
 *   displaced   another transaction used its nonce, and the reader can't say which
 *   missing     the network doesn't have it, and its nonce was never seen
 *   altered     mined under its hash, with other details than were asked for
 *   superseded  another transaction used its nonce, for something the user has to look at
 *   unsure      this RPC won't say whether the network has it
 */
export type EvmOutcome = 'resolved' | 'pending' | 'open' | 'displaced' | 'missing' | 'altered' | 'superseded' | 'unsure'

/** Null when the network has none. Undefined for any other answer: BNB Chain's public RPC refuses hashes it doesn't know. */
const absent = (error: unknown) => (error instanceof TransactionNotFoundError || error instanceof TransactionReceiptNotFoundError ? null : undefined)
const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()

/** How far this computer's clock may be ahead of a chain's when a send is dated. The page takes a node for stale past the same. */
const CLOCK_SLACK_SECONDS = 120
/** Two blocks are one second on BNB Chain. What lets the same send be made again has to lie this deep on any chain. */
const REPLACED_DEPTH_SECONDS = 12n

/** The transaction and its receipt, each null when the network has none and undefined when it can't be told. */
async function lookUp(reader: PublicClient, operation: Operation, hash: `0x${string}`) {
  const [chainId, transaction, receipt] = await Promise.all([reader.getChainId(), reader.getTransaction({ hash }).catch(absent), reader.getTransactionReceipt({ hash }).catch(absent)])
  if (chainId !== operation.chainId || transaction && !same(transaction.hash, hash) || receipt && !same(receipt.transactionHash, hash) ||
    transaction && receipt && !same(receipt.from, transaction.from) ||
    transaction?.blockHash && receipt && (!same(transaction.blockHash, receipt.blockHash) || transaction.blockNumber !== receipt.blockNumber)) throw new Error('That transaction is a different send')
  // One node of a pool may still call it pending when another has its receipt.
  return { transaction, receipt: transaction && !transaction.blockHash ? null : receipt }
}
type Found = Awaited<ReturnType<typeof lookUp>>

const payloadOf = (operation: Operation) => JSON.parse(operation.payload) as { to: string; data: string; value: string }
function sameCall(operation: Operation, transaction: NonNullable<Found['transaction']>): boolean {
  const payload = payloadOf(operation)
  return same(transaction.to, payload.to) && same(transaction.input, payload.data) && transaction.value.toString() === payload.value
}

/** From the account that was asked, and the call that was asked of it. */
const asAsked = (operation: Operation, { transaction, receipt }: Found) =>
  (!transaction || same(transaction.from, operation.account) && sameCall(operation, transaction)) &&
  (!receipt || same(receipt.from, operation.account) && same(receipt.to, payloadOf(operation).to))

/** On the canonical chain, deep enough, and still the chain that was asked. */
async function settled(reader: PublicClient, operation: Operation, receipt: NonNullable<Found['receipt']>, current: () => boolean, confirmations: number): Promise<boolean> {
  const canonical = await reader.getBlock({ blockNumber: receipt.blockNumber })
  const height = await reader.getBlockNumber()
  if (!current() || !same(canonical.hash, receipt.blockHash) || height < receipt.blockNumber + BigInt(Math.max(1, confirmations) - 1)) return false
  if (await reader.getChainId() !== operation.chainId || !current()) throw new Error('Receipt network changed during verification')
  if (receipt.status !== 'success' && receipt.status !== 'reverted') throw new Error('Receipt status is unavailable')
  return true
}

export async function reconcileEvm(reader: PublicClient, operation: Operation, hash = operation.hash, current: () => boolean = () => true, confirmations = 2): Promise<EvmOutcome> {
  if (operation.source !== 'evm' || operation.state === 'mismatch') throw new Error('Wallet sent different details. Contact wallet support.')
  if (!validHash('evm', hash)) throw new Error('Paste the hash from your wallet')
  const found = await lookUp(reader, operation, hash as `0x${string}`), { transaction, receipt } = found
  if (!current()) return 'pending'
  const original = same(operation.hash, hash), asked = asAsked(operation, found)
  if (!original && !asked) throw new Error('That transaction is a different send')
  if (!original && heldByAnother(operation, hash)) throw new Error('That hash belongs to another send')
  if (original && transaction) {
    // A relayed transaction has its relayer's nonce, which says nothing about this account's.
    if (same(transaction.from, operation.account)) noteNonce(operation.id, transaction.nonce)
    noteSeen(operation.id)
  }
  if (transaction && receipt) {
    if (!await settled(reader, operation, receipt, current, confirmations)) return 'pending'
    // The wallet put something else under the hash it gave: an approval's amount
    // the user edited, or a smart account's relayed call. That request is over,
    // but what came of it is for the user to see, so nothing is recorded here.
    if (!asked) return 'altered'
    updateOperation(operation.id, { hash, state: receipt.status === 'success' ? 'confirmed' : 'reverted' })
    return 'resolved'
  }
  // Mined, or found by its receipt alone, with the other half refused.
  if (transaction?.blockHash || receipt) return 'unsure'
  if (transaction) return 'pending'
  const gone = transaction === null && receipt === null
  if (!original) return gone ? 'pending' : 'unsure'
  if (operation.nonce === undefined) return gone ? 'missing' : 'unsure'
  if (await reader.getTransactionCount({ address: operation.account as `0x${string}` }) <= operation.nonce) return gone ? 'open' : 'pending'
  // One seen there before is asked first: to find it anew can take dozens of
  // requests, and minutes later this RPC may not be able to.
  const known = operation.holder && await reconcileReplacement(reader, operation, operation.holder, current, confirmations)
  if (known === 'resolved' || known === 'superseded') return known
  if (!current()) return 'pending'
  const holder = await nonceHolder(reader, operation.account as `0x${string}`, operation.nonce).catch(() => null)
  if (!current()) return 'pending'
  // The original itself may have used its nonce where the RPC won't say.
  if (!holder) return gone ? 'displaced' : 'unsure'
  // A reader that lags behind another can miss the original and still count it.
  return same(holder, hash) ? 'pending' : reconcileReplacement(reader, operation, holder, current, confirmations)
}

/**
 * Settles a send by the transaction that took its place. One mined from the
 * same account with the original's nonce proves the original can never land;
 * its absence alone proves nothing. Without that nonce on record only the very
 * same call counts, as for a send whose hash was never known: mined since this
 * one was made, not another send of this journal, and only while the network
 * doesn't have the original.
 *
 * It ends the send as cancelled only when it is a cancel, or another send of
 * this page. The wallet may have changed the original before it went out, and
 * then sped that up: such a call did land, and was not the one asked for.
 */
export async function reconcileReplacement(reader: PublicClient, operation: Operation, hash: string, current: () => boolean = () => true, confirmations = 2): Promise<EvmOutcome> {
  if (operation.source !== 'evm' || operation.state === 'mismatch' || !operation.hash) throw new Error('Wallet sent different details. Contact wallet support.')
  if (!validHash('evm', hash) || same(operation.hash, hash)) throw new Error('Paste the new hash from your wallet')
  const { transaction, receipt } = await lookUp(reader, operation, hash as `0x${string}`)
  if (!current()) return 'pending'
  if (!transaction || !receipt) return transaction === undefined || receipt === undefined ? 'unsure' : 'pending'
  if (!same(transaction.from, operation.account)) throw new Error('That transaction is a different send')
  // Where the nonce went to another send of this page, the call was made once, by that one.
  const another = heldByAnother(operation, hash), repeated = sameCall(operation, transaction) && !another
  const cancel = transaction.input === '0x' && transaction.value === 0n
  const mined = await reader.getBlock({ blockNumber: receipt.blockNumber })
  if (operation.nonce === undefined) {
    const original = await lookUp(reader, operation, operation.hash as `0x${string}`)
    if (original.transaction && same(original.transaction.from, operation.account)) noteNonce(operation.id, original.transaction.nonce)
    else if (original.transaction !== null || original.receipt !== null) return 'unsure'
    else if (!repeated || Number(mined.timestamp) < operation.createdAt - CLOCK_SLACK_SECONDS) throw new Error("Can't tell that it replaced this send")
  }
  if (operation.nonce !== undefined && transaction.nonce !== operation.nonce) throw new Error('That transaction is a different send')
  if (!await settled(reader, operation, receipt, current, confirmations) || (await reader.getBlock()).timestamp - mined.timestamp < REPLACED_DEPTH_SECONDS) return 'pending'
  if (!repeated && !another && !cancel) {
    noteHolder(operation.id, hash)
    return 'superseded'
  }
  updateOperation(operation.id, { state: !repeated ? 'replaced' : receipt.status === 'success' ? 'confirmed' : 'reverted', replacedBy: hash })
  return 'resolved'
}

/**
 * The transaction that used an account's nonce. Few RPCs look one up that way,
 * so the block is bisected from the account's transaction count, going back
 * from the head only as far as the reader still keeps old state.
 */
async function nonceHolder(reader: PublicClient, account: `0x${string}`, nonce: number): Promise<string | null> {
  const named = await reader.getTransaction({ sender: account, nonce }).catch(() => null)
  if (named) return named.hash
  const used = async (blockNumber: bigint) => await reader.getTransactionCount({ address: account, blockNumber }) > nonce
  let high = await reader.getBlockNumber()
  if (!await used(high)) return null
  let low = high, step = 1n
  do { high = low; low = low > step ? low - step : 0n; step *= 2n } while (low > 0n && await used(low))
  while (high - low > 1n) {
    const middle = (low + high) / 2n
    if (await used(middle)) high = middle
    else low = middle
  }
  const block = await reader.getBlock({ blockNumber: high, includeTransactions: true })
  return block.transactions.find((t) => same(t.from, account) && t.nonce === nonce)?.hash ?? null
}

/** Notes the nonce of a send just made: a transaction that is dropped later can't be asked for it. */
export async function learnNonce(reader: PublicClient, operation: Operation): Promise<void> {
  for (let wait = 1000; operation.nonce === undefined && ['submitted', 'unknown'].includes(operation.state) && wait <= 16_000; wait *= 2) {
    const transaction = await reader.getTransaction({ hash: operation.hash as `0x${string}` }).catch(() => null)
    if (transaction) return void (same(transaction.from, operation.account) && noteNonce(operation.id, transaction.nonce))
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}
