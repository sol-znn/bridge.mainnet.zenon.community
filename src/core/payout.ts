// What the EVM bridge can hand out. `redeem` in bridge.sol mints a token the
// bridge owns, and pays any other from the contract's own balance. A wrap
// larger than that balance is still accepted on Zenon, signed and recorded:
// only its last step fails, when the tokens have long left the sender.

import { wrapReceive } from './fees.ts'
import { formatUnits } from './format.ts'

export interface PayoutRoute {
  pair: { minAmount: bigint; feePercentage: number }
  evm: { symbol: string; decimals: number } | null
  /** What the EVM bridge holds of a token it does not mint; null when it mints it. */
  reserve: bigint | null
}

export const canPay = (r: Pick<PayoutRoute, 'reserve'>, amount: bigint) => r.reserve === null || r.reserve >= amount

/**
 * Why a wrap that delivers `amount` could not be paid out, or '' when it
 * could. Without an amount it answers for the smallest wrap the route takes,
 * which is whether the direction is open at all.
 */
export function payoutBlocker(r: PayoutRoute, amount = 0n): string {
  const least = wrapReceive(r.pair.minAmount, r.pair.feePercentage)
  const due = amount > least ? amount : least
  if (canPay(r, due > 0n ? due : 1n)) return ''
  const held = formatUnits(r.reserve ?? 0n, r.evm?.decimals ?? 8)
  return `Bridge holds ${held === '0' ? 'no' : `only ${held}`} ${r.evm?.symbol ?? 'tokens'}`
}
