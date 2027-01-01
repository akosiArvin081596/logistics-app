<template>
  <div v-if="visible" class="ctl-page admin-page" style="overflow-y:auto;min-height:auto;flex:none;">
    <div class="page-header ctl-header">
      <div class="ctl-heading">
        <h2>Customer tracking links</h2>
        <p class="ctl-desc">
          A secret link that shows a customer every one of its loads that is Assigned or In Transit: each truck's town, miles left
          and ETA, on a map, refreshed every minute, with a detail panel per truck. No phone number is ever on it. Anyone holding
          the link can open it, so send it only to the customer.
        </p>
      </div>
    </div>

    <SkeletonLoader v-if="loading && !loaded && !off" :rows="3" :cols="4" />
    <div v-else-if="off && !loaded" class="ctl-note" role="status">
      Customer tracking links are switched off on the server (CUSTOMER_TRACK_LINK_ENABLED). Every link answers as not found
      until the switch is back on; the links themselves are kept.
    </div>
    <div v-else-if="!loaded && error" class="ctl-error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
    </div>
    <template v-else-if="loaded">
      <p v-if="error" class="ctl-error" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
      </p>
      <div v-if="off" class="ctl-note" role="status">
        Customer tracking links are switched off on the server (CUSTOMER_TRACK_LINK_ENABLED). Every link answers as not found
        until the switch is back on. You can still revoke a link; a new one can be made once the switch is back on.
      </div>
      <p v-if="!denyListLoaded" class="ctl-warn" role="alert">
        The carrier deny list isn't loaded on the server, so the page shows "Tracking is temporarily unavailable" until it is.
      </p>
      <p v-if="heldSince" class="ctl-warn" role="alert">
        Since {{ fmtAppInstant(heldSince) }} the page shows "Tracking is temporarily unavailable": the ETA digest is held, or the
        server's last check matched something that must not be shown. It clears by itself once the next build passes.
      </p>

      <section class="ctl-card" aria-labelledby="ctl-switch-title">
        <h3 id="ctl-switch-title" class="ctl-card-title">What {{ customerName }} sees</h3>
        <label class="ctl-switch">
          <input
            type="checkbox"
            role="switch"
            :checked="settings.showDriverAndHours"
            :disabled="busy"
            @change="onSwitch('showDriverAndHours', $event)"
          />
          <span>Show driver names and hours of service</span>
        </label>
        <p class="ctl-switch-help">
          On, the page names each load's driver in place of the truck's unit number and shows the driver's hours of service
          from the ELD ("Hours not available" when the ELD has none); off, it shows neither.
          The same switch decides whether a load's own tracking page, opened from this link or from a copied "Copy tracking link", shows the driver's name.
        </p>
        <label class="ctl-switch ctl-switch-next">
          <input
            type="checkbox"
            role="switch"
            :checked="settings.showIdleTrucks"
            :disabled="busy"
            @change="onSwitch('showIdleTrucks', $event)"
          />
          <span>Show trucks without a load</span>
        </label>
        <p class="ctl-switch-help">
          On, the page also lists the company's trucks that have a driver and no load, each with its city and state (a place
          up to 72 hours old). Never a map point or a street. A truck in the shop, out of
          service, retired, an owner-operator's, or whose driver is off today (while driver availability is on) is not listed.
          With driver names on, each row names its driver instead of the unit.
        </p>
        <p v-if="!settings.dayOffRuleActive" class="ctl-switch-meta">
          Driver availability is off on the server, so days off aren't read: a truck whose driver is off today can be listed.
        </p>
        <p v-if="settings.updatedAt" class="ctl-switch-meta">
          Last changed {{ fmtAppInstant(settings.updatedAt) }}{{ settings.updatedBy ? ` by ${settings.updatedBy}` : '' }}.
        </p>

        <div class="ctl-drivers" data-testid="ctl-drivers">
          <h4 class="ctl-drivers-title">{{ WORDS.driversTitle }}</h4>
          <p class="ctl-switch-help">{{ WORDS.driversHelp }}</p>
          <p class="ctl-drivers-now" :class="{ 'ctl-drivers-alert': !drivers || drivers.mode === 'unreadable' }" role="status">{{ driversLine }}</p>
          <p v-if="drivers && drivers.updatedAt && drivers.mode !== 'unreadable'" class="ctl-switch-meta">
            Last changed {{ fmtAppInstant(drivers.updatedAt) }}{{ drivers.updatedBy ? ` by ${drivers.updatedBy}` : '' }}.
          </p>
          <div v-if="drivers && !picking" class="ctl-actions">
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="openPicker">{{ WORDS.choose }}</button>
            <button v-if="drivers.mode !== 'every'" type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="ask('everyDriver')">{{ WORDS.everyDriver }}</button>
          </div>
          <fieldset v-else-if="drivers && picking" class="ctl-picker">
            <legend class="ctl-picker-legend">{{ WORDS.pickerLegend }}</legend>
            <input
              v-if="drivers.options.length > 8"
              v-model="filter"
              type="search"
              class="ctl-picker-search"
              :placeholder="WORDS.find"
              :aria-label="WORDS.find"
            />
            <ul class="ctl-picker-list">
              <li v-for="o in shownOptions" :key="o.name">
                <label class="ctl-picker-item">
                  <input type="checkbox" :checked="isTicked(ticked, o.name)" :disabled="busy" @change="toggleTick(o.name, $event.target.checked)" />
                  <span class="ctl-picker-name">{{ o.name }}</span>
                  <span v-if="!o.active" class="ctl-picker-note">{{ WORDS.notActive }}</span>
                </label>
              </li>
            </ul>
            <p class="ctl-switch-meta">{{ ticked.length }} ticked. {{ WORDS.later }}</p>
            <div class="ctl-actions">
              <button type="button" class="btn btn-primary btn-sm" :disabled="busy" @click="onSaveList">{{ WORDS.save }}</button>
              <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="picking = false">{{ WORDS.cancel }}</button>
            </div>
          </fieldset>
        </div>
      </section>

      <section class="ctl-card" :aria-label="`${customerName} link`">
        <h3 class="ctl-card-title">{{ customerName }}</h3>
        <template v-if="active">
          <dl class="ctl-fields">
            <div class="ctl-field"><dt>Status</dt><dd><span class="ctl-on">Active</span> (link {{ active.id }})</dd></div>
            <div class="ctl-field"><dt>Created</dt><dd>{{ fmtAppInstant(active.createdAt) }}{{ active.createdBy ? ` by ${active.createdBy}` : '' }}</dd></div>
            <div class="ctl-field"><dt>Last opened</dt><dd>{{ active.lastUsedAt ? fmtAppInstant(active.lastUsedAt) : 'Not yet' }}</dd></div>
          </dl>
          <div class="ctl-actions">
            <a v-if="!off" :href="PREVIEW_PAGE" target="_blank" rel="noopener" class="btn btn-secondary btn-sm ctl-open" data-testid="ctl-open-link">{{ WORDS.openLink }}</a>
            <button v-if="!off" type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="ask('regenerate')">Regenerate</button>
            <button type="button" class="btn btn-secondary btn-sm ctl-revoke" :disabled="busy" @click="ask('revoke')">Revoke</button>
          </div>
          <p v-if="!off" class="ctl-switch-meta">{{ WORDS.openLinkHelp }}</p>
        </template>
        <template v-else>
          <p class="ctl-none">No link. {{ customerName }} sees nothing until you create one.</p>
          <div v-if="!off" class="ctl-actions">
            <button type="button" class="btn btn-primary btn-sm" :disabled="busy" @click="ask('create')">Create link</button>
          </div>
        </template>

        <!-- The full link exists only here, once, after a create or regenerate: only its fingerprint is stored. -->
        <div v-if="freshUrl" class="ctl-fresh" role="status">
          <label class="ctl-fresh-label" for="ctl-fresh-url">The new link. Copy it now: it is shown only this once.</label>
          <div class="ctl-fresh-row">
            <input id="ctl-fresh-url" class="ctl-fresh-url" type="text" readonly :value="freshUrl" @focus="$event.target.select()" />
            <button type="button" class="btn btn-primary btn-sm" @click="copyFresh">Copy</button>
            <button type="button" class="btn btn-secondary btn-sm" @click="freshUrl = ''">Done</button>
          </div>
        </div>
      </section>

      <h3 class="ctl-sub">Recent links</h3>
      <EmptyState v-if="!links.length">No links yet.</EmptyState>
      <ul v-else-if="isMobile" class="ctl-cards" aria-label="Recent links">
        <li v-for="l in links" :key="l.id" class="ctl-item">
          <div class="ctl-item-head">Link {{ l.id }} · <span :class="l.active ? 'ctl-on' : 'ctl-off'">{{ l.active ? 'Active' : 'Revoked' }}</span></div>
          <dl class="ctl-fields">
            <div class="ctl-field"><dt>Created</dt><dd>{{ fmtAppInstant(l.createdAt) }}{{ l.createdBy ? ` by ${l.createdBy}` : '' }}</dd></div>
            <div v-if="!l.active" class="ctl-field"><dt>Revoked</dt><dd>{{ fmtAppInstant(l.revokedAt) }}{{ l.revokedBy ? ` by ${l.revokedBy}` : '' }}</dd></div>
            <div class="ctl-field"><dt>Last opened</dt><dd>{{ l.lastUsedAt ? fmtAppInstant(l.lastUsedAt) : 'Never' }}</dd></div>
          </dl>
        </li>
      </ul>
      <Table v-else>
        <TableHeader>
          <TableRow>
            <TableHead>Link</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Revoked</TableHead>
            <TableHead>Last opened</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="l in links" :key="l.id">
            <TableCell>{{ l.id }}</TableCell>
            <TableCell><span :class="l.active ? 'ctl-on' : 'ctl-off'">{{ l.active ? 'Active' : 'Revoked' }}</span></TableCell>
            <TableCell>{{ fmtAppInstant(l.createdAt) }}{{ l.createdBy ? ` by ${l.createdBy}` : '' }}</TableCell>
            <TableCell>{{ l.active ? '—' : `${fmtAppInstant(l.revokedAt)}${l.revokedBy ? ` by ${l.revokedBy}` : ''}` }}</TableCell>
            <TableCell>{{ l.lastUsedAt ? fmtAppInstant(l.lastUsedAt) : 'Never' }}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </template>

    <ConfirmModal
      :open="!!pending"
      :title="confirmView.title"
      :message="confirmView.message"
      :confirm-text="confirmView.confirmText"
      :danger="pending === 'revoke' || pending === 'showOn' || pending === 'idleOn' || pending === 'saveDrivers' || pending === 'everyDriver'"
      :confirm-disabled="busy"
      @confirm="doAction"
      @cancel="pending = ''"
    />
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { useApi } from '../composables/useApi'
import { useViewport } from '../composables/useViewport'
import { useToast } from '../composables/useToast'
import { useSocketRefresh } from '../composables/useSocketRefresh'
import { useAuthStore } from '../stores/auth'
import { fmtAppInstant } from '../utils/datetime'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import SkeletonLoader from '../components/shared/SkeletonLoader.vue'
import EmptyState from '../components/shared/EmptyState.vue'
import ConfirmModal from '../components/shared/ConfirmModal.vue'
import {
  WORDS, DRIVERS_URL, PREVIEW_PAGE, EVERY_CONFIRM,
  driversView, driversSummary, startTicks, filterOptions, pickerChange, saveConfirm, isTicked, setTick,
} from '../lib/customerTrackLinks'

