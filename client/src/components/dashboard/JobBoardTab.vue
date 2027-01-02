<template>
  <div>
    <!-- Manual rate-con ingestion. Loads normally only exist because a rate-con
         email fired the n8n workflow; when that email never arrives, this is how
         a dispatcher gets the load in without retyping it. Drop → review → create,
         and the new load lands in this very list (Unassigned). -->
    <div class="ratecon-slot">
      <RateConDropzone compact @extracted="onRateConExtracted" />
    </div>

    <div class="dash-search-bar" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        <Input v-model="searchQuery" type="text" :placeholder="isMobile ? SEARCH_PLACEHOLDER_PHONE : SEARCH_PLACEHOLDER" class="max-w-[320px]" />
        <!-- Stays while it is on, even at (0), so a refresh that leaves no load
             to review can't hide the filter with every load behind it. -->
        <button
          v-if="needsReviewCount > 0 || needsReviewOnly"
          type="button"
          :style="reviewToggleStyle"
          :aria-pressed="needsReviewOnly"
          :title="needsReviewOnly ? 'Showing only loads that need review' : REVIEW_FILTER_TITLE"
          @click="needsReviewOnly = !needsReviewOnly"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          Needs Review ({{ needsReviewCount }})
        </button>
      </div>
      <PaginationBar :page="page" :page-size="pageSize" :total="filteredJobs.length" :total-pages="totalPages" :sizes="sizes" keep-size-choice @go="goTo" @size="setSize" style="margin:0;padding:0;border:none;" />
    </div>

    <div class="overflow-x-auto">
      <SkeletonLoader v-if="loading" />
      <EmptyState v-else-if="filteredJobs.length === 0">{{ emptyMessage }}</EmptyState>
      <!-- Mobile: card-per-load. Tap the card body → detail modal. Assign
           dropdown stays inline so dispatch can handle the most common
           action without opening anything. -->
      <div v-else-if="isMobile" class="mobile-job-list">
        <div v-for="job in paginatedItems" :key="job._rowIndex" class="mobile-job-card" @click="openDetail(job)">
          <div class="mobile-job-head">
            <div class="mobile-job-id">
              <span v-if="needsReview(job)" :style="reviewBadgeStyle" :title="reviewReasonText(job)">⚠ {{ reviewBadgeText(job) }}</span>
              {{ cellValue(job, loadIdCol) || loadIdShown(job, loadIdCol) || '—' }}
              <span v-if="refVia(job)" class="ref-chip">{{ refChipText(refVia(job)) }}</span>
            </div>
            <StatusBadge :status="statusValueOf(job) || 'Unassigned'" />
          </div>
          <div class="mobile-job-route">
            <div class="mobile-job-row"><span class="mobile-job-label">Pickup</span>
              <span class="addr-stack">
                <span class="addr-street">{{ job._pickupStreet || job._pickupLocation || '—' }}</span>
                <span v-if="job._pickupStreet && job._pickupLocation" class="addr-csz">{{ job._pickupLocation }}</span>
              </span>
            </div>
            <div class="mobile-job-row"><span class="mobile-job-label">Drop-off</span>
              <span class="addr-stack">
                <span class="addr-street">{{ job._dropStreet || job._dropLocation || '—' }}</span>
                <span v-if="job._dropStreet && job._dropLocation" class="addr-csz">{{ job._dropLocation }}</span>
              </span>
            </div>
          </div>
          <div v-if="!hideAssign(job)" class="mobile-job-actions" @click.stop>
            <select v-model="assignSelections[job._rowIndex]" class="dash-select mobile-job-select">
              <option value="">Select driver</option>
              <option v-for="d in drivers" :key="d.name" :value="d.name">{{ driverLabel(d) }}</option>
            </select>
            <Button size="sm" class="mobile-job-btn" @click="assign(job)">Assign</Button>
            <Button v-if="auth.isSuperAdmin" variant="destructive" size="sm" class="mobile-job-btn" title="Cancel load (no driver needed)" @click="confirmCancel(job)">&#10005;</Button>
          </div>
        </div>
      </div>
      <!-- Desktop: existing table unchanged -->
      <Table v-else>
        <TableHeader>
          <TableRow>
            <TableHead v-for="col in displayCols" :key="col">{{ col }}</TableHead>
            <TableHead>Assign Driver</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="job in paginatedItems" :key="job._rowIndex" class="cursor-pointer" @click="openDetail(job)">
            <TableCell v-for="col in displayCols" :key="col">
              <StatusBadge v-if="/status/i.test(col)" :status="job[col] || 'Unassigned'" />
              <div v-else-if="col === 'Pickup' || col === 'Drop-off'" class="addr-cell">
                <span class="addr-street">{{ addrStreet(job, col) || addrCsz(job, col) || '—' }}</span>
                <span v-if="addrStreet(job, col) && addrCsz(job, col)" class="addr-csz">{{ addrCsz(job, col) }}</span>
              </div>
              <template v-else-if="col === loadIdCol">
                <span v-if="needsReview(job)" :style="reviewBadgeStyle" :title="reviewReasonText(job)">⚠ {{ reviewBadgeText(job) }}</span>
                {{ cellValue(job, col) || loadIdShown(job, col) }}
                <span v-if="refVia(job)" class="ref-chip">{{ refChipText(refVia(job)) }}</span>
              </template>
              <template v-else>{{ cellValue(job, col) }}</template>
            </TableCell>
            <TableCell @click.stop>
              <div v-if="!hideAssign(job)" class="flex items-center gap-2">
                <select v-model="assignSelections[job._rowIndex]" class="dash-select" style="min-width:140px">
                  <option value="">Select driver</option>
                  <option v-for="d in drivers" :key="d.name" :value="d.name">{{ driverLabel(d) }}</option>
                </select>
                <Button size="sm" @click="assign(job)">Assign</Button>
                <Button v-if="auth.isSuperAdmin" variant="destructive" size="sm" title="Cancel load (no driver needed)" @click="confirmCancel(job)">&#10005;</Button>
              </div>
              <span v-else class="text-gray-300">&mdash;</span>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
    <Dialog :open="!!selectedJob" @update:open="v => { if (!v) selectedJob = null }">
      <DialogContent class="max-w-[700px] max-h-[88vh] flex flex-col overflow-hidden" style="padding:0;">
        <DialogHeader class="border-b border-gray-100 bg-muted/50" style="padding:1.25rem 1.5rem;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;">
            <div class="flex items-center gap-3" style="flex-wrap:wrap;">
              <DialogTitle>{{ loadIdShownValue || 'Load Details' }}</DialogTitle>
              <StatusBadge v-if="statusValue" :status="statusValue" />
              <span v-if="selectedJob && needsReview(selectedJob)" :style="reviewBadgeStyle" :title="reviewReasonText(selectedJob)">⚠ {{ reviewBadgeText(selectedJob) }}</span>
            </div>
            <div style="display:flex;gap:0.5rem;align-items:center;">
              <!-- The public tracking page is keyed on the Load ID itself, so a
                   load whose ID this user is served withheld has no link to copy
                   (decision 7, the Dispatcher Load ID plan). -->
              <span v-if="selectedLoadIdWithheld" style="font-size:0.75rem;color:#6b7280;">Ask a Super Admin for this link</span>
              <button
                v-else-if="loadIdValue"
                type="button"
                :style="copyBtnStyle"
                title="Share tracking link with the customer"
                @click="copyTrackingLink"
              >
                <svg v-if="!linkCopied" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M20 6 9 17l-5-5"/></svg>
                {{ linkCopied ? 'Link copied' : 'Copy tracking link' }}
              </button>
              <button
                v-if="loadIdValue && auth.isSuperAdmin"
                type="button"
                :style="deleteBtnStyle"
                :disabled="deleting"
                title="Remove this load from every list and KPI (soft delete, recoverable)"
                @click="showDeleteConfirm = true"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                {{ deleting ? 'Deleting...' : 'Delete' }}
              </button>
            </div>
          </div>
          <DialogDescription class="sr-only">Details for load {{ loadIdShownValue }}</DialogDescription>
        </DialogHeader>
        <div style="padding:1.25rem;overflow-y:auto;flex:1;">
          <TrackLinkRevoke v-if="loadRefValue && !selectedLoadIdWithheld" :load-id="loadRefValue" />
          <!-- An unconfirmed rate-con pickup date: why, and in an open month the
               button that keeps the date as it is (the closed-month code has none). -->
          <div v-if="selectedJob && pickupReview(selectedJob)" class="pickup-review" role="note">
            <span>{{ pickupReviewText(selectedJob) }}</span>
            <button v-if="canConfirmPickup && canMarkPickupConfirmed(selectedJob, loadIdCol)" type="button" class="pickup-review-btn" :disabled="pickupMarking" :title="pickupConfirmTitle(selectedJob)" @click="markPickupConfirmed">{{ pickupMarking ? 'Marking…' : pickupConfirmLabel(selectedJob) }}</button>
          </div>
          <p v-if="pickupMarkError" class="pickup-review-error" role="alert">{{ pickupMarkError }}</p>
          <!-- The arrival pickup date's read-only line: the server's facts, worded by lib/pickupArrival.js. -->
          <p v-if="selectedJob && pickupArrivalLine(selectedJob)" class="pickup-arrival" role="note">{{ pickupArrivalLine(selectedJob) }}</p>
          <div v-if="selectedJob && (selectedJob._pickupStreet || selectedJob._pickupLocation || selectedJob._dropStreet || selectedJob._dropLocation)" style="margin-bottom:1rem;">
            <div class="dash-section-title">Pickup &amp; Drop-off</div>
            <div class="dash-detail-grid">
              <div style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">Pickup</span>
                <span class="addr-street" style="font-size:0.875rem;">{{ selectedJob._pickupStreet || selectedJob._pickupLocation || '—' }}</span>
                <span v-if="selectedJob._pickupStreet && selectedJob._pickupLocation" class="addr-csz" style="font-size:0.8rem;">{{ selectedJob._pickupLocation }}</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">Drop-off</span>
                <span class="addr-street" style="font-size:0.875rem;">{{ selectedJob._dropStreet || selectedJob._dropLocation || '—' }}</span>
                <span v-if="selectedJob._dropStreet && selectedJob._dropLocation" class="addr-csz" style="font-size:0.8rem;">{{ selectedJob._dropLocation }}</span>
              </div>
            </div>
          </div>
          <template v-for="section in detailSections" :key="section.title">
            <div v-if="section.fields.length" style="margin-bottom:1rem;">
              <div class="dash-section-title">{{ section.title }}</div>
              <div class="dash-detail-grid">
                <div v-for="field in section.fields" :key="field.col" :style="[field.wide ? 'grid-column:span 2' : '']" style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                  <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">{{ field.col }}</span>
                  <span style="font-size:0.875rem;">
                    <StatusBadge v-if="/status/i.test(field.col) && field.value" :status="field.value" />
                    <template v-else>{{ field.value || '\u2014' }}</template>
                  </span>
                </div>
              </div>
            </div>
          </template>
          <div style="margin-bottom:1rem;">
            <div class="dash-section-title">Route Map</div>
            <DriverRouteMap :load="selectedJob" :headers="mapHeaders" :driver-position="null" dispatch-mode />
          </div>
          <DriverInstructionsSection :load-id="loadRefValue" :open="!!selectedJob" @changed="onInstructionsChanged" />
          <RateConStopDetailsSection :load-id="loadRefValue" :open="!!selectedJob" />
        </div>
      </DialogContent>
    </Dialog>

    <!-- "Mark confirmed" asks first only when the pane shows evidence against the
         date: the driver's tap on another day, or a later rate con over a person's date. -->
    <ConfirmModal
      :open="!!pickupPrompt"
      :title="pickupPrompt ? pickupPrompt.title : ''"
      :message="pickupPrompt ? pickupPrompt.message : ''"
      :confirm-text="pickupPrompt ? pickupPrompt.confirmText : 'Confirm'"
      @confirm="answerPickupPrompt(true)"
      @cancel="answerPickupPrompt(false)"
    />

    <!-- Soft delete confirm — same pattern as ActiveLoadsTab. -->
    <ConfirmModal
      :open="showDeleteConfirm"
      title="Delete this load?"
      :message="`Removes ${loadIdValue || 'this load'} from every list and KPI (revenue, financials, investor dashboards). The sheet row stays for external audit; a Super Admin can restore the load via SQL if needed.\n\nIf the load's month is already closed, it can't be removed: closed months stay as recorded.`"
      confirm-text="Delete"
      :danger="true"
      :confirm-disabled="deleting"
      @confirm="runDelete"
      @cancel="closeDeleteConfirm"
    >
      <!-- The server's own words, in place. A period refusal names the month and
           the remedy; a toast that scrolls away (or, as before, a swallowed
           error and a dialog that just sits there) loses both. -->
      <p v-if="deleteError" class="delete-error" role="alert">{{ deleteError }}</p>
    </ConfirmModal>

    <!-- Queue confirm — appears when dispatching to a driver who's already on
         a load or has queued loads. Per Desilas Knox 2026-05-20. -->
    <ConfirmModal
      :open="!!pendingAssignment"
      title="Queue this load?"
      :message="pendingAssignmentMessage"
      confirm-text="Queue Load"
      @confirm="confirmQueueAssign"
      @cancel="pendingAssignment = null"
    />

    <!-- Cancel confirm — names the load and requires a reason, which is stored
         on the status-history row. -->
    <ConfirmModal
      :open="!!pendingCancel"
      title="Cancel this load?"
      :message="cancelMessage"
      confirm-text="Cancel Load"
      cancel-text="Keep Load"
      :danger="true"
      :confirm-disabled="cancelReason.trim().length < 3"
      @confirm="runCancel"
      @cancel="pendingCancel = null"
    >
      <label class="cancel-reason-label">
        Reason <span class="cancel-reason-req">(required)</span>
        <input
          v-model="cancelReason"
          type="text"
          maxlength="200"
          class="cancel-reason-input"
          placeholder="e.g. broker called it off"
        />
      </label>
    </ConfirmModal>

    <RateConReviewModal
      v-model:open="rateConOpen"
      :fields="rateConFields"
      :warnings="rateConWarnings"
      :pdf-base64="rateConPdf"
      :file-name="rateConFileName"
      :stop-details="rateConStopDetails"
      @created="onRateConCreated"
    />
  </div>
