#!/usr/bin/env node
// LogisX — the customer all-trucks link's Loads table (/track-fleet), on made-up data only, at 1280 x 800 and 390 x 844.
// The three cases from the owner's review of this page, plus the trucks-without-a-load table:
//   FT1 Status: the Job Status as the dashboard writes it, then the stop ("In Transit to Exampleville, TX · appt ..."),
//       never "Dropping off at"
//   FT2 Miles remaining: "After pickup" on every row before In Transit, never "(loaded)"; the In Transit row's miles
//   FT3 Current location: a truck parked for hours shows its town alone, and its ETA cell "Stopped" with the drive
//       left (no clock time); no "Stale ELD" badge, no "Update to follow", no age anywhere in the tables
//   FT4 the parked truck's details panel: its town, "Stopped", the drive left; no "Last ELD position ... ago", no
//       badge, no "On time"
//   FT5 Trucks without a load: Unit and Location only (no "Last seen" column, no age)
//   FTx no page errors, nothing but GETs, the token sent in its header; at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served from
// 127.0.0.1 (--port, default 3194; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request is
// answered in the browser with made-up fixtures, every other host is aborted (so the map shows its "couldn't load"
// note), and nothing but GETs is answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/fleet-track-table-status.mjs
//   node scripts/e2e/fleet-track-table-status.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run on a build of main, fed the answer the server sent before this change for the
// same made-up loads: a row that can't pass there records BEFORE with what it saw, not FAIL, and the run exits 0.
// --dist is an absolute path to a built client/dist (default: this checkout's). --shots is an absolute folder outside
// the checkout (default ~/LogisX-replica/reports/cc/work/dec10-meeting/A/screens); the screenshots are named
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
const TAG = 'fleet-track-table-status'
const PORT = Number(arg('--port') || 3194)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'A', 'screens'))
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
// A made-up link token: 43 base64url characters, sent by the page in its header only.
const TOKEN = 'qa_made_up_fleet_track_token_'.padEnd(43, '0')
const COLUMNS = [['load', 'Load #'], ['unit', 'Unit'], ['status', 'Status'], ['location', 'Current Location'], ['miles', 'Miles Rem.'], ['eta', 'ETA'], ['notes', 'Notes']]
const STOPS = { origin: 'Fakeburg, TX', destination: 'Exampleville, TX', pickupAppointment: 'Dec 10, 7:00 AM CST', deliveryAppointment: 'Dec 10, 9:00 AM CST' }
const LOAD = { transit: '900000101', parked: '900000102', heading: '900000103', atShipper: '900000104', dispatched: '900000105' }
// One row as the page's answer holds it. `before` adds the keys the server sent before this change.
const row = ({ load, cells, statusClass, position = null, movement = null, late = false, onTime = null, before = {} }) => ({
  cells: { load, ...cells },
  statusClass,
  late,
  ...before,
  position,
  movement,
  onTime,
  notes: cells.notes || '',
  ...STOPS,
  route: [],
  trackUrl: `/track/${load}`,
})
// The answer after this change: the Job Status, the town alone, "After pickup", "Not available".
const AFTER_ROWS = [
  row({ load: LOAD.transit, statusClass: 'in_transit', late: true, onTime: false, position: { lat: 35.2, lng: -101.8 }, movement: 'moving',
    cells: { unit: '9101', status: 'In Transit', location: 'Sampleton, TX', miles: '218', eta: 'Today, 10:32 AM CST', notes: 'Behind appointment' } }),
  row({ load: LOAD.parked, statusClass: 'in_transit', movement: 'stopped',
    cells: { unit: '9102', status: 'In Transit', location: 'Parkedville, LA', miles: '287', eta: 'Stopped · 4h 15m drive left', notes: '' } }),
  row({ load: LOAD.heading, statusClass: 'pre_pickup', position: { lat: 29.7, lng: -98.1 }, movement: 'moving',
    cells: { unit: '9103', status: 'Heading to Shipper', location: 'Testburg, TX', miles: 'After pickup', eta: 'Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup', notes: '' } }),
  row({ load: LOAD.atShipper, statusClass: 'at_pickup', position: { lat: 32.8, lng: -96.8 }, movement: 'stopped',
    cells: { unit: '9104', status: 'At Shipper', location: 'Fakeburg, TX', miles: 'After pickup', eta: '7h 25m drive after loading', notes: '' } }),
  row({ load: LOAD.dispatched, statusClass: 'not_started',
    cells: { unit: 'Not available', status: 'Dispatched', location: 'Location not available', miles: 'After pickup', eta: 'Pickup ETA to follow', notes: '' } }),
]
// The same loads as the server answered before this change: "Assigned" for every pre-transit step, "(loaded)" miles,
// "Update to follow" and the stale mark for a fix over 30 minutes old, the fix's age, and the idle rows' hours.
const UTF = 'Update to follow'
const BEFORE_ROWS = [
  row({ load: LOAD.transit, statusClass: 'in_transit', late: true, onTime: false, position: { lat: 35.2, lng: -101.8 }, movement: 'moving', before: { stale: false, fixAgeMinutes: 4 },
    cells: { unit: '9101', status: 'In Transit', location: 'Sampleton, TX', miles: '218', eta: 'Today, 10:32 AM CST', notes: 'Behind appointment' } }),
  row({ load: LOAD.parked, statusClass: 'in_transit', before: { stale: true, fixAgeMinutes: null },
    cells: { unit: '9102', status: 'In Transit', location: UTF, miles: UTF, eta: UTF, notes: '' } }),
  row({ load: LOAD.heading, statusClass: 'pre_pickup', position: { lat: 29.7, lng: -98.1 }, movement: 'moving', before: { stale: false, fixAgeMinutes: 3 },
    cells: { unit: '9103', status: 'Assigned', location: 'Testburg, TX', miles: '412 (loaded)', eta: 'Pickup ETA Today, 9:07 AM CST; delivery ETA: After pickup', notes: '' } }),
  row({ load: LOAD.atShipper, statusClass: 'at_pickup', position: { lat: 32.8, lng: -96.8 }, movement: 'stopped', before: { stale: false, fixAgeMinutes: 2 },
    cells: { unit: '9104', status: 'Assigned', location: 'Fakeburg, TX', miles: '412 (loaded)', eta: '7h 25m drive after loading', notes: '' } }),
  row({ load: LOAD.dispatched, statusClass: 'not_started', before: { stale: false, fixAgeMinutes: null },
    cells: { unit: UTF, status: 'Assigned', location: UTF, miles: '412 (loaded)', eta: 'Pickup ETA to follow', notes: '' } }),
]
const IDLE = PHASE === 'before'
  ? { available: true, rows: [{ unit: '1022', location: 'Restford, KS', lastSeenHours: 5, status: 'No load' }, { unit: '1023', location: 'Location not available', lastSeenHours: null, status: 'No load' }] }
  : { available: true, rows: [{ unit: '1022', location: 'Restford, KS', status: 'No load' }, { unit: '1023', location: 'Location not available', status: 'No load' }] }
