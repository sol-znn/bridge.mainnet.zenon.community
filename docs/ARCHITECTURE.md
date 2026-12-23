# Architecture

The static Vue application reads Zenon JSON-RPC and EVM contracts. Wallets sign and publish transactions; the application never stores private keys. Core calculations, RPC validation, context ownership, durable operation evidence and views are separate modules.

```mermaid
flowchart LR
  Views --> Stores
  Stores --> Validation[Validated RPC and exact calculations]
  Validation --> Zenon[Selected Zenon node]
  Validation --> EVM[EVM wallet or configured read RPC]
  Views --> Journal[Durable original-operation journal]
  Journal --> Wallets[Syrius and EIP-6963 wallets]
  Journal --> Recovery[Exact hash reconciliation]
```

## Read ownership

Node epochs and API ownership distinguish a retired connection from the active one. A subscribed momentum can contain only hash/height; its full timestamp and chain identity are fetched and validated before committing. Disconnect cancels RPC waiters, HTTP requests, polling and reconnection. A call has one whole twenty-second deadline.

Routes use network class, EVM chain, bridge contract, Zenon token standard and EVM token address as their identity. Configuration and health reads commit atomically only for their captured context. Missing EVM metadata, chain identity, halted contracts, key or decimal mismatches close the route, and so does an EVM bridge with [nothing to pay out](#what-can-be-redeemed). Unknown, stale or down health warns and blocks by default. The Advanced send-while-down opt-in retains the owner's existing product policy; it cannot override configuration, node freshness, identity, halted contracts, route permissions or what the EVM bridge can pay. Changing account, provider, route, node or the health warning resets that consent, including before a delayed wallet prompt.

| Read | Scope and bound |
|---|---|
| Node frontier | Correct chain, no more than 120 seconds old or 60 seconds ahead |
| Bridge configuration and health | Captured node context; safety lifetime 180 seconds |
| Address history | Stable count, up to 100 pages of 100 records; four reads per history family |
| Network/token metadata | Two network tasks and two token tasks per network |
| Redeem state | Current reader chain and signing key, exact ID, fresh EVM head; unread state is unavailable |
| Health observation | At most 100 unsigned requests and 300 recent bridge blocks; sample bounds visible |
| Pool/stake data | Captured account/provider/node/program identity; fresh read before signing |

Changing nodes, chains, accounts or providers invalidates current action readiness. An old response cannot populate a new scope. Failed history reads retain dated rows with an explicit error. Known unresolved operations are reconciled independently of address-history availability. Amounts use integer arithmetic; ambiguous comma separators and excess precision are refused.

One address the node refuses does not hide the others. go-zenon answers "unknown network" for the whole history of a recipient with a single unwrap from a network it no longer lists, however often it is asked. Such an address is named above the list, its rows are left out, and an unwrap this browser sent to it is still read by its own hash. Any other failure may pass, and stays the whole read's: the last rows are kept, with the error.

## Which node

The page reads from the default node (`wss://my.hc1node.com:35998` on mainnet,
with one fallback). The node Syrius reports is used only when the user turns on
"Use Syrius node" in the Syrius menu and confirms the network that node says it
is on. That node decides what the page shows, so the user is told which network
it is before anything is read from it: chain 1 is Mainnet, 3 is Testnet, any
other identifier is a devnet.

```mermaid
sequenceDiagram
  participant U as User
  participant P as Page
  participant S as Syrius
  participant W as Wallet node
  participant D as Default node

  P->>D: frontier momentum, first default that answers
  P->>S: connect
  S-->>P: address, chain id, node host
  U->>P: Use Syrius node
  alt embedded, or remote ws from https
    Note over P: keep the default, show why
  else usable
    P->>W: frontier momentum
    alt answers within 5 s
      W-->>P: chain identifier
      P-->>U: network name and chain id
      alt confirmed
        Note over P: every read moves to W, choice remembered
      else cancelled
        Note over P: keep the default
      end
    else no answer
      Note over P: keep the default, show why
    end
  end
```

The choice is stored with the chain identifier it was confirmed for. It is
restored on a later visit only while Syrius still names that node and the node
is still on that chain; otherwise the page goes back to the default and says so.

### A node the user adds

The Node menu also takes an address. It goes through the same confirmation: the
page asks the node for its frontier momentum, names the network from the chain
identifier and waits for the user to accept it. The address must be `wss://`,
or `ws://` to `localhost` or `127.0.0.1`: a plain `ws://` to another host would
let anyone on the path change what the page reads, and the CSP refuses it
anyway. `https://` and `http://` are rewritten to `wss://` and `ws://`, a bare
host becomes `wss://`, and an address with credentials, a query or a fragment
is refused.

Up to eight confirmed nodes are listed (`bridge.nodes`, each with its chain
identifier). Picking a listed node that still reports the same chain switches
at once; a node now on another chain is confirmed again. The selected node
(`bridge.node.custom`) is restored on load when it answers on the same chain.
If it answers on another chain the selection is dropped and the page says so;
if it does not answer, the page reads from the default for this visit and keeps
the selection for the next. The user's node and the Syrius node exclude each
other, and "default" in the menu clears both.


## Any chain

Nothing is tied to chain 1. On whichever chain the node is on, the page reads
the embedded bridge contract for its networks, EVM bridge addresses, token
pairs, fees and delays, and builds account blocks with that chain's identifier.
What the chain cannot say is skipped off the build's own chain: explorer links,
the plasma bot and the Uniswap pool. An EVM chain the build has no RPC for is
read through the connected EVM wallet once it is on that chain. Transfers
remembered in the browser carry their Zenon chain identifier and show only on
that chain.

## Orchestrator status

There is no public orchestrator monitor any more (status.bridge.zenon.community
is gone), and the orchestrators' own health endpoints are private. The status
is derived from the chain:

- Orchestrators send `UpdateWrapRequest` and `UnwrapToken` from their pillar's
  producer address, rotating by request id. The bridge contract's receive
  blocks show who sent each one and when. Mapping producers to pillars gives
  "seen signing".
- `getAllUnsignedWrapTokenRequests` lists wraps without a signature. One past
  finality for six hours means the ceremony is not happening.

The verdict, in order: halted, key generation, stalled (6 h), delayed (1 h),
online (a signature in the last 24 h), idle. Halted, key generation and
stalled show the red banner on every page but Status, in the same words the
action button uses: "Bridge is halted", "New key in progress", "Bridge is
stalled". The form carries no second note. The Advanced "Send anyway" switch
overrides only a health warning; halted contracts and configuration/identity
guards still block writes. Thresholds are in `src/core/orchestrators.ts`.

## Writes

Every write is signed by the user's wallet.

| Action | Wallet | Call |
|---|---|---|
| Wrap | Syrius | send to the bridge contract, `WrapToken(class, chainId, to)` |
| Redeem a wrap | EVM | `redeem(to, token, amount - fee, id, sig)` twice, `redeemDelay` blocks apart |
| Unwrap | EVM | `approve` if short, then `unwrap(token, amount, "z1…[&z1referrer]")` |
| Redeem an unwrap | Syrius | `Redeem(txHash, logIndex)` |
| Stake LP | Syrius | send to the liquidity contract, `LiquidityStake(seconds)` |
| Revoke, collect | Syrius | `CancelLiquidityStake(id)`, `CollectReward()` |
| Add liquidity | EVM | `approve`, `addLiquidityETH` on the Uniswap V2 router |
| Swap | EVM | `approve` if short, then the selected router's quoted transaction, to that router |

A redeem simulates first, so bridge.sol's revert reason ("not redeemable yet",
"nonce already redeemed") is shown instead of a failed transaction.

