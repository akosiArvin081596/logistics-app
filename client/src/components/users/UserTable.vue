<template>
  <div class="card">
    <div class="admin-section-title">
      <div class="section-dot" style="background: var(--blue);"></div>
      Team Members
    </div>

    <EmptyState v-if="users.length === 0">No users yet.</EmptyState>

    <!-- .table-wrapper (shared.css) is overflow-x:auto. Without it this table
         is CLIPPED on phones, not scrollable, because .admin-page sets
         overflow-x:hidden — and "Last Sign-In" makes it a 9-column table. -->
    <div v-else class="table-wrapper">
    <table class="user-table">
      <thead>
        <tr>
          <th>User</th>
          <th>Username</th>
          <th>Role</th>
          <th>Full Name</th>
          <th>Details</th>
          <th>Email</th>
          <th>Created</th>
          <th>Last Sign-In</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="user in users" :key="user.id" :class="{ 'row-disabled': user.Disabled }">
          <td>
            <span :class="['user-avatar', avatarClass(user.Role)]">{{ initials(user.FullName || user.Username) }}</span>
            {{ user.FullName || user.Username || '' }}
          </td>
          <td class="mono" style="font-size:0.8rem;color:var(--text-dim);">
            {{ user.Username || '' }}
            <span v-if="user.SharedLogin" class="account-chip" title="More than one person has used this login, so what it did names the login, not a person.">Shared login</span>
            <span v-if="user.MustChangePassword" class="account-chip" title="This account must change its password at its next sign-in.">Password not changed yet</span>
          </td>
          <td>
            <span :class="['role-badge', roleClass(user.Role)]">{{ user.Role || '' }}</span>
            <span v-if="user.OnboardingStatus && user.OnboardingStatus !== 'fully_onboarded'" class="onboarding-badge">Onboarding</span>
            <span v-if="user.Disabled" class="account-chip chip-disabled" :title="disabledNote(user, fmtTimestamp)">Disabled</span>
          </td>
          <td :style="{ color: user.FullName ? 'var(--text)' : 'var(--text-dim)' }">
            {{ user.FullName || '\u2014' }}
          </td>
          <td :style="{ color: userDetail(user) !== '\u2014' ? 'var(--text)' : 'var(--text-dim)' }">
            {{ userDetail(user) }}
          </td>
          <td :style="{ color: user.Email ? 'var(--text)' : 'var(--text-dim)' }">
            {{ user.Email || '\u2014' }}
            <span v-if="user.EmailShared" class="account-chip" title="Another account has this email. Sign in with the username.">Shared email</span>
          </td>
          <td class="created-at">
            {{ formatDate(user.CreatedAt) }}
          </td>
          <td :class="['created-at', { 'never-signed-in': !user.LastLoginAt }]" :title="lastLoginTitle(user.LastLoginAt)">
            {{ formatLastLogin(user.LastLoginAt) }}
          </td>
          <td style="text-align: right;">
            <div class="action-btns">
              <button class="btn-edit" @click="openEdit(user)">Edit</button>
              <!-- One button whose word changes, so the focus stays on it after the switch. -->
              <button v-if="switchVerb(user)" type="button" class="btn-edit btn-switch" :aria-label="`${switchVerb(user)} ${user.Username}`" @click="openSwitch(user)">{{ switchVerb(user) }}</button>
              <button class="btn-remove" @click="confirmDelete(user)">Remove</button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    </div>

    <!-- Edit Modal -->
    <Teleport to="body">
      <div v-if="showEdit" class="confirm-overlay" @click.self="closeEdit">
        <!-- A form of its own, so a browser's saved-login autofill sees only these
             fields: the edited account's username (read-only, hidden) tells it whose
             password this is, Full Name and Email are not login fields, and both
             password fields are new-password fields (B21). Full Name and Email hold
             the edited account's details, never the signed-in admin's: Chrome ignores
             autocomplete="off" for its address autofill (name, email) but fills no
             field whose autocomplete token it doesn't recognise. -->
        <form class="confirm-dialog edit-dialog" autocomplete="off" novalidate @submit.prevent="handleSaveEdit">
          <h3>Edit User &mdash; {{ editForm.username }}</h3>
          <input class="account-username" type="text" name="username" autocomplete="username" :value="editForm.username" readonly tabindex="-1" aria-hidden="true" />

          <div class="edit-field">
            <label for="edit-user-role">Role</label>
            <select id="edit-user-role" v-model="editForm.role">
              <option>Super Admin</option>
              <option>Dispatcher</option>
              <option>Driver</option>
              <option>Investor</option>
            </select>
          </div>

          <div class="edit-field">
            <label for="edit-user-driver">Linked Driver</label>
            <select id="edit-user-driver" v-model="editForm.driverName" aria-describedby="edit-user-driver-help">
              <option value="">None</option>
              <option v-for="name in driverNames" :key="name" :value="name">{{ name }}</option>
            </select>
            <p id="edit-user-driver-help" class="field-help">Connects this login to a driver profile, so the user sees that driver's loads and pay.</p>
          </div>

          <div class="edit-field">
            <label for="edit-user-full-name">Full Name</label>
            <input id="edit-user-full-name" v-model="editForm.fullName" type="text" name="edit-full-name" placeholder="e.g. John Smith" autocomplete="edited-account-full-name" />
          </div>

          <div class="edit-field">
            <label for="edit-user-email">Email</label>
            <input id="edit-user-email" v-model="editForm.email" type="email" name="edit-contact-email" placeholder="Email" autocomplete="edited-account-email" />
          </div>

          <div class="edit-field">
            <label for="edit-user-new-password">New Password <span class="hint">(leave both blank to keep current)</span></label>
            <div class="pw-wrap">
              <input id="edit-user-new-password" v-model="editForm.password" :type="showNewPassword ? 'text' : 'password'" name="new-password" placeholder="New password" autocomplete="new-password" autocapitalize="off" spellcheck="false" @input="onPasswordInput" />
              <button type="button" class="pw-toggle" :aria-label="showNewPassword ? 'Hide password' : 'Show password'" :aria-pressed="showNewPassword" aria-controls="edit-user-new-password" @click="showNewPassword = !showNewPassword">
                <EyeOff v-if="showNewPassword" :size="16" aria-hidden="true" />
                <Eye v-else :size="16" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div class="edit-field">
            <label for="edit-user-confirm-password">Confirm New Password</label>
            <div class="pw-wrap">
              <input id="edit-user-confirm-password" v-model="editForm.confirmPassword" :type="showConfirmPassword ? 'text' : 'password'" name="confirm-new-password" placeholder="Type the new password again" autocomplete="new-password" autocapitalize="off" spellcheck="false" :aria-invalid="passwordState.mismatch" aria-describedby="edit-user-password-hint" @input="onPasswordInput" />
              <button type="button" class="pw-toggle" :aria-label="showConfirmPassword ? 'Hide password' : 'Show password'" :aria-pressed="showConfirmPassword" aria-controls="edit-user-confirm-password" @click="showConfirmPassword = !showConfirmPassword">
                <EyeOff v-if="showConfirmPassword" :size="16" aria-hidden="true" />
                <Eye v-else :size="16" aria-hidden="true" />
              </button>
            </div>
            <p id="edit-user-password-hint" class="field-error" aria-live="polite">{{ passwordHint }}</p>
          </div>

          <!-- The server's answer when it refuses the save (a weak password, the
               admin's own password, a locked month...). The dialog stays open. -->
          <p v-if="saveError" id="edit-user-save-error" class="field-error save-error" role="alert">{{ saveError }}</p>

          <div class="confirm-actions">
            <button type="button" class="btn btn-secondary" @click="closeEdit">Cancel</button>
            <button type="submit" class="btn btn-primary" :disabled="!passwordState.canSave || saving">{{ saving ? 'Saving...' : 'Save' }}</button>
          </div>
        </form>
      </div>
    </Teleport>

    <ConfirmModal
      :open="showConfirm"
      title="Delete User"
      :message="`Delete user '${pendingUser?.Username || ''}'? This action cannot be undone.`"
      confirm-text="Delete"
      :danger="true"
      @confirm="handleConfirmDelete"
      @cancel="showConfirm = false"
    />

    <!-- Disable and Enable. The confirm button is not disabled while the request
         runs: that would drop the keyboard focus out of the dialog. A repeat press
         is stopped in handleSwitch instead. -->
    <ConfirmModal
      :open="switchForm.open"
      :title="`${SWITCH_WORDS[switchForm.action].verb} account`"
      :message="switchMessage"
      :confirm-text="switching ? SWITCH_WORDS[switchForm.action].busy : SWITCH_WORDS[switchForm.action].verb"
      :danger="switchForm.action === 'disable'"
      @confirm="handleSwitch"
      @cancel="closeSwitch"
    >
      <div v-if="switchForm.action === 'disable'" class="edit-field">
        <label for="disable-reason">Reason <span class="hint">(optional)</span></label>
        <input id="disable-reason" v-model="switchForm.reason" type="text" name="disable-reason" :maxlength="REASON_MAX" autocomplete="off" aria-describedby="disable-reason-help" />
        <p id="disable-reason-help" class="field-help">Shown on this page and in the audit trail. No personal details. {{ switchForm.reason.length }} of {{ REASON_MAX }} characters.</p>
      </div>
      <p v-else class="switch-note">{{ switchForm.note }}</p>
      <p v-if="switchError" class="switch-error" role="alert">{{ switchError }}</p>
    </ConfirmModal>
  </div>