</template>

<script setup>
import { computed, reactive, ref, watch, nextTick } from 'vue'
import { useLoadboardPaging } from '../../composables/useLoadboardPaging'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useViewport } from '../../composables/useViewport'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import StatusBadge from '../shared/StatusBadge.vue'
import EmptyState from '../shared/EmptyState.vue'
import PaginationBar from '../shared/PaginationBar.vue'
import SkeletonLoader from '../shared/SkeletonLoader.vue'
import DriverRouteMap from '../driver/DriverRouteMap.vue'
import ConfirmModal from '../shared/ConfirmModal.vue'
import RateConDropzone from '../shared/RateConDropzone.vue'
import RateConReviewModal from '../shared/RateConReviewModal.vue'
import DriverInstructionsSection from './DriverInstructionsSection.vue'
import TrackLinkRevoke from './TrackLinkRevoke.vue'
import RateConStopDetailsSection from './RateConStopDetailsSection.vue'
import { freshInstructionCodes } from '../../lib/driverInstructionsView'
import { newTrackLink } from '../../lib/loadTrackLink'
import { useAuthStore } from '../../stores/auth'
import { useDashboardStore } from '../../stores/dashboard'
import { needsReview, countNeedsReview, reviewBadgeText, reviewReasonText, REVIEW_FILTER_TITLE, pickupReview, pickupReviewText, canMarkPickupConfirmed, pickupConfirmTitle, pickupConfirmLabel, runPickupConfirm, pickupConfirmedToast, pickupConfirmErrorText, pickupChanged, withoutPickupReview, freshReview, freshPane } from '../../lib/loadReview'
import { pickupArrivalLine } from '../../lib/pickupArrival'
import { searchLoads, refChipText, SEARCH_PLACEHOLDER, SEARCH_PLACEHOLDER_PHONE } from '../../lib/loadSearch'
import { completedEmptyText } from '../../lib/completedLoadsFilters'
import { parseJsonCell, detailValue } from '../../lib/loadDetail'
import { offDutySuffix } from '../../lib/availabilityText'
import { loadRef, loadIdShown, loadIdWithheld } from '../../lib/loadRef'

