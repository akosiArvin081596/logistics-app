#!/usr/bin/env node
// LogisX — the Super Admin "Cancelled loads" page and its Active Loads link, on made-up data only, at 1280 x 800 and
// 390 x 844. As a made-up Super Admin:
//   CL0 Active Loads: "Cancelled loads (N)" beside "Deleted loads" when the route answers rows, and it opens the page
//   CL1 Active Loads with the list switched off (404 FEATURE_OFF): no link, "Deleted loads" still shown
//   CL2 the page: the plan's columns in order (cards at 390), one row per load as sent, "Not recorded" for each blank,
//       the shared login named as the login, "Also deleted", the source note under each reason
//   CL3 rate con: View for a listed viewer opens the load-detail tile, which asks GET /api/loads/<id>/ratecon.pdf; an
//       account the viewer list leaves out sees "Limited to the owner" and the server's sentence, and asks nothing
//   CL4 switched off (404 FEATURE_OFF), reached by its URL: the off line naming Data issues, and no list
//   CL5 refusals: 503 SHEET_UNREADABLE and RECORDS_UNREADABLE in the server's words with Retry; a 403 reads "Only a
//       Super Admin can see cancelled loads." (the route's own 403 says only "Forbidden")
//   CL6 a list only: the page's only controls are View and Retry; no Restore, Revive, Un-cancel, Edit or Export
//   CLx only GETs sent, no page errors, and at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served
// from 127.0.0.1 (--port, default 3197; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api
// request is answered in the browser with made-up fixtures, every other host is aborted, and nothing but GETs is
// answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/cancelled-loads-page.mjs
//   node scripts/e2e/cancelled-loads-page.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of main: a row that can't pass there records BEFORE with what it
// saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this checkout's).
// --shots is an absolute folder outside the checkout (default ~/LogisX-replica/reports/cc/work/cancelled-loads-1210/screens);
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
const TAG = 'cancelled-loads-page'
const PORT = Number(arg('--port') || 3197)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'cancelled-loads-1210', 'screens'))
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
const SUPER_ADMIN = { id: 91302, username: 'qa-cancelled-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Cancelled Super Admin', companyName: '', mustChangePassword: false }
const ROUTE = '/api/admin/cancelled-loads'
const NOT_RECORDED = 'Not recorded'
const SHARED = 'super_admin · shared login, person not recorded'
const OWNER_LINE = 'Viewing rate cons is limited to the owner.'
const OFF_LINE = 'The cancelled loads list is switched off. A Super Admin turns it on in Data issues.'
const NOTE = {
  'cancel-button': 'Cancel button',
  'status-override': 'Status override',
  'driver-status': 'Driver status screen',
  'changed-after': "Changed after its last recorded cancel, so this cancel wasn't recorded",
  none: 'No record: cancelled before the app kept cancel records, or by editing the sheet',
}
const row = (o) => ({
  loadId: '', hasLoadId: false, rowIndex: 0, recordedBy: 'none', cancelledAt: '', cancelledDay: '', cancelledBy: '', cancelledByRole: '',
  cancelledBySharedLogin: false, reason: '', driver: '', pickup: '', dropoff: '', pickupAt: '', alsoDeleted: false, ...o,
})
// As the route sends them: recorded cancels newest first, then the rest by sheet row, newest first.
const LOADS = [
  row({ loadId: 'QA-7701', hasLoadId: true, rowIndex: 41, recordedBy: 'cancel-button', cancelledAt: '2026-11-20T15:05:00Z', cancelledDay: '2026-11-20',
    cancelledBy: 'super_admin', cancelledByRole: 'Super Admin', cancelledBySharedLogin: true, reason: 'Made-up reason: the shipper closed early',
    driver: 'Driver QA One', pickup: 'Springfield, IL', dropoff: 'Riverton, WY', pickupAt: '11/21/2026 08:00', alsoDeleted: true }),
  row({ loadId: 'QA-7702', hasLoadId: true, rowIndex: 33, recordedBy: 'status-override', cancelledAt: '2026-07-14T13:30:00Z', cancelledDay: '2026-07-14',
    cancelledBy: 'qa-admin-two', cancelledByRole: 'Super Admin', reason: 'Made-up reason: the broker withdrew the load', driver: 'Driver QA Two' }),
  row({ loadId: 'QA-7703', hasLoadId: true, rowIndex: 30, recordedBy: 'driver-status', cancelledAt: '2026-06-30T18:00:00Z', cancelledDay: '2026-06-30' }),
  row({ loadId: 'QA-7704', hasLoadId: true, rowIndex: 25, recordedBy: 'none' }),
  row({ rowIndex: 12, recordedBy: 'changed-after' }),
]
// What each row shows, in the app zone (US Eastern): [load number, date, time, cancelled by, reason, note].
const SHOWN = [
  ['QA-7701', 'Nov 20, 2026', '10:05 AM EST', SHARED, 'Made-up reason: the shipper closed early', NOTE['cancel-button']],
  ['QA-7702', 'Jul 14, 2026', '9:30 AM EDT', 'qa-admin-two', 'Made-up reason: the broker withdrew the load', NOTE['status-override']],
  ['QA-7703', 'Jun 30, 2026', '2:00 PM EDT', NOT_RECORDED, NOT_RECORDED, NOTE['driver-status']],
  ['QA-7704', NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOTE.none],
  ['No load ID', NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOT_RECORDED, NOTE['changed-after']],
]
const BLANKS = SHOWN.flat().filter((v) => v === NOT_RECORDED).length
const WITH_ID = LOADS.filter((l) => l.hasLoadId).length
const COLUMNS = ['Cancelled date', 'Time', 'Cancelled by', 'Reason', 'Load number', 'Rate confirmation', 'Driver', 'Route', 'Pickup']
const CARD_LABELS = ['Cancelled date', 'Time', 'Cancelled by', 'Reason', 'Rate con', 'Driver', 'Route', 'Pickup']
const SHEET_WORDS = "Job Tracking could not be read, so the cancelled loads can't be listed. Try again in a moment."
const RECORDS_WORDS = "The app's cancel records could not be read, so the cancelled loads can't be listed. Try again in a moment."
const ANSWERS = {
  rows: { status: 200, body: { loads: LOADS, count: LOADS.length, rateCon: { canView: true, note: '' } } },
  limited: { status: 200, body: { loads: LOADS, count: LOADS.length, rateCon: { canView: false, note: OWNER_LINE } } },
  off: { status: 404, body: { error: 'The cancelled loads list is switched off on this server.', code: 'FEATURE_OFF' } },
  sheet: { status: 503, body: { error: SHEET_WORDS, code: 'SHEET_UNREADABLE' } },
  records: { status: 503, body: { error: RECORDS_WORDS, code: 'RECORDS_UNREADABLE' } },
  forbidden: { status: 403, body: { error: 'Forbidden' } },
}
const DASHBOARD = {
  timestamp: '2026-11-21T15:00:00.000Z',
  hiddenLoads: [],
  kpis: { activeLoads: 0, unassignedLoads: 0, completedThisWeek: 0, completedThisMonth: 0, fleetUtilization: { assigned: 0, total: 0 }, revenue: { total: 0, paid: 0, pending: 0 } },
  unassignedJobs: [], jobTrackingHeaders: ['Load ID', 'Driver', 'Job Status'], completedHeaders: ['Load ID', 'Driver', 'Job Status'],
  activeJobs: [], completedJobs: [], fleet: [], drivers: ['Driver QA One', 'Driver QA Two'], driverQueues: {},
}

