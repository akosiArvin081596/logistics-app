#!/usr/bin/env node
// The customer all-trucks tracking page's words (client/src/lib/fleetTrackText.js,
// used by client/src/views/FleetTrackView.vue).
//
//   §1 the map label: with the names switch on and a real name, "Name · Load n"
//      (no city); no load, the name alone; switch off, or a placeholder name,
//      "Load n · City, ST", "Truck" or "Truck · City, ST" as before
//   §2 the label's 40-character cap and its "…"
//   §3 the stop line for each status class; a missing place or appointment is
//      left out, with neither only the words before the colon; an unknown
//      class gives no line
//   §4 the view: it takes its words from the helper, the list's status cell and
//      the panel's first fact show the stop line, and the map label doesn't
//   §5 trucks without a load: the section's words, its columns with names off
//      and on, "Last seen" in whole hours, "Location not available" greyed as
//      the server's own placeholder
//   §6 the view's second table: shown only when the answer has idleTrucks,
//      known fields only, no point kept, never on the map, no click panel
//   §7 the Super Admin screen (CustomerTrackLinksView.vue): the day-off
//      sentence names its condition, and a note shows while the server's
//      dayOffRuleActive is false
//
// Made-up names, places and loads only. No DOM, no server. Files under test come
// from LOGISX_ROOT (default: this checkout).
//   node scripts/test-fleet-track-text.mjs
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = process.env.LOGISX_ROOT || HERE

let pass = 0
const failures = []
function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass++; return }
  failures.push(`${name} — expected ${e}, got ${a}`)
  console.log(`  FAIL  ${name} — expected ${e}, got ${a}`)
}
const section = (s) => console.log(s)

let lib = null
try {
  lib = await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'lib', 'fleetTrackText.js')).href)
} catch {
  lib = null
}
eq('§0 client/src/lib/fleetTrackText.js loads', !!lib, true)
const L = lib || {}
const call = (name, ...args) => (typeof L[name] === 'function' ? L[name](...args) : undefined)

const LOAD = '100000001'
const truck = ({ load = LOAD, driver = 'Sam Sample', location = 'Sampleton, OH', ...rest } = {}) => ({
  load,
  cells: { load, driver, location, status: 'Assigned' },
  ...rest,
})
const label = (row, namesOn) => call('markerLabel', row, namesOn)

section('§1 the map label')
eq('§1 names on, a real name: "Name · Load n", no city', label(truck(), true), 'Sam Sample · Load 100000001')
eq('§1 names on, the name trimmed', label(truck({ driver: '  Avery Example ' }), true), 'Avery Example · Load 100000001')
eq('§1 names on, no load number: the name alone', label(truck({ load: '' }), true), 'Sam Sample')
eq('§1 names on, no load and no place: the name alone', label(truck({ load: '', location: '' }), true), 'Sam Sample')
eq('§1 names off: "Load n · City, ST", as before', label(truck(), false), 'Load 100000001 · Sampleton, OH')
eq('§1 names on, a refused name ("Driver to follow"): as switch off', label(truck({ driver: 'Driver to follow' }), true), 'Load 100000001 · Sampleton, OH')
eq('§1 names on, a blank name: as switch off', label(truck({ driver: '   ' }), true), 'Load 100000001 · Sampleton, OH')
eq('§1 names on, the pending text as a name: as switch off', label(truck({ driver: 'Update to follow' }), true), 'Load 100000001 · Sampleton, OH')
eq('§1 names off, no place: the load alone', label(truck({ location: 'Update to follow' }), false), 'Load 100000001')
eq('§1 names off, no load: "Truck · City, ST"', label(truck({ load: '' }), false), 'Truck · Sampleton, OH')
eq('§1 names off, no load and no place: "Truck"', label(truck({ load: '', location: '' }), false), 'Truck')
eq('§1 a row with no cells: "Truck"', label({ load: '' }, true), 'Truck')
eq('§1 the panel and button name: the driver while names are on, else nothing',
  [call('driverName', truck(), true), call('driverName', truck(), false), call('driverName', truck({ driver: 'Driver to follow' }), true)],
  ['Sam Sample', '', ''])

section('§2 the 40-character cap')
const max = L.MARKER_LABEL_MAX
eq('§2 the cap is 40', max, 40)
const longName = 'Maximiliana Sampleton-Exampleworth'
const clipped = label(truck({ driver: longName }), true)
const tail = ` · Load ${LOAD}`
eq('§2 a long name and its load: the name is clipped with "…", the load number stays whole, 40 in all', [clipped, clipped && clipped.length],
  [`${longName.slice(0, 40 - tail.length - 1)}…${tail}`, 40])