const props = defineProps({ jobs: { type: Array, required: true }, drivers: { type: Array, required: true }, headers: { type: Array, required: true }, loading: { type: Boolean, default: false }, active: { type: Boolean, default: true } })
watch(() => props.active, v => { if (!v) selectedJob.value = null })
// Phase: cancel/delete for unassigned loads (2026-04-22 client request). The
// parent DashboardView already has a handleCancel that reuses the same
// endpoint Active Loads uses; we just add the two new emits to opt in.
const emit = defineEmits(['assign', 'cancel', 'deleted'])
const api = useApi()
const { show: toast } = useToast()
const { isMobile } = useViewport()
const auth = useAuthStore()
const dashStore = useDashboardStore()
// The Driver instructions section changed this load's review codes: refresh the lists,
// then give the open load its fresh codes so its badge follows.
async function onInstructionsChanged() {
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
  await nextTick()
  const codes = freshInstructionCodes(selectedJob.value, props.jobs)
  if (codes && selectedJob.value) selectedJob.value = { ...selectedJob.value, _instructionsReview: codes }
}
function statusValueOf(job) { return statusCol.value ? (job[statusCol.value] || '').trim() : '' }
const assignSelections = reactive({})
watch(() => props.jobs, (jobs) => { jobs.forEach(j => { if (!(j._rowIndex in assignSelections)) assignSelections[j._rowIndex] = '' }) }, { immediate: true })
const selectedJob = ref(null)
const searchQuery = ref('')
const needsReviewOnly = ref(false)
const loadIdCol = computed(() => props.headers.find(h => /load.?id|job.?id/i.test(h)) || '')
const needsReviewCount = computed(() => countNeedsReview(props.jobs))
// "Mark confirmed" (POST /api/loads/pickup-confirmed): keeps the open load's
// Pickup Appointment as the day the pane shows. It asks first only when the
// pane shows evidence against that day (runPickupConfirm()); cancelling sends
// nothing. On success the badge clears at once, then the lists are read again;
// a refusal stays on screen in the server's words. When the cell's day changed
// since (409 PICKUP_CHANGED) the lists are read again too and the pane takes
// its refreshed row.
const canConfirmPickup = computed(() => auth.isSuperAdmin || auth.user?.role === 'Dispatcher')
const pickupMarking = ref(false)
const pickupMarkError = ref('')
const pickupPrompt = ref(null)
let pickupPromptAnswer = null
function askPickup(prompt) {
  return new Promise((resolve) => { pickupPromptAnswer = resolve; pickupPrompt.value = prompt })
}
function answerPickupPrompt(yes) {
  const answer = pickupPromptAnswer
  pickupPromptAnswer = null
  pickupPrompt.value = null
  if (answer) answer(yes)
}
watch(() => selectedJob.value && selectedJob.value._rowIndex, () => { pickupMarkError.value = ''; answerPickupPrompt(false) })
async function markPickupConfirmed() {
  const job = selectedJob.value
  if (!job || pickupMarking.value || pickupPrompt.value) return
  pickupMarkError.value = ''
  const same = () => selectedJob.value && selectedJob.value._rowIndex === job._rowIndex
  let changed = false
  try {
    const run = await runPickupConfirm(job, loadIdCol.value, {
      ask: askPickup,
      post: (url, body) => { pickupMarking.value = true; return api.post(url, body) },
    })
    if (!run.sent) return
    if (same()) selectedJob.value = withoutPickupReview(selectedJob.value)
    toast(pickupConfirmedToast(run.res), 'success')
  } catch (err) {
    changed = pickupChanged(err)
    if (same()) pickupMarkError.value = pickupConfirmErrorText(err)
    if (!changed) return
  } finally {
    pickupMarking.value = false
  }
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
  await nextTick()
  if (!same()) return
  if (changed) {
    const row = freshPane(selectedJob.value, props.jobs)
    if (row) selectedJob.value = row
    return
  }
  const fresh = freshReview(selectedJob.value, props.jobs)
  if (fresh) selectedJob.value = { ...selectedJob.value, _review: fresh }
}
// Load ID, or a reference number GET /api/dashboard attached as _refs
// (lib/loadSearch.js); refVia() names the reference a row was found by.
const searchResult = computed(() => {
  let pool = props.jobs
  if (needsReviewOnly.value) pool = pool.filter(needsReview)
  return searchLoads(pool, searchQuery.value, loadIdCol.value)
})
const filteredJobs = computed(() => searchResult.value.rows)
function refVia(job) { return searchResult.value.via.get(job) || null }
// The empty list names what is on. The count is over every unassigned load,
// searched or not, so with a search typed the line names the search as well.
const emptyMessage = computed(() => {
  if (searchQuery.value.trim()) return completedEmptyText({ review: needsReviewOnly.value, search: true })
  return needsReviewOnly.value ? 'No unassigned loads need review.' : 'All loads are assigned.'
})
const reviewToggleStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid ' + (needsReviewOnly.value ? '#f59e0b' : '#d1d5db'),
  background: needsReviewOnly.value ? '#fef3c7' : '#ffffff',
  color: needsReviewOnly.value ? '#92400e' : '#374151',
  transition: 'all 0.15s',
}))
const reviewBadgeStyle = {
  display: 'inline-flex', alignItems: 'center', verticalAlign: 'middle',
  marginRight: '0.4rem',
  padding: '1px 6px', fontSize: '0.62rem', fontWeight: '700',
  textTransform: 'uppercase', letterSpacing: '0.04em',
  borderRadius: '4px',
  border: '1px solid #fde68a',
  background: '#fffbeb',
  color: '#92400e',
  whiteSpace: 'nowrap',
}
const statusCol = computed(() => props.headers.find(h => /status/i.test(h)) || null)
function hideAssign(j) { if (statusCol.value && /^(completed|canceled)$/i.test((j[statusCol.value] || '').trim())) return true; return false }
async function openDetail(j) {
  selectedJob.value = { ...j }
  const hasLatCol = props.headers.some(h => /origin.*lat|pickup.*lat|dest.*lat|drop.*lat/i.test(h))
  if (!hasLatCol) {
    const lc = props.headers.find(h => /load.?id|job.?id/i.test(h))
    // The load's key when its Load ID is withheld from this user, else its ID (loadRef()).
    const lid = lc ? loadRef(j, lc).trim() : ''
    if (lid) {
      try {
        const g = await api.get(`/api/geocode/load/${encodeURIComponent(lid)}`)
        if (g.originLat) { selectedJob.value['Origin Lat'] = g.originLat; selectedJob.value['Origin Lng'] = g.originLng }
        if (g.destLat) { selectedJob.value['Dest Lat'] = g.destLat; selectedJob.value['Dest Lng'] = g.destLng }
      } catch { /* silent */ }
    }
  }
}
const mapHeaders = computed(() => {
  const h = [...props.headers]
  if (selectedJob.value && selectedJob.value['Origin Lat'] && !h.some(c => /origin.*lat/i.test(c))) h.push('Origin Lat', 'Origin Lng', 'Dest Lat', 'Dest Lng')
  return h
})
// 25 a page by default, 10/25/50/100 remembered per user (lib/loadboardPaging.js);
// the search above covers every row, and a new search starts at page 1.
const { page, pageSize, totalPages, paginatedItems, goTo, setSize, sizes } = useLoadboardPaging(filteredJobs, { tab: 'jobBoard', userId: auth.user?.id, resetOn: [searchQuery, needsReviewOnly] })
const brokerSourceCol = computed(() => props.headers.find(h => /broker/i.test(h)) || null)
const phoneSourceCol = computed(() => props.headers.find(h => /phone/i.test(h)) || null)
// Display columns: pick a small set of load-shape columns, then swap any
// matched origin/pickup and destination/drop columns for synthetic
// "Pickup" / "Drop-off" labels that render clean "City, ST ZIP" values
// from the server-side _pickupLocation / _dropLocation enrichment.
// Desilas asked for this 2026-04-20 — the raw pickup-info / drop-off-info
// sheet columns carry broker references that were confusing.
const ORIGIN_KW_RE = /origin|pickup|shipper/i
const DEST_KW_RE = /dest|drop|receiver|delivery/i
const displayCols = computed(() => {
  const kw = ['load', 'status', 'origin', 'pickup', 'destination', 'drop', 'rate', 'amount']
  const raw = []
  for (const k of kw) {
    const c = props.headers.find(h => new RegExp(k, 'i').test(h) && !raw.includes(h))
    if (c) raw.push(c)
  }
  const base = (raw.length < 3 ? props.headers.slice(0, 8) : raw)
    .filter(c => c !== brokerSourceCol.value && c !== phoneSourceCol.value && !/lat|lng|lon/i.test(c))
  // Swap first origin/pickup col for synthetic "Pickup", first dest/drop col for "Drop-off"
  const out = []
  let pickupDone = false
  let dropDone = false
  for (const col of base) {
    if (!pickupDone && ORIGIN_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) {
      out.push('Pickup')
      pickupDone = true
      continue
    }
    if (!dropDone && DEST_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) {
      out.push('Drop-off')
      dropDone = true
      continue
    }
    out.push(col)
  }
  if (!pickupDone) out.splice(Math.min(2, out.length), 0, 'Pickup')
  if (!dropDone) out.splice(Math.min(3, out.length), 0, 'Drop-off')
  return out
})
function cellValue(j, c) {
  if (c === 'Pickup') return j._pickupLocation || '\u2014'
  if (c === 'Drop-off') return j._dropLocation || '\u2014'
  const v = j[c] || ''
  const p = parseJsonCell(v)
  return p ? (p.Name || p.name || Object.values(p).filter(Boolean).join(' \u2022 ')) : v
}
// Two-line address parts for the synthetic Pickup/Drop-off columns. Line 1 is
// the street (falls back to city/state/zip when the row has no street); line 2
// is city/state/zip, shown only when a distinct street exists on line 1.
function addrStreet(j, c) { return c === 'Pickup' ? j._pickupStreet : j._dropStreet }
function addrCsz(j, c) { return c === 'Pickup' ? j._pickupLocation : j._dropLocation }
const sectionPatterns = [
  { title: 'Load Information', test: /load|job|id|status|driver|truck|trailer|equipment|type|commodity|weight|miles|details/i, wide: /details|commodity/i },
  { title: 'Route', test: /origin|pickup|shipper|dest|drop|receiver|delivery|consignee|city|state|zip|address|location/i, wide: /address/i },
  { title: 'Schedule', test: /date|time|pickup.*date|delivery.*date|appointment|eta|scheduled/i },
  { title: 'Financials', test: /rate|amount|revenue|pay|charge|price|cost|invoice|total/i },
]
// Hide the raw Pickup/Drop-off Address columns from the detail sections — the
// "Pickup & Drop-off" block above already shows them two-line, so repeating the
// single-line raw value in the Route section is redundant.
const hiddenCols = /broker|phone|email|contact|contract|address/i
const loadIdValue = computed(() => { if (!selectedJob.value) return ''; const c = props.headers.find(h => /load.?id|job.?id/i.test(h)); return c ? selectedJob.value[c] || '' : '' })
// The Dispatcher Load ID plan (PR 2): per-load calls name the load by loadRef(),
// the screen shows loadIdShown(), and a withheld ID has no tracking link to copy.
const loadRefValue = computed(() => (selectedJob.value ? loadRef(selectedJob.value, loadIdCol.value) : ''))
const loadIdShownValue = computed(() => (selectedJob.value ? loadIdShown(selectedJob.value, loadIdCol.value) : ''))
const selectedLoadIdWithheld = computed(() => !!selectedJob.value && loadIdWithheld(selectedJob.value, loadIdCol.value))
const statusValue = computed(() => { if (!selectedJob.value) return ''; const c = props.headers.find(h => /^status$/i.test(h) || /load.*status/i.test(h)); return c ? selectedJob.value[c] || '' : '' })
const detailSections = computed(() => {
  if (!selectedJob.value) return []; const used = new Set(); const secs = []
  for (const c of props.headers) { if (hiddenCols.test(c)) used.add(c) }
  for (const sp of sectionPatterns) { const f = []; for (const c of props.headers) { if (used.has(c)) continue; if (sp.test.test(c)) { used.add(c); f.push({ col: c, value: detailValue(selectedJob.value, c), wide: sp.wide ? sp.wide.test(c) : false }) } }; secs.push({ title: sp.title, fields: f }) }
  const rem = []; for (const c of props.headers) { if (used.has(c)) continue; rem.push({ col: c, value: detailValue(selectedJob.value, c), wide: false }) }
  if (rem.length) secs.push({ title: 'Other Details', fields: rem }); return secs.filter(s => s.fields.length > 0)
})
function driverLabel(d) {
  if (!d || !d.name) return ''
  const onLoad = d.activeCount > 0
  const qc = d.queueCount || 0
  let suffix = ''
  if (onLoad) suffix += ' — On Load'
  if (qc > 0) suffix += ` (Queue: ${qc})`
  return d.name + suffix + offDutySuffix(d.offUntil)
}

