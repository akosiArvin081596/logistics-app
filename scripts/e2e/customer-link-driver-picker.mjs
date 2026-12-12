#!/usr/bin/env node
// LogisX — the customer tracking link's driver picker, its "Open link", the Super Admin preview and the dashboard's
// shortcut, on made-up data only, at 1280 x 800 and 390 x 844.
//   CL0 the links page, no list saved: "Drivers on this link" reads every driver; "Open link" beside Regenerate and
//       Revoke points at the preview page in a new tab
//   CL1 Choose drivers opens with every active driver ticked; two unticked and saved go at once (the customer sees
//       less), the four names sent for C.H. Robinson, the list reads them
//   CL2 one ticked back: the save asks first ("Save the driver list?"), then sends the five
//   CL3 Show every driver asks, then sends null; the list reads every driver again
//   CL4 Open link opens the preview in a new tab: "Preview: what C.H. Robinson sees", the customer's loads and trucks
//       without a load as the server answers them; the preview is read with no token, never the public route
//   CL5 the preview with no active link says so, and shows no rows
//   CL6 the dashboard: a Super Admin with an active link sees "Open C.H. Robinson link" (to the preview); with none,
//       no shortcut; a Dispatcher sees none and never asks for the links
//   CLx no page errors; nothing but GETs and the list's PUT; at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served
// from 127.0.0.1 (--port, default 3195; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request
// is answered in the browser with made-up fixtures, every other host is aborted, and of the writes only the driver
// list's PUT is answered (in the browser, recorded for the checks).
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/customer-link-driver-picker.mjs
//   node scripts/e2e/customer-link-driver-picker.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of main: a row that can't pass there records BEFORE with what it
// saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this checkout's).
// --shots is an absolute folder outside the checkout (default ~/LogisX-replica/reports/cc/work/dec10-meeting/C/screens);
// the screenshots are named <phase>-<size>-<step>-<what it shows>.png and the results go to results-<phase>.md there.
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
const TAG = 'customer-link-driver-picker'
const PORT = Number(arg('--port') || 3195)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'C', 'screens'))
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
const SUPER_ADMIN = { id: 91401, username: 'qa-picker-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Picker Super Admin', companyName: '', mustChangePassword: false }
const DISPATCHER = { id: 91402, username: 'qa-picker-dispatcher', role: 'Dispatcher', driverName: '', email: '', fullName: 'QA Picker Dispatcher', companyName: '', mustChangePassword: false }
const NAMES = ['Driver QA One', 'Driver QA Two', 'Driver QA Three', 'Driver QA Four', 'Driver QA Five', 'Driver QA Six']
const byName = (a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0)
const SORTED = NAMES.slice().sort(byName)
const OPTIONS = SORTED.map((name) => ({ name, active: true }))
const KEPT = SORTED.filter((n) => n !== 'Driver QA Five' && n !== 'Driver QA Six')
const PREVIEW_PAGE = '/admin/customer-tracking-links/preview'
const LINKS_URL = '/api/admin/customer-track-links'
const DRIVERS_URL = `${LINKS_URL}/drivers`
const PREVIEW_URL = `${LINKS_URL}/preview`
const LINK = { id: 3, customer: 'chr', customerName: 'C.H. Robinson', active: true, createdAt: '2026-12-01T15:00:00Z', createdBy: 'qa-picker-superadmin', revokedAt: null, revokedBy: null, lastUsedAt: '2026-12-11T14:00:00Z' }
const everyView = () => ({ customer: 'chr', mode: 'every', chosen: [], options: OPTIONS.slice(), updatedAt: null, updatedBy: null })
const listView = (chosen) => ({ customer: 'chr', mode: 'list', chosen: chosen.slice().sort(byName), options: OPTIONS.slice(), updatedAt: '2026-12-11T15:00:00Z', updatedBy: 'qa-picker-superadmin' })
const linksAnswer = (state) => ({
  enabled: true,
  customer: { key: 'chr', name: 'C.H. Robinson' },
  denyListLoaded: true,
  active: state.active ? LINK : null,
  links: state.active ? [LINK] : [],
  settings: { showDriverAndHours: true, showIdleTrucks: true, dayOffRuleActive: false, updatedAt: '2026-12-10T15:00:00Z', updatedBy: 'qa-picker-superadmin' },
  drivers: state.drivers,
  heldSince: null,
})
const hos = (text) => ({ available: true, text, needsBreak: false, needsReset: false, drive: '5h 30m', shift: '8h 0m', cycle: '40h 0m', dutyStatus: null, driving: null })
const NOT_AVAILABLE = { available: false, text: 'Hours not available' }
const loadRow = (load, driver, status, statusClass, location) => ({
  cells: { load, driver, location, status, miles: '120 mi', eta: 'Dec 11, 2:00 PM CST', hos: 'Drive 5h 30m · Shift 8h 0m · Cycle 40h 0m' },
  statusClass, late: false, stale: false, fixAgeMinutes: 3, position: null, movement: 'moving', onTime: true, notes: '',
  origin: 'Peoria, IL', destination: 'Joliet, IL', pickupAppointment: 'Dec 11, 8:00 AM CST', deliveryAppointment: 'Dec 11, 3:00 PM CST',
  route: [], trackUrl: `/track/${load}`, driver, hos: hos('Drive 5h 30m · Shift 8h 0m · Cycle 40h 0m'),
})
// The customer's page as the server answers it (names on, trucks without a load on): the preview's answer.
const FLEET_ANSWER = {
  updatedAt: '2026-12-11T15:00:00Z',
  refreshSeconds: 60,
  note: "ETAs don't include required breaks.",
  columns: [['load', 'Load #'], ['driver', 'Driver'], ['location', 'Current location'], ['status', 'Status'], ['miles', 'Miles remaining'], ['eta', 'ETA'], ['hos', 'Hours of service']],
  rows: [
    loadRow('100000001', 'Driver QA One', 'In Transit', 'in_transit', 'Springfield, IL'),
    loadRow('100000002', 'Driver QA Two', 'Assigned', 'not_started', 'Bloomington, IL'),
  ],
  idleTrucks: {
    available: true,
    rows: [
      { driver: 'Driver QA Three', location: 'Peoria, IL', lastSeenHours: 2, status: 'No load', hos: NOT_AVAILABLE },
      { driver: 'Driver QA Four', location: 'Location not available', lastSeenHours: null, status: 'No load', hos: NOT_AVAILABLE },
    ],
  },
}
const HEADERS = ['Load ID', 'Driver', 'Job Status', 'Pickup Address', 'Drop-off Address']
const DASHBOARD = {
  timestamp: '2026-12-11T15:00:00.000Z',
  hiddenLoads: [],
  kpis: { activeLoads: 0, unassignedLoads: 0, completedThisWeek: 0, completedThisMonth: 0, fleetUtilization: { assigned: 0, total: 0 }, revenue: { total: 0, paid: 0, pending: 0 } },
  unassignedJobs: [], jobTrackingHeaders: HEADERS, completedHeaders: HEADERS, activeJobs: [], completedJobs: [],
  fleet: [], drivers: NAMES.slice(), driverQueues: {},
}