## What can be redeemed

A signed wrap is not always one the EVM bridge will pay. The page works that
out before it offers a button, from what `redeem` in bridge.sol looks at:

| The contract | So the page | Shown |
|---|---|---|
| Takes a first redeem only with a signature by the key it holds now (`tss`) | Recovers the signer of every request without a first redeem (`src/core/wrapSignature.ts`) and compares | Needs new signature |
| Asks for no signature in the second redeem, only for the same parameters | Leaves a request past its first redeem as it is | Finish |
| Mints a token it owns, and pays any other from its own balance, in the second redeem | Reads that balance with the route and compares it with the amount (`src/core/payout.ts`) | Bridge lacks funds; before the first redeem, Redeem and a note |
| Closes a revoked request as it does a finished one, with the largest block number, but has recorded no parameters if there was no first redeem | Reads both fields of `redeemsInfo` | Revoked |

Only Redeem and Finish are the user's to do. The others have no button and do
not count under Needs you, and the two that can still change say what they wait
for. A first redeem is worth doing even while the bridge is short: past it the
contract asks for no signature, so a new key cannot stop the request.

go-zenon takes a new signature for a request that already has one
(`UpdateWrapRequest`), which is how an old one is brought back. While Zenon has
a new key and the contract has yet to take it, a request signed by the new one
reads as unavailable: there is nothing to sign again. On 2026-12-23 the page
said of all 75 mainnet requests still open what the contracts answered to a
simulated `redeem`: 62 were signed by one of two earlier keys, 12 could be
finished, and one on BNB Chain could not be paid.

