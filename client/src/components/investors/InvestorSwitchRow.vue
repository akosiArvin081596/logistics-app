<template>
  <!-- One on/off switch of the "Investor privacy" panel. `setting` is an entry of SWITCHES in lib/investorPrivacy.js. -->
  <div class="is-block">
    <p :id="blurbId" class="is-blurb">{{ setting.blurb }}</p>
    <p v-if="state.envOff" class="is-note">{{ setting.envOffNote }}</p>
    <div v-if="loaded && state.damaged" class="is-damaged" role="alert">
      <p>{{ state.envOff ? DAMAGED_NOTE : `${DAMAGED_NOTE} ${setting.damagedEffect}` }}</p>
      <button type="button" class="btn btn-secondary" :disabled="busy" @click="save(false)">{{ REPAIR_LABEL }}</button>
    </div>
    <div class="is-row">
      <label class="is-control">
        <input
          type="checkbox"
          role="switch"
          :aria-describedby="blurbId"
          :checked="state.enabled"
          :disabled="busy || !loaded || state.damaged"
          @change="onSwitch"
        />
        <span>{{ setting.title }}: {{ loaded ? stateWord(state) : '…' }}</span>
      </label>
      <span v-if="loaded && !loadError && !state.damaged" class="is-meta">{{ changedText }}</span>
    </div>
    <p v-if="loadError" class="is-error" role="alert">{{ loadError }}</p>
    <p v-if="saveError" class="is-error" role="alert">{{ saveError }}</p>
  </div>
</template>

<script setup>
import { computed, ref, useId } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import { actorLabel } from '../../utils/sharedLogin'
import { lastChangedText } from '../../lib/cancelledLoadsSwitch.js'
import { CHANGED_EVENT, DAMAGED_NOTE, REPAIR_LABEL, readSettings, savedText, stateWord } from '../../lib/investorPrivacy.js'

const props = defineProps({
  setting: { type: Object, required: true },
})

// GET and PUT are Super Admin only, like the page it sits on.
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
    state.value = readSettings(await api.get(props.setting.url))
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
    state.value = readSettings(await api.put(props.setting.url, { enabled }))
    loadError.value = ''
    toast(savedText(props.setting.title, state.value), 'success')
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
.is-block + .is-block { margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border); }
.is-blurb { margin: 0 0 0.5rem; font-size: 0.82rem; color: var(--text-dim); line-height: 1.45; max-width: 52rem; }
.is-note { margin: 0 0 0.5rem; font-size: 0.82rem; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
.is-damaged { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; margin: 0 0 0.5rem; padding: 0.6rem 0.75rem; border-radius: 8px; background: var(--amber-dim); color: #92400e; font-size: 0.82rem; line-height: 1.45; }
.is-damaged p { margin: 0; flex: 1 1 16rem; max-width: 46rem; }
.is-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 1rem; }
.is-control { display: inline-flex; align-items: center; gap: 0.55rem; min-height: 2.25rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; }
.is-control input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.is-control input:disabled { cursor: default; }
.is-meta { font-size: 0.8rem; color: var(--text-dim); line-height: 1.45; overflow-wrap: anywhere; }
.is-error { margin: 0.35rem 0 0; font-size: 0.8rem; line-height: 1.45; color: #b91c1c; overflow-wrap: anywhere; }
</style>
