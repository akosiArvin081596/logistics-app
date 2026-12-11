<template>
  <div ref="pageEl" class="load-detail">
    <!-- Top bar with back button -->
    <div class="detail-topbar">
      <van-button size="small" @click="$emit('back')">&#8592; Back</van-button>
      <span class="topbar-title">{{ loadId || 'Load Details' }}</span>
      <StatusBadge :status="status" />
    </div>

    <!-- Route summary -->
    <div v-if="route" class="route-banner">
      <span class="route-icon">&#128205;</span>
      <span class="route-text">{{ route }}</span>
    </div>

    <!-- The load's instructions from the rate con, first on the load (plan PR 4).
         Only while the server's flag is on (the payload then carries
         `_instructions`); what it shows is the server's (LoadInstructions.vue). -->
    <LoadInstructions v-if="load._instructions" :load-id="String(loadId || '')" :summary="load._instructions" />

    <!-- The C.H. Robinson plan email's first line, when the server has one for him (PlanEmailNote.vue). -->
    <PlanEmailNote :load-id="String(loadId || '')" />

    <!-- Every rate-con detail for this load, gear rules first (lib/rateconStopDetails.js). Nothing
         while the server's switch is off or the load has none. -->
    <LoadStopDetails :load-id="String(loadId || '')" />

    <!-- The arrival pickup date's read-only line: the server's facts, worded by lib/pickupArrival.js. -->
    <p v-if="pickupArrivalText" class="pickup-arrival" role="note">{{ pickupArrivalText }}</p>

    <!-- Phone-GPS outcome. Shown ONLY on the load whose Navigate button was
         actually tapped — DriverView folds that match into `phoneGpsModeActive`,
         because the status behind it is a module singleton and would otherwise
         follow the driver onto every load for the rest of the session.
         ⚠️ INFORMATIONAL, NEVER AN ERROR. Phone GPS only sharpens the moving map
         and the voice directions; ELD telemetry remains the sole source for
         tracking, driver pay and geofencing. A driver who declines it has broken
         nothing, so neither the wording nor the colour may imply otherwise. -->
    <div v-if="phoneGpsModeActive && phoneGpsStatus !== 'active'" class="phone-gps-banner" :class="bannerClass">
      <div class="phone-gps-text">
        <strong>{{ bannerTitle }}</strong>
        <span>{{ bannerMessage }}</span>
      </div>
      <button
        v-if="phoneGpsStatus !== 'unavailable'"
        type="button"
        class="phone-gps-btn"
        @click="$emit('enable-phone-gps')"
      >
        {{ phoneGpsStatus === 'denied' || phoneGpsStatus === 'error' ? 'Try Again' : 'Enable GPS' }}
      </button>
    </div>

    <!-- Status update + Route Map + smart guidance.
         Status only renders for active/working loads (assigned, dispatched,
         heading to shipper, at shipper, loading, in transit, at receiver,
         unloading). Pending
         acceptance loads use Accept/Reject at the bottom of the page;
         Delivered loads see StatusStepper's own "Load Delivered" state. -->
    <van-collapse v-model="openSections" class="detail-collapse" :border="false">
      <van-collapse-item v-if="isActiveLoad" title="Update Status" name="status">
        <div class="status-collapse-body">
          <StatusStepper
            :load="load"
            :headers="headers"
            :current-status="status"
            :driver-name="driverName"
            @update="$emit('status-update', $event)"
          />
        </div>
      </van-collapse-item>
      <van-collapse-item title="Route Map" name="map">
        <DriverRouteMap
          ref="routeMapRef"
          :load="load"
          :headers="headers"
          :driver-position="driverPosition"
          show-arrival
          :selected-alt-idx="selectedAltIdx"
          @update:selected-alt-idx="selectedAltIdx = $event"
          @route-data="onRouteData"
        />
      </van-collapse-item>
      <van-collapse-item
        v-if="routeData && routeData.routes && routeData.routes.length > 1"
        title="Route Options"
        name="alternatives"
      >
        <RouteAlternatives
          :alternatives="routeData.routes"
          :recommended-idx="routeData.recommendedIdx"
          :selected-idx="selectedAltIdx"
          :show-fuel="routeOptionsShowFuel"
          @select="selectedAltIdx = $event"
        />
      </van-collapse-item>
      <van-collapse-item
        v-if="activeRouteSteps && activeRouteSteps.length"
        title="Directions"
        name="directions"
      >
        <RouteDirections
          :steps="activeRouteSteps"
          :destination="routeData && routeData.navigationDestination"
        />
      </van-collapse-item>
      <!-- Miles left in tank + diesel stops on this route. Collapsed by default
           like everything below Status/Map — which also keeps the billed Google
           Places lookup opt-in: DriverFuelPanel fetches the stops only once
           `active` first turns true.
           `lazy-render=false` mounts the panel while the section is still shut
           so it can run its ONE cheap request — "does this run fit in the tank"
           — and hand the answer back up here. A driver who runs dry is, by
           definition, one who never thought to open a Fuel section, so that
           verdict has to reach the header rather than wait behind a tap. -->
      <van-collapse-item name="fuel" :lazy-render="false">
        <template #title>
          <span ref="fuelTitleEl" class="fuel-title">
            Fuel
            <span v-if="fuelBadge" class="fuel-badge" :class="'fb-' + fuelBadge.tone">
              {{ fuelBadge.text }}
            </span>
          </span>
        </template>
        <DriverFuelPanel
          :load-id="String(loadId || '')"
          :active="fuelSectionOpen"
          :runnable="loadStillToDrive"
          @plan="fuelPlan = $event"
        />
      </van-collapse-item>
    </van-collapse>

    <!-- Main accordion sections -->
    <van-collapse v-model="openSections" class="detail-collapse" :border="false">
      <van-collapse-item title="Status Timeline" name="timeline">
        <div class="timeline-collapse-body">
          <StatusTimeline :load-id="String(loadId || '')" compact />
        </div>
      </van-collapse-item>
      <van-collapse-item title="Truck Details" name="truck">
        <template v-if="truck">
          <div class="truck-detail-card">
            <img v-if="truck.has_photo || truck.photo" :src="truck.photo || '/api/driver/me/truck-photo'" class="truck-photo" />
            <div class="truck-fields">
              <van-cell title="Unit #" :value="truck.unit_number || '\u2014'" />
              <van-cell title="Make / Model" :value="[truck.make, truck.model].filter(Boolean).join(' ') || '\u2014'" />
              <van-cell title="Year" :value="truck.year || '\u2014'" />
              <van-cell title="VIN" :value="truck.vin || '\u2014'" />
              <van-cell title="License Plate" :value="truck.license_plate || '\u2014'" />
              <van-cell title="Status">
                <template #value>
                  <span :class="['truck-status', 'ts-' + (truck.status || 'Active').toLowerCase()]">{{ truck.status || 'Active' }}</span>
                </template>
              </van-cell>
            </div>
          </div>
        </template>
        <van-empty v-else description="No truck assigned to this driver" image="search" :image-size="60" />
      </van-collapse-item>

      <van-collapse-item title="Pickup Details" name="pickup">
        <template v-if="pickupFields.length">
          <van-cell
            v-for="f in pickupFields"
            :key="f.header"
            :title="f.label"
            :border="true"
          >
            <template #value>
              <div class="cell-value-row">
                <span v-if="f.parts && f.parts.cityStateZip" class="addr-stack-driver">
                  <span class="addr-street">{{ f.parts.street || f.parts.cityStateZip }}</span>
                  <span v-if="f.parts.street" class="addr-csz">{{ f.parts.cityStateZip }}</span>
                </span>
                <span v-else>{{ f.value || '\u2014' }}</span>
                <button v-if="isAddress(f.header) && f.value && pickupCoords" class="copy-btn" @click.stop="focusMapOn(pickupCoords)">
                  <span class="map-icon">&#128205;</span>
                </button>
                <button v-if="isAddress(f.header) && f.value" class="copy-btn" @click.stop="copyText(f.value)">
                  <span v-if="copiedField === f.header" class="copied-text">Copied</span>
                  <span v-else class="copy-icon">&#128203;</span>
                </button>
              </div>
            </template>
          </van-cell>
        </template>
        <van-empty v-else description="No pickup details available" image="search" :image-size="60" />
      </van-collapse-item>

      <van-collapse-item title="Drop-off Details" name="dropoff">
        <template v-if="dropoffFields.length">
          <van-cell
            v-for="f in dropoffFields"
            :key="f.header"
            :title="f.label"
            :border="true"
          >
            <template #value>
              <div class="cell-value-row">
                <span v-if="f.parts && f.parts.cityStateZip" class="addr-stack-driver">
                  <span class="addr-street">{{ f.parts.street || f.parts.cityStateZip }}</span>
                  <span v-if="f.parts.street" class="addr-csz">{{ f.parts.cityStateZip }}</span>
                </span>
                <span v-else>{{ f.value || '\u2014' }}</span>
                <button v-if="isAddress(f.header) && f.value && dropoffCoords" class="copy-btn" @click.stop="focusMapOn(dropoffCoords)">
                  <span class="map-icon">&#128205;</span>
                </button>
                <button v-if="isAddress(f.header) && f.value" class="copy-btn" @click.stop="copyText(f.value)">
                  <span v-if="copiedField === f.header" class="copied-text">Copied</span>
                  <span v-else class="copy-icon">&#128203;</span>
                </button>
              </div>
            </template>
          </van-cell>
        </template>
        <van-empty v-else description="No drop-off details available" image="search" :image-size="60" />
      </van-collapse-item>

      <van-collapse-item title="Documents" name="documents">
        <DocumentUpload
          :load-id="loadId"
          :driver-name="driverName"
          :row-index="load._rowIndex"
          @uploaded="onUploaded"
        />
        <DocumentList ref="docListRef" :load-id="loadId" />
      </van-collapse-item>

      <van-collapse-item title="Expenses" name="expenses">
        <div class="expenses-section">
          <!-- Receipts are taken on an active load, and for 7 days after
               delivery (owner, 2026-09-23) — the server's verdict on this load,
               see expenseWin below. A delivered load that still takes them says
               so, and until when; one that no longer does says why and who to
               ask, so "No expenses" is never all a driver holding a receipt sees. -->
          <div v-if="expenseCopy.note" class="expense-window-note" role="note">
            <strong>{{ expenseCopy.note.title }}</strong>
            <span>{{ expenseCopy.note.body }}</span>
          </div>
          <div v-else-if="expenseCopy.hint" class="expense-window-hint" role="note">
            {{ expenseCopy.hint }}
          </div>
          <!-- preset-load-id: this page IS the load, so the form starts on it
               rather than on a blank Load field whose "Select a load" error sat
               off-screen and made Submit look dead. -->
          <ExpenseForm
            v-if="showExpenseForm"
            :loads="[load]"
            :driver-name="driverName"
            :headers="headers"
            :preset-load-id="String(loadId || '')"
            :submit-handler="expenseSubmitHandler"
            @submit="$emit('expense-submit', $event)"
          />
          <div v-if="loadExpenses.length > 0" class="expense-history">
            <div class="expense-history-label">Expense History</div>
            <ExpenseCard
              v-for="exp in loadExpenses"
              :key="exp.id"
              :expense="exp"
              @preview="receiptPreview = $event"
            />
          </div>
          <van-empty v-else-if="!showExpenseForm" description="No expenses for this load" image="search" :image-size="60" />
        </div>
      </van-collapse-item>
    </van-collapse>

    <!-- Accept / Reject buttons for dispatched loads -->
    <div v-if="showResponseButtons" class="load-response-actions">
      <van-button type="danger" plain block :loading="responding" :disabled="responding" @click="$emit('decline', load)">Decline Load</van-button>
      <van-button type="primary" block :loading="responding" :disabled="responding" @click="$emit('accept', load)">Accept Load</van-button>
    </div>
    <div v-else-if="showAcceptedBadge" class="load-accepted-banner">
      <span>&#10003; Load Accepted</span>
    </div>

    <!-- Receipt preview (zoom + pan). ExpenseCard has always emitted
         `preview` on a receipt tap; until this was wired the emit went
         nowhere and tapping a receipt here did nothing. -->
    <ZoomableImage :src="receiptPreview" alt="Receipt preview" @close="receiptPreview = ''" />
  </div>
