// When a momentum was. A request names the height it was made at, not the
// time, and height times the contract's 10 second target is far off: the chain
// runs slower than its target, by an amount that changes. So times are read,
// and only heights between two that were read are worked out.

/** Unix time of a height: as read, or in line with the nearest read ones. `pace` is seconds per momentum past the ends. */
export function timeAt(height: number, read: ReadonlyMap<number, number>, pace: number): number {
  const exact = read.get(height)
  if (exact !== undefined) return exact
  let below: number | undefined, above: number | undefined
  for (const h of read.keys()) {
    if (h < height) below = below === undefined ? h : Math.max(below, h)
    else above = above === undefined ? h : Math.min(above, h)
  }
  if (above === undefined) return below === undefined ? Number.NaN : read.get(below)! + (height - below) * pace
  if (below === undefined) return read.get(above)! - (above - height) * pace
  const from = read.get(below)!
  return from + (read.get(above)! - from) * ((height - below) / (above - below))
}

/** At most `most` of the heights, evenly spread, the oldest and the newest among them. */
export function spread(heights: readonly number[], most: number): number[] {
  const sorted = [...new Set(heights)].sort((a, b) => a - b)
  if (sorted.length <= most) return sorted
  if (most < 2) return sorted.slice(0, Math.max(0, most))
  return Array.from({ length: most }, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (most - 1))])
}
