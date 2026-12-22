// Unwraps the EVM bridges logged that Zenon has not registered. Until an
// orchestrator registers one, Zenon knows nothing of it: only the EVM side
// shows that a transfer waits. Each health read looks at the blocks since the
// last one and asks Zenon again about what it still had no answer for.
//
// The look back is bounded, and shorter where the RPC keeps less: the public
// ones serve logs for the last 10,000 blocks only. How far it reached is
// reported with the result, because "none found" says nothing about the rest.

import { getAbiItem, type PublicClient } from 'viem'
import { node } from './zenon.ts'
import { walletForReads } from './evm.ts'
import { readClient } from '../evm/client.ts'
import { bridgeAbi } from '../evm/abi.ts'
import { mapLimit } from '../core/paging.ts'
import { SEPARATOR } from '../core/referral.ts'
import { isUserAddress } from '../znn/primitives.ts'
import type { NetworkInfo, ZenonApi } from '../znn/api.ts'

/** Blocks per read, just under what the public RPCs keep and most allow. */
const SPAN = 9_900n
/** Reads back from the head, as far as the RPC goes along: about a week on Ethereum. */
const READS = 5
/** Health does not wait longer than this for an EVM RPC. A look still running counts next time. */
const PATIENCE_MS = 8_000
/** A look that takes longer has failed: a wallet can leave a request without an answer. */
const LOOK_MS = 15_000
/** For how long a look that succeeded still says that a chain is checked. */
const CURRENT_MS = 180_000
/** Oldest first; a health read asks Zenon about no more than this. */
const MOST = 100

export interface FoundUnwrap {
  chainId: number
  hash: string
  logIndex: number
  /** The EVM token that was given up. */
  token: string
  amount: bigint
  /** Unix time of its EVM block. */
  at: number
}

interface Watch {
  /** The wallet's RPC may reach further back than the public one. */
  viaWallet: boolean
  /** A wallet that refused, or did not answer: the public RPC is asked in its place. */
  refused: object | null
  /** Last block read, the time of the first, and when that was. */
  to: bigint
  since: number
  readAt: number
  /** Every unwrap seen. Kept after its block leaves the look back. */
  found: Map<string, FoundUnwrap>
  running: Promise<void> | null
}
const watches = new Map<string, Watch>()
/** What each node said it has. One node's word is not another's. */
const registered = new Set<string>()
const unwrapped = getAbiItem({ abi: bridgeAbi, name: 'Unwrapped' })

/**
 * What the orchestrators would register: a user address that receives it, and
 * a token Zenon redeems. They skip every other log, so it is not waiting.
 */
const expected = (n: NetworkInfo, to: string, token: string) =>
  isUserAddress(to.split(SEPARATOR)[0]) && n.tokenPairs.some((p) => p.redeemable && p.tokenAddress.toLowerCase() === token.toLowerCase())

async function readLogs(c: PublicClient, n: NetworkInfo, fromBlock: bigint, toBlock: bigint): Promise<FoundUnwrap[]> {
  const logs = await c.getLogs({ address: n.contractAddress as `0x${string}`, event: unwrapped, fromBlock, toBlock, strict: true })
  return mapLimit(logs.filter((l) => expected(n, l.args.to, l.args.token)), async (l) => ({
    chainId: n.chainId, hash: l.transactionHash, logIndex: l.logIndex, token: l.args.token, amount: l.args.amount,
    at: Number(l.blockTimestamp ?? (await c.getBlock({ blockNumber: l.blockNumber })).timestamp),
  }))
}