</template>

<script setup>
import { computed, ref, watch, watchEffect, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { Collapse as VanCollapse, CollapseItem as VanCollapseItem, Cell as VanCell, Button as VanButton, Empty as VanEmpty } from 'vant'
import { splitAddress, formatLoadRoute } from '../../lib/address.js'
import { isActiveLoadStatus, liveExpenseWindow, expenseWindowCopy } from '../../lib/expenseWindow.js'
import { driverFuelOf, driverFuelBadge } from '../../lib/driverFuelView.js'
import { milesText, planRangeReadout } from '../../lib/fuelReview.js'
import { hasRoadLeft } from '../../lib/loadProgress.js'
import { pickupArrivalLine } from '../../lib/pickupArrival.js'
import StatusBadge from '../shared/StatusBadge.vue'
import StatusTimeline from '../shared/StatusTimeline.vue'
import StatusStepper from './StatusStepper.vue'
import DocumentList from './DocumentList.vue'
import DocumentUpload from './DocumentUpload.vue'
import DriverRouteMap from './DriverRouteMap.vue'
import RouteAlternatives from './RouteAlternatives.vue'
import RouteDirections from './RouteDirections.vue'
import DriverFuelPanel from './DriverFuelPanel.vue'
import ExpenseForm from './ExpenseForm.vue'
import ExpenseCard from './ExpenseCard.vue'
import ZoomableImage from '../shared/ZoomableImage.vue'
import LoadInstructions from './LoadInstructions.vue'
import PlanEmailNote from './PlanEmailNote.vue'
import LoadStopDetails from './LoadStopDetails.vue'

const receiptPreview = ref('')

const props = defineProps({
  load: { type: Object, required: true },
  headers: { type: Array, default: () => [] },
  driverName: { type: String, default: '' },
  hasActiveJob: { type: Boolean, default: false },
  driverPosition: { type: Object, default: null },
  truck: { type: Object, default: null },
  loadExpenses: { type: Array, default: () => [] },
  responding: { type: Boolean, default: false },
  // Forwarded to the nested ExpenseForm as its awaitable `submit-handler`, so a
  // failure from inside a load's Expenses section keeps the driver's entry and
  // shows the reason — same behaviour as the standalone Expenses tab. Falls
  // back to the `expense-submit` emit when not supplied.
  expenseSubmitHandler: { type: Function, default: null },
  // Phone-GPS banner wiring. `phoneGpsModeActive` is NOT merely "is a status
  // set" — DriverView also requires that the status belongs to THIS load, i.e.
  // that Navigate was tapped here. Passing a bare status test from a future
  // caller resurrects a session-long banner on every load.
  phoneGpsModeActive: { type: Boolean, default: false },
  phoneGpsStatus: { type: String, default: '' },
  // The header's fuel chip was tapped: open the Fuel section. DriverView clears it on
  // `fuel-opened`, so the next tap is a new request even if the driver shut the section.
  openFuel: { type: Boolean, default: false },
})

const emit = defineEmits(['back', 'status-update', 'uploaded', 'accept', 'decline', 'expense-submit', 'enable-phone-gps', 'fuel-opened'])

// Status + Map open by default. Status is the primary action driver came
// here for; Map gives context. Everything else stays collapsed to keep
// the page short for older drivers.
const openSections = ref(['status', 'map'])
const copiedField = ref(null)
const routeMapRef = ref(null)
const docListRef = ref(null)

// Drives DriverFuelPanel's `active` prop. The panel treats the first true as
// its cue to fetch the STOPS, so the Google Places spend only happens once the
// driver actually opens the Fuel section.
const fuelSectionOpen = computed(() => openSections.value.includes('fuel'))

// The section sits below the status and the map, so it also comes into view: opened
// off screen, the tap would still look like nothing happened. It opens as a hand-open
// does, so the panel reads exactly as it would then.
const pageEl = ref(null)
const fuelTitleEl = ref(null)
watch(() => props.openFuel, async (asked) => {
  if (!asked) return
  if (!fuelSectionOpen.value) openSections.value = [...openSections.value, 'fuel']
  await nextTick()
  bringFuelIntoView()
  holdFuelInView()
  emit('fuel-opened')
}, { immediate: true })

function bringFuelIntoView() {
  fuelTitleEl.value?.scrollIntoView({ block: 'start' })
}

// Route Options, Directions, the map's rows and the instructions card land above the
// title after the first scroll, and not every browser holds a page's place when they do.
// So the title comes back each time the page changes size, until the driver touches
// the page, or until the first answers have landed or failed (useApi gives up at 20 s).
const FIRST_ANSWERS_MS = 20000
const DRIVER_TOUCHES = ['touchstart', 'pointerdown', 'wheel', 'keydown']
let stopHoldingFuel = () => {}
function holdFuelInView() {
  stopHoldingFuel()
  if (typeof ResizeObserver === 'undefined' || !pageEl.value) return
  const watcher = new ResizeObserver(bringFuelIntoView)
  const stop = () => {
    watcher.disconnect()
    clearTimeout(timer)
    for (const name of DRIVER_TOUCHES) window.removeEventListener(name, stop, true)
    stopHoldingFuel = () => {}
  }
  const timer = setTimeout(stop, FIRST_ANSWERS_MS)
  for (const name of DRIVER_TOUCHES) window.addEventListener(name, stop, { capture: true, passive: true })
  watcher.observe(pageEl.value)
  stopHoldingFuel = stop
}
onBeforeUnmount(() => stopHoldingFuel())

// The trip-fuel verdict, surfaced on the collapsed section header.
//
// ⚠️ THIS BADGE USED TO RETURN null FOR BOTH `clears` AND `unknown`, WHICH MADE
// A TRUCK WITH NO READABLE FUEL LOOK EXACTLY LIKE A TRUCK WITH A FULL TANK.
// That is the driver-side half of the 2026-08-17 run-dry: the range panel is
// behind a tap, so this strip is the only fuel signal a driver sees without
// going looking, and it said nothing in the one state that most needed saying.
// `unknown` is not "fine", it is "I cannot tell you", and it now says so.
//
// The original reasoning for staying silent on `clears` is kept and still
// stands — "a green tick on every load trains the eye to skip the strip, and
// then the one red badge that matters gets skipped with it". So `clears` does
// NOT get a tick. It gets the planning figure as a muted, uncoloured chip:
// that satisfies the client's "range displayed throughout" without minting a
// reassurance signal on every load. A number is information; a green tick is a
// verdict, and only the alarming verdicts earn colour.
const fuelPlan = ref(null)
const fuelBadge = computed(() => {
  const p = fuelPlan.value
  // With the driver gallons flag on, the badge reads only the block the section
  // reads ("Add 65 gal", "Check gauge"), never the verdict below.
  if (driverFuelOf(p)) return driverFuelBadge(p)
  const v = p && p.verdict
  if (v === 'insufficient') return { tone: 'bad', text: 'Fuel stop needed' }
  if (v === 'tight') return { tone: 'warn', text: 'Fuel is tight' }
  if (v === 'unknown') return { tone: 'warn', text: 'Fuel unknown' }
  if (v === 'clears') {
    // With a reserve, the server's usable miles: the figure the section headlines and
    // the header chip quotes, so the title doesn't show a second range beside them.
    const i = planRangeReadout(p)
    if (i.hasReserve) {
      return i.mustRefuelNow ? { tone: 'bad', text: 'Refuel now' } : { tone: 'plain', text: `${milesText(i.usable)} mi range` }
    }
    // decidedOn is the interval's LOW end — the same number the panel headlines.
    // Never substitute typical/rangeMiles here; that is the original bug.
    const mi = p.decidedOn
    if (mi != null && Number.isFinite(Number(mi))) {
      return { tone: 'plain', text: `${Math.round(Number(mi))} mi range` }
    }
  }
  return null
})
// Route Options' gallons are Google's estimate for a car. With the driver gallons
// block on screen they are hidden, so the driver sees one gallons figure.
const routeOptionsShowFuel = computed(() => !driverFuelOf(fuelPlan.value))

// Banner text + styling.
//
// ⚠️ THE COPY IS DELIBERATELY UN-ALARMING, AND THAT IS THE POINT OF IT. This
// used to read "GPS permission denied — Re-enable location in Chrome site
// settings", in red, which described a broken app. It is not: phone GPS was
// demoted to a display-and-voice nicety when phone position reporting was
// retired, so a driver who declines it still has a live truck pin, a tracked
// load, correct pay and working geofences — everything except turn-by-turn on
// this handset. Every message therefore says what is still working before it
// says what is not, and no state renders red.
const bannerTitle = computed(() => {
  switch (props.phoneGpsStatus) {
    case 'requesting': return 'Waiting for location permission…'
    case 'denied': return 'Phone location is off'
    case 'error': return 'No phone location right now'
    case 'unavailable': return 'This browser has no location access'
    default: return 'Turn on phone location for navigation'
  }
})
const bannerMessage = computed(() => {
  switch (props.phoneGpsStatus) {
    case 'requesting': return 'Allow location to get turn-by-turn guidance on this phone. Your truck is tracked either way.'
    case 'denied': return 'Turn-by-turn guidance uses it. Your truck is still tracked by its ELD, so dispatch sees you and your pay is unaffected. To use it, re-enable location in your browser settings and tap Try Again.'
    case 'error': return 'Turn-by-turn guidance is paused for now. The map still follows your truck’s ELD position.'
    case 'unavailable': return 'Turn-by-turn guidance isn’t available in this browser. The map still follows your truck’s ELD position.'
    default: return 'It sharpens the moving map and the spoken directions. Your truck’s position still comes from the ELD.'
  }
})
const bannerClass = computed(() => {
  // No red state. See the note above — the loudest this gets is "worth a tap".
  if (props.phoneGpsStatus === 'denied' || props.phoneGpsStatus === 'error' || props.phoneGpsStatus === 'unavailable') return 'phone-gps-banner-notice'
  if (props.phoneGpsStatus === 'requesting') return 'phone-gps-banner-pending'
  return 'phone-gps-banner-info'
})

// Smart route guidance state — DriverRouteMap emits 'route-data' after every
// successful /api/route?alternatives=true call. We store it here so the
// sibling collapses (Route Options + Directions) render off the same payload
// without each component refetching.
const selectedAltIdx = ref(0)
const routeData = ref(null)
function onRouteData(payload) {
  routeData.value = payload
}
const activeRouteSteps = computed(() => {
  const r = routeData.value?.routes?.[selectedAltIdx.value]
  return r?.steps || []
})

function onUploaded(payload) {
  // Refresh the document list so the new upload appears immediately.
  docListRef.value?.refresh?.()
  // Bubble up so DriverView can refresh derived state (e.g. _podCount which
  // gates the Delivered button in StatusStepper).
  emit('uploaded', payload)
}

function isAddress(header) {
  return /address|addr|location/i.test(header)
}

const pickupCoords = computed(() => {
  const latCol = (props.headers || []).find(h => /origin.*lat|pickup.*lat|shipper.*lat/i.test(h))
  const lngCol = (props.headers || []).find(h => /origin.*l(on|ng)|pickup.*l(on|ng)|shipper.*l(on|ng)/i.test(h))
  if (!latCol || !lngCol) return null
  const lat = parseFloat(props.load[latCol])
  const lng = parseFloat(props.load[lngCol])
  return !isNaN(lat) && !isNaN(lng) ? [lat, lng] : null
})

const dropoffCoords = computed(() => {
  const latCol = (props.headers || []).find(h => /dest.*lat|drop.*lat|receiver.*lat|delivery.*lat/i.test(h))
  const lngCol = (props.headers || []).find(h => /dest.*l(on|ng)|drop.*l(on|ng)|receiver.*l(on|ng)|delivery.*l(on|ng)/i.test(h))
  if (!latCol || !lngCol) return null
  const lat = parseFloat(props.load[latCol])
  const lng = parseFloat(props.load[lngCol])
  return !isNaN(lat) && !isNaN(lng) ? [lat, lng] : null
})

function focusMapOn(coords) {
  if (!openSections.value.includes('map')) {
    openSections.value = [...openSections.value, 'map']
  }
  setTimeout(() => {
    routeMapRef.value?.focusOn(coords[0], coords[1])
  }, 150)
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => {
    // Find which field was copied to show "Copied" feedback
    const all = [...pickupFields.value, ...dropoffFields.value]
    const field = all.find(f => f.value === text)
    if (field) {
      copiedField.value = field.header
      setTimeout(() => { copiedField.value = null }, 1500)
    }
  })
}