// GET/POST /api/admin/customer-track-links and PUT .../settings and .../drivers, Super Admin only
// (router meta and requireRole on the routes).
const BASE = '/api/admin/customer-track-links'
const SETTINGS = `${BASE}/settings`
const api = useApi()
const auth = useAuthStore()
const { show: toast } = useToast()
const { isMobile } = useViewport()
const visible = computed(() => auth.user?.role === 'Super Admin')

const loading = ref(false)
const loaded = ref(false)
const off = ref(false)
const error = ref('')
const customer = ref({ key: 'chr', name: 'C.H. Robinson' })
const denyListLoaded = ref(true)
const links = ref([])
const active = ref(null)
const settings = ref({ showDriverAndHours: false, showIdleTrucks: false, dayOffRuleActive: false, updatedAt: null, updatedBy: null })
const heldSince = ref(null)
const busy = ref(false)
const pending = ref('')
// The link with its token, held in memory for this one showing; never stored or logged.
const freshUrl = ref('')
const customerName = computed(() => customer.value.name)
// The customer's driver list (null: it couldn't be read) and the picker's own state while open.
const drivers = ref(null)
const picking = ref(false)
const ticked = ref([])
const filter = ref('')
const driversLine = computed(() => driversSummary(drivers.value))
const shownOptions = computed(() => filterOptions(drivers.value ? drivers.value.options : [], filter.value))