// Per Desilas (2026-05-20): when dispatching to a driver who's already on a
// load or has queued loads, confirm the queue position before posting. Avoids
// silently stacking 3+ loads on someone by accident.
const pendingAssignment = ref(null)
function assign(j) {
  const name = assignSelections[j._rowIndex]
  if (!name) { toast('Select a driver first', 'error'); return }
  const drv = (props.drivers || []).find((d) => d && d.name === name)
  const willBeQueued = drv && (drv.activeCount > 0 || drv.queueCount > 0)
  if (willBeQueued) {
    pendingAssignment.value = {
      job: j,
      driver: name,
      activeLoadId: drv.activeLoadId || '',
      onLoad: drv.activeCount > 0,
      newPosition: (drv.activeCount || 0) + (drv.queueCount || 0) + 1,
    }
    return
  }
  emit('assign', { rowIndex: j._rowIndex, driver: name, job: j })
}
function confirmQueueAssign() {
  if (!pendingAssignment.value) return
  const p = pendingAssignment.value
  emit('assign', { rowIndex: p.job._rowIndex, driver: p.driver, job: p.job })
  pendingAssignment.value = null
}
const pendingAssignmentMessage = computed(() => {
  const p = pendingAssignment.value
  if (!p) return ''
  const activeBit = p.onLoad
    ? `${p.driver} is currently on load ${p.activeLoadId || '(unknown)'}.`
    : `${p.driver} already has loads queued.`
  return `${activeBit} This new load will be queued as Position ${p.newPosition}. Continue?`
})

