<template>
  <!-- What a copied tracking link shows, and every one of this load's links revoked at once
       (POST /api/loads/:loadId/track-links/revoke, Super Admin and Dispatcher, audited). -->
  <div class="track-link-line" role="note">
    <span>{{ TRACK_LINK_NOTE }}</span>
    <button type="button" class="track-link-revoke" :disabled="busy" @click="revoke">{{ busy ? 'Revoking…' : 'Revoke all links' }}</button>
    <span v-if="result" class="track-link-result" role="status">{{ result }}</span>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { revokeTrackLinks, revokedText, TRACK_LINK_NOTE } from '../../lib/loadTrackLink'

const props = defineProps({
  // The Load ID as stored. The caller shows this only for a load whose ID it is served.
  loadId: { type: [String, Number], required: true },
})

const api = useApi()
const busy = ref(false)
const result = ref('')

watch(() => props.loadId, () => { result.value = '' })

async function revoke() {
  const id = String(props.loadId || '').trim()
  if (!id || busy.value) return
  busy.value = true
  result.value = ''
  try {
    result.value = revokedText(await revokeTrackLinks(api, id))
  } catch (e) {
    result.value = e && e.message ? e.message : 'The links could not be revoked. Try again.'
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.track-link-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem 0.6rem;
  margin: 0 0 0.9rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #f9fafb;
  font-size: 0.78rem;
  color: #4b5563;
}
.track-link-revoke {
  padding: 0.25rem 0.6rem;
  font: inherit;
  font-size: 0.75rem;
  font-weight: 600;
  color: #b91c1c;
  background: #ffffff;
  border: 1px solid #fecaca;
  border-radius: 6px;
  cursor: pointer;
}
.track-link-revoke:disabled { opacity: 0.6; cursor: not-allowed; }
.track-link-result { font-weight: 600; color: #374151; }
</style>
