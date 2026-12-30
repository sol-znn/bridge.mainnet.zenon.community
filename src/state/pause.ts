// The time in which Zenon's bridge contract refuses what the page would send it.

import { momentumsToOpen } from '../core/halt.ts'
import { bridge } from './bridge.ts'
import { node } from './zenon.ts'

/** Halted no longer, and not open yet. */
export const reopening = () => momentumsToOpen(bridge.info, node.height) > 0
/** Seconds of that left, at the pace the chain runs. */
export const reopensIn = () => momentumsToOpen(bridge.info, node.height) * Math.max(node.rate, bridge.orch?.estimatedMomentumTime || 10)
/** Every call comes back refused, a redeem as well. */
export const zenonRefuses = () => !!bridge.info?.halted || reopening()
