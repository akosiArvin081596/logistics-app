// The Cancelled loads list's switch on Data issues (lib/cancelled-loads-switch.js on the server).
// Pure, so scripts/test-cancelled-loads-route.js reads it as the browser does.

export const SETTINGS_URL = '/api/admin/cancelled-loads/settings'
// The server announces a change on the dashboard's event, which the Active Loads link follows too.
export const CHANGED_EVENT = 'dashboard:changed'
export const TITLE = 'Cancelled loads list'
export const BLURB = 'Shows Super Admins every cancelled load with when, who and why. View only.'
export const NEVER_CHANGED = 'Never changed (off)'

// The answer as the panel keeps it: the switch and who changed it last, nothing else.
export function readSettings(answer) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    enabled: Boolean(answer && answer.enabled === true),
    updatedAt: text(answer && answer.updatedAt),
    updatedBy: text(answer && answer.updatedBy),
  }
}

// "Last changed by <account> on <date and time>", or "Never changed (off)" before anyone has.
// The page hands in how an account and a time are shown.
export function lastChangedText(answer, { label = (v) => v, when = (v) => v } = {}) {
  const s = readSettings(answer)
  if (!s.updatedAt && !s.updatedBy) return s.enabled ? 'Last change not recorded' : NEVER_CHANGED
  return `Last changed${s.updatedBy ? ` by ${label(s.updatedBy)}` : ''}${s.updatedAt ? ` on ${when(s.updatedAt)}` : ''}`
}