The same balance decides whether a wrap may be sent. Where the bridge cannot
pay even the smallest one, Status shows the direction as closed and the form
says why before it asks for anything. An amount above the balance is refused
too, and compared with the last read once more right before the wallet prompt.

Three limits. A request revoked after its first redeem looks finished; only the
contract's logs tell the two apart. The balance is not set aside: requests
already waiting have a claim on it that the page does not add up. And `redeem`
also refuses while the contract is halted or the token is switched off there,
which a row does not show: the simulation before the send does.

## Publication ownership

A hashless `unknown` record can be explicitly reviewed after at least one minute,
with the original wallet prompt closed and its pending/history view checked. The
same publication Web Lock excludes review while another tab still owns a request.
Review preserves the unresolved record and permits a different request; it does
not assert nonpublication or resolve the original operation. The same encoded
request stays blocked, as does the same recorded swap economic intent under a
refreshed quote or different router. A later original hash restores the account
pause until its exact evidence is reconciled. Known hashes and mismatches cannot
use this path. Time passing alone never changes readiness.

The chosen source chain, account, contract, amount, recipient, referral and calldata are captured before awaiting approval. Form controls stay frozen during the operation. Source and economic configuration are checked again before every wallet prompt, including a prompt delayed by the Syrius exclusive queue.

`bridge.operations.v1` is saved and read back before wallet invocation. Secure-context Web Locks serialize publication across tabs. Missing lock support or unreadable storage prevents signing. An unreviewed unresolved journal record blocks a second operation for the same source/account/chain after reload or tab closure. Explicit hashless review permits only different requests as described above; it never resolves or discards the original. Other-tab records are merged without discarding original hashes.

Only the original promise or the exact original hash can resolve an unknown outcome. Zenon recovery verifies chosen fields, computed hash, signature, public key/account and confirmation. EVM recovery verifies the original transaction, receipt, canonical block, reader chain and two confirmations. These reads trust the chosen RPC; they are not a light-client finality proof. A mismatch requires independent review. No replacement, nonce discovery or fuzzy history search is performed.

## Actions and completion

| Action | Publication | Completion check |
|---|---|---|
| Wrap | Zenon `WrapToken` | Exact request, signature and later EVM redeem steps |
| Redeem wrap | EVM `redeem`, twice with delay | Successful original receipt and expected `redeemsInfo` step |
| Unwrap | EVM approval then `unwrap` | Allowance, successful original receipt, exact transaction/log request |
| Redeem unwrap | Zenon `Redeem` | Submission shown separately from later request state |
| Add liquidity | EVM approval then router call | Allowance, successful original receipt and increased LP balance |
| Stake/cancel/collect | Zenon liquidity calls | Submission shown separately; fresh program/expiry/reward state |

New stakes are paused when rewards are zero. A successful source transaction does not establish opposite-chain completion, TSS availability or irreversible finality. The one-key lab models messages and contract calls; production ceremonies and integration acceptance remain separate.

## Browser and deployment

Views and reconciliation load lazily. Fonts, scripts and icons are local. Hash routes support static hosting. Navigation adapts below desktop width; nested dialogs own focus/Escape, make the background inert and restore focus/scroll. The starfield keeps animating as the chain indicator; this follows the design rules below.

The HTML declares CSP/referrer policy; the legacy affiliate landing page accepts only same-origin destinations without userinfo. Framing and transport headers require hosting-owner configuration. See [deployment gates](DEPLOY.md), [recovery](RECOVERY.md), [testing](TESTING.md), [support](SUPPORT.md) and [provenance](PROVENANCE.md).

## Swaps

An EVM asset can go to another EVM asset, on the same chain or on the other
one, without the bridge: ETH to wZNN, wZNN on Ethereum to BNB, and so on. The
assets are each chain's coin and the bridge's own tokens there, less pool
shares. `src/core/swap.ts` asks a router for one transaction and the wallet
sends it. Three routers, each answering a browser with no key:

| Swap | Router | Why |
|---|---|---|
| One chain | KyberSwap's aggregator | Takes no fee. For wZNN it returns exactly what the Uniswap V2 pool pays |
| Two chains | Across | Relayers fill in seconds, and it paid the most on every pair tried |
| Either, as a fallback | LI.FI | Reaches the most tokens, and takes 0.25% for it. Asked only when the first has no route |

Measured on 2026-10-13, amount received, against LI.FI alone (the first
version of this feature):

| Pair | LI.FI | Now | Gain |
|---|---|---|---|
| 0.1 ETH to wZNN, Ethereum | 1564.857 wZNN | 1568.755 wZNN, KyberSwap | 0.25% |
| 1000 wZNN to ETH, Ethereum | 0.062577 ETH | 0.062733 ETH, KyberSwap | 0.25% |
| 0.1 ETH to BNB | 0.332674 BNB | 0.335430 BNB, Across | 0.83% |
| 0.3 BNB to ETH | 0.089149 ETH | 0.089303 ETH, Across | 0.17% |
| 1000 wZNN, Ethereum, to BNB | 0.208523 BNB | 0.210411 BNB, Across | 0.91% |

Also tried and set aside: Relay (0.1% better than LI.FI on one chain, 11% worse
on wZNN across two), Symbiosis and deBridge (within 0.03% of Relay on ETH to
BNB, and deBridge adds a fixed 0.001 ETH), 1inch (its API needs a key and
refuses browsers), and a direct Uniswap router call (one pool on one chain;
KyberSwap gives the same price and covers the other tokens).

```mermaid
sequenceDiagram
  participant P as Page
  participant R as Router API
  participant L as LI.FI API
  participant W as EVM wallet
  participant S as Source chain
  participant D as Destination chain

  P->>R: quote (assets, amount, sender, recipient)
  alt has a route
    R-->>P: amount out, minimum, time, transaction
  else no route, or unreachable
    P->>L: quote
    L-->>P: amount out, minimum, time, transaction
  end
  Note over P: refused unless the transaction and the approval name that router's contract
  opt token source, allowance short
    P->>W: approve the router for the amount
    W->>S: approve
  end
  Note over P: a quote past its expiry is asked for again first
  P->>W: send the quoted transaction
  W->>S: swap, or deposit for the relayer
  alt same chain
    S-->>P: receipt, funds at the recipient
  else two chains
    loop every 6 s, up to 10 min
      P->>R: status (tx hash)
      R-->>P: pending, filled or refunded
    end
    D-->>P: funds at the recipient
  end
```

Router API is KyberSwap on one chain and Across on two. Each router's contract
is one address on both chains, held in `src/config.ts`. A quote is refused
unless its transaction and its approval name the contract of the router that
answered, and its value is the amount entered for a coin and zero for a token.
A quote refused that way is shown; it is not replaced by another router's.
Approvals are for the amount, not unlimited.

A toggle above the form, Bridge or Swap, picks which of the two the page
does; Bridge is the default. In Bridge the pickers offer only a Zenon token
and its EVM counterpart. In Swap they offer only EVM assets. Each mode comes
back to the pair it last showed. The mode is shared state
(`src/state/swap.ts`) because the banners follow it: in Swap the bridge-down
banner is hidden, and on entering Swap the page asks each router something
cheap (`checkRouters`: a KyberSwap route, Across's route list, LI.FI's chain
list, none of them a quote). If neither kind of swap has a router that
answers, or only one kind has, a banner says so. A pair with no route reads
"No route found" on the button.