/** Reads on from where the last look ended, or a new look back. Changes nothing by itself. */
async function look(c: PublicClient, n: NetworkInfo, confirmations: number, w: Watch, anew: boolean): Promise<Pick<Watch, 'to' | 'since'> & { found: FoundUnwrap[] }> {
  const sameChain = async () => { if (await c.getChainId() !== n.chainId) throw new Error('RPC chain mismatch') }
  await sameChain()
  const head = await c.getBlockNumber({ cacheTime: 0 }), to = head - BigInt(confirmations)
  const found: FoundUnwrap[] = []
  let since = w.since
  // The page may have slept past the look back, or the chain been started over.
  if (!anew && w.to && w.to <= head && w.to >= head - SPAN) {
    if (to > w.to) found.push(...await readLogs(c, n, w.to + 1n, to))
  } else {
    let from = head > SPAN ? head - SPAN : 0n
    if (to >= from) found.push(...await readLogs(c, n, from, to))
    for (let i = 1; i < READS && from > 0n; i++) {
      const next = from > SPAN ? from - SPAN : 0n
      try { found.push(...await readLogs(c, n, next, from - 1n)) } catch { break /* as far back as this RPC goes */ }
      from = next
    }
    since = Number((await c.getBlock({ blockNumber: from })).timestamp)
  }
  // A wallet can change networks between two reads, and heights differ widely.
  await sameChain()
  return { to: to > 0n ? to : 0n, since, found }
}

function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('RPC did not answer')), ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

const keyOf = (u: FoundUnwrap) => `${u.chainId}:${u.hash}:${u.logIndex}`

function watchOf(n: NetworkInfo): Watch {
  const key = `${node.chainId}:${n.chainId}:${n.contractAddress.toLowerCase()}`
  let w = watches.get(key)
  if (!w) watches.set(key, (w = { viaWallet: false, refused: null, to: 0n, since: 0, readAt: 0, found: new Map(), running: null }))
  return w
}

function lookAgain(w: Watch, n: NetworkInfo, confirmations: number): Promise<void> {
  const wallet = walletForReads(), own = wallet?.chainId === n.chainId && wallet.provider !== w.refused ? wallet : null
  w.running ??= (async () => {
    // The wallet's own RPC first, the public one when that refuses.
    for (const reader of own ? [own, null] : [null]) {
      try {
        const seen = await inTime(look(readClient(n.chainId, reader), n, confirmations, w, !!reader && !w.viaWallet), LOOK_MS)
        for (const u of seen.found) w.found.set(keyOf(u), u)
        Object.assign(w, { to: seen.to, since: seen.since, readAt: Date.now(), viaWallet: w.viaWallet || !!reader })
        return
      } catch { if (reader) w.refused = reader.provider }
    }
  })().finally(() => { w.running = null })
  return w.running
}

/**
 * Unwraps past their EVM finality that Zenon does not have, oldest first, and
 * how far back each chain was read: null where it could not be. A chain whose
 * finality is unknown is not read, and what was seen on it before still counts.
 */
export async function unregisteredUnwraps(a: ZenonApi, chains: Array<{ network: NetworkInfo; confirmations: number }>): Promise<{ waiting: FoundUnwrap[]; since: Record<number, number | null> }> {
  const url = node.url, watched = chains.map(({ network, confirmations }) => ({ network, confirmations, w: watchOf(network) }))
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([Promise.all(watched.map(({ network, confirmations, w }) => confirmations > 0 ? lookAgain(w, network, confirmations) : undefined)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, PATIENCE_MS) })])
  clearTimeout(timer)
  const known = (u: FoundUnwrap) => registered.has(`${url} ${keyOf(u)}`)
  const open = watched.flatMap(({ w }) => [...w.found.values()]).filter((u) => !known(u)).sort((x, y) => x.at - y.at).slice(0, MOST)
  await mapLimit(open, async (u) => { if (await a.unwrapByHashAndLog(u.hash, u.logIndex)) registered.add(`${url} ${keyOf(u)}`) })
  return {
    waiting: open.filter((u) => !known(u)),
    since: Object.fromEntries(watched.map(({ network, w }) => [network.chainId, w.readAt && Date.now() - w.readAt < CURRENT_MS ? w.since : null])),
  }
}
