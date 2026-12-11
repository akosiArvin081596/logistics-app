<template>
  <!-- The load's stop details from its rate con, in dispatch's load details. Nothing at all while the
       server's switch is off or the load has none (404), and for any role but Super Admin and Dispatcher. -->
  <div v-if="visible" style="margin-bottom:1rem;" data-testid="stop-details-section">
    <div class="dash-section-title">{{ SECTION_TITLE }}</div>
    <div class="dash-detail-grid" style="display:block;padding:0.75rem;">
      <p v-if="loading" class="sds-line" role="status">{{ LOADING_TEXT }}</p>
      <p v-else-if="errorText" class="sds-line sds-error" role="alert">
        {{ errorText }} <button type="button" class="sds-retry" @click="load">Try again</button>
      </p>
      <RateConStopDetailsView v-else :view="view" :show-issues="true" />
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { useAuthStore } from '../../stores/auth'
import RateConStopDetailsView from '../shared/RateConStopDetailsView.vue'
import { SECTION_TITLE, LOADING_TEXT, ERROR_TEXT, staffUrl, readView, isEmptyView } from '../../lib/rateconStopDetails.js'

const props = defineProps({
  loadId: { type: String, default: '' },
  // The modal owns visibility: nothing is fetched for a closed modal.
  open: { type: Boolean, default: false },
})

const api = useApi()
const auth = useAuthStore()
const canSee = computed(() => ['Super Admin', 'Dispatcher'].includes(auth.user?.role))
const view = ref(readView(null))
const has = ref(false)
const loading = ref(false)
const errorText = ref('')
let seq = 0

// Shown once there is something to show (or a failure to say), so a load without details, or the
// switch off, never flashes an empty section while the request runs.
const visible = computed(() => canSee.value && (has.value || !!errorText.value))

async function load() {
  const id = (props.loadId || '').trim()
  if (!canSee.value || !props.open || !id) return
  const mine = ++seq
  loading.value = true
  errorText.value = ''
  try {
    const answer = await api.get(staffUrl(id))
    if (mine !== seq) return
    view.value = readView(answer)
    has.value = !isEmptyView(view.value)
  } catch (e) {
    if (mine !== seq) return
    has.value = false
    // 404: the switch is off or the load has none; 403: not this role. Neither shows anything.
    if (e && (e.status === 404 || e.status === 403)) return
    errorText.value = ERROR_TEXT
  } finally {
    if (mine === seq) loading.value = false
  }
}

watch(() => [props.loadId, props.open], ([, isOpen]) => {
  if (!isOpen) {
    seq++
    has.value = false
    loading.value = false
    errorText.value = ''
    return
  }
  load()
}, { immediate: true })
</script>

<style scoped>
.sds-line { margin: 0; font-size: 0.82rem; color: var(--text-dim, #6b7085); }
.sds-error { color: #b91c1c; }
.sds-retry { margin-left: 0.4rem; font-size: 0.78rem; font-weight: 600; background: none; border: 1px solid currentColor; border-radius: 4px; padding: 1px 6px; color: inherit; cursor: pointer; }
</style>