const exact = 'Abcdefghijklmnop Qrstuv'
const exactLabel = `${exact} · Load ${LOAD}`
eq('§2 (check) a label of exactly 40 characters', exactLabel.length, 40)
eq('§2 exactly 40: not clipped', label(truck({ driver: exact }), true), exactLabel)
eq('§2 one over: the name loses a letter, not the load', label(truck({ driver: `${exact}w` }), true), `${`${exact}w`.slice(0, 40 - tail.length - 1)}…${tail}`)
eq('§2 a long name keeps the whole load number', [label(truck({ driver: longName }), true).endsWith(tail)], [true])
const longPlace = 'Lower Sampleton-on-the-Example Bayou, LA'
const offClipped = label(truck({ location: longPlace }), false)
eq('§2 names off, a long place: clipped to 40 with "…"', [offClipped, offClipped && offClipped.length],
  [`${`Load ${LOAD} · ${longPlace}`.slice(0, 39)}…`, 40])

section('§3 the stop line')
const full = {
  origin: 'Sampleton, OH',
  destination: 'Exampleville, TX',
  pickupAppointment: 'Dec 4, 2:00 PM EST',
  deliveryAppointment: 'Dec 5, 8:00 AM CST - 2:00 PM CST',
}
// The server's own status text, as the digest words it, rides along unused.
const statusOf = (cls) => (cls === 'in_transit' ? 'In Transit' : 'Assigned')
const line = (statusClass, over = {}) => {
  const row = truck()
  row.cells.status = statusOf(statusClass)
  return call('stopLine', { ...row, ...full, statusClass, ...over })
}
eq('§3 not_started (may be queued behind another load): neutral words, no movement claimed', line('not_started'), 'Pickup: Sampleton, OH · appt Dec 4, 2:00 PM EST')
eq('§3 pre_pickup: heading to pickup, its place and appointment', line('pre_pickup'), 'Heading to pickup: Sampleton, OH · appt Dec 4, 2:00 PM EST')
eq('§3 at_pickup: at pickup and its place, no appointment', line('at_pickup'), 'At pickup: Sampleton, OH')
eq('§3 in_transit: dropping off, the drop-off place and appointment', line('in_transit'), 'Dropping off at: Exampleville, TX · appt Dec 5, 8:00 AM CST - 2:00 PM CST')
eq('§3 no pickup place: the appointment alone', line('pre_pickup', { origin: null }), 'Heading to pickup: appt Dec 4, 2:00 PM EST')
eq('§3 no pickup appointment: the place alone', line('not_started', { pickupAppointment: null }), 'Pickup: Sampleton, OH')
eq('§3 neither: the words before the colon', line('pre_pickup', { origin: null, pickupAppointment: '' }), 'Heading to pickup')
eq('§3 at pickup, no place', line('at_pickup', { origin: null }), 'At pickup')
eq('§3 in transit, no drop-off appointment', line('in_transit', { deliveryAppointment: null }), 'Dropping off at: Exampleville, TX')
eq('§3 in transit, no drop-off place: "at" is dropped', line('in_transit', { destination: null }), 'Dropping off: appt Dec 5, 8:00 AM CST - 2:00 PM CST')
eq('§3 in transit, neither', line('in_transit', { destination: null, deliveryAppointment: null }), 'Dropping off')
eq('§3 a placeholder is never written into the line', line('in_transit', { destination: 'Update to follow', deliveryAppointment: '  ' }), 'Dropping off')
eq('§3 "Not available" never appears', [line('pre_pickup', { origin: null, pickupAppointment: null }), line('in_transit', { destination: null })].some((s) => /not available/i.test(String(s))), false)
eq('§3 the line is the same with names on or off (no name in it)', /Sam Sample/.test(String(line('in_transit'))), false)
const MULTI = 'Behind appointment; Multi-stop: ETA to final stop'
eq('§3 multi-stop in transit: the final destination, no appointment (it may be an earlier stop\'s)', line('in_transit', { notes: MULTI }), 'Dropping off at: Exampleville, TX (multi-stop)')
eq('§3 multi-stop in transit, no destination', line('in_transit', { notes: MULTI, destination: null }), 'Dropping off (multi-stop)')
eq('§3 single-stop in transit (other notes only): unchanged, with its appointment', line('in_transit', { notes: 'Behind appointment' }), 'Dropping off at: Exampleville, TX · appt Dec 5, 8:00 AM CST - 2:00 PM CST')
eq('§3 multi-stop before pickup: the pickup line is unchanged', line('pre_pickup', { notes: MULTI }), 'Heading to pickup: Sampleton, OH · appt Dec 4, 2:00 PM EST')
eq('§3 a note that only mentions multi-stop is not the digest\'s note', line('in_transit', { notes: 'Multi-stop maybe' }), 'Dropping off at: Exampleville, TX · appt Dec 5, 8:00 AM CST - 2:00 PM CST')
{
  let digest = ''
  try { digest = fs.readFileSync(path.join(ROOT, 'lib', 'eta-digest.js'), 'utf8') } catch { digest = '' }
  eq('§3 the multi-stop note is the digest\'s own fixed text (lib/eta-digest.js)', typeof L.MULTI_STOP_NOTE === 'string' && digest.includes(`notes.push(${JSON.stringify(L.MULTI_STOP_NOTE)})`), true)
}
eq('§3 an unknown, empty or inherited class: no line',
  [line('delivered'), line(''), line(undefined), line('constructor'), line('__proto__'), call('stopLine', null)],
  ['', '', '', '', '', ''])

