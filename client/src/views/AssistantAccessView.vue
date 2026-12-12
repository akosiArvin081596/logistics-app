<template>
  <div v-if="visible" class="asa-page admin-page" style="overflow-y:auto;min-height:auto;flex:none;">
    <div class="page-header asa-header">
      <div class="asa-heading">
        <h2>Assistant access</h2>
        <p class="asa-desc">
          The assistant reaches LogisX with a secret token that acts as one named Super Admin, on a fixed list of routes only:
          reads, and a few one-tap actions, each with its approval. Money actions stay off. Everything it does is in the audit
          trail, marked as the assistant's.
        </p>
      </div>
    </div>

    <SkeletonLoader v-if="loading && !loaded" :rows="3" :cols="4" />
    <div v-else-if="!loaded && error" class="asa-error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
    </div>
    <template v-else-if="loaded">
      <p v-if="error" class="asa-error" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="btn btn-secondary btn-sm" @click="load">Retry</button>
      </p>

      <section class="asa-card" aria-labelledby="asa-switch-title">
        <h3 id="asa-switch-title" class="asa-card-title">Switch</h3>
        <label class="asa-switch">
          <input type="checkbox" role="switch" :checked="settings.enabled" :disabled="busy" @change="onSwitch" />
          <span>Let the assistant in</span>
        </label>
        <p class="asa-help">
          Off, every token is refused at once. Revoking a token stops only that token. Limits per token:
          {{ limits.read }} reads and {{ limits.write }} actions a minute.
        </p>
        <p v-if="settings.updatedAt" class="asa-meta">
          Last changed {{ fmtAppInstant(settings.updatedAt) }}{{ settings.updatedBy ? ` by ${settings.updatedBy}` : '' }}.
        </p>
      </section>

      <section class="asa-card" aria-labelledby="asa-create-title">
        <h3 id="asa-create-title" class="asa-card-title">New token</h3>
        <p v-if="!actors.length" class="asa-help">
          No named Super Admin account can act for the assistant (the shared login, a disabled account and one that owes a
          password change can't).
        </p>
        <form v-else class="asa-form" @submit.prevent="ask('create')">
          <label class="asa-label" for="asa-name">Name</label>
          <input id="asa-name" v-model="form.name" class="asa-input" type="text" maxlength="60" placeholder="e.g. Phone assistant" />
          <label class="asa-label" for="asa-actor">Acts as</label>
          <select id="asa-actor" v-model="form.actingUserId" class="asa-input">
            <option value="">Pick an account</option>
            <option v-for="a in actors" :key="a.id" :value="String(a.id)">{{ a.fullName ? `${a.fullName} (${a.username})` : a.username }}</option>
          </select>
          <div class="asa-actions">
            <button type="submit" class="btn btn-primary btn-sm" :disabled="busy || !form.name.trim() || !form.actingUserId">Create token</button>
          </div>
        </form>

        <!-- The token exists only here, once, after a create or regenerate: only its fingerprint is stored. -->
        <div v-if="fresh" class="asa-fresh" role="status">
          <label class="asa-fresh-label" for="asa-fresh-token">Token #{{ fresh.id }}. Copy it now: you won't see it again.</label>
          <div class="asa-fresh-row">
            <input id="asa-fresh-token" class="asa-fresh-token" type="text" readonly :value="fresh.token" @focus="$event.target.select()" />
            <button type="button" class="btn btn-primary btn-sm" @click="copyFresh">Copy</button>
            <button type="button" class="btn btn-secondary btn-sm" @click="fresh = null">Done</button>
          </div>
        </div>
      </section>

      <h3 class="asa-sub">Tokens</h3>
      <EmptyState v-if="!tokens.length">No tokens yet.</EmptyState>
      <ul v-else-if="isMobile" class="asa-cards" aria-label="Tokens">
        <li v-for="t in tokens" :key="t.id" class="asa-item">
          <div class="asa-item-head">#{{ t.id }} {{ t.name }} · <span :class="t.active ? 'asa-on' : 'asa-off'">{{ t.active ? 'Active' : 'Revoked' }}</span></div>
          <dl class="asa-fields">
            <div class="asa-field"><dt>Acts as</dt><dd>{{ t.actingUsername || `account ${t.actingUserId}` }}</dd></div>
            <div class="asa-field"><dt>Created</dt><dd>{{ fmtAppInstant(t.createdAt) }}{{ t.createdBy ? ` by ${t.createdBy}` : '' }}</dd></div>
            <div class="asa-field"><dt>Last used</dt><dd>{{ lastUsed(t) }}</dd></div>
            <div v-if="!t.active" class="asa-field"><dt>Revoked</dt><dd>{{ fmtAppInstant(t.revokedAt) }}{{ t.revokedBy ? ` by ${t.revokedBy}` : '' }}</dd></div>
          </dl>
          <div v-if="t.active" class="asa-actions">
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="ask('regenerate', t)">Regenerate</button>
            <button type="button" class="btn btn-secondary btn-sm asa-revoke" :disabled="busy" @click="ask('revoke', t)">Revoke</button>
          </div>
        </li>
      </ul>
      <Table v-else>
        <TableHeader>
          <TableRow>
            <TableHead>Token</TableHead>
            <TableHead>Acts as</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Last used</TableHead>
            <TableHead><span class="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="t in tokens" :key="t.id">
            <TableCell>#{{ t.id }} {{ t.name }}</TableCell>
            <TableCell>{{ t.actingUsername || `account ${t.actingUserId}` }}</TableCell>
            <TableCell>
              <span :class="t.active ? 'asa-on' : 'asa-off'">{{ t.active ? 'Active' : 'Revoked' }}</span>
              <span v-if="!t.active" class="asa-meta-inline"> {{ fmtAppInstant(t.revokedAt) }}{{ t.revokedBy ? ` by ${t.revokedBy}` : '' }}</span>
            </TableCell>
            <TableCell>{{ fmtAppInstant(t.createdAt) }}{{ t.createdBy ? ` by ${t.createdBy}` : '' }}</TableCell>
            <TableCell>{{ lastUsed(t) }}</TableCell>
            <TableCell>
              <div v-if="t.active" class="asa-row-actions">
                <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="ask('regenerate', t)">Regenerate</button>
                <button type="button" class="btn btn-secondary btn-sm asa-revoke" :disabled="busy" @click="ask('revoke', t)">Revoke</button>
              </div>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>

      <h3 class="asa-sub asa-sub-gap">What the assistant did</h3>
      <p class="asa-help asa-help-gap">The newest audit trail rows written through a token, refusals included.</p>
      <p v-if="auditError" class="asa-help" role="alert">{{ auditError }}</p>
      <EmptyState v-else-if="!audit.length">Nothing yet.</EmptyState>
      <ul v-else class="asa-audit" aria-label="Assistant audit trail">
        <li v-for="r in audit" :key="r.id" class="asa-audit-row">
          <span class="asa-audit-when">{{ fmtAppInstant(r.timestamp) }}</span>
          <span class="asa-audit-what">{{ r.action }} · {{ r.entity }}{{ r.entity_id ? ` ${r.entity_id}` : '' }}</span>
          <span class="asa-audit-via">{{ r.username }} · {{ r.via }}</span>
        </li>
      </ul>
    </template>

    <ConfirmModal
      :open="!!pending"
      :title="confirmView.title"
      :message="confirmView.message"
      :confirm-text="confirmView.confirmText"
      :danger="pending === 'revoke' || pending === 'on'"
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

// GET /api/admin/assistant, PUT .../settings, POST .../tokens and .../tokens/:id/(revoke|regenerate),
// Super Admin only (router meta and requireRole on the routes).
const BASE = '/api/admin/assistant'
const AUDIT = '/api/admin/audit-trail?via=assistant&limit=50'
const api = useApi()
const auth = useAuthStore()
const { show: toast } = useToast()
const { isMobile } = useViewport()
const visible = computed(() => auth.user?.role === 'Super Admin')

const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const busy = ref(false)
const settings = ref({ enabled: false, updatedAt: null, updatedBy: null })
const tokens = ref([])
const actors = ref([])
const limits = ref({ read: 0, write: 0 })
const audit = ref([])
const auditError = ref('')
const form = ref({ name: '', actingUserId: '' })
const pending = ref('')
const target = ref(null)
// The token with its secret, held in memory for this one showing; never stored or logged.
const fresh = ref(null)

const confirmView = computed(() => {
  const t = target.value
  switch (pending.value) {
    case 'on':
      return { title: 'Let the assistant in?', message: 'Every active token works again at once, on the assistant\'s routes only.', confirmText: 'Turn on' }
    case 'create':
      return { title: 'Create the token?', message: 'Anyone holding it acts as the account you picked, on the assistant\'s routes. It goes straight into the assistant\'s settings, never into a chat or an email.', confirmText: 'Create token' }
    case 'regenerate':
      return { title: `Regenerate token #${t ? t.id : ''}?`, message: 'It stops working at once. Put the new one in the assistant\'s settings.', confirmText: 'Regenerate' }
    case 'revoke':
      return { title: `Revoke token #${t ? t.id : ''}?`, message: 'It stops working at once, for good.', confirmText: 'Revoke' }
    default:
      return { title: '', message: '', confirmText: 'Confirm' }
  }
})

function errorText(err, fallback) {
  if (err && err.status === 403) return 'Only a signed-in Super Admin can manage the assistant\'s access.'
  if (err && err.status === 0) return err.message
  return (err && err.message) || fallback
}

function lastUsed(t) {
  if (!t.lastUsedAt) return 'Never'
  return `${fmtAppInstant(t.lastUsedAt)}${t.lastUsedIp ? ` from ${t.lastUsedIp}` : ''}`
}

function apply(res) {
  const s = res && res.settings
  settings.value = {
    enabled: Boolean(s && s.enabled === true),
    updatedAt: s && typeof s.updatedAt === 'string' ? s.updatedAt : null,
    updatedBy: s && typeof s.updatedBy === 'string' ? s.updatedBy : null,
  }
  tokens.value = Array.isArray(res && res.tokens) ? res.tokens : []
  actors.value = Array.isArray(res && res.actors) ? res.actors : []
  if (res && res.limits) limits.value = res.limits
}

async function loadAudit() {
  try {
    const res = await api.get(AUDIT)
    audit.value = Array.isArray(res && res.logs) ? res.logs : []
    auditError.value = ''
  } catch (err) {
    auditError.value = errorText(err, 'The audit trail could not be loaded.')
  }
}

async function load() {
  if (!visible.value) return
  loading.value = true
  try {
    apply(await api.get(BASE))
    loaded.value = true
    error.value = ''
  } catch (err) {
    error.value = errorText(err, 'The assistant\'s access could not be loaded.')
  } finally {
    loading.value = false
  }
  if (loaded.value) loadAudit()
}

function ask(action, t = null) {
  if (busy.value) return
  target.value = t
  pending.value = action
}

// Turning it on asks first; turning it off only shuts the assistant out, so it doesn't.
function onSwitch(ev) {
  const want = ev.target.checked
  ev.target.checked = settings.value.enabled
  if (want) ask('on')
  else saveSwitch(false)
}

async function saveSwitch(on) {
  if (busy.value) return
  busy.value = true
  try {
    apply(await api.put(`${BASE}/settings`, { enabled: on }))
    toast(on ? 'The assistant can reach LogisX.' : 'The assistant is shut out.', 'success')
  } catch (err) {
    toast(errorText(err, 'The setting could not be saved.'), 'error')
  } finally {
    busy.value = false
  }
}

async function doAction() {
  const action = pending.value
  const t = target.value
  if (!action || busy.value) return
  pending.value = ''
  if (action === 'on') return saveSwitch(true)
  busy.value = true
  try {
    if (action === 'create') {
      const res = await api.post(`${BASE}/tokens`, { name: form.value.name.trim(), actingUserId: Number(form.value.actingUserId) })
      apply(res)
      fresh.value = { id: res.id, token: res.token }
      form.value = { name: '', actingUserId: '' }
      toast('Token created.', 'success')
    } else if (action === 'regenerate' && t) {
      const res = await api.post(`${BASE}/tokens/${t.id}/regenerate`, {})
      apply(res)
      fresh.value = { id: res.id, token: res.token }
      toast(`New token #${res.id} made; #${t.id} no longer works.`, 'success')
    } else if (action === 'revoke' && t) {
      apply(await api.post(`${BASE}/tokens/${t.id}/revoke`, {}))
      toast(`Token #${t.id} revoked.`, 'success')
    }
  } catch (err) {
    toast(errorText(err, 'The change could not be saved.'), 'error')
  } finally {
    busy.value = false
    target.value = null
  }
}

async function copyFresh() {
  try {
    await navigator.clipboard.writeText(fresh.value.token)
    toast('Token copied', 'success')
  } catch {
    toast('Could not copy: select the token and copy it.', 'error')
  }
}

// Another Super Admin's change shows here without a reload.
useSocketRefresh('assistant:changed', load)
onBeforeUnmount(() => { fresh.value = null })
load()
</script>

<style scoped>
.asa-header { align-items: flex-start; }
.asa-heading { min-width: 0; }
.asa-desc { margin: 0.25rem 0 0; font-size: 0.82rem; color: var(--text-dim); max-width: 60rem; }
.asa-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 1rem 1.1rem;
  margin: 0 0 1.25rem;
  min-width: 0;
}
.asa-card-title { margin: 0 0 0.6rem; font-size: 1rem; }
.asa-switch { display: inline-flex; align-items: center; gap: 0.55rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; min-height: 2.25rem; }
.asa-switch input { width: 1.1rem; height: 1.1rem; cursor: pointer; }
.asa-help { margin: 0.35rem 0 0; font-size: 0.8rem; color: var(--text-dim); max-width: 48rem; }
.asa-help-gap { margin: 0 0 0.6rem; }
.asa-meta { margin: 0.35rem 0 0; font-size: 0.76rem; color: var(--text-dim); }
.asa-meta-inline { font-size: 0.76rem; color: var(--text-dim); }
.asa-form { display: grid; grid-template-columns: 6.5rem minmax(0, 20rem); gap: 0.5rem 0.75rem; align-items: center; }
.asa-label { font-size: 0.82rem; font-weight: 600; color: var(--text-dim); }
.asa-input {
  min-width: 0;
  padding: 0.45rem 0.6rem;
  font: inherit;
  font-size: 0.85rem;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 8px;
  background: var(--bg, #fff);
  color: inherit;
  min-height: 2.25rem;
}
.asa-form .asa-actions { grid-column: 1 / -1; }
.asa-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }
.asa-actions .btn, .asa-row-actions .btn { min-height: 2.25rem; }
.asa-row-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; justify-content: flex-end; }
.asa-revoke { color: #b91c1c; }
.asa-on { color: #15803d; font-weight: 600; }
.asa-off { color: var(--text-dim); font-weight: 600; }
.asa-fresh {
  margin-top: 0.9rem;
  padding: 0.75rem;
  border-radius: var(--radius);
  background: var(--warning-dim, #fef3c7);
}
.asa-fresh-label { display: block; font-size: 0.8rem; font-weight: 600; margin-bottom: 0.4rem; }
.asa-fresh-row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.asa-fresh-token {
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
.asa-sub { margin: 0 0 0.6rem; font-size: 0.95rem; }
.asa-sub-gap { margin-top: 1.5rem; }
.asa-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.75rem; }
.asa-item {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  padding: 0.85rem 1rem;
  min-width: 0;
}
.asa-item-head { font-weight: 700; font-size: 0.88rem; margin-bottom: 0.45rem; overflow-wrap: anywhere; }
.asa-fields { margin: 0; display: flex; flex-direction: column; gap: 0.35rem; }
.asa-field { display: grid; grid-template-columns: 6.5rem minmax(0, 1fr); gap: 0.5rem; font-size: 0.82rem; }
.asa-field dt { color: var(--text-dim); font-weight: 600; }
.asa-field dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.asa-audit { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.35rem; }
.asa-audit-row {
  display: grid;
  grid-template-columns: 13rem minmax(0, 1fr) minmax(0, 16rem);
  gap: 0.5rem;
  font-size: 0.8rem;
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}
.asa-audit-when { color: var(--text-dim); }
.asa-audit-what, .asa-audit-via { min-width: 0; overflow-wrap: anywhere; }
.asa-audit-via { color: var(--text-dim); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.74rem; }
@media (max-width: 767px) {
  .asa-form { grid-template-columns: minmax(0, 1fr); }
  .asa-audit-row { grid-template-columns: minmax(0, 1fr); }
}
.asa-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin: 0 0 1rem;
  padding: 0.6rem 0.85rem;
  border-radius: var(--radius);
  font-size: 0.82rem;
  background: var(--danger-dim);
  color: #b91c1c;
}
</style>
