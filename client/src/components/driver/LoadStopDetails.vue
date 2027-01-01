<!--
  The rate con's details for the driver's own load, near the top of his load page so he reads them
  before he gets there: required gear and safety rules first, then each stop's numbers (one tap copies
  one), windows, commodity lines and instructions, then the customer requirements. What it shows is the
  server's driver view (lib/ratecon-stop-details.js driverView()), already filtered; nothing at all while
  the switch is off, for a load with none (404) or one that isn't his (403). Logic: lib/rateconStopDetails.js.
-->
<template>
  <section v-if="state !== 'hidden'" class="lsd" aria-label="Rate-con details" data-testid="load-stop-details">
    <div v-if="state === 'error'" class="lsd-line lsd-error" role="alert">
      <span>{{ ERROR_TEXT }}</span>
      <button type="button" class="lsd-btn" @click="load">Try again</button>
    </div>
    <template v-else>
      <div v-if="view.gear.length" class="lsd-gear" role="alert" data-testid="lsd-gear">
        <h3 class="lsd-gear-title"><span class="lsd-bang" aria-hidden="true">!</span> {{ GEAR_TITLE }}</h3>
        <ul>
          <li v-for="(g, i) in view.gear" :key="`g-${i}`">{{ g.text }}<span v-if="g.where" class="lsd-where"> · {{ g.where }}</span></li>
        </ul>
      </div>

      <h3 class="lsd-title">{{ SECTION_TITLE }}</h3>
      <p v-if="view.equipment" class="lsd-sub"><span class="lsd-cell-label">{{ EQUIPMENT_LABEL }}:</span> <span data-testid="lsd-equipment">{{ view.equipment }}</span></p>

      <!-- The customer requirements whole, as printed: text interpolation only, line breaks kept by CSS. -->
      <div v-if="view.customerRequirements" class="lsd-stop">
        <h4 class="lsd-stop-title">{{ REQUIREMENTS_TITLE }}</h4>
        <p class="lsd-pre" data-testid="lsd-requirements">{{ view.customerRequirements }}</p>
      </div>

      <div v-for="stop in view.stops" :key="`s-${stop.seq}`" class="lsd-stop" data-testid="lsd-stop">
        <h4 class="lsd-stop-title">{{ stopTitle(stop) }}</h4>
        <p v-if="stop.address" class="lsd-sub">{{ stop.address }}</p>
        <p v-if="stop.stopType" class="lsd-type">{{ stop.stopType }}</p>
        <dl v-if="stop.windows.length" class="lsd-pairs">
          <div v-for="(w, wi) in stop.windows" :key="`w-${wi}`" class="lsd-pair"><dt>{{ w.label }}</dt><dd>{{ w.value }}</dd></div>
        </dl>
        <dl v-if="numberRows(stop).length" class="lsd-refs">
          <template v-for="row in numberRows(stop)" :key="row.key">
            <div v-for="(v, vi) in row.values" :key="`${row.key}-${vi}`" class="lsd-ref">
              <dt class="lsd-ref-label">{{ row.label }}</dt>
              <dd class="lsd-ref-row">
                <span class="lsd-ref-value" data-testid="lsd-ref-value">{{ v }}</span>
                <button type="button" class="lsd-btn" :aria-label="`Copy ${row.label} ${v}`" @click="copy(v, `${stop.seq}-${row.key}-${vi}`)">
                  {{ copied === `${stop.seq}-${row.key}-${vi}` ? 'Copied' : 'Copy' }}
                </button>
              </dd>
            </div>
          </template>
        </dl>
        <ul v-if="stop.lines.length" class="lsd-table">
          <li v-for="(line, li) in stop.lines" :key="`l-${li}`">
            <span v-for="p in lineParts(line)" :key="p.key" class="lsd-cell"><span class="lsd-cell-label">{{ p.label }}:</span> {{ p.value }}</span>
          </li>
        </ul>
        <ul v-if="stop.instructions.length" class="lsd-notes">
          <li v-for="(x, xi) in stop.instructions" :key="`x-${xi}`" :class="{ 'is-gear': x.gear }">
            <span v-if="x.gear" class="lsd-sr">Important. </span>{{ x.text }}
          </li>
        </ul>
      </div>

      <p v-if="readOn" class="lsd-foot" data-testid="lsd-read-on">{{ readOn }}</p>
      <p v-if="view.withheld" class="lsd-foot">{{ withheldText(view.withheld) }}</p>
      <p v-if="view.footnote" class="lsd-foot">{{ view.footnote }}</p>
      <span class="lsd-sr" aria-live="polite">{{ copied ? 'Copied' : '' }}</span>
    </template>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { fmtAppInstant } from '../../utils/datetime'
