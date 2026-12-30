import type { BridgeInfo } from '../znn/api.ts'

/**
 * Momentums until Zenon's bridge contract takes calls again after a halt: it
 * goes on refusing them for a set time (go-zenon, CheckBridgeHalted). 0 when it
 * is not waiting for that, or while the node's height is unknown.
 */
export function momentumsToOpen(info: Pick<BridgeInfo, 'halted' | 'unhaltedAt' | 'unhaltDurationInMomentums'> | null, height: number): number {
  return info && !info.halted && height ? Math.max(0, info.unhaltedAt + info.unhaltDurationInMomentums + 1 - height) || 0 : 0
}
