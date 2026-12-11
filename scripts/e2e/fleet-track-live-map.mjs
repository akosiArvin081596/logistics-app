#!/usr/bin/env node
// LogisX — the customer all-trucks link's live map (/track-fleet) and the load's own page (/track/<load>) it opens,
// on made-up data only, at 1280 x 800 and 390 x 844.
//   LM1 the map, as dispatch's draws it: one mark per truck with a position (an arrow while it moves along its
//       line, the parked mark while it stands, a dot otherwise), each truck's line to its next stop (none before a
//       load starts), and its ETA on its label in the ETA cell's own words
//   LM2 names: with "Show driver names" on, each label, the table and the panel name the driver; off, no driver's
//       name anywhere on the page, labels "Load n · City, ST" as before
//   LM3 refreshed with the page: the next answer (refreshSeconds 15 here) moves the truck's mark, and its line
//   LM4 the load's own page from the panel: names on, it opens /track/<load>#f=<the link's token>, which clears it
//       from its address at once, sends it in its header and shows the driver in place of the truck; names
//       off, it opens the bare /track/<load>, sends no token and shows the truck; each link's href stays bare
//   LM5 /track/<load> for a truck stopped on evidence: "Stopped" and its drive left, no clock time, no "Last seen"
//       or age anywhere
//   LM6 the all-trucks hand-off opened directly (/track/<load>#f=<made-up token>): the token is sent in the header,
//       and neither the address nor the router's saved history.state.current holds it, at once and after "Track
//       another load" then Back
//   LMx no page errors, nothing but GETs; at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served
// from 127.0.0.1 (--port, default 3198; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request
// is answered in the browser with made-up fixtures, every other host is aborted, and nothing but GETs is answered.
// Google Maps is a recording stub put in the page before it loads (window.google.maps): its marks and lines are read
// back from it, and its marks are drawn into the map's box so the screenshots show them.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/fleet-track-live-map.mjs
//   node scripts/e2e/fleet-track-live-map.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of PR A's commit: a row that can't pass there records BEFORE with
// what it saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this
// checkout's). --shots is an absolute folder outside the checkout (default
// ~/LogisX-replica/reports/cc/work/dec10-meeting/B/screens); the screenshots are named
// <phase>-<size>-<step>-<what it shows>.png and the results go to results-<phase>.md there.
// Run it outside the Claude Code Bash sandbox (Chrome binds its own sockets). After: exit 0 only when every row PASSes.
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'
import paths from './paths.cjs'

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const TAG = 'fleet-track-live-map'
const PORT = Number(arg('--port') || 3198)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'B', 'screens'))
const SIZES = [
  { tag: '1280x800', viewport: { width: 1280, height: 800 } },
  { tag: '390x844', viewport: { width: 390, height: 844 } },
]

function die(msg) {
  console.error(`${TAG}: ${msg}`)
  process.exit(2)
}
const insideRepo = (p) => { const rel = path.relative(paths.REPO, p); return !rel.startsWith('..') && !path.isAbsolute(rel) }
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) die(`--port must be a port number from 1024 to 65535; got "${arg('--port')}"`)
if ([3000, 3003, 5173, 3901].includes(PORT)) die(`refusing port ${PORT}: 3000 and 3003 are production's and staging's ports on the VPS, 5173 is Vite's and 3901 the replica's`)
if (!['before', 'after'].includes(PHASE)) die(`--phase is "before" or "after"; got "${PHASE}"`)
if (arg('--dist') && !path.isAbsolute(arg('--dist'))) die('--dist must be an absolute path')
if (!fs.existsSync(path.join(DIST, 'index.html'))) die(`no ${path.join(DIST, 'index.html')}: build the client first`)
if (arg('--shots') && !path.isAbsolute(arg('--shots'))) die('--shots must be an absolute path')
if (insideRepo(SHOTS)) die(`--shots ${SHOTS} is inside the checkout: pick a folder outside it`)