</template>

<script setup>
import { ref, reactive, computed } from 'vue'
import { Eye, EyeOff } from 'lucide-vue-next'
import EmptyState from '../shared/EmptyState.vue'
import ConfirmModal from '../shared/ConfirmModal.vue'
import { passwordChange, passwordChangeHint } from '../../lib/passwordFields.js'
import { accountSwitch, disabledNote, REASON_MAX } from '../../lib/accountSwitch.js'
// Shared app-zone formatters — they pin output to APP_TIMEZONE (a time with its
// zone label, a date without one) and guard against bare wall-clock input, so
// these columns do not hand-roll their own copies of that option bag.
import { fmtAppDate, fmtTimestamp } from '@/utils/datetime'

const props = defineProps({
  users: { type: Array, default: () => [] },
  driverNames: { type: Array, default: () => [] },
  // Saves an edit ({ id, data }) and resolves once the server accepted it;
  // rejects with the server's error otherwise (UsersView.vue). The Edit User
  // dialog waits for it: it closes on success and shows a refusal inline.
  saveUser: { type: Function, required: true },
  // The signed-in account ({ id, username }): its own row gets no Disable.
  currentUser: { type: Object, default: null },
  // Disables or enables an account ({ id, action, reason }), with saveUser's contract:
  // resolves once the server accepted it, rejects with the server's error otherwise.
  switchAccount: { type: Function, required: true },
})

