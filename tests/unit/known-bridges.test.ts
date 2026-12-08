import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { getAddress } from 'viem'
import { KNOWN_EVM_BRIDGES, UNKNOWN_BRIDGE, bridgeContractProblem } from '../../src/config.ts'

describe('known EVM bridge deployments', () => {
  it('accepts the known contract in any letter case and refuses any other on its chain', () => {
    expect(bridgeContractProblem(1, '0xa98706106f7710d743186031be2245f33acea106')).toBe('')
    expect(bridgeContractProblem(56, '0x7293E3FF2F1B5A1E1222A427166E8E83605BECCF')).toBe('')
    expect(bridgeContractProblem(1, '0x7293e3ff2f1b5a1e1222a427166e8e83605beccf')).toBe(UNKNOWN_BRIDGE)
    expect(bridgeContractProblem(56, '0xa98706106f7710d743186031be2245f33acea106')).toBe(UNKNOWN_BRIDGE)
    expect(bridgeContractProblem(1, '0x' + '34'.repeat(20))).toBe(UNKNOWN_BRIDGE)
  })

  it('leaves chains without a recorded deployment to the other route checks', () => {
    expect(bridgeContractProblem(31337, '0x' + '34'.repeat(20))).toBe('')
    expect(bridgeContractProblem(11155111, '0x' + '34'.repeat(20))).toBe('')
  })

  it('holds checksummed addresses that match the deployments read from mainnet', () => {
    const notes = readFileSync(new URL('../../docs/FUNCTIONALITY.md', import.meta.url), 'utf8').toLowerCase()
    for (const address of Object.values(KNOWN_EVM_BRIDGES)) {
      expect(getAddress(address)).toBe(address)
      expect(notes).toContain(address.toLowerCase())
    }
  })
})
