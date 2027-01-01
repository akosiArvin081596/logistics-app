// The customer all-trucks tracking page's words (FleetTrackView.vue): each
// truck's map label, the one plain line saying where it is in its trip, and the
// second table's words for trucks without a load.
// Pure, so scripts/test-fleet-track-text.mjs can pin the wording.

// The email's word for a value it has not got. The page never shows it: it reads NOT_AVAILABLE.
export const PENDING_TEXT = 'Update to follow'
export const NOT_AVAILABLE = 'Not available'
// The server's own words for a truck with no place to show (lib/fleet-track-idle.js).
export const LOCATION_NOT_AVAILABLE = 'Location not available'
// Texts the server sends in place of a value: shown, but greyed like a pending cell.
export const PLACEHOLDER_TEXTS = new Set([PENDING_TEXT, NOT_AVAILABLE, 'Driver to follow', 'Hours not available', 'Pickup ETA to follow', 'After pickup', LOCATION_NOT_AVAILABLE])
export const MARKER_LABEL_MAX = 40

export function isPending(v) {
  return !v || PLACEHOLDER_TEXTS.has(v)
}

// A cell as the page prints it: a dash for nothing, "Not available" for the email's
// "Update to follow" (an older answer, or a value the server passed through).
export function cellText(v) {
  if (!v) return '—'
  return v === PENDING_TEXT ? NOT_AVAILABLE : v
}

// A value worth printing: trimmed text that isn't a placeholder, else ''.
function shown(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s && !isPending(s) ? s : ''
}

const cellOf = (row, key) => (row && row.cells && typeof row.cells === 'object' ? row.cells[key] : '')

// The driver's name only while the switch is on and the server sent a real one.
export function driverName(row, namesOn) {
  return namesOn ? shown(cellOf(row, 'driver')) : ''
}

export function placeText(row) {
  return shown(cellOf(row, 'location'))
}

export function clipLabel(s) {
  return s.length > MARKER_LABEL_MAX ? `${s.slice(0, MARKER_LABEL_MAX - 1)}…` : s
}

// With a name: "Name · Load 123456789", so each truck is known by its driver and
// its load (the city stays in the list and the panel). Without one:
// "Load 123456789 · City, ST".
export function markerLabel(row, namesOn) {
  const load = row && row.load ? `Load ${row.load}` : ''
  const name = driverName(row, namesOn)
  if (name && load) {
    // The load number is half the identifier, so a long name is clipped, never the number.
    const tail = ` · ${load}`
    const room = MARKER_LABEL_MAX - tail.length
    if (room < 2) return clipLabel(`${name}${tail}`)
    return `${name.length > room ? `${name.slice(0, room - 1)}…` : name}${tail}`
  }
  if (name) return clipLabel(name)
  const who = load || 'Truck'
  const place = placeText(row)
  return clipLabel(place ? `${who} · ${place}` : who)
}

// The Job Status values each class covers, as the dashboard writes them. The first is
// the words used when the server sends none of them (an older answer).
const CLASS_STATUSES = Object.freeze({
  not_started: Object.freeze(['Assigned', 'Dispatched']),
  pre_pickup: Object.freeze(['Heading to Shipper']),
  at_pickup: Object.freeze(['At Shipper', 'Loading']),
  in_transit: Object.freeze(['In Transit']),
})
export const JOB_STATUSES = Object.freeze(['Dispatched', 'Assigned', 'Heading to Shipper', 'At Shipper', 'Loading', 'In Transit'])

// Each status class: the word joining the status to the stop's place, the place, its
// appointment. Words claim nothing the status doesn't: before pickup the stop is the
// shipper ("for pickup in" for a load not yet started, which may be queued behind
// another); in transit, "to" the receiver, never "at" it.
const STOP_LINES = Object.freeze({
  not_started: ['for pickup in', 'origin', 'pickupAppointment'],
  pre_pickup: ['in', 'origin', 'pickupAppointment'],
  at_pickup: ['in', 'origin', null],
  in_transit: ['to', 'destination', 'deliveryAppointment'],
})

// The row's Job Status when it is one its class covers, else the class's own words.
export function jobStatusText(row) {
  const r = row && typeof row === 'object' ? row : {}
  const cls = typeof r.statusClass === 'string' ? r.statusClass : ''
  if (!Object.prototype.hasOwnProperty.call(CLASS_STATUSES, cls)) return ''
  const sent = r.cells && typeof r.cells.status === 'string' ? r.cells.status.trim() : ''
  return CLASS_STATUSES[cls].includes(sent) ? sent : CLASS_STATUSES[cls][0]
}

// The digest's fixed note on a multi-stop load (lib/eta-digest.js); the runner pins both sides.
export const MULTI_STOP_NOTE = 'Multi-stop: ETA to final stop'

export function isMultiStop(row) {
  const notes = row && typeof row.notes === 'string' ? row.notes : ''
  return notes.split(';').some((n) => n.trim() === MULTI_STOP_NOTE)
}

// "In Transit to Exampleville, TX · appt Dec 5, 8:00 AM CST", "Heading to Shipper in
// Sampleton, OH · appt Dec 4, 2:00 PM EST", "Dispatched for pickup in Sampleton, OH".
// A missing part is left out, so with neither the line is the Job Status alone. A
// multi-stop load's delivery appointment may be an earlier stop's, so its line names
// none. Unknown class: ''.
export function stopLine(row) {
  const r = row && typeof row === 'object' ? row : {}
  const status = jobStatusText(r)
  if (!status) return ''
  const [joiner, placeKey, apptKey] = STOP_LINES[r.statusClass]
  const multi = r.statusClass === 'in_transit' && isMultiStop(r)
  const place = shown(r[placeKey])
  const appt = apptKey && !multi ? shown(r[apptKey]) : ''
  const text = `${status}${place ? ` ${joiner} ${place}` : ''}${appt ? ` · appt ${appt}` : ''}`
  return multi ? `${text} (multi-stop)` : text
}

// -- Trucks without a load: the second table. The server sends it only while its
// switch is on; it holds city and state, never a point, so no truck goes on the map.
export const IDLE_TITLE = 'Trucks without a load'
export const IDLE_EMPTY = 'No trucks without a load right now.'
export const IDLE_UNAVAILABLE = "The list of trucks without a load isn't available right now."

// Names off: Unit, Location. Names on: Driver, Location, Hours of service. The
// customer sees where a truck is, never how long ago that place was seen.
export function idleColumns(namesOn) {
  return namesOn
    ? [{ key: 'driver', label: 'Driver' }, { key: 'location', label: 'Location' }, { key: 'hos', label: 'Hours of service' }]
    : [{ key: 'unit', label: 'Unit' }, { key: 'location', label: 'Location' }]
}
