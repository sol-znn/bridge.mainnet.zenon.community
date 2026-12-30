<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Download } from '@lucide/vue'
import StatusChip from './StatusChip.vue'
import { operations, dismissed, droppable, needsLook, repeatable, reviewAlteredOperation, reviewDroppedOperation, reviewHashlessOperation, rawJournal, resetUnreadableJournal, DROPPED_REVIEW_DELAY_SECONDS, UNKNOWN_REVIEW_DELAY_SECONDS, sentAt, type Operation } from '../state/operations.ts'
import type { EvmOutcome } from '../state/reconcile.ts'
import { api, node, nodeIsCurrent } from '../state/zenon.ts'
import { readClient } from '../evm/client.ts'
import { walletForReads } from '../state/evm.ts'
import { nodeContext } from '../state/bridge.ts'
import { activity, refreshActivity } from '../state/activity.ts'
import { toast, toastError } from '../state/toasts.ts'
import { evmChain, evmTxUrl, zenonNetworkName } from '../config.ts'
import { duration } from '../core/format.ts'
import type { Tone } from '../core/status.ts'

const unresolved = computed(() => operations.entries.filter((r) => ['awaiting-wallet', 'unknown', 'submitted', 'mismatch'].includes(r.state)))
const hashes = ref<Record<string, string>>({})
const busy = ref<Record<string, boolean>>({})
const messages = ref<Record<string, string>>({})
const outcomes = ref<Record<string, EvmOutcome>>({})
const acknowledged = ref<Record<string, boolean>>({})
const now = ref(Math.floor(Date.now() / 1000))
let timer: ReturnType<typeof setInterval>
onMounted(() => { timer = setInterval(() => { now.value = Math.floor(Date.now() / 1000) }, 1000) })
onUnmounted(() => clearInterval(timer))

const KIND: Record<string, string> = { 'zenon-send': 'Send', approve: 'Approval', unwrap: 'Unwrap', redeem: 'Redeem', swap: 'Swap', 'swap-approval': 'Approval', 'liquidity-approval': 'Approval', 'add-liquidity': 'Add liquidity' }
const STATE: Record<string, { tone: Tone; label: string }> = {
  'awaiting-wallet': { tone: 'wait', label: 'In wallet' },
  unknown: { tone: 'warn', label: 'No reply' },
  submitted: { tone: 'wait', label: 'Sent' },
  mismatch: { tone: 'danger', label: 'Differs' },
}
const kindOf = (o: Operation) => KIND[o.kind] ?? o.kind
const chainOf = (o: Operation) => (o.source === 'zenon' ? `${zenonNetworkName(o.chainId)} ${o.chainId}` : evmChain(o.chainId).name)
// A send the wallet replaced went on under another hash, ended there, or was
// something else all along. Said for a week, because the wallet's own history
// is where people look first.
const replaced = computed(() => operations.entries.filter((r) => (r.replacedBy || r.alteredAt) && now.value - r.createdAt < 7 * 86_400).reverse())
const CHANGED = { tone: 'warn' as Tone, label: 'Changed' }
const ENDED: Record<string, { tone: Tone; label: string }> = {
  confirmed: { tone: 'ok', label: 'Sped up' },
  reverted: { tone: 'danger', label: 'Reverted' },
  replaced: { tone: 'dim', label: 'Cancelled' },
}
// Mined, that is final: said without being asked, and it stays said.
const mined = (o: Operation) => [outcomes.value[o.id], activity.checks[o.id]].find(needsLook)
const altered = (o: Operation) => !!mined(o)
// What to look at: the transaction under the send's own hash, or the one that took its place.
const linked = (o: Operation) => (mined(o) === 'superseded' && o.holder) || o.hash
const stateOf = (o: Operation) => altered(o) ? CHANGED : STATE[o.state] ?? { tone: 'dim' as Tone, label: o.state }
const FOUND: Record<Exclude<EvmOutcome, 'resolved'>, string> = {
  pending: 'Not confirmed yet. Check again later.',
  open: 'The network dropped it, but it can still land. Cancel it in your wallet.',
  displaced: 'Another transaction took its place. Paste that hash.',
  missing: "The network doesn't have it. Paste the new hash if your wallet shows one.",
  altered: 'Your wallet sent different details. Look at the transaction, then close this.',
  superseded: 'Your wallet sent something else in its place. Look at the transaction, then close this.',
  unsure: "This RPC can't say. Connect the wallet you sent it with and check again.",
}
const TICK = { altered: 'I checked what this transaction did', dropped: 'My wallet shows it failed, cancelled or replaced', hashless: "Not in my wallet's pending or history" }
const tickOf = (o: Operation) => TICK[!o.hash || o.source === 'zenon' ? 'hashless' : altered(o) ? 'altered' : 'dropped']
// A tick is for the statement it stood next to, not for the one a check puts in its place.
const tickKey = (o: Operation) => `${o.id} ${tickOf(o)}`
const reader = (o: Operation) => readClient(o.chainId, walletForReads())
const DISMISSED = { repeat: 'Dismissed. You can send it again.', hold: 'Dismissed. The same send stays blocked.' }
const dismissal = (o: Operation) => DISMISSED[repeatable(o) ? 'repeat' : 'hold']
const landed = (o: Operation) => o.replacedBy ?? o.hash!
const canReview = (o: Operation) => (altered(o) || !dismissed(o)) && !o.reportedHashes?.length && (o.hash ? ['unknown', 'submitted'].includes(o.state) && (altered(o) || droppable(outcomes.value[o.id])) : o.state === 'unknown')
const reviewIn = (o: Operation) => altered(o) ? 0 : (o.hash ? sentAt(o) + DROPPED_REVIEW_DELAY_SECONDS : o.createdAt + UNKNOWN_REVIEW_DELAY_SECONDS) - now.value

