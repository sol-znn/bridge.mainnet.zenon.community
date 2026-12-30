// Durable publication journal. A missing response is never permission to sign
// a replacement. Only the original promise or an exact, verified transaction
// can resolve a publication whose outcome is unknown.
import { reactive } from 'vue'
import { isAddress, isUserAddress, isZts } from '../znn/primitives.ts'
import { isEvmRecipient } from '../core/recipient.ts'
import { NotSubmittedError } from '../core/errors.ts'
import { publicationFailure } from '../core/publication-error.ts'
import type { EvmOutcome } from './reconcile.ts'

const KEY = 'bridge.operations.v1'
export type OperationState = 'awaiting-wallet' | 'unknown' | 'submitted' | 'confirmed' | 'reverted' | 'rejected' | 'mismatch' | 'replaced'
export interface OperationIntent {
  source: 'zenon' | 'evm'
  chainId: number
  account: string
  kind: string
  /** Canonical JSON of the chosen transaction fields; excludes keys and signatures. */
  payload: string
}
export interface Operation extends OperationIntent {
  id: string
  state: OperationState
  createdAt: number
  hash?: string
  /** When the wallet gave that hash. A prompt can stay open for as long as it likes before it does. */
  sentAt?: number
  /** Conflicting failure reports stay private and require independent review. */
  reportedHashes?: string[]
  /** Explicit user review allows different requests; it never resolves this one. */
  reviewedAt?: number
  /** The same review of a send whose hash is known but whose network no longer has it. */
  droppedAt?: number
  /** When the network had it after all. The later of the two decides, whichever tab wrote it. */
  seenAt?: number
  /** The original's EVM nonce, noted while the network still had the transaction. */
  nonce?: number
  /** The mined transaction that took the original's place: a speed-up, a cancel or another send. */
  replacedBy?: string
  /** One that did, but neither makes the same call nor cancels it. Kept for the user to look at: an RPC can name it for minutes only. */
  holder?: string
  /** When the user saw that the wallet had sent something else, and closed it. */
  alteredAt?: number
}
export const UNKNOWN_REVIEW_DELAY_SECONDS = 60
/** Longer than a private relay keeps trying, so one that is merely unlisted is not taken for dropped. */
export const DROPPED_REVIEW_DELAY_SECONDS = 600
const states = ['awaiting-wallet', 'unknown', 'submitted', 'confirmed', 'reverted', 'rejected', 'mismatch', 'replaced']
const terminal = (state: OperationState) => ['confirmed', 'reverted', 'rejected', 'replaced'].includes(state)
export const operations = reactive({ entries: [] as Operation[], error: '' })

/** When a send went out, as far as is known: a record from before that was kept has only when it was begun. */
export const sentAt = (r: Pick<Operation, 'createdAt' | 'sentAt'>) => r.sentAt ?? r.createdAt

function validPayload(intent: OperationIntent): boolean {
  try {
    const p = JSON.parse(intent.payload)
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false
    const amount = (value: unknown) => typeof value === 'string' && /^\d{1,78}$/.test(value) && BigInt(value) < 2n ** 256n
    if (intent.source === 'evm') return isEvmRecipient(intent.account) && isEvmRecipient(p.to) &&
      typeof p.data === 'string' && /^0x([0-9a-f]{2})*$/i.test(p.data) && amount(p.value)
    return isUserAddress(intent.account) && typeof p.toAddress === 'string' && isAddress(p.toAddress) &&
      isZts(p.tokenStandard) && amount(p.amount) && typeof p.data === 'string' &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(p.data) && typeof p.fromBlockHash === 'string' && /^[0-9a-f]{64}$/i.test(p.fromBlockHash) && [2,3].includes(p.blockType)
  } catch { return false }
}

