<template>
  <div v-if="visible" class="cancelled-loads-page admin-page" style="overflow-y:auto;min-height:auto;flex:none;">
    <div class="page-header cl-header">
      <div class="cl-heading">
        <h2>Cancelled loads</h2>
        <p v-if="!off" class="cl-desc">{{ CANCELLED_LOADS_INTRO }}</p>
      </div>
      <router-link :to="{ name: 'dashboard' }" class="cl-back">Back to the dashboard</router-link>
    </div>

    <p v-if="off" class="cl-off" role="status">{{ CANCELLED_LOADS_OFF_TEXT }}</p>
    <SkeletonLoader v-else-if="loading && !loaded" :rows="4" :cols="9" />
    <div v-else-if="!loaded && error" class="load-error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
    </div>
    <template v-else>
      <p v-if="error" class="load-error" role="alert">
        <span>{{ error }} These are the cancelled loads as last loaded.</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
      </p>

      <EmptyState v-if="!rows.length">No cancelled loads.</EmptyState>
      <template v-else>
        <p v-if="restrictedNote" class="cl-ratecon-note" role="note">{{ restrictedNote }}</p>

        <!-- Phone: one card per load, headed by its load number, every field labelled. -->
        <ul v-if="isMobile" class="cl-cards" aria-label="Cancelled loads">
          <li v-for="r in rows" :key="r.key" class="cl-card">
            <div class="cl-card-id">
              {{ r.loadIdText }}
              <span v-if="r.alsoDeleted" class="cl-chip">Also deleted</span>
            </div>
            <dl class="cl-fields">
              <div class="cl-field"><dt>Cancelled date</dt><dd :class="{ 'cl-missing': r.date.missing }">{{ r.date.text }}</dd></div>
              <div class="cl-field"><dt>Time</dt><dd :class="{ 'cl-missing': r.time.missing }">{{ r.time.text }}</dd></div>
              <div class="cl-field"><dt>Cancelled by</dt><dd :class="{ 'cl-missing': r.by.missing }">{{ r.by.text }}</dd></div>
              <div class="cl-field">
                <dt>Reason</dt>
                <dd>
                  <span :class="{ 'cl-missing': r.reason.missing }">{{ r.reason.text }}</span>
                  <span v-if="r.note" class="cl-note">{{ r.note }}</span>
                </dd>
              </div>
              <div class="cl-field">
                <dt>Rate con</dt>
                <dd>
                  <button v-if="r.rateCon.kind === 'view'" type="button" class="btn btn-secondary btn-sm" :aria-label="`View the rate con for load ${r.loadIdText}`" @click="openRateCon(r)">View</button>
                  <span v-else class="cl-dim">{{ r.rateCon.text }}</span>
                </dd>
              </div>
              <div class="cl-field"><dt>Driver</dt><dd>{{ r.driver }}</dd></div>
              <div class="cl-field"><dt>Route</dt><dd>{{ r.route }}</dd></div>
              <div class="cl-field"><dt>Pickup</dt><dd>{{ r.pickup }}</dd></div>
            </dl>
          </li>
        </ul>

        <Table v-else>
          <TableHeader>
            <TableRow>
              <TableHead>Cancelled date</TableHead>
              <TableHead>Time</TableHead>
              <TableHead>Cancelled by</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Load number</TableHead>
              <TableHead>Rate confirmation</TableHead>
              <TableHead>Driver</TableHead>
              <TableHead>Route</TableHead>
              <TableHead>Pickup</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="r in rows" :key="r.key" class="cl-row">
              <TableCell class="cl-nowrap" :class="{ 'cl-missing': r.date.missing }">{{ r.date.text }}</TableCell>
              <TableCell class="cl-nowrap" :class="{ 'cl-missing': r.time.missing }">{{ r.time.text }}</TableCell>
              <TableCell :class="{ 'cl-missing': r.by.missing }">{{ r.by.text }}</TableCell>
              <TableCell class="cl-reason">
                <span :class="{ 'cl-missing': r.reason.missing }">{{ r.reason.text }}</span>
                <span v-if="r.note" class="cl-note">{{ r.note }}</span>
              </TableCell>
              <TableCell class="cl-id">
                {{ r.loadIdText }}
                <span v-if="r.alsoDeleted" class="cl-chip">Also deleted</span>
              </TableCell>
              <TableCell class="cl-nowrap">
                <button v-if="r.rateCon.kind === 'view'" type="button" class="btn btn-secondary btn-sm" :aria-label="`View the rate con for load ${r.loadIdText}`" @click="openRateCon(r)">View</button>
                <span v-else class="cl-dim">{{ r.rateCon.text }}</span>
              </TableCell>
              <TableCell>{{ r.driver }}</TableCell>
              <TableCell>{{ r.route }}</TableCell>
              <TableCell>{{ r.pickup }}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </template>
    </template>

    <CancelledLoadRateCon :load-id="rateConLoadId" :open="rateConOpen" @close="rateConOpen = false" />
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useApi } from '../composables/useApi'
import { useSocketRefresh } from '../composables/useSocketRefresh'
import { useViewport } from '../composables/useViewport'
import { useAuthStore } from '../stores/auth'
import { canSeeCancelledLoads, cancelledLoadCells, rateConCell, rateConNote, isCancelledLoadsOff, cancelledLoadsErrorText, CANCELLED_LOADS_INTRO, CANCELLED_LOADS_OFF_TEXT } from '../lib/cancelledLoadsView.js'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import SkeletonLoader from '../components/shared/SkeletonLoader.vue'
import EmptyState from '../components/shared/EmptyState.vue'
import CancelledLoadRateCon from '../components/dashboard/CancelledLoadRateCon.vue'

