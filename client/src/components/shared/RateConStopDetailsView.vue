<template>
  <!-- One rate con's stop details as the server sent them (lib/rateconStopDetails.js readView()):
       gear rules first, then the customer requirements, then each stop. Display only. -->
  <div class="sdv" data-testid="stop-details-view">
    <p v-if="readOn" class="sdv-read-on" data-testid="sdv-read-on">{{ readOn }}</p>
    <div v-if="view.gear.length" class="sdv-gear" role="note" data-testid="sdv-gear">
      <strong class="sdv-gear-title">{{ GEAR_TITLE }}</strong>
      <ul>
        <li v-for="(g, i) in view.gear" :key="`g-${i}`">{{ g.text }}<span v-if="g.where" class="sdv-where"> ({{ g.where }})</span></li>
      </ul>
    </div>

    <p v-if="view.equipment" class="sdv-equipment"><span class="sdv-cell-label">{{ EQUIPMENT_LABEL }}:</span> <span data-testid="sdv-equipment">{{ view.equipment }}</span></p>

    <!-- Whole, as printed: text interpolation only, line breaks kept by CSS. -->
    <section v-if="view.customerRequirements" class="sdv-block">
      <h4 class="sdv-h">{{ REQUIREMENTS_TITLE }}</h4>
      <p class="sdv-pre" data-testid="sdv-requirements">{{ view.customerRequirements }}</p>
    </section>

    <section v-for="stop in view.stops" :key="`s-${stop.seq}`" class="sdv-block sdv-stop" data-testid="sdv-stop">
      <h4 class="sdv-h">{{ stopTitle(stop) }}</h4>
      <p v-if="stop.address" class="sdv-addr">{{ stop.address }}</p>
      <p v-if="stop.stopType" class="sdv-type">{{ stop.stopType }}</p>
      <dl v-if="stop.windows.length || numberRows(stop).length" class="sdv-pairs">
        <div v-for="(w, wi) in stop.windows" :key="`w-${wi}`" class="sdv-pair">
          <dt>{{ w.label }}</dt><dd>{{ w.value }}</dd>
        </div>
        <div v-for="row in numberRows(stop)" :key="row.key" class="sdv-pair">
          <dt>{{ row.label }}</dt><dd class="sdv-mono" data-testid="sdv-numbers">{{ row.values.join('; ') }}</dd>
        </div>
      </dl>
      <ul v-if="stop.lines.length" class="sdv-table">
        <li v-for="(line, li) in stop.lines" :key="`l-${li}`">
          <span v-for="p in lineParts(line)" :key="p.key" class="sdv-cell"><span class="sdv-cell-label">{{ p.label }}:</span> {{ p.value }}</span>
        </li>
      </ul>
      <ul v-if="stop.instructions.length" class="sdv-lines">
        <li v-for="(x, xi) in stop.instructions" :key="`x-${xi}`" :class="{ 'is-gear': x.gear }">{{ x.text }}</li>
      </ul>
    </section>

    <section v-if="showIssues && view.shipmentIssues.length" class="sdv-block">
      <h4 class="sdv-h">{{ ISSUES_TITLE }}</h4>
      <ul class="sdv-lines">
        <li v-for="(t, i) in view.shipmentIssues" :key="`i-${i}`">{{ t }}</li>
      </ul>
    </section>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { fmtAppInstant } from '../../utils/datetime'
import { GEAR_TITLE, ISSUES_TITLE, REQUIREMENTS_TITLE, EQUIPMENT_LABEL, stopTitle, numberRows, lineParts, readOnText } from '../../lib/rateconStopDetails.js'

const props = defineProps({
  // readView()'s answer.
  view: { type: Object, required: true },
  // The shipment-issues contact lines: staff screens only.
  showIssues: { type: Boolean, default: true },
})
const readOn = computed(() => readOnText(props.view, (v) => fmtAppInstant(v, { fallback: '' })))
</script>

<style scoped>
.sdv { display: flex; flex-direction: column; gap: 0.75rem; font-size: 0.82rem; line-height: 1.45; color: var(--text, #1a1d27); }
.sdv-gear { padding: 0.6rem 0.8rem; border-radius: 8px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
.sdv-gear-title { display: block; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.2rem; }
.sdv-gear ul { margin: 0; padding-left: 1.1rem; }
.sdv-where { color: #b45309; font-size: 0.75rem; }
.sdv-block { display: flex; flex-direction: column; gap: 0.3rem; }
.sdv-stop { padding-top: 0.5rem; border-top: 1px solid var(--border, #e2e4ea); }
.sdv-h { margin: 0; font-size: 0.78rem; font-weight: 700; color: var(--text, #1a1d27); overflow-wrap: anywhere; }
.sdv-addr, .sdv-type { margin: 0; color: var(--text-dim, #6b7085); overflow-wrap: anywhere; }
.sdv-type { font-weight: 600; color: #92400e; }
.sdv-pairs { margin: 0; display: grid; grid-template-columns: 1fr; gap: 0.2rem; }
.sdv-pair { display: flex; gap: 0.4rem; flex-wrap: wrap; }
.sdv-pair dt { font-weight: 600; color: var(--text-dim, #6b7085); }
.sdv-pair dd { margin: 0; overflow-wrap: anywhere; }
.sdv-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.sdv-table, .sdv-lines { margin: 0; padding-left: 1.1rem; display: flex; flex-direction: column; gap: 0.15rem; }
.sdv-cell { margin-right: 0.6rem; white-space: nowrap; }
.sdv-cell-label { color: var(--text-dim, #6b7085); }
.sdv-lines li { overflow-wrap: anywhere; }
.sdv-equipment { margin: 0; overflow-wrap: anywhere; }
.sdv-read-on { margin: 0; font-size: 0.75rem; color: var(--text-dim, #6b7085); }
.sdv-pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.sdv-lines li.is-gear { font-weight: 700; color: #991b1b; }
@media (max-width: 640px) { .sdv-cell { white-space: normal; } }
</style>