section('§4 the view')
let view = ''
try { view = fs.readFileSync(path.join(ROOT, 'client', 'src', 'views', 'FleetTrackView.vue'), 'utf8') } catch { view = '' }
eq('§4 client/src/views/FleetTrackView.vue reads', view.length > 0, true)
eq('§4 the view imports its words from the helper', /from '\.\.\/lib\/fleetTrackText'/.test(view), true)
eq('§4 ...and keeps no copy of the label cap', /MARKER_LABEL_MAX\s*=/.test(view), false)
const statusCell = /v-else-if="col\.key === 'status'">\s*<span[^>]*>\{\{\s*statusText\(row\)\s*\}\}<\/span>/.test(view)
eq('§4 the list\'s status cell shows the stop line (statusText), chip colour kept', statusCell && /statusChip\(row\.statusClass\)/.test(view), true)
const dl = view.indexOf('<dl class="fleet-detail">')
const firstDt = dl >= 0 ? view.slice(dl).match(/<dt>([^<]*)<\/dt>/) : null
eq('§4 the panel\'s first fact is the status', firstDt && firstDt[1], 'Status')
eq('§4 ...and it shows the stop line', dl >= 0 && /<dt>Status<\/dt>\s*<dd>\s*<span[^>]*>\{\{\s*statusText\(selected\)\s*\}\}<\/span>/.test(view.slice(dl)), true)
const pin = view.match(/function truckPin\([^)]*\)\s*\{[\s\S]*?\n\}/)
eq('§4 the map label carries no stop line', !!pin && /markerLabel\(row\)/.test(pin[0]) && !/stopLine|statusText/.test(pin[0]), true)

section('§5 trucks without a load: the words')
eq('§5 the section\'s title, empty and unavailable words', [L.IDLE_TITLE, L.IDLE_EMPTY, L.IDLE_UNAVAILABLE],
  ['Trucks without a load', 'No trucks without a load right now.', "The list of trucks without a load isn't available right now."])
const labels = (namesOn) => (call('idleColumns', namesOn) || []).map((c) => `${c.key}:${c.label}`)
eq('§5 names off: Unit, Location, Last seen', labels(false), ['unit:Unit', 'location:Location', 'lastSeen:Last seen'])
eq('§5 names on: Driver, Location, Last seen, Hours of service (no unit)', labels(true), ['driver:Driver', 'location:Location', 'lastSeen:Last seen', 'hos:Hours of service'])
eq('§5 last seen: under an hour, whole hours, 72 hours',
  [call('lastSeenText', 0), call('lastSeenText', 1), call('lastSeenText', 5), call('lastSeenText', 72)],
  ['under 1 h ago', '1 h ago', '5 h ago', '72 h ago'])
