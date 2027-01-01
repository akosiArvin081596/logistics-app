<template>
  <!-- C.H. Robinson plan emails: the switch, the nickname list and what the job read. Super Admin only. -->
  <div class="pe">
    <p :id="blurbId" class="pe-blurb">{{ BLURB }}</p>

    <fieldset class="pe-modes" :aria-describedby="blurbId" :disabled="busy || !loaded">
      <legend class="pe-legend">Mode</legend>
      <label v-for="m in MODES" :key="m.value" class="pe-mode" :class="{ on: panel.mode === m.value }">
        <input v-model="selected" type="radio" name="chr-plan-email-mode" :value="m.value" @change="pick" />
        <span class="pe-mode-word">{{ m.label }}</span>
        <span class="pe-mode-help">{{ m.help }}</span>
      </label>
    </fieldset>
    <div v-if="confirmingOn" class="pe-confirm" role="alertdialog" aria-label="Turn on C.H. Robinson plan emails">
      <span>{{ ON_CONFIRM }}</span>
      <button type="button" class="pe-btn pe-btn-primary" :disabled="busy" @click="setMode('on')">Turn on</button>
      <button type="button" class="pe-btn" :disabled="busy" @click="cancelOn">Cancel</button>
    </div>
    <p v-if="loaded && !loadError" class="pe-meta">{{ changedText }}</p>
    <p v-if="loaded && !loadError" class="pe-meta" data-testid="pe-last-run">{{ runText }}</p>
    <p v-if="loadError" class="pe-error" role="alert">{{ loadError }}</p>
    <p v-if="saveError" class="pe-error" role="alert">{{ saveError }}</p>

    <h4 class="pe-head">Nicknames</h4>
    <p v-if="loaded && !panel.nicknames.length" class="pe-meta">No nickname yet: no email matches until one is added.</p>
    <div v-if="panel.nicknames.length" class="pe-scroll">
      <table class="pe-table" aria-label="Nicknames">
        <thead><tr><th>Nickname</th><th>Driver</th><th><span class="pe-sr">Remove</span></th></tr></thead>
        <tbody>
          <tr v-for="n in panel.nicknames" :key="n.id">
            <td class="pe-mono">{{ n.nickname }}</td>
            <td>{{ n.driverName }}</td>
            <td class="pe-right">
              <button type="button" class="pe-btn" :disabled="busy" :aria-label="`Remove ${n.nickname}`" @click="removeNickname(n)">Remove</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <form class="pe-add" @submit.prevent="addNickname">
      <label class="pe-field">
        <span>Nickname</span>
        <input v-model="newNickname" type="text" maxlength="20" autocomplete="off" spellcheck="false" placeholder="As in the subject" />
      </label>
      <label class="pe-field">
        <span>Driver</span>
        <select v-model="newDriver">
          <option value="" disabled>Pick a driver</option>
          <option v-for="name in panel.drivers" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <button type="submit" class="pe-btn pe-btn-primary" :disabled="busy || !loaded || !newNickname.trim() || !newDriver">Add</button>
    </form>

    <h4 class="pe-head">Emails, last {{ panel.listDays }} days</h4>
    <p v-if="loaded && !groups.length" class="pe-meta">No plan email recorded.</p>
    <div v-for="g in groups" :key="g.key" class="pe-group" :data-group="g.key">
      <h5 class="pe-group-title">{{ g.title }} ({{ g.rows.length }})</h5>
      <div class="pe-scroll">
        <table class="pe-table">
          <thead>
            <tr><th>Received</th><th>Subject</th><th>Load</th><th>Driver</th><th>{{ g.key === 'person' ? 'Why' : 'First line' }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="e in g.rows" :key="e.id">
              <td class="pe-nowrap">{{ when(e.receivedAt) }}</td>
              <td class="pe-mono">{{ e.subject || '—' }}</td>
              <td class="pe-mono">{{ e.loadId || '—' }}</td>
              <td>{{ e.driverName || '—' }}</td>
              <td class="pe-wrap">
                <template v-if="g.key === 'person'">
                  <span>{{ e.reasonText }}</span>
                  <span v-if="e.instruction" class="pe-line">{{ e.instruction }}</span>
                </template>
                <span v-else class="pe-line">{{ e.instruction || '—' }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <p v-if="ignoredLine" class="pe-meta">{{ ignoredLine }}</p>
  </div>
</template>

<script setup>
import { computed, ref, useId } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import { actorLabel } from '../../utils/sharedLogin'
import {
  ADMIN_URL, MODE_URL, NICKNAMES_URL, CHANGED_EVENT, BLURB, MODES, ON_CONFIRM,
  readPanel, groupsOf, ignoredText, modeChangedText, lastRunText,
} from '../../lib/chrPlanEmail.js'

// GET /api/admin/chr-plan-email and its writes: Super Admin only, like the page it sits on.
const api = useApi()
const { show: toast } = useToast()
const blurbId = useId()

const panel = ref(readPanel(null))
// The radio picked: what the server holds, except while On waits for its confirm.
const selected = ref('off')
const loaded = ref(false)
const busy = ref(false)
const loadError = ref('')
const saveError = ref('')
const confirmingOn = ref(false)
const newNickname = ref('')
const newDriver = ref('')

const when = (v) => fmtAppInstant(v)
const changedText = computed(() => modeChangedText(panel.value, { label: actorLabel, when }))
const runText = computed(() => lastRunText(panel.value, { when }))
const groups = computed(() => groupsOf(panel.value.emails))
const ignoredLine = computed(() => ignoredText(panel.value.ignored, panel.value.listDays))

function show(answer) {
  panel.value = readPanel(answer)
  if (!confirmingOn.value) selected.value = panel.value.mode
  loaded.value = true
  loadError.value = ''
}

async function load() {
  try {
    show(await api.get(ADMIN_URL))
  } catch (err) {
    loadError.value = (err && err.message) || 'The plan emails could not be read.'
  }
}

// On asks first; Off and Preview are sent at once.
function pick() {
  saveError.value = ''
  if (selected.value === panel.value.mode) {
    confirmingOn.value = false
    return
  }
  if (selected.value === 'on') {
    confirmingOn.value = true
    return
  }
  confirmingOn.value = false
  setMode(selected.value)
}

function cancelOn() {
  confirmingOn.value = false
  selected.value = panel.value.mode
}

async function write(fn, done) {
  if (busy.value) return false
  busy.value = true
  saveError.value = ''
  try {
    show(await fn())
    if (done) toast(done, 'success')
    return true
  } catch (err) {
    saveError.value = (err && err.message) || 'The change could not be saved.'
    return false
  } finally {
    busy.value = false
  }
}

// A refused change shows the server's words and puts the radios back on what it holds.
async function setMode(mode) {
  confirmingOn.value = false
  const label = (MODES.find((m) => m.value === mode) || {}).label || mode
  await write(() => api.put(MODE_URL, { mode }), `C.H. Robinson plan emails: ${label}.`)
  selected.value = panel.value.mode
}

async function addNickname() {
  const ok = await write(() => api.post(NICKNAMES_URL, { nickname: newNickname.value, driverName: newDriver.value }), 'Nickname added.')
  if (ok) {
    newNickname.value = ''
    newDriver.value = ''
  }
}

function removeNickname(n) {
  write(() => api.del(`${NICKNAMES_URL}/${encodeURIComponent(String(n.id))}`), `${n.nickname} removed.`)
}

// Another Super Admin's change, or a new email read, shows here without a reload.
useSocketRefresh(CHANGED_EVENT, load)
load()
</script>

<style scoped>
.pe-blurb { margin: 0 0 0.6rem; font-size: 0.82rem; color: var(--text-dim); line-height: 1.45; max-width: 56rem; }
.pe-modes { display: flex; flex-wrap: wrap; gap: 0.5rem; border: 0; margin: 0; padding: 0; }
.pe-legend { font-size: 0.8rem; font-weight: 600; margin-bottom: 0.35rem; padding: 0; }
.pe-mode { display: grid; grid-template-columns: auto 1fr; align-items: center; column-gap: 0.45rem; padding: 0.45rem 0.7rem; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; min-height: 2.75rem; max-width: 22rem; }
.pe-mode.on { border-color: var(--accent, #2563eb); background: rgba(37, 99, 235, 0.06); }
.pe-mode input { width: 1rem; height: 1rem; grid-row: span 2; }
.pe-mode-word { font-size: 0.88rem; font-weight: 600; }
.pe-mode-help { grid-column: 2; font-size: 0.75rem; color: var(--text-dim); line-height: 1.35; }
.pe-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-top: 0.6rem; padding: 0.55rem 0.7rem; border: 1px solid rgba(217, 119, 6, 0.45); border-radius: 8px; background: rgba(217, 119, 6, 0.08); font-size: 0.82rem; line-height: 1.4; }
.pe-meta { margin: 0.4rem 0 0; font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; overflow-wrap: anywhere; }
.pe-error { margin: 0.4rem 0 0; font-size: 0.8rem; line-height: 1.45; color: #b91c1c; overflow-wrap: anywhere; }
.pe-head { margin: 1rem 0 0.35rem; font-size: 0.85rem; font-weight: 700; }
.pe-group { margin-top: 0.6rem; }
.pe-group-title { margin: 0 0 0.3rem; font-size: 0.8rem; font-weight: 700; }
.pe-scroll { max-width: 100%; overflow-x: auto; }
.pe-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
.pe-table th { text-align: left; font-weight: 600; color: var(--text-dim); padding: 0.35rem 0.5rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
.pe-table td { padding: 0.35rem 0.5rem; border-bottom: 1px solid var(--border); vertical-align: top; }
.pe-right { text-align: right; }
.pe-nowrap { white-space: nowrap; }
.pe-wrap { overflow-wrap: anywhere; min-width: 14rem; }
.pe-mono { font-family: 'JetBrains Mono', monospace; }
.pe-line { display: block; font-family: 'JetBrains Mono', monospace; font-size: 0.75rem; color: var(--text-dim); white-space: pre-wrap; }
.pe-add { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 0.5rem; margin-top: 0.5rem; }
.pe-field { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.78rem; font-weight: 600; }
.pe-field input, .pe-field select { min-height: 2.25rem; padding: 0.3rem 0.5rem; border: 1px solid var(--border); border-radius: 6px; font-size: 0.85rem; background: var(--surface, #fff); color: inherit; max-width: 16rem; }
.pe-btn { min-height: 2.25rem; padding: 0.3rem 0.8rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface, #fff); color: inherit; font-size: 0.82rem; cursor: pointer; }
.pe-btn:disabled { opacity: 0.55; cursor: default; }
.pe-btn-primary { background: var(--accent, #2563eb); border-color: var(--accent, #2563eb); color: #fff; }
.pe-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