/** Only a node that is up to date and on the send's own network can say that the network lacks it. */
function zenonFor(o: Operation) {
  if (o.chainId !== node.chainId || !nodeIsCurrent()) throw new Error('Connect to the Zenon network it was sent on')
  return api.value
}

async function review(operation: Operation) {
  busy.value[operation.id] = true
  try {
    const sure = acknowledged.value[tickKey(operation)] === true
    if (operation.hash) {
      const { checkZenon, reconcileEvm } = await import('../state/reconcile.ts')
      const check = async (o: Operation) => (outcomes.value[o.id] = o.source === 'zenon' ? await checkZenon(zenonFor(o), o) : await reconcileEvm(reader(o), o))
      if (altered(operation)) { await reviewAlteredOperation(operation.id, sure, check); return void refreshActivity() }
      await reviewDroppedOperation(operation.id, sure, check)
    } else await reviewHashlessOperation(operation.id, sure)
    messages.value[operation.id] = dismissal(operation)
  } catch (error) { toastError(error) }
  finally { busy.value[operation.id] = false }
}
async function reconcile(operation: Operation) {
  const context = nodeContext(), a = api.value
  const current = () => context === nodeContext() && a === api.value
  busy.value[operation.id] = true
  try {
    const { checkZenon, reconcileEvm, reconcileReplacement } = await import('../state/reconcile.ts')
    const typed = hashes.value[operation.id]?.trim(), hash = operation.hash ?? typed
    if (operation.state === 'mismatch') throw new Error('Wallet sent different details. Contact wallet support.')
    if (operation.source === 'zenon') {
      const outcome = await checkZenon(zenonFor(operation), operation, hash, current)
      if (operation.hash) outcomes.value[operation.id] = outcome
      messages.value[operation.id] = outcome === 'resolved' ? 'Confirmed' : outcome === 'missing' ? "This node doesn't have it. Look in your wallet's history." : FOUND.pending
    } else {
      const outcome = operation.hash && typed
        ? await reconcileReplacement(reader(operation), operation, typed, current)
        : await reconcileEvm(reader(operation), operation, hash, current)
      outcomes.value[operation.id] = outcome
      messages.value[operation.id] = outcome === 'resolved' ? 'Confirmed' : FOUND[outcome]
    }
    // This row has its answer. Its buttons don't wait for the whole history.
    void refreshActivity()
  } catch (error) { toastError(error) }
  finally { busy.value[operation.id] = false }
}