const CONFIRM = {
  create: {
    title: 'Create the tracking link?',
    message: 'Anyone holding the link sees every Assigned and In Transit load of this customer, with each truck\'s town and ETA. Send it only to the customer.',
    confirmText: 'Create link',
  },
  regenerate: {
    title: 'Regenerate the link?',
    message: 'The current link stops working at once. Send the customer the new one.',
    confirmText: 'Regenerate',
  },
  revoke: {
    title: 'Revoke the link?',
    message: 'The link stops working at once, and the customer sees nothing until you create a new one.',
    confirmText: 'Revoke',
  },
  showOn: {
    title: 'Show driver names and hours of service?',
    message: 'Within a minute, the customer\'s page names each load\'s driver and shows the driver\'s hours of service from the ELD. You can turn it off at any time.',
    confirmText: 'Turn on',
  },
  idleOn: {
    title: 'Show trucks without a load?',
    message: 'Within a minute, the customer\'s page also lists the trucks that have a driver and no load, each with its city and state. You can turn it off at any time.',
    confirmText: 'Turn on',
  },
}
// Each switch: the confirmation that turning it on asks, and the toast for each state.
const SWITCHES = {
  showDriverAndHours: {
    ask: 'showOn',
    on: 'Driver names and hours of service are now shown.',
    off: 'Driver names and hours of service are now hidden.',
  },
  showIdleTrucks: {
    ask: 'idleOn',
    on: 'Trucks without a load are now shown.',
    off: 'Trucks without a load are now hidden.',
  },
}
const SWITCH_OF_ASK = { showOn: 'showDriverAndHours', idleOn: 'showIdleTrucks' }
const confirmView = computed(() => {
  if (pending.value === 'saveDrivers') return saveConfirm(pickerChange(drivers.value, ticked.value))
  if (pending.value === 'everyDriver') return EVERY_CONFIRM
  return CONFIRM[pending.value] || { title: '', message: '', confirmText: 'Confirm' }
})

