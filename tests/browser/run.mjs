// Actual Vue components with offline providers. No production RPC or wallet.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import puppeteer from 'puppeteer-core'
import { createServer } from 'vite'
import {directNetworkPolicy,fixtureConnectPolicy,fixtureRequestAllowed} from '../../e2e/lib/browser-network-policy.mjs'
if (!process.env.CHROME_PATH) throw new Error('Set CHROME_PATH to a compatible Chromium executable')
let browser,page
const heading={'':'Bridge',activity:'Activity',liquidity:'Liquidity',stats:'Status',affiliate:'Referral'}
const fixtureOrigins=['http://127.0.0.1:5195','ws://127.0.0.1:5195']
const server = await createServer({ envDir: false, cacheDir: process.env.QUALIFICATION_CACHE_DIR,
  plugins:[{name:'owned-fixture-routes',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    const url=new URL(request.url,'http://127.0.0.1:5195')
    if(request.headers['x-owned-landing']==='1'&&request.method==='GET'&&['/','/safe-path'].includes(url.pathname)){
      response.setHeader('Content-Type','text/html');response.end('<title>Isolated landing</title>');return
    }
    if(url.pathname!=='/fixture-rpc'){next();return}
    if(request.method!=='POST'||!page){response.statusCode=405;response.end();return}
    try{
      const chunks=[];let bytes=0
      for await(const chunk of request){bytes+=chunk.length;if(bytes>65536)throw Error('Fixture body bound');chunks.push(chunk)}
      const body=await page.evaluate(async(json)=>{
        const raw=JSON.parse(json)
        const reply=async(q)=>{try{return {jsonrpc:'2.0',id:q.id,result:await window.__fixture.provider.request(q)}}catch(error){return {jsonrpc:'2.0',id:q.id,error:{code:-32000,message:error.message}}}}
        return JSON.stringify(Array.isArray(raw)?await Promise.all(raw.map(reply)):await reply(raw),(_key,value)=>typeof value==='bigint'?value.toString():value)
      },Buffer.concat(chunks).toString('utf8'))
      response.setHeader('Content-Type','application/json');response.end(body)
    }catch{report.errors.push('Owned fixture RPC bridge failed');response.statusCode=500;response.end()}
  })}}],
  server: { host: '127.0.0.1', port: 5195, strictPort: true,headers:{'Content-Security-Policy':fixtureConnectPolicy(fixtureOrigins)} }, logLevel: 'error' })
await server.listen()
const git = (args) => execFileSync('git', args).toString().trim()
const report = { mode: 'offline Vue component qualification', startedAt: new Date().toISOString(),
  sourceCommit: git(['rev-parse','HEAD']), sourceTree: git(['rev-parse','HEAD^{tree}']),
  sourceDirty: git(['status','--porcelain']).length > 0,
  lockfileHash: createHash('sha256').update(fs.readFileSync('package-lock.json')).digest('hex'),
  browserVersion: '', checks: [], errors: [] }
