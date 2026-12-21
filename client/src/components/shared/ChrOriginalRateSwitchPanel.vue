<template>
  <!-- The C.H. Robinson original-rate switch: the body of its section on Data issues. -->
  <div class="cor-switch">
    <p :id="blurbId" class="cor-switch-blurb">{{ BLURB }}</p>
    <div class="cor-switch-row">
      <label class="cor-switch-control">
        <input
          type="checkbox"
          role="switch"
          :aria-label="TITLE"
          :aria-describedby="blurbId"
          :checked="state.enabled"
          :disabled="busy || !loaded"
          @change="onSwitch"
        />
        <span class="cor-switch-word">{{ state.enabled ? 'On' : 'Off' }}</span>
      </label>
      <span v-if="loaded && !loadError" class="cor-switch-meta">{{ changedText }}</span>
    </div>
    <p v-if="loadError" class="cor-switch-error" role="alert">{{ loadError }}</p>
    <p v-if="saveError" class="cor-switch-error" role="alert">{{ saveError }}</p>
  </div>
</template>

<script setup>
import { computed, ref, useId } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import { actorLabel } from '../../utils/sharedLogin'
import { SETTINGS_URL, CHANGED_EVENT, TITLE, BLURB, readSettings, lastChangedText } from '../../lib/chrOriginalRate.js'

// GET and PUT /api/admin/invoice-chr-original-rate/settings: Super Admin only, like the page it sits on.
const api = useApi()
const { show: toast } = useToast()
const blurbId = useId()

const state = ref(readSettings(null))
const loaded = ref(false)
const busy = ref(false)
const loadError = ref('')
const saveError = ref('')

const changedText = computed(() => lastChangedText(state.value, { label: actorLabel, when: (v) => fmtAppInstant(v) }))

async function load() {
  try {
    state.value = readSettings(await api.get(SETTINGS_URL))
    loaded.value = true
    loadError.value = ''
  } catch (err) {
    loadError.value = (err && err.message) || 'The setting could not be read.'
  }
}

async function onSwitch(ev) {
  const want = ev.target.checked
  // The box keeps what the server holds until the server answers.
  ev.target.checked = state.value.enabled
  if (busy.value) return
  busy.value = true
  saveError.value = ''
  try {
    state.value = readSettings(await api.put(SETTINGS_URL, { enabled: want }))
    loaded.value = true
    loadError.value = ''
    toast(want ? 'C.H. Robinson invoices now bill the original rate.' : 'C.H. Robinson invoices bill the rate con again.', 'success')
  } catch (err) {
    saveError.value = (err && err.message) || 'The setting could not be saved.'
  } finally {
    busy.value = false
  }
}

// Another Super Admin's change shows here without a reload.
useSocketRefresh(CHANGED_EVENT, load)
load()
</script>

<style scoped>
.cor-switch-blurb { margin: 0 0 0.6rem; font-size: 0.82rem; color: var(--text-dim); line-height: 1.45; max-width: 52rem; }
.cor-switch-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 1rem; }
.cor-switch-control { display: inline-flex; align-items: center; gap: 0.55rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; min-height: 2.25rem; }
.cor-switch-control input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.cor-switch-control input:disabled { cursor: default; }
.cor-switch-meta { font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; overflow-wrap: anywhere; }
.cor-switch-error { margin: 0.35rem 0 0; font-size: 0.8rem; line-height: 1.45; color: #b91c1c; overflow-wrap: anywhere; }
</style>
