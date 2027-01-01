<template>
  <div class="flex flex-col">
    <AiOutageBanner v-if="aiOutage" :outage="aiOutage" />
    <HiddenLoadsBanner v-if="auth.isSuperAdmin && hiddenLoads.length" :hidden-loads="hiddenLoads" @resolved="refresh" />
    <div class="dash-header">
      <div>
        <h2 class="text-[1.4rem] font-bold text-gray-900 tracking-tight">Operations Dashboard</h2>
        <p class="text-[13px] text-gray-400 mt-0.5">Real-time logistics overview</p>
      </div>
      <div class="flex items-center gap-3 flex-wrap">
        <CustomerLinkShortcut v-if="auth.isSuperAdmin" />
        <span class="text-[11px] text-gray-400 font-mono bg-gray-50 px-3 py-1.5 rounded-full border border-gray-100">{{ lastUpdated }}</span>
      </div>
    </div>

    <template v-if="store.kpis">
      <KpiGrid :kpis="store.kpis" :completed-total="store.completedJobs.length" @card-click="handleKpiClick" />
      <RevenueGrid v-if="auth.isSuperAdmin" :revenue="store.revenue" style="margin-top:1rem;" />
    </template>
    <template v-else>
      <div class="kpi-grid">
        <div v-for="n in 4" :key="n" class="bg-white border border-gray-100 rounded-xl p-5 animate-pulse" :style="{ animationDelay: (n * 0.1) + 's' }">
          <div class="h-3 bg-gray-100 rounded-full w-1/2 mb-3"></div>
          <div class="h-8 bg-gray-100 rounded-lg w-2/3 mb-2"></div>
          <div class="h-2.5 bg-gray-50 rounded-full w-1/3"></div>
        </div>
      </div>
    </template>

    <Card class="flex flex-col dash-tabs-card" style="margin-top:1.25rem;border-radius:14px;border:1px solid #e8edf2;box-shadow:0 1px 4px rgba(0,0,0,0.06), 0 4px 12px rgba(0,0,0,0.04);">
      <Tabs class="flex flex-col" :model-value="activeTab" @update:model-value="v => activeTab = v">
        <TabsList class="w-full justify-start rounded-none bg-muted/50 h-auto dash-tabs-list" style="padding:0 0.75rem;border-bottom:1px solid #e8edf2;">
          <TabsTrigger v-for="tab in tabs" :key="tab.key" :value="tab.key"
            class="rounded-none data-[state=active]:shadow-none data-[state=active]:bg-transparent dash-tab-trigger"
            style="padding:1rem 1.25rem;">
            <span :style="{ paddingBottom: '2px', borderBottom: activeTab === tab.key ? '2px solid hsl(199 89% 48%)' : '2px solid transparent' }">{{ tab.label }}</span>
            <Badge v-if="tab.count !== null" variant="secondary" class="font-mono" style="margin-left:0.5rem;">{{ tab.count }}</Badge>
          </TabsTrigger>
        </TabsList>
        <CardContent style="padding:0;">
          <TabsContent value="jobBoard" style="margin-top:0;">
            <JobBoardTab :active="activeTab === 'jobBoard'" :jobs="store.unassignedJobs" :drivers="driverOptions" :headers="store.headers" :loading="store.isLoading" @assign="handleAssign" @cancel="handleCancel" @deleted="handleDeleted" />
          </TabsContent>
          <TabsContent value="activeLoads" style="margin-top:0;">
            <ActiveLoadsTab :active="activeTab === 'activeLoads'" :jobs="store.activeJobs" :headers="store.headers" :drivers="store.drivers" :busy-drivers="busyDrivers" :off-until="store.offUntil" :focus-load-id="focusLoadId" @reassign="handleReassign" @cancel="handleCancel" @status-update="handleStatusUpdate" @deleted="handleDeleted" @focus-consumed="onFocusConsumed" />
          </TabsContent>
          <TabsContent value="completed" style="margin-top:0;">
            <CompletedLoadsTab :active="activeTab === 'completed'" :jobs="store.completedJobs" :headers="store.completedHeaders" />
          </TabsContent>
          <TabsContent value="fleet" style="margin-top:0;">
            <FleetTab :fleet="store.fleet" :active-jobs="store.activeJobs" :headers="store.headers" @availability-changed="refresh" />
          </TabsContent>
          <TabsContent v-if="performanceTab" value="performance" style="margin-top:0;">
            <DriverPerformanceAdminTab :active="activeTab === 'performance'" @gone="performanceTab = false" />
          </TabsContent>
        </CardContent>
      </Tabs>
    </Card>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDashboardStore } from '../stores/dashboard'
