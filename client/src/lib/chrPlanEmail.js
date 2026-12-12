// C.H. Robinson plan emails (lib/plan-email-assign.js on the server): the Data issues panel and the
// driver's note. Pure, so scripts/test-plan-email-assign.js reads it as the browser does.

export const ADMIN_URL = '/api/admin/chr-plan-email'
export const MODE_URL = `${ADMIN_URL}/mode`
export const NICKNAMES_URL = `${ADMIN_URL}/nicknames`
export const CHANGED_EVENT = 'chr-plan-email:changed'
export const TITLE = 'C.H. Robinson plan emails'
export const BLURB = 'Plan emails from C.H. Robinson whose subject is a driver\'s nickname below. Preview lists what On would do and changes nothing. On assigns the load to that driver through the dashboard\'s assign and shows the email\'s first line on his load. Replies, revisions, questions and anything unclear stay with a person.'
export const NOTE_LABEL = 'From the C.H. Robinson plan email'
export const NEVER_CHANGED = 'Never changed (off)'
export const ON_CONFIRM = 'Turn on: matching plan emails assign their loads and drivers see the first line.'

export const MODES = Object.freeze([
  { value: 'off', label: 'Off', help: 'The inbox is not read.' },
  { value: 'preview', label: 'Preview', help: 'Reads and lists what it would do. Assigns nothing.' },
  { value: 'on', label: 'On', help: 'Assigns matching plans and shows their first line to the driver.' },
])

// Each list on the panel, in its order, with the outcomes it holds.
export const GROUPS = Object.freeze([
  { key: 'assigned', title: 'Assigned', outcomes: ['assigned', 'working'] },
  { key: 'would_assign', title: 'Would assign (Preview)', outcomes: ['would_assign'] },
  { key: 'person', title: 'Needs a person', outcomes: ['skipped', 'failed'] },
  { key: 'next_load', title: 'Next-load replies (not assigned)', outcomes: ['next_load_reply'] },
])

export function driverNoteUrl(loadId) {
  return `/api/driver/loads/${encodeURIComponent(String(loadId ?? ''))}/plan-note`
}

const text = (v) => (typeof v === 'string' ? v : '')
const list = (v) => (Array.isArray(v) ? v : [])

// The server's answer as the panel keeps it.
export function readPanel(answer) {
  const a = answer && typeof answer === 'object' ? answer : {}
  const modes = MODES.map((m) => m.value)
  const counts = a.ignored && typeof a.ignored === 'object' ? a.ignored : {}
  const count = (k) => (Number.isFinite(counts[k]) ? counts[k] : 0)
  return {
    mode: modes.includes(a.mode) ? a.mode : 'off',
    updatedAt: text(a.updatedAt) || null,
    updatedBy: text(a.updatedBy) || null,
    replica: a.replica === true,
    pollMinutes: Number.isFinite(a.pollMinutes) ? a.pollMinutes : 5,
    listDays: Number.isFinite(a.listDays) ? a.listDays : 14,
    lastRun: a.lastRun && typeof a.lastRun === 'object' ? { at: text(a.lastRun.at), state: text(a.lastRun.state), code: text(a.lastRun.code) } : null,
    nicknames: list(a.nicknames).map((n) => ({ id: Number(n && n.id), nickname: text(n && n.nickname), driverName: text(n && n.driverName) })).filter((n) => n.id > 0 && n.nickname),
    drivers: list(a.drivers).map(text).filter(Boolean),
    emails: list(a.emails).map((e) => ({
      id: Number(e && e.id),
      receivedAt: text(e && e.receivedAt),
      subject: text(e && e.subject),
      loadId: text(e && e.loadId),
      driverName: text(e && e.driverName),
      instruction: text(e && e.instruction),
      outcome: text(e && e.outcome),
      reasonText: text(e && e.reasonText),
    })),
    ignored: { automatic: count('automatic_request'), notPlan: count('not_plan'), notChr: count('not_chr_sender') },
  }
}

// The emails in their lists, empty lists left out.
export function groupsOf(emails) {
  return GROUPS.map((g) => ({ ...g, rows: list(emails).filter((e) => g.outcomes.includes(e.outcome)) })).filter((g) => g.rows.length)
}

// One line for the mail left alone, or '' when there was none.
export function ignoredText(ignored, days) {
  const i = ignored || {}
  const parts = []
  if (i.automatic) parts.push(`${i.automatic} automatic C.H. Robinson request${i.automatic === 1 ? '' : 's'}`)
  if (i.notPlan) parts.push(`${i.notPlan} other C.H. Robinson email${i.notPlan === 1 ? '' : 's'}`)
  if (i.notChr) parts.push(`${i.notChr} email${i.notChr === 1 ? '' : 's'} from other addresses`)
  return parts.length ? `Left alone in the last ${days} days: ${parts.join(', ')}.` : ''
}

// "Last changed by <account> on <date and time>", or "Never changed (off)" before anyone has.
export function modeChangedText(panel, { label = (v) => v, when = (v) => v } = {}) {
  const p = panel || {}
  if (!p.updatedAt && !p.updatedBy) return NEVER_CHANGED
  return `Last changed${p.updatedBy ? ` by ${label(p.updatedBy)}` : ''}${p.updatedAt ? ` on ${when(p.updatedAt)}` : ''}`
}

const RUN_WORDS = Object.freeze({
  ok: 'read the inbox',
  failed: 'could not read the inbox',
  no_mailbox: 'has no mailbox set on the server',
})

// What the last poll did, or why nothing is read.
export function lastRunText(panel, { when = (v) => v } = {}) {
  const p = panel || {}
  if (p.replica) return 'This is a replica: the inbox is never read here.'
  if (p.mode === 'off') return 'Off: the inbox is not read.'
  const r = p.lastRun
  if (!r || !r.at) return `Not read yet. The inbox is read every ${p.pollMinutes || 5} minutes.`
  const words = RUN_WORDS[r.state] || 'stopped'
  return `Last check ${when(r.at)}: ${words}${r.state === 'failed' && r.code ? ` (${r.code})` : ''}.`
}

// The driver route's answer: the note to show, or null.
export function noteOf(body) {
  const n = body && typeof body === 'object' ? body.note : null
  if (!n || typeof n !== 'object' || typeof n.text !== 'string' || !n.text.trim()) return null
  return { label: NOTE_LABEL, text: n.text }
}
