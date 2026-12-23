// The message the orchestrators sign for a wrap, byte for byte as go-zenon
// builds and checks it (vm/embedded/implementation/bridge.go,
// GetWrapTokenRequestMessage) and as the HyperCore EVM bridge rebuilds it in
// `redeem`:
//
//   keccak(abi.encode(uint256 class, uint256 chainId, address bridge,
//                     uint256 id, address to, address token,
//                     uint256 amount - fee))
//
// then the Ethereum signed-message prefix, then keccak again.

import { encodeAbiParameters, hashMessage, keccak256, type Hex } from 'viem'
import { publicKeyToAddress } from 'viem/accounts'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { fromBase64, fromHex, toHex } from '../znn/primitives.ts'
import { evmSignature } from './status.ts'

export interface SignedWrap {
  networkClass: number
  chainId: number
  bridge: `0x${string}`
  id: string
  to: `0x${string}`
  token: `0x${string}`
  amountMinusFee: bigint
}

export function wrapMessage(o: SignedWrap): Hex {
  const packed = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
    [BigInt(o.networkClass), BigInt(o.chainId), o.bridge, BigInt('0x' + o.id.replace(/^0x/, '')), o.to, o.token, o.amountMinusFee],
  )
  return hashMessage({ raw: keccak256(packed) })
}

/** The EVM address of the bridge's key as Zenon holds it (uncompressed, base64), in lower case; '' for anything else. */
export function keyAddress(base64: string): string {
  try {
    const raw = fromBase64(base64)
    return raw.length === 65 ? publicKeyToAddress(`0x${toHex(raw)}`).toLowerCase() : ''
  } catch {
    return ''
  }
}

/**
 * The EVM address whose key signed the wrap, in lower case, or '' for bytes
 * the bridge would refuse as a signature. `redeem` compares it with the key
 * the bridge holds at that moment, not with the one it held when it signed.
 */
export function wrapSigner(o: SignedWrap, signature: string): string {
  try {
    const raw = fromHex(evmSignature(signature))
    const rs = secp256k1.Signature.fromBytes(raw.subarray(0, 64), 'compact'), parity = raw[64] - 27
    // OpenZeppelin's ECDSA takes v 27 or 28 and the lower half of s only.
    if (parity > 1 || rs.hasHighS()) return ''
    return publicKeyToAddress(`0x${rs.addRecoveryBit(parity).recoverPublicKey(fromHex(wrapMessage(o))).toHex(false)}`).toLowerCase()
  } catch {
    return ''
  }
}
