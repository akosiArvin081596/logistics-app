// The re-read of loads in progress, on Data issues (Super Admin): what its panel shows of the server's
// answer (lib/ratecon-stop-details-reread-runtime.js). Display only: the server decides which loads are
// read, what each reading would add and why a load is left out, and words every reason; nothing here
// adds, drops or rewrites a value it was sent. Runner: scripts/test-ratecon-stop-details-reread-client.mjs.

export const STATE_URL = '/api/admin/ratecon-stop-details/reread'
export const PREVIEW_URL = `${STATE_URL}/preview`
export const APPLY_URL = `${STATE_URL}/apply`
export const EXPORT_URL = `${STATE_URL}/export.csv`
export const CHANGED_EVENT = 'ratecon-stop-details-reread:changed'
// While a preview is still reading, the panel asks again this often (the socket usually comes first).
export const POLL_MS = 60 * 1000

export const TITLE = 'Re-read the rate cons of loads in progress'
export const BLURB = 'Reads the rate con of each load not yet delivered whose Assigned Date is in an open month and that has no stop details yet, a few at a time. Preview keeps each reading here for you to check against its PDF; nothing reaches dispatch or a driver until you apply it. Apply adds stop details only to a load that has none and changes nothing else on the load. Closed months are never read.'
export const DENY_LIST_TEXT = "The carrier-number deny list isn't loaded on this server, so rate cons can't be read or published."
export const SWITCH_OFF_TEXT = 'The switch above is off: stop details you apply are kept, and stay hidden from dispatch and drivers until it goes on.'
export const DRIVE_OFF_TEXT = "The Rate Confirmations folder isn't set up on this server, so only rate cons dropped on the dashboard can be read."
export const GEMINI_OFF_TEXT = "Rate cons can't be read on this server (no Gemini key)."
export const EXPORT_LABEL = 'Export preview (CSV)'

const NOTES = Object.freeze({
  deny_list: DENY_LIST_TEXT,
  locks_unreadable: "The closed months couldn't be read, so the preview is waiting. It tries again in a few minutes.",
  sheet_unreadable: "Job Tracking couldn't be read, so the preview is waiting. It tries again in a few minutes.",
  drive_unreadable: "The Rate Confirmations folder couldn't be read; its loads wait, and the preview tries again in a few minutes.",
})

const text = (v) => (typeof v === 'string' ? v : '')
const list = (v) => (Array.isArray(v) ? v : [])
const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0)
const strings = (v) => list(v).filter((x) => typeof x === 'string' && x)
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function readStop(s, i) {
  const n = s && typeof s.numbers === 'object' && s.numbers ? s.numbers : {}
  return {
    seq: Number.isInteger(s && s.seq) && s.seq > 0 ? s.seq : i + 1,
    kind: s && s.kind === 'delivery' ? 'delivery' : 'pickup',
    name: text(s && s.name),
    numbers: { stop: strings(n.stop), appointment: strings(n.appointment), reference: strings(n.reference) },
    lines: count(s && s.lines),
  }
}

function readGain(g) {
  if (!g || typeof g !== 'object') return null
  const n = g.numbers && typeof g.numbers === 'object' ? g.numbers : {}
  return {
    stops: count(g.stops),
    pickups: count(g.pickups),
    deliveries: count(g.deliveries),
    numbers: { stop: count(n.stop), appointment: count(n.appointment), reference: count(n.reference) },
    lines: count(g.lines),
    instructions: count(g.instructions),
    gear: strings(g.gear),
    equipment: text(g.equipment),
    requirements: g.requirements === true,
    shipmentIssues: count(g.shipmentIssues),
  }
}

function readLoad(l) {
  const f = l && l.file && typeof l.file === 'object' ? l.file : null
  const status = ['pending', 'published', 'waiting', 'skipped'].includes(l && l.status) ? l.status : 'skipped'
  return {
    loadId: text(l && l.loadId),
    status,
    reason: text(l && l.reason),
    reasonText: text(l && l.reasonText),
    waitingText: text(l && l.waitingText),
    month: text(l && l.month),
    eligible: !!(l && l.eligible),
    file: f ? { name: text(f.name), source: f.source === 'dropped' ? 'dropped' : 'drive', created: text(f.created) } : null,
    readAt: text(l && l.readAt),
    gain: status === 'pending' ? readGain(l && l.gain) : null,
    stops: status === 'pending' ? list(l && l.stops).filter((s) => s && typeof s === 'object').map(readStop) : [],
  }
}

