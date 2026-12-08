<template>
  <div class="fleet-page">
    <!-- Slim public header: no sidebar, no admin chrome, no links into the app -->
    <header class="fleet-header">
      <div class="fleet-brand">
        <img src="/logo.png" alt="LogisX" class="fleet-logo" />
        <span class="fleet-brand-text">Fleet Tracking</span>
      </div>
      <div v-if="view === 'ready'" class="fleet-updated">
        <span class="fleet-dot" :class="{ 'is-warn': reconnecting }"></span>
        <span>{{ updatedText }}</span>
      </div>
    </header>

    <main class="fleet-main">
      <section v-if="view === 'invalid'" class="fleet-message">
        <h1 class="fleet-message-title">This link isn't valid.</h1>
      </section>

      <section v-else-if="view === 'unavailable'" class="fleet-message" role="status">
        <h1 class="fleet-message-title">Tracking is temporarily unavailable.</h1>
      </section>

      <section v-else-if="view === 'reconnecting'" class="fleet-message" role="status">
        <div class="fleet-spinner"></div>
        <div>Reconnecting&hellip;</div>
      </section>

      <section v-else-if="view === 'loading'" class="fleet-message">
        <div class="fleet-spinner"></div>
        <div>Loading&hellip;</div>
      </section>

      <section v-else class="fleet-body">
        <div v-if="reconnecting" class="fleet-reconnecting" role="status">Reconnecting&hellip;</div>

        <div class="fleet-card fleet-map-card">
          <div class="fleet-card-title">Current locations</div>
          <div class="fleet-map-box">
            <div ref="mapEl" class="fleet-map"></div>
            <div v-if="mapFailed" class="fleet-map-overlay">The map couldn't load. The list below is up to date.</div>
            <div v-else-if="mapReady && !markerCount" class="fleet-map-overlay fleet-map-overlay-soft">No truck positions to show right now.</div>
          </div>
        </div>

        <div class="fleet-card fleet-list-card">
          <div class="fleet-card-title">Loads ({{ rows.length }})</div>
          <p v-if="note" class="fleet-note">{{ note }}</p>

          <p v-if="!rows.length" class="fleet-empty">No loads to show right now.</p>
          <table v-else class="fleet-table" role="table">
            <thead>
              <tr role="row">
                <th v-for="col in columns" :key="col.key" scope="col" role="columnheader">{{ col.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in rows"
                :key="row.key"
                :ref="(el) => setRowEl(row.key, el)"
                role="row"
                class="fleet-row"
                :class="{ 'is-late': row.late, 'is-focused': focusedRow === row.key }"
              >
                <td
                  v-for="col in columns"
                  :key="col.key"
                  role="cell"
                  :data-label="col.label"
                  :class="{ 'is-pending': row.cells[col.key] === PENDING_TEXT }"
                >
                  <span class="fleet-cell-value">
                    <template v-if="col.key === 'load' && row.trackUrl">
                      <a :href="row.trackUrl" target="_blank" rel="noopener noreferrer" class="fleet-load-link">{{ row.cells.load }}</a>
                    </template>
                    <template v-else-if="col.key === 'status'">
                      <span class="fleet-chip" :class="statusChip(row.statusClass)">{{ cellText(row.cells.status) }}</span>
                    </template>
                    <template v-else>{{ cellText(row.cells[col.key]) }}</template>
                    <span
                      v-if="row.stale && col.key === staleKey"
                      class="fleet-stale"
                      :title="staleTitle(row)"
                    >Stale ELD</span>
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </main>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useGoogleMaps } from '../composables/useGoogleMaps'
import { fixAgeMs } from '../lib/fixAge'
import { formatAgeMs } from '../lib/duration'

const ENDPOINT = '/api/public/fleet-track'
const TOKEN_HEADER = 'X-Fleet-Track-Token'
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const PENDING_TEXT = 'Update to follow'
const DEFAULT_REFRESH_SECONDS = 60
const MIN_REFRESH_SECONDS = 15
const MAX_REFRESH_SECONDS = 600
const REQUEST_TIMEOUT_MS = 20_000
const TRACK_URL_RE = /^\/track\/[A-Za-z0-9._%-]{1,80}$/

// The token lives only in the fragment (never sent to a server by the browser)
// and in this closure: not reactive state, not storage, not a URL or a log.
const token = (() => {
  const raw = typeof window === 'undefined' ? '' : String(window.location.hash || '')
  const t = raw.startsWith('#') ? raw.slice(1) : raw
  return TOKEN_RE.test(t) ? t : null
})()

const invalid = ref(!token)
const unavailable = ref(false)
const reconnecting = ref(false)
const data = ref(null)
const receivedAt = ref(0)
const refreshSeconds = ref(DEFAULT_REFRESH_SECONDS)
const now = ref(Date.now())

let pollTimer = null
let tickTimer = null
let inFlight = false
let lastAttemptAt = 0
let disposed = false
let activeRequest = null

const view = computed(() => {
  if (invalid.value) return 'invalid'
  if (unavailable.value) return 'unavailable'
  if (data.value) return 'ready'
  if (reconnecting.value) return 'reconnecting'
  return 'loading'
})

// -- Payload shaping. Only the served columns are ever rendered, so a field the
// contract doesn't list never reaches the screen; a driver column is refused
// even if one were served.
function shapeColumns(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const c of raw) {
    if (!Array.isArray(c) || typeof c[0] !== 'string' || typeof c[1] !== 'string') continue
    const key = c[0]
    if (!key || seen.has(key) || /driver/i.test(key) || /driver/i.test(c[1])) continue
    seen.add(key)
    out.push({ key, label: c[1] })
  }
  return out
}