// Cancel / delete for unassigned loads. `cancel` reuses the same endpoint
// Active Loads calls (POST /api/dispatch/cancel) — it clears the driver
// column (no-op for unassigned) and sets status to "Cancelled" so the
// load drops out of every KPI via excludeDroppedLoads() server-side.
// `deleted` soft-deletes via DELETE /api/loads/:loadId.
const showDeleteConfirm = ref(false)
const deleteError = ref('')
const deleting = ref(false)
const linkCopied = ref(false)
let linkCopiedTimer = null

// Mirrors ActiveLoadsTab's cancel confirm: state exactly which load is being
// cancelled and require a reason (the server rejects a blank one). A native
// confirm() here named the load but still could not capture a why.
const pendingCancel = ref(null)
const cancelReason = ref('')
const cancelMessage = computed(() => {
  const j = pendingCancel.value
  if (!j) return ''
  const id = cellValue(j, loadIdCol.value) || 'this load'
  const route = [j._pickupLocation, j._dropLocation].filter(Boolean).join(' → ')
  return `Load ${id}.` + (route ? `\n${route}` : '')
    + `\n\nThis removes it from every list and KPI. Check the load number above before continuing.`
})
function confirmCancel(j) { pendingCancel.value = j; cancelReason.value = '' }
function runCancel() {
  const j = pendingCancel.value
  if (!j || cancelReason.value.trim().length < 3) return
  emit('cancel', { rowIndex: j._rowIndex, job: j, reason: cancelReason.value.trim() })
  pendingCancel.value = null
  cancelReason.value = ''
}