import { useSocket } from '../composables/useSocket'
import { useToast } from '../composables/useToast'
import { useSocketRefresh } from '../composables/useSocketRefresh'
import { fmtAppInstant } from '../utils/datetime'
import { Card, CardContent } from '@/components/ui/card'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Badge } from '@/components/ui/badge'
import { useAuthStore } from '../stores/auth'
import { normDriver } from '../lib/driverName'
import { loadIdShown, loadKeyStale } from '../lib/loadRef'
import { sortDriversForAssign } from '../lib/availabilityText'
import { useOffDutyConfirm } from '../composables/useOffDutyConfirm'
import { hiddenLoadsOf } from '../lib/deletedLoadsView.js'
import { aiOutageOf } from '../lib/aiOutageText.js'
import { useApi } from '../composables/useApi'
import { WORDS as PERFORMANCE_WORDS, adminTabProbeUrl, tabAfterAnswer } from '../lib/driverPerformanceAdmin'
import HiddenLoadsBanner from '../components/dashboard/HiddenLoadsBanner.vue'
import AiOutageBanner from '../components/dashboard/AiOutageBanner.vue'
import DriverPerformanceAdminTab from '../components/dashboard/DriverPerformanceAdminTab.vue'
import KpiGrid from '../components/dashboard/KpiGrid.vue'
import RevenueGrid from '../components/dashboard/RevenueGrid.vue'
import JobBoardTab from '../components/dashboard/JobBoardTab.vue'
import ActiveLoadsTab from '../components/dashboard/ActiveLoadsTab.vue'
import FleetTab from '../components/dashboard/FleetTab.vue'
import CompletedLoadsTab from '../components/dashboard/CompletedLoadsTab.vue'
import CustomerLinkShortcut from '../components/dashboard/CustomerLinkShortcut.vue'

const store = useDashboardStore()
const auth = useAuthStore()
const { show: toast } = useToast()
const { withOffDutyConfirm } = useOffDutyConfirm()
const socket = useSocket()
const route = useRoute()
const router = useRouter()
const activeTab = ref('jobBoard')
// Notification click targets: /dashboard?load=LD-1234 → focusLoadId flows
// into ActiveLoadsTab which auto-opens that load's detail modal. We switch
// to the Active Loads tab so the modal is visible.
const focusLoadId = ref('')
function applyRouteFocus() {
  const v = (route.query.load || '').toString().trim()
  if (v) {
    focusLoadId.value = v
    activeTab.value = 'activeLoads'
  }
}
function onFocusConsumed() {
  focusLoadId.value = ''
  if (route.query.load) {
    // Clear the query param so refreshes don't re-open the same modal.
    router.replace({ path: route.path, query: { ...route.query, load: undefined } })
  }
}
useSocketRefresh('dashboard:changed', () => refresh())

// Live rows an old delete hides (the server sends them to a Super Admin only, with DELETED_LOAD_RESTORE_ENABLED on).
const hiddenLoads = computed(() => (auth.isSuperAdmin ? hiddenLoadsOf(store.data) : []))
// Google refusing the app's Gemini key, and why (GET /api/dashboard's aiOutage).
const aiOutage = computed(() => aiOutageOf(store.data, auth.user?.role))

// Driver Performance: a Super Admin's, shown only once its read answers (the feature's switch on).
const api = useApi()
const performanceTab = ref(false)
async function checkPerformanceTab() {
  const url = adminTabProbeUrl(auth.user?.role)
  if (!url) return
  let status = 200
  try { await api.get(url) } catch (err) { status = err.status ?? 0 }
  performanceTab.value = tabAfterAnswer(status, performanceTab.value)
}
watch(performanceTab, (shown) => { if (!shown && activeTab.value === 'performance') activeTab.value = 'jobBoard' })

const tabs = computed(() => [
  { key: 'jobBoard', label: 'Job Board', count: store.unassignedJobs.length },
  { key: 'activeLoads', label: 'Active Loads', count: store.activeJobs.length },
  { key: 'completed', label: 'Completed', count: store.completedJobs.length },
  { key: 'fleet', label: 'Fleet & Drivers', count: store.fleet.length },
  ...(performanceTab.value ? [{ key: 'performance', label: PERFORMANCE_WORDS.tab, count: null }] : []),
])

// Drivers currently on an active load. ActiveLoadsTab reads this list to
// flag busy drivers in the reassign dropdown. The Job Board's queue feature
// (see driverOptions below) supersedes the one-load-at-a-time block in that
// surface — a busy driver can be queued behind their current load.
const busyDrivers = computed(() => {
  const dc = store.headers.find(h => /driver/i.test(h))
  if (!dc) return []
  const seen = new Set()
  for (const j of store.activeJobs) {
    const n = normDriver(j[dc])
    if (n) seen.add(n)
  }
  return [...seen]
})

// Enriched driver options for the Job Board assign dropdown. The new shape
// lets the dropdown render '— On Load' / '(Queue: N)' suffixes and lets the
// confirmation modal explain the queue position before posting. Other tabs
// (ActiveLoadsTab reassign) still consume the plain string array + busyDrivers.
// A driver recorded off today (R11) reads '— Off until Oct 20' and sorts last,
// never hidden.
const driverOptions = computed(() => {
  const fleetByName = new Map((store.fleet || []).map((f) => [f.Driver, f]))
  const off = store.offUntil || {}
  return sortDriversForAssign(store.drivers || [], off).map((name) => {
    const f = fleetByName.get(name) || {}
    return {
      name,
      activeCount: f.Status === 'On Load' ? 1 : 0,
      queueCount: f.QueueCount || 0,
      activeLoadId: f.CurrentLoad || '',
      offUntil: off[name] || null,
    }
  })
})