function shapePosition(p, cells) {
  if (!p || typeof p !== 'object' || cells.location === PENDING_TEXT) return null
  const lat = Number(p.lat)
  const lng = Number(p.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

function shapeRow(r, i, cols) {
  const src = r && typeof r.cells === 'object' && r.cells ? r.cells : {}
  const cells = {}
  for (const { key } of cols) cells[key] = typeof src[key] === 'string' ? src[key] : ''
  // The marker reads unit and location even if they aren't shown as columns.
  if (cells.location === undefined) cells.location = typeof src.location === 'string' ? src.location : ''
  if (cells.unit === undefined) cells.unit = typeof src.unit === 'string' ? src.unit : ''
  // Only a same-site per-load tracker path may become a link.
  const trackUrl = typeof r.trackUrl === 'string' && TRACK_URL_RE.test(r.trackUrl) && cells.load && cells.load !== PENDING_TEXT
    ? r.trackUrl
    : null
  const fix = Number(r.fixAgeMinutes)
  return {
    key: `${i}:${cells.load || ''}`,
    cells,
    statusClass: typeof r.statusClass === 'string' ? r.statusClass : '',
    late: r.late === true,
    stale: r.stale === true,
    fixAgeMinutes: r.fixAgeMinutes == null || !Number.isFinite(fix) ? null : Math.max(0, fix),
    position: shapePosition(r.position, cells),
    trackUrl,
  }
}

function shapePayload(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.rows)) return null
  const columns = shapeColumns(body.columns)
  if (!columns.length) return null
  const rows = body.rows.filter((r) => r && typeof r === 'object').map((r, i) => shapeRow(r, i, columns))
  const secs = Number(body.refreshSeconds)
  return {
    columns,
    rows,
    note: typeof body.note === 'string' ? body.note : '',
    updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : null,
    refreshSeconds: Number.isFinite(secs) ? Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, secs)) : DEFAULT_REFRESH_SECONDS,
  }
}

const columns = computed(() => (data.value ? data.value.columns : []))
const rows = computed(() => (data.value ? data.value.rows : []))
const note = computed(() => (data.value ? data.value.note : ''))
const staleKey = computed(() => {
  const keys = columns.value.map((c) => c.key)
  return keys.includes('location') ? 'location' : keys[0]
})

// -- Fetching. Outcomes follow the contract: 404 ends the page, 503 replaces the
// rows with a notice, 429 changes nothing, anything else keeps the last rows and
// says "Reconnecting…". Every case but 404 tries again at the next refresh.
async function fetchFleet() {
  const ctrl = new AbortController()
  activeRequest = ctrl
  const timeout = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS)
  let res
  let body = null
  try {
    res = await fetch(ENDPOINT, {
      method: 'GET',
      headers: { Accept: 'application/json', [TOKEN_HEADER]: token },
      credentials: 'omit',
      cache: 'no-store',
      signal: ctrl.signal,
    })
    if (res.ok) body = await res.json()
  } catch {
    res = null
  } finally {
    clearTimeout(timeout)
    if (activeRequest === ctrl) activeRequest = null
  }
  if (disposed) return

  if (res && res.status === 404) {
    invalid.value = true
    data.value = null
    stopPolling()
    return
  }
  if (res && res.status === 429) return
  if (res && res.status === 503) {
    data.value = null
    unavailable.value = true
    reconnecting.value = false
    return
  }
  const shaped = res && res.ok ? shapePayload(body) : null
  if (!shaped) {
    unavailable.value = false
    reconnecting.value = true
    return
  }
  data.value = shaped
  receivedAt.value = Date.now()
  refreshSeconds.value = shaped.refreshSeconds
  unavailable.value = false
  reconnecting.value = false
}

