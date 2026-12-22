<template>
  <!-- The "Investor document privacy" on/off switch, on Investor Portals. -->
  <section class="ip-panel" :aria-labelledby="titleId">
    <h3 :id="titleId" class="ip-title">{{ PANEL_TITLE }}</h3>
    <p :id="blurbId" class="ip-blurb">{{ BLURB }}</p>
    <p v-if="state.envOff" class="ip-note">{{ ENV_OFF_NOTE }}</p>
    <div v-if="loaded && state.damaged" class="ip-damaged" role="alert">
      <p>{{ DAMAGED_NOTE }}<template v-if="!state.envOff"> {{ DAMAGED_EFFECT }}</template></p>
      <button type="button" class="btn btn-secondary" :disabled="busy" @click="save(false)">{{ REPAIR_LABEL }}</button>
    </div>
    <div class="ip-row">
      <label class="ip-control">
        <input
          type="checkbox"
          role="switch"
          :aria-describedby="blurbId"
          :checked="state.enabled"
          :disabled="busy || !loaded || state.damaged"
          @change="onSwitch"
        />
        <span>{{ TITLE }}: {{ loaded ? stateWord(state) : '…' }}</span>
      </label>
      <span v-if="loaded && !loadError && !state.damaged" class="ip-meta">{{ changedText }}</span>
    </div>
    <p v-if="loadError" class="ip-error" role="alert">{{ loadError }}</p>
    <p v-if="saveError" class="ip-error" role="alert">{{ saveError }}</p>
  </section>
</template>

<script setup>
import { computed, ref, useId } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import { actorLabel } from '../../utils/sharedLogin'
import { lastChangedText } from '../../lib/cancelledLoadsSwitch.js'
import {
  SETTINGS_URL, CHANGED_EVENT, PANEL_TITLE, TITLE, BLURB, ENV_OFF_NOTE, DAMAGED_NOTE, DAMAGED_EFFECT, REPAIR_LABEL, readSettings, stateWord,
} from '../../lib/investorPrivacy.js'

// GET and PUT are Super Admin only, like the page it sits on.
const api = useApi()
const { show: toast } = useToast()
const titleId = useId()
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

function onSwitch(ev) {
  const want = ev.target.checked
  // The box keeps what the server holds until the server answers.
  ev.target.checked = state.value.enabled
  save(want)
}

async function save(enabled) {
  if (busy.value) return
  busy.value = true
  saveError.value = ''
  try {
    state.value = readSettings(await api.put(SETTINGS_URL, { enabled }))
    loadError.value = ''
    toast(`${TITLE} is ${state.value.enabled ? 'on' : 'off'}.`, 'success')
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
.ip-panel { margin-bottom: 1.25rem; padding: 0.9rem 1rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; }
.ip-title { margin: 0 0 0.25rem; font-size: 0.95rem; font-weight: 700; }
.ip-blurb { margin: 0 0 0.5rem; font-size: 0.82rem; color: var(--text-dim); line-height: 1.45; max-width: 52rem; }
.ip-note { margin: 0 0 0.5rem; font-size: 0.82rem; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
.ip-damaged { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin: 0 0 0.5rem; padding: 0.6rem 0.75rem; border-radius: 8px; background: var(--amber-dim); color: #92400e; font-size: 0.82rem; line-height: 1.45; }
.ip-damaged p { margin: 0; flex: 1 1 16rem; max-width: 46rem; }
.ip-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 1rem; }
.ip-control { display: inline-flex; align-items: center; gap: 0.55rem; min-height: 2.25rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; }
.ip-control input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.ip-control input:disabled { cursor: default; }
.ip-meta { font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; overflow-wrap: anywhere; }
.ip-error { margin: 0.35rem 0 0; font-size: 0.8rem; line-height: 1.45; color: #b91c1c; overflow-wrap: anywhere; }
</style>