function valid(value: unknown): value is Operation {
  if (!value || typeof value !== 'object') return false
  const r = value as Operation
  return typeof r.id === 'string' && r.id.length <= 128 && ['zenon', 'evm'].includes(r.source) &&
    Number.isSafeInteger(r.chainId) && r.chainId > 0 && typeof r.account === 'string' && r.account.length <= 64 &&
    typeof r.kind === 'string' && r.kind.length <= 64 && typeof r.payload === 'string' && r.payload.length <= 32_768 &&
    Number.isSafeInteger(r.createdAt) && r.createdAt >= 0 && states.includes(r.state) && validPayload(r) && (r.hash === undefined || validHash(r.source, r.hash)) &&
    (r.reviewedAt === undefined || Number.isSafeInteger(r.reviewedAt) && r.reviewedAt >= r.createdAt + UNKNOWN_REVIEW_DELAY_SECONDS) &&
    (r.droppedAt === undefined || r.hash !== undefined && Number.isSafeInteger(r.droppedAt) && r.droppedAt >= sentAt(r) + DROPPED_REVIEW_DELAY_SECONDS) &&
    (r.sentAt === undefined || r.hash !== undefined && Number.isSafeInteger(r.sentAt) && r.sentAt >= r.createdAt) &&
    (r.seenAt === undefined || r.droppedAt !== undefined && Number.isSafeInteger(r.seenAt) && r.seenAt >= r.createdAt) &&
    (r.nonce === undefined || r.source === 'evm' && r.hash !== undefined && validNonce(r.nonce)) && validReplacement(r) &&
    (r.holder === undefined || r.source === 'evm' && r.hash !== undefined && validHash('evm', r.holder) && r.holder.toLowerCase() !== r.hash.toLowerCase()) &&
    (r.reportedHashes === undefined || r.state === 'mismatch' && Array.isArray(r.reportedHashes) && r.reportedHashes.length > 0 && r.reportedHashes.length <= 8 && r.reportedHashes.every((hash: unknown) => validHash(r.source, hash)) && (r.hash === undefined || r.reportedHashes.length === 1 && r.reportedHashes[0].toLowerCase() === r.hash.toLowerCase()))
}

const validNonce = (nonce: unknown): nonce is number => Number.isSafeInteger(nonce) && (nonce as number) >= 0

/**
 * `replaced` names what took the original's place, says when the user saw that
 * the wallet had sent something else, or both. A landed call may name one too:
 * a speed-up.
 */
function validReplacement(r: Pick<Operation, 'source' | 'state' | 'hash' | 'replacedBy' | 'alteredAt' | 'createdAt'>): boolean {
  if (r.replacedBy !== undefined && !(r.source === 'evm' && r.hash !== undefined && ['confirmed', 'reverted', 'replaced'].includes(r.state) &&
    validHash('evm', r.replacedBy) && r.replacedBy.toLowerCase() !== r.hash.toLowerCase())) return false
  if (r.alteredAt !== undefined) return r.source === 'evm' && r.hash !== undefined && r.state === 'replaced' && Number.isSafeInteger(r.alteredAt) && r.alteredAt >= r.createdAt
  return r.replacedBy !== undefined || r.state !== 'replaced'
}

export function validHash(source: OperationIntent['source'], hash: unknown): hash is string {
  return typeof hash === 'string' && (source === 'evm' ? /^0x[0-9a-f]{64}$/i : /^[0-9a-f]{64}$/i).test(hash)
}

export function restoreOperations() {
  operations.entries = []
  operations.error = ''
  try {
    const text = localStorage.getItem(KEY)
    if (!text) return
    const raw: unknown = JSON.parse(text)
    if (!Array.isArray(raw) || raw.length > 10_000 || !raw.every(valid)) throw new Error('Operation history is unreadable')
    operations.entries = raw.map((r) => ({ ...r, state: r.state === 'awaiting-wallet' ? 'unknown' : r.state }))
  } catch {
    operations.error = "Saved history can't be read. Sending is paused."
  }
}
restoreOperations()

/** The stored journal as it is, for the user to keep before a reset. */
export function rawJournal(): string {
  try { return localStorage.getItem(KEY) ?? '' } catch { return '' }
}

/**
 * Drops a journal that cannot be read, and only such a journal: one that reads
 * holds evidence of unconfirmed sends and is never discarded here. The caller
 * has offered the raw text for download first.
 */
export function resetUnreadableJournal(): boolean {
  let readable = false
  try {
    const text = localStorage.getItem(KEY)
    const raw: unknown = text ? JSON.parse(text) : []
    readable = Array.isArray(raw) && raw.length <= 10_000 && raw.every(valid)
  } catch { readable = false }
  if (readable) return false
  try { localStorage.removeItem(KEY) } catch { return false }
  restoreOperations()
  return !operations.error
}