import {
  SECTION_TITLE, GEAR_TITLE, REQUIREMENTS_TITLE, EQUIPMENT_LABEL, ERROR_TEXT,
  driverUrl, readView, isEmptyView, stopTitle, numberRows, lineParts, withheldText, readOnText,
} from '../../lib/rateconStopDetails.js'

const props = defineProps({
  loadId: { type: String, default: '' },
})

const api = useApi()
// hidden (nothing to show, or not his), error, shown.
const state = ref('hidden')
const view = ref(readView(null))
const copied = ref('')
const readOn = computed(() => readOnText(view.value, (v) => fmtAppInstant(v, { fallback: '' })))
let seq = 0
let copiedTimer = null

async function load() {
  const id = String(props.loadId || '').trim()
  if (!id) { state.value = 'hidden'; return }
  const mine = ++seq
  // No loading line: most loads have no details (or the switch is off), so nothing flashes.
  try {
    const answer = await api.get(driverUrl(id))
    if (mine !== seq) return
    view.value = readView(answer)
    state.value = isEmptyView(view.value) ? 'hidden' : 'shown'
  } catch (e) {
    if (mine !== seq) return
    state.value = e && (e.status === 404 || e.status === 403) ? 'hidden' : 'error'
  }
}

// Drivers give these numbers at the gate: one tap copies one.
async function copy(value, key) {
  try {
    await navigator.clipboard.writeText(String(value))
    copied.value = key
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = '' }, 1500)
  } catch {
    copied.value = ''
  }
}

watch(() => props.loadId, load, { immediate: true })
onBeforeUnmount(() => clearTimeout(copiedTimer))
</script>

<style scoped>
.lsd { margin: 0.5rem 0.75rem; padding: 0.75rem; background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; font-size: 0.9rem; line-height: 1.45; color: #111827; }
.lsd-line { margin: 0; color: #6b7280; }
.lsd-error { display: flex; align-items: center; gap: 0.5rem; color: #b91c1c; }
.lsd-gear { margin: 0 0 0.75rem; padding: 0.65rem 0.75rem; border-radius: 8px; background: #fef2f2; border: 2px solid #dc2626; color: #7f1d1d; }
.lsd-gear-title { margin: 0 0 0.3rem; font-size: 0.95rem; font-weight: 800; display: flex; align-items: center; gap: 0.4rem; }
.lsd-bang { display: inline-flex; align-items: center; justify-content: center; width: 1.3rem; height: 1.3rem; border-radius: 50%; background: #dc2626; color: #fff; font-weight: 800; }
.lsd-gear ul { margin: 0; padding-left: 1.1rem; font-weight: 600; }
.lsd-where { font-weight: 400; color: #9a3412; font-size: 0.8rem; }
.lsd-title { margin: 0 0 0.4rem; font-size: 0.95rem; font-weight: 700; }
.lsd-stop { padding: 0.5rem 0; border-top: 1px solid #f3f4f6; }
.lsd-stop-title { margin: 0 0 0.2rem; font-size: 0.88rem; font-weight: 700; overflow-wrap: anywhere; }
.lsd-sub { margin: 0; color: #4b5563; overflow-wrap: anywhere; }
.lsd-type { margin: 0.15rem 0 0; font-weight: 700; color: #92400e; }
.lsd-pairs, .lsd-refs { margin: 0.3rem 0 0; }
.lsd-pair, .lsd-ref { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; min-height: 2rem; }
.lsd-pair dt, .lsd-ref-label { font-weight: 600; color: #6b7280; }
.lsd-pair dd, .lsd-ref-row { margin: 0; display: flex; align-items: center; gap: 0.5rem; overflow-wrap: anywhere; }
.lsd-ref-value { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; }
.lsd-btn { min-height: 2rem; padding: 0 0.6rem; font-size: 0.8rem; font-weight: 600; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; color: #1f2937; cursor: pointer; }
.lsd-table, .lsd-notes { margin: 0.3rem 0 0; padding-left: 1.1rem; }
.lsd-cell { margin-right: 0.6rem; }
.lsd-cell-label { color: #6b7280; }
.lsd-notes li { margin: 0.15rem 0; overflow-wrap: anywhere; }
.lsd-notes li.is-gear { font-weight: 800; color: #991b1b; }
.lsd-pre { margin: 0.2rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.lsd-foot { margin: 0.4rem 0 0; font-size: 0.78rem; color: #6b7280; }
.lsd-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
