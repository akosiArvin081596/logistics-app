// The customer all-trucks tracking page's words (FleetTrackView.vue): each
// truck's map label, the one plain line saying where it is in its trip, and the
// second table's words for trucks without a load.
// Pure, so scripts/test-fleet-track-text.mjs can pin the wording.

export const PENDING_TEXT = 'Update to follow'
// The server's own words for an idle truck with no place to show (lib/fleet-track-idle.js).
export const LOCATION_NOT_AVAILABLE = 'Location not available'
// Texts the server sends in place of a value: shown, but greyed like a pending cell.
export const PLACEHOLDER_TEXTS = new Set([PENDING_TEXT, 'Driver to follow', 'Hours not available', 'Pickup ETA to follow', LOCATION_NOT_AVAILABLE])
export const MARKER_LABEL_MAX = 40

export function isPending(v) {
  return !v || PLACEHOLDER_TEXTS.has(v)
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

// Each status class: the words before the colon (and, where they differ, the words
// when no place follows), the stop's place, its appointment. A load not yet started
// may be queued behind another, so its words claim no movement.
const STOP_LINES = Object.freeze({
  not_started: ['Pickup', 'Pickup', 'origin', 'pickupAppointment'],
  pre_pickup: ['Heading to pickup', 'Heading to pickup', 'origin', 'pickupAppointment'],
  at_pickup: ['At pickup', 'At pickup', 'origin', null],
  in_transit: ['Dropping off at', 'Dropping off', 'destination', 'deliveryAppointment'],
})

// The digest's fixed note on a multi-stop load (lib/eta-digest.js); the runner pins both sides.
export const MULTI_STOP_NOTE = 'Multi-stop: ETA to final stop'

export function isMultiStop(row) {
  const notes = row && typeof row.notes === 'string' ? row.notes : ''
  return notes.split(';').some((n) => n.trim() === MULTI_STOP_NOTE)
}

// "Heading to pickup: Sampleton, OH · appt Dec 4, 2:00 PM EST". A missing part is
// left out; with no place, "Dropping off at" loses its "at". A multi-stop load's
// delivery appointment may be an earlier stop's, so its line names none. Unknown class: ''.
export function stopLine(row) {
  const r = row && typeof row === 'object' ? row : {}
  const cls = typeof r.statusClass === 'string' ? r.statusClass : ''
  if (!Object.prototype.hasOwnProperty.call(STOP_LINES, cls)) return ''
  const [lead, leadWithoutPlace, placeKey, apptKey] = STOP_LINES[cls]
  const multi = cls === 'in_transit' && isMultiStop(r)
  const place = shown(r[placeKey])
  const appt = apptKey && !multi ? shown(r[apptKey]) : ''
  const words = place ? lead : leadWithoutPlace
  const parts = [place, appt ? `appt ${appt}` : ''].filter(Boolean)
  const text = parts.length ? `${words}: ${parts.join(' · ')}` : words
  return multi ? `${text} (multi-stop)` : text
}

// -- Trucks without a load: the second table. The server sends it only while its
// switch is on; it holds city and state, never a point, so no truck goes on the map.
export const IDLE_TITLE = 'Trucks without a load'
export const IDLE_EMPTY = 'No trucks without a load right now.'
export const IDLE_UNAVAILABLE = "The list of trucks without a load isn't available right now."

// Names off: Unit, Location, Last seen. Names on: Driver, Location, Last seen, Hours of service.
export function idleColumns(namesOn) {
  return namesOn
    ? [{ key: 'driver', label: 'Driver' }, { key: 'location', label: 'Location' }, { key: 'lastSeen', label: 'Last seen' }, { key: 'hos', label: 'Hours of service' }]
    : [{ key: 'unit', label: 'Unit' }, { key: 'location', label: 'Location' }, { key: 'lastSeen', label: 'Last seen' }]
}

// The place's age as served, in whole hours: "under 1 h ago", "3 h ago"; nothing
// when no place is shown.
export function lastSeenText(hours) {
  if (!Number.isInteger(hours) || hours < 0) return ''
  return hours < 1 ? 'under 1 h ago' : `${hours} h ago`
}