const resultsDir = process.env.BROWSER_RESULTS_DIR || '.browser-results'
fs.mkdirSync(resultsDir, { recursive: true })
try {
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, userDataDir: process.env.BROWSER_PROFILE_DIR, headless: true })
  report.browserVersion = await browser.version()
  if (process.env.EXPECTED_BROWSER_VERSION) assert(report.browserVersion.endsWith(process.env.EXPECTED_BROWSER_VERSION), 'Browser version differs from qualification pin')
  page = await browser.newPage()
  page.on('pageerror', (e) => report.errors.push(String(e)))
  const network=await page.createCDPSession();await network.send('Network.enable');await network.send('Network.setBlockedURLs',directNetworkPolicy(fixtureOrigins))
  page.on('request',request=>{if(!fixtureRequestAllowed(request.url(),fixtureOrigins))report.errors.push('Unexpected outbound request')})
  report.networkPolicy={mode:'DIRECT_NETWORK_DEFAULT_BLOCK_AND_FIXTURE_CONNECT_HEADER',fetchInterception:false,origins:fixtureOrigins}
  const fresh = async () => { await page.goto('http://127.0.0.1:5195/tests/browser/harness.html'); await page.waitForSelector('input[aria-label="Amount"]') }
  const input = (selector, value) => page.$eval(selector, (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })) }, value)
  const amount = (v) => input('input[aria-label="Amount"]', v)
  const editRecipient = async () => {await page.click('[data-testid="bridge-advanced"]');await page.click('[data-testid="custom-recipient"]')}
  const action = () => page.$eval('[data-testid="bridge-action"]', (e) => ({ disabled: e.disabled, label: e.textContent.trim() }))
  const check = (name) => report.checks.push({ name })
  await fresh()
  for (const theme of ['dark', 'light']) {
    await page.evaluate((v) => document.documentElement.setAttribute('data-theme', v), theme)
    for (const width of [320, 375, 768, 1024, 1440]) {
      await page.setViewport({ width, height: 900 })
      for (const route of ['', 'activity', 'liquidity', 'stats', 'affiliate']) {
        await page.evaluate((v) => { location.hash = '#/' + v }, route)
        await page.waitForFunction((v) => document.querySelector('h1')?.textContent?.trim() === v, {}, heading[route])
        const size = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
        assert(size.scrollWidth <= size.width, `Overflow: ${theme}/${width}/${route || 'bridge'}`)
        report.checks.push({ name: 'responsive layout', theme, route: route || 'bridge', ...size })
        // A label hidden at this width leaves a link with nothing to read out.
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('a[href], button')]
          .filter((e) => e.checkVisibility() && !(e.getAttribute('aria-label') || e.innerText || e.title).trim()).map((e) => e.outerHTML.slice(0, 120))), [], `Unnamed control: ${width}/${route || 'bridge'}`)
      }
    }
  }
  await fresh(); await page.setViewport({ width: 768, height: 900 });await page.waitForFunction(()=>Number(getComputedStyle(document.querySelector('main section')).opacity)>=0.99); await page.screenshot({ path: `${resultsDir}/tablet.png`, fullPage: true })
  await page.setViewport({ width: 375, height: 900 }); await page.screenshot({ path: `${resultsDir}/mobile.png`, fullPage: true })
  await amount('1,000'); assert((await action()).disabled); check('ambiguous amount blocked')
  await amount('2'); await editRecipient()
  await input('input[aria-label="Recipient"]', '0x' + '00'.repeat(20)); assert((await action()).disabled)
  await fresh(); await page.click('[data-testid="bridge-flip"]'); await editRecipient()
  await input('input[aria-label="Recipient"]', await page.evaluate(() => window.__fixture.BRIDGE)); await amount('2')
  assert((await action()).disabled); check('zero and embedded recipients blocked')
  await fresh(); await amount('2'); await page.evaluate(() => { window.__fixture.bridge.health.state = 'unknown' })
  assert((await action()).disabled)
  await page.evaluate(() => { location.hash = '#/stats' }); await page.waitForSelector('[data-testid="orchestrator-state"]')
  assert(!(await page.evaluate(() => document.querySelector('main').textContent)).includes('Signing recently.')); check('unknown signing health blocks sends')
  await fresh(); await amount('2'); await page.evaluate(() => { Object.assign(window.__fixture.bridge, { loaded: false, checking: true }) })
  await page.waitForFunction(() => document.querySelector('[data-testid="bridge-status"]').textContent.includes('Checking'))
  assert.equal(await page.$('[data-testid="down-banner"]'), null); assert((await action()).disabled)
  await page.evaluate(() => { window.__fixture.bridge.checking = false }); await page.waitForSelector('[data-testid="down-banner"]')
  assert((await action()).disabled); check('a first read shows as checking, a missing one as unavailable, and neither can send')
  await fresh(); await page.evaluate(() => {
    const b = window.__fixture.bridge
    b.health.arrivals = [{ chainId: 1, hash: '0x' + 'ab'.repeat(32), logIndex: 7, amount: '100000000000', symbol: 'wZNN', decimals: 8, at: 1, ageSeconds: 90000 }]
    b.unwrapsSince = { 1: null }; location.hash = '#/stats'
  })
  await page.waitForSelector('[data-testid="waiting"]')
  assert.match(await page.$eval('[data-testid="waiting"]', (e) => e.textContent.replace(/\s+/g, ' ')), /1,000 ?wZNN ?from Ethereum.*25h/)
  assert.match(await page.$eval('[data-testid="evm-side"]', (e) => e.textContent), /Ethereum not checked/)
  await page.evaluate(() => { window.__fixture.bridge.unwrapsSince = { 1: window.__fixture.node.timestamp - 7200 } })
  await page.waitForFunction(() => /Ethereum checked for the last 2h/.test(document.querySelector('[data-testid="evm-side"]').textContent))
  check('an unwrap Zenon lacks is listed as waiting, and an unread chain is not called clear')
  await fresh(); await amount('2'); await page.evaluate(() => { window.__fixture.knobs.delayWallet = true })
  await page.click('[data-testid="bridge-action"]'); await page.waitForFunction(() => window.__fixture.sent.length === 1)
  assert(await page.$eval('input[aria-label="Amount"]', (e) => e.disabled), 'Amount must be frozen during wallet approval')
  assert(await page.$eval('[data-testid="bridge-flip"]', (e) => e.disabled)); await amount('9')
  await page.evaluate(() => { window.__fixture.node.chainId = 322; window.__fixture.finishWallet() })
  await page.waitForFunction(() => window.__fixture.activity.local.length === 1)
  const original = await page.evaluate(() => JSON.parse(JSON.stringify({ sent: window.__fixture.sent[0], local: window.__fixture.activity.local[0], operation: window.__fixture.operations.entries[0] })))
  assert.equal(original.sent.amount, '200000000'); assert.equal(original.local.amount, '194000000'); assert.equal(original.local.znn, 1)
  assert.equal(original.operation.chainId, 1); assert.equal(original.operation.hash, 'ab'.repeat(32)); check('late response retains original amount, account, chain and hash')
  await fresh(); await page.evaluate(() => { window.__fixture.knobs.receiptReverted = true; location.hash = '#/activity' })
  await page.waitForFunction(() => document.querySelector('h1')?.textContent?.trim() === 'Activity')
  await page.waitForFunction(()=>window.__fixture.activity.loadedOnce&&!window.__fixture.activity.loading)
  await page.evaluate(() => {
    const a = window.__fixture; a.activity.readAt = Date.now(); a.activity.error = ''
    a.activity.items = [{ key: 'reverted-fixture', context: a.activity.context, kind: 'wrap', chainId: 1, toAddress: a.evm.account, amount: 97n, symbol: 'wZNN', decimals: 8, createdAt: 1, bonus: false, sourceTx: 'ab'.repeat(32), status: { state: 'finish', label: 'Finish', tone: 'warn' },
      wrap: { id: 'ab'.repeat(32), networkClass: 2, chainId: 1, toAddress: a.evm.account, tokenStandard: 'zts1znnxxxxxxxxxxxxx9z4ulx', tokenAddress: a.evm.account, amount: 100n, fee: 3n, signature: btoa(String.fromCharCode(...new Uint8Array(65))), confirmationsToFinality: 0, creationMomentumHeight: 1 } }]
  })
  await page.waitForSelector('[data-testid="activity-action"]');await page.click('[data-testid="activity-action"]')
  await page.waitForFunction(() => window.__fixture.toasts.some((t) => t.tone === 'danger'), { timeout: 15_000 })
  const failed = await page.evaluate(() => ({ state: window.__fixture.operations.entries.at(-1)?.state, success: window.__fixture.toasts.some((t) => t.tone === 'ok') }))
  assert.equal(failed.state, 'reverted'); assert.equal(failed.success, false); check('reverted receipt never shows success')
  await fresh(); await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await page.focus('[data-testid="wallet-menu"]'); await page.evaluate(() => window.__fixture.openNested())
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === 'Outer fixture')
  await page.click('button::-p-text(Open inner)')
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === 'Inner fixture')
  for (let i = 0; i < 6; i++) await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.closest('[role="dialog"]').getAttribute('aria-label')), 'Inner fixture')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === 'Outer fixture')
  assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]').getAttribute('aria-modal')), 'true')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'wallet-menu')
  assert.equal(await page.evaluate(() => document.querySelector('#app').inert), false)
  assert.equal(await page.evaluate(() => document.body.style.overflow), ''); check('nested focus trap, Escape ownership, background inertness and focus restoration')
  const frame=await page.$eval('canvas.starfield',(c)=>c.toDataURL())
  await new Promise((resolve)=>setTimeout(resolve,120))
  assert.notEqual(await page.$eval('canvas.starfield',(c)=>c.toDataURL()),frame);check('canvas chain indicator stays animated with OS animation effects disabled')
  await fresh()
  const second = await browser.newPage()
  const secondNetwork=await second.createCDPSession();await secondNetwork.send('Network.enable');await secondNetwork.send('Network.setBlockedURLs',directNetworkPolicy(fixtureOrigins))
  second.on('request',request=>{if(!fixtureRequestAllowed(request.url(),fixtureOrigins))report.errors.push('Unexpected second-tab outbound request')})
  await second.goto('http://127.0.0.1:5195/tests/browser/harness.html'); await second.waitForSelector('input[aria-label="Amount"]')
  await page.evaluate(() => {
    const f = window.__fixture
    f.ownership = f.journalSubmission({source:'evm',chainId:1,account:f.evm.account,kind:'ownership-fixture',payload:JSON.stringify({to:'0x'+'34'.repeat(20),data:'0x1234',value:'0'})},()=>{},()=>new Promise((resolve)=>{f.releaseOwned=()=>resolve('0x'+'56'.repeat(32))}))
  })
  await page.waitForFunction(() => !!window.__fixture.releaseOwned)
  const attempt = () => second.evaluate(async () => {
    const f=window.__fixture
    try { await f.journalSubmission({source:'evm',chainId:1,account:f.evm.account,kind:'ownership-fixture',payload:JSON.stringify({to:'0x'+'34'.repeat(20),data:'0x1234',value:'0'})},()=>{},async()=>{throw new Error('Second wallet was invoked')});return 'unexpected success' }
    catch(error){return error.message}
  })
  assert.match(await attempt(), /Another tab/)
  await page.evaluate(async () => { window.__fixture.releaseOwned(); await window.__fixture.ownership })
  assert.match(await attempt(), /unconfirmed/);await second.close();check('real cross-tab Web Lock and durable ownership prevent a second wallet invocation')
  const landing = await browser.newPage()
  const landingNetwork=await landing.createCDPSession();await landingNetwork.send('Network.enable');await landingNetwork.send('Network.setBlockedURLs',directNetworkPolicy(fixtureOrigins))
  await landing.setExtraHTTPHeaders({'X-Owned-Landing':'1'})
  landing.on('request',request=>{if(!fixtureRequestAllowed(request.url(),fixtureOrigins))report.errors.push('Affiliate attempted an external request')})
  for (const target of ['https://unrelated.invalid/wallet','javascript:alert(1)','https://user@unrelated.invalid/']) {
    await landing.goto('http://127.0.0.1:5195/affiliate.html?originURL='+encodeURIComponent(target))
    await landing.waitForFunction(()=>document.title==='Isolated landing')
    assert.equal(landing.url(),'http://127.0.0.1:5195/')
  }
  await landing.goto('http://127.0.0.1:5195/affiliate.html?originURL='+encodeURIComponent('/safe-path'))
  await landing.waitForFunction(()=>document.title==='Isolated landing');assert.equal(landing.url(),'http://127.0.0.1:5195/safe-path')
  await landing.close();check('legacy redirect rejects unrelated origins, userinfo and unsupported schemes')
  await fresh()
  await editRecipient()
  const fixtureRecipient='0x1111111111111111111111111111111111111111'
  await page.$eval('input[aria-label="Recipient"]',(e)=>{e.focus();e.select()})
  await page.keyboard.press('Backspace')
  await page.type('input[aria-label="Recipient"]',fixtureRecipient)
  assert.equal(await page.$eval('input[aria-label="Recipient"]',(e)=>e.value),fixtureRecipient)
  assert.equal((await action()).label.includes('Invalid recipient'),false)
  check('keyboard editing replaces the existing fixture recipient exactly')
  await page.evaluate(()=>localStorage.clear());await fresh();await amount('2')
  await page.evaluate(()=>window.__fixture.holdWalletQueue());await page.waitForFunction(()=>!!window.__fixture.releaseConnect)
  await page.click('[data-testid="bridge-action"]');await page.waitForFunction(()=>window.__fixture.operations.entries.length===1)
  await page.evaluate(()=>{window.__fixture.bridge.routes[0].pair.feePercentage=3000;window.__fixture.releaseConnect()})
  await page.waitForFunction(()=>window.__fixture.toasts.some((t)=>t.tone==='danger'))
  assert.equal(await page.evaluate(()=>window.__fixture.sent.length),0)
  assert.equal(await page.evaluate(()=>window.__fixture.operations.entries[0].state),'rejected');check('economic configuration changes abort a queued wallet prompt')
  const clean = async () => { await page.evaluate(()=>localStorage.clear());await fresh() }
  await clean(); await amount('2')
  await page.evaluate(() => { window.__fixture.bridge.health.state = 'unknown' })
  assert((await action()).disabled)
  await page.click('[data-testid="bridge-advanced"]'); await page.click('[data-testid="send-while-down"]')
  await page.waitForSelector('[data-testid="bridge-advanced"] .adv-dot')
  await page.waitForFunction(() => !document.querySelector('[data-testid="bridge-action"]').disabled)
  await page.evaluate(() => { window.__fixture.node.tick++ })
  assert(!(await action()).disabled, 'A normal node tick must retain consent for the same health warning')
  await page.evaluate(() => { window.__fixture.bridge.evmNetworks[1].tssMatches = false })
  assert((await action()).disabled)
  await page.evaluate(() => { window.__fixture.bridge.evmNetworks[1].tssMatches = true; window.__fixture.bridge.info.halted = true })
  assert((await action()).disabled)
  await page.evaluate(() => { window.__fixture.bridge.info.halted = false; window.__fixture.bridge.healthError = 'Changed fixture health observation' })
  await page.waitForFunction(() => document.querySelector('[data-testid="send-while-down"] [role="switch"]').getAttribute('aria-checked') === 'false')
  assert.equal(await page.$('[data-testid="bridge-advanced"] .adv-dot'), null)
  assert((await action()).disabled)
  assert.equal(await page.evaluate(() => window.__fixture.sent.length + window.__fixture.evmRequests.filter((r) => r.method === 'eth_sendTransaction').length), 0)
  check('explicit health opt-in retains halt and TSS guards and resets on changed health evidence')
  await clean()
  await page.evaluate(() => {
    const f = window.__fixture
    localStorage.setItem('bridge.operations.v1', JSON.stringify([{ id: 'hashless-browser-fixture', source: 'evm', chainId: 1, account: f.evm.account, kind: 'lost-fixture',
      payload: JSON.stringify({ to: '0x'+'34'.repeat(20), data: '0x1234', value: '0' }), state: 'unknown', createdAt: Math.floor(Date.now()/1000)-61 }]))
    f.restoreOperations(); location.hash = '#/activity'
  })
  await page.waitForSelector('[data-testid="hashless-review-ack"]')
  assert(await page.$eval('[data-testid="hashless-review-action"]', (e) => e.disabled))
  const reviewerPeer = await browser.newPage()
  await reviewerPeer.goto('http://127.0.0.1:5195/tests/browser/harness.html'); await reviewerPeer.waitForSelector('input[aria-label="Amount"]')
  await reviewerPeer.evaluate(() => {
    const f = window.__fixture
    f.ownedReviewRequest = f.journalSubmission({ source: 'evm', chainId: 1, account: '0x'+'56'.repeat(20), kind: 'review-lock-fixture', payload: JSON.stringify({ to: '0x'+'34'.repeat(20), data: '0x1234', value: '0' }) }, () => {}, () => new Promise((resolve) => { f.releaseReviewRequest = () => resolve('0x'+'cd'.repeat(32)) }))
  })
  await reviewerPeer.waitForFunction(() => !!window.__fixture.releaseReviewRequest)
  await page.bringToFront()
  await page.click('[data-testid="hashless-review-ack"]'); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForFunction(() => document.body.textContent.includes('Another tab is sending'))
  assert.equal(await page.evaluate(() => window.__fixture.operations.entries.find((r) => r.id === 'hashless-browser-fixture').reviewedAt), undefined)
  await reviewerPeer.evaluate(async () => { window.__fixture.releaseReviewRequest(); await window.__fixture.ownedReviewRequest }); await reviewerPeer.close()
  await page.click('[data-testid="hashless-review-action"]')
  await page.waitForFunction(() => window.__fixture.operations.entries.find((r) => r.id === 'hashless-browser-fixture').reviewedAt)
  await fresh()
  const reviewed = await page.evaluate(async () => {
    const f = window.__fixture, original = f.operations.entries.find((r) => r.id === 'hashless-browser-fixture')
    let duplicateCalls = 0, differentCalls = 0, duplicateBlocked = false
    try { await f.journalSubmission({ source: original.source, chainId: original.chainId, account: original.account, kind: 'new-label', payload: JSON.stringify({ value:'0',data:'0x1234',to:'0x'+'34'.repeat(20) }) }, () => {}, async () => { duplicateCalls++; return '0x'+'ef'.repeat(32) }) }
    catch { duplicateBlocked = true }
    await f.journalSubmission({ source: original.source, chainId: original.chainId, account: original.account, kind: 'different-fixture', payload: JSON.stringify({ to:'0x'+'78'.repeat(20),data:'0x1234',value:'1' }) }, () => {}, async () => { differentCalls++; return '0x'+'ef'.repeat(32) })
    return { original: { state: original.state, hash: original.hash, reviewedAt: original.reviewedAt }, duplicateBlocked, duplicateCalls, differentCalls }
  })
  assert.equal(reviewed.original.state, 'unknown'); assert.equal(reviewed.original.hash, undefined); assert(reviewed.original.reviewedAt)
  assert.equal(reviewed.duplicateBlocked, true); assert.equal(reviewed.duplicateCalls, 0); assert.equal(reviewed.differentCalls, 1)
  check('hashless review uses the real cross-tab lock and retains unknown evidence across reload without repeating its request')
  await clean()
  await page.evaluate(() => {
    const f = window.__fixture, send = { source: 'evm', chainId: 1, account: f.evm.account, kind: 'swap', payload: JSON.stringify({ to: '0x'+'34'.repeat(20), data: '0x1234', value: '0' }), createdAt: Math.floor(Date.now()/1000)-61 }
    localStorage.setItem('bridge.operations.v1', JSON.stringify([
      { ...send, id: 'sped-up-fixture', state: 'confirmed', hash: '0x'+'aa'.repeat(32), nonce: 5, replacedBy: '0x'+'bb'.repeat(32) },
      { ...send, id: 'cancelled-fixture', state: 'replaced', hash: '0x'+'cc'.repeat(32), nonce: 6, replacedBy: '0x'+'dd'.repeat(32) }]))
    f.restoreOperations(); location.hash = '#/activity'
  })
  await page.waitForSelector('[data-testid="operation-replaced"]')
  const replacedText = await page.$eval('[data-testid="operation-replaced"]', (e) => e.textContent)
  for (const part of ['Sped up', '0x'+'bb'.repeat(32), 'Cancelled', '0x'+'dd'.repeat(32)]) assert(replacedText.includes(part), `Replaced send does not show ${part}`)
  assert.equal(await page.$('[data-testid="operation-recovery"]'), null)
  check('a replaced send names the transaction that took its place and holds nothing back')
  await clean()
  await page.evaluate(() => {
    const f = window.__fixture, sent = { from: f.evm.account, to: '0x'+'34'.repeat(20), data: '0x095ea7b302', value: '0x0' }
    // What the wallet sent under the hash it gave, after the user had lowered the amount.
    f.evmRequests.push({ method: 'eth_sendTransaction', params: [sent] })
    localStorage.setItem('bridge.operations.v1', JSON.stringify([{ id: 'changed-fixture', source: 'evm', chainId: 1, account: f.evm.account, kind: 'approve',
      payload: JSON.stringify({ to: sent.to, data: '0x095ea7b301', value: '0' }), state: 'unknown', hash: '0x'+'cd'.repeat(32), createdAt: Math.floor(Date.now()/1000)-30 }]))
    f.restoreOperations(); location.hash = '#/activity'
  })
  await page.waitForFunction(() => document.querySelector('[data-testid="operation-recovery"]')?.textContent.includes('Your wallet sent different details'))
  assert.deepEqual(await page.$eval('[data-testid="hashless-review-action"]', (e) => [e.disabled, e.textContent.trim()]), [true, 'Close'])
  assert.equal(await page.$('[data-testid="operation-recovery"] input:not([type="checkbox"])'), null)
  assert.equal(await page.evaluate(() => window.__fixture.operations.entries[0].state), 'unknown')
  await page.click('[data-testid="hashless-review-ack"]'); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForSelector('[data-testid="operation-replaced"]')
  assert.match(await page.$eval('[data-testid="operation-replaced"]', (e) => e.textContent), /Approval.*Changed/); assert.equal(await page.$('[data-testid="operation-recovery"]'), null)
  assert.equal((await page.evaluate(() => JSON.parse(localStorage.getItem('bridge.operations.v1'))))[0].state, 'replaced')
  check('a transaction the wallet changed is explained and closes only on the user\'s word')
  await clean()
  // The network no longer has the original. With `landed`, that one has its nonce.
  const gone = (kind, age, landed) => page.evaluate((kind, age, landed) => {
    const f = window.__fixture, original = '0x'+'a1'.repeat(32), to = '0x'+'34'.repeat(20), request = f.provider.request
    f.provider.request = async (req) => {
      const [asked] = req.params ?? []
      if (f.silent) { f.asked = true; await f.silent }
      // An RPC that keeps no old state can't say what used the nonce.
      if (f.forgetful && (req.method === 'eth_getTransactionBySenderAndNonce' || req.method === 'eth_getTransactionCount' && req.params[1] !== 'latest')) throw new Error('missing trie node')
      if (asked === original) return null
      if (landed && req.method === 'eth_getTransactionCount') return '0x6'
      if (landed && ['eth_getTransactionByHash', 'eth_getTransactionBySenderAndNonce'].includes(req.method)) return { hash: landed, from: f.evm.account, to, input: '0x095ea7b302', value: '0x0', nonce: '0x5',
        blockNumber: '0x100', blockHash: '0x'+'ef'.repeat(32), transactionIndex: '0x0', gas: '0x100000', gasPrice: '0x1', v: '0x1b', r: '0x'+'01'.repeat(32), s: '0x'+'02'.repeat(32), type: '0x0' }
      const answer = await request(req)
      if (req.method === 'eth_getTransactionReceipt') return { ...answer, transactionHash: landed, to }
      return req.method === 'eth_getBlockByNumber' && asked === 'latest' ? { ...answer, timestamp: '0x'+(Number(answer.timestamp)+60).toString(16) } : answer
    }
    localStorage.setItem('bridge.operations.v1', JSON.stringify([{ id: 'gone-fixture', source: 'evm', chainId: 1, account: f.evm.account, kind, payload: JSON.stringify({ to, data: '0x095ea7b301', value: '0' }),
      state: 'unknown', hash: original, createdAt: Math.floor(Date.now()/1000)-age, ...(landed ? { nonce: 5 } : {}) }]))
    f.restoreOperations(); location.hash = '#/activity'
  }, kind, age, landed)
  const spedUp = '0x'+'a2'.repeat(32)
  await page.evaluate(() => { window.__fixture.forgetful = true })
  await gone('approve', 700, spedUp)
  await page.waitForSelector('[data-testid="operation-recovery"]')
  await page.click('[data-testid="operation-recovery"] button::-p-text(Check)'); await page.waitForSelector('[data-testid="hashless-review-ack"]')
  await page.click('[data-testid="hashless-review-ack"]'); await page.evaluate(() => { window.__fixture.forgetful = false }); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="operation-recovery"]')?.textContent.includes('Your wallet sent something else in its place'))
  // The tick was for "My wallet shows it failed, cancelled or replaced".
  assert.equal(await page.$eval('[data-testid="hashless-review-ack"]', (e) => e.checked), false)
  assert.deepEqual(await page.$eval('[data-testid="hashless-review-action"]', (e) => [e.disabled, e.textContent.trim()]), [true, 'Close'])
  assert.equal(await page.$eval('[data-testid="operation-recovery"] a', (e) => e.textContent.trim()), spedUp)
  await page.click('[data-testid="hashless-review-ack"]'); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForSelector('[data-testid="operation-replaced"]')
  const changedText = await page.$eval('[data-testid="operation-replaced"]', (e) => e.textContent)
  assert.match(changedText, /Approval.*Changed/); assert(changedText.includes(spedUp)); assert(!/Cancelled/.test(changedText))
  assert.equal(await page.$('[data-testid="operation-recovery"]'), null)
  check('a changed send that was then sped up is linked and closed by the user, never called cancelled')
  await clean()
  await gone('redeem', 700)
  await page.waitForSelector('[data-testid="operation-recovery"]')
  await page.click('[data-testid="operation-recovery"] button::-p-text(Check)'); await page.waitForSelector('[data-testid="hashless-review-ack"]')
  await page.evaluate(() => { const f = window.__fixture; f.silent = new Promise((resolve) => { f.answer = () => { f.silent = undefined; resolve() } }) })
  await page.click('[data-testid="hashless-review-ack"]'); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForFunction(() => window.__fixture.asked)
  const meanwhile = await page.evaluate(async () => {
    const f = window.__fixture, to = '0x'+'78'.repeat(20)
    const { hash } = await f.journalSubmission({ source: 'evm', chainId: 56, account: f.evm.account, kind: 'other-chain-fixture', payload: JSON.stringify({ to, data: '0x1234', value: '0' }) }, () => {}, async () => '0x'+'ef'.repeat(32))
    return { hash, waiting: !!f.silent && f.operations.entries.find((r) => r.id === 'gone-fixture').droppedAt === undefined }
  })
  assert.deepEqual(meanwhile, { hash: '0x'+'ef'.repeat(32), waiting: true })
  await page.evaluate(() => window.__fixture.answer())
  await page.waitForFunction(() => document.querySelector('[data-testid="operation-recovery"]')?.textContent.includes('Dismissed. You can send it again.'))
  assert.equal(await page.evaluate(async () => {
    const f = window.__fixture, { source, chainId, account, kind, payload } = f.operations.entries.find((r) => r.id === 'gone-fixture')
    return (await f.journalSubmission({ source, chainId, account, kind, payload }, () => {}, async () => '0x'+'a3'.repeat(32))).hash
  }), '0x'+'a3'.repeat(32))
  check('a wallet that is slow to answer a dismissal holds up no other send, and a dismissed redeem can be made again')
  await clean()
  await page.evaluate(() => {
    const f = window.__fixture
    localStorage.setItem('bridge.operations.v1', JSON.stringify([{ id: 'never-arrived-fixture', source: 'zenon', chainId: 1, account: f.syrius.address, kind: 'zenon-send', state: 'submitted', hash: 'ab'.repeat(32), createdAt: Math.floor(Date.now()/1000)-700,
      payload: JSON.stringify({ toAddress: f.BRIDGE, amount: '7', tokenStandard: 'zts1znnxxxxxxxxxxxxx9z4ulx', data: '', fromBlockHash: '00'.repeat(32), blockType: 2 }) }]))
    f.restoreOperations(); location.hash = '#/activity'
  })
  await page.waitForSelector('[data-testid="operation-recovery"]'); assert.equal(await page.$('[data-testid="hashless-review"]'), null)
  await page.click('[data-testid="operation-recovery"] button::-p-text(Check)'); await page.waitForSelector('[data-testid="hashless-review-ack"]')
  assert((await page.$eval('[data-testid="operation-recovery"]', (e) => e.textContent)).includes("This node doesn't have it"))
  await page.click('[data-testid="hashless-review-ack"]'); await page.click('[data-testid="hashless-review-action"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="operation-recovery"]')?.textContent.includes('Dismissed. The same send stays blocked.'))
  assert(await page.evaluate(() => JSON.parse(localStorage.getItem('bridge.operations.v1'))[0].droppedAt > 0))
  check('a Zenon send the network never got can be dismissed once the node was asked')
  await clean()
  const liquidity = async (settings={}) => {
    await page.evaluate((json)=>{const values=JSON.parse(json);for(const key of ['allowance','reward'])if(key in values)values[key]=BigInt(values[key]);Object.assign(window.__fixture.knobs,values);location.hash='#/liquidity'},JSON.stringify(settings,(_key,value)=>typeof value==='bigint'?value.toString():value))
    await page.waitForSelector('input[aria-label="wZNN amount"]')
  }
  const add = 'main button::-p-text(Add liquidity)'
  for(const settings of [{failPool:true},{wrongPool:true}]) {
    await clean();await liquidity(settings);await input('input[aria-label="wZNN amount"]','2')
    await page.waitForFunction(()=>[...document.querySelectorAll('main button')].some((b)=>b.textContent.includes('Pool data unavailable') && b.disabled))
    assert.equal(await page.evaluate(()=>window.__fixture.evmRequests.filter((r)=>r.method==='eth_sendTransaction').length),0)
  }
  check('unavailable or substituted pool identities prevent liquidity writes')
  await clean();await liquidity({receiptReverted:true});await input('input[aria-label="wZNN amount"]','2')
  await page.waitForSelector('main button::-p-text(Approve and add)');await page.click('main button::-p-text(Approve and add)')
  await page.waitForFunction(()=>window.__fixture.toasts.some((t)=>t.tone==='danger'))
  assert.equal(await page.evaluate(()=>window.__fixture.evmRequests.filter((r)=>r.method==='eth_sendTransaction').length),1)
  assert.equal(await page.evaluate(()=>window.__fixture.toasts.some((t)=>t.tone==='ok')),false);check('reverted pool approval prevents the add transaction')
  for(const increase of [false,true]) {
    await clean();await liquidity({allowance:100000000000n,lpIncrease:increase});await input('input[aria-label="wZNN amount"]','2')
    await page.waitForSelector(add);await page.click(add)
    await page.waitForFunction(()=>window.__fixture.toasts.some((t)=>t.tone==='danger'||t.tone==='ok'))
    assert.equal(await page.evaluate(()=>window.__fixture.toasts.some((t)=>t.tone==='ok')),increase)
  }
  check('LP completion requires both a successful original receipt and an increased balance')
  for(const settings of [{programRewards:false},{programRewards:true,haltedProgram:true},{programRewards:true,failProgram:true}]) {
    await clean();await liquidity(settings);await input('input[aria-label="LP amount"]','2')
    await page.waitForFunction(()=>document.querySelector('input[aria-label="LP amount"]').closest('.panel').querySelector('.btn').disabled)
    assert.equal(await page.evaluate(()=>window.__fixture.sent.length),0)
  }
  check('zero-reward, halted and unavailable staking programs prevent new locks')
  await clean();await liquidity({programRewards:true});await input('input[aria-label="LP amount"]','2')
  await page.waitForFunction(()=>!document.querySelector('input[aria-label="LP amount"]').closest('.panel').querySelector('.btn').disabled)
  await page.evaluate(()=>window.__fixture.holdWalletQueue());await page.waitForFunction(()=>!!window.__fixture.releaseConnect)
  await page.click('main button::-p-text(Stake)');await page.waitForFunction(()=>window.__fixture.operations.entries.length===1)
  await page.evaluate(()=>{window.__fixture.node.chainId=322;window.__fixture.releaseConnect()})
  await page.waitForFunction(()=>window.__fixture.toasts.some((t)=>t.tone==='danger'))
  assert.equal(await page.evaluate(()=>window.__fixture.sent.length),0);check('queued stake refuses a changed Zenon source before prompting')
  await clean();await liquidity({programRewards:true});await input('input[aria-label="LP amount"]','2')
  await page.waitForFunction(()=>!document.querySelector('input[aria-label="LP amount"]').closest('.panel').querySelector('.btn').disabled)
  await page.click('main button::-p-text(Stake)');await page.waitForFunction(()=>window.__fixture.sent.length===1)
  assert.equal(await page.evaluate(()=>window.__fixture.sent[0].amount),'200000000')
  assert.equal(await page.evaluate(()=>window.__fixture.toasts.some((t)=>t.tone==='ok')),false);check('stake preserves exact intent and reports submission without claiming completion')
  await clean();await liquidity({programRewards:true,stakeCount:151,reward:1n})
  await page.waitForFunction(()=>[...document.querySelectorAll('main button')].filter((b)=>b.textContent.includes('Revoke')).length===150)
  check('all 151 stake records are loaded and only expired entries offer revoke')
  await page.click('main button::-p-text(Revoke)');await page.waitForFunction(()=>window.__fixture.sent.length===1)
  assert.equal(await page.evaluate(()=>atob(window.__fixture.sent[0].data).slice(0,4).split('').map((x)=>x.charCodeAt(0).toString(16).padStart(2,'0')).join('')),'b8efc37c')
  await clean();await liquidity({reward:1n});await page.waitForFunction(()=>[...document.querySelectorAll('main button')].some((b)=>b.textContent.trim()==='Collect'&&!b.disabled))
  await page.click('main button::-p-text(Collect)');await page.waitForFunction(()=>window.__fixture.sent.length===1)
  assert.equal(await page.evaluate(()=>window.__fixture.toasts.some((t)=>t.tone==='ok')),false);check('expiry cancellation and reward collection preserve submitted-only status')
  await clean();await page.evaluate(()=>{window.__fixture.syrius.address='';window.__fixture.evm.account='';window.__fixture.evm.selected=null})
  for (const theme of ['dark','light']) for (const width of [320,375,768,1024,1440]) {
    await page.setViewport({width,height:900});await page.evaluate((v)=>document.documentElement.setAttribute('data-theme',v),theme)
    for(const route of ['','activity','liquidity','stats','affiliate']) {
      await page.evaluate((v)=>{location.hash='#/'+v},route)
      await page.waitForFunction((v)=>document.querySelector('h1')?.textContent?.trim()===v,{},heading[route])
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0)
      report.checks.push({name:'responsive layout with disconnected wallets',theme,width,route:route||'bridge'})
    }
  }
  await page.evaluate(() => localStorage.clear())
  await page.goto('http://127.0.0.1:5195/tests/browser/harness.html?swap=1')
  await page.waitForSelector('[data-testid="mode-swap"]')
  await page.click('[data-testid="mode-swap"]')
  await amount('0.1')
  await page.waitForFunction(() => { const b = document.querySelector('[data-testid="bridge-action"]'); return b && !b.disabled && b.textContent.trim() === 'Swap' })
  await page.evaluate(() => { window.__fixture.knobs.delayEvmWallet = true })
  await page.click('[data-testid="bridge-action"]')
  await page.waitForFunction(() => window.__fixture.evmRequests.some((r) => r.method === 'eth_sendTransaction'))
  assert(await page.$eval('input[aria-label="Amount"]', (e) => e.disabled))
  assert(await page.$eval('[data-testid="mode-bridge"]', (e) => e.disabled))
  const swapOriginal = await page.evaluate(() => {
    window.__fixture.evm.account = '0x' + '56'.repeat(20)
    window.__fixture.finishEvmWallet()
    return window.__fixture.evmRequests.find((r) => r.method === 'eth_sendTransaction').params[0]
  })
  await page.waitForFunction(() => window.__fixture.operations.entries.some((r) => r.kind === 'swap' && r.hash))
  const swapRecord = await page.evaluate(() => JSON.parse(JSON.stringify(window.__fixture.operations.entries.find((r) => r.kind === 'swap'))))
  assert.equal(swapRecord.account.toLowerCase(), swapOriginal.from.toLowerCase())
  assert.equal(JSON.parse(swapRecord.payload).value, BigInt(swapOriginal.value).toString())
  const storedQuote = JSON.parse(swapRecord.payload).quote
  assert.equal(storedQuote.recipient.toLowerCase(), swapOriginal.from.toLowerCase())
  assert.equal(storedQuote.fromAmount, BigInt(swapOriginal.value).toString())
  assert.equal(storedQuote.fromChainId, 1)
  assert.equal(swapRecord.hash, '0x' + 'cd'.repeat(32))
  const durableSwap = await page.evaluate(() => JSON.parse(localStorage.getItem('bridge.operations.v1')).find((r) => r.kind === 'swap'))
  assert.equal(durableSwap.payload, swapRecord.payload)
  assert.equal(durableSwap.hash, swapRecord.hash)
  check('swap late wallet response preserves the original account, value, payload and hash')
  assert.deepEqual(report.errors, []); console.log(`${report.checks.length} browser checks passed with ${report.browserVersion}`)
} catch (error) { report.errors.push(error.stack || String(error)); process.exitCode = 1 }
finally {
  await browser?.close(); await server.close()
  fs.writeFileSync(`${resultsDir}/report.json`, JSON.stringify(report, null, 2) + '\n')
  if (report.errors.length) console.error(report.errors.join('\n'))
}