const lastUpdated = computed(() => {
  if (!store.timestamp) return 'Loading...'
  // The app zone (APP_TIMEZONE), like every other time in this app.
  // A bare toLocaleTimeString() renders in the viewer's zone AND omits the
  // label, so on a shared login the same refresh read 8:05 AM to one person and
  // 9:05 PM to the other, with nothing on screen to explain the gap.
  return 'Updated ' + fmtAppInstant(store.timestamp, { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true })
})

function handleKpiClick(key) { const m = { active: 'activeLoads', unassigned: 'jobBoard', completed: 'completed', fleet: 'fleet' }; activeTab.value = m[key] || activeTab.value }
async function refresh() { try { await store.refresh() } catch { toast('Failed to load dashboard', 'error') } }
// A refused action says why. A stale load key (404 LOAD_KEY_UNKNOWN: the server
// restarted since the rows were read) also reads the dashboard again, once, so
// the next try names the load by its new key.
function actionFailed(err, fallback) {
  toast((err && err.message) || fallback, 'error')
  if (loadKeyStale(err)) refresh()
}
// A driver recorded off on the load's days: the server answers 409
// DRIVER_OFF_DUTY and the person chooses "Assign anyway" or keeps things as they
// were (useOffDutyConfirm()).
async function handleAssign({ rowIndex, driver, job }) {
  try {
    const r = await withOffDutyConfirm((confirmOffDuty) => store.assignDriver(rowIndex, driver, job, store.headers, { confirmOffDuty }))
    if (r && r.offDutyDeclined) return
    const lc = store.headers.find(h => /load.?id|job.?id/i.test(h))
    // The load as the screen shows it ("[contact withheld]" for an ID served blank).
    toast(`${driver} assigned to ${(lc && loadIdShown(job, lc)) || 'load'}`, 'success')
    refresh()
  } catch (err) { actionFailed(err, 'Failed to assign') }
}
async function handleReassign({ rowIndex, newDriver, job }) {
  try {
    const r = await withOffDutyConfirm((confirmOffDuty) => store.reassignDriver(rowIndex, newDriver, job, store.headers, { confirmOffDuty }))
    if (r && r.offDutyDeclined) { refresh(); return }
    toast(`Reassigned to ${newDriver}`, 'success')
    refresh()
  } catch (err) { actionFailed(err, 'Failed to reassign') }
}
async function handleCancel({ rowIndex, job, reason }) { try { await store.cancelLoad(rowIndex, job, store.headers, reason); toast('Assignment cancelled', 'success'); refresh() } catch (err) { actionFailed(err, 'Failed to cancel') } }
function handleDeleted({ loadId }) { toast(`Load ${loadId} deleted`, 'success'); refresh() }
async function handleStatusUpdate({ rowIndex, newStatus, job, _override }) { if (_override) { toast(`Status overridden: ${newStatus}`, 'success'); refresh(); return } try { const lc = store.headers.find(h => /load.?id|job.?id/i.test(h)); const dc = store.headers.find(h => /driver/i.test(h)); await store.updateStatus(rowIndex, dc ? job[dc] || '' : '', lc ? job[lc] || '' : '', newStatus, job); toast(`Status: ${newStatus}`, 'success'); refresh() } catch (err) { actionFailed(err, 'Failed to update') } }
function onStatusUpdated(p) { toast(`${p.driverName}: ${p.newStatus}`, 'info'); refresh() }
function onPodUploaded(p) { toast(`POD uploaded: ${p.loadId}`, 'success'); refresh() }
function onNewLoad() { toast('New load received', 'info'); refresh() }

onMounted(() => { applyRouteFocus(); refresh(); checkPerformanceTab(); socket.connect(); socket.register('dispatch'); socket.on('status-updated', onStatusUpdated); socket.on('pod-uploaded', onPodUploaded); socket.on('new-load', onNewLoad) })
// Reapply when navigated into with a new ?load= while already on the page.
watch(() => route.query.load, () => applyRouteFocus())
onUnmounted(() => { socket.off('status-updated', onStatusUpdated); socket.off('pod-uploaded', onPodUploaded); socket.off('new-load', onNewLoad) })
</script>

<style>
/* Mobile: make the tab row swipe horizontally instead of squishing. Each
   trigger stays its natural width, the strip scrolls under the thumb. */
@media (max-width: 767px) {
  .dash-tabs-list {
    overflow-x: auto;
    flex-wrap: nowrap;
    scroll-snap-type: x proximity;
    -webkit-overflow-scrolling: touch;
  }
  .dash-tabs-list::-webkit-scrollbar { display: none; }
  .dash-tabs-list { scrollbar-width: none; }
  .dash-tab-trigger {
    flex-shrink: 0;
    scroll-snap-align: start;
    padding: 0.75rem 1rem !important;
    font-size: 0.85rem;
  }
  /* KPI card padding tightens so 4 cards on a 375px phone don't squish. */
  .dash-header { flex-wrap: wrap; }
}
</style>