What changes on the page for a swap: Syrius is not asked for, the bridge's
terms are not asked for, the time shown is the quote's (seconds, not the
bridge's half hour), the recipient is an EVM address and can still be a custom
one, the bridge-down block does not apply, the details list the route, the
minimum received and the fee in dollars, and the form says when the swap costs
more than fees ([below](#prices)).

Either amount can be typed. Typing the amount to receive fills in the amount
to send. On a bridge leg that is the fee or bonus worked backwards: the
smallest amount that delivers it, moved to the roundest amount that delivers
the same (2 rather than 1.99999999 for 1.94 after 3%). The routers only price
an input, so a swap prices a first guess (the rate of the last quote for the
pair, else dollar prices, else one whole token), scales the input by the rate
that comes back and asks again, at most four times, until the output covers
the typed amount by no more than 0.1%. Inputs are rounded up to six
significant digits. That last quote is the one shown and sent; it is not
asked for again when its input lands in the amount box. It usually takes two
quotes.

Limits. The quote is asked for when an input settles, not on a timer: the
routers are unkeyed and rate limited (LI.FI allows 75 quotes per two hours).
An Across quote is good for about half a minute, so it is usually asked for
again on send; a worse one is shown before anything is signed. KyberSwap
refuses a few well-known addresses, anvil's first account among them, and such
a sender falls back to LI.FI. A swap is not a bridge request, so Activity does
not list it: toasts show progress in the sending tab. Its original source payload and hash
remain in the durable journal after reload; receiving-chain status still needs
separate canonical evidence.

## Prices

Both amounts carry a dollar estimate, and the details list each token's price.
`fetchPrice` in `src/core/swap.ts` reads LI.FI's token list (`/token`, 100
lookups a minute unkeyed), kept for five minutes per token. A Zenon token is
priced by the EVM token the bridge pairs it with on Ethereum, whichever chain
it goes to: ZNN by wZNN there. wZNN on BNB Chain has next to no market, and on
2026-12-23 the list had it at $0.0000000001 and, hours later, at ten times ZNN.
A token LI.FI does not list shows no estimate. Nothing is quoted, limited or
sent by these numbers.

A swap compares its two sides, and there the list will not do for a token with
a pool or two. That day it had wZNN 3% too high and wQSR at three times what the
pools paid, and Across valued wQSR the same. So in a swap a token is priced by
its pools: `fetchPoolPrice` asks KyberSwap what a hundredth of the
chain's coin buys and what that is worth. Coins stay with the list. A token
KyberSwap gives no figure for shows no estimate in a swap.

The difference between the two sides is what the swap costs, whichever router
quoted it. The form shows it from 1% on and warns from 5% on. Small swaps cost
0.1% to 0.9% that day, 1 ETH into wZNN 5% and 5 ETH 21%. The warning holds
nothing back: the minimum received is what the transaction itself enforces.

## Router qualification boundary

The price comparisons above are dated upstream observations, not a new qualification result. Router calldata and cross-chain status remain external-service assertions. A source transaction receipt alone does not establish delivery on the receiving chain. The original-operation journal and receipt validation apply to swap approvals and sends; real router, wallet and destination outcomes require separate acceptance.

## Design

Zenon design tokens transcribed into `src/style.css` (Tailwind 4, CSS-first),
self-hosted Space Grotesk and JetBrains Mono, Lucide icons. Rules from
`webdesign-lab/RULES.md`: amounts and ids mono and tabular, status as icon plus
word, the plasma gradient once per view on the main action, light and dark, one
700 px breakpoint, 44 px hit areas, nothing from a CDN, and motion that always
runs.

The shape is the owner's brief of 2026-10-12, after stargate.finance, and it
is written down as `webdesign-lab/RULES.md` section 11, "The transfer shape",
so that a refactor of this app or a new app of the same kind keeps it. In
short:

- Glass cards (24 px radius, 88% surface, 10 px blur) over a seeded canvas
  starfield that the pointer lights; controls 14 px, buttons full pills.
- One 440 px column: a From card and a To card with a round reverse button on
  the seam, the amount mono at 30 px, a dollar estimate under each.
- Every token icon carries its chain's badge. A picker row is one asset on one
  chain; each side has its own picker, with no filters, and a valid default
  pair is always selected.
- A Bridge or Swap toggle above the form, a segmented pill, that narrows the
  pickers and the banners to the mode.
- One main button that says what is missing, then the action. Cost and steps
  in a collapsed Details list. Rare controls behind Advanced and the wallet
  menu.
- Every error goes through `src/core/errors.ts` before it is shown: a few
  plain words, "Declined in wallet" for any refusal.


## Decisions

| Decision | Why |
|---|---|
| No znn-ts-sdk | It pulls ethers 5 and Node polyfills; the noble-based primitives from the ptlc lab are a few hundred lines |
| WebSocket to the node | Public nodes speak it, it carries the subscription, and it needs no CORS preflight |
| Hash routes | Pages has no SPA fallback |
| Large integers parsed as strings | go-zenon sends some amounts as bare JSON numbers past 2^53 (`parseJsonSafe`) |
| Referral suffix is the decoded address | The orchestrator parses it as an address; the original sent the mangled code on a first visit |
| `affiliate.html` follows only http(s) | The original followed any `originURL`, including `javascript:` |