function refreshMs() {
  return refreshSeconds.value * 1000
}

function schedule() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  if (disposed || invalid.value) return
  pollTimer = setTimeout(onPollTimer, refreshMs())
}

function onPollTimer() {
  pollTimer = null
  // A hidden tab skips its turn; coming back fetches at once if one is due.
  if (document.visibilityState === 'hidden') {
    schedule()
    return
  }
  poll()
}

async function poll() {
  if (inFlight || disposed || invalid.value) return
  inFlight = true
  lastAttemptAt = Date.now()
  try {
    await fetchFleet()
  } finally {
    inFlight = false
    schedule()
  }
}

function stopPolling() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}

function onVisibilityChange() {
  if (document.visibilityState !== 'visible' || inFlight || invalid.value) return
  if (Date.now() - lastAttemptAt >= refreshMs()) poll()
}

// -- "Updated N ago", from the server's updatedAt (the time the rows were built),
// falling back to when this page received them.
const updatedText = computed(() => {
  if (!data.value) return ''
  const age = fixAgeMs(data.value.updatedAt, now.value) ?? fixAgeMs(receivedAt.value || null, now.value)
  if (age == null) return ''
  if (age < 60_000) return 'Updated just now'
  return `Updated ${formatAgeMs(age)} ago`
})

function cellText(v) {
  return v ? v : '—'
}

const STATUS_CHIPS = {
  in_transit: 'chip-transit',
  at_pickup: 'chip-pickup',
  pre_pickup: 'chip-assigned',
  not_started: 'chip-assigned',
}
function statusChip(cls) {
  return STATUS_CHIPS[cls] || 'chip-assigned'
}

function staleTitle(row) {
  if (row.fixAgeMinutes == null) return 'No recent ELD position'
  return `Last ELD position ${formatAgeMs(row.fixAgeMinutes * 60_000)} ago`
}

// -- Rows a marker click can bring into view, by row key.
const rowEls = new Map()
const focusedRow = ref('')
let focusTimer = null
function setRowEl(key, el) {
  if (el) rowEls.set(key, el)
  else rowEls.delete(key)
}
function focusRow(key) {
  const el = rowEls.get(key)
  if (!el) return
  focusedRow.value = key
  const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' })
  if (focusTimer) clearTimeout(focusTimer)
  focusTimer = setTimeout(() => { focusedRow.value = '' }, 2500)
}

// -- Map: one marker per row with a position, labelled by unit; no route lines.
const { createMap } = useGoogleMaps()
const mapEl = ref(null)
const mapFailed = ref(false)
const mapReady = ref(false)
const markerCount = ref(0)
let map = null
let markers = []
let mapGen = 0
let fittedSet = null

function dropMarkers() {
  for (const m of markers) m.map = null
  markers = []
  markerCount.value = 0
}

function unitText(row) {
  const unit = (row.cells.unit || '').trim()
  if (!unit || unit === PENDING_TEXT) return ''
  return unit.length > 12 ? `${unit.slice(0, 11)}…` : unit
}

function markerLabel(row) {
  return unitText(row) || 'Truck'
}

function markerTitle(row) {
  const unit = unitText(row)
  const parts = [unit ? `Unit ${unit}` : 'Truck']
  if (row.cells.load && row.cells.load !== PENDING_TEXT) parts.push(`Load ${row.cells.load}`)
  return parts.join(', ')
}

// Built with textContent and style.cssText: server text never becomes markup,
// and a CSSOM write isn't subject to the page's style-src.
function unitPin(row) {
  const el = document.createElement('div')
  const bg = row.late ? '#b91c1c' : row.stale ? '#64748b' : '#0f3460'
  el.style.cssText = `padding:3px 9px;border-radius:9999px;background:${bg};color:#fff;font:700 12px/1.35 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;cursor:pointer;`
  el.textContent = markerLabel(row)
  return el
}