function findCol(headers, regex) {
  return (headers || []).find((h) => regex.test(h)) || null
}

const statusCol = computed(() => findCol(props.headers, /status/i))
const loadIdCol = computed(() => findCol(props.headers, /load.?id|job.?id/i))

const status = computed(() => statusCol.value ? (props.load[statusCol.value] || '').trim() : '')
const loadId = computed(() => loadIdCol.value ? props.load[loadIdCol.value] : '')
const isPending = computed(() => /^(assigned|dispatched|)$/i.test(status.value))
const isDispatched = computed(() => /^(dispatched)$/i.test(status.value))
const showResponseButtons = computed(() => isDispatched.value && !props.load._accepted)
const showAcceptedBadge = computed(() => isDispatched.value && props.load._accepted)
// The same status set the expense verdict falls back to (lib/expenseWindow.js),
// so the stepper and the form can never disagree about what "active" means.
const isActiveLoad = computed(() => isActiveLoadStatus(status.value))

// The phone's clock, re-read once a minute while this page is open and again the
// moment the app returns to the foreground. Without it the window below was
// re-checked only when the load data changed, so a page left open past the
// closing time kept saying "Open until …" (the server refuses the submit
// either way).
const nowTick = ref(Date.now())
let nowTimer = null
function refreshNow() { nowTick.value = Date.now() }
function onVisibility() { if (document.visibilityState === 'visible') refreshNow() }
onMounted(() => {
  nowTimer = setInterval(refreshNow, 60 * 1000)
  document.addEventListener('visibilitychange', onVisibility)
})
onBeforeUnmount(() => {
  clearInterval(nowTimer)
  document.removeEventListener('visibilitychange', onVisibility)
})

