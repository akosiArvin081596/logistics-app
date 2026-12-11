#!/usr/bin/env node
// The customer all-trucks page's live map (client/src/lib/fleetTrackMap.js, drawn by
// client/src/views/FleetTrackView.vue) and the load tracker's links
// (client/src/lib/loadTrackLink.js, read by TrackLoadView.vue and the dashboard).
//
//   §1 the marker's ETA line: the ETA cell's own words ("ETA Today, 5:45 PM CST",
//      "Stopped · 4h 15m drive left", "Pickup ETA ..." without its delivery part,
//      "7h 25m drive after loading"); nothing for a placeholder; its cap
//   §2 each truck's line to its next stop: In Transit to the receiver, Heading to
//      Shipper to the shipper, At Shipper the haul; none before a load starts or
//      for a truck the map doesn't show
//   §3 dispatch's truck mark: the parked mark while stopped, an arrow along the
//      truck's own line while moving (its heading from that line), a dot otherwise
//   §4 names on the map only with the switch on (the label), never off
//   §5 the links: the all-trucks page hands a load's own page its token only with
//      names on, as a "#f=" hand-off; a per-load "#<token>" and the hand-off told
//      apart after the #; the header; an issued path only
//   §6 the views: the map reuses dispatch's marks (no copy), draws every truck's
//      line from the answer's own legs, keeps each link's href bare; the load's own
//      page sends the token in its header, names no fix age, hands the map no fix
//      time; the dashboard copies a new link each time and offers the revoke;
//      neither page adds a second main landmark inside App.vue's
//
// Made-up loads and places only. No DOM, no server. Files under test come from
// LOGISX_ROOT (default: this checkout).
//   node scripts/test-fleet-track-map.mjs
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
const load = async (rel) => {
  try { return await import(pathToFileURL(path.join(ROOT, rel)).href) } catch { return null }
}
const read = (rel) => { try { return fs.readFileSync(path.join(ROOT, rel), 'utf8') } catch { return '' } }

const MAP = (await load('client/src/lib/fleetTrackMap.js')) || {}
const LINK = (await load('client/src/lib/loadTrackLink.js')) || {}
const TEXT = (await load('client/src/lib/fleetTrackText.js')) || {}
const call = (lib, name, ...args) => (typeof lib[name] === 'function' ? lib[name](...args) : undefined)
eq('§0 client/src/lib/fleetTrackMap.js and loadTrackLink.js load', [typeof MAP.markerEta, typeof LINK.linkFromHash], ['function', 'function'])

// A row as FleetTrackView.vue shapes it: decoded legs ({ lat, lng } points).
const EAST = [{ lat: 33.0, lng: -96.5 }, { lat: 33.0, lng: -96.4995 }, { lat: 33.0, lng: -96.49 }, { lat: 33.0, lng: -96.0 }]
const NORTH = [{ lat: 33.0, lng: -96.5 }, { lat: 33.01, lng: -96.5 }, { lat: 34.0, lng: -96.5 }]
const row = ({ statusClass = 'in_transit', eta = 'Today, 5:45 PM CST', movement = 'moving', position = { lat: 33.0, lng: -96.5 }, route = null, driver = 'Sam Sample' } = {}) => ({
  load: '100000001',
  statusClass,
  movement,
  position,
  cells: { load: '100000001', eta, driver, location: 'Sampleton, TX' },
  route: route || [
    { leg: statusClass === 'pre_pickup' ? 'to_shipper' : 'to_receiver', points: EAST },
    { leg: 'loaded', points: NORTH },
  ],
})

section('§1 the marker\'s ETA line')
const etaOf = (eta, cls) => call(MAP, 'markerEta', row({ eta, statusClass: cls }))
eq('§1 In Transit, moving: "ETA" before the cell\'s clock time', etaOf('Today, 5:45 PM CST'), 'ETA Today, 5:45 PM CST')
eq('§1 ...tomorrow and a later date the same', [etaOf('Tomorrow, 6:15 AM CST'), etaOf('Dec 7, 6:15 AM CST')], ['ETA Tomorrow, 6:15 AM CST', 'ETA Dec 7, 6:15 AM CST'])
eq('§1 a stopped truck: the drive left, no clock time', etaOf('Stopped · 4h 15m drive left'), 'Stopped · 4h 15m drive left')
eq('§1 Heading to Shipper: the pickup ETA, its delivery part dropped',
  [etaOf('Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup', 'pre_pickup'), etaOf('Stopped · 2h drive to pickup; delivery ETA: After pickup', 'pre_pickup')],
  ['Pickup ETA Today, 9:07 AM CST', 'Stopped · 2h drive to pickup'])
eq('§1 At Shipper: the drive after loading', etaOf('7h 25m drive after loading', 'at_pickup'), '7h 25m drive after loading')
eq('§1 a placeholder gives no line', ['Pickup ETA to follow', 'Not available', 'Update to follow', '', 'After pickup'].map((e) => etaOf(e)), ['', '', '', '', ''])
const long = etaOf('Stopped · 12h 59m drive to a very long named final stop somewhere far')
eq(`§1 capped at ${MAP.MARKER_ETA_MAX} characters with "…"`, [typeof long === 'string' && long.length === MAP.MARKER_ETA_MAX, typeof long === 'string' && long.endsWith('…')], [true, true])