const emit = defineEmits(['delete', 'rate'])

const showConfirm = ref(false)
const pendingUser = ref(null)

const showEdit = ref(false)
const editForm = reactive({ id: null, username: '', role: '', driverName: '', email: '', password: '', confirmPassword: '', fullName: '' })
const showNewPassword = ref(false)
const showConfirmPassword = ref(false)
// Save is disabled while the two password fields differ; both blank keeps the
// current password (src/lib/passwordFields.js).
const passwordState = computed(() => passwordChange(editForm.password, editForm.confirmPassword))
const passwordHint = computed(() => passwordChangeHint(editForm.password, editForm.confirmPassword))

// Both password fields start empty and hidden on every open, and are cleared on
// every close, so a typed password never outlives the dialog.
function clearPasswords() {
  editForm.password = ''
  editForm.confirmPassword = ''
  showNewPassword.value = false
  showConfirmPassword.value = false
}

// The save in flight, and the server's message when it refused the last one.
const saving = ref(false)
const saveError = ref('')

function openEdit(user) {
  editForm.id = user.id
  editForm.username = user.Username
  editForm.role = user.Role
  editForm.driverName = user.DriverName || ''
  editForm.email = user.Email || ''
  editForm.fullName = user.FullName || ''
  clearPasswords()
  saveError.value = ''
  showEdit.value = true
}

// A refusal's message speaks about what was typed, so it goes as soon as either
// password field changes. Only typing (or autofill) fires this; emptying the
// fields after PASSWORD_IS_YOURS is not an input event, so that message stays.
function onPasswordInput() {
  saveError.value = ''
}

