<template>
  <div class="fleet-page">
    <!-- The Super Admin preview says what it is, above the page the customer's link opens. -->
    <div v-if="preview" class="fleet-preview" role="note" data-testid="fleet-preview-line">
      <strong>{{ PREVIEW_WORDS.previewLine }}</strong>
      <span>{{ PREVIEW_WORDS.previewSub }}</span>
    </div>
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

    <!-- A div: App.vue's main element already holds every route, and a page has one main landmark. -->
    <div class="fleet-main">
      <section v-if="view === 'stopped'" class="fleet-message" role="status">
        <h1 class="fleet-message-title">{{ stopText }}</h1>
      </section>

      <section v-else-if="view === 'invalid'" class="fleet-message">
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

        <div ref="mapCardEl" class="fleet-card fleet-map-card">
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
                <th scope="col" role="columnheader" class="fleet-col-action"><span class="fleet-sr-only">Details</span></th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in rows"
                :key="row.key"
                role="row"
                class="fleet-row"
                :class="{ 'is-late': row.late, 'is-selected': selectedKey === row.key }"
                @click="onRowClick(row, $event)"
              >
                <td
                  v-for="col in columns"
                  :key="col.key"
                  role="cell"
                  :data-label="col.label"
                  :class="{ 'is-pending': cellPending(row, col.key) }"
                >
                  <span class="fleet-cell-value">
                    <template v-if="col.key === 'load' && row.trackUrl">
                      <a :href="row.trackUrl" target="_blank" rel="noopener noreferrer" class="fleet-load-link" @click="openTrackPage(row, $event)">{{ row.cells.load }}</a>
                    </template>
                    <template v-else-if="col.key === 'status'">
                      <span class="fleet-chip fleet-chip-line" :class="statusChip(row.statusClass)">{{ statusText(row) }}</span>
                    </template>
                    <template v-else-if="col.key === 'hos'">
                      <span :class="hosClass(row.hos)">{{ cellText(row.cells.hos) }}</span>
                    </template>
                    <template v-else>{{ cellText(row.cells[col.key]) }}</template>
                  </span>
                </td>
                <td role="cell" class="fleet-cell-action">
                  <button
                    :ref="(el) => setDetailsButton(row.key, el)"
                    type="button"
                    class="fleet-details-btn"
                    aria-haspopup="dialog"
                    :aria-expanded="selectedKey === row.key ? 'true' : 'false'"
                    :aria-label="`Details for ${rowName(row)}`"
                    @click.stop="openDetail(row.key, $event.currentTarget)"
                  >Details</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Trucks without a load: only while the server sends them. City and state only, so none is on the map. -->
        <div v-if="idle" class="fleet-card fleet-list-card fleet-idle-card">
          <div class="fleet-card-title">{{ IDLE_TITLE }}<template v-if="idle.available"> ({{ idle.rows.length }})</template></div>
          <p v-if="!idle.available" class="fleet-empty" role="status">{{ IDLE_UNAVAILABLE }}</p>
          <p v-else-if="!idle.rows.length" class="fleet-empty">{{ IDLE_EMPTY }}</p>
          <table v-else class="fleet-table" role="table">
            <thead>
              <tr role="row">
                <th v-for="col in idleCols" :key="col.key" scope="col" role="columnheader">{{ col.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in idle.rows" :key="row.key" role="row">
                <td
                  v-for="col in idleCols"
                  :key="col.key"
                  role="cell"
                  :data-label="col.label"
                  :class="{ 'is-pending': idleCellPending(row, col.key) }"
                >
                  <span class="fleet-cell-value">
                    <template v-if="col.key === 'hos'">
                      <span :class="hosClass(row.hos)">{{ cellText(row.hos && row.hos.text) }}</span>
                    </template>
                    <template v-else>{{ idleCellText(row, col.key) }}</template>
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- One truck's details: a side panel on a wide screen, a bottom sheet on a phone.
         Not modal: the map and the list stay usable beside it. -->
    <aside
      v-if="selected"
      ref="panelEl"
      class="fleet-panel"
      role="dialog"
      aria-modal="false"
      aria-labelledby="fleet-panel-title"
      tabindex="-1"
    >
      <div class="fleet-panel-head">
        <h2 id="fleet-panel-title" class="fleet-panel-title">{{ panelTitle }}</h2>
        <button ref="closeBtn" type="button" class="fleet-panel-close" aria-label="Close details" @click="closeDetail()">&times;</button>
      </div>

      <div v-if="etaBadge" class="fleet-panel-chips">
        <span class="fleet-badge" :class="etaBadge.cls">{{ etaBadge.text }}</span>
      </div>

      <dl class="fleet-detail">
        <dt>Status</dt>
        <dd>
          <span class="fleet-chip fleet-chip-line" :class="statusChip(selected.statusClass)">{{ statusText(selected) }}</span>
        </dd>

        <template v-if="namesOn">
          <dt>Driver</dt>
          <dd :class="{ 'is-pending': isPending(selected.cells.driver) }">{{ cellText(selected.cells.driver) }}</dd>
        </template>
        <template v-else-if="selected.cells.unit">
          <dt>Unit</dt>
          <dd :class="{ 'is-pending': isPending(selected.cells.unit) }">{{ cellText(selected.cells.unit) }}</dd>
        </template>

        <dt>Current location</dt>
        <dd>
          <span :class="{ 'is-pending': isPending(selected.cells.location) }">{{ cellText(selected.cells.location) }}</span>
          <span v-if="selected.position" class="fleet-detail-sub">{{ positionText(selected.position) }}</span>
          <button v-if="selected.position && mapReady" type="button" class="fleet-link-btn" @click="showOnMap()">Show on map</button>
        </dd>

        <dt>Moving or stopped</dt>
        <dd>
          {{ movementText(selected) }}
          <span v-if="namesOn && selected.hos && selected.hos.dutyStatus" class="fleet-detail-sub">Duty status: {{ selected.hos.dutyStatus }}</span>
        </dd>

        <dt>Miles remaining</dt>
        <dd :class="{ 'is-pending': isPending(selected.cells.miles) }">{{ cellText(selected.cells.miles) }}</dd>

        <dt>ETA</dt>
        <dd>
          <span :class="{ 'is-pending': isPending(selected.cells.eta) }">{{ cellText(selected.cells.eta) }}</span>
          <span v-if="note" class="fleet-detail-sub">{{ note }}</span>
        </dd>

        <dt>Pickup appointment</dt>
        <dd :class="{ 'is-pending': !selected.pickupAppointment }">{{ selected.pickupAppointment || 'Not available' }}</dd>

        <dt>Delivery appointment</dt>
        <dd :class="{ 'is-pending': !selected.deliveryAppointment }">{{ selected.deliveryAppointment || 'Not available' }}</dd>

        <dt>Origin</dt>
        <dd :class="{ 'is-pending': !selected.origin }">{{ selected.origin || 'Not available' }}</dd>

        <dt>Destination</dt>
        <dd :class="{ 'is-pending': !selected.destination }">{{ selected.destination || 'Not available' }}</dd>

        <template v-if="namesOn">
          <dt>Hours of service</dt>
          <dd>
            <span :class="hosClass(selected.hos)">{{ hosHeadline(selected.hos) }}</span>
            <span v-for="line in hosLines(selected.hos)" :key="line" class="fleet-detail-sub">{{ line }}</span>
          </dd>
        </template>

        <template v-if="selected.notes">
          <dt>Notes</dt>
          <dd>{{ selected.notes }}</dd>
        </template>
      </dl>

      <p v-if="selected.route.length" class="fleet-detail-legend">
        <span class="fleet-legend-line is-current"></span> {{ routeLegendCurrent }}
        <template v-if="selected.route.length > 1"><span class="fleet-legend-line is-later"></span> Shipper to receiver</template>
      </p>

      <a
        v-if="selected.trackUrl"
        :href="selected.trackUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="fleet-panel-track"
        @click="openTrackPage(selected, $event)"
      >Open this load's tracking page</a>
    </aside>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useGoogleMaps, createDotPin, createTruckArrow } from '../composables/useGoogleMaps'
import { fixAgeMs } from '../lib/fixAge'
import { formatAgeMs } from '../lib/duration'
import { decodePolyline } from '../lib/polyline'
import {
  PENDING_TEXT, NOT_AVAILABLE, isPending, cellText, driverName, markerLabel as labelFor, stopLine,
  IDLE_TITLE, IDLE_EMPTY, IDLE_UNAVAILABLE, idleColumns,
} from '../lib/fleetTrackText'
import { markerEta, overviewLeg, truckMark } from '../lib/fleetTrackMap'
import { fleetTrackPageUrl } from '../lib/loadTrackLink'
import { PREVIEW_URL, WORDS as PREVIEW_WORDS, previewStopText } from '../lib/customerTrackLinks'

const props = defineProps({
  // The Super Admin preview (router: admin-customer-tracking-link-preview): the customer's active
  // link's answer, read with the signed-in session and never a token.
  preview: { type: Boolean, default: false },
})

const ENDPOINT = '/api/public/fleet-track'
const TOKEN_HEADER = 'X-Fleet-Track-Token'
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const DEFAULT_REFRESH_SECONDS = 60
const MIN_REFRESH_SECONDS = 15
const MAX_REFRESH_SECONDS = 600
const REQUEST_TIMEOUT_MS = 20_000
const TRACK_URL_RE = /^\/track\/[A-Za-z0-9._%-]{1,80}$/
const LOAD_RE = /^\d{9}$/
// The columns this page knows; any other served column is never rendered.
const KNOWN_COLUMNS = new Set(['load', 'unit', 'driver', 'location', 'status', 'miles', 'eta', 'hos', 'notes'])
const ROUTE_LEGS = new Set(['to_receiver', 'to_shipper', 'loaded'])
const NARROW_MQ = '(max-width: 760px)'
// The server lists at most 200 trucks without a load.
const IDLE_MAX = 200
// Dispatch's truck mark, as its map draws it.
const TRUCK_SIZE = 22

// The token lives only in the fragment (never sent to a server by the browser)
// and in this closure: not reactive state, not storage or a log. The one URL it
// goes into is a load's own page opened from here with names on (openTrackPage()).
const token = (() => {
  const raw = typeof window === 'undefined' ? '' : String(window.location.hash || '')
  const t = raw.startsWith('#') ? raw.slice(1) : raw
  return TOKEN_RE.test(t) ? t : null
})()

const invalid = ref(!props.preview && !token)
// The preview's own words when its answer ends the page (no active link, switched off, signed out).
const stopText = ref('')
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
  if (stopText.value) return 'stopped'
  if (invalid.value) return 'invalid'
  if (unavailable.value) return 'unavailable'
  if (data.value) return 'ready'
  if (reconnecting.value) return 'reconnecting'
  return 'loading'
})