function mergeStored() {
  const text = localStorage.getItem(KEY)
  const raw: unknown = text ? JSON.parse(text) : []
  if (!Array.isArray(raw) || raw.length > 10_000 || !raw.every(valid)) throw new Error('Stored operation evidence is unreadable')
  for (const stored of raw) {
    const local = operations.entries.find((r) => r.id === stored.id)
    if (!local) operations.entries.push({ ...stored, state: stored.state === 'awaiting-wallet' ? 'unknown' : stored.state })
    else {
      if (local.source !== stored.source || local.chainId !== stored.chainId || local.account !== stored.account || local.payload !== stored.payload || local.hash && stored.hash && local.hash !== stored.hash) throw new Error('Stored operation identity changed')
      if (local.state === 'mismatch' && terminal(stored.state)) throw new Error('Open the tab that sent it')
      if (local.reportedHashes && stored.reportedHashes && JSON.stringify(local.reportedHashes) !== JSON.stringify(stored.reportedHashes)) throw new Error('Stored reported transaction evidence changed')
      if (local.reviewedAt !== undefined && stored.reviewedAt !== undefined && local.reviewedAt !== stored.reviewedAt) throw new Error('Stored operation review changed')
      const hadHash = !!local.hash
      if (!local.hash && stored.hash) local.hash = stored.hash
      if (!local.reportedHashes && stored.reportedHashes) local.reportedHashes = [...stored.reportedHashes]
      if (local.reviewedAt === undefined && stored.reviewedAt !== undefined) local.reviewedAt = stored.reviewedAt
      if (local.nonce === undefined && stored.nonce !== undefined) local.nonce = stored.nonce
      if (local.sentAt === undefined && stored.sentAt !== undefined) local.sentAt = stored.sentAt
      if (local.holder === undefined && stored.holder !== undefined) local.holder = stored.holder
      for (const at of ['droppedAt', 'seenAt'] as const) if ((stored[at] ?? 0) > (local[at] ?? 0)) local[at] = stored[at]
      if (stored.state === 'mismatch' || terminal(stored.state)) Object.assign(local, stored)
      // The Syrius app answers in whichever tab its callback opens; the tab
      // that asked learns the hash from storage. An unknown that already had
      // a hash was set by a receipt check, and stays.
      else if (stored.state === 'submitted' && local.state === 'unknown' && !hadHash && stored.hash) local.state = 'submitted'
    }
  }
}

function persist() {
  try {
    mergeStored()
    // Never evict a nonterminal identity. Only old terminal records are bounded.
    const retained = operations.entries.filter((r) => !terminal(r.state))
      .concat(operations.entries.filter((r) => terminal(r.state)).slice(-200))
    localStorage.setItem(KEY, JSON.stringify(retained))
    if (localStorage.getItem(KEY) !== JSON.stringify(retained)) throw new Error("Can't save to this browser")
    operations.error = ''
  } catch {
    operations.error = "Can't save history. Sending is paused."
    throw new Error(operations.error)
  }
}

function sameRequest(previous: OperationIntent, next: OperationIntent): boolean {
  const a = JSON.parse(previous.payload), b = JSON.parse(next.payload)
  if (previous.source === 'zenon') return a.toAddress === b.toAddress && a.tokenStandard === b.tokenStandard &&
    BigInt(a.amount) === BigInt(b.amount) && a.data === b.data && a.fromBlockHash.toLowerCase() === b.fromBlockHash.toLowerCase() && a.blockType === b.blockType
  if (a.to.toLowerCase() === b.to.toLowerCase() && a.data.toLowerCase() === b.data.toLowerCase() && BigInt(a.value) === BigInt(b.value)) return true
  // Refreshing a quote or switching routers must not repeat the same economic
  // request after a lost result. This compares retained intent, never history.
  if (a.quote && b.quote) {
    const keys = ['fromChainId', 'fromToken', 'toChainId', 'toToken', 'recipient', 'fromAmount']
    if (keys.some((key) => !['string', 'number'].includes(typeof a.quote[key]) || !['string', 'number'].includes(typeof b.quote[key]))) return true
    return keys.every((key) => String(a.quote[key]).toLowerCase() === String(b.quote[key]).toLowerCase())
  }
  return false
}

/**
 * Whether making it twice moves nothing twice, so that a dismissed one is no
 * reason to refuse another. The bridge contract pays each redeem once, however
 * often it is asked. On Zenon the same goes for every call the page makes
 * without an amount: redeem, cancel a stake, collect a reward. A wrap, an
 * unwrap, a stake or a swap would be made a second time.
 */
