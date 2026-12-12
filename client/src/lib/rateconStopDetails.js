// Every rate-con detail, per stop: what the review, dispatch's load details, the driver's load page and
// the switch on Data issues show. Display only: the server decides who sees what
// (lib/ratecon-stop-details-runtime.js) and answers 404 while the switch is off; nothing here adds,
// drops or rewrites a value it was sent. Runner: scripts/test-ratecon-stop-details-client.mjs.

export const SETTINGS_URL = '/api/admin/ratecon-stop-details/settings'
export const CHANGED_EVENT = 'ratecon-stop-details:changed'
export const SWITCH_TITLE = 'Every rate-con detail, per stop'
export const SWITCH_BLURB = 'For rate cons dropped on the dashboard: a second reading of the rate con adds every other pickup, delivery, appointment and reference number to Pickup Info and Drop-off Info, after the numbers they hold today, and each stop\'s commodity lines, weights, pallets, instructions and the customer requirements are kept with the load. For new loads from emailed rate cons, the same details are read from the Rate Confirmations folder every 5 minutes and kept with the load (their sheet cells are not changed). Dispatch sees them in the load\'s details and the driver on his load page, gear rules first. Loads already in progress are read only through the re-read below.'
export const DENY_LIST_TEXT = "The carrier-number deny list isn't loaded on this server, so this can't go on."
export const NEVER_CHANGED = 'Never changed (off)'

export const SECTION_TITLE = 'From the rate con'
export const GEAR_TITLE = 'Required gear and safety'
export const ISSUES_TITLE = 'Shipment issues (dispatch only)'
export const REQUIREMENTS_TITLE = 'Customer requirements'
export const EQUIPMENT_LABEL = 'Equipment'
export const LOADING_TEXT = 'Loading the rate-con details…'
export const ERROR_TEXT = "The rate-con details couldn't be loaded."
export const REVIEW_NOTE = 'Read from the rate con. Shown to check before creating; these lines are kept with the load as read.'

// The review's number fields when the stop details were read, in the order the review shows them: the
// two read with the 24 fields (today's Pickup Info), then the numbers the stop details add to the cells.
export const NUMBER_FIELDS = Object.freeze([
  { key: 'P/U Reference Number', label: 'P/U Reference #' },
  { key: 'More Pickup #', label: 'More pickup #s' },
  { key: 'Pickup Appointment #', label: 'Pickup appointment #s' },
  { key: 'Pickup Ref #', label: 'Pickup ref #s' },
  { key: 'Delivery Reference Number', label: 'Delivery Reference #' },
  { key: 'More Delivery #', label: 'More delivery #s' },
  { key: 'Delivery Appointment #', label: 'Delivery appointment #s' },
  { key: 'Delivery Ref #', label: 'Delivery ref #s' },
])
// The six that exist only in a review whose stop details were read (lib/ratecon-stop-details.js LIST_FIELDS).
export const LIST_FIELD_KEYS = Object.freeze(['More Pickup #', 'Pickup Appointment #', 'Pickup Ref #', 'More Delivery #', 'Delivery Appointment #', 'Delivery Ref #'])

export const LINE_LABELS = Object.freeze({
  commodity: 'Commodity', weight: 'Est. weight', units: 'Units', count: 'Count', pallets: 'Pallets', temp: 'Temp', ref: 'Ref #',
})
const LINE_KEYS = Object.keys(LINE_LABELS)

export function staffUrl(loadId) {
  return `/api/loads/${encodeURIComponent(String(loadId ?? ''))}/stop-details`
}
export function driverUrl(loadId) {
  return `/api/driver/loads/${encodeURIComponent(String(loadId ?? ''))}/stop-details`
}

// Whether a review's fields came from a reading made with the switch on.
export function hasListFields(fields) {
  return !!fields && typeof fields === 'object' && LIST_FIELD_KEYS.some((k) => Object.prototype.hasOwnProperty.call(fields, k))
}

const text = (v) => (typeof v === 'string' ? v : '')
const list = (v) => (Array.isArray(v) ? v : [])
const strings = (v) => list(v).filter((x) => typeof x === 'string' && x)
const lineItems = (v) => list(v)
  .map((x) => (typeof x === 'string' ? { text: x, gear: false } : x && typeof x === 'object' ? { text: text(x.text), gear: x.gear === true } : null))
  .filter((x) => x && x.text)

