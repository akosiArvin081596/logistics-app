<template>
  <!-- Nothing at all unless the server's watchdog says a rate con is waiting. -->
  <div v-if="view" class="stall-banner" role="status" aria-live="polite">
    <svg
      class="stall-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </svg>
    <div class="stall-text">
      <div class="stall-title">{{ view.title }}</div>
      <div class="stall-message">{{ view.message }}</div>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { useApi } from '../../composables/useApi'
import { useSocket } from '../../composables/useSocket'
import {
  BANNER_URL, BANNER_ROLES, CHANGED_EVENT, BANNER_POLL_MS, BANNER_TICK_MS, bannerView, readBanner,
} from '../../lib/rateconStall.js'

// Mounted once by App.vue for every page; it asks the server only for a Super Admin or Dispatcher.
const auth = useAuthStore()
const api = useApi()
const socket = useSocket()
const banner = ref(readBanner(null))
const now = ref(Date.now())
const viewer = computed(() => (auth.isAuthenticated && BANNER_ROLES.includes(auth.user?.role) ? `${auth.user?.id}|${auth.user?.role}` : ''))
const view = computed(() => (viewer.value ? bannerView(banner.value, now.value) : null))

let pollTimer = null
let tickTimer = null
let asking = 0

async function load() {
  if (!viewer.value) return
  const ask = ++asking
  try {
    const answer = await api.get(BANNER_URL)
    if (ask === asking && viewer.value) banner.value = readBanner(answer)
  } catch {
    // No answer keeps what the banner last showed; the next poll asks again.
  }
}

function stop() {
  clearInterval(pollTimer)
  clearInterval(tickTimer)
  pollTimer = null
  tickTimer = null
  socket.off(CHANGED_EVENT, load)
  asking++
  banner.value = readBanner(null)
}

// A sign-in, sign-out or another person in this tab starts it afresh.
watch(viewer, (who) => {
  stop()
  if (!who) return
  socket.on(CHANGED_EVENT, load)
  pollTimer = setInterval(load, BANNER_POLL_MS)
  tickTimer = setInterval(() => { now.value = Date.now() }, BANNER_TICK_MS)
  load()
}, { immediate: true })

onBeforeUnmount(stop)
</script>

<style scoped>
/* In the page's flow, not sticky, so it never sits on top of the maintenance banner. */
.stall-banner {
  box-sizing: border-box;
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.75rem;
  padding: 0.8rem 1.5rem;
  background: #fef3c7;
  border-bottom: 2px solid #d97706;
  color: #78350f;
}
.stall-icon {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  color: #b45309;
}
.stall-text {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}
.stall-title {
  font-size: 0.95rem;
  font-weight: 800;
  line-height: 1.25;
}
.stall-message {
  font-size: 0.88rem;
  font-weight: 600;
  line-height: 1.35;
}
/* Clear of App.vue's fixed mobile menu button (44px at 0.6rem), as the maintenance banner is. */
@media (max-width: 767px) {
  .stall-banner {
    padding: 0.75rem 1rem 0.75rem calc(0.6rem + 44px + 0.75rem);
  }
}
</style>
