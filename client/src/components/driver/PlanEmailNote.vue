<!--
  The C.H. Robinson plan email's first line on the driver's load page, under the load
  instructions card. Display only, as plain text: the server answers it for the load's own
  driver while the plan-email switch is On (lib/plan-email-assign.js). Nothing shows on no note,
  any error, or a 404 (the switch not On).
-->
<template>
  <section v-if="note" class="plan-note" aria-label="Plan email" data-testid="plan-note">
    <p class="pn-label">{{ note.label }}</p>
    <p class="pn-text" data-testid="plan-note-text">{{ note.text }}</p>
  </section>
</template>

<script setup>
import { ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { driverNoteUrl, noteOf } from '../../lib/chrPlanEmail.js'

const props = defineProps({
  loadId: { type: String, default: '' },
})

const api = useApi()
const note = ref(null)
let seq = 0

// A late answer for a load the driver has left never shows.
async function read(loadId) {
  const mine = ++seq
  note.value = null
  if (!loadId) return
  try {
    const body = await api.get(driverNoteUrl(loadId))
    if (mine === seq) note.value = noteOf(body)
  } catch {
    if (mine === seq) note.value = null
  }
}

watch(() => props.loadId, (id) => read(id), { immediate: true })
</script>

<style scoped>
.plan-note {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
  margin-bottom: 0.75rem;
}
.pn-label {
  margin: 0 0 0.35rem;
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.pn-text {
  margin: 0;
  font-size: 0.92rem;
  line-height: 1.45;
  color: var(--text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