// Each copy is a new link of the load's own (lib/loadTrackLink.js): it shows the driver's
// name until the load is delivered, and the load's links can all be revoked at once.
async function copyTrackingLink() {
  if (!loadIdValue.value || selectedLoadIdWithheld.value) return
  let url
  try {
    url = await newTrackLink(api, String(loadIdValue.value), window.location.origin)
  } catch (e) {
    toast(e && e.message ? e.message : 'The tracking link could not be made. Try again.', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(url)
    linkCopied.value = true
    if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
    linkCopiedTimer = setTimeout(() => { linkCopied.value = false }, 1500)
  } catch {
    window.prompt('Copy this tracking link:', url)
  }
}

function closeDeleteConfirm() {
  showDeleteConfirm.value = false
  deleteError.value = ''
}

async function runDelete() {
  if (!loadIdValue.value || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    await dashStore.deleteLoad(loadIdValue.value)
    showDeleteConfirm.value = false
    const deletedId = loadIdValue.value
    selectedJob.value = null
    linkCopied.value = false
    if (linkCopiedTimer) { clearTimeout(linkCopiedTimer); linkCopiedTimer = null }
    emit('deleted', { loadId: deletedId })
  } catch (err) {
    // This used to be a bare `catch {}` that discarded the error and left the
    // confirm sitting open, so a refused delete was indistinguishable from a
    // slow one — the admin clicked Delete again. It matters more now: the server
    // returns 409 PERIOD_FINALIZED naming the closed month and saying nothing was
    // changed, and that sentence is the whole point of the guard.
    deleteError.value = (err && err.message) || 'Failed to delete this load.'
    toast(deleteError.value, 'error')
  } finally {
    deleting.value = false
  }
}

// Rate-con drop → review → create. Mirrors the receipt-OCR flow in
// BulkReceiptScan: extract, let a human correct it, then write.
const rateConOpen = ref(false)
const rateConFields = ref({})
const rateConWarnings = ref([])
const rateConPdf = ref('')
const rateConFileName = ref('')
const rateConStopDetails = ref(null)

function onRateConExtracted(fields, warnings, pdfBase64, fileName, stopDetails) {
  rateConFields.value = fields || {}
  rateConWarnings.value = warnings || []
  rateConPdf.value = pdfBase64 || ''
  rateConFileName.value = fileName || ''
  rateConStopDetails.value = stopDetails || null
  rateConOpen.value = true
}

async function onRateConCreated(loadId, res) {
  rateConPdf.value = '' // release the base64 blob once the server has it
  // Refresh before toasting so the new (Unassigned) row is already on screen
  // when the confirmation appears.
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
  const warns = (res && res.warnings) || []
  toast(
    warns.length ? `Load ${loadId} created — ${warns.length} thing${warns.length === 1 ? '' : 's'} to check` : `Load ${loadId} created`,
    warns.length ? 'info' : 'success',
  )
}

// Inline styles for the two header buttons (copy + delete). Consistent with
// ActiveLoadsTab's approach of computed style objects — the file already uses
// inline styling throughout so this keeps the house style.
const copyBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid ' + (linkCopied.value ? '#16a34a' : '#d1d5db'),
  background: linkCopied.value ? '#dcfce7' : '#ffffff',
  color: linkCopied.value ? '#166534' : '#374151',
  transition: 'all 0.15s',
}))
const deleteBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: deleting.value ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
  border: '1px solid #fecaca',
  background: '#fef2f2',
  color: '#b91c1c',
  opacity: deleting.value ? 0.6 : 1,
  transition: 'all 0.15s',
}))
</script>