// Each browser context's own made-up server state.
function newState(over = {}) {
  return { user: SUPER_ADMIN, active: true, drivers: everyView(), preview: 'ok', puts: [], previewHeaders: [], publicCalls: 0, linksGets: 0, ...over }
}
function answerGet(state, pathname, headers) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: state.user, appTimeZone: 'America/New_York' })
  if (pathname === LINKS_URL) {
    state.linksGets++
    return state.user.role === 'Super Admin' ? ok(linksAnswer(state)) : { status: 403, body: { error: 'Forbidden' } }
  }
  if (pathname === PREVIEW_URL) {
    state.previewHeaders.push(Object.keys(headers).map((k) => k.toLowerCase()))
    if (state.preview === 'none') return { status: 404, body: { error: 'This customer has no active link.', code: 'NO_ACTIVE_LINK' } }
    return ok(FLEET_ANSWER)
  }
  if (pathname === '/api/public/fleet-track') { state.publicCalls++; return { status: 404, body: { error: 'not_found' } } }
  if (pathname === '/api/dashboard') return ok(DASHBOARD)
  if (pathname === '/api/admin/driver-performance/weeks') return { status: 404, body: { error: 'Not found', code: 'FEATURE_OFF' } }
  if (pathname === '/api/load-ratings/averages') return ok({ averages: {} })
  if (pathname === '/api/truck-assignments') return ok({ assignments: [] })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-picker-no-key' })
  if (pathname === '/api/locations/latest') return ok({ locations: [] })
  if (pathname === '/api/dispatch-notifications') return ok({ notifications: [], unreadCount: 0 })
  if (pathname === '/api/admin/deleted-loads') return ok({ loads: [], count: 0 })
  return null
}

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the customer link driver picker check"}')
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
const otherWrites = []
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
async function openContext(browser, size, state) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() === 'PUT' && u.pathname === DRIVERS_URL) {
      let body = null
      try { body = JSON.parse(req.postData() || 'null') } catch { body = null }
      state.puts.push(body)
      const drivers = body && body.drivers === null ? { ...everyView(), updatedAt: '2026-12-11T15:05:00Z', updatedBy: 'qa-picker-superadmin' } : listView(Array.isArray(body && body.drivers) ? body.drivers : [])
      state.drivers = drivers
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ drivers, changed: true }) })
    }
    if (req.method() !== 'GET') { otherWrites.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"not answered in this check"}' }) }
    const out = answerGet(state, u.pathname, req.headers())
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  ctx.on('page', (p) => p.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`)))
  const page = await ctx.newPage()
  return { ctx, page }
}
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const drivers = (page) => page.locator('[data-testid="ctl-drivers"]')
const summary = async (page) => clean(await drivers(page).locator('.ctl-drivers-now').first().textContent())
const picker = (page) => drivers(page).locator('.ctl-picker')
const boxOf = (page, name) => picker(page).locator('label', { hasText: name }).locator('input[type="checkbox"]')
const dialog = (page) => page.locator('.confirm-dialog[role="dialog"]')
async function tickedNames(page) {
  const labels = picker(page).locator('label.ctl-picker-item')
  const out = []
  for (let i = 0; i < (await labels.count()); i++) {
    const l = labels.nth(i)
    if (await l.locator('input').isChecked()) out.push(clean(await l.locator('.ctl-picker-name').textContent()))
  }
  return out
}
async function openLinksPage(page) {
  await page.goto(`${BASE}/admin/customer-tracking-links`, { waitUntil: 'domcontentloaded' })
  await drivers(page).waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
}
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ---------------------------------------------------------------- the steps
async function pickerRun(browser, size) {
  const state = newState()
  const { ctx, page } = await openContext(browser, size, state)
  try {
    await openLinksPage(page)
    const open = page.locator('[data-testid="ctl-open-link"]')
    const s0 = await summary(page)
    const href = (await open.count()) ? await open.getAttribute('href') : null
    const target = (await open.count()) ? await open.getAttribute('target') : null
    const f0 = await shot(page, size, 'CL0', 'no-list-every-driver-open-link')
    record(`CL0-${size.tag}`, 'No list saved: every driver; "Open link" beside Regenerate and Revoke, to the preview in a new tab',
      `"Every driver: no list saved."; Open link href ${PREVIEW_PAGE} target _blank; Regenerate and Revoke shown`,
      `"${s0}"; href ${href} target ${target}; Regenerate ${await page.getByRole('button', { name: 'Regenerate' }).count()}, Revoke ${await page.getByRole('button', { name: 'Revoke' }).count()}`,
      s0 === 'Every driver: no list saved.' && href === PREVIEW_PAGE && target === '_blank'
        && (await page.getByRole('button', { name: 'Regenerate' }).count()) === 1 && (await page.getByRole('button', { name: 'Revoke' }).count()) === 1, f0)

    await drivers(page).getByRole('button', { name: 'Choose drivers' }).click({ timeout: 8000 })
    await settle(page)
    const opened = await tickedNames(page)
    await boxOf(page, 'Driver QA Five').uncheck()
    await boxOf(page, 'Driver QA Six').uncheck()
    const fPick = await shot(page, size, 'CL1', 'picker-two-unticked')
    await picker(page).getByRole('button', { name: 'Save list' }).click()
    await settle(page)
    const asked1 = await dialog(page).count()
    const s1 = await summary(page)
    const wantS1 = `4 drivers: ${KEPT.join(', ')}`
    const f1 = await shot(page, size, 'CL1', 'four-saved-at-once')
    record(`CL1-${size.tag}`, 'Choose drivers opens on every active driver; two unticked and saved at once (the customer sees less)',
      `opened ticked [${SORTED.join(', ')}]; no confirmation; PUT {customer:"chr", drivers:[${KEPT.join(', ')}]}; "${wantS1}"`,
      `opened ticked [${opened.join(', ')}]; confirmation ${asked1}; PUT ${JSON.stringify(state.puts[0])}; "${s1}"`,
      same(opened, SORTED) && asked1 === 0 && same(state.puts[0], { customer: 'chr', drivers: KEPT }) && s1 === wantS1, `${fPick}, ${f1}`)

    await drivers(page).getByRole('button', { name: 'Choose drivers' }).click({ timeout: 8000 })
    await settle(page)
    await boxOf(page, 'Driver QA Five').check()
    await picker(page).getByRole('button', { name: 'Save list' }).click()
    await settle(page)
    const title2 = (await dialog(page).count()) ? clean(await dialog(page).locator('h3').textContent()) : ''
    const message2 = (await dialog(page).count()) ? clean(await dialog(page).locator('p').first().textContent()) : ''
    const putsBefore = state.puts.length
    const f2a = await shot(page, size, 'CL2', 'add-one-asks-first')
    if (await dialog(page).count()) await dialog(page).locator('.confirm-actions button').nth(1).click()
    await settle(page)
    const five = SORTED.filter((n) => n !== 'Driver QA Six')
    const s2 = await summary(page)
    const f2b = await shot(page, size, 'CL2', 'five-saved')
    record(`CL2-${size.tag}`, 'One ticked back: the save asks first, naming who is added, then sends the five',
      `"Save the driver list?" naming Driver QA Five, nothing sent before the answer; then PUT [${five.join(', ')}]; "5 drivers: ..."`,
      `"${title2}" / "${message2}"; sent before the answer ${putsBefore - 1}; PUT ${JSON.stringify(state.puts[1])}; "${s2}"`,
      title2 === 'Save the driver list?' && /Driver QA Five/.test(message2) && putsBefore === 1 && same(state.puts[1], { customer: 'chr', drivers: five }) && s2.startsWith('5 drivers: '), `${f2a}, ${f2b}`)

    await drivers(page).getByRole('button', { name: 'Show every driver' }).click({ timeout: 8000 })
    await settle(page)
    const title3 = (await dialog(page).count()) ? clean(await dialog(page).locator('h3').textContent()) : ''
    const f3a = await shot(page, size, 'CL3', 'show-every-driver-asks')
    if (await dialog(page).count()) await dialog(page).locator('.confirm-actions button').nth(1).click()
    await settle(page)
    const s3 = await summary(page)
    const f3b = await shot(page, size, 'CL3', 'every-driver-again')
    record(`CL3-${size.tag}`, 'Show every driver asks, then sends null; the list reads every driver again',
      '"Show every driver?"; PUT {customer:"chr", drivers:null}; "Every driver: no list saved."',
      `"${title3}"; PUT ${JSON.stringify(state.puts[2])}; "${s3}"`,
      title3 === 'Show every driver?' && same(state.puts[2], { customer: 'chr', drivers: null }) && s3 === 'Every driver: no list saved.', `${f3a}, ${f3b}`)

    if (size.viewport.width < 640) {
      await drivers(page).getByRole('button', { name: 'Choose drivers' }).click({ timeout: 8000 })
      await settle(page)
      const wide = await sideways(page)
      const fx = await shot(page, size, 'CLx', 'picker-open-at-390')
      record(`CLx-${size.tag}-links-scroll`, 'At 390 the links page with the picker open has no sideways scroll', 'scrollWidth - innerWidth <= 1', String(wide), wide <= 1, fx)
    }
  } catch (e) {
    record(`CL0-3-${size.tag}`, 'The picker runs', 'the steps run', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function previewRun(browser, size) {
  const state = newState()
  const { ctx, page } = await openContext(browser, size, state)
  try {
    await openLinksPage(page)
    const [popup] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }), page.locator('[data-testid="ctl-open-link"]').click()])
    await popup.waitForLoadState('domcontentloaded')
    await popup.locator('[data-testid="fleet-preview-line"]').waitFor({ state: 'visible', timeout: 15000 })
    await popup.locator('.fleet-table').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(popup)
    const line = clean(await popup.locator('[data-testid="fleet-preview-line"] strong').textContent())
    const loadRows = await popup.locator('.fleet-list-card:not(.fleet-idle-card) tbody tr').count()
    const idleText = clean(await popup.locator('.fleet-idle-card').textContent())
    const tokenSent = state.previewHeaders.some((h) => h.includes('x-fleet-track-token'))
    const f4 = await shot(popup, size, 'CL4', 'preview-what-chr-sees')
    record(`CL4-${size.tag}`, 'Open link opens the preview in a new tab: the line, the customer\'s loads and trucks without a load, read with no token',
      `${new URL(popup.url()).pathname} = ${PREVIEW_PAGE}; "Preview: what C.H. Robinson sees"; 2 load rows; Driver QA Three and Four under trucks without a load; no token header; no public route call`,
      `${new URL(popup.url()).pathname}; "${line}"; ${loadRows} load rows; idle card "${idleText.slice(0, 120)}"; preview reads ${state.previewHeaders.length}, token sent ${tokenSent}; public calls ${state.publicCalls}`,
      new URL(popup.url()).pathname === PREVIEW_PAGE && line === 'Preview: what C.H. Robinson sees' && loadRows === 2 && /Driver QA Three/.test(idleText) && /Driver QA Four/.test(idleText)
        && state.previewHeaders.length >= 1 && !tokenSent && state.publicCalls === 0, f4)
    if (size.viewport.width < 640) {
      const wide = await sideways(popup)
      record(`CLx-${size.tag}-preview-scroll`, 'At 390 the preview has no sideways scroll', 'scrollWidth - innerWidth <= 1', String(wide), wide <= 1)
    }
    await popup.close()
  } catch (e) {
    record(`CL4-${size.tag}`, 'The preview opens', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
  const none = newState({ preview: 'none' })
  const second = await openContext(browser, size, none)
  try {
    await second.page.goto(`${BASE}${PREVIEW_PAGE}`, { waitUntil: 'domcontentloaded' })
    await second.page.locator('.fleet-message-title').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(second.page)
    const said = clean(await second.page.locator('.fleet-message-title').first().textContent())
    const tables = await second.page.locator('.fleet-table').count()
    const f5 = await shot(second.page, size, 'CL5', 'preview-no-active-link')
    record(`CL5-${size.tag}`, 'The preview with no active link says so and shows no rows',
      '"C.H. Robinson has no active link, so the customer sees nothing."; no table', `"${said}"; ${tables} table(s)`,
      said === 'C.H. Robinson has no active link, so the customer sees nothing.' && tables === 0, f5)
  } catch (e) {
    record(`CL5-${size.tag}`, 'The preview with no active link', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await second.ctx.close()
  }
}

async function dashboardRun(browser, size) {
  const cases = [
    ['active', newState(), true],
    ['no-link', newState({ active: false }), false],
    ['dispatcher', newState({ user: DISPATCHER }), false],
  ]
  for (const [label, state, want] of cases) {
    const { ctx, page } = await openContext(browser, size, state)
    try {
      await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' })
      await page.locator('[role="tab"]', { hasText: 'Job Board' }).first().waitFor({ state: 'visible', timeout: 15000 })
      await settle(page)
      const link = page.locator('[data-testid="customer-link-shortcut"]')
      const shown = (await link.count()) > 0 && (await link.first().isVisible())
      const href = shown ? await link.first().getAttribute('href') : null
      const text = shown ? clean(await link.first().textContent()) : ''
      const f6 = await shot(page, size, 'CL6', `dashboard-${label}`)
      const expected = want ? `"Open C.H. Robinson link" to ${PREVIEW_PAGE}` : label === 'dispatcher' ? 'no shortcut, and no read of the links' : 'no shortcut'
      record(`CL6-${size.tag}-${label}`, `The dashboard's shortcut: ${label === 'active' ? 'a Super Admin with an active link' : label === 'no-link' ? 'a Super Admin with no active link' : 'a Dispatcher'}`,
        expected, `shown ${shown}${shown ? ` "${text}" href ${href}` : ''}; links reads ${state.linksGets}`,
        want ? shown && text === 'Open C.H. Robinson link' && href === PREVIEW_PAGE : !shown && (label !== 'dispatcher' || state.linksGets === 0), f6)
    } catch (e) {
      record(`CL6-${size.tag}-${label}`, 'The dashboard\'s shortcut', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
    } finally {
      await ctx.close()
    }
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Customer link driver picker, preview and shortcut, ${PHASE}`, '',
    `Build: ${DIST}. Made-up data only. ${new Date().toISOString()}`, '',
    '| Step | Check | Expected | Observed | Verdict | Screenshot |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${cell(r.step)} | ${cell(r.title)} | ${cell(r.expected)} | ${cell(r.observed)} | ${r.verdict} | ${cell(r.shotFile)} |`),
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
      await pickerRun(browser, size)
      await previewRun(browser, size)
      await dashboardRun(browser, size)
    }
  } finally {
    await browser.close()
    server.close()
  }
  record('CLx-errors', 'No page errors; nothing but GETs and the driver list\'s PUT', 'none', `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; other writes ${JSON.stringify(otherWrites)}`,
    pageErrors.length === 0 && otherWrites.length === 0)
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