function renderMarkers() {
  const maps = window.google && window.google.maps
  if (!map || !maps || !maps.marker) return
  dropMarkers()
  const bounds = new maps.LatLngBounds()
  const keys = []
  rows.value.forEach((row) => {
    if (!row.position) return
    const m = new maps.marker.AdvancedMarkerElement({
      map,
      position: row.position,
      content: unitPin(row),
      title: markerTitle(row),
    })
    m.addEventListener('gmp-click', () => focusRow(row.key))
    markers.push(m)
    bounds.extend(row.position)
    keys.push(row.key)
  })
  markerCount.value = markers.length
  // Re-frame only when the set of trucks changes, so a refresh doesn't undo
  // the viewer's own pan and zoom.
  const setKey = keys.slice().sort().join('|')
  if (setKey === fittedSet) return
  fittedSet = setKey
  if (keys.length > 1) map.fitBounds(bounds, 48)
  else if (keys.length === 1) {
    map.setCenter(bounds.getCenter())
    map.setZoom(9)
  }
}

watch(mapEl, async (el) => {
  const gen = ++mapGen
  dropMarkers()
  map = null
  mapReady.value = false
  fittedSet = null
  if (!el) return
  try {
    const m = await createMap(el, {
      zoom: 4,
      center: { lat: 39.8, lng: -98.5 },
      // Cooperative: on a phone one finger scrolls the page past the map.
      gestureHandling: 'cooperative',
    })
    if (gen !== mapGen || disposed) return
    map = m
    mapFailed.value = false
    mapReady.value = true
    renderMarkers()
  } catch {
    if (gen === mapGen) mapFailed.value = true
  }
}, { flush: 'post' })

watch(rows, () => renderMarkers(), { flush: 'post' })

onMounted(() => {
  tickTimer = setInterval(() => { now.value = Date.now() }, 5_000)
  document.addEventListener('visibilitychange', onVisibilityChange)
  if (token) poll()
})

onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (tickTimer) clearInterval(tickTimer)
  if (focusTimer) clearTimeout(focusTimer)
  if (activeRequest) activeRequest.abort()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  mapGen++
  dropMarkers()
  map = null
})
</script>

<style scoped>
.fleet-page {
  min-height: 100vh;
  background: #f1f5f9;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  color: #0f172a;
  display: flex;
  flex-direction: column;
}
.fleet-header {
  background: #ffffff;
  border-bottom: 1px solid #e2e8f0;
  padding: 0.85rem 1.25rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
}
.fleet-brand { display: flex; align-items: center; gap: 0.65rem; }
.fleet-logo { width: 36px; height: 36px; object-fit: contain; }
.fleet-brand-text { font-size: 0.95rem; font-weight: 700; color: #0f3460; }
.fleet-updated {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.78rem;
  color: #64748b;
}
.fleet-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #10b981;
  flex-shrink: 0;
}
.fleet-dot.is-warn { background: #f59e0b; }

.fleet-main {
  flex: 1;
  padding: 1.25rem 1rem 3rem;
  display: flex;
  justify-content: center;
  width: 100%;
  box-sizing: border-box;
}

/* ── Messages (invalid, unavailable, loading, reconnecting) ── */
.fleet-message {
  max-width: 460px;
  text-align: center;
  margin-top: 3rem;
  color: #64748b;
  font-size: 0.9rem;
}
.fleet-message-title { margin: 0; color: #0f172a; font-size: 1.1rem; font-weight: 700; }
.fleet-spinner {
  width: 28px;
  height: 28px;
  border: 3px solid #e2e8f0;
  border-top-color: #0f3460;
  border-radius: 50%;
  animation: fleet-spin 0.8s linear infinite;
  margin: 0 auto 0.75rem;
}
@keyframes fleet-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .fleet-spinner { animation-duration: 2.4s; }
}

/* ── Body ─────────────────────────────────────────────── */
.fleet-body {
  width: 100%;
  max-width: 1120px;
  display: flex;
  flex-direction: column;
  gap: 1rem;
  min-width: 0;
}
.fleet-reconnecting {
  align-self: center;
  padding: 0.35rem 0.85rem;
  border-radius: 9999px;
  background: #fef3c7;
  color: #92400e;
  font-size: 0.78rem;
  font-weight: 600;
}
.fleet-card {
  background: #ffffff;
  border-radius: 14px;
  padding: 1.1rem 1.25rem;
  box-shadow: 0 6px 18px rgba(15, 52, 96, 0.06);
  border: 1px solid #e2e8f0;
  min-width: 0;
}
.fleet-card-title {
  font-size: 0.72rem;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  margin-bottom: 0.75rem;
}

.fleet-map-box {
  position: relative;
  height: 420px;
  border-radius: 10px;
  overflow: hidden;
  background: #e2e8f0;
}
.fleet-map { width: 100%; height: 100%; }
.fleet-map-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  text-align: center;
  font-size: 0.85rem;
  color: #475569;
  background: rgba(241, 245, 249, 0.92);
}
/* Top left, clear of the zoom control and Google's logo and terms. */
.fleet-map-overlay-soft {
  inset: 0.75rem auto auto 0.75rem;
  padding: 0.35rem 0.7rem;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.95);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
  font-size: 0.75rem;
  pointer-events: none;
}

