# Unconfirmed sends

Before it asks a wallet to sign, the page writes the send down: chain,
account, contract, calldata and amount, in `bridge.operations.v1` in this
browser. If the wallet never answers, the page still knows exactly what it
asked for, and holds back the same send from that account and chain until the
first one is accounted for. A wallet timeout, a lost reply or a missing receipt
does not prove the send was rejected: it may still land.

The browser keeps transaction details only, never keys or seed phrases.

```mermaid
sequenceDiagram
  participant P as Page
  participant W as Wallet
  participant C as Chain

  Note over P: writes the send down first
  P->>W: sign and send
  alt wallet returns a hash
    W-->>P: hash
    Note over P: Sent
    P->>C: receipt?
    C-->>P: confirmed or reverted
    opt sped up or cancelled in the wallet
      C-->>P: another transaction used its nonce
      Note over P: settled by that one, account free
    end
    opt the wallet put other details under that hash
      C-->>P: mined, but not what was asked
      Note over P: Changed, held until you have looked at it
    end
  else wallet declines
    W-->>P: rejected
    Note over P: resolved, nothing was sent
  else wallet signed something else
    W-->>P: different details
    Note over P: Differs, held until wallet support explains
  else no reply
    Note over P: No reply, same send held back
    opt the wallet's history shows a hash
      P->>C: Check with that hash
      C-->>P: matching transaction, or none yet
    end
    opt no hash anywhere, after one minute
      Note over P: Dismiss, once the box is ticked
    end
  end
```

## What to do

1. Open **Activity**. Sends the wallet never confirmed are listed under
   **Unconfirmed**.
2. Look for the send in the wallet's pending transactions and history.
3. If the wallet shows a hash, paste it and press **Check**. The page accepts
   it only if the transaction is the one it asked for: same account, chain,
   contract, calldata and amount. A Zenon block must also match its computed
   hash, public key, signature and confirmation. An EVM transaction needs a
   receipt on a canonical block and two confirmations. That proves the send
   landed, not that the bridge has finished the transfer.