export function repeatable(intent: OperationIntent): boolean {
  return intent.source === 'evm' ? intent.kind === 'redeem' : BigInt(JSON.parse(intent.payload).amount) === 0n
}

/** Neither settled nor waiting for a wallet: only what happened to it is unknown. */
const undecided = (record: Operation) => (record.state === 'unknown' || record.state === 'submitted') && !record.reportedHashes?.length

/** The user looked, and nothing shows it can still land: other requests may go on. */
export function dismissed(record: Operation): boolean {
  if (record.hash) return undecided(record) && (record.droppedAt ?? 0) > (record.seenAt ?? 0)
  return record.state === 'unknown' && !record.reportedHashes?.length && record.reviewedAt !== undefined
}

/** A check that leaves nothing to wait for: the network lacks the send, and its nonce is used or was never seen. */
export const droppable = (outcome: EvmOutcome | undefined) => outcome === 'displaced' || outcome === 'missing'
/** A check that found a mined transaction which is not what was asked for: only the user can say what came of it. */
export const needsLook = (outcome: EvmOutcome | undefined) => outcome === 'altered' || outcome === 'superseded'

export function unresolvedOperation(source: OperationIntent['source'], chainId: number, account: string, intent?: OperationIntent): Operation | undefined {
  return operations.entries.find((r) => r.source === source && r.chainId === chainId && r.account.toLowerCase() === account.toLowerCase() &&
    !terminal(r.state) && (!dismissed(r) || intent && sameRequest(r, intent) && !(repeatable(r) && repeatable(intent))))
}

/** Nothing is reviewed while a tab still holds the wallet prompt the review is about. */
async function whileNobodySends(review: () => void): Promise<void> {
  if (typeof window === 'undefined') return review()
  if (!navigator.locks) throw new Error("This browser can't sign. Use HTTPS or another browser.")
  return navigator.locks.request('bridge.publication-journal', { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('Another tab is sending. Close its wallet prompt first.')
    review()
  })
}

export async function reviewHashlessOperation(id: string, acknowledged: boolean): Promise<void> {
  return whileNobodySends(() => {
    if (!acknowledged) throw new Error('Tick the box first')
    if (operations.error) throw new Error(operations.error)
    mergeStored()
    const record = operations.entries.find((r) => r.id === id)
    if (!record || record.state !== 'unknown' || record.hash || record.reportedHashes?.length) throw new Error("This one can't be dismissed")
    if (record.reviewedAt !== undefined) return
    const now = Math.floor(Date.now() / 1000)
    if (now - record.createdAt < UNKNOWN_REVIEW_DELAY_SECONDS) throw new Error('Wait a minute, then check your wallet again')
    record.reviewedAt = now
    persist()
  })
}

/** The send with a known hash that a ticked review is about, as every tab has it by now. */
function underReview(id: string, acknowledged: boolean): Operation {
  if (!acknowledged) throw new Error('Tick the box first')
  if (operations.error) throw new Error(operations.error)
  mergeStored()
  const record = operations.entries.find((r) => r.id === id)
  if (!record?.hash || !undecided(record)) throw new Error("This one can't be dismissed")
  return record
}

/**
 * A review that asks the network first. The answer may come from the wallet,
 * which can take as long as it likes, so it is not awaited under the lock:
 * every send of every tab needs that one. It is taken before, to refuse while
 * a wallet prompt is open, and again to write down the review, by when the
 * check or another tab may have found what became of the send instead.
 */
async function reviewChecked(id: string, acknowledged: boolean, check: (record: Operation) => Promise<EvmOutcome>,
  ready: (record: Operation) => boolean, close: (record: Operation, outcome: EvmOutcome, seenAt?: number) => void): Promise<void> {
  let record: Operation | undefined
  await whileNobodySends(() => {
    const asked = underReview(id, acknowledged)
    if (ready(asked)) record = asked
  })
  if (!record) return
  const seenAt = record.seenAt, outcome = await check(record)
  await whileNobodySends(() => {
    mergeStored()
    const now = operations.entries.find((r) => r.id === id)
    if (now && !undecided(now)) return
    close(underReview(id, acknowledged), outcome, seenAt)
  })
}

/**
 * The same review for a send whose hash is known, when no replacement can be
 * named. `check` asks the network first: a send it still has, or whose nonce
 * is still free, may land and stays held whatever the user ticks.
 */