// The server's answer as the screens show it, every list present and every value text.
export function readView(answer) {
  const a = answer && typeof answer === 'object' ? answer : {}
  const stops = list(a.stops).filter((s) => s && typeof s === 'object').map((s, i) => {
    const n = s.numbers && typeof s.numbers === 'object' ? s.numbers : {}
    return {
      seq: Number.isInteger(s.seq) && s.seq > 0 ? s.seq : i + 1,
      kind: s.kind === 'delivery' ? 'delivery' : 'pickup',
      name: text(s.name),
      address: text(s.address),
      stopType: text(s.stopType),
      windows: list(s.windows).filter((w) => w && typeof w === 'object' && text(w.value)).map((w) => ({ label: text(w.label) || 'Date/Time', value: text(w.value) })),
      numbers: { stop: strings(n.stop), appointment: strings(n.appointment), reference: strings(n.reference) },
      lines: list(s.lines).filter((l) => l && typeof l === 'object').map((l) => Object.fromEntries(LINE_KEYS.map((k) => [k, text(l[k])]))).filter((l) => LINE_KEYS.some((k) => l[k])),
      instructions: lineItems(s.instructions),
    }
  })
  return {
    equipment: text(a.equipment),
    stops,
    // One text, line breaks kept: shown whole, as plain text (never as HTML).
    customerRequirements: text(a.customerRequirements),
    shipmentIssues: strings(a.shipmentIssues),
    gear: list(a.gear).filter((g) => g && typeof g === 'object' && text(g.text)).map((g) => ({ text: text(g.text), where: text(g.where) })),
    withheld: Number.isInteger(a.withheld) && a.withheld > 0 ? a.withheld : 0,
    footnote: text(a.footnote),
    createdAt: text(a.createdAt),
  }
}

// "Read from the rate con on <date>" for a kept record (the page hands in how an instant is shown); ""
// for a review, which has no record yet.
export function readOnText(view, when = (v) => v) {
  const at = view && view.createdAt ? when(view.createdAt) : ''
  return at ? `Read from the rate con on ${at}` : ''
}

export function isEmptyView(view) {
  return !view || (!view.equipment && !view.stops.length && !view.customerRequirements && !view.shipmentIssues.length)
}

export function stopTitle(stop) {
  const kind = stop.kind === 'delivery' ? 'Delivery' : 'Pickup'
  return `Stop ${stop.seq} · ${kind}${stop.name ? ` · ${stop.name}` : ''}`
}

// One row per number kind that has any, labelled for the stop's kind.
export function numberRows(stop) {
  const rows = []
  const n = stop.numbers
  if (n.stop.length) rows.push({ key: 'stop', label: stop.kind === 'delivery' ? 'Delivery #' : 'Pickup #', values: n.stop })
  if (n.appointment.length) rows.push({ key: 'appointment', label: 'Appointment #', values: n.appointment })
  if (n.reference.length) rows.push({ key: 'reference', label: 'Ref #', values: n.reference })
  return rows
}

// A commodity line as "Label: value" parts, in the table's order.
export function lineParts(line) {
  return LINE_KEYS.filter((k) => line[k]).map((k) => ({ key: k, label: LINE_LABELS[k], value: line[k] }))
}

export function withheldText(n) {
  if (!n) return ''
  return `${n} line${n === 1 ? '' : 's'} from the rate con ${n === 1 ? "isn't" : "aren't"} shown here. Ask dispatch if you need ${n === 1 ? 'it' : 'them'}.`
}

// The switch's answer as the panel keeps it.
export function readSettings(answer) {
  const t = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    enabled: Boolean(answer && answer.enabled === true),
    effective: Boolean(answer && answer.effective === true),
    denyListLoaded: Boolean(answer && answer.denyListLoaded === true),
    updatedAt: t(answer && answer.updatedAt),
    updatedBy: t(answer && answer.updatedBy),
  }
}

export function lastChangedText(answer, { label = (v) => v, when = (v) => v } = {}) {
  const s = readSettings(answer)
  if (!s.updatedAt && !s.updatedBy) return s.enabled ? 'Last change not recorded' : NEVER_CHANGED
  return `Last changed${s.updatedBy ? ` by ${label(s.updatedBy)}` : ''}${s.updatedAt ? ` on ${when(s.updatedAt)}` : ''}`
}