function closeEdit() {
  showEdit.value = false
  clearPasswords()
  saveError.value = ''
}

// The dialog stays open until the server accepts the edit. A refusal is shown
// inline under the password fields with what was typed kept, so the admin
// fixes it instead of reopening and retyping. PASSWORD_IS_YOURS empties both
// password fields: what they hold is the admin's own password.
async function handleSaveEdit() {
  const state = passwordState.value
  if (!state.canSave || saving.value) return
  const data = {
    role: editForm.role,
    driverName: editForm.driverName,
    email: editForm.email,
    fullName: editForm.fullName,
  }
  if (state.password) data.password = state.password
  saving.value = true
  saveError.value = ''
  try {
    await props.saveUser({ id: editForm.id, data })
    closeEdit()
  } catch (err) {
    saveError.value = (err && err.message) || 'This user could not be saved. Try again.'
    if (err && err.code === 'PASSWORD_IS_YOURS') clearPasswords()
  } finally {
    saving.value = false
  }
}

const SWITCH_WORDS = {
  disable: { verb: 'Disable', busy: 'Disabling...' },
  enable: { verb: 'Enable', busy: 'Enabling...' },
}
const switchForm = reactive({ open: false, action: 'disable', id: null, username: '', note: '', reason: '' })
const switching = ref(false)
const switchError = ref('')
const switchMessage = computed(() => (switchForm.action === 'disable'
  ? `Disable ${switchForm.username}?\n\nThey are signed out everywhere at once and can't sign in until a Super Admin enables the account again. Their records are kept.`
  : `Enable ${switchForm.username}?\n\nThey can sign in again with their password.`))

function switchVerb(user) {
  return SWITCH_WORDS[accountSwitch(user, props.currentUser)]?.verb || ''
}

function openSwitch(user) {
  const action = accountSwitch(user, props.currentUser)
  Object.assign(switchForm, {
    open: true, action, id: user.id, username: user.Username,
    note: action === 'enable' ? disabledNote(user, fmtTimestamp) : '', reason: '',
  })
  switchError.value = ''
}

// Ignored while a request runs: the dialog is where its answer shows.
function closeSwitch() {
  if (!switching.value) switchForm.open = false
}

async function handleSwitch() {
  if (switching.value) return
  switching.value = true
  switchError.value = ''
  try {
    await props.switchAccount({ id: switchForm.id, action: switchForm.action, reason: switchForm.reason.trim() })
    switchForm.open = false
  } catch (err) {
    switchError.value = (err && err.message) || `This account could not be ${switchForm.action}d. Try again.`
  } finally {
    switching.value = false
  }
}

function userDetail(user) {
  if (user.Role === 'Driver' && user.DriverName) return user.DriverName
  return '\u2014'
}

function initials(name) {
  return (name || '?')
    .split(/[\s._-]+/)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)
}

const roleClassMap = {
  'Super Admin': 'role-super-admin',
  Dispatcher: 'role-dispatcher',
  Driver: 'role-driver',
  Investor: 'role-investor',
}

const avatarClassMap = {
  'Super Admin': 'av-super-admin',
  Dispatcher: 'av-dispatcher',
  Driver: 'av-driver',
  Investor: 'av-investor',
}

function roleClass(role) {
  return roleClassMap[role] || ''
}

function avatarClass(role) {
  return avatarClassMap[role] || 'av-driver'
}

// `user.CreatedAt` is a true instant \u2014 /api/users emits it as ISO-Z
// (strftime('%Y-%m-%dT%H:%M:%SZ', u.created_at)). Its day in the app zone
// (APP_TIMEZONE), so the "Created" column shows the business
// calendar day rather than the viewer's; a date-only value has no zone label (B14).
function formatDate(dateStr) {
  if (!dateStr) return '\u2014'
  return fmtAppDate(dateStr, { fallback: dateStr })
}