// -- Payload shaping. Only known columns and fields are kept, so a field the
// contract doesn't list never reaches the screen.
const str = (v, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : null)

function shapeColumns(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const c of raw) {
    if (!Array.isArray(c) || typeof c[0] !== 'string' || typeof c[1] !== 'string') continue
    const key = c[0]
    if (!KNOWN_COLUMNS.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push({ key, label: c[1].slice(0, 40) })
  }
  return out
}

function shapePosition(p) {
  if (!p || typeof p !== 'object') return null
  const lat = Number(p.lat)
  const lng = Number(p.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

function shapeHos(h) {
  if (!h || typeof h !== 'object') return null
  if (h.available !== true) return { available: false, text: str(h.text) || 'Hours not available' }
  return {
    available: true,
    text: str(h.text) || '',
    needsBreak: h.needsBreak === true,
    needsReset: h.needsReset === true,
    drive: str(h.drive, 20),
    shift: str(h.shift, 20),
    cycle: str(h.cycle, 20),
    dutyStatus: str(h.dutyStatus, 40),
    driving: typeof h.driving === 'boolean' ? h.driving : null,
  }
}

function shapeRoute(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const l of raw.slice(0, 3)) {
    if (!l || !ROUTE_LEGS.has(l.leg) || typeof l.path !== 'string') continue
    const points = decodePolyline(l.path)
    if (points.length) out.push({ leg: l.leg, points })
  }
  return out
}

function shapeRow(r, i, cols, keyCount) {
  const src = r && typeof r.cells === 'object' && r.cells ? r.cells : {}
  const cells = {}
  for (const { key } of cols) cells[key] = typeof src[key] === 'string' ? src[key] : ''
  // The marker and panel read these even if they aren't shown as columns.
  for (const k of ['location', 'unit', 'driver', 'status', 'miles', 'eta']) {
    if (cells[k] === undefined) cells[k] = typeof src[k] === 'string' ? src[k] : ''
  }
  // Only a same-site per-load tracker path may become a link.
  const trackUrl = typeof r.trackUrl === 'string' && TRACK_URL_RE.test(r.trackUrl) && cells.load && cells.load !== PENDING_TEXT && cells.load !== NOT_AVAILABLE
    ? r.trackUrl
    : null
  const load = LOAD_RE.test(cells.load) ? cells.load : ''
  return {
    // A load's key outlives a refresh, so its open panel follows it.
    key: load && keyCount.get(load) === 1 ? `load:${load}` : `row:${i}`,
    load,
    cells,
    statusClass: typeof r.statusClass === 'string' ? r.statusClass : '',
    late: r.late === true,
    position: shapePosition(r.position),
    movement: r.movement === 'moving' || r.movement === 'stopped' ? r.movement : null,
    onTime: typeof r.onTime === 'boolean' ? r.onTime : null,
    notes: str(r.notes) || '',
    origin: str(r.origin, 80),
    destination: str(r.destination, 80),
    pickupAppointment: str(r.pickupAppointment, 80),
    deliveryAppointment: str(r.deliveryAppointment, 80),
    route: shapeRoute(r.route),
    hos: Object.prototype.hasOwnProperty.call(r, 'hos') ? shapeHos(r.hos) : null,
    trackUrl,
  }
}

// An idle row's hours: the clocks only, as the server sends them for these rows.
function shapeIdleHos(h) {
  const s = shapeHos(h)
  if (!s || !s.available) return s
  return { available: true, text: s.text, needsBreak: s.needsBreak, needsReset: s.needsReset, drive: s.drive, shift: s.shift, cycle: s.cycle }
}

// The trucks without a load, or null when the answer has none (their switch is off).
// Only the listed fields are kept; an idle row carries no point, so it never reaches the map.
function shapeIdle(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.available !== true || !Array.isArray(raw.rows)) return { available: false, rows: [] }
  const rows = raw.rows.filter((r) => r && typeof r === 'object').slice(0, IDLE_MAX).map((r, i) => ({
    key: `idle:${i}`,
    unit: str(r.unit, 40) || '',
    driver: str(r.driver, 200) || '',
    location: str(r.location, 80) || '',
    hos: Object.prototype.hasOwnProperty.call(r, 'hos') ? shapeIdleHos(r.hos) : null,
  }))
  return { available: true, rows }
}

