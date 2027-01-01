<template>
  <div class="track-page">
    <!-- Slim public header — no sidebar, no admin chrome -->
    <header class="track-header">
      <router-link to="/track" class="track-brand">
        <img src="/logo.png" alt="LogisX" class="track-logo" />
        <span class="track-brand-text">Track Your Load</span>
      </router-link>
      <router-link v-if="loadIdParam" to="/track" class="track-another">Track another load</router-link>
    </header>

    <!-- A div: App.vue's main element already holds every route, and a page has one main landmark. -->
    <div class="track-main">
      <!-- No load id in URL → search card -->
      <section v-if="!loadIdParam" class="track-search-card">
        <h1 class="track-search-title">Where's my load?</h1>
        <p class="track-search-sub">Enter your Load ID to see real-time status, location, and ETA.</p>
        <form class="track-search-form" @submit.prevent="onSearch">
          <input
            v-model="searchInput"
            type="text"
            class="track-search-input"
            placeholder="Load ID (e.g. LD-1234)"
            autocomplete="off"
            autofocus
            maxlength="40"
          />
          <button type="submit" class="track-search-btn" :disabled="!searchInput.trim()">Track</button>
        </form>
        <p v-if="searchError" class="track-search-error">{{ searchError }}</p>
      </section>

      <!-- Loading while we fetch the tracker -->
      <section v-else-if="loading && !data" class="track-loading">
        <div class="track-spinner"></div>
        <div>Loading tracker&hellip;</div>
      </section>

      <!-- Not found -->
      <section v-else-if="notFound" class="track-notfound">
        <div class="track-notfound-icon">&#128269;</div>
        <h2>Load not found</h2>
        <p>Double-check the Load ID and try again. If you were sent a tracking link, make sure you copied the full URL.</p>
        <router-link to="/track" class="track-search-btn">Try another</router-link>
      </section>

      <!-- Tracker -->
      <section v-else-if="data" class="track-body">
        <div class="track-card track-summary">
          <div class="track-summary-head">
            <div>
              <div class="track-summary-label">Load</div>
              <div class="track-summary-id">{{ data.loadId }}</div>
            </div>
            <div class="track-status-chip" :class="statusChipClass">{{ data.status || '\u2014' }}</div>
          </div>

          <div class="track-route-line">
            <div class="track-city">
              <div class="track-city-label">FROM</div>
              <div class="track-city-name">{{ originDisplay }}</div>
              <div v-if="originZip" class="track-city-zip">{{ originZip }}</div>
            </div>
            <div class="track-route-arrow">&rarr;</div>
            <div class="track-city track-city-dest">
              <div class="track-city-label">TO</div>
              <div class="track-city-name">{{ destDisplay }}</div>
              <div v-if="destZip" class="track-city-zip">{{ destZip }}</div>
            </div>
          </div>

          <div class="track-sched-line">
            <div v-if="data.scheduledPickup || data.actualPickup" class="track-sched">
              <div class="track-city-label">PICKUP</div>
              <div class="track-sched-val">{{ formatFriendlyDate(data.scheduledPickup) || '—' }}</div>
              <div v-if="data.actualPickup" class="track-sched-actual">Actual: {{ formatFriendlyDate(data.actualPickup) }}</div>
            </div>
            <div v-if="data.scheduledDelivery || data.actualDelivery" class="track-sched track-sched-dest">
              <div class="track-city-label">DELIVERY</div>
              <div class="track-sched-val">{{ formatFriendlyDate(data.scheduledDelivery) || '—' }}</div>
              <div v-if="data.actualDelivery" class="track-sched-actual">Actual: {{ formatFriendlyDate(data.actualDelivery) }}</div>
            </div>
          </div>
        </div>

        <!-- Detailed per-phase status timeline (mirrors the admin load-detail modal) -->
        <div class="track-card">
          <div class="track-map-title">Status timeline</div>
          <StatusTimeline :phases="data.phases || []" />
        </div>

        <!-- ETA or Delivered state -->
        <div class="track-card track-eta-card">
          <template v-if="data.deliveredAt">
            <div class="track-eta-label">Delivered</div>
            <div class="track-eta-value">{{ formatFriendlyDate(data.deliveredAt) }}</div>
          </template>
          <!-- A truck stopped on evidence: no clock time counted from now, only the drive
               left (the customer link's table says the same); never "On time". -->
          <template v-else-if="etaShown && data.eta.stopped">
            <div class="track-eta-top">
              <div>
                <div class="track-eta-label">Estimated arrival</div>
                <div class="track-eta-value">Stopped</div>
                <div class="track-eta-sub">{{ formatEta(data.eta.minutesRemaining) }} drive left &middot; ~{{ data.eta.distanceMiles }} mi</div>
              </div>
              <div v-if="data.eta.onTime === false" class="track-eta-badge delayed">Delayed</div>
            </div>
          </template>
          <template v-else-if="etaShown">
            <div class="track-eta-top">
              <div>
                <div class="track-eta-label">Estimated arrival</div>
                <div class="track-eta-value">{{ formatEta(data.eta.minutesRemaining) }}</div>
                <!-- One clock for the ETA on this card: the receiver's when the
                     server read it (arrivalLocal, the badge's too), else the app zone;
                     each labelled with its zone. -->
                <div class="track-eta-sub">~{{ data.eta.distanceMiles }} mi &middot; {{ data.eta.arrivalLocal || formatFriendlyDate(data.eta.expectedAt) }}</div>
              </div>
              <!-- The verdict judges the ETA against the appointment on the
                   receiver's clock; arrivalLocal is the ETA on that same clock,
                   zone named, so the time shown is the one compared. -->
              <div v-if="data.eta.onTime !== null" class="track-eta-badge" :class="data.eta.onTime ? 'on-time' : 'delayed'">
                {{ data.eta.onTime ? 'On time' : 'Delayed' }}
                <span v-if="data.eta.arrivalLocal" class="track-eta-badge-time">ETA {{ data.eta.arrivalLocal }}</span>
              </div>
            </div>
          </template>
          <template v-else-if="fixTooOld">
            <!-- B11: a position older than 2 hours gives no ETA or distance. The customer
                 sees where the truck is, never how long ago it was there. -->
            <div class="track-eta-label">Estimated arrival</div>
            <div class="track-eta-value track-eta-muted">Not available</div>
            <div class="track-eta-sub">We'll show an ETA as soon as we have one.</div>
          </template>
          <template v-else>
            <div class="track-eta-label">Estimated arrival</div>
            <div class="track-eta-value track-eta-muted">Not available yet</div>
            <div class="track-eta-sub">We'll have an ETA once the driver starts reporting location.</div>
          </template>
        </div>

        <!-- The driver's name, in place of the truck, only when a link's token opened it
             (the server decides: lib/load-track-links.js). -->
        <div v-if="data.driverName" class="track-card track-truck-card">
          <div class="track-truck-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/></svg>
          </div>
          <div>
            <div class="track-truck-label">Driver</div>
            <div class="track-truck-value">{{ data.driverName }}</div>
          </div>
        </div>
        <!-- Truck unit (small card) -->
        <div v-else-if="data.truckUnit" class="track-card track-truck-card">
          <div class="track-truck-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M1 3h15v13H1z"/><path d="M16 8h4l3 3v5h-7z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
          </div>
          <div>
            <div class="track-truck-label">Assigned truck</div>
            <div class="track-truck-value">Truck #{{ data.truckUnit }}</div>
          </div>
        </div>

        <!-- Live map -->
        <!--
          ⚠️ arrival-at is REQUIRED here, not a convenience. The map's own ETA
          figure is the whole origin→destination duration on this page (in
          publicMode the component never matches a fix to the route, so it can
          never count down), while the "Estimated arrival" card above is the
          server's lastPing→destination figure. Letting the map derive its own
          clock would print an arrival hours later than the card, on the page we
          hand to customers. Passing eta.expectedAt makes the two the same value.

          show-arrival keys off `eta` because the server omits it for delivered
          loads and when there is no ping — exactly the cases where a fallback
          would have invented an arrival for a truck that already got there.
          etaShown is `eta` withheld for a fix older than 2 hours (B11); a
          stopped truck has no arrival time to show. The map is handed no fix
          time, so it never says how old the position is.
        -->
        <div v-if="mapLoad" class="track-card track-map-card">
          <div class="track-map-title">Route &amp; current location</div>
          <DriverRouteMap
            :load="mapLoad"
            :headers="mapHeaders"
            :driver-position="driverPosition"
            :preset-route="presetRoute"
            :public-mode="true"
            :dispatch-mode="!data.lastPing"
            :show-arrival="arrivalShown"
            :arrival-at="arrivalShown ? data.eta.expectedAt : null"
          />
          <div v-if="!data.lastPing" class="track-map-hint">
            GPS not available. We'll refresh automatically when the driver reports in.
          </div>
        </div>

        <!-- Footer — last-refresh indicator -->
        <div class="track-footer">
          <span class="track-refresh-dot" :class="{ pulsing: polling }"></span>
          <span>Updated {{ lastUpdatedText }} &middot; auto-refreshes every 30s</span>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { io } from 'socket.io-client'
import StatusTimeline from '../components/shared/StatusTimeline.vue'
import DriverRouteMap from '../components/driver/DriverRouteMap.vue'
import { fmtSheetMoment } from '../utils/datetime'
import { fixAgeMs, fixAllowsEta } from '../lib/fixAge'
import { linkFromHash, trackHeaders } from '../lib/loadTrackLink'

const route = useRoute()
const router = useRouter()

const loadIdParam = computed(() => (route.params.loadId || '').toString().trim())

// A link's token from after the # of this page's address (lib/loadTrackLink.js): sent in
// its header with each request for this load, nowhere else. The all-trucks page's hand-off
// ("#f=") is kept in memory only and cleared here through the router, whatever the answer:
// the router keeps its own copy of the address in history.state and writes it back on the
// next navigation, so only its replace leaves no copy for Back to bring back. The first
// request waits for it (onMounted).
const openedWith = typeof window === 'undefined' ? null : linkFromHash(window.location.hash)
let linkToken = openedWith ? openedWith.token : null
const handoffCleared = openedWith && openedWith.fromFleet
  ? router.replace({ path: route.path, query: route.query }).catch(() => undefined)
  : null

// -- Search card state
const searchInput = ref('')
const searchError = ref('')
function onSearch() {
  const v = searchInput.value.trim()
  if (!v) return
  if (!/^[A-Za-z0-9\-_.#]{1,40}$/.test(v)) {
    searchError.value = "Load IDs can only contain letters, numbers, and -_#."
    return
  }
  searchError.value = ''
  router.push(`/track/${encodeURIComponent(v)}`)
}

// -- Tracker state
const loading = ref(false)
const notFound = ref(false)
const data = ref(null)
const lastUpdatedAt = ref(null)
const polling = ref(false)
let pollTimer = null
let visibilityHandler = null
let tickTimer = null
const _nowTick = ref(Date.now()) // forces lastUpdatedText to re-render every 10s

async function fetchTracker() {
  if (!loadIdParam.value) return
  polling.value = true
  try {
    const res = await fetch(`/api/public/track/${encodeURIComponent(loadIdParam.value)}`, {
      headers: trackHeaders(linkToken),
      credentials: 'omit',
      cache: 'no-store',
    })
    if (res.status === 404) {
      notFound.value = true
      data.value = null
      return
    }
    if (!res.ok) return // keep the last-good snapshot on a transient error
    const body = await res.json()
    data.value = body
    notFound.value = false
    lastUpdatedAt.value = Date.now()
  } catch {
    // Network hiccup — keep the last snapshot, try again on the next tick.
  } finally {
    loading.value = false
    polling.value = false
  }
}

function startPolling() {
  if (pollTimer) return
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') fetchTracker()
  }, 30_000)
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

// Public-tracker socket. Subscribes to `load:<loadId>` on the server's
// /public-track namespace (unauthenticated) and pushes lat/lng updates into
// data.lastPing the instant the server ingests an ELD ping. The 30s HTTP
// poll above stays in place as a fallback and for ETA/stage refresh.
let trackSocket = null
let subscribedLoadId = null
function openSocket(loadId) {
  if (!loadId) return
  if (trackSocket) {
    if (subscribedLoadId === loadId) return
    closeSocket()
  }
  trackSocket = io('/public-track', { transports: ['websocket', 'polling'] })
  trackSocket.on('connect', () => {
    subscribedLoadId = loadId
    trackSocket.emit('subscribe', { loadId })
  })
  trackSocket.on('tracker-update', (payload) => {
    if (!payload || !data.value) return
    if (!Number.isFinite(payload.lat) || !Number.isFinite(payload.lng)) return
    data.value = {
      ...data.value,
      lastPing: {
        lat: payload.lat,
        lng: payload.lng,
        at: payload.timestamp || new Date().toISOString(),
      },
    }
    lastUpdatedAt.value = Date.now()
  })
}
function closeSocket() {
  if (trackSocket) {
    if (subscribedLoadId) trackSocket.emit('unsubscribe', { loadId: subscribedLoadId })
    trackSocket.disconnect()
  }
  trackSocket = null
  subscribedLoadId = null
}

// Re-fetch immediately when the user alt-tabs back into the page.
function onVisibilityChange() {
  if (document.visibilityState === 'visible') fetchTracker()
}

onMounted(async () => {
  if (loadIdParam.value) {
    loading.value = true
    // The hand-off leaves the address (and the router's copy of it) before the first request.
    if (handoffCleared) await handoffCleared
    await fetchTracker()
    startPolling()
    openSocket(loadIdParam.value)
    visibilityHandler = onVisibilityChange
    document.addEventListener('visibilitychange', visibilityHandler)
  }
  // Keep the "Updated X ago" label fresh even without new data.
  tickTimer = setInterval(() => { _nowTick.value = Date.now() }, 10_000)
})

onUnmounted(() => {
  stopPolling()
  closeSocket()
  if (visibilityHandler) document.removeEventListener('visibilitychange', visibilityHandler)
  if (tickTimer) clearInterval(tickTimer)
})

// Re-run fetch when the loadId param changes (e.g. /track/:id → /track/:other)
watch(loadIdParam, async (v, prev) => {
  if (v === prev) return
  // The token was for the load this page opened with.
  linkToken = null
  data.value = null
  notFound.value = false
  closeSocket()
  if (v) {
    loading.value = true
    await fetchTracker()
    stopPolling()
    await nextTick()
    startPolling()
    openSocket(v)
  } else {
    stopPolling()
  }
})

// -- Helpers that shape the server payload into what DriverRouteMap expects
//
// DriverRouteMap was built for the driver app and keys off the Job Tracking
// sheet's column names. We synthesise a minimal "load" object and header list
// so it works without any driver-side context.
const mapHeaders = [
  'Load ID', 'Status',
  'Origin Lat', 'Origin Lng',
  'Dest Lat', 'Dest Lng',
  'Origin', 'Destination',
]
const mapLoad = computed(() => {
  if (!data.value) return null
  const hasCoords = data.value.originLat != null && data.value.destLat != null
  if (!hasCoords && !data.value.lastPing) return null
  return {
    'Load ID': data.value.loadId,
    'Status': data.value.status,
    'Origin Lat': data.value.originLat,
    'Origin Lng': data.value.originLng,
    'Dest Lat': data.value.destLat,
    'Dest Lng': data.value.destLng,
    'Origin': `${data.value.origin.city}${data.value.origin.state ? ', ' + data.value.origin.state : ''}`,
    'Destination': `${data.value.destination.city}${data.value.destination.state ? ', ' + data.value.destination.state : ''}`,
  }
})
const driverPosition = computed(() => {
  if (!data.value || !data.value.lastPing) return null
  return { latitude: data.value.lastPing.lat, longitude: data.value.lastPing.lng }
})

// B11: the last fix's age, on the page's 10 s clock, decides only what is shown,
// never shown itself: older than 2 hours the page shows no ETA or distance, even
// from a payload that still carries one, except a stopped truck's drive left
// (the server keeps that inside its 3-hour window, as the customer link's table does).
const fixAge = computed(() => fixAgeMs(data.value && data.value.lastPing ? data.value.lastPing.at : null, _nowTick.value))
const fixTooOld = computed(() => !!(data.value && data.value.lastPing) && !fixAllowsEta(fixAge.value))
const etaShown = computed(() => !!(data.value && data.value.eta) && (data.value.eta.stopped === true || !fixTooOld.value))
// A clock time on the map only for a truck counted as driving.
const arrivalShown = computed(() => etaShown.value && data.value.eta.stopped !== true)

// The route line arrives ON the tracker payload. DriverRouteMap would otherwise
// fetch it from GET /api/route, which is role-gated — an anonymous customer got
// a silent 401 and the map rendered markers with no polyline, no distance and
// no ETA. Shaped exactly like that endpoint's lean response so the component
// consumes it unchanged. Null until the first payload lands; the component
// re-applies whenever this object changes.
const presetRoute = computed(() => {
  if (!data.value) return null
  return {
    route: Array.isArray(data.value.route) ? data.value.route : [],
    distanceMiles: data.value.distanceMiles ?? null,
    etaMinutes: data.value.etaMinutes ?? null,
  }
})

const originDisplay = computed(() => {
  if (!data.value) return ''
  const { city, state } = data.value.origin
  return city ? (state ? `${city}, ${state}` : city) : '\u2014'
})
const destDisplay = computed(() => {
  if (!data.value) return ''
  const { city, state } = data.value.destination
  return city ? (state ? `${city}, ${state}` : city) : '\u2014'
})
// ZIP shown on its own muted line under the city/state (street is never exposed
// on the public tracker). zip is already in the payload from parseOriginDestCity.
const originZip = computed(() => (data.value && data.value.origin && data.value.origin.zip) || '')
const destZip = computed(() => (data.value && data.value.destination && data.value.destination.zip) || '')

const statusChipClass = computed(() => {
  const s = (data.value?.status || '').toLowerCase()
  if (/delivered|pod received|completed/.test(s)) return 'chip-delivered'
  if (/in transit/.test(s)) return 'chip-transit'
  if (/at receiver|unloading/.test(s)) return 'chip-receiver'
  if (/at shipper|loading/.test(s)) return 'chip-shipper'
  return 'chip-default'
})

function formatEta(minutes) {
  if (minutes == null) return '\u2014'
  if (minutes < 1) return 'Any minute now'
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h}h ${m}m` : `${h}h`
}

// SIX values reach this one formatter and they are of TWO kinds — which is
// precisely why fmtSheetMoment is the entire body, since it splits on the value
// itself rather than on the caller:
//
//   ZONED, real instants → converted to the app zone (APP_TIMEZONE) and labelled
//     eta.expectedAt (server .toISOString()), actualPickup, actualDelivery
//     (strftime('…Z', changed_at))
//   BARE sheet text, no zone → printed exactly as written, unlabelled
//     scheduledPickup, scheduledDelivery (appointments), deliveredAt (the raw
//     'Status Update Date' cell)
//
// The bare three used to be converted too, which shifted an appointment by a
// zone offset and, for a stamp already written in business time, applied a
// second conversion that rolls an evening delivery back a day. The zoned three
// used to render in the VIEWER's zone, so this public page told an out-of-state
// customer a delivery time in their own zone while the carrier read business
// time. Both are gone by construction.
//
// fallback '' (not '—') keeps the template's `formatFriendlyDate(x) || '—'`
// working as before.
function formatFriendlyDate(ts) {
  return fmtSheetMoment(ts, { fallback: '' })
}

const lastUpdatedText = computed(() => {
  _nowTick.value // dep — re-compute every 10s
  if (!lastUpdatedAt.value) return 'just now'
  const ago = Math.max(0, Math.round((Date.now() - lastUpdatedAt.value) / 1000))
  if (ago < 10) return 'just now'
  if (ago < 60) return `${ago}s ago`
  const mins = Math.round(ago / 60)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.round(mins / 60)
  return `${hrs}h ago`
})
</script>

<style scoped>
.track-page {
  min-height: 100vh;
  background: #f1f5f9;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  color: #0f172a;
  display: flex;
  flex-direction: column;
}
.track-header {
  background: #ffffff;
  border-bottom: 1px solid #e2e8f0;
  padding: 0.85rem 1.25rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}
.track-brand {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  text-decoration: none;
  color: inherit;
}
.track-logo { width: 36px; height: 36px; object-fit: contain; }
.track-brand-text { font-size: 0.95rem; font-weight: 700; color: #0f3460; }
.track-another {
  font-size: 0.78rem;
  color: #475569;
  text-decoration: none;
  padding: 0.35rem 0.75rem;
  border-radius: 6px;
  border: 1px solid #e2e8f0;
  background: #fff;
  transition: all 0.15s;
}
.track-another:hover { border-color: #0f3460; color: #0f3460; }

.track-main {
  flex: 1;
  padding: 1.5rem 1rem 3rem;
  display: flex;
  justify-content: center;
  width: 100%;
}

/* ── Search card ──────────────────────────────────────── */
.track-search-card {
  width: 100%;
  max-width: 460px;
  background: #ffffff;
  border-radius: 14px;
  padding: 2.25rem 1.75rem;
  box-shadow: 0 10px 30px rgba(15, 52, 96, 0.08);
  text-align: center;
  margin-top: 3rem;
}
.track-search-title { font-size: 1.35rem; font-weight: 800; margin: 0 0 0.5rem; }
.track-search-sub { font-size: 0.88rem; color: #64748b; margin: 0 0 1.5rem; }
.track-search-form { display: flex; gap: 0.5rem; }
.track-search-input {
  flex: 1;
  padding: 0.85rem 1rem;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  font-size: 0.95rem;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.track-search-input:focus {
  border-color: #0f3460;
  box-shadow: 0 0 0 3px rgba(15, 52, 96, 0.12);
}
.track-search-btn {
  padding: 0.85rem 1.4rem;
  background: #0f3460;
  color: #fff;
  border: none;
  border-radius: 10px;
  font-size: 0.9rem;
  font-weight: 700;
  cursor: pointer;
  transition: opacity 0.15s;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.track-search-btn:hover:not(:disabled) { opacity: 0.9; }
.track-search-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.track-search-error { margin-top: 0.75rem; color: #b91c1c; font-size: 0.82rem; }

/* ── Loading / not found ─────────────────────────────── */
.track-loading, .track-notfound {
  max-width: 460px;
  text-align: center;
  margin-top: 3rem;
  color: #64748b;
  font-size: 0.9rem;
}
.track-notfound h2 { margin: 0.5rem 0; color: #0f172a; font-size: 1.1rem; }
.track-notfound p { margin-bottom: 1.25rem; }
.track-notfound-icon { font-size: 2.5rem; }
.track-spinner {
  width: 28px; height: 28px;
  border: 3px solid #e2e8f0;
  border-top-color: #0f3460;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  margin: 0 auto 0.75rem;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ── Tracker body ────────────────────────────────────── */
.track-body {
  width: 100%;
  max-width: 720px;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.track-card {
  background: #ffffff;
  border-radius: 14px;
  padding: 1.15rem 1.25rem;
  box-shadow: 0 6px 18px rgba(15, 52, 96, 0.06);
  border: 1px solid #e2e8f0;
}

.track-summary-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 1rem;
}
.track-summary-label {
  font-size: 0.68rem;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.track-summary-id {
  font-size: 1.2rem;
  font-weight: 800;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.track-status-chip {
  padding: 0.35rem 0.75rem;
  font-size: 0.72rem;
  font-weight: 700;
  border-radius: 9999px;
  white-space: nowrap;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.chip-default   { background: #f1f5f9; color: #475569; }
.chip-shipper   { background: #dbeafe; color: #1d4ed8; }
.chip-transit   { background: #fef3c7; color: #b45309; }
.chip-receiver  { background: #e0e7ff; color: #4338ca; }
.chip-delivered { background: #dcfce7; color: #166534; }

.track-route-line {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.85rem 0 0.35rem;
  border-top: 1px solid #f1f5f9;
}
.track-city { flex: 1; min-width: 0; }
.track-city-dest { text-align: right; }
.track-city-label {
  font-size: 0.62rem;
  font-weight: 700;
  color: #94a3b8;
  letter-spacing: 0.08em;
  margin-bottom: 0.2rem;
}
.track-city-name {
  font-size: 0.95rem;
  font-weight: 700;
  color: #0f172a;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.track-city-zip {
  font-size: 0.8rem;
  font-weight: 600;
  color: #64748b;
  margin-top: 1px;
}
.track-route-arrow { color: #cbd5e1; font-size: 1.4rem; flex-shrink: 0; }

.track-sched-line {
  display: flex;
  gap: 0.75rem;
  padding: 0.6rem 0 0.1rem;
  border-top: 1px solid #f1f5f9;
}
.track-sched { flex: 1; min-width: 0; }
.track-sched-dest { text-align: right; }
.track-sched-val {
  font-size: 0.9rem;
  font-weight: 700;
  color: #0f172a;
  margin-top: 0.15rem;
}
.track-sched-actual {
  font-size: 0.78rem;
  font-weight: 600;
  color: #16a34a;
  margin-top: 1px;
}

.track-eta-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
}
.track-eta-label {
  font-size: 0.68rem;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.track-eta-value {
  font-size: 1.5rem;
  font-weight: 800;
  margin-top: 0.25rem;
}
.track-eta-value.track-eta-muted { color: #94a3b8; font-size: 1.1rem; font-weight: 600; }
.track-eta-sub { font-size: 0.78rem; color: #64748b; margin-top: 0.35rem; }
.track-eta-badge {
  padding: 0.3rem 0.65rem;
  font-size: 0.7rem;
  font-weight: 700;
  border-radius: 9999px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
  flex-shrink: 0;
}
.track-eta-badge-time {
  display: block;
  margin-top: 0.15rem;
  font-weight: 600;
  letter-spacing: 0;
  text-transform: none;
}
.track-eta-badge.on-time  { background: #dcfce7; color: #166534; }
.track-eta-badge.delayed  { background: #fee2e2; color: #b91c1c; }

.track-truck-card { display: flex; align-items: center; gap: 0.85rem; }
.track-truck-icon {
  width: 44px; height: 44px;
  border-radius: 10px;
  background: #eff6ff;
  color: #1d4ed8;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.track-truck-label {
  font-size: 0.68rem;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.track-truck-value { font-size: 1rem; font-weight: 700; margin-top: 0.15rem; }

.track-map-card { padding-bottom: 0.85rem; }
.track-map-title {
  font-size: 0.72rem;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  margin-bottom: 0.75rem;
}
.track-map-hint {
  font-size: 0.78rem;
  color: #64748b;
  margin-top: 0.6rem;
  text-align: center;
  font-style: italic;
}

.track-footer {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  justify-content: center;
  padding: 0.5rem;
  font-size: 0.72rem;
  color: #94a3b8;
}
.track-refresh-dot {
  width: 8px; height: 8px;
  border-radius: 50%;
  background: #94a3b8;
  transition: background 0.3s, transform 0.3s;
}
.track-refresh-dot.pulsing {
  background: #10b981;
  transform: scale(1.3);
}
</style>
