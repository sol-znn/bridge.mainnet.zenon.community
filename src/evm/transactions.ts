import { encodeFunctionData, type Abi, type PublicClient } from 'viem'
import { journalSubmission, noteNonce, operationForHash, updateOperation } from '../state/operations.ts'

export function transactionPayload(contract: `0x${string}`, abi: Abi, functionName: string, args: readonly unknown[], value = 0n): string {
  return JSON.stringify({ to: contract.toLowerCase(), data: encodeFunctionData({ abi, functionName, args }).toLowerCase(), value: value.toString() })
}

export async function submitTransaction(intent: { chainId: number; account: string; kind: string; payload: string }, guard: () => void, send: () => Promise<`0x${string}`>): Promise<`0x${string}`> {
  const result = await journalSubmission({ ...intent, source: 'evm' }, guard, send)
  return result.hash as `0x${string}`
}

/**
 * The receipt this call ended with. A wallet can replace a pending transaction:
 * sped up, the same call lands under another hash and that receipt is returned;
 * cancelled, the send is over and its account is free again.
 */
export async function successfulReceipt(reader: PublicClient, chainId: number, hash: `0x${string}`, confirmations = 2) {
  const { learnNonce, reconcileEvm, reconcileReplacement } = await import('../state/reconcile.ts')
  const operation = operationForHash('evm', chainId, hash)
  try {
    if (await reader.getChainId() !== chainId) throw new Error('Receipt reader is on a different network')
    if (operation) void learnNonce(reader, operation)
    const receipt = await reader.waitForTransactionReceipt({ hash, confirmations: Math.max(1, confirmations),
      onReplaced: ({ replacedTransaction: t }) => { if (operation && t.from.toLowerCase() === operation.account.toLowerCase()) noteNonce(operation.id, t.nonce) } })
    if (!operation) throw new Error('Original transaction intent is missing')
    const replaced = receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    const check = () => replaced ? reconcileReplacement(reader, operation, receipt.transactionHash, () => true, confirmations) : reconcileEvm(reader, operation, hash, () => true, confirmations)
    let outcome = await check()
    // A replacement has to lie deeper than the wait went where blocks are fast.
    for (let tries = 0; replaced && outcome === 'pending' && tries < 10; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 3000))
      outcome = await check()
    }
    if (outcome === 'altered' || outcome === 'superseded') throw new Error('Your wallet changed the details. Check Activity.')
    if (outcome !== 'resolved') throw new Error('Original receipt is not yet confirmed on the canonical chain')
    if (operation.state === 'replaced') throw new Error('Cancelled or replaced in your wallet')
    if (receipt.status !== 'success' || operation.state !== 'confirmed') {
      throw new Error('Transaction reverted. The original hash has been retained.')
    }
    return receipt
  } catch (err) {
    if (operation && operation.state === 'submitted') updateOperation(operation.id, { state: 'unknown' })
    throw err
  }
}