function shapePayload(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.rows)) return null
  const columns = shapeColumns(body.columns)
  if (!columns.length) return null
  const raw = body.rows.filter((r) => r && typeof r === 'object')
  const keyCount = new Map()
  for (const r of raw) {
    const l = r.cells && typeof r.cells.load === 'string' ? r.cells.load : ''
    if (LOAD_RE.test(l)) keyCount.set(l, (keyCount.get(l) || 0) + 1)
  }
  const rows = raw.map((r, i) => shapeRow(r, i, columns, keyCount))
  const secs = Number(body.refreshSeconds)
  return {
    columns,
    rows,
    idle: shapeIdle(body.idleTrucks),
    note: typeof body.note === 'string' ? body.note : '',
    updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : null,
    refreshSeconds: Number.isFinite(secs) ? Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, secs)) : DEFAULT_REFRESH_SECONDS,
  }
}

const columns = computed(() => (data.value ? data.value.columns : []))
const rows = computed(() => (data.value ? data.value.rows : []))
const note = computed(() => (data.value ? data.value.note : ''))
// The server sends a Driver column only while its switch is on.
const namesOn = computed(() => columns.value.some((c) => c.key === 'driver'))
const idle = computed(() => (data.value ? data.value.idle : null))
const idleCols = computed(() => idleColumns(namesOn.value))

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
    // The preview is read with the Super Admin's own session and no token; the customer's page sends no cookie.
    res = await fetch(props.preview ? PREVIEW_URL : ENDPOINT, {
      method: 'GET',
      headers: props.preview ? { Accept: 'application/json' } : { Accept: 'application/json', [TOKEN_HEADER]: token },
      credentials: props.preview ? 'same-origin' : 'omit',
      cache: 'no-store',
      signal: ctrl.signal,
    })
    if (res.ok || (props.preview && res.status === 404)) body = await res.json()
  } catch {
    res = null
  } finally {
    clearTimeout(timeout)
    if (activeRequest === ctrl) activeRequest = null
  }
  if (disposed) return

  const stop = props.preview && res ? previewStopText(res.status, body && body.code) : null
  if (stop) {
    stopText.value = stop
    invalid.value = true
    data.value = null
    stopPolling()
    return
  }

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