// ---------------------------------------------------------------- made-up fixtures
// A made-up link token: 43 base64url characters, sent by the pages in their header only.
const TOKEN = 'qa_made_up_fleet_track_live_map_token_'.padEnd(43, '0')
const LOAD = { transit: '900000201', parked: '900000202', heading: '900000203', atShipper: '900000204', dispatched: '900000205', noPoint: '900000206' }
const DRIVERS = { [LOAD.transit]: 'Pat Example', [LOAD.parked]: 'Rory Parked', [LOAD.heading]: 'Quinn Sample', [LOAD.atShipper]: 'Sky Restful', [LOAD.dispatched]: 'Lee Madeup', [LOAD.noPoint]: 'Dana Testcase' }
const STOPS = { origin: 'Fakeburg, TX', destination: 'Exampleville, TX', pickupAppointment: 'Dec 10, 7:00 AM CST', deliveryAppointment: 'Dec 10, 9:00 AM CST' }

// Google's encoded polyline form, as the server sends each leg.
function encodePolyline(points) {
  let out = ''
  let lastLat = 0
  let lastLng = 0
  const enc = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1
    let s = ''
    while (n >= 0x20) { s += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5 }
    return s + String.fromCharCode(n + 63)
  }
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e5)
    const b = Math.round(lng * 1e5)
    out += enc(a - lastLat) + enc(b - lastLng)
    lastLat = a
    lastLng = b
  }
  return out
}
const leg = (name, points) => ({ leg: name, path: encodePolyline(points) })
// Rows as the server answers them. `at` moves the In Transit truck east for the refresh step.
function rows(namesOn, at = 0) {
  const transitAt = [35.2, -101.8 + at]
  const row = ({ load, statusClass, status, location, miles, eta, position, movement, route, late = false, onTime = null, unit }) => ({
    cells: namesOn
      ? { load, driver: DRIVERS[load], location, status, miles, eta, hos: 'Hours not available' }
      : { load, unit, status, location, miles, eta, notes: '' },
    statusClass, late, position, movement, onTime, notes: '', ...STOPS, route, trackUrl: `/track/${load}`,
    ...(namesOn ? { driver: DRIVERS[load], hos: { available: false, text: 'Hours not available' } } : {}),
  })
  return [
    row({ load: LOAD.transit, statusClass: 'in_transit', status: 'In Transit', location: 'Sampleton, TX', miles: '218', eta: 'Today, 10:32 AM CST', unit: '9101',
      position: { lat: transitAt[0], lng: transitAt[1] }, movement: 'moving', onTime: true,
      route: [leg('to_receiver', [transitAt, [35.2, -101.5], [35.0, -101.0]])] }),
    row({ load: LOAD.parked, statusClass: 'in_transit', status: 'In Transit', location: 'Parkedville, LA', miles: '287', eta: 'Stopped · 4h 15m drive left', unit: '9102',
      position: { lat: 32.5, lng: -93.7 }, movement: 'stopped',
      route: [leg('to_receiver', [[32.5, -93.7], [32.7, -94.5], [32.9, -96.8]])] }),
    row({ load: LOAD.heading, statusClass: 'pre_pickup', status: 'Heading to Shipper', location: 'Testburg, TX', miles: 'After pickup', eta: 'Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup', unit: '9103',
      position: { lat: 29.7, lng: -98.1 }, movement: 'moving',
      route: [leg('to_shipper', [[29.7, -98.1], [30.2, -97.9], [30.6, -97.7]]), leg('loaded', [[30.6, -97.7], [31.5, -97.2], [32.8, -96.8]])] }),
    row({ load: LOAD.atShipper, statusClass: 'at_pickup', status: 'At Shipper', location: 'Fakeburg, TX', miles: 'After pickup', eta: '7h 25m drive after loading', unit: '9104',
      position: { lat: 32.8, lng: -96.8 }, movement: 'stopped',
      route: [leg('loaded', [[32.8, -96.8], [33.5, -97.5], [35.0, -101.0]])] }),
    row({ load: LOAD.dispatched, statusClass: 'not_started', status: 'Dispatched', location: 'Location not available', miles: 'After pickup', eta: 'Pickup ETA to follow', unit: '9105',
      position: { lat: 31.0, lng: -95.0 }, movement: null,
      route: [leg('loaded', [[31.2, -95.5], [32.0, -96.0], [33.0, -97.0]])] }),
    row({ load: LOAD.noPoint, statusClass: 'in_transit', status: 'In Transit', location: 'Location not available', miles: 'Not available', eta: 'Not available', unit: '9106',
      position: null, movement: null, route: [] }),
  ]
}
const OFF_COLUMNS = [['load', 'Load #'], ['unit', 'Unit'], ['status', 'Status'], ['location', 'Current Location'], ['miles', 'Miles Rem.'], ['eta', 'ETA'], ['notes', 'Notes']]
const ON_COLUMNS = [['load', 'Load #'], ['driver', 'Driver'], ['location', 'Current location'], ['status', 'Status'], ['miles', 'Miles remaining'], ['eta', 'ETA'], ['hos', 'Hours of service']]
const answer = (namesOn, at) => ({
  updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  refreshSeconds: 15,
  note: "ETAs don't include required breaks.",
  columns: namesOn ? ON_COLUMNS : OFF_COLUMNS,
  rows: rows(namesOn, at),
  idleTrucks: { available: true, rows: namesOn
    ? [{ driver: 'Robin Idle', location: 'Restford, KS', status: 'No load', hos: { available: false, text: 'Hours not available' } }]
    : [{ unit: '1022', location: 'Restford, KS', status: 'No load' }] },
})
// The load's own page: bare, or (the link's token in its header) the driver in place of the truck.
const trackBody = (load, named) => ({
  loadId: load, status: 'In Transit', stages: [], phases: [],
  origin: { city: 'Fakeburg', state: 'TX', zip: '' }, destination: { city: 'Exampleville', state: 'TX', zip: '' },
  originLat: 32.8, originLng: -96.8, destLat: 35.0, destLng: -101.0,
  truckUnit: named ? '' : '9101',
  lastPing: { lat: 35.2, lng: -101.8, at: new Date(Date.now() - (load === LOAD.parked ? 150 : 5) * 60 * 1000).toISOString() },
  eta: load === LOAD.parked
    ? { distanceMiles: 287.4, minutesRemaining: 255, expectedAt: null, onTime: null, arrivalLocal: null, stopped: true }
    : { distanceMiles: 218, minutesRemaining: 180, expectedAt: new Date(Date.now() + 180 * 60 * 1000).toISOString(), onTime: true, arrivalLocal: null },
  route: [{ latitude: 32.8, longitude: -96.8 }, { latitude: 35.0, longitude: -101.0 }], distanceMiles: 218, etaMinutes: load === LOAD.parked ? null : 180,
  scheduledPickup: '', scheduledDelivery: '', deliveredAt: null, actualPickup: null, actualDelivery: null,
  ...(named ? { driverName: DRIVERS[load] } : {}),
})

