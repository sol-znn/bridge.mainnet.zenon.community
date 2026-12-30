// The form around reads that fail and nodes that reconnect: what was chosen and typed stays together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { publicKeyToAddress } from 'viem/accounts'
import { formatAddress, toBase64, toHex } from '../../src/znn/primitives.ts'
import { openView } from './view.ts'

const mock = vi.hoisted(() => ({ read: (_q: any): any => null }))
vi.mock('../../src/evm/client.ts', () => ({ writeClient: () => ({}), readClient: (chainId: number) => ({
  getChainId: async () => chainId, getBlockNumber: async () => 100n, getGasPrice: async () => 1n, getBalance: async () => 10n ** 20n,
  readContract: async (q: any) => mock.read({ ...q, chainId }) }) }))
const ZNN = 'zts1znnxxxxxxxxxxxxx9z4ulx', QSR = 'zts1qsrxxxxxxxxxxxxxmrhjll'
const wznn = '0x' + '11'.repeat(20), wqsr = '0x' + '22'.repeat(20), contract = '0xa98706106f7710d743186031be2245f33acea106', bnbContract = '0x7293e3ff2f1b5a1e1222a427166e8e83605beccf', account = `0x${'56'.repeat(20)}` as const
const zAccount = formatAddress(Uint8Array.from([0, ...Array(19).fill(7)]))
const pub = secp256k1.getPublicKey(Uint8Array.from([...Array(31).fill(0), 1]), false)
const tss = publicKeyToAddress(('0x' + toHex(pub)) as `0x${string}`)
const pair = (tokenStandard: string, tokenAddress: string, open = {}) => ({ tokenStandard, tokenAddress, bridgeable: true, redeemable: true, owned: true, feePercentage: 300, redeemDelay: 90, minAmount: 1n, metadata: '{}', ...open })
let networks: any[], failing: (q: any) => boolean, open: Awaited<ReturnType<typeof openView>> | undefined
const node = () => ({
  bridgeInfo: async () => ({ halted: false, allowKeyGen: false, metadata: '{}', compressedTssECDSAPubKey: 'key', decompressedTssECDSAPubKey: toBase64(pub) }),
  orchestratorInfo: async () => ({ estimatedMomentumTime: 10, confirmationsToFinality: 90 }), networks: async () => networks,
  token: async (zts: string) => ({ name: zts, symbol: zts === ZNN ? 'ZNN' : 'QSR', tokenStandard: zts, decimals: 8 }),
  unsignedWraps: async () => ({ count: 0, list: [] }), pillarsByProducer: async () => ({}), wrapsTo: async () => ({ count: 0, list: [] }), unwrapsTo: async () => ({ count: 0, list: [] }),
  bridgeBlocks: async () => [{ address: zAccount, selector: 'd4bb11c0', momentumHeight: 99, momentumTimestamp: Date.now() / 1000 }],
  balances: async () => ({ [ZNN]: 10n ** 12n, [QSR]: 10n ** 12n }), plasma: async () => ({ currentPlasma: 1e6, maxPlasma: 1e6, qsrAmount: 0n }),
})
beforeEach(() => {
  vi.resetModules()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  vi.stubGlobal('location', { protocol: 'https:', origin: 'https://fixture.invalid', hash: '' })
  vi.stubGlobal('fetch', async () => { throw new Error('offline') })
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} })
  networks = [1, 56].map((chainId) => ({ networkClass: 2, chainId, name: chainId === 1 ? 'Ethereum' : 'BNB Chain', contractAddress: chainId === 1 ? contract : bnbContract, metadata: '{}', tokenPairs: [pair(ZNN, wznn), pair(QSR, wqsr)] }))
  failing = () => false
  mock.read = (q) => {
    if (failing(q)) throw new Error('busy')
    return ({ symbol: q.address === wqsr ? 'wQSR' : 'wZNN', name: 'Wrapped', decimals: 8, tokensInfo: [1n, 90n, true, true, true], isHalted: false, tss, balanceOf: 10n ** 12n, allowance: 10n ** 12n } as any)[q.functionName] ?? 12n
  }
})
afterEach(() => { open?.close(); open = undefined; vi.unstubAllGlobals() })

async function form() {
  const zenon = await import('../../src/state/zenon.ts'), bridge = await import('../../src/state/bridge.ts'), { evm } = await import('../../src/state/evm.ts')
  const connect = () => Object.assign(zenon.node, { url: 'wss://a', chainId: 1, conn: 'open', timestamp: Math.floor(Date.now() / 1000), height: 100 })
  zenon.api.value = node() as any; connect()
  Object.assign(zenon.syrius, { address: zAccount, chainId: 1, present: true }); Object.assign(evm, { account, chainId: 1, selected: { info: { uuid: 'a' }, provider: {} } })
  const read = async () => { connect(); await bridge.loadBridge(); await bridge.loadHealth(); await open?.settle() }
  await read()
  open = await openView((await import('../../src/views/BridgeView.vue')).default); await open.settle()
  const { state, settle } = open
  const pick = async (list: string, symbol: string) => { state.pick(state[list].find((o: any) => o.symbol === symbol)); await settle() }
  const type = async (value: string) => { state.amountText = value; await settle() }
  const shows = () => [state.srcSymbol, state.srcNet, state.dstSymbol, state.dstNet, state.amountText, state.actionLabel]
  return { state, settle, pick, type, shows, read, ...bridge, evm }
}
const ofQsr = (q: any) => q.functionName === 'tokensInfo' && q.args[0] === wqsr