// The server's answer as the panel keeps it, every list present and every value of its kind.
export function readState(answer) {
  const a = answer && typeof answer === 'object' ? answer : {}
  const run = a.run && typeof a.run === 'object' ? a.run : {}
  const t = a.totals && typeof a.totals === 'object' ? a.totals : {}
  const b = a.budget && typeof a.budget === 'object' ? a.budget : {}
  const last = a.lastApply && typeof a.lastApply === 'object' ? a.lastApply : null
  return {
    denyListLoaded: a.denyListLoaded === true,
    switchOn: a.switchOn === true,
    geminiConfigured: a.geminiConfigured === true,
    driveConfigured: a.driveConfigured === true,
    run: {
      status: ['running', 'done'].includes(run.status) ? run.status : 'none',
      startedAt: text(run.startedAt), startedBy: text(run.startedBy), finishedAt: text(run.finishedAt), updatedAt: text(run.updatedAt), note: text(run.note),
    },
    totals: {
      eligible: count(t.eligible), read: count(t.read), gained: count(t.gained), published: count(t.published), waiting: count(t.waiting),
      skipped: list(t.skipped).filter((s) => s && typeof s === 'object').map((s) => ({ reason: text(s.reason), text: text(s.text), count: count(s.count) })),
    },
    budget: {
      windowUsed: count(b.windowUsed), windowMax: count(b.windowMax) || 6, dayUsed: count(b.dayUsed), dayMax: count(b.dayMax) || 60,
      pausedUntil: text(b.pausedUntil), ingestionPaused: b.ingestionPaused === true,
    },
    loads: list(a.loads).filter((l) => l && typeof l === 'object' && text(l.loadId)).map(readLoad),
    lastApply: last ? {
      at: text(last.at), by: text(last.by), published: strings(last.published),
      skipped: list(last.skipped).filter((s) => s && typeof s === 'object').map((s) => ({ loadId: text(s.loadId), text: text(s.text) })),
    } : null,
    sweep: { on: !!(a.sweep && a.sweep.on === true), lastAt: text(a.sweep && a.sweep.lastAt), keptToday: count(a.sweep && a.sweep.keptToday) },
  }
}

// The emailed rate cons' sweep, in one line.
export function sweepText(sweep, when = (v) => v) {
  if (!sweep.on) return 'New emailed rate cons are read only while the switch above is on.'
  const last = sweep.lastAt ? ` Last look ${when(sweep.lastAt)}.` : ''
  return `New emailed rate cons are read every 5 minutes: ${plural(sweep.keptToday, 'load')} given stop details in the last 24 hours.${last}`
}

export function runText(state, when = (v) => v) {
  const r = state.run
  if (r.status === 'none') return 'No preview yet.'
  const by = r.startedBy ? ` by ${r.startedBy}` : ''
  if (r.status === 'running') return `Preview started${by} on ${when(r.startedAt)}; still reading.${r.note && NOTES[r.note] ? ` ${NOTES[r.note]}` : ''}`
  return `Preview started${by} on ${when(r.startedAt)}; finished ${when(r.finishedAt || r.updatedAt)}.`
}

export function totalsText(totals) {
  const parts = [
    `${plural(totals.eligible, 'load')} in progress in an open month without stop details`,
    `${totals.read} read`,
    `${totals.gained} would gain stop details`,
  ]
  if (totals.published) parts.push(`${totals.published} published`)
  if (totals.waiting) parts.push(`${totals.waiting} waiting`)
  const left = totals.skipped.reduce((n, s) => n + s.count, 0)
  if (left) parts.push(`${left} left out`)
  return `${parts.join(' · ')}.`
}