// The list's status cell and the panel's first fact say where the truck is in
// its trip; a class this page doesn't know keeps the server's own status.
function statusText(row) {
  return stopLine(row) || cellText(row.cells.status)
}
function cellPending(row, key) {
  if (key === 'status') return !stopLine(row) && isPending(row.cells.status)
  return isPending(row.cells[key])
}

function idleCellText(row, key) {
  return cellText(row[key])
}
function idleCellPending(row, key) {
  if (key === 'hos') return false
  return isPending(row[key])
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

function hosClass(h) {
  if (!h || !h.available) return 'fleet-hos is-pending'
  return h.needsBreak || h.needsReset ? 'fleet-hos is-flag' : 'fleet-hos'
}
function hosHeadline(h) {
  if (!h || !h.available) return 'Hours not available'
  if (h.needsReset) return '34-hour reset needed'
  if (h.needsBreak) return '10-hour break needed'
  return 'Hours left'
}
function hosLines(h) {
  if (!h || !h.available) return []
  const out = []
  if (h.drive) out.push(`Drive ${h.drive}`)
  if (h.shift) out.push(`Shift ${h.shift}`)
  if (h.cycle) out.push(`Cycle ${h.cycle}`)
  return out
}

// -- Names on the map and in the panel.
function rowName(row) {
  return driverName(row, namesOn.value) || (row.load ? `Load ${row.load}` : 'this load')
}
function markerLabel(row) {
  return labelFor(row, namesOn.value)
}
function positionText(p) {
  return `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`
}
function movementText(row) {
  if (row.movement === 'moving') return 'Moving'
  if (row.movement === 'stopped') return 'Stopped'
  return 'Not known'
}

// A load's own page, opened from here with names on, gets this link's token as its "#f="
// hand-off so it may show the driver's name (the server decides); that page clears it from
// its address before its first request. The link's href stays bare, so a copied link
// address never carries the token; a click opens the page with it.
function openTrackPage(row, ev) {
  const url = fleetTrackPageUrl(row && row.trackUrl, token, namesOn.value)
  if (!url || url === row.trackUrl || ev.defaultPrevented) return
  ev.preventDefault()
  window.open(url, '_blank', 'noopener,noreferrer')
}

// -- The detail panel: one load at a time, by row key.
const selectedKey = ref('')
const selected = computed(() => rows.value.find((r) => r.key === selectedKey.value) || null)
const panelEl = ref(null)
const closeBtn = ref(null)
const mapCardEl = ref(null)
const detailsButtons = new Map()
let opener = null
// The load the map last framed, so a refresh doesn't undo the viewer's pan and zoom.
let framedFor = ''

function setDetailsButton(key, el) {
  if (el) detailsButtons.set(key, el)
  else detailsButtons.delete(key)
}

const panelTitle = computed(() => {
  const row = selected.value
  if (!row) return ''
  return row.load ? `Load ${row.load}` : 'Load details'
})
const etaBadge = computed(() => {
  const row = selected.value
  if (!row) return null
  if (row.late || row.onTime === false) return { text: 'Late', cls: 'is-late' }
  if (row.onTime === true) return { text: 'On time', cls: 'is-on-time' }
  return null
})
const routeLegendCurrent = computed(() => {
  const first = selected.value && selected.value.route[0]
  if (!first) return ''
  if (first.leg === 'to_receiver') return 'Truck to receiver'
  if (first.leg === 'to_shipper') return 'Truck to shipper'
  return 'Shipper to receiver'
})

function openDetail(key, from) {
  opener = from || detailsButtons.get(key) || null
  const same = selectedKey.value === key
  selectedKey.value = key
  if (!same) framedFor = ''
  nextTick(() => {
    if (closeBtn.value) closeBtn.value.focus({ preventScroll: true })
  })
}

function closeDetail() {
  if (!selectedKey.value) return
  const back = opener
  selectedKey.value = ''
  opener = null
  if (back && back.isConnected) back.focus({ preventScroll: true })
}

function onRowClick(row, ev) {
  // The load number's link and the Details button act on their own.
  if (ev.target && ev.target.closest && ev.target.closest('a, button')) return
  openDetail(row.key, detailsButtons.get(row.key) || null)
}

function onKeydown(ev) {
  if (ev.key === 'Escape' && selectedKey.value) {
    ev.preventDefault()
    closeDetail()
  }
}

function showOnMap() {
  const card = mapCardEl.value
  if (card) {
    const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    card.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
  }
  framedFor = ''
  frameSelected()
}

// A refresh that drops the open load closes its panel.
watch(rows, () => {
  if (selectedKey.value && !selected.value) closeDetail()
})

// -- Map: one labelled marker per row with a position; the open load's route.
const { createMap } = useGoogleMaps()
const mapEl = ref(null)
const mapFailed = ref(false)
const mapReady = ref(false)
const markerCount = ref(0)
let map = null
let markers = []
let routeLines = []
let routeDots = []
let overviewLines = []
let mapGen = 0
let fittedSet = null

function dropMarkers() {
  for (const m of markers) m.map = null
  markers = []
  markerCount.value = 0
}
function dropRoute() {
  for (const l of routeLines) l.setMap(null)
  for (const d of routeDots) d.map = null
  routeLines = []
  routeDots = []
}
function dropOverview() {
  for (const l of overviewLines) l.setMap(null)
  overviewLines = []
}

// Built with textContent and style.cssText: server text never becomes markup,
// and a CSSOM write isn't subject to the page's style-src. Dispatch's truck mark
// sits on the point (an arrow along the truck's line while it moves, the parked
// mark while it stands); the label beside it names the truck and gives its ETA.
function truckPin(row, isSelected) {
  const color = row.late ? '#b91c1c' : '#0f3460'
  const mark = truckMark(row)
  const icon = !mark || mark.kind === 'dot'
    ? createDotPin(color, 14)
    : createTruckArrow({ color, heading: mark.kind === 'arrow' ? mark.heading : 0, moving: mark.kind === 'arrow', size: TRUCK_SIZE })
  const el = document.createElement('div')
  // The marker's anchor is its content's bottom centre: shifted down half, the mark's centre is on the point.
  el.style.cssText = `position:relative;display:flex;align-items:center;justify-content:center;width:${TRUCK_SIZE}px;height:${TRUCK_SIZE}px;transform:translateY(50%);cursor:pointer;`
  el.appendChild(icon)
  const label = document.createElement('div')
  const ring = isSelected ? '3px solid #38bdf8' : '2px solid #fff'
  label.style.cssText = `position:absolute;left:${TRUCK_SIZE + 4}px;top:50%;transform:translateY(-50%);padding:3px 9px;border-radius:10px;background:${color};color:#fff;font:700 12px/1.35 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;border:${ring};box-shadow:0 1px 4px rgba(0,0,0,0.35);white-space:nowrap;`
  const name = document.createElement('div')
  name.textContent = markerLabel(row)
  label.appendChild(name)
  const eta = markerEta(row)
  if (eta) {
    const line = document.createElement('div')
    line.style.cssText = 'font-weight:600;font-size:11px;opacity:0.92;'
    line.textContent = eta
    label.appendChild(line)
  }
  el.appendChild(label)
  return el
}

// Every truck's line to its next stop, as dispatch's all-loads view draws each route;
// the open load's own lines are renderRoute()'s. From the answer's own legs only.
function renderOverview() {
  const maps = window.google && window.google.maps
  dropOverview()
  if (!map || !maps) return
  for (const row of rows.value) {
    if (row.key === selectedKey.value) continue
    const leg = overviewLeg(row)
    if (!leg) continue
    overviewLines.push(new maps.Polyline({
      map,
      path: leg.points,
      clickable: false,
      strokeColor: row.late ? '#b91c1c' : '#2563eb',
      strokeOpacity: 0.6,
      strokeWeight: 4,
      zIndex: 0,
    }))
  }
}

function renderMarkers() {
  const maps = window.google && window.google.maps
  if (!map || !maps || !maps.marker) return
  dropMarkers()
  const bounds = new maps.LatLngBounds()
  const keys = []
  rows.value.forEach((row) => {
    if (!row.position) return
    const isSelected = row.key === selectedKey.value
    const m = new maps.marker.AdvancedMarkerElement({
      map,
      position: row.position,
      content: truckPin(row, isSelected),
      title: `${markerLabel(row)}. Open details`,
      gmpClickable: true,
      ...(isSelected ? { zIndex: 1000 } : {}),
    })
    m.addEventListener('gmp-click', () => openDetail(row.key, null))
    markers.push(m)
    bounds.extend(row.position)
    keys.push(row.key)
  })
  markerCount.value = markers.length
  // Re-frame only when the set of trucks changes, so a refresh doesn't undo
  // the viewer's own pan and zoom.
  const setKey = keys.slice().sort().join('|')
  if (setKey === fittedSet || selectedKey.value) return
  fittedSet = setKey
  if (keys.length > 1) map.fitBounds(bounds, 48)
  else if (keys.length === 1) {
    map.setCenter(bounds.getCenter())
    map.setZoom(9)
  }
}

// The open load's legs, drawn as the single-load page draws its route: a white
// line with blue dashes for the leg the truck is on, grey dashes for the one after.
function renderRoute() {
  const maps = window.google && window.google.maps
  dropRoute()
  const row = selected.value
  if (!map || !maps || !row) return
  row.route.forEach((leg, i) => {
    const color = i === 0 ? '#2563eb' : '#64748b'
    routeLines.push(new maps.Polyline({
      map,
      path: leg.points,
      clickable: false,
      strokeColor: '#ffffff',
      strokeOpacity: 0.9,
      strokeWeight: 5,
      zIndex: i === 0 ? 2 : 1,
      icons: [{ icon: { path: 'M 0,-1 0,1', strokeColor: color, strokeOpacity: 1, scale: 3 }, offset: '0', repeat: '20px' }],
    }))
  })
  if (maps.marker) {
    const loaded = row.route.find((l) => l.leg === 'loaded')
    const toShipper = row.route.find((l) => l.leg === 'to_shipper')
    const last = row.route[row.route.length - 1]
    const pickup = loaded ? loaded.points[0] : toShipper ? toShipper.points[toShipper.points.length - 1] : null
    const drop = last && last.leg !== 'to_shipper' ? last.points[last.points.length - 1] : null
    if (pickup && row.statusClass !== 'in_transit') {
      routeDots.push(new maps.marker.AdvancedMarkerElement({ map, position: pickup, content: createDotPin('#16a34a', 14), title: 'Pickup' }))
    }
    if (drop) {
      routeDots.push(new maps.marker.AdvancedMarkerElement({ map, position: drop, content: createDotPin('#dc2626', 14), title: 'Delivery' }))
    }
  }
  frameSelected()
}

// Frame the open load once per opening, clear of the panel where it covers the map.
function frameSelected() {
  const maps = window.google && window.google.maps
  const row = selected.value
  if (!map || !maps || !row || framedFor === row.key) return
  const bounds = new maps.LatLngBounds()
  let n = 0
  for (const leg of row.route) for (const p of leg.points) { bounds.extend(p); n++ }
  if (row.position) { bounds.extend(row.position); n++ }
  if (!n) return
  framedFor = row.key
  const pad = { top: 40, right: 40, bottom: 40, left: 40 }
  const narrow = window.matchMedia && window.matchMedia(NARROW_MQ).matches
  if (!narrow && mapEl.value && panelEl.value) {
    const box = mapEl.value.getBoundingClientRect()
    const panel = panelEl.value.getBoundingClientRect()
    const cover = Math.max(0, box.right - panel.left)
    if (cover > 0 && cover < box.width - 160) pad.right = cover + 40
  }
  if (n === 1) {
    map.setCenter(row.position)
    map.setZoom(10)
  } else {
    map.fitBounds(bounds, pad)
  }
}

watch(mapEl, async (el) => {
  const gen = ++mapGen
  dropMarkers()
  dropRoute()
  dropOverview()
  map = null
  mapReady.value = false
  fittedSet = null
  framedFor = ''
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
    renderOverview()
    renderRoute()
  } catch {
    if (gen === mapGen) mapFailed.value = true
  }
}, { flush: 'post' })

