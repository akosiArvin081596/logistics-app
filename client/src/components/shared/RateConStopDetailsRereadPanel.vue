<template>
  <!-- The re-read of loads in progress: Preview, the readings to check, Apply. Below the switch on Data issues. -->
  <div class="rr-panel" data-testid="reread-panel">
    <h3 class="rr-title">{{ TITLE }}</h3>
    <p class="rr-blurb">{{ BLURB }}</p>
    <p v-if="loaded && !view.denyListLoaded" class="rr-note" role="note">{{ DENY_LIST_TEXT }}</p>
    <template v-else-if="loaded">
      <p v-if="!view.geminiConfigured" class="rr-note" role="note">{{ GEMINI_OFF_TEXT }}</p>
      <p v-if="!view.driveConfigured" class="rr-soft">{{ DRIVE_OFF_TEXT }}</p>
      <p v-if="!view.switchOn" class="rr-soft" data-testid="reread-switch-off">{{ SWITCH_OFF_TEXT }}</p>
    </template>

    <div class="rr-actions">
      <button type="button" class="rr-btn" data-testid="reread-preview" :disabled="!canPreview" @click="onPreview">
        {{ view.run.status === 'running' ? 'Preview is reading…' : 'Preview' }}
      </button>
      <a
        class="rr-btn rr-btn-ghost"
        :class="{ 'is-off': !view.loads.length }"
        :href="EXPORT_URL"
        download
        data-testid="reread-export"
        :aria-disabled="view.loads.length ? 'false' : 'true'"
        @click="onExport"
      >{{ EXPORT_LABEL }}</a>
    </div>

    <template v-if="loaded">
      <p class="rr-meta" data-testid="reread-run">{{ runLine }}</p>
      <p v-if="view.run.status !== 'none'" class="rr-meta" data-testid="reread-totals">{{ totalsLine }}</p>
      <p class="rr-meta" data-testid="reread-budget">{{ budgetLine }}</p>
      <p class="rr-meta" data-testid="reread-sweep">{{ sweepLine }}</p>
    </template>
    <p v-if="error" class="rr-error" role="alert">{{ error }}</p>

    <section v-if="pending.length" class="rr-block" aria-label="Would gain stop details" data-testid="reread-pending">
      <div class="rr-block-head">
        <label class="rr-tick-all">
          <input type="checkbox" :checked="allTicked" :disabled="busy" @change="tickAll($event.target.checked)" />
          <span>Would gain stop details ({{ pending.length }})</span>
        </label>
        <div class="rr-apply-buttons">
          <button type="button" class="rr-btn" data-testid="reread-apply-ticked" :disabled="busy || !tickedIds.length" @click="ask(true)">Apply ticked ({{ tickedIds.length }})</button>
          <button type="button" class="rr-btn" data-testid="reread-apply-all" :disabled="busy" @click="ask(false)">Apply all ({{ pending.length }})</button>
        </div>
      </div>
      <div v-if="confirming" class="rr-confirm" aria-live="polite" data-testid="reread-confirm">
        <p>{{ confirmLine }}</p>
        <div class="rr-apply-buttons">
          <button type="button" class="rr-btn rr-btn-go" data-testid="reread-confirm-publish" :disabled="busy" @click="onApply">Publish</button>
          <button type="button" class="rr-btn rr-btn-ghost" :disabled="busy" @click="confirming = null">Cancel</button>
        </div>
      </div>
      <ul class="rr-loads">
        <li v-for="l in pending" :key="l.loadId" class="rr-load" :data-load="l.loadId">
          <label class="rr-load-head">
            <input
              type="checkbox"
              :checked="tickedIds.includes(l.loadId)"
              :disabled="busy"
              :aria-label="`Tick ${l.loadId}`"
              @change="tickOne(l.loadId, $event.target.checked)"
            />
            <strong class="rr-mono">{{ l.loadId }}</strong>
            <span class="rr-dim">{{ l.month }}</span>
          </label>
          <p class="rr-file">{{ fileText(l.file) }}</p>
          <p class="rr-gain">{{ gainText(l.gain) }}</p>
          <ul class="rr-stops">
            <li v-for="s in l.stops" :key="s.seq" class="rr-mono">{{ stopLine(s) }}</li>
          </ul>
          <p v-if="l.gain && l.gain.equipment" class="rr-line">Equipment: {{ l.gain.equipment }}</p>
          <ul v-if="l.gain && l.gain.gear.length" class="rr-gear" aria-label="Gear lines">
            <li v-for="(g, i) in l.gain.gear" :key="i">{{ g }}</li>
          </ul>
        </li>
      </ul>
    </section>

    <section v-if="waiting.length" class="rr-block" aria-label="Waiting to be read" data-testid="reread-waiting">
      <p class="rr-block-title">Waiting to be read ({{ waiting.length }})</p>
      <ul class="rr-compact">
        <li v-for="l in waiting" :key="l.loadId"><span class="rr-mono">{{ l.loadId }}</span>: {{ l.waitingText }}</li>
      </ul>
    </section>

    <section v-if="published.length" class="rr-block" aria-label="Published" data-testid="reread-published">
      <p class="rr-block-title">Published ({{ published.length }})</p>
      <p class="rr-mono rr-ids">{{ published.map((l) => l.loadId).join(', ') }}</p>
    </section>

    <section v-if="groups.length" class="rr-block" aria-label="Left out" data-testid="reread-skipped">
      <p class="rr-block-title">Left out</p>
      <ul class="rr-compact">
        <li v-for="g in groups" :key="g.reason" :data-reason="g.reason">
          {{ g.text }} ({{ g.loadIds.length }}): <span class="rr-mono rr-ids">{{ g.loadIds.join(', ') }}</span>
        </li>
      </ul>
    </section>

    <p v-if="view.lastApply" class="rr-applied" data-testid="reread-apply-log">{{ applyLine }}</p>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import { actorLabel } from '../../utils/sharedLogin'