export function budgetText(budget, when = (v) => v) {
  const base = `Rate-con readings: ${budget.windowUsed} of ${budget.windowMax} in the last 15 minutes, ${budget.dayUsed} of ${budget.dayMax} today.`
  if (budget.pausedUntil) return `${base} Paused until ${when(budget.pausedUntil)} after Google's rate limit.`
  if (budget.ingestionPaused) return `${base} Paused while load ingestion waits on Google.`
  return base
}

export function fileText(file) {
  if (!file) return 'No rate con'
  return file.source === 'dropped' ? `Dropped rate con: ${file.name}` : `Rate Confirmations folder: ${file.name}`
}

// "2 stops (1 pickup, 1 delivery) · 3 pickup or delivery #s · 1 appointment # · ..."
export function gainText(gain) {
  if (!gain) return ''
  const parts = [`${plural(gain.stops, 'stop')} (${plural(gain.pickups, 'pickup')}, ${plural(gain.deliveries, 'delivery', 'deliveries')})`]
  if (gain.numbers.stop) parts.push(`${gain.numbers.stop} pickup or delivery #${gain.numbers.stop === 1 ? '' : 's'}`)
  if (gain.numbers.appointment) parts.push(`${gain.numbers.appointment} appointment #${gain.numbers.appointment === 1 ? '' : 's'}`)
  if (gain.numbers.reference) parts.push(`${gain.numbers.reference} ref #${gain.numbers.reference === 1 ? '' : 's'}`)
  if (gain.lines) parts.push(plural(gain.lines, 'commodity line'))
  if (gain.instructions) parts.push(plural(gain.instructions, 'instruction'))
  if (gain.gear.length) parts.push(plural(gain.gear.length, 'gear line'))
  if (gain.requirements) parts.push('customer requirements')
  return parts.join(' · ')
}

// "Stop 1 · Pickup · Sample Mill: Pickup # A; B · Appointment # C · Ref # D"
export function stopLine(stop) {
  const kind = stop.kind === 'delivery' ? 'Delivery' : 'Pickup'
  const parts = []
  if (stop.numbers.stop.length) parts.push(`${kind} # ${stop.numbers.stop.join('; ')}`)
  if (stop.numbers.appointment.length) parts.push(`Appointment # ${stop.numbers.appointment.join('; ')}`)
  if (stop.numbers.reference.length) parts.push(`Ref # ${stop.numbers.reference.join('; ')}`)
  const head = `Stop ${stop.seq} · ${kind}${stop.name ? ` · ${stop.name}` : ''}`
  return parts.length ? `${head}: ${parts.join(' · ')}` : `${head}: no numbers read`
}

// The loads left out, one group per reason, largest first.
export function skippedGroups(loads) {
  const groups = new Map()
  for (const l of loads) {
    if (l.status !== 'skipped') continue
    const key = l.reason || 'other'
    if (!groups.has(key)) groups.set(key, { reason: key, text: l.reasonText || 'Left out', loadIds: [] })
    groups.get(key).loadIds.push(l.loadId)
  }
  return [...groups.values()].sort((a, b) => b.loadIds.length - a.loadIds.length || a.reason.localeCompare(b.reason))
}

export function applyLogText(last, when = (v) => v, label = (v) => v) {
  if (!last) return ''
  const who = last.by ? ` by ${label(last.by)}` : ''
  const ids = last.published.length ? ` (${last.published.join(', ')})` : ''
  const left = last.skipped.length ? ` ${plural(last.skipped.length, 'load')} left out.` : ''
  return `Last Apply${who} on ${when(last.at)}: ${plural(last.published.length, 'load')} published${ids}.${left}`
}

export function confirmText(n, ticked) {
  const which = ticked ? `the ${plural(n, 'ticked load')}` : `all ${plural(n, 'load')} listed`
  return `Publish the stop details read for ${which}? A load gets them only if it has none; nothing else on the load changes, and each one is written to the audit log.`
}

// Apply's body: the loads chosen, and when the preview on screen was last updated, so a reading made
// after it is never published unseen.
export function applyBody({ all = false, loadIds = [], shownAt = '' } = {}) {
  return all ? { all: true, shownAt } : { loadIds: loadIds.slice(), shownAt }
}