function answerGet(pathname, scenario) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === ROUTE) return ANSWERS[scenario]
  if (/^\/api\/loads\/[^/]+\/ratecon\.pdf$/.test(pathname)) return { status: 404, body: { error: 'No rate con on file.' } }
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: 'America/New_York' })
  if (pathname === '/api/dashboard') return ok(DASHBOARD)
  if (pathname === '/api/load-ratings/averages') return ok({ averages: {} })
  if (pathname === '/api/truck-assignments') return ok({ assignments: [] })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-cancelled-no-key' })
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
    res.end('{"error":"not served by the Cancelled loads check"}')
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
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const isPhone = (size) => size.viewport.width < 640
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }
async function until(page, test, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await test()) return true
    await page.waitForTimeout(100)
  }
  return false
}

// One browser context per scenario: `asked` lists every /api GET it sent, as "GET <path>".
async function openContext(browser, size, scenario) {
  const phone = isPhone(size)
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  const asked = []
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') { nonGets.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' }) }
    asked.push(`GET ${u.pathname}`)
    const out = answerGet(u.pathname, scenario)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag} ${scenario}: ${String(e.message || e).slice(0, 200)}`))
  return { ctx, page, asked }
}
const panel = (page) => page.locator('[role="tabpanel"][data-state="active"]')
const listPage = (page) => page.locator('.cancelled-loads-page')
async function openActiveLoads(page) {
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' })
  await page.locator('[role="tab"]', { hasText: 'Active Loads' }).first().click({ timeout: 15000 })
  await panel(page).locator('.dash-search-bar').first().waitFor({ state: 'visible', timeout: 15000 })
}
async function openList(page) {
  await page.goto(`${BASE}/admin/cancelled-loads`, { waitUntil: 'domcontentloaded' })
  await listPage(page).locator('h2', { hasText: 'Cancelled loads' }).first().waitFor({ state: 'visible', timeout: 15000 })
}
async function sideways(page, size) {
  return isPhone(size) ? page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) : 0
}
async function scrollRow(page, size, step) {
  if (!isPhone(size)) return
  const over = await sideways(page, size)
  record(`${step}-${size.tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1', String(over), over <= 1)
}
async function linkText(page, cls) {
  const l = panel(page).locator(`a.${cls}`)
  return (await l.count()) ? norm(await l.first().textContent()) : ''
}
const routeAsks = (asked) => asked.filter((a) => a === `GET ${ROUTE}`).length