const ANSWER = {
  updatedAt: '2026-12-10T15:32:00Z',
  refreshSeconds: 60,
  note: "ETAs don't include required breaks.",
  columns: COLUMNS,
  rows: PHASE === 'before' ? BEFORE_ROWS : AFTER_ROWS,
  idleTrucks: IDLE,
}
const WANT_STATUS = {
  [LOAD.transit]: 'In Transit to Exampleville, TX · appt Dec 10, 9:00 AM CST',
  [LOAD.parked]: 'In Transit to Exampleville, TX · appt Dec 10, 9:00 AM CST',
  [LOAD.heading]: 'Heading to Shipper in Fakeburg, TX · appt Dec 10, 7:00 AM CST',
  [LOAD.atShipper]: 'At Shipper in Fakeburg, TX',
  [LOAD.dispatched]: 'Dispatched for pickup in Fakeburg, TX · appt Dec 10, 7:00 AM CST',
}
const BEFORE_PICKUP = [LOAD.heading, LOAD.atShipper, LOAD.dispatched]

let tokenMissing = 0
function answerGet(pathname, headers) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/public/fleet-track') {
    if (headers['x-fleet-track-token'] !== TOKEN) { tokenMissing++; return { status: 404, body: { error: 'not_found' } } }
    return ok(ANSWER)
  }
  if (pathname === '/api/auth/session') return ok({ authenticated: false })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-fleet-track-no-key' })
  return null
}

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the fleet tracking table check"}')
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
const rows = []
const unanswered = new Set()
const nonGets = []
const pageErrors = []
function record(step, title, expected, observed, ok, shotFile = '') {
  const verdict = ok ? 'PASS' : PHASE === 'before' ? 'BEFORE' : 'FAIL'
  if (verdict === 'FAIL') exitCode = 1
  rows.push({ step, title, expected, observed, verdict, shotFile })
  console.log(`${verdict}  ${step}  ${title}: expected ${expected}; observed ${observed}`)
}
async function shot(page, size, step, what) {
  fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 })
  const file = path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}.png`)
  await page.screenshot({ path: file, fullPage: true })
  return path.basename(file)
}

// ---------------------------------------------------------------- page helpers
async function openPage(browser, size) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') { nonGets.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' }) }
    const out = answerGet(u.pathname, req.headers())
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/track-fleet#${TOKEN}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.fleet-list-card tbody tr.fleet-row').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.mouse.move(1, 1)
  await page.waitForTimeout(450)
  return { ctx, page }
}
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const loadRow = (page, load) => page.locator('.fleet-list-card:not(.fleet-idle-card) tbody tr.fleet-row', { hasText: load }).first()
async function cell(page, load, label) {
  const td = loadRow(page, load).locator(`td[data-label="${label}"]`)
  return (await td.count()) ? flat(await td.first().textContent()) : null
}
// Everything the two tables and the panel print (the header's "Updated ... ago" is the build time, not a truck's).
async function tablesText(page) {
  return flat((await page.locator('.fleet-list-card').allTextContents()).join(' | '))
}

// ---------------------------------------------------------------- the steps
async function tableRun(browser, size) {
  const { ctx, page } = await openPage(browser, size)
  try {
    const statuses = {}
    for (const load of Object.values(LOAD)) statuses[load] = await cell(page, load, 'Status')
    const f1 = await shot(page, size, 'FT1', 'status-job-status-and-stop')
    const allText = await tablesText(page)
    record(`FT1-${size.tag}`, 'Status: the Job Status, then the stop; never "Dropping off at"',
      Object.entries(WANT_STATUS).map(([l, s]) => `${l}: "${s}"`).join('; ') + '; no "Dropping off" anywhere',
      Object.entries(statuses).map(([l, s]) => `${l}: "${s}"`).join('; ') + (/Dropping off/i.test(allText) ? '; "Dropping off" present' : ''),
      Object.entries(WANT_STATUS).every(([l, s]) => statuses[l] === s) && !/Dropping off/i.test(allText), f1)

    const miles = {}
    for (const load of Object.values(LOAD)) miles[load] = await cell(page, load, 'Miles Rem.')
    record(`FT2-${size.tag}`, 'Miles remaining: "After pickup" before In Transit, never "(loaded)"',
      `${BEFORE_PICKUP.map((l) => `${l}: "After pickup"`).join('; ')}; ${LOAD.transit}: "218"; no "(loaded)"`,
      Object.entries(miles).map(([l, m]) => `${l}: "${m}"`).join('; ') + (/\(loaded\)/.test(allText) ? '; "(loaded)" present' : ''),
      BEFORE_PICKUP.every((l) => miles[l] === 'After pickup') && miles[LOAD.transit] === '218' && !/\(loaded\)/.test(allText), f1)

    const parkedTown = await cell(page, LOAD.parked, 'Current Location')
    const parkedEta = await cell(page, LOAD.parked, 'ETA')
    const noTruck = await cell(page, LOAD.dispatched, 'Current Location')
    const badges = await page.getByText('Stale ELD', { exact: false }).count()
    const f3 = await shot(page, size, 'FT3', 'parked-truck-town-no-stale-badge')
    record(`FT3-${size.tag}`, 'Current location: a parked truck shows its town alone and "Stopped" with the drive left; no "Stale ELD", "Update to follow" or age',
      '"Parkedville, LA", ETA "Stopped · 4h 15m drive left"; no truck: "Location not available"; 0 "Stale ELD"; no "Update to follow"; no "ago" or "Last seen" in the tables',
      `"${parkedTown}", ETA "${parkedEta}"; "${noTruck}"; ${badges} "Stale ELD"; ${/Update to follow/.test(allText) ? '"Update to follow" present' : 'no "Update to follow"'}; ${/\bago\b|Last seen/i.test(allText) ? 'an age present' : 'no age'}`,
      parkedTown === 'Parkedville, LA' && parkedEta === 'Stopped · 4h 15m drive left' && noTruck === 'Location not available' && badges === 0 && !/Update to follow/.test(allText) && !/\bago\b|Last seen/i.test(allText), f3)

    const idleHeads = (await page.locator('.fleet-idle-card thead th').allTextContents()).map(flat)
    const idleText = flat(await page.locator('.fleet-idle-card').first().textContent())
    const f5 = await shot(page, size, 'FT5', 'idle-table-no-last-seen')
    const phone = size.viewport.width < 640
    const idleLabels = phone ? (await page.locator('.fleet-idle-card tbody td').evaluateAll((tds) => [...new Set(tds.map((td) => td.getAttribute('data-label')))])) : idleHeads
    record(`FT5-${size.tag}`, 'Trucks without a load: Unit and Location only, no "Last seen" and no age',
      'columns ["Unit","Location"]; no "ago" in the table', `columns ${JSON.stringify(idleLabels)}; ${/\bago\b|Last seen/i.test(idleText) ? `an age present ("${idleText.slice(0, 120)}")` : 'no age'}`,
      JSON.stringify(idleLabels) === JSON.stringify(['Unit', 'Location']) && !/\bago\b|Last seen/i.test(idleText), f5)

    const sideways = phone ? await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) : 0
    if (phone) record(`FTx-${size.tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1', String(sideways), sideways <= 1)
  } catch (e) {
    record(`FT1-5-${size.tag}`, 'The table steps run', 'the steps run', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function panelRun(browser, size) {
  const { ctx, page } = await openPage(browser, size)
  try {
    await loadRow(page, LOAD.parked).locator('button.fleet-details-btn').click({ timeout: 8000 })
    const panel = page.locator('aside.fleet-panel')
    await panel.waitFor({ state: 'visible', timeout: 8000 })
    await page.waitForTimeout(300)
    const fact = async (dt) => {
      const d = panel.locator('dl.fleet-detail dt', { hasText: new RegExp(`^${dt}$`) }).first()
      return (await d.count()) ? flat(await d.locator('xpath=following-sibling::dd[1]').textContent()) : null
    }
    const got = { status: await fact('Status'), location: await fact('Current location'), movement: await fact('Moving or stopped'), eta: await fact('ETA') }
    const panelText = flat(await panel.textContent())
    const f4 = await shot(page, size, 'FT4', 'parked-truck-panel')
    record(`FT4-${size.tag}`, 'The parked truck\'s panel: its town, "Stopped", the drive left (no clock time); no age, no "Stale ELD", no "On time"',
      `Status "${WANT_STATUS[LOAD.parked]}"; Current location "Parkedville, LA"; "Stopped"; ETA starts "Stopped · 4h 15m drive left"; no "ago", "Last ELD position", "Stale ELD" or "On time"`,
      `${JSON.stringify(got)}${/\bago\b|Last ELD position|Stale ELD|Update to follow|On time/i.test(panelText) ? '; age, stale, "Update to follow" or "On time" present' : ''}`,
      got.status === WANT_STATUS[LOAD.parked] && got.location === 'Parkedville, LA' && got.movement === 'Stopped' && String(got.eta).startsWith('Stopped · 4h 15m drive left')
        && !/\bago\b|Last ELD position|Stale ELD|Update to follow|On time/i.test(panelText), f4)
  } catch (e) {
    record(`FT4-${size.tag}`, 'The parked truck\'s panel', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Fleet tracking table: status, miles, location, ${PHASE}`, '',
    `Build: ${DIST}. Made-up data only. ${new Date().toISOString()}`, '',
    '| Step | Check | Expected | Observed | Verdict | Screenshot |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${esc(r.step)} | ${esc(r.title)} | ${esc(r.expected)} | ${esc(r.observed)} | ${r.verdict} | ${esc(r.shotFile)} |`),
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
      await tableRun(browser, size)
      await panelRun(browser, size)
    }
  } finally {
    await browser.close()
    server.close()
  }
  record('FTx-errors', 'No page errors, nothing but GETs, the token always in its header', 'none; 0 requests without the token',
    `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; non-GETs ${JSON.stringify(nonGets)}; ${tokenMissing} without the token`,
    pageErrors.length === 0 && nonGets.length === 0 && tokenMissing === 0)
  const resultsFile = writeResults()
  console.log(`${TAG}: endpoints answered with {} (not part of the verdict): ${[...unanswered].sort().join(', ') || 'none'}`)
  const count = (v) => rows.filter((r) => r.verdict === v).length
  console.log(`${TAG}: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('BEFORE')} BEFORE; results ${resultsFile}; screenshots ${SHOTS}`)
  process.exit(exitCode)
}

main().catch((e) => {
  console.error(`${TAG}: aborted: ${e.stack || e}`)
  process.exit(1)
})
