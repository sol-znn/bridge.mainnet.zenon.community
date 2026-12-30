import { describe, expect, it } from 'vitest'
import { spread, timeAt } from '../../src/core/momentums.ts'
import { assessHealth, SELECTOR } from '../../src/core/orchestrators.ts'

describe('the time of a momentum', () => {
  const read = new Map([[100, 1_000], [200, 2_600], [300, 5_000]])
  it('is what was read, or in line between two that were', () => {
    expect(timeAt(200, read, 10)).toBe(2_600)
    expect(timeAt(150, read, 10)).toBe(1_800)
    expect(timeAt(250, read, 10)).toBe(3_800)
  })
  it('goes at the given pace past the ends and is no number with nothing read', () => {
    expect(timeAt(90, read, 12)).toBe(880)
    expect(timeAt(310, read, 12)).toBe(5_120)
    expect(timeAt(1, new Map(), 12)).toBeNaN()
  })
  it('spreads a bounded number of reads over a long history, both ends included', () => {
    expect(spread([5, 1, 3, 3], 10)).toEqual([1, 3, 5])
    const heights = Array.from({ length: 5_000 }, (_, i) => i * 7), chosen = spread(heights, 100)
    expect(chosen).toHaveLength(100); expect(chosen[0]).toBe(0); expect(chosen.at(-1)).toBe(4_999 * 7)
    expect(spread(heights, 0)).toEqual([]); expect(spread(heights, 1)).toEqual([0])
  })
})

describe('how long a request has waited', () => {
  // Mainnet on 2026-12-22: a wrap made at height 14,111,000 on 2026-09-04
  // 00:01 UTC. The contract says 10 seconds per momentum; the chain ran slower.
  const now = Date.parse('2026-12-22T11:27:00Z') / 1000, created = Date.parse('2026-09-04T00:01:00Z') / 1000
  const wrap = { id: 'a', creationMomentumHeight: 14_881_376 - 770_400, confirmationsToFinality: 0, amount: '1', symbol: 'QSR', decimals: 8, chainId: 1 }
  const inputs = { now, frontierHeight: 14_881_376, momentumSeconds: 10, halted: false, allowKeyGen: false, blocks: [], pillarsByProducer: {} }
  it('is counted from when its momentum was, not from the height', () => {
    expect(assessHealth({ ...inputs, unsigned: [wrap] }).message).toContain('89 days')
    const h = assessHealth({ ...inputs, unsigned: [{ ...wrap, createdAt: created }] })
    expect(h.message).toContain('109 days'); expect(h.oldestWaitSeconds).toBe(now - created)
  })
  it('calls the bridge stalled six real hours after a request, not eight', () => {
    // 6 h 10 min on a chain running at 14 seconds per momentum.
    const age = 6 * 3600 + 600, late = { ...wrap, creationMomentumHeight: inputs.frontierHeight - Math.round(age / 14) }
    const blocks = [{ address: 'z1a', selector: SELECTOR.updateWrapRequest, momentumHeight: 1, momentumTimestamp: now - age - 60 }]
    expect(assessHealth({ ...inputs, blocks, unsigned: [late] }).state).toBe('delayed')
    expect(assessHealth({ ...inputs, blocks, unsigned: [{ ...late, createdAt: now - age }] }).state).toBe('down')
  })
})