const unreadable = computed(() => operations.error.startsWith("Saved history can't be read"))
function exportAndReset() {
  const text = rawJournal()
  if (text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `bridge-history-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  if (resetUnreadableJournal()) toast('History reset', 'ok')
  else toast("History still can't be read", 'danger')
}
</script>

<template>
  <section v-if="operations.error || unresolved.length" class="panel p-4" aria-label="Unconfirmed sends" data-testid="operation-recovery">
    <h2 class="font-semibold">Unconfirmed</h2>
    <p v-if="unresolved.some((o) => !altered(o))" class="mt-1 text-sm text-soft">Your wallet didn't confirm these. They may still be sent.</p>
    <div v-if="operations.error" class="mt-2 flex flex-wrap items-center gap-3 text-sm text-danger">
      <span class="flex-1">{{ operations.error }}</span>
      <button v-if="unreadable" class="btn btn-sm" data-testid="journal-reset" @click="exportAndReset"><Download :size="14" />Download and reset</button>
    </div>
    <div v-for="operation in unresolved" :key="operation.id" class="mt-3 grid min-w-0 gap-2 border-t border-line pt-3">
      <div class="flex flex-wrap items-center gap-2 text-sm">
        <span class="font-medium">{{ kindOf(operation) }}</span>
        <span class="text-dim">{{ chainOf(operation) }}</span>
        <StatusChip v-bind="stateOf(operation)" />
      </div>
      <a v-if="operation.source === 'evm' && operation.hash && evmTxUrl(operation.chainId, linked(operation)!)" :href="evmTxUrl(operation.chainId, linked(operation)!)" target="_blank" rel="noopener" class="mono break-all text-xs text-soft hover:text-fg">{{ linked(operation) }}</a>
      <code v-else-if="operation.hash" class="break-all text-xs text-soft">{{ linked(operation) }}</code>
      <label v-if="operation.state !== 'mismatch' && !altered(operation) && (!operation.hash || operation.source === 'evm')" class="grid gap-1 text-sm"><span class="text-dim">{{ operation.hash ? 'New hash, if you sped it up or cancelled it' : 'Transaction hash, if your wallet shows one' }}</span><input v-model="hashes[operation.id]" class="field mono text-xs" autocomplete="off" spellcheck="false" :disabled="operation.state === 'awaiting-wallet' || busy[operation.id]" /></label>
      <div v-if="operation.state !== 'mismatch' && !altered(operation)" class="flex flex-wrap gap-2">
        <button class="btn btn-sm" :disabled="operation.state === 'awaiting-wallet' || busy[operation.id]" @click="reconcile(operation)">{{ busy[operation.id] ? 'Checking' : 'Check' }}</button>
      </div>
      <p v-if="operation.state === 'mismatch'" class="text-sm text-danger">Wallet sent different details. Contact wallet support.</p>
      <p v-else-if="altered(operation)" class="text-sm text-warn" role="status">{{ FOUND[mined(operation) === 'superseded' ? 'superseded' : 'altered'] }}</p>
      <div v-if="canReview(operation)" class="grid gap-2 text-sm" data-testid="hashless-review">
        <label class="flex items-start gap-2"><input v-model="acknowledged[tickKey(operation)]" type="checkbox" :disabled="busy[operation.id]" data-testid="hashless-review-ack" class="mt-0.5 accent-[var(--znn)]" /><span>{{ tickOf(operation) }}</span></label>
        <button class="btn btn-sm justify-self-start" data-testid="hashless-review-action" :disabled="!acknowledged[tickKey(operation)] || busy[operation.id] || reviewIn(operation) > 0" @click="review(operation)">
          {{ reviewIn(operation) > 0 ? `Dismiss in ${duration(reviewIn(operation))}` : altered(operation) ? 'Close' : 'Dismiss' }}
        </button>
      </div>
      <p v-if="dismissed(operation) && !messages[operation.id] && !altered(operation)" class="text-sm text-soft">{{ dismissal(operation) }}</p>
      <p v-if="messages[operation.id] && !altered(operation)" class="text-sm text-soft" role="status">{{ messages[operation.id] }}</p>
    </div>
  </section>
  <section v-if="replaced.length" class="panel p-4" aria-label="Replaced sends" data-testid="operation-replaced">
    <h2 class="font-semibold">Changed in your wallet</h2>
    <div v-for="operation in replaced" :key="operation.id" class="mt-3 grid min-w-0 gap-2 border-t border-line pt-3">
      <div class="flex flex-wrap items-center gap-2 text-sm">
        <span class="font-medium">{{ kindOf(operation) }}</span>
        <span class="text-dim">{{ chainOf(operation) }}</span>
        <StatusChip v-bind="operation.alteredAt ? CHANGED : ENDED[operation.state]" />
      </div>
      <a v-if="evmTxUrl(operation.chainId, landed(operation))" :href="evmTxUrl(operation.chainId, landed(operation))" target="_blank" rel="noopener" class="mono break-all text-xs text-soft hover:text-fg">{{ landed(operation) }}</a>
      <code v-else class="break-all text-xs text-soft">{{ landed(operation) }}</code>
    </div>
  </section>
</template>