const pickupArrivalText = computed(() => pickupArrivalLine(props.load))

// May the driver add a receipt here? The SERVER's verdict for this load
// (`_expenseWindow`, from GET /api/driver/:driverName — active, or delivered
// within the last 7 days), re-checked against this phone's clock (nowTick). Never
// re-derived from the status here; POST /api/expenses enforces the same verdict.
const expenseWin = computed(() => liveExpenseWindow(props.load && props.load._expenseWindow, { status: status.value, now: nowTick.value }))
const expenseCopy = computed(() => expenseWindowCopy(expenseWin.value))

// Once the form has been on screen for THIS load it stays for as long as the
// page does, even if the window closes underneath it — the page was left open
// across the 7-day mark, or the load was marked delivered from the sheet, which
// records no delivery time. Taking the form away would throw out a half-typed
// entry and its photo. Left in place, the hint above it says why a submit will
// be refused, the server refuses it with the same reason, and the entry stays on
// screen. A different load starts over.
const expenseFormLoadId = ref(null)
watchEffect(() => {
  if (expenseWin.value.eligible) expenseFormLoadId.value = String(loadId.value || '')
})
const showExpenseForm = computed(() =>
  expenseWin.value.eligible ||
  (expenseFormLoadId.value !== null && expenseFormLoadId.value === String(loadId.value || '')),
)