<style scoped>
/* Refusal text inside the delete confirm. `pre-line` because the server's
   period message is a full sentence with a remedy and wraps to several lines. */
.delete-error {
  margin: 0;
  padding: 0.6rem 0.7rem;
  border: 1px solid #fecaca;
  border-radius: 0.4rem;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 0.8rem;
  line-height: 1.35;
  white-space: pre-line;
}
/* An unconfirmed rate-con pickup date, amber like the Needs Review badge; the
   button wraps under the text on a phone. */
.pickup-review {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem;
  margin: 0 0 1rem; padding: 0.6rem 0.75rem;
  border: 1px solid #fde68a; border-radius: 6px; background: #fffbeb;
  color: #92400e; font-size: 0.8125rem; line-height: 1.4;
}
.pickup-review > span { flex: 1 1 16rem; min-width: 0; }
.pickup-review-btn {
  padding: 0.35rem 0.7rem; font-size: 0.75rem; font-weight: 600; font-family: inherit;
  border: 1px solid #f59e0b; border-radius: 6px; background: #ffffff; color: #92400e;
  cursor: pointer; white-space: nowrap;
}
.pickup-review-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.pickup-review-btn:focus-visible { outline: 2px solid #f59e0b; outline-offset: 1px; }
.pickup-review-error { margin: -0.5rem 0 1rem; color: #b91c1c; font-size: 0.8125rem; line-height: 1.4; }
/* Information only, so neutral: no button, no badge colour. */
.pickup-arrival {
  margin: 0 0 1rem; padding: 0.6rem 0.75rem;
  border: 1px solid #e5e7eb; border-radius: 6px; background: #f9fafb;
  color: #374151; font-size: 0.8125rem; line-height: 1.4;
}
/* Sits directly above .dash-search-bar and matches its gutters so the two
   strips read as one toolbar. */
.ratecon-slot {
  padding: 0.75rem 1.25rem;
  border-bottom: 1px solid #f1f5f9;
  background: #fafafa;
}
@media (max-width: 640px) {
  .ratecon-slot { padding: 0.6rem 0.85rem; }
}
.mobile-job-list {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.25rem;
}
.mobile-job-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 0.85rem 0.95rem;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  cursor: pointer;
  transition: border-color 0.15s;
}
.mobile-job-card:active { border-color: #0f3460; }
.mobile-job-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.mobile-job-id {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-weight: 700;
  font-size: 0.92rem;
  color: #0f172a;
}
.mobile-job-route {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding-top: 0.25rem;
  border-top: 1px solid #f1f5f9;
}
.mobile-job-row {
  display: flex;
  gap: 0.5rem;
  font-size: 0.82rem;
}
.mobile-job-label {
  width: 70px;
  color: #94a3b8;
  font-weight: 600;
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}
.mobile-job-actions {
  display: flex;
  gap: 0.5rem;
  padding-top: 0.5rem;
  border-top: 1px solid #f1f5f9;
}
.mobile-job-select {
  flex: 1;
  min-width: 0;
}
.mobile-job-btn { flex-shrink: 0; }
/* The reference a search matched (Order #, PO #, ...), under the Load ID. */
.ref-chip {
  display: block;
  width: fit-content;
  margin-top: 0.2rem;
  padding: 0.05rem 0.4rem;
  border-radius: 4px;
  background: #eef2ff;
  color: #3730a3;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}
/* Two-line address: street on line 1, "City, ST ZIP" muted on line 2. */
.addr-cell, .addr-stack { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.addr-street { font-weight: 500; }
.addr-csz { font-size: 0.92em; color: #64748b; }

/* Cancel-confirm reason field (mirrors ActiveLoadsTab). */
.cancel-reason-label { display: block; font-size: 0.8rem; font-weight: 600; color: var(--text); }
.cancel-reason-req { font-weight: 400; color: var(--text-dim); }
.cancel-reason-input {
  display: block; width: 100%; margin-top: 0.35rem; padding: 0.5rem 0.6rem;
  font-size: 0.85rem; border: 1px solid var(--border, #e2e8f0); border-radius: 8px;
  background: var(--bg, #fff); color: inherit;
}
.cancel-reason-input:focus { outline: none; border-color: #94a3b8; }
</style>