// "Last Sign-In". Hybrid on purpose, matching AdminToolsView's formatRmTs and
// DriverPayOverridesView's formatTs: relative while the answer is "recently",
// absolute once "11d ago" stops being easier to read than the date. The house
// default on admin screens is absolute (see the note in NotificationsView), so
// the relative window is kept short.
//
// The question this column answers is "is this account still in use?", so an
// empty value is a real answer, not missing data — it renders "Never" rather
// than the em dash the other columns use for a blank field.
//
// ⚠️ Computed at render, so an "8m ago" left open on screen goes stale. That is
// fine here: the page refetches on the users:changed socket event, and no
// decision rests on the minute. Do NOT add a ticking `now` ref for this.
function formatLastLogin(v) {
  if (!v) return 'Never'
  const t = new Date(v).getTime()
  if (!Number.isFinite(t)) return 'Never'

  const mins = Math.floor((Date.now() - t) / 60000)
  if (mins < 0) return fmtTimestamp(v)   // clock skew — don't print "-3m ago"
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d ago`
  return fmtTimestamp(v)
}

// The exact instant is always one hover away, even while the cell shows "3h ago".
function lastLoginTitle(v) {
  return v ? fmtTimestamp(v) : 'Has not signed in since sign-in tracking was added'
}

function confirmDelete(user) {
  pendingUser.value = user
  showConfirm.value = true
}

function handleConfirmDelete() {
  if (pendingUser.value) {
    emit('delete', pendingUser.value.id)
  }
  showConfirm.value = false
  pendingUser.value = null
}
</script>

<style scoped>
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1.25rem;
  margin-bottom: 1.25rem;
}

.admin-section-title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-weight: 700;
  font-size: 0.88rem;
  margin-bottom: 1rem;
}

.section-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.user-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 0.82rem;
  margin-top: 0.5rem;
}

.user-table th {
  text-align: left;
  padding: 0.6rem 0.5rem;
  font-weight: 600;
  color: var(--text-dim);
  border-bottom: 2px solid var(--border);
  font-size: 0.68rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.user-table td {
  padding: 0.65rem 0.5rem;
  border-bottom: 1px solid var(--bg);
  vertical-align: middle;
}

.user-table tbody tr {
  transition: background 0.1s;
}

.user-table tbody tr:hover {
  background: var(--bg);
}

.user-table tbody tr:last-child td {
  border-bottom: none;
}

.user-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.65rem;
  font-weight: 700;
  margin-right: 0.5rem;
  vertical-align: middle;
}

.user-avatar.av-super-admin {
  background: var(--danger-dim);
  color: var(--danger);
}

.user-avatar.av-dispatcher {
  background: var(--blue-dim);
  color: var(--blue);
}

.user-avatar.av-driver {
  background: var(--accent-dim);
  color: var(--accent);
}

.user-avatar.av-investor {
  background: var(--amber-dim);
  color: var(--amber);
}

.onboarding-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.15rem 0.5rem;
  border-radius: 12px;
  font-size: 0.62rem;
  font-weight: 600;
  background: #fef3c7;
  color: #92400e;
  margin-left: 0.3rem;
  white-space: nowrap;
}
/* Shared login, Password not changed yet, Shared email (GET /api/users). */
.account-chip {
  display: inline-flex;
  align-items: center;
  padding: 0.1rem 0.45rem;
  border-radius: 12px;
  font-family: inherit;
  font-size: 0.62rem;
  font-weight: 600;
  background: var(--amber-dim);
  color: var(--amber);
  margin-left: 0.3rem;
  white-space: nowrap;
}
/* Greyed through the text colours, not opacity, so the row stays readable. */
.row-disabled {
  --text: var(--text-dim);
  color: var(--text-dim);
}
.chip-disabled {
  background: #e5e7eb;
  color: #374151;
}
.role-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.2rem 0.6rem;
  border-radius: 12px;
  font-size: 0.68rem;
  font-weight: 600;
  font-family: 'JetBrains Mono', monospace;
  letter-spacing: 0.02em;
}

.role-super-admin {
  background: var(--danger-dim);
  color: var(--danger);
}

.role-dispatcher {
  background: var(--blue-dim);
  color: var(--blue);
}

.role-driver {
  background: var(--accent-dim);
  color: var(--accent);
}

.role-investor {
  background: var(--amber-dim);
  color: var(--amber);
}

.created-at {
  font-family: 'JetBrains Mono', monospace;
  font-size: 0.72rem;
  color: var(--text-dim);
  white-space: nowrap;
}

/* "Never" is a real answer (this account has not signed in), not missing data —
   but it should read as quieter than a genuine timestamp, not louder. */
.never-signed-in {
  font-style: italic;
  opacity: 0.65;
}

.btn-remove {
  padding: 0.3rem 0.65rem;
  font-size: 0.7rem;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  cursor: pointer;
  font-family: inherit;
  font-weight: 500;
  color: var(--text-dim);
  transition: all 0.15s;
}

.btn-remove:hover {
  background: var(--danger-dim);
  color: var(--danger);
  border-color: var(--danger-dim);
}

.action-btns {
  display: flex;
  gap: 0.35rem;
  justify-content: flex-end;
}

.btn-edit {
  padding: 0.3rem 0.65rem;
  font-size: 0.7rem;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  cursor: pointer;
  font-family: inherit;
  font-weight: 500;
  color: var(--text-dim);
  transition: all 0.15s;
}

.btn-edit:hover {
  background: var(--blue-dim);
  color: var(--blue);
  border-color: var(--blue-dim);
}

.btn-switch:focus-visible {
  outline: 2px solid var(--text-dim);
  outline-offset: 1px;
}

/* A reason can be 200 characters with no space in it. */
.switch-note {
  margin: 0 0 0.75rem;
  font-size: 0.78rem;
  line-height: 1.4;
  color: var(--text-dim);
  overflow-wrap: anywhere;
}

/* Darker than --danger, which is under 4.5:1 on white at this size. */
.switch-error {
  margin: 0;
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1.4;
  color: #b91c1c;
}

/* Edit modal */
.confirm-overlay {
  position: fixed; inset: 0;
  background: rgba(0,0,0,0.3);
  display: flex; align-items: center; justify-content: center;
  z-index: 200;
}

.confirm-dialog {
  background: var(--surface);
  border-radius: var(--radius);
  padding: 1.5rem;
  max-width: 420px;
  width: 90%;
  box-shadow: 0 8px 30px rgba(0,0,0,0.12);
}

.confirm-dialog h3 {
  font-size: 1rem;
  margin-bottom: 1rem;
}

.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1.25rem;
}

.edit-field {
  margin-bottom: 0.75rem;
}

.edit-field label {
  display: block;
  font-size: 0.72rem;
  font-weight: 600;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-bottom: 0.3rem;
}

.edit-field .hint {
  font-weight: 400;
  text-transform: none;
  letter-spacing: 0;
  font-size: 0.68rem;
}

.edit-field select,
.edit-field input {
  width: 100%;
  padding: 0.5rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-family: inherit;
  font-size: 0.82rem;
  background: var(--bg);
  color: var(--text);
}

.edit-field select:focus,
.edit-field input:focus {
  outline: none;
  border-color: var(--blue);
}

/* Taller now (two password fields, a help line): scroll inside on short phones. */
.edit-dialog {
  max-height: 90vh;
  overflow-y: auto;
}

/* The edited account's username, for the browser's password manager only. */
.account-username {
  display: none;
}

.field-help {
  margin: 0.3rem 0 0;
  font-size: 0.7rem;
  line-height: 1.4;
  color: var(--text-dim);
}

.field-error {
  margin: 0.3rem 0 0;
  min-height: 1em;
  font-size: 0.7rem;
  line-height: 1.4;
  color: var(--danger);
}

.pw-wrap {
  position: relative;
}

.edit-field .pw-wrap input {
  padding-right: 2.5rem;
}

.pw-toggle {
  position: absolute;
  top: 50%;
  right: 0.25rem;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-dim);
  cursor: pointer;
}

.pw-toggle:hover,
.pw-toggle:focus-visible {
  color: var(--text);
}

.pw-toggle:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 1px;
}

.save-error {
  margin: 0 0 0.25rem;
  font-weight: 600;
}

.confirm-actions .btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.star-rating { display: flex; gap: 1px; }
.star { font-size: 1.1rem; color: #d1d5db; transition: color 0.1s; }
.star.filled { color: #f59e0b; }
.star.clickable { cursor: pointer; }
.star.clickable:hover { color: #fbbf24; }
</style>