watch(rows, () => {
  renderMarkers()
  renderOverview()
  renderRoute()
}, { flush: 'post' })
watch(selectedKey, () => {
  renderMarkers()
  renderOverview()
  renderRoute()
}, { flush: 'post' })

onMounted(() => {
  tickTimer = setInterval(() => { now.value = Date.now() }, 5_000)
  document.addEventListener('visibilitychange', onVisibilityChange)
  document.addEventListener('keydown', onKeydown)
  if (props.preview || token) poll()
})

onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (tickTimer) clearInterval(tickTimer)
  if (activeRequest) activeRequest.abort()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  document.removeEventListener('keydown', onKeydown)
  mapGen++
  dropMarkers()
  dropRoute()
  dropOverview()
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
.fleet-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.25rem 0.75rem;
  padding: 0.6rem 1.25rem;
  background: #fef3c7;
  border-bottom: 1px solid #fde68a;
  color: #92400e;
  font-size: 0.8rem;
}
.fleet-preview strong { font-size: 0.9rem; color: #78350f; }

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
/* The status is a short sentence: it wraps inside its chip, so it never widens
   the table or runs off a phone. */
.fleet-chip-line {
  display: inline-block;
  max-width: 18rem;
  align-self: flex-start;
  white-space: normal;
  text-align: left;
  border-radius: 8px;
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.35;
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
}

/* ── Rows open the detail panel ──────────────────────── */
.fleet-row { cursor: pointer; }
.fleet-row:hover td { background: #f8fafc; }
.fleet-row.is-selected td { background: #e0f2fe; }
.fleet-row.is-late.is-selected td { background: #fee2e2; }
.fleet-col-action { width: 1%; }
.fleet-cell-action { text-align: right; white-space: nowrap; }
.fleet-details-btn {
  padding: 0.3rem 0.7rem;
  font: inherit;
  font-size: 0.75rem;
  font-weight: 700;
  color: #0f3460;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  cursor: pointer;
  min-height: 32px;
}
.fleet-details-btn:hover { background: #f1f5f9; }
.fleet-details-btn:focus-visible,
.fleet-panel-close:focus-visible,
.fleet-link-btn:focus-visible,
.fleet-panel-track:focus-visible,
.fleet-load-link:focus-visible {
  outline: 3px solid #38bdf8;
  outline-offset: 2px;
}
.fleet-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.fleet-hos.is-pending { color: #94a3b8; font-style: italic; }
.fleet-hos.is-flag { color: #b45309; font-weight: 700; }

/* ── Detail panel: a side panel; a bottom sheet below 760 px ── */
.fleet-panel {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 380px;
  max-width: 100%;
  z-index: 30;
  background: #ffffff;
  border-left: 1px solid #e2e8f0;
  box-shadow: -8px 0 24px rgba(15, 52, 96, 0.12);
  padding: 1rem 1.15rem 1.5rem;
  overflow-y: auto;
  box-sizing: border-box;
  outline: none;
}
.fleet-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.6rem;
}
.fleet-panel-title {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 700;
  color: #0f172a;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.fleet-panel-close {
  width: 40px;
  height: 40px;
  flex-shrink: 0;
  border-radius: 9999px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
  color: #334155;
  font-size: 1.4rem;
  line-height: 1;
  cursor: pointer;
}
.fleet-panel-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-bottom: 0.85rem;
}
.fleet-badge {
  padding: 0.2rem 0.55rem;
  font-size: 0.7rem;
  font-weight: 700;
  border-radius: 9999px;
  white-space: nowrap;
}
.fleet-badge.is-on-time { background: #dcfce7; color: #166534; }
.fleet-badge.is-late { background: #fee2e2; color: #b91c1c; }
.fleet-detail {
  margin: 0;
  display: grid;
  grid-template-columns: minmax(7.5rem, auto) 1fr;
  gap: 0.55rem 0.85rem;
  font-size: 0.85rem;
}
.fleet-detail dt {
  font-size: 0.68rem;
  font-weight: 700;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding-top: 0.1rem;
}
.fleet-detail dd {
  margin: 0;
  color: #0f172a;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
.fleet-detail dd.is-pending,
.fleet-detail .is-pending { color: #94a3b8; font-style: italic; }
.fleet-detail-sub { font-size: 0.76rem; color: #64748b; font-style: normal; }
.fleet-link-btn {
  align-self: flex-start;
  padding: 0;
  margin-top: 0.15rem;
  font: inherit;
  font-size: 0.78rem;
  font-weight: 600;
  color: #0f3460;
  background: none;
  border: none;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  min-height: 24px;
}
.fleet-detail-legend {
  margin: 1rem 0 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem 0.5rem;
  font-size: 0.76rem;
  color: #475569;
}
.fleet-legend-line {
  display: inline-block;
  width: 22px;
  height: 0;
  border-top: 3px dashed #2563eb;
}
.fleet-legend-line.is-later { border-top-color: #64748b; margin-left: 0.5rem; }
.fleet-panel-track {
  display: inline-block;
  margin-top: 1rem;
  padding: 0.55rem 0.9rem;
  border-radius: 10px;
  background: #0f3460;
  color: #ffffff;
  font-size: 0.82rem;
  font-weight: 700;
  text-decoration: none;
}

@media (max-width: 760px) {
  .fleet-table td.fleet-cell-action { justify-content: flex-end; border-bottom: none; padding-top: 0.6rem; }
  .fleet-table td.fleet-cell-action::before { content: none; }
  .fleet-details-btn { min-height: 40px; padding: 0.45rem 1rem; }
  .fleet-row.is-selected { background: #e0f2fe; }
  .fleet-row.is-selected td { background: transparent; }
  .fleet-row:hover td { background: transparent; }

  .fleet-panel {
    top: auto;
    left: 0;
    width: 100%;
    max-height: 70vh;
    border-left: none;
    border-top: 1px solid #e2e8f0;
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -8px 24px rgba(15, 52, 96, 0.16);
    padding: 0.85rem 1rem calc(1.25rem + env(safe-area-inset-bottom, 0px));
  }
  .fleet-detail { grid-template-columns: minmax(6.5rem, auto) 1fr; }
}
</style>