const trackHeaders = []
function answerGet(pathname, headers, state) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/public/fleet-track') {
    if (headers['x-fleet-track-token'] !== TOKEN) return { status: 404, body: { error: 'not_found' } }
    state.fleetCalls++
    return ok(answer(state.namesOn, state.fleetCalls > 1 ? 0.2 : 0))
  }
  const m = /^\/api\/public\/track\/(\d{9})$/.exec(pathname)
  if (m) {
    const sent = headers['x-fleet-track-token'] || null
    trackHeaders.push({ load: m[1], sent })
    return ok(trackBody(m[1], sent === TOKEN && state.namesOn))
  }
  if (pathname === '/api/auth/session') return ok({ authenticated: false })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-live-map-no-key' })
  return null
}

// ---------------------------------------------------------------- the maps stub (runs in the page)
function installMapsStub() {
  const rec = { markers: [], lines: [] }
  window.__liveMap = rec
  class MapStub {
    constructor(el) {
      this.el = el
      el.setAttribute('data-stub-map', '1')
      el.style.cssText += ';display:flex;flex-wrap:wrap;align-content:flex-start;gap:30px 190px;padding:26px;overflow:auto;background:#e2e8f0;'
    }
    fitBounds() {}
    setCenter() {}
    setZoom() {}
    panTo() {}
    getZoom() { return 5 }
    addListener() { return { remove() {} } }
  }
  class LatLngBounds { extend() {} getCenter() { return { lat: 0, lng: 0 } } }
  class Polyline {
    constructor(o) { this.o = { ...o }; this.setMap(o.map || null) }
    setMap(m) {
      const i = rec.lines.indexOf(this)
      if (m && i < 0) rec.lines.push(this)
      if (!m && i >= 0) rec.lines.splice(i, 1)
      this.o.map = m
    }
    setPath(p) { this.o.path = p }
    get(k) { return this.o[k] }
    set(k, v) { this.o[k] = v }
    setOptions(o) { Object.assign(this.o, o) }
  }
  class AdvancedMarkerElement {
    constructor(o) {
      this.position = o.position
      this.title = o.title || ''
      this.content = o.content || document.createElement('div')
      this.box = document.createElement('div')
      this.box.setAttribute('data-stub-marker', '')
      this.box.appendChild(this.content)
      this._map = null
      this.map = o.map || null
    }
    get map() { return this._map }
    set map(m) {
      this._map = m
      const i = rec.markers.indexOf(this)
      if (m && m.el) {
        const p = this.position || {}
        this.box.setAttribute('data-title', this.title)
        this.box.setAttribute('data-lat', String(typeof p.lat === 'function' ? p.lat() : p.lat))
        this.box.setAttribute('data-lng', String(typeof p.lng === 'function' ? p.lng() : p.lng))
        m.el.appendChild(this.box)
        if (i < 0) rec.markers.push(this)
      } else {
        if (this.box.parentNode) this.box.parentNode.removeChild(this.box)
        if (i >= 0) rec.markers.splice(i, 1)
      }
    }
    addEventListener(type, fn) { if (type === 'gmp-click') this.box.addEventListener('click', fn) }
  }
  window.google = { maps: { Map: MapStub, LatLngBounds, Polyline, marker: { AdvancedMarkerElement }, MapTypeControlStyle: { HORIZONTAL_BAR: 1 }, ControlPosition: { TOP_LEFT: 1 } } }
}

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the fleet tracking live map check"}')
    return
  }
  const file = path.resolve(DIST, '.' + path.posix.normalize(rel))
  const inside = file === DIST || file.startsWith(DIST + path.sep)
  const target = inside && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(DIST, 'index.html')
  res.writeHead(200, { 'content-type': TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
  fs.createReadStream(target).pipe(res)
}
function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port }, () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })
}