// "Is there still road left on this load?" — gates the Fuel section's trip
// check. On a delivered load that check is not merely useless but WRONG: it
// would measure from where the truck is NOW to a destination it already reached
// and tell a driver reviewing last month's paperwork that they haven't the fuel
// to make it. Same status set the driver store splits Active from Historical on.
const loadStillToDrive = computed(() => hasRoadLeft(status.value))

// See LoadCard.vue \u2014 identical reasoning. `Details` is the commodity column and
// is only consulted for a route when it is genuinely route-shaped.
const route = computed(() => formatLoadRoute(props.load, props.headers))

const pickupFields = computed(() => {
  const exclude = /lat|lng|lon/i
  return props.headers
    .filter(h => /pickup|shipper/i.test(h) && !exclude.test(h))
    .map(h => {
      const value = (props.load[h] || '').trim()
      return {
        header: h,
        label: h.replace(/pickup\s*|shipper\s*/gi, '').trim() || h,
        value,
        // Two display lines for address fields; null for non-address fields.
        parts: isAddress(h) ? splitAddress(value) : null
      }
    })
})

const dropoffFields = computed(() => {
  const exclude = /lat|lng|lon/i
  return props.headers
    .filter(h => /drop.?off|deliv|receiver|consignee/i.test(h) && !exclude.test(h))
    .map(h => {
      const value = (props.load[h] || '').trim()
      return {
        header: h,
        label: h.replace(/drop.?off\s*|delivery\s*|deliv\s*|receiver\s*|consignee\s*/gi, '').trim() || h,
        value,
        parts: isAddress(h) ? splitAddress(value) : null
      }
    })
})
</script>