// GET /api/admin/cancelled-loads as the server sent it. Super Admin only (router
// meta and requireRole on the route); for anyone else this renders nothing and
// asks nothing. A list only: nothing here un-cancels, edits or exports a load.
// The rate con opens only through the load-detail tile, and only when the
// server's rateCon says this account may view it.
const api = useApi()
const auth = useAuthStore()
const { isMobile } = useViewport()
const visible = computed(() => canSeeCancelledLoads(auth.user?.role))
const loads = ref([])
const rateCon = ref(null)
const loading = ref(false)
const loaded = ref(false)
const off = ref(false)
const error = ref('')
const rateConLoadId = ref('')
const rateConOpen = ref(false)

const rows = computed(() => loads.value.map((l, i) => {
  const cells = cancelledLoadCells(l, i)
  return { ...cells, rateCon: rateConCell(rateCon.value, cells) }
}))
const restrictedNote = computed(() => rateConNote(rateCon.value))

function openRateCon(row) {
  if (row?.rateCon?.kind !== 'view') return
  rateConLoadId.value = row.loadId
  rateConOpen.value = true
}

async function load() {
  if (!visible.value) return
  loading.value = true
  try {
    const res = await api.get('/api/admin/cancelled-loads')
    loads.value = Array.isArray(res.loads) ? res.loads : []
    rateCon.value = res.rateCon && typeof res.rateCon === 'object' ? res.rateCon : null
    loaded.value = true
    off.value = false
    error.value = ''
  } catch (err) {
    if (isCancelledLoadsOff(err)) {
      // Switched off: nothing it showed before stays on screen.
      off.value = true
      loads.value = []
      rateCon.value = null
      loaded.value = false
      rateConOpen.value = false
      error.value = ''
    } else {
      error.value = cancelledLoadsErrorText(err)
    }
  } finally {
    loading.value = false
  }
}

// A cancel announces dashboard:changed. A Super Admin can turn the list on or
// off while this page is open, so it asks again after an "off" answer too.
useSocketRefresh('dashboard:changed', () => load())
load()
</script>

<style scoped>
.cl-header { align-items: flex-start; }
.cl-heading { min-width: 0; }
.cl-desc {
  margin: 0.25rem 0 0;
  max-width: 60rem;
  font-size: 0.82rem;
  color: var(--text-dim);
}
.cl-back {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
  white-space: nowrap;
}
.cl-back:hover, .cl-back:focus-visible { text-decoration: underline; }
.cl-off { margin: 0; font-size: 0.9rem; color: var(--text-dim); }
.cl-ratecon-note { margin: 0 0 0.75rem; font-size: 0.8rem; color: var(--text-dim); }
.cl-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; word-break: break-all; }
.cl-nowrap { white-space: nowrap; }
.cl-row > td { vertical-align: top; }
.cl-reason { min-width: 12rem; max-width: 24rem; overflow-wrap: anywhere; }
.cl-missing { color: var(--text-dim); font-style: italic; }
.cl-dim { color: var(--text-dim); }
.cl-note { display: block; margin-top: 0.15rem; font-size: 0.72rem; color: var(--text-dim); }
.cl-chip {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 0 0.4rem;
  border-radius: 999px;
  background: var(--danger-dim);
  color: #b91c1c;
  font-family: inherit;
  font-size: 0.68rem;
  font-weight: 600;
  white-space: nowrap;
  word-break: normal;
}
.cl-cards {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.cl-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.85rem 1rem;
  min-width: 0;
}
.cl-card-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 700;
  font-size: 0.9rem;
  margin-bottom: 0.5rem;
  overflow-wrap: anywhere;
}
.cl-fields { margin: 0; display: flex; flex-direction: column; gap: 0.35rem; }
.cl-field { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: 0.5rem; font-size: 0.82rem; }
.cl-field dt { color: var(--text-dim); font-weight: 600; }
.cl-field dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.load-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin: 0 0 1rem;
  padding: 0.6rem 0.85rem;
  border-radius: var(--radius);
  background: var(--danger-dim);
  color: #b91c1c;
  font-size: 0.8rem;
}
</style>
