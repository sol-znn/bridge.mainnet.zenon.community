// The times of momentums the node names by height only. They never change, so
// each is read once for as long as the page stays on the same chain and node.
import { node } from './zenon.ts'
import { mapLimit } from '../core/paging.ts'
import { spread, timeAt } from '../core/momentums.ts'
import type { ZenonApi } from '../znn/api.ts'

/** A long history has more requests than are worth a read each; the rest fall between two of these. */
const MOST = 100
let owner = ''
let times = new Map<number, number>()

/** Reads when `heights` were and returns the time of any height. A failed read leaves an estimate, not an error. */
export async function momentumTimes(a: ZenonApi, heights: readonly number[], pace: number): Promise<(height: number) => number> {
  const chainId = node.chainId, key = `${node.url} ${chainId}`
  if (key !== owner) { owner = key; times = new Map() }
  const read = times
  const unread = heights.filter((h) => !read.has(h))
  await mapLimit(spread(unread, Math.max(0, MOST - (new Set(heights).size - new Set(unread).size))), async (height) => {
    try {
      const m = await a.momentumAt(height)
      if (m && m.height === height && m.chainIdentifier === chainId) read.set(height, m.timestamp)
    } catch { /* worked out from its neighbours */ }
  }, 8)
  const known = new Map(read), now = Date.now() / 1000
  if (node.height && node.timestamp) known.set(node.height, node.timestamp)
  // With nothing at all to go by, a request is as new as it can be.
  return (height) => timeAt(height, known, pace) || now
}