<style scoped>
.load-detail {
  padding: 0 0.25rem;
  padding-bottom: 120px;
}

.detail-topbar {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.75rem;
}

.topbar-title {
  font-size: 0.95rem;
  font-weight: 700;
  font-family: 'JetBrains Mono', monospace;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.route-banner {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  padding: 0.6rem 0.75rem;
  background: var(--bg);
  border-radius: 8px;
  margin-bottom: 0.75rem;
}

/* Information only, so neutral, like the route banner above it. */
.pickup-arrival {
  margin: 0 0 0.75rem;
  padding: 0.6rem 0.75rem;
  background: var(--bg);
  border-radius: 8px;
  font-size: 0.85rem;
  line-height: 1.4;
}

/* Status update lives inside a van-collapse-item now (toggleable like
   the other detail sections, per 2026-05-14 client direction). Keep the
   StatusStepper's inner card flat so it doesn't double-frame inside the
   accordion, and keep the "next step" button at the larger size we used
   on the old hero card — older drivers, gloved hands, sun glare. */
.status-collapse-body {
  padding: 0.5rem 0.5rem 0.75rem;
}
.status-collapse-body :deep(.card) {
  background: transparent;
  border: none;
  padding: 0;
  margin-bottom: 0;
  box-shadow: none;
}
.status-collapse-body :deep(.action-btn.primary) {
  min-height: 60px;
  font-size: 1rem;
  letter-spacing: 0.01em;
}

.route-icon {
  font-size: 0.85rem;
  flex-shrink: 0;
}

.route-text {
  font-size: 0.82rem;
  font-weight: 500;
  color: var(--text);
  line-height: 1.35;
}

.detail-collapse {
  margin-bottom: 0.75rem;
  border-radius: var(--radius);
  overflow: hidden;
}

.detail-collapse :deep(.van-collapse-item__content) {
  padding: 0;
}

/* Fuel section header + its verdict badge. Wraps rather than truncates: the
   badge is the part worth reading, so on a narrow phone it takes a second line
   instead of an ellipsis. */
.fuel-title {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.45rem;
  /* Scrolled to from the header's chip: it lands below the fixed header, not under it. */
  scroll-margin-top: calc(var(--driver-header-height, 52px) + 1rem);
}
.fuel-badge {
  padding: 0.1rem 0.45rem;
  border-radius: 6px;
  font-size: 0.7rem;
  font-weight: 800;
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.fuel-badge.fb-warn {
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #fde68a;
}
.fuel-badge.fb-bad {
  background: #dc2626;
  color: #fff;
  border: 1px solid #b91c1c;
}
/* `clears` — information, not reassurance. Neutral grey and a lighter weight so
   it reads as a figure rather than an all-clear; see the note on fuelBadge for
   why this must not become a green tick. */
.fuel-badge.fb-plain {
  background: #f1f5f9;
  color: #475569;
  border: 1px solid #e2e8f0;
  font-weight: 600;
}

.detail-collapse :deep(.doc-upload) {
  margin-top: 0;
  background: transparent;
  border: none;
  padding: 0.5rem;
  margin-bottom: 0;
}

.detail-collapse :deep(.card) {
  background: transparent;
  border: none;
  padding: 0;
  margin-bottom: 0;
  box-shadow: none;
}

.cell-value-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  justify-content: flex-end;
}
.copy-btn {
  border: none;
  background: none;
  cursor: pointer;
  padding: 0.15rem;
  font-size: 0.85rem;
  line-height: 1;
  opacity: 0.5;
  transition: opacity 0.15s;
  flex-shrink: 0;
}
.copy-btn:hover {
  opacity: 1;
}
.copied-text {
  font-size: 0.65rem;
  font-weight: 600;
  color: #16a34a;
}
.map-icon {
  font-size: 0.85rem;
  line-height: 1;
}
/* Two-line address: street on line 1, "City, ST ZIP" muted on line 2.
   Right-aligned to match .cell-value-row (justify-content: flex-end). */
.addr-stack-driver {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  text-align: right;
  line-height: 1.3;
  min-width: 0;
}
.addr-stack-driver .addr-csz {
  font-size: 0.85em;
  color: var(--text-dim, #64748b);
}

/* Truck Details */
.truck-detail-card { padding: 0.25rem 0; }
.truck-photo {
  width: 100%; max-height: 160px; object-fit: cover;
  border-radius: 8px; margin-bottom: 0.5rem;
}
.truck-status {
  display: inline-flex; padding: 0.1rem 0.5rem; border-radius: 10px;
  font-size: 0.7rem; font-weight: 600;
}
.ts-active { background: rgba(52,211,153,0.15); color: #34d399; }
.ts-inactive { background: rgba(156,163,175,0.15); color: #9ca3af; }
.ts-maintenance { background: rgba(251,191,36,0.15); color: #f59e0b; }
.ts-oos { background: rgba(239,68,68,0.15); color: #ef4444; }

.load-response-actions { display: flex; gap: 0.75rem; padding: 1rem 0.5rem; }
.load-response-actions .van-button { flex: 1; font-weight: 600; height: 44px; border-radius: 10px; }
.load-accepted-banner { text-align: center; padding: 0.75rem; margin: 0.75rem 0; background: #ecfdf5; color: #047857; font-weight: 600; border-radius: 10px; font-size: 0.9rem; }

.expenses-section { padding: 0.5rem; background: var(--bg, #f8f9fa); border-radius: 8px; }
.expense-history { margin-top: 0.75rem; }
.expense-history-label { font-size: 0.72rem; font-weight: 600; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.5rem; padding-top: 0.5rem; border-top: 1px solid var(--border, #e5e7eb); }

/* Receipt window on a delivered load. The note (still open) is blue —
   information, nothing is wrong. The hint (closed, or no delivery time on
   record) is slate, not red: nothing failed, it only says who can add it now. */
.expense-window-note,
.expense-window-hint {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  margin-bottom: 0.6rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid;
  border-radius: 8px;
  font-size: 0.8rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.expense-window-note { background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a; }
.expense-window-note strong { font-size: 0.82rem; font-weight: 700; }
.expense-window-hint { background: #f8fafc; border-color: #cbd5e1; color: #334155; }

/* Phone-GPS banner. Informational only — see the note beside bannerTitle.
   There is deliberately NO red variant: this banner reports an optional
   navigation convenience, and red here reads as "your load isn't being
   tracked", which is never true. */
.phone-gps-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.7rem 0.9rem;
  margin: 0.6rem 0;
  border-radius: 10px;
  font-size: 0.85rem;
}
.phone-gps-text { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; flex: 1; }
.phone-gps-text strong { font-weight: 700; font-size: 0.88rem; }
.phone-gps-text span { font-size: 0.78rem; line-height: 1.35; opacity: 0.85; }
.phone-gps-btn {
  flex: 0 0 auto;
  padding: 0.5rem 0.9rem;
  border-radius: 8px;
  border: none;
  font-weight: 600;
  font-size: 0.82rem;
  cursor: pointer;
  background: #fff;
  color: #1f2937;
  box-shadow: 0 1px 2px rgba(0,0,0,0.1);
}
.phone-gps-btn:active { transform: scale(0.97); }
.phone-gps-banner-info {
  background: #eff6ff;
  color: #1e40af;
  border: 1px solid #bfdbfe;
}
.phone-gps-banner-info .phone-gps-btn { background: #2563eb; color: #fff; }
.phone-gps-banner-pending {
  background: #fefce8;
  color: #854d0e;
  border: 1px solid #fde68a;
}
/* Replaced the old red `-error` variant. Slate, not red: nothing is failing —
   the driver simply hasn't granted an optional permission. */
.phone-gps-banner-notice {
  background: #f8fafc;
  color: #334155;
  border: 1px solid #cbd5e1;
}
.phone-gps-banner-notice .phone-gps-btn { background: #475569; color: #fff; }
</style>