section('§2 each truck\'s line to its next stop')
const legOf = (r) => { const l = call(MAP, 'overviewLeg', r); return l ? l.leg : l }
eq('§2 In Transit: the truck to the receiver; Heading to Shipper: the truck to the shipper; At Shipper: the haul',
  [legOf(row()), legOf(row({ statusClass: 'pre_pickup' })), legOf(row({ statusClass: 'at_pickup', route: [{ leg: 'loaded', points: NORTH }] }))],
  ['to_receiver', 'to_shipper', 'loaded'])
eq('§2 none for a load not started, a truck with no position, or a line the answer doesn\'t hold',
  [legOf(row({ statusClass: 'not_started', route: [{ leg: 'loaded', points: NORTH }] })), legOf(row({ position: null })), legOf(row({ route: [{ leg: 'loaded', points: NORTH }] }))],
  [null, null, null])
eq('§2 a line of one point is no line', legOf(row({ route: [{ leg: 'to_receiver', points: [EAST[0]] }] })), null)

section('§3 dispatch\'s truck mark')
const mark = (r) => call(MAP, 'truckMark', r)
const heading = (r) => { const m = mark(r); return m && m.kind === 'arrow' ? Math.round(m.heading) : null }
eq('§3 stopped: the parked mark', mark(row({ movement: 'stopped' })), { kind: 'parked' })
eq('§3 moving along its line east, then north: an arrow at 90° and 0°',
  [heading(row()), heading(row({ route: [{ leg: 'to_receiver', points: NORTH }] }))], [90, 0])
eq('§3 the heading skips the first points inside 50 m (GPS noise at the fix)', heading(row({ route: [{ leg: 'to_receiver', points: [EAST[0], { lat: 33.0002, lng: -96.5 }, ...EAST.slice(2)] }] })), 90)
eq('§3 moving with no line from the truck (At Shipper\'s haul starts at the shipper): a dot, never an arrow pointing nowhere',
  [mark(row({ statusClass: 'at_pickup', route: [{ leg: 'loaded', points: NORTH }] })), mark(row({ movement: null }))], [{ kind: 'dot' }, { kind: 'dot' }])
eq('§3 no position: no mark', mark(row({ position: null })), null)

section('§4 names on the map only with the switch on')
const label = (namesOn) => call(TEXT, 'markerLabel', row({ driver: 'Sam Sample' }), namesOn)
eq('§4 on: "Name · Load n"; off: the load and its town, never the name', [label(true), label(false)], ['Sam Sample · Load 100000001', 'Load 100000001 · Sampleton, TX'])

section('§5 the links')
const TOKEN = 'qa_made_up_fleet_track_token_'.padEnd(43, '0')
eq('§5 the all-trucks page\'s link to a load\'s own page: the token in its "#f=" hand-off with names on, else bare',
  [call(LINK, 'fleetTrackPageUrl', '/track/100000001', TOKEN, true), call(LINK, 'fleetTrackPageUrl', '/track/100000001', TOKEN, false),
    call(LINK, 'fleetTrackPageUrl', '/track/100000001', null, true), call(LINK, 'fleetTrackPageUrl', '/track/100000001', 'short', true)],
  [`/track/100000001#f=${TOKEN}`, '/track/100000001', '/track/100000001', '/track/100000001'])
eq('§5 the link after the #: a per-load "#<token>" kept, the all-trucks "#f=<token>" marked to clear; anything else none',
  [call(LINK, 'linkFromHash', `#${TOKEN}`), call(LINK, 'linkFromHash', `#f=${TOKEN}`), call(LINK, 'linkFromHash', `#${TOKEN}x`),
    call(LINK, 'linkFromHash', '#f=not-a-token'), call(LINK, 'linkFromHash', `#g=${TOKEN}`), call(LINK, 'linkFromHash', '')],
  [{ token: TOKEN, fromFleet: false }, { token: TOKEN, fromFleet: true }, null, null, null, null])
eq('§5 the header only with a token', [call(LINK, 'trackHeaders', TOKEN), call(LINK, 'trackHeaders', null)],
  [{ Accept: 'application/json', 'X-Fleet-Track-Token': TOKEN }, { Accept: 'application/json' }])
eq('§5 an issued path made absolute on this site; anything else refused',
  [call(LINK, 'trackLinkUrl', 'https://app.example.test', `/track/100000001#${TOKEN}`), call(LINK, 'trackLinkUrl', 'https://app.example.test', 'https://elsewhere.test/track/1#x'),
    call(LINK, 'trackLinkUrl', 'https://app.example.test', '/track/100000001'), call(LINK, 'trackLinkUrl', 'https://app.example.test', `/track/a b#${TOKEN}`)],
  [`https://app.example.test/track/100000001#${TOKEN}`, null, null, null])