// ---------------------------------------------------------------- the steps
async function linkRun(browser, size) {
  const { ctx, page, asked } = await openContext(browser, size, 'rows')
  try {
    await openActiveLoads(page)
    await panel(page).locator('a.cancelled-loads-link').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const text = await linkText(page, 'cancelled-loads-link')
    const deleted = await linkText(page, 'deleted-loads-link')
    const f = await shot(page, size, 'CL0', 'active-loads-link')
    record(`CL0-${size.tag}`, 'Active Loads: the link names N, beside Deleted loads',
      `"Cancelled loads (${LOADS.length})" beside "Deleted loads (0)", after a GET of ${ROUTE}`,
      `"${text}" beside "${deleted}"; ${routeAsks(asked)} GET(s) of the route`,
      text === `Cancelled loads (${LOADS.length})` && deleted === 'Deleted loads (0)' && routeAsks(asked) >= 1, f)
    await panel(page).locator('a.cancelled-loads-link').first().click({ timeout: 8000 })
    const opened = await until(page, async () => new URL(page.url()).pathname === '/admin/cancelled-loads' && (await listPage(page).locator('h2', { hasText: 'Cancelled loads' }).count()) > 0)
    record(`CL0-${size.tag}-open`, 'The link opens the Cancelled loads page', '/admin/cancelled-loads with its heading', `${new URL(page.url()).pathname}${opened ? ', heading shown' : ', no heading'}`, opened)
    await scrollRow(page, size, 'CL0')
  } catch (e) {
    record(`CL0-${size.tag}`, 'Active Loads: the link', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function linkOffRun(browser, size) {
  const { ctx, page, asked } = await openContext(browser, size, 'off')
  try {
    await openActiveLoads(page)
    await panel(page).locator('a.deleted-loads-link').first().waitFor({ state: 'visible', timeout: 15000 })
    await until(page, async () => routeAsks(asked) >= 1)
    await settle(page)
    const links = await panel(page).locator('a.cancelled-loads-link').count()
    const deleted = await linkText(page, 'deleted-loads-link')
    const f = await shot(page, size, 'CL1', 'active-loads-switched-off-no-link')
    record(`CL1-${size.tag}`, 'Active Loads with the list switched off: no link',
      `no "Cancelled loads" link after the route's 404 FEATURE_OFF; "Deleted loads (0)" still shown`,
      `${links} link(s); "${deleted}"; ${routeAsks(asked)} GET(s) of the route`,
      links === 0 && deleted === 'Deleted loads (0)' && routeAsks(asked) >= 1, f)
  } catch (e) {
    record(`CL1-${size.tag}`, 'Active Loads with the list switched off', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function listRun(browser, size) {
  const { ctx, page, asked } = await openContext(browser, size, 'rows')
  try {
    await openList(page)
    const phone = isPhone(size)
    const item = phone ? listPage(page).locator('.cl-card') : listPage(page).locator('tbody tr')
    await item.first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const texts = (await item.allTextContents()).map(norm)
    const heads = phone ? [] : (await listPage(page).locator('thead th').allTextContents()).map(norm)
    const labels = phone ? (await item.first().locator('dt').allTextContents()).map(norm) : []
    const misses = (await listPage(page).locator('.cl-missing').allTextContents()).map(norm)
    const chips = (await listPage(page).locator('.cl-chip').allTextContents()).map(norm)
    const rowOk = SHOWN.map((want, i) => !!texts[i] && texts[i].startsWith(phone ? want[0] : want[1]) && want.every((w) => texts[i].includes(w)))
    const f = await shot(page, size, 'CL2', phone ? 'cards' : 'table')
    record(`CL2-${size.tag}-columns`, phone ? 'Cards: headed by the load number, every field labelled in the plan\'s order' : 'The plan\'s columns, in order',
      phone ? CARD_LABELS.join(' / ') : COLUMNS.join(' / '), phone ? labels.join(' / ') : heads.join(' / '),
      phone ? same(labels, CARD_LABELS) : same(heads, COLUMNS), f)
    record(`CL2-${size.tag}-rows`, 'One row per load as sent, with its date, time, who, reason and source note',
      `${SHOWN.length} rows: ${SHOWN.map((s) => s[0]).join(', ')}`, `${texts.length} rows; matched ${rowOk.map((v, i) => `${SHOWN[i][0]}=${v ? 'yes' : 'no'}`).join(', ')}`,
      texts.length === SHOWN.length && rowOk.every(Boolean), f)
    record(`CL2-${size.tag}-blanks`, 'Every blank reads "Not recorded", dimmed; the shared login is named as the login; "Also deleted" once',
      `${BLANKS} dimmed "Not recorded"; "${SHARED}"; one "Also deleted" chip`,
      `${misses.length} dimmed (${[...new Set(misses)].join(' | ')}); shared login ${texts.some((t) => t.includes(SHARED)) ? 'shown' : 'missing'}; chips ${JSON.stringify(chips)}`,
      misses.length === BLANKS && misses.every((m) => m === NOT_RECORDED) && texts.some((t) => t.includes(SHARED)) && same(chips, ['Also deleted']), f)

    const controls = [...new Set((await listPage(page).locator('button, [role="button"], a').allTextContents()).map(norm))].sort()
    const offered = controls.filter((c) => /\b(restore|revive|un-?cancel|edit|export)\b/i.test(c))
    record(`CL6-${size.tag}`, 'A list only: no Restore, Revive, Un-cancel, Edit or Export control',
      'controls: Back to the dashboard, View, Retry at most', `controls ${JSON.stringify(controls)}`,
      offered.length === 0 && controls.every((c) => ['View', 'Retry', 'Back to the dashboard'].includes(c)))

    const views = await listPage(page).getByRole('button', { name: /^View the rate con for load / }).count()
    await listPage(page).locator('button[aria-label="View the rate con for load QA-7701"]').first().click({ timeout: 8000 })
    const dialog = page.locator('[role="dialog"]')
    await dialog.first().waitFor({ state: 'visible', timeout: 8000 })
    const fetched = await until(page, async () => asked.includes('GET /api/loads/QA-7701/ratecon.pdf'))
    const told = await until(page, async () => (await dialog.first().getByText('No rate con on file').count()) > 0, 8000)
    const dialogTitle = norm(await dialog.first().locator('h2').first().textContent().catch(() => ''))
    const f3 = await shot(page, size, 'CL3', 'view-opens-rate-con-tile')
    record(`CL3-${size.tag}-view`, 'A listed viewer: View on each row with a Load ID opens the load-detail tile for that load',
      `${WITH_ID} View buttons; the dialog "QA-7701" asks GET /api/loads/QA-7701/ratecon.pdf and shows "No rate con on file" for its 404`,
      `${views} View buttons; dialog "${dialogTitle}"; asked ${fetched ? 'yes' : 'no'}; "No rate con on file" ${told ? 'shown' : 'not shown'}`,
      views === WITH_ID && dialogTitle === 'QA-7701' && fetched && told, f3)
    await page.keyboard.press('Escape')
    await dialog.first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await scrollRow(page, size, 'CL2')
  } catch (e) {
    record(`CL2-${size.tag}`, 'The page lists the loads', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function limitedRun(browser, size) {
  const { ctx, page, asked } = await openContext(browser, size, 'limited')
  try {
    await openList(page)
    await (isPhone(size) ? listPage(page).locator('.cl-card') : listPage(page).locator('tbody tr')).first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const views = await listPage(page).getByRole('button', { name: /^View/ }).count()
    const limited = (await listPage(page).locator('.cl-dim').allTextContents()).map(norm).filter((t) => t === 'Limited to the owner').length
    const note = norm(await listPage(page).locator('.cl-ratecon-note').first().textContent().catch(() => ''))
    const pdfAsks = asked.filter((a) => /ratecon\.pdf$/.test(a)).length
    const f = await shot(page, size, 'CL3', 'limited-to-the-owner')
    record(`CL3-${size.tag}-limited`, 'An account the viewer list leaves out: no View, "Limited to the owner", the server\'s sentence once, nothing asked',
      `0 View; ${LOADS.length} "Limited to the owner"; "${OWNER_LINE}"; 0 rate-con requests`,
      `${views} View; ${limited} "Limited to the owner"; "${note}"; ${pdfAsks} rate-con request(s)`,
      views === 0 && limited === LOADS.length && note === OWNER_LINE && pdfAsks === 0, f)
  } catch (e) {
    record(`CL3-${size.tag}-limited`, 'Limited to the owner', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function offRun(browser, size) {
  const { ctx, page, asked } = await openContext(browser, size, 'off')
  try {
    await openList(page)
    await listPage(page).locator('.cl-off').first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const line = norm(await listPage(page).locator('.cl-off').first().textContent())
    const listed = await listPage(page).locator('table, .cl-card, .cl-desc, .load-error').count()
    const f = await shot(page, size, 'CL4', 'switched-off-line')
    record(`CL4-${size.tag}`, 'Switched off, reached by its URL: the off line naming Data issues, and no list',
      `"${OFF_LINE}"; no table, card, intro or error`, `"${line}"; ${listed} list element(s); ${routeAsks(asked)} GET(s) of the route`,
      line === OFF_LINE && listed === 0 && routeAsks(asked) >= 1, f)
    await scrollRow(page, size, 'CL4')
  } catch (e) {
    record(`CL4-${size.tag}`, 'Switched off', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function refusalRun(browser, size, scenario, words) {
  const { ctx, page } = await openContext(browser, size, scenario)
  try {
    await openList(page)
    const err = listPage(page).locator('.load-error')
    await err.first().waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const text = norm(await err.first().textContent())
    const retry = await err.first().getByRole('button', { name: 'Retry' }).count()
    const blanks = await listPage(page).locator('.cl-missing').count()
    const f = await shot(page, size, 'CL5', `${scenario}-words`)
    const answer = [ANSWERS[scenario].status, ANSWERS[scenario].body.code].filter(Boolean).join(' ')
    record(`CL5-${size.tag}-${scenario}`, `${answer}: the page's words, with Retry, and no "Not recorded" rows`,
      `"${words}" and Retry`, `"${text}"; Retry ${retry}; ${blanks} "Not recorded"`,
      text.startsWith(words) && retry === 1 && blanks === 0, f)
  } catch (e) {
    record(`CL5-${size.tag}-${scenario}`, `A ${scenario} answer`, 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Cancelled loads page, ${PHASE}`, '',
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
      await linkRun(browser, size)
      await linkOffRun(browser, size)
      await listRun(browser, size)
      await limitedRun(browser, size)
      await offRun(browser, size)
      await refusalRun(browser, size, 'sheet', SHEET_WORDS)
      await refusalRun(browser, size, 'records', RECORDS_WORDS)
      await refusalRun(browser, size, 'forbidden', 'Only a Super Admin can see cancelled loads.')
    }
  } finally {
    await browser.close()
    server.close()
  }
  record('CLx-errors', 'No page errors and nothing but GETs', 'none', `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; non-GETs ${JSON.stringify(nonGets)}`, pageErrors.length === 0 && nonGets.length === 0)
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