function errorText(err, fallback) {
  if (err && err.status === 403) return 'Only a Super Admin can manage tracking links.'
  if (err && err.status === 0) return err.message
  return (err && err.message) || fallback
}

async function load() {
  if (!visible.value) return
  loading.value = true
  try {
    const res = await api.get(BASE)
    customer.value = res.customer || customer.value
    denyListLoaded.value = res.denyListLoaded === true
    links.value = Array.isArray(res.links) ? res.links : []
    active.value = res.active || null
    settings.value = readSettings(res.settings)
    drivers.value = driversView(res.drivers)
    heldSince.value = typeof res.heldSince === 'string' ? res.heldSince : null
    off.value = res.enabled === false
    loaded.value = true
    error.value = ''
  } catch (err) {
    if (err && err.status === 404 && err.code === 'FEATURE_OFF') off.value = true
    else error.value = errorText(err, 'The links could not be loaded.')
  } finally {
    loading.value = false
  }
}

function readSettings(s) {
  return {
    showDriverAndHours: Boolean(s && s.showDriverAndHours === true),
    showIdleTrucks: Boolean(s && s.showIdleTrucks === true),
    // Read-only, from the server: whether the list leaves out a truck whose driver is off today.
    dayOffRuleActive: Boolean(s && s.dayOffRuleActive === true),
    updatedAt: s && typeof s.updatedAt === 'string' ? s.updatedAt : null,
    updatedBy: s && typeof s.updatedBy === 'string' ? s.updatedBy : null,
  }
}

