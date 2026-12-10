<template>
  <!-- The stall watchdog's switch and its last check, beside the reconcile check it shares a label with. -->
  <div class="stall-panel">
    <label class="stall-switch">
      <input
        type="checkbox"
        role="switch"
        :checked="view.settings.enabled"
        :disabled="busy || !loaded"
        @change="onSwitch"
      />
      <span>Watch for rate cons n8n hasn't picked up</span>
    </label>
    <p class="stall-help">
      Every {{ view.rules.checkEveryMinutes }} minutes, a read-only look at <span class="mono">{{ view.rules.mailbox }}</span>
      for email still unread and starred {{ view.rules.waitMinutes }} minutes after it arrived, whose load is not in Job
      Tracking. Anything waiting shows a banner to Super Admins and Dispatchers and sends one email per stall; both clear by
      themselves. It never marks mail read; an email in the label that is not a rate con stops counting once someone marks
      it read in Gmail.
    </p>

    <p v-if="error" class="stall-error">{{ error }}</p>
    <template v-else-if="loaded">
      <p v-if="view.blocked" class="stall-blocked">{{ blockedText }}</p>
      <p v-else class="stall-status" :class="statusClass">
        <strong>Last check:</strong>
        {{ view.status && view.status.checkedAt ? fmtAppInstant(view.status.checkedAt) : 'none yet' }}.
        {{ resultText(view.status) }}
        <template v-if="view.status && view.status.result === 'waiting' && view.status.oldestSince">
          The oldest arrived {{ fmtAppInstant(view.status.oldestSince) }}.
        </template>
        <template v-if="view.status && view.status.note"> {{ view.status.note }}</template>
        <template v-if="view.status && view.status.hourly"> {{ HOURLY_TEXT }}</template>
      </p>
      <p v-if="view.stall" class="stall-meta">
        This stall began {{ fmtAppInstant(view.stall.since) }};
        {{ view.stall.emailedAt ? `emailed ${fmtAppInstant(view.stall.emailedAt)}.` : 'not emailed yet.' }}
      </p>
      <p v-if="view.settings.updatedAt" class="stall-meta">
        Switch last changed {{ fmtAppInstant(view.settings.updatedAt) }}{{ view.settings.updatedBy ? ` by ${view.settings.updatedBy}` : '' }}.
      </p>
    </template>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { fmtAppInstant } from '../../utils/datetime'
import {
  ADMIN_URL, SETTINGS_URL, CHANGED_EVENT, BLOCKED_TEXT, HOURLY_TEXT, PANEL_POLL_MS, resultText,
} from '../../lib/rateconStall.js'

// GET and PUT /api/admin/ratecon-stall-watchdog(/settings): Super Admin only, like the page it sits on.
const api = useApi()
const { show: toast } = useToast()

const EMPTY = Object.freeze({
  settings: { enabled: false, updatedAt: null, updatedBy: null },
  blocked: 'off',
  status: null,
  stall: null,
  rules: { checkEveryMinutes: 5, waitMinutes: 10, lookbackDays: 14, mailbox: 'RATECONs' },
})
const view = ref(EMPTY)
const loaded = ref(false)
const busy = ref(false)
const error = ref('')

const blockedText = computed(() => BLOCKED_TEXT[view.value.blocked] || BLOCKED_TEXT.off)
const statusClass = computed(() => {
  const r = view.value.status && view.value.status.result
  return r === 'waiting' ? 'is-waiting' : r === 'failed' ? 'is-failed' : r === 'ok' ? 'is-ok' : ''
})

function readView(res) {
  const s = (res && res.settings) || {}
  return {
    settings: {
      enabled: s.enabled === true,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
      updatedBy: typeof s.updatedBy === 'string' ? s.updatedBy : null,
    },
    blocked: res && typeof res.blocked === 'string' ? res.blocked : null,
    status: res && res.status && typeof res.status === 'object' ? res.status : null,
    stall: res && res.stall && typeof res.stall === 'object' ? res.stall : null,
    rules: { ...EMPTY.rules, ...((res && res.rules) || {}) },
  }
}

async function load() {
  try {
    view.value = readView(await api.get(ADMIN_URL))
    loaded.value = true
    error.value = ''
  } catch (err) {
    error.value = err && err.status === 403 ? 'Only a Super Admin can see the stall watchdog.' : (err && err.message) || 'The stall watchdog could not be read.'
  }
}

async function onSwitch(ev) {
  const want = ev.target.checked
  ev.target.checked = view.value.settings.enabled
  if (busy.value) return
  busy.value = true
  try {
    view.value = readView(await api.put(SETTINGS_URL, { enabled: want }))
    toast(want ? 'The stall watchdog is on; the first check runs now.' : 'The stall watchdog is off.', 'success')
  } catch (err) {
    toast((err && err.message) || 'The setting could not be saved.', 'error')
  } finally {
    busy.value = false
  }
}

// Another Super Admin's change, or a check whose answer changed, shows here without a reload; the
// poll keeps "Last check" current while the answers stay the same.
useSocketRefresh(CHANGED_EVENT, load)
const pollTimer = setInterval(load, PANEL_POLL_MS)
onBeforeUnmount(() => clearInterval(pollTimer))
load()
</script>

<style scoped>
.stall-panel {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.7rem 0.85rem;
  margin-bottom: 0.75rem;
}
.stall-switch { display: inline-flex; align-items: center; gap: 0.55rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; min-height: 2.25rem; }
.stall-switch input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.stall-help { margin: 0.2rem 0 0.5rem; font-size: 0.78rem; color: var(--text-dim); line-height: 1.45; max-width: 52rem; }
.stall-blocked, .stall-status, .stall-meta, .stall-error { margin: 0.25rem 0 0; font-size: 0.8rem; line-height: 1.45; }
.stall-blocked, .stall-meta { color: var(--text-dim); }
.stall-error, .stall-status.is-failed { color: #b91c1c; }
.stall-status.is-waiting { color: #92400e; }
.stall-status.is-ok { color: #166534; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