export async function reviewDroppedOperation(id: string, acknowledged: boolean, check: (record: Operation) => Promise<EvmOutcome>): Promise<void> {
  return reviewChecked(id, acknowledged, check, (record) => {
    if (dismissed(record)) return false
    if (Math.floor(Date.now() / 1000) - sentAt(record) < DROPPED_REVIEW_DELAY_SECONDS) throw new Error('Too early. It may still land.')
    return true
  }, (record, outcome, seenAt) => {
    if (dismissed(record)) return
    if (needsLook(outcome)) throw new Error('Your wallet sent something else. Look at it first.')
    // Another tab may have seen it on the network while this one asked.
    if (!droppable(outcome) || record.seenAt !== seenAt || outcome === 'missing' && record.nonce !== undefined) {
      throw new Error(record.source === 'zenon' ? 'It may still land. Check again later.' : 'It may still land. Cancel it in your wallet first.')
    }
    record.droppedAt = Math.max(Math.floor(Date.now() / 1000), (record.seenAt ?? 0) + 1)
    persist()
  })
}

/**
 * Closes a send whose wallet put other details under its hash, or under the
 * one that took its place, once the user has looked at it. Mined, that
 * transaction has used up the wallet's request: what the page asked for never
 * became one and can't any more. So nothing has to be waited for, and the same
 * send may be made again, as after a cancel.
 */
export async function reviewAlteredOperation(id: string, acknowledged: boolean, check: (record: Operation) => Promise<EvmOutcome>): Promise<void> {
  return reviewChecked(id, acknowledged, check, () => true, (record, outcome) => {
    if (!needsLook(outcome)) throw new Error('Not confirmed yet. Check again later.')
    updateOperation(id, { state: 'replaced', alteredAt: Math.max(Math.floor(Date.now() / 1000), record.createdAt), ...(outcome === 'superseded' ? { replacedBy: record.holder } : {}) })
  })
}

export function beginOperation(intent: OperationIntent): Operation {
  if (operations.error) throw new Error(operations.error)
  try { mergeStored() } catch { operations.error = "Saved history can't be read. Sending is paused."; throw new Error(operations.error) }
  if (!validPayload(intent)) throw new Error('Send details invalid')
  if (unresolvedOperation(intent.source, intent.chainId, intent.account, intent)) throw new Error('An earlier send is unconfirmed. Check Activity first.')
  const entry: Operation = { ...intent, id: crypto.randomUUID(), state: 'awaiting-wallet', createdAt: Math.floor(Date.now() / 1000) }
  if (!valid(entry)) throw new Error('Send details invalid')
  operations.entries.push(entry)
  try { persist() } catch (err) { operations.entries.pop(); throw err }
  return entry
}

/** The network has a dismissed send after all, so it holds its account again. */
export function noteSeen(id: string) {
  const record = operations.entries.find((r) => r.id === id)
  if (!record || !dismissed(record)) return
  record.seenAt = Math.max(Math.floor(Date.now() / 1000), record.droppedAt!)
  try { persist() } catch { /* kept in memory; the journal's own error is shown */ }
}

/**
 * Another record of this journal is that very transaction. One the user closed
 * only names what used its nonce, which may be this one, sped up.
 */
export const heldByAnother = (operation: Operation, hash: string) => operations.entries.some((r) => r.id !== operation.id && r.source === operation.source &&
  r.chainId === operation.chainId && [r.hash, r.alteredAt === undefined ? r.replacedBy : undefined].some((h) => h?.toLowerCase() === hash.toLowerCase()))

/** A dropped transaction can't be looked up by its hash later, so its nonce is kept from when it could. */
export function noteNonce(id: string, nonce: unknown) {
  const record = operations.entries.find((r) => r.id === id)
  if (!record?.hash || record.source !== 'evm' || record.nonce !== undefined || terminal(record.state) || !validNonce(nonce)) return
  record.nonce = nonce
  try { persist() } catch { /* kept in memory; the journal's own error is shown */ }
}

/** What took a send's place, for the user to look at: the RPC that named it may not be able to later. */
export function noteHolder(id: string, hash: string) {
  const record = operations.entries.find((r) => r.id === id)
  if (!record?.hash || record.source !== 'evm' || terminal(record.state) || !validHash('evm', hash) || record.holder === hash.toLowerCase()) return
  record.holder = hash.toLowerCase()
  try { persist() } catch { /* kept in memory; the journal's own error is shown */ }
}