.fleet-note {
  margin: 0 0 0.75rem;
  font-size: 0.8rem;
  color: #64748b;
}
.fleet-empty {
  margin: 0.5rem 0;
  text-align: center;
  font-size: 0.88rem;
  color: #64748b;
}

/* ── Table (cards below 760 px) ──────────────────────── */
.fleet-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}
.fleet-table th {
  text-align: left;
  font-size: 0.68rem;
  font-weight: 700;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: 0.6rem 0.75rem;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  white-space: nowrap;
}
.fleet-table td {
  padding: 0.65rem 0.75rem;
  border-bottom: 1px solid #f1f5f9;
  vertical-align: top;
}
.fleet-cell-value { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
.fleet-table td.is-pending .fleet-cell-value { color: #94a3b8; font-style: italic; }

.fleet-row { transition: background 0.3s; }
.fleet-row.is-late td { background: #fef2f2; color: #b91c1c; }
.fleet-row.is-late td:first-child { box-shadow: inset 3px 0 0 #dc2626; }
.fleet-row.is-focused td { background: #e0f2fe; }
.fleet-row.is-late.is-focused td { background: #fee2e2; }

.fleet-load-link {
  color: #0f3460;
  font-weight: 700;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.fleet-row.is-late .fleet-load-link { color: inherit; }

.fleet-chip {
  padding: 0.2rem 0.55rem;
  font-size: 0.7rem;
  font-weight: 700;
  border-radius: 9999px;
  white-space: nowrap;
  font-style: normal;
}
.chip-transit  { background: #fef3c7; color: #b45309; }
.chip-pickup   { background: #dbeafe; color: #1d4ed8; }
.chip-assigned { background: #f1f5f9; color: #475569; }

.fleet-stale {
  padding: 0.12rem 0.45rem;
  font-size: 0.66rem;
  font-weight: 700;
  font-style: normal;
  letter-spacing: 0.03em;
  border-radius: 6px;
  background: #fff7ed;
  color: #c2410c;
  border: 1px solid #fdba74;
  white-space: nowrap;
}

@media (max-width: 760px) {
  .fleet-main { padding: 1rem 0.75rem 2.5rem; }
  .fleet-card { padding: 0.95rem 0.9rem; }
  .fleet-map-box { height: 300px; }

  .fleet-table thead { display: none; }
  .fleet-table,
  .fleet-table tbody,
  .fleet-table tr,
  .fleet-table td { display: block; width: 100%; box-sizing: border-box; }
  .fleet-table tr {
    border: 1px solid #e2e8f0;
    border-radius: 12px;
    padding: 0.35rem 0.85rem;
    margin-bottom: 0.75rem;
    background: #ffffff;
  }
  .fleet-table tr:last-child { margin-bottom: 0; }
  .fleet-table td {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 1rem;
    padding: 0.45rem 0;
    border-bottom: 1px solid #f1f5f9;
    text-align: right;
  }
  .fleet-table td:last-child { border-bottom: none; }
  .fleet-table td::before {
    content: attr(data-label);
    flex-shrink: 0;
    text-align: left;
    font-size: 0.68rem;
    font-weight: 700;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-style: normal;
  }
  .fleet-cell-value { justify-content: flex-end; min-width: 0; overflow-wrap: anywhere; }

  .fleet-row.is-late { background: #fef2f2; border-color: #fca5a5; box-shadow: inset 4px 0 0 #dc2626; }
  .fleet-row.is-late td { background: transparent; border-bottom-color: #fee2e2; }
  .fleet-row.is-late td:first-child { box-shadow: none; }
  .fleet-row.is-late td::before { color: #b91c1c; }
  .fleet-row.is-focused { background: #e0f2fe; }
  .fleet-row.is-focused td { background: transparent; }
  .fleet-row.is-late.is-focused { background: #fee2e2; }
}
</style>