describe('the chosen route', () => {
  it('waits out a failed read with the amount that was typed for it', async () => {
    const x = await form(); await x.pick('zenonSources', 'QSR'); await x.type('100')
    expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum', '100', 'Bridge QSR to Ethereum'])
    failing = ofQsr; await x.read()
    expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum', '100', 'Route unavailable']); expect(x.state.actionable).toBe(false)
    failing = () => false; await x.read()
    expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum', '100', 'Bridge QSR to Ethereum']); expect(x.state.actionable).toBe(true)
  })
  it('keeps its name and units when even its token could not be read', async () => {
    const x = await form(); await x.pick('unwrapSources', 'wQSR'); await x.type('1.5')
    failing = (q) => q.address === wqsr; await x.read()
    expect(x.shows()).toEqual(['wQSR', 'Ethereum', 'QSR', 'Zenon', '1.5', 'Route unavailable']); expect(x.state.amount).toBe(150_000_000n)
  })
  it('waits for a node that reconnects, on the chain that was chosen', async () => {
    const x = await form(); x.evm.chainId = 56
    const bnb = x.bridge.routes.find((r) => r.chainId === 56 && r.pair.tokenStandard === QSR); x.state.setBridge('wrap', bnb); await x.settle(); await x.type('100')
    x.invalidateBridge(); await x.settle()
    expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'BNB Chain', '100', 'Loading'])
    await x.read(); expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'BNB Chain', '100', 'Bridge QSR to BNB Chain'])
  })
  it('is held by a typed amount alone, also for the first route the form came up with', async () => {
    const x = await form(); await x.type('5'); expect(x.state.srcSymbol).toBe('ZNN')
    failing = (q) => q.functionName === 'tokensInfo' && q.args[0] === wznn; await x.read()
    expect(x.shows().slice(0, 1)).toEqual(['ZNN']); expect(x.shows().slice(4)).toEqual(['5', 'Route unavailable'])
  })
  it('is the first open one while nothing was chosen or typed', async () => {
    const x = await form(); failing = (q) => q.functionName === 'tokensInfo' && q.args[0] === wznn; await x.read()
    expect(x.shows()).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum', '', 'Enter an amount'])
  })
  it('drops the amount when the node lists other routes, such as a test network\'s', async () => {
    const x = await form(); await x.pick('zenonSources', 'QSR'); await x.type('100')
    networks = [{ networkClass: 2, chainId: 11155111, name: 'Sepolia', contractAddress: contract, metadata: '{}', tokenPairs: [pair(ZNN, wznn)] }]
    await x.read(); expect(x.shows()).toEqual(['ZNN', 'Zenon', 'wZNN', 'Chain 11155111', '', 'Enter an amount'])
  })
  it('says so when it is closed one way, and turns around with the token', async () => {
    networks[0].tokenPairs[1] = pair(QSR, wqsr, { redeemable: false })
    const x = await form(); await x.pick('zenonSources', 'QSR'); x.state.flip(); await x.settle()
    expect(x.shows()).toEqual(['wQSR', 'Ethereum', 'QSR', 'Zenon', '', 'Route unavailable'])
    x.state.flip(); await x.settle(); expect(x.shows().slice(0, 4)).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum'])
  })
  it('turns to the first open one when only an amount held it', async () => {
    networks[0].tokenPairs[0] = pair(ZNN, wznn, { redeemable: false })
    const x = await form(); await x.type('5'); x.state.flip(); await x.settle(); expect(x.shows().slice(0, 5)).toEqual(['wQSR', 'Ethereum', 'QSR', 'Zenon', ''])
  })
})

