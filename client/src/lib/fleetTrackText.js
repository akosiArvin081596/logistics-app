// The customer all-trucks tracking page's words (FleetTrackView.vue): each
// truck's map label and the one plain line saying where it is in its trip.
// Pure, so scripts/test-fleet-track-text.mjs can pin the wording.

export const PENDING_TEXT = 'Update to follow'
// Texts the server sends in place of a value: shown, but greyed like a pending cell.
export const PLACEHOLDER_TEXTS = new Set([PENDING_TEXT, 'Driver to follow', 'Hours not available', 'Pickup ETA to follow'])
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
  if (name) return clipLabel(load ? `${name} · ${load}` : name)
  const who = load || 'Truck'
  const place = placeText(row)
  return clipLabel(place ? `${who} · ${place}` : who)
}

// Each status class: the words before the colon (and, where they differ, the words
// when no place follows), the stop's place, its appointment.
const STOP_LINES = Object.freeze({
  not_started: ['Heading to pickup', 'Heading to pickup', 'origin', 'pickupAppointment'],
  pre_pickup: ['Heading to pickup', 'Heading to pickup', 'origin', 'pickupAppointment'],
  at_pickup: ['At pickup', 'At pickup', 'origin', null],
  in_transit: ['Dropping off at', 'Dropping off', 'destination', 'deliveryAppointment'],
})

// "Heading to pickup: Sampleton, OH · appt Dec 4, 2:00 PM EST". A missing part is
// left out; with no place, "Dropping off at" loses its "at". An unknown class: ''.
export function stopLine(row) {
  const r = row && typeof row === 'object' ? row : {}
  const cls = typeof r.statusClass === 'string' ? r.statusClass : ''
  if (!Object.prototype.hasOwnProperty.call(STOP_LINES, cls)) return ''
  const [lead, leadWithoutPlace, placeKey, apptKey] = STOP_LINES[cls]
  const place = shown(r[placeKey])
  const appt = apptKey ? shown(r[apptKey]) : ''
  const words = place ? lead : leadWithoutPlace
  const parts = [place, appt ? `appt ${appt}` : ''].filter(Boolean)
  return parts.length ? `${words}: ${parts.join(' · ')}` : words
}
