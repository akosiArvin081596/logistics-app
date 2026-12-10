<template>
  <router-link v-if="shown" :to="{ name: 'admin-cancelled-loads' }" class="cancelled-loads-link">
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><line x1="5.6" y1="5.6" x2="18.4" y2="18.4" /></svg>
    {{ cancelledLoadsLinkText(count) }}
  </router-link>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useApi } from '../../composables/useApi'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { useAuthStore } from '../../stores/auth'
import { canSeeCancelledLoads, cancelledLoadsLinkText, isCancelledLoadsOff } from '../../lib/cancelledLoadsView.js'

// "Cancelled loads (N)" on Active Loads, for Super Admins only. N is the length
// of GET /api/admin/cancelled-loads. The link waits for the route's first answer,
// so while the list is switched off (404 FEATURE_OFF) it never flashes; any other
// failure shows "Cancelled loads" with no number. Any other role renders nothing
// and asks the server nothing; the server's role gate is the real one.
const auth = useAuthStore()
const api = useApi()
const visible = computed(() => canSeeCancelledLoads(auth.user?.role))
const count = ref(null)
const state = ref('waiting') // waiting | on | off
const shown = computed(() => visible.value && state.value === 'on')

async function loadCount() {
  if (!visible.value) return
  try {
    const res = await api.get('/api/admin/cancelled-loads')
    count.value = Number.isInteger(res.count) ? res.count : null
    state.value = 'on'
  } catch (err) {
    count.value = null
    // A failure that isn't FEATURE_OFF says nothing about the switch, so a link
    // hidden by an earlier "off" stays hidden.
    if (isCancelledLoadsOff(err)) state.value = 'off'
    else if (state.value === 'waiting') state.value = 'on'
  }
}

// A cancel announces dashboard:changed. A Super Admin can turn the list on or
// off while this screen is open, so an "off" answer is asked again too.
useSocketRefresh('dashboard:changed', () => loadCount())
loadCount()
</script>

<style scoped>
.cancelled-loads-link {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text-dim);
  font-size: 0.78rem;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
}
.cancelled-loads-link:hover,
.cancelled-loads-link:focus-visible {
  border-color: var(--accent);
  color: var(--accent);
}
</style>