describe('a form opened from another view', () => {
  async function prefilled(dir: 'wrap' | 'unwrap' = 'unwrap') {
    const { bridgePrefill } = await import('../../src/state/router.ts'); bridgePrefill.value = { dir, chainId: 1, zts: ZNN }
    return form()
  }
  const sends = (x: Awaited<ReturnType<typeof form>>) => { const s = x.state.snapshot(); return [s.r.zts.symbol, s.r.chainId] }
  it('shows that route and holds it', async () => {
    const x = await prefilled(); expect(x.shows().slice(0, 4)).toEqual(['wZNN', 'Ethereum', 'ZNN', 'Zenon'])
    failing = (q) => q.functionName === 'tokensInfo' && q.args[0] === wznn; await x.read(); expect(x.shows().slice(0, 1)).toEqual(['wZNN'])
  })
  it.each([['QSR', 1, 'Ethereum'], ['ZNN', 56, 'BNB Chain'], ['QSR', 56, 'BNB Chain']])('is the user\'s from then on: %s to chain %i through a reconnect', async (symbol, chainId, name) => {
    const x = await prefilled(), zts = symbol === 'QSR' ? QSR : ZNN
    x.state.setBridge('wrap', x.bridge.routes.find((r) => r.chainId === chainId && r.pair.tokenStandard === zts)); await x.settle(); await x.type('100')
    const before = x.shows(); expect(before).toEqual([symbol, 'Zenon', 'w' + symbol, name, '100', `Bridge ${symbol} to ${name}`]); expect(sends(x)).toEqual([symbol, chainId])
    x.invalidateBridge(); await x.settle(); await x.read(); expect(x.shows()).toEqual(before); expect(sends(x)).toEqual([symbol, chainId])
    x.state.setMode('swap'); await x.settle(); x.invalidateBridge(); await x.settle(); await x.read(); x.state.setMode('bridge'); await x.settle(); await x.type('100')
    expect(x.shows()).toEqual(before); expect(sends(x)).toEqual([symbol, chainId])
  })
  it('comes back from another network with a route and chain that agree', async () => {
    const x = await prefilled('wrap'), main = networks
    networks = [{ networkClass: 2, chainId: 11155111, name: 'Sepolia', contractAddress: contract, metadata: '{}', tokenPairs: [pair(ZNN, wznn)] }]; await x.read()
    networks = main; await x.read(); await x.type('3'); expect(x.shows()).toEqual(['ZNN', 'Zenon', 'wZNN', 'Ethereum', '3', 'Bridge ZNN to Ethereum']); expect(sends(x)).toEqual(['ZNN', 1])
  })
})

describe('the receive box', () => {
  const typed = async (x: Awaited<ReturnType<typeof form>>, value: string) => { x.state.onReceiveInput({ target: { value } }); await x.settle() }
  it('goes on working out the amount while the route is away, and again when it is back', async () => {
    const x = await form(); await x.pick('zenonSources', 'QSR'); await x.type('100'); failing = ofQsr; await x.read()
    x.state.onReceiveFocus(); await typed(x, '50'); expect(x.state.amountText).toBe('51.54639175')
    networks[0].tokenPairs[1] = pair(QSR, wqsr, { feePercentage: 1000 }); failing = () => false; await x.read()
    expect(x.shows().slice(4)).toEqual(['55.55555555', 'Bridge QSR to Ethereum']); expect(x.state.receiveShown).toBe('50')
  })
  it('leaves an amount alone that was typed in its own box', async () => {
    const x = await form(); await x.type('100.12345'); x.state.onReceiveFocus(); await x.read(); expect(x.state.amountText).toBe('100.12345')
  })
})

describe('where the token can go', () => {
  it('is still offered while its route is closed', async () => {
    const x = await form(); x.state.setBridge('wrap', x.bridge.routes.find((r) => r.chainId === 56 && r.pair.tokenStandard === QSR)); await x.settle()
    failing = (q) => ofQsr(q) && q.chainId === 56; await x.read(); x.state.openPicker('to'); await x.settle()
    expect(x.state.actionLabel).toBe('Route unavailable'); expect(x.state.options.map((o: any) => o.network)).toEqual(['Ethereum'])
    x.state.pick(x.state.options[0]); await x.settle(); expect(x.shows().slice(0, 4)).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum'])
  })
})

describe('a swap', () => {
  it('stays on its own chain while the node reconnects', async () => {
    const x = await form(); x.evm.chainId = 56
    x.state.setMode('swap'); await x.settle(); await x.pick('swapSources', 'BNB'); await x.type('1')
    const before = x.shows().slice(0, 5); expect(before.slice(0, 2)).toEqual(['BNB', 'BNB Chain']); expect(x.state.chainId).toBe(56)
    x.invalidateBridge(); await x.settle(); expect(x.shows().slice(0, 5)).toEqual(before); expect(x.state.actionLabel).not.toMatch(/Switch/)
    await x.read(); expect(x.shows().slice(0, 5)).toEqual(before); expect(x.state.chainId).toBe(56); expect(x.state.balance).toBe(10n ** 20n)
  })
  it('gives the bridge back the route and chain it had, also while the node is away', async () => {
    const x = await form(); await x.pick('zenonSources', 'QSR'); x.state.setMode('swap'); await x.settle(); await x.pick('swapSources', 'BNB'); expect(x.state.chainId).toBe(56)
    x.invalidateBridge(); x.state.setMode('bridge'); await x.settle(); await x.read()
    expect(x.shows().slice(0, 4)).toEqual(['QSR', 'Zenon', 'wQSR', 'Ethereum'])
  })
})