function ask(action) {
  if (busy.value) return
  pending.value = action
}

// Turning a switch on asks first; turning it off shows the customer less, so it doesn't.
// Each save sends its own switch alone, so the other keeps its stored state.
function onSwitch(key, ev) {
  const want = ev.target.checked
  ev.target.checked = settings.value[key]
  if (want) ask(SWITCHES[key].ask)
  else saveSwitch(key, false)
}

async function saveSwitch(key, on) {
  if (busy.value) return
  busy.value = true
  try {
    const res = await api.put(SETTINGS, { [key]: on })
    settings.value = readSettings(res.settings)
    toast(on ? SWITCHES[key].on : SWITCHES[key].off, 'success')
  } catch (err) {
    toast(errorText(err, 'The setting could not be saved.'), 'error')
  } finally {
    busy.value = false
    load()
  }
}

// The picker opens on the list as it stands: the saved names, or every active driver while none is saved.
function openPicker() {
  ticked.value = startTicks(drivers.value)
  filter.value = ''
  picking.value = true
}

function toggleTick(name, on) {
  ticked.value = setTick(ticked.value, name, on)
}

// A save that shows the customer more asks first; one that shows less doesn't.
function onSaveList() {
  if (busy.value) return
  const change = pickerChange(drivers.value, ticked.value)
  if (change.showsMore) ask('saveDrivers')
  else saveDrivers(change.drivers)
}

// `list`: the names to save, or null for every driver.
async function saveDrivers(list) {
  if (busy.value) return
  busy.value = true
  try {
    const res = await api.put(DRIVERS_URL, { customer: customer.value.key, drivers: list })
    drivers.value = driversView(res.drivers)
    picking.value = false
    toast(list === null ? WORDS.everySaved : WORDS.saved, 'success')
  } catch (err) {
    toast(errorText(err, WORDS.saveFailed), 'error')
  } finally {
    busy.value = false
    load()
  }
}

async function doAction() {
  const action = pending.value
  if (!action || busy.value) return
  if (SWITCH_OF_ASK[action]) {
    pending.value = ''
    saveSwitch(SWITCH_OF_ASK[action], true)
    return
  }
  if (action === 'saveDrivers' || action === 'everyDriver') {
    pending.value = ''
    saveDrivers(action === 'everyDriver' ? null : pickerChange(drivers.value, ticked.value).drivers)
    return
  }
  busy.value = true
  try {
    if (action === 'revoke') {
      if (active.value) await api.post(`${BASE}/${active.value.id}/revoke`, {})
      freshUrl.value = ''
      toast('Link revoked. It no longer opens.', 'success')
    } else {
      const res = await api.post(BASE, { customer: customer.value.key, regenerate: action === 'regenerate' })
      freshUrl.value = `${window.location.origin}${res.path}`
      toast(res.regenerated ? 'New link made; the old one no longer opens.' : 'Link created.', 'success')
    }
    pending.value = ''
  } catch (err) {
    pending.value = ''
    if (err && err.code === 'FEATURE_OFF') off.value = true
    else toast(errorText(err, 'The change could not be saved.'), 'error')
  } finally {
    busy.value = false
    load()
  }
}

async function copyFresh() {
  try {
    await navigator.clipboard.writeText(freshUrl.value)
    toast('Link copied', 'success')
  } catch {
    toast('Could not copy: select the link and copy it.', 'error')
  }
}

// Another Super Admin's change (a link, a switch or the driver list) shows here without a reload.
useSocketRefresh('customer-track-links:changed', load)
onBeforeUnmount(() => { freshUrl.value = '' })
load()
</script>