import {
  STATE_URL, PREVIEW_URL, APPLY_URL, EXPORT_URL, CHANGED_EVENT, POLL_MS, TITLE, BLURB, DENY_LIST_TEXT, SWITCH_OFF_TEXT,
  DRIVE_OFF_TEXT, GEMINI_OFF_TEXT, EXPORT_LABEL, readState, runText, totalsText, budgetText, sweepText, fileText, gainText, stopLine,
  skippedGroups, applyLogText, confirmText, applyBody,
} from '../../lib/rateconStopDetailsReread.js'

// GET /api/admin/ratecon-stop-details/reread and its POSTs: Super Admin only, like the page it sits on.
const api = useApi()
const { show: toast } = useToast()

const view = ref(readState(null))
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const tickedIds = ref([])
const confirming = ref(null)

const when = (v) => (v ? fmtAppInstant(v) : 'an unknown time')
const pending = computed(() => view.value.loads.filter((l) => l.status === 'pending'))
const waiting = computed(() => view.value.loads.filter((l) => l.status === 'waiting'))
const published = computed(() => view.value.loads.filter((l) => l.status === 'published'))
const groups = computed(() => skippedGroups(view.value.loads))
const allTicked = computed(() => pending.value.length > 0 && tickedIds.value.length === pending.value.length)
const canPreview = computed(() => loaded.value && !busy.value && view.value.denyListLoaded && view.value.geminiConfigured && view.value.run.status !== 'running')
const runLine = computed(() => runText(view.value, when))
const totalsLine = computed(() => totalsText(view.value.totals))
const budgetLine = computed(() => budgetText(view.value.budget, when))
const sweepLine = computed(() => sweepText(view.value.sweep, when))
const applyLine = computed(() => applyLogText(view.value.lastApply, when, actorLabel))
const confirmLine = computed(() => (confirming.value ? confirmText(confirming.value.count, confirming.value.ticked) : ''))

// A ticked load that is no longer waiting to be published drops out of the choice.
watch(pending, (list) => {
  const ids = new Set(list.map((l) => l.loadId))
  tickedIds.value = tickedIds.value.filter((id) => ids.has(id))
})

async function load() {
  try {
    view.value = readState(await api.get(STATE_URL))
    loaded.value = true
    error.value = ''
  } catch (err) {
    error.value = (err && err.message) || "The re-read couldn't be loaded."
  }
}

function tickAll(on) {
  tickedIds.value = on ? pending.value.map((l) => l.loadId) : []
}

function tickOne(loadId, on) {
  const rest = tickedIds.value.filter((id) => id !== loadId)
  tickedIds.value = on ? [...rest, loadId] : rest
}

async function onPreview() {
  if (!canPreview.value) return
  busy.value = true
  error.value = ''
  try {
    view.value = readState(await api.post(PREVIEW_URL, {}))
    toast('The preview is reading the rate cons. Nothing is published until you apply.', 'success')
  } catch (err) {
    error.value = (err && err.message) || "The preview couldn't be started."
  } finally {
    busy.value = false
  }
}

function onExport(ev) {
  if (!view.value.loads.length) ev.preventDefault()
}

function ask(ticked) {
  confirming.value = { ticked, count: ticked ? tickedIds.value.length : pending.value.length }
}