// ---------------------------------------------------------------- results
let exitCode = 0
const results = []
const unanswered = new Set()
const nonGets = []
const pageErrors = []
function record(step, title, expected, observed, ok, shotFile = '') {
  const verdict = ok ? 'PASS' : PHASE === 'before' ? 'BEFORE' : 'FAIL'
  if (verdict === 'FAIL') exitCode = 1
  results.push({ step, title, expected, observed, verdict, shotFile })
  console.log(`${verdict}  ${step}  ${title}: expected ${expected}; observed ${observed}`)
}
async function shot(page, size, step, what) {
  fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 })
  const file = path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}.png`)
  await page.screenshot({ path: file, fullPage: true })
  return path.basename(file)
}

// ---------------------------------------------------------------- page helpers
async function openContext(browser, size, namesOn) {
  const phone = size.viewport.width < 640
  const state = { namesOn, fleetCalls: 0 }
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.addInitScript(installMapsStub)
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') { nonGets.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' }) }
    const out = answerGet(u.pathname, req.headers(), state)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  ctx.on('page', (p) => p.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`)))
  return { ctx, state }
}
async function openFleet(browser, size, namesOn) {
  const { ctx, state } = await openContext(browser, size, namesOn)
  const page = await ctx.newPage()
  await page.goto(`${BASE}/track-fleet#${TOKEN}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.fleet-list-card tbody tr.fleet-row').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('[data-stub-marker]').first().waitFor({ state: 'attached', timeout: 15000 })
  await page.mouse.move(1, 1)
  await page.waitForTimeout(450)
  return { ctx, page, state }
}
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim()
// The map as the stub recorded it: each mark's label lines and kind, each line's leg colour and points.
async function mapState(page) {
  return page.evaluate(() => {
    const rec = window.__liveMap || { markers: [], lines: [] }
    return {
      markers: rec.markers.map((m) => {
        // The label is the mark's last child: its name line, then its ETA line.
        const label = m.content.lastElementChild
        const lines = label ? [...label.children].map((c) => c.textContent.trim()) : []
        const svgs = [...m.content.querySelectorAll('svg')].filter((s) => s.parentElement && s.parentElement.style.display !== 'none')
        const kind = svgs.some((s) => s.querySelector('rect')) ? 'parked' : svgs.some((s) => s.querySelector('path')) ? 'arrow' : 'dot'
        return { title: m.title, lat: m.position && m.position.lat, lng: m.position && m.position.lng, lines, kind }
      }),
      lines: rec.lines.map((l) => ({ color: l.o.strokeColor, points: Array.isArray(l.o.path) ? l.o.path.length : 0, first: Array.isArray(l.o.path) && l.o.path[0] ? [l.o.path[0].lat, l.o.path[0].lng] : null })),
    }
  })
}
const markerFor = (state, load) => state.markers.find((m) => m.lines[0] && m.lines[0].includes(`Load ${load}`)) || null

// ---------------------------------------------------------------- the steps
async function mapRun(browser, size, namesOn) {
  const tag = namesOn ? 'names-on' : 'names-off'
  const { ctx, page } = await openFleet(browser, size, namesOn)
  try {
    const s = await mapState(page)
    const f1 = await shot(page, size, `LM1-${tag}`, 'map-marks-lines-eta')
    const want = {
      [LOAD.transit]: ['arrow', 'ETA Today, 10:32 AM CST'],
      [LOAD.parked]: ['parked', 'Stopped · 4h 15m drive left'],
      [LOAD.heading]: ['arrow', 'Pickup ETA Today, 9:07 AM CST'],
      [LOAD.atShipper]: ['parked', '7h 25m drive after loading'],
      [LOAD.dispatched]: ['dot', null],
    }
    const seen = Object.fromEntries(Object.keys(want).map((l) => { const m = markerFor(s, l); return [l, m ? [m.kind, m.lines[1] || null] : null] }))
    record(`LM1-${size.tag}-${tag}`, 'The map: a mark per truck with a position (arrow moving, parked stopped, dot otherwise), its ETA on its label, its line to its next stop',
      `${JSON.stringify(want)}; 5 marks (none for ${LOAD.noPoint}); 4 lines (none for ${LOAD.dispatched})`,
      `${JSON.stringify(seen)}; ${s.markers.length} marks; ${s.lines.length} lines`,
      JSON.stringify(seen) === JSON.stringify(want) && s.markers.length === 5 && s.lines.length === 4 && !markerFor(s, LOAD.noPoint), f1)

    const pageText = flat(await page.locator('body').innerText())
    const labels = s.markers.map((m) => m.lines[0])
    const names = Object.values(DRIVERS)
    const namesShown = names.filter((n) => pageText.includes(n) || labels.some((l) => l.includes(n)))
    const wantLabel = namesOn ? `Pat Example · Load ${LOAD.transit}` : `Load ${LOAD.transit} · Sampleton, TX`
    record(`LM2-${size.tag}-${tag}`, namesOn ? 'Names on: each label, the table and the idle table name the driver' : 'Names off: no driver\'s name anywhere; labels "Load n · City, ST"',
      namesOn ? `a label "${wantLabel}"; the table's Driver column; "Robin Idle" listed` : `a label "${wantLabel}"; no driver name on the page`,
      `labels ${JSON.stringify(labels)}; names on the page ${JSON.stringify(namesShown)}`,
      labels.includes(wantLabel) && (namesOn ? namesShown.includes('Pat Example') && pageText.includes('Robin Idle') : namesShown.length === 0 && !pageText.includes('Robin Idle')))

    // LM3: the next answer (15 s) moves the In Transit truck east; its mark and its line follow.
    const before = markerFor(s, LOAD.transit)
    await page.waitForTimeout(17000)
    const s2 = await mapState(page)
    const after = markerFor(s2, LOAD.transit)
    const line = s2.lines.find((l) => l.first && Math.abs(l.first[0] - 35.2) < 1e-6)
    const f3 = await shot(page, size, `LM3-${tag}`, 'refreshed-mark-moved')
    record(`LM3-${size.tag}-${tag}`, 'Refreshed with the page: the next answer moves the truck\'s mark and its line',
      'the In Transit mark from -101.8 to -101.6, its line starting there', `${before && before.lng} -> ${after && after.lng}; line from ${line && JSON.stringify(line.first)}`,
      !!before && !!after && Math.abs(before.lng + 101.8) < 1e-6 && Math.abs(after.lng + 101.6) < 1e-6 && !!line && Math.abs(line.first[1] + 101.6) < 1e-6, f3)

    // LM4: the load's own page from the panel.
    const hrefs = await page.locator('a.fleet-load-link').evaluateAll((as) => as.map((a) => a.getAttribute('href')))
    await page.locator('.fleet-list-card:not(.fleet-idle-card) tbody tr.fleet-row', { hasText: LOAD.transit }).first().locator('button.fleet-details-btn').click({ timeout: 8000 })
    const panel = page.locator('aside.fleet-panel')
    await panel.waitFor({ state: 'visible', timeout: 8000 })
    const panelHref = await panel.locator('a.fleet-panel-track').getAttribute('href')
    const sentBefore = trackHeaders.length
    const [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 10000 }), panel.locator('a.fleet-panel-track').click()])
    await tab.waitForLoadState('domcontentloaded')
    await tab.locator('.track-summary-id').waitFor({ state: 'visible', timeout: 15000 })
    await tab.waitForTimeout(600)
    const opened = new URL(tab.url())
    // innerText: one line per block (the labels are upper-cased by CSS, so the checks ignore case).
    const tabText = flat(await tab.locator('main').innerText())
    const sent = trackHeaders.slice(sentBefore).filter((h) => h.load === LOAD.transit)
    const f4 = await shot(tab, size, `LM4-${tag}`, 'load-page-from-panel')
    const bareHrefs = hrefs.every((h) => /^\/track\/\d{9}$/.test(h)) && panelHref === `/track/${LOAD.transit}`
    record(`LM4-${size.tag}-${tag}`, namesOn
      ? 'The load\'s own page from the panel (names on): the link\'s token in its header, the driver in place of the truck, the token gone from its address'
      : 'The load\'s own page from the panel (names off): the bare page, no token sent, the truck shown',
      namesOn ? `token sent; "Driver Pat Example"; no "Assigned truck"; address /track/${LOAD.transit} with no #; every href bare`
        : `no token sent; "Assigned truck Truck #9101"; no driver name; every href bare`,
      `sent ${JSON.stringify(sent.map((h) => (h.sent === TOKEN ? 'token' : h.sent)))}; address ${opened.pathname}${opened.hash ? ' + #…' : ''}; hrefs bare ${bareHrefs}; "${tabText.slice(0, 160)}"`,
      bareHrefs && (namesOn
        ? sent.length > 0 && sent.every((h) => h.sent === TOKEN) && /Driver Pat Example/i.test(tabText) && !/Assigned truck/i.test(tabText) && opened.pathname === `/track/${LOAD.transit}` && !opened.hash
        : sent.length > 0 && sent.every((h) => h.sent === null) && /Assigned truck Truck #9101/i.test(tabText) && !/Pat Example/.test(tabText)), f4)
    await tab.close()

    const phone = size.viewport.width < 640
    if (phone) {
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      record(`LMx-${size.tag}-${tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1', String(sideways), sideways <= 1)
    }
  } catch (e) {
    record(`LM1-4-${size.tag}-${tag}`, 'The map steps run', 'the steps run', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function stoppedRun(browser, size) {
  const { ctx } = await openContext(browser, size, false)
  try {
    const page = await ctx.newPage()
    await page.goto(`${BASE}/track/${LOAD.parked}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.track-eta-card').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(600)
    const eta = flat(await page.locator('.track-eta-card').innerText())
    const all = flat(await page.locator('main').innerText()).replace(/Updated [^·]*·/, '')
    const f5 = await shot(page, size, 'LM5', 'load-page-stopped-truck')
    record(`LM5-${size.tag}`, 'The load\'s own page, a truck stopped on evidence: "Stopped" and its drive left; no clock time, no "Last seen" or age',
      '"Estimated arrival Stopped 4h 15m drive left · ~287.4 mi" (any case); no "On time", no AM/PM arrival, no "Last seen"/"ago" on the page',
      `"${eta}"${/Last seen|\bago\b/i.test(all) ? '; an age present' : ''}`,
      /Estimated arrival Stopped 4h 15m drive left · ~287\.4 mi/i.test(eta) && !/On time|[AP]M\b/i.test(eta) && !/Last seen|\bago\b/i.test(all), f5)
  } catch (e) {
    record(`LM5-${size.tag}`, 'The stopped truck\'s page', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function handoffRun(browser, size) {
  const { ctx } = await openContext(browser, size, true)
  try {
    const page = await ctx.newPage()
    const sentBefore = trackHeaders.length
    await page.goto(`${BASE}/track/${LOAD.transit}#f=${TOKEN}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.track-summary-id').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(400)
    const where = () => page.evaluate(() => ({ href: location.href, current: history.state && history.state.current }))
    const opened = await where()
    await page.locator('a.track-another').click({ timeout: 8000 })
    await page.locator('.track-search-card').waitFor({ state: 'visible', timeout: 8000 })
    await page.goBack()
    await page.locator('.track-summary-id').waitFor({ state: 'visible', timeout: 15000 })
    await page.waitForTimeout(400)
    const back = await where()
    const sent = trackHeaders.slice(sentBefore).filter((h) => h.load === LOAD.transit)
    const f6 = await shot(page, size, 'LM6', 'handoff-cleared-after-back')
    const holds = (o) => JSON.stringify(o).includes('#f=') || JSON.stringify(o).includes(TOKEN)
    const shown = (o) => JSON.stringify(o).split(TOKEN).join('<token>')
    record(`LM6-${size.tag}`, 'The all-trucks hand-off: gone from the address and history.state.current at once, and after "Track another load" then Back',
      `opened and after Back: address /track/${LOAD.transit} with no "#f=", history.state.current "/track/${LOAD.transit}"; the first request sent the token`,
      `opened ${shown(opened)}; after Back ${shown(back)}; first request ${sent[0] && sent[0].sent === TOKEN ? 'sent the token' : 'sent no token'}`,
      !holds(opened) && !holds(back) && new URL(back.href).pathname === `/track/${LOAD.transit}` && !new URL(back.href).hash
        && back.current === `/track/${LOAD.transit}` && opened.current === `/track/${LOAD.transit}` && sent.length > 0 && sent[0].sent === TOKEN, f6)
  } catch (e) {
    record(`LM6-${size.tag}`, 'The all-trucks hand-off and Back', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Fleet tracking live map and the load's own page, ${PHASE}`, '',
    `Build: ${DIST}. Made-up data only. ${new Date().toISOString()}`, '',
    '| Step | Check | Expected | Observed | Verdict | Screenshot |',
    '| --- | --- | --- | --- | --- | --- |',
    ...results.map((r) => `| ${esc(r.step)} | ${esc(r.title)} | ${esc(r.expected)} | ${esc(r.observed)} | ${r.verdict} | ${esc(r.shotFile)} |`),
  ]
  fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return file
}

async function main() {
  if (await portInUse(PORT)) die(`port ${PORT} is in use (another e2e server?): pass --port with a free one`)
  const server = http.createServer(serveDist)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve) })
  console.log(`${TAG}: serving ${DIST} on ${BASE} (phase ${PHASE}; made-up data; no server.js)`)
  const browser = await chromium.launch({ executablePath: await paths.chromePath(), headless: !HEADED })
  try {
    for (const size of SIZES) {
      await mapRun(browser, size, false)
      await mapRun(browser, size, true)
      await stoppedRun(browser, size)
      await handoffRun(browser, size)
    }
  } finally {
    await browser.close()
    server.close()
  }
  record('LMx-errors', 'No page errors, nothing but GETs', 'none', `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; non-GETs ${JSON.stringify(nonGets)}`,
    pageErrors.length === 0 && nonGets.length === 0)
  const resultsFile = writeResults()
  console.log(`${TAG}: endpoints answered with {} (not part of the verdict): ${[...unanswered].sort().join(', ') || 'none'}`)
  const count = (v) => results.filter((r) => r.verdict === v).length
  console.log(`${TAG}: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('BEFORE')} BEFORE; results ${resultsFile}; screenshots ${SHOTS}`)
  process.exit(exitCode)
}

main().catch((e) => {
  console.error(`${TAG}: aborted: ${e.stack || e}`)
  process.exit(1)
})