4. If the wallet shows nothing, close its prompt, wait a minute, tick **Not in
   my wallet's pending or history** and press **Dismiss**. The record stays,
   across reloads. The identical send stays held back, even with a fresh quote
   or another router; [some calls](#what-a-dismissal-allows) can be made again. A
   different send is allowed. If the original hash turns up later, the hold comes
   back until that transaction is checked.
5. If you sped it up or cancelled it in the wallet, see
   [below](#when-the-wallet-replaced-it). If you changed it there before
   sending, such as an approval's amount, see
   [further down](#when-the-wallet-changed-it).
6. Do not send again to make up for an unknown outcome. Do not take a hash from
   a similar entry in an address's history: only the original wallet request's
   hash counts, or that of the transaction your wallet replaced it with.

| Shown | Stored as | Means | What clears it |
|---|---|---|---|
| In wallet | `awaiting-wallet` | The wallet prompt is open | The wallet's reply |
| No reply | `unknown` | The outcome is not known | Check with the hash, or Dismiss after a minute when there is none |
| Sent | `submitted` | The hash is known, the receipt is not | Check, or proof that another transaction took its place |
| Changed | as before | The transaction under that hash, or the one that took its place, is mined with other details than the page asked for | You, once you have looked at it |
| Differs | `mismatch` | Syrius answered with another block than the page asked for | Nothing in the page: wallet support and a maintainer |

Confirmed, reverted, declined and cancelled sends leave the list. An approval must also
show the allowance, adding liquidity must show the LP balance rise, and an EVM
redeem must show its step, before the page treats them as done.

## When the wallet replaced it

**Speed up** and **Cancel** send another transaction with the same nonce. An
account uses each nonce once, so when the other one is mined the original can
never land. That is the proof the page asks for: a transaction from the same
account, with the original's nonce, on a canonical block with two
confirmations and at least twelve seconds of chain on top. The original's
absence proves nothing, and one that is merely pending stays held.

| The new transaction | The send is | Stored as |
|---|---|---|
| Makes the same call and succeeds | Confirmed, under the new hash | `confirmed` |
| Makes the same call and reverts | Reverted | `reverted` |
| Is a cancel, an empty transaction, or another send of this page | Cancelled; the same send may be made again | `replaced` |
| Does anything else | Changed: held until [you have looked at it](#when-the-wallet-changed-it) | as before, then `replaced` |

The last row is there because the wallet may have changed the send before it
went out, and then sped that up. Such a transaction did land. It is not the one
the page asked for, and it is not a cancel either.

Once settled or closed, each keeps the original hash and names the new one
(`replacedBy`), and the account is free again. Activity shows the new hash under
**Changed in your wallet** for a week, and an unwrap's row moves to it.

The page notes the original's nonce while the network still has the
transaction, and looks for the new one on every refresh, so this usually needs
nothing from you. When it doesn't settle by itself, **Check** says why:

| Check says | Means | What to do |
|---|---|---|
| Not confirmed yet | The network has it | Wait |
| The network dropped it, but it can still land | Its nonce is unused | Cancel it in the wallet. Anything else you send from that account there settles it too, once you have looked at it |
| Another transaction took its place | The nonce is used, but the RPC no longer keeps the state that says by what (about 20 minutes on the default Ethereum RPC) | Paste the new hash |
| The network doesn't have it | The page never saw its nonce: it went through a private relay, or was sent before the page noted nonces | Paste the new hash. It counts when it makes the same call, was mined after this one was sent and is not another send of this page |
| This RPC can't say | It refused to look the hash up, as BNB Chain's default one does with a hash it doesn't know | Connect the wallet that sent it: the page then asks the wallet's RPC |

If another transaction took its place or the network doesn't have it, and there
is no new hash to paste, tick **My wallet shows it failed, cancelled or
replaced** and press **Dismiss**, ten minutes after the send at the earliest.
As with a send that has no hash, the record stays, the identical send stays
held back, and the hold returns, in every tab, if the original turns up. The
page asks the network once more before it dismisses. A wallet that leaves a
question without an answer for ten seconds counts as not answering: the page
says so and dismisses nothing. Unlock it and try again.

## When a Zenon send never arrives

Syrius may return a hash for a block that never reached the network. **Check**
then says **This node doesn't have it**. The page asks only a node that is up to
date and on the network the send was made on, and a block that is in no momentum
yet counts as there. Look in the wallet's history, tick
**Not in my wallet's pending or history** and press **Dismiss**, ten minutes
after the send at the earliest. A wrap's row in Activity then ends as
**Dismissed**. If the block turns up later, the hold comes back until it is
confirmed.

## What a dismissal allows

A dismissed send may still land, so the page doesn't make the same one again:
a wrap, an unwrap, a stake or a swap would then be made twice, and an approval
that lands late leaves an allowance you don't expect. Change the amount if you
need another one.

Some calls move nothing the second time, and those can be sent again:

- a **redeem** on the EVM side: the bridge contract pays each request once, and
  only after its two steps;
- on Zenon, every call the page makes without an amount: **redeem**, **cancel a
  stake** and **collect rewards**.

## When the wallet changed it

Some wallets let you edit an approval's amount before you sign, and a smart
account may send through a relayer. The transaction then has the hash the
wallet gave the page, but not the calldata, contract, amount or account the
page asked for. While it is pending it is held like any other. Once it is
mined, on a canonical block with two confirmations, Activity says **Your wallet
sent different details** and links it. When you also sped it up, another hash
took its place: Activity then says **Your wallet sent something else in its
place** and links that one.

The page does not close such a send by itself, because what came of it is for
you to see. Look at the transaction, tick **I checked what this transaction
did** and press **Close**. There is nothing to wait for: a mined transaction
has used up that wallet request, and what the page asked for never became one.
That is also why the same send may be made again, which is the way on when an
approval came out too low. The one exception: when the page never saw the
original on the network, it can't tell that a new hash with other details took
its place. Then only **Dismiss** is left, and the identical send stays held back;
choose another amount. The record is stored as `replaced` with the time you
closed it (`alteredAt`), and the new hash if there was one (`replacedBy`).

An unwrap's row then ends as **Changed**, unless the receipt holds that very
unwrap, as a relayed one does: then it goes on.

## Another tab

Web Locks keep two tabs from raising wallet prompts at once. A browser without
them, or a page on plain HTTP, cannot sign. While another tab holds a prompt,
Dismiss is refused until that prompt closes. The other way round, a Dismiss
that waits for the network keeps nobody from sending. A reply that arrives late
is recorded against the original send, whichever screen, account or chain is
showing by then.

## When saved history can't be read

Sending pauses. Activity then offers **Download and reset**: it saves the
unreadable record to a file, then clears it, and sending resumes. Keep that
file, and keep it private: it holds addresses, amounts, recipients and node
details. The reset lifts the hold on anything the record held, so check the
wallet's history before sending the same thing again. The button only appears
when the stored record fails to read; a readable one is never offered it.

## Swaps

A swap's approval and send keep the quote with them: assets, recipient, amount,
minimum out and expiry. A confirmed swap proves the source transaction only.
The router's status is not a receipt on the receiving chain.

## Limits

Address history reads at most 100 pages of 100 entries. A count that changes
while reading gives an error, not a partial list. Checking a send by its hash
does not depend on that history. Unresolved sends are always kept; only old
resolved ones are trimmed. Activity rows saved before the Zenon chain was
recorded are taken to be on the build's chain; check their real chain before
using them elsewhere. A change of chain or account drops cached reads, and a
redeem needs a fresh read.
