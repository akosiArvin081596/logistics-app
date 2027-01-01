// The customer all-trucks page's map (FleetTrackView.vue), drawn as dispatch's map draws
// its trucks (components/dashboard/TrackingMap.vue, composables/useGoogleMaps.js
// createTruckArrow()): each truck at its live position, an arrow along its line while
// it moves and the parked mark while it is stopped, its line to its next stop, and its
// ETA on its label, all refreshed with the page. Every line is one the page's answer
// already holds, so the map asks for nothing more. Pure, so
// scripts/test-fleet-track-map.mjs pins it.

import { isPending } from './fleetTrackText.js'
import { haversineMeters, toRad } from '../utils/routeProgress.js'

// Each status's line on the overview: the truck to the receiver (In Transit) or to the
// shipper (Heading to Shipper), or, at the shipper, the haul to the receiver. A load not
// started draws none until its panel is open: its truck may still be on another load.
export const OVERVIEW_LEGS = Object.freeze({ in_transit: 'to_receiver', pre_pickup: 'to_shipper', at_pickup: 'loaded' })
// The lines that start at the truck's own fix.
const TRUCK_LEGS = new Set(['to_receiver', 'to_shipper'])

// The row's line on the overview, or null: only for a truck the map shows.
export function overviewLeg(row) {
  const r = row && typeof row === 'object' ? row : {}
  const want = Object.prototype.hasOwnProperty.call(OVERVIEW_LEGS, r.statusClass) ? OVERVIEW_LEGS[r.statusClass] : null
  if (!want || !r.position || !Array.isArray(r.route)) return null
  return r.route.find((l) => l && l.leg === want && Array.isArray(l.points) && l.points.length >= 2) || null
}

// The marker's ETA line, from the row's ETA cell: its first part (a pickup ETA keeps its
// words; "delivery ETA: After pickup" goes), "ETA " before a bare clock time, nothing for
// a placeholder. Never a time the cell doesn't hold.
export const MARKER_ETA_MAX = 44
const CLOCK_RE = /^(?:Today|Tomorrow|[A-Z][a-z]{2} \d{1,2}),/
export function markerEta(row) {
  const raw = row && row.cells && typeof row.cells.eta === 'string' ? row.cells.eta.trim() : ''
  const first = raw.split(';')[0].trim()
  if (!first || isPending(raw) || isPending(first)) return ''
  const text = CLOCK_RE.test(first) ? `ETA ${first}` : first
  return text.length > MARKER_ETA_MAX ? `${text.slice(0, MARKER_ETA_MAX - 1)}…` : text
}

// Degrees clockwise from north, from one point to another ({ lat, lng }).
export function bearingDeg(from, to) {
  const y = Math.sin(toRad(to.lng - from.lng)) * Math.cos(toRad(to.lat))
  const x = Math.cos(toRad(from.lat)) * Math.sin(toRad(to.lat)) - Math.sin(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.cos(toRad(to.lng - from.lng))
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

// Where a moving truck faces: along its own line's first stretch (that line starts at its
// fix), to the first point HEADING_SPAN_M on. null with no such line.
export const HEADING_SPAN_M = 50
export function headingOf(row) {
  const leg = overviewLeg(row)
  if (!leg || !TRUCK_LEGS.has(leg.leg)) return null
  const from = leg.points[0]
  const to = leg.points.find((p) => haversineMeters(from, p) >= HEADING_SPAN_M)
  return to ? bearingDeg(from, to) : null
}

// Dispatch's mark for a truck the map shows: { kind: 'parked' } stopped, { kind: 'arrow',
// heading } moving along a line, else { kind: 'dot' } (no heading to point). null with no position.
export function truckMark(row) {
  if (!row || !row.position) return null
  if (row.movement === 'stopped') return { kind: 'parked' }
  const heading = row.movement === 'moving' ? headingOf(row) : null
  return heading === null ? { kind: 'dot' } : { kind: 'arrow', heading }
}