export function updateOperation(id: string, update: Pick<Operation, 'state'> & { hash?: string; reportedHashes?: string[]; replacedBy?: string; alteredAt?: number }) {
  const record = operations.entries.find((r) => r.id === id)
  if (!record) throw new Error('Send not found. Reload.')
  if (record.state === 'mismatch' && update.state !== 'mismatch') throw new Error('Mismatched wallet evidence requires independent review')
  if (terminal(record.state) && update.state !== record.state) throw new Error('Already resolved')
  if (['submitted', 'confirmed', 'reverted'].includes(update.state) && !update.hash && !record.hash) throw new Error('Paste the hash from your wallet')
  if (!validReplacement({ ...record, ...update })) throw new Error('Name the transaction that took its place')
  if (update.hash && (!validHash(record.source, update.hash) || record.hash && record.hash.toLowerCase() !== update.hash.toLowerCase())) throw new Error('That hash is for a different send')
  if (Object.hasOwn(update, 'reportedHashes') && record.reportedHashes && JSON.stringify(record.reportedHashes) !== JSON.stringify(update.reportedHashes)) throw new Error('Reported transaction evidence cannot be replaced')
  if (update.reportedHashes && (update.state !== 'mismatch' || !update.reportedHashes.length || update.reportedHashes.length > 8 || !update.reportedHashes.every((hash) => validHash(record.source, hash)))) throw new Error('Invalid reported transaction evidence')
  const reports = update.reportedHashes ?? record.reportedHashes
  if (update.hash && reports && (reports.length !== 1 || reports[0].toLowerCase() !== update.hash.toLowerCase())) throw new Error('Conflicting reported hashes require independent review')
  if (update.hash && !record.hash) record.sentAt = Math.max(Math.floor(Date.now() / 1000), record.createdAt)
  Object.assign(record, update, update.hash ? { hash: update.hash.toLowerCase() } : {}, update.replacedBy ? { replacedBy: update.replacedBy.toLowerCase() } : {})
  try { persist() } catch { /* retain exact result in memory and stop subsequent writes */ }
}

async function ownedSubmission(intent: OperationIntent, beforeSend: () => void, send: (operationId: string) => Promise<string>): Promise<{ hash: string; operationId: string }> {
  beforeSend()
  const operation = beginOperation(intent)
  let invoked = false
  try {
    beforeSend()
    invoked = true
    const hash = await send(operation.id)
    if (!validHash(intent.source, hash)) throw new Error('Wallet response did not contain a valid transaction hash')
    updateOperation(operation.id, { state: 'submitted', hash })
    return { hash: hash.toLowerCase(), operationId: operation.id }
  } catch (error) {
    const failure = publicationFailure(error)
    const reports = [...new Set(failure.reportedHashes.filter((hash) => validHash(intent.source, hash)).map((hash) => hash.toLowerCase()))]
    const rejected = !invoked || error instanceof NotSubmittedError || [4001, 4100, 4200].includes(failure.code ?? 0)
    updateOperation(operation.id, {
      state: failure.hasReportedHash ? 'mismatch' : rejected ? 'rejected' : 'unknown',
      ...(reports.length === 1 ? { hash: reports[0] } : {}),
      ...(reports.length ? { reportedHashes: reports } : {}),
    })
    throw error
  }
}

export async function journalSubmission(intent: OperationIntent, beforeSend: () => void, send: (operationId: string) => Promise<string>): Promise<{ hash: string; operationId: string }> {
  // Secure-context Web Locks serialize wallet invocation across tabs. Durable
  // records still block replacements after a tab closes and releases its lock.
  if (typeof window === 'undefined') return ownedSubmission(intent, beforeSend, send)
  if (!navigator.locks) throw new NotSubmittedError("This browser can't sign. Use HTTPS or another browser.")
  return navigator.locks.request('bridge.publication-journal', { ifAvailable: true }, async (lock) => {
    if (!lock) throw new NotSubmittedError('Another tab is sending. Wait for it.')
    return ownedSubmission(intent, beforeSend, send)
  })
}

if (typeof window !== 'undefined') window.addEventListener?.('storage', (event) => {
  if (event.key !== KEY) return
  try { mergeStored() } catch { operations.error = 'History changed in another tab. Reload.' }
})

export function operationForHash(source: OperationIntent['source'], chainId: number, hash: string) {
  return operations.entries.find((r) => r.source === source && r.chainId === chainId && r.hash?.toLowerCase() === hash.toLowerCase())
}