eq('§5 the revoke\'s words', [call(LINK, 'revokedText', 0), call(LINK, 'revokedText', 1), call(LINK, 'revokedText', 3)],
  ['This load had no tracking links to revoke.', '1 tracking link revoked. Each now opens the page a load number opens.', '3 tracking links revoked. Each now opens the page a load number opens.'])
let posted = null
const api = { post: async (url, body) => { posted = [url, body]; return { path: `/track/100000001#${TOKEN}` } } }
const made = LINK.newTrackLink ? await LINK.newTrackLink(api, '#100000001', 'https://app.example.test') : null
eq('§5 "Copy tracking link" asks the server for a new link each time, the Load ID encoded',
  [made, posted], [`https://app.example.test/track/100000001#${TOKEN}`, ['/api/loads/%23100000001/track-link', {}]])

section('§6 the views')
const fleet = read('client/src/views/FleetTrackView.vue')
const tracker = read('client/src/views/TrackLoadView.vue')
const active = read('client/src/components/dashboard/ActiveLoadsTab.vue')
const board = read('client/src/components/dashboard/JobBoardTab.vue')
eq('§6 the map reuses dispatch\'s marks from composables/useGoogleMaps.js (no copy of its own)',
  [/import \{ useGoogleMaps, createDotPin, createTruckArrow \} from '\.\.\/composables\/useGoogleMaps'/.test(fleet), /createTruckArrow\(\{ color, heading: mark\.kind === 'arrow' \? mark\.heading : 0, moving: mark\.kind === 'arrow', size: TRUCK_SIZE \}\)/.test(fleet),
    /function bearingDeg|function haversine/.test(fleet)], [true, true, false])
eq('§6 every truck\'s line on the overview, from the answer\'s own legs; its ETA on its label',
  [/const leg = overviewLeg\(row\)/.test(fleet) && /path: leg\.points,/.test(fleet), /const eta = markerEta\(row\)/.test(fleet), /renderMarkers\(\)\n  renderOverview\(\)\n  renderRoute\(\)/.test(fleet)],
  [true, true, true])
eq('§6 the map asks for nothing more: no fetch but the page\'s own answer', (fleet.match(/fetch\(/g) || []).length, 1)
eq('§6 each link to a load\'s own page keeps a bare href; a click opens it with the token (names on)',
  [(fleet.match(/:href="row\.trackUrl"/g) || []).length, (fleet.match(/:href="selected\.trackUrl"/g) || []).length, (fleet.match(/@click="openTrackPage\(/g) || []).length,
    /:href="[^"]*token/.test(fleet), /window\.open\(url, '_blank', 'noopener,noreferrer'\)/.test(fleet)],
  [1, 1, 2, false, true])
eq('§6 the load\'s own page: the token in its header, no fix age, the map handed no fix time, the driver in place of the truck',
  [/headers: trackHeaders\(linkToken\)/.test(tracker), /lastSeen|Last seen/.test(tracker), /:fix-at=/.test(tracker),
    /<div v-if="data\.driverName" class="track-card track-truck-card">/.test(tracker) && /<div v-else-if="data\.truckUnit" class="track-card track-truck-card">/.test(tracker)],
  [true, false, false, true])
eq('§6 a stopped truck on the load\'s own page: "Stopped", the drive left, no clock time on the map',
  [/<div class="track-eta-value">Stopped<\/div>/.test(tracker), /drive left &middot;/.test(tracker), /const arrivalShown = computed\(\(\) => etaShown\.value && data\.value\.eta\.stopped !== true\)/.test(tracker)],
  [true, true, true])
const app = read('client/src/App.vue')
// Comments dropped until none is left, so one hidden inside another can't survive a single pass.
const markup = (src) => {
  let out = src
  for (let prev = null; prev !== out;) {
    prev = out
    out = out.replace(/<!--[\s\S]*?-->/g, '')
  }
  return out
}
eq('§6 one main landmark per page: App.vue\'s <main> holds every route, so neither page adds its own',
  [/<main\b[\s\S]*<router-view \/>[\s\S]*<\/main>/.test(markup(app)), /<main\b/.test(markup(fleet)), /<main\b/.test(markup(tracker))],
  [true, false, false])
for (const [name, src] of [['Active Loads', active], ['Job Board', board]]) {
  eq(`§6 ${name}: "Copy tracking link" makes a new link each time (no load-number-only copy); the revoke line for a load whose ID it is served`,
    [/url = await newTrackLink\(api, String\(loadIdValue\.value\), window\.location\.origin\)/.test(src), /\/track\/\$\{encodeURIComponent\(loadIdValue\.value\)\}/.test(src),
      /<TrackLinkRevoke v-if="loadRefValue && !selectedLoadIdWithheld" :load-id="loadRefValue" \/>/.test(src)],
    [true, false, true])
}

console.log(`test-fleet-track-map: ${pass} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