eq('§5 last seen: nothing for no place, a fraction, a negative or a string',
  [call('lastSeenText', null), call('lastSeenText', undefined), call('lastSeenText', 1.5), call('lastSeenText', -1), call('lastSeenText', '3')],
  ['', '', '', '', ''])
{
  let idleLib = ''
  try { idleLib = fs.readFileSync(path.join(ROOT, 'lib', 'fleet-track-idle.js'), 'utf8') } catch { idleLib = '' }
  eq('§5 "Location not available" is the server\'s own word (lib/fleet-track-idle.js), greyed as a placeholder',
    [L.LOCATION_NOT_AVAILABLE, idleLib.includes(`const LOCATION_NOT_AVAILABLE = ${JSON.stringify(L.LOCATION_NOT_AVAILABLE)};`), call('isPending', 'Location not available')],
    ['Location not available', true, true])
}

section('§6 the view\'s second table')
const idleCard = view.indexOf('fleet-idle-card')
const idleBlock = idleCard >= 0 ? view.slice(view.lastIndexOf('<div', idleCard), view.indexOf('</table>', idleCard)) : ''
eq('§6 the card is shown only when the answer has the list', /<div v-if="idle" class="fleet-card fleet-list-card fleet-idle-card">/.test(view), true)
eq('§6 ...its words from the helper: title, unavailable, empty',
  [/\{\{ IDLE_TITLE \}\}/, /v-if="!idle\.available"[^>]*>\{\{ IDLE_UNAVAILABLE \}\}/, /v-else-if="!idle\.rows\.length"[^>]*>\{\{ IDLE_EMPTY \}\}/].map((re) => re.test(idleBlock)),
  [true, true, true])
eq('§6 ...its columns from idleColumns() by the names switch', /const idleCols = computed\(\(\) => idleColumns\(namesOn\.value\)\)/.test(view), true)
eq('§6 ...no click, no Details button, no marker', [/@click|openDetail|fleet-details-btn|fleet-row/.test(idleBlock)], [false])
const shapeIdleFn = view.match(/function shapeIdle\([^)]*\)\s*\{[\s\S]*?\n\}/)
const idleKeys = shapeIdleFn ? [...shapeIdleFn[0].matchAll(/^\s{4}(\w+):/gm)].map((m) => m[1]) : []
eq('§6 an idle row keeps only its key, unit, driver, location, last seen and hours: no point', idleKeys, ['key', 'unit', 'driver', 'location', 'lastSeenHours', 'hos'])
const idleHosFn = view.match(/function shapeIdleHos\([^)]*\)\s*\{[\s\S]*?\n\}/)
eq('§6 ...its hours the clocks only (no duty status, no driving flag)', !!idleHosFn && !/dutyStatus|driving/.test(idleHosFn[0]), true)
const markersFn = view.match(/function renderMarkers\(\)\s*\{[\s\S]*?\n\}/)
eq('§6 the map draws the load rows only', !!markersFn && /rows\.value\.forEach/.test(markersFn[0]) && !/idle/.test(markersFn[0]), true)

section('§7 the Super Admin screen: the day-off sentence holds only while driver availability is on')
let admin = ''
try { admin = fs.readFileSync(path.join(ROOT, 'client', 'src', 'views', 'CustomerTrackLinksView.vue'), 'utf8') } catch { admin = '' }
const flat = admin.replace(/\s+/g, ' ')
eq('§7 client/src/views/CustomerTrackLinksView.vue reads', admin.length > 0, true)
eq('§7 the help text names the condition beside the day-off rule',
  flat.includes("A truck in the shop, out of service, retired, an owner-operator's, or whose driver is off today (while driver availability is on) is not listed."), true)
eq('§7 ...and never states the rule without it', /whose driver is off today is not listed/.test(flat), false)
eq('§7 the switch\'s help gives a truck without a load its city and state, and no age',
  [flat.includes("each with its city and state (a place up to 72 hours old). Never a map point or a street."), /hours ago|last seen/i.test(flat)], [true, false])
eq('§7 the state: a note shown while the server reports the rule not in force',
  flat.includes("<p v-if=\"!settings.dayOffRuleActive\" class=\"ctl-switch-meta\"> Driver availability is off on the server, so days off aren't read: a truck whose driver is off today can be listed. </p>"), true)
eq('§7 ...read from the settings answer as a boolean, default off',
  [/dayOffRuleActive: Boolean\(s && s\.dayOffRuleActive === true\)/.test(admin), /const settings = ref\(\{[^}]*dayOffRuleActive: false[^}]*\}\)/.test(admin)], [true, true])

console.log(`\ntest-fleet-track-text: ${pass} passed, ${failures.length} failed`)
if (failures.length) process.exit(1)