<style scoped>
.ctl-header { align-items: flex-start; }
.ctl-heading { min-width: 0; }
.ctl-desc { margin: 0.25rem 0 0; font-size: 0.82rem; color: var(--text-dim); max-width: 60rem; }
.ctl-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 1rem 1.1rem;
  margin: 0 0 1.25rem;
  min-width: 0;
}
.ctl-card-title { margin: 0 0 0.6rem; font-size: 1rem; }
.ctl-none { margin: 0 0 0.6rem; font-size: 0.85rem; color: var(--text-dim); }
.ctl-fields { margin: 0; display: flex; flex-direction: column; gap: 0.35rem; }
.ctl-field { display: grid; grid-template-columns: 6.5rem minmax(0, 1fr); gap: 0.5rem; font-size: 0.82rem; }
.ctl-field dt { color: var(--text-dim); font-weight: 600; }
.ctl-field dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.ctl-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }
.ctl-actions .btn { min-height: 2.25rem; }
.ctl-revoke { color: #b91c1c; }
.ctl-on { color: #15803d; font-weight: 600; }
.ctl-off { color: var(--text-dim); font-weight: 600; }
.ctl-fresh {
  margin-top: 0.9rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  background: var(--warning-dim, #fef3c7);
}
.ctl-fresh-label { display: block; font-size: 0.8rem; font-weight: 600; margin-bottom: 0.4rem; }
.ctl-fresh-row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.ctl-fresh-url {
  flex: 1 1 16rem;
  min-width: 0;
  padding: 0.45rem 0.6rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.78rem;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 8px;
  background: var(--bg, #fff);
  color: inherit;
}
.ctl-sub { margin: 0 0 0.6rem; font-size: 0.95rem; }
.ctl-switch { display: inline-flex; align-items: center; gap: 0.55rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; min-height: 2.25rem; }
.ctl-switch input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.ctl-switch-help { margin: 0.35rem 0 0; font-size: 0.8rem; color: var(--text-dim); max-width: 48rem; }
.ctl-switch-next { margin-top: 0.9rem; }
.ctl-switch-meta { margin: 0.35rem 0 0; font-size: 0.76rem; color: var(--text-dim); }
.ctl-open { display: inline-flex; align-items: center; text-decoration: none; }
.ctl-drivers { margin-top: 1.1rem; padding-top: 0.9rem; border-top: 1px solid var(--border); min-width: 0; }
.ctl-drivers-title { margin: 0; font-size: 0.88rem; font-weight: 600; }
.ctl-drivers-now { margin: 0.5rem 0 0; font-size: 0.82rem; overflow-wrap: anywhere; }
.ctl-drivers-alert { padding: 0.5rem 0.75rem; border-radius: var(--radius); background: var(--warning-dim, #fef3c7); color: #92400e; }
.ctl-picker { margin: 0.75rem 0 0; padding: 0.75rem; border: 1px solid var(--border); border-radius: var(--radius); min-width: 0; }
.ctl-picker-legend { padding: 0 0.25rem; font-size: 0.82rem; font-weight: 600; }
.ctl-picker-search {
  width: 100%;
  max-width: 20rem;
  margin: 0.25rem 0 0.5rem;
  padding: 0.4rem 0.6rem;
  font: inherit;
  font-size: 0.82rem;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 8px;
  background: var(--bg, #fff);
  color: inherit;
}
.ctl-picker-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: 0.15rem 1rem; }
.ctl-picker-item { display: flex; align-items: center; gap: 0.5rem; min-height: 2.25rem; font-size: 0.85rem; cursor: pointer; min-width: 0; }
.ctl-picker-item input { width: 1.1rem; height: 1.1rem; flex-shrink: 0; cursor: pointer; }
.ctl-picker-name { min-width: 0; overflow-wrap: anywhere; }
.ctl-picker-note { font-size: 0.72rem; color: var(--text-dim); white-space: nowrap; }
.ctl-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.75rem; }
.ctl-item {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.85rem 1rem;
  min-width: 0;
}
.ctl-item-head { font-weight: 700; font-size: 0.88rem; margin-bottom: 0.45rem; }
.ctl-note, .ctl-warn, .ctl-error {
  margin: 0 0 1rem;
  padding: 0.6rem 0.85rem;
  border-radius: var(--radius);
  font-size: 0.82rem;
}
.ctl-note { background: var(--surface); border: 1px solid var(--border); }
.ctl-warn { background: var(--warning-dim, #fef3c7); color: #92400e; }
.ctl-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  background: var(--danger-dim);
  color: #b91c1c;
}
</style>