async function onApply() {
  const choice = confirming.value
  if (!choice || busy.value) return
  busy.value = true
  error.value = ''
  try {
    // The preview on screen: a reading made after it is left for another look.
    const body = applyBody({ all: !choice.ticked, loadIds: tickedIds.value, shownAt: view.value.run.updatedAt })
    const res = await api.post(APPLY_URL, body)
    if (res && res.state) view.value = readState(res.state)
    const n = res && Array.isArray(res.published) ? res.published.length : 0
    const left = res && Array.isArray(res.skipped) ? res.skipped.length : 0
    toast(`${n} load${n === 1 ? '' : 's'} published${left ? `, ${left} left out` : ''}.`, 'success')
    confirming.value = null
    tickedIds.value = []
  } catch (err) {
    error.value = (err && err.message) || "The readings couldn't be published."
    // The preview moved on while it was on screen: show the one the server has now; nothing was published.
    if (err && err.code === 'PREVIEW_CHANGED') {
      if (err.data && err.data.state) view.value = readState(err.data.state)
      confirming.value = null
      tickedIds.value = []
    }
  } finally {
    busy.value = false
  }
}

// Another Super Admin's Preview or Apply, and each reading the preview makes, show here without a reload.
useSocketRefresh(CHANGED_EVENT, load)
let poll = null
watch(() => view.value.run.status, (status) => {
  clearInterval(poll)
  poll = status === 'running' ? setInterval(load, POLL_MS) : null
})
onBeforeUnmount(() => clearInterval(poll))
load()
</script>

<style scoped>
.rr-panel { margin-top: 1.1rem; padding-top: 1rem; border-top: 1px solid var(--border, #e5e7eb); }
.rr-title { margin: 0 0 0.4rem; font-size: 0.95rem; font-weight: 700; }
.rr-blurb { margin: 0 0 0.6rem; font-size: 0.82rem; color: var(--text-dim); line-height: 1.45; max-width: 52rem; }
.rr-note { margin: 0.35rem 0; font-size: 0.8rem; line-height: 1.45; color: #92400e; overflow-wrap: anywhere; }
.rr-soft { margin: 0.35rem 0; font-size: 0.8rem; line-height: 1.45; color: var(--text-dim); overflow-wrap: anywhere; }
.rr-error { margin: 0.35rem 0; font-size: 0.8rem; line-height: 1.45; color: #b91c1c; overflow-wrap: anywhere; }
.rr-actions, .rr-apply-buttons { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.rr-actions { margin: 0.6rem 0; }
.rr-btn { display: inline-flex; align-items: center; min-height: 2.25rem; padding: 0 0.85rem; border-radius: 0.45rem; border: 1px solid #1d4ed8; background: #1d4ed8; color: #fff; font-size: 0.84rem; font-weight: 600; cursor: pointer; text-decoration: none; }
.rr-btn:disabled { opacity: 0.55; cursor: default; }
.rr-btn-ghost { background: transparent; color: #1d4ed8; }
.rr-btn-ghost.is-off { opacity: 0.55; pointer-events: none; }
.rr-btn-go { background: #15803d; border-color: #15803d; }
.rr-meta { margin: 0.2rem 0; font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; overflow-wrap: anywhere; }
.rr-block { margin-top: 0.9rem; }
.rr-block-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
.rr-block-title { margin: 0 0 0.3rem; font-size: 0.85rem; font-weight: 600; }
.rr-tick-all { display: inline-flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; font-weight: 600; min-height: 2.25rem; }
.rr-confirm { margin: 0.6rem 0; padding: 0.7rem 0.8rem; border: 1px solid #f59e0b; border-radius: 0.5rem; background: #fffbeb; font-size: 0.82rem; line-height: 1.45; }
.rr-confirm p { margin: 0 0 0.5rem; }
.rr-loads { list-style: none; margin: 0.5rem 0 0; padding: 0; display: grid; gap: 0.6rem; }
.rr-load { padding: 0.6rem 0.75rem; border: 1px solid var(--border, #e5e7eb); border-radius: 0.5rem; min-width: 0; }
.rr-load-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; min-height: 2rem; }
.rr-file, .rr-gain, .rr-line { margin: 0.25rem 0 0; font-size: 0.8rem; line-height: 1.45; overflow-wrap: anywhere; }
.rr-dim, .rr-file { color: var(--text-dim); }
.rr-stops, .rr-gear, .rr-compact { margin: 0.3rem 0 0; padding-left: 1.1rem; font-size: 0.8rem; line-height: 1.5; overflow-wrap: anywhere; }
.rr-gear { color: #b91c1c; }
.rr-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; }
.rr-ids { overflow-wrap: anywhere; word-break: break-word; }
.rr-applied { margin: 0.9rem 0 0; padding: 0.55rem 0.75rem; border-radius: 0.5rem; background: #f0fdf4; color: #166534; font-size: 0.82rem; line-height: 1.45; overflow-wrap: anywhere; }
</style>
