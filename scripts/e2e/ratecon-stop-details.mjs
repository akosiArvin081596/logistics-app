#!/usr/bin/env node
// LogisX — every rate-con detail, per stop, on made-up data only, at 1280 x 800 and 390 x 844.
//   SD1 Data issues (Super Admin): the switch's section, Off, and with the deny list not loaded the note
//       and a switch that can't be turned on
//   SD2 Dispatch's load details (Super Admin, Active Loads): "From the rate con" with the gear banner
//       first, the equipment line, the customer requirements whole (the tandem rule and its deduction),
//       every number of each stop and the shipment-issues line
//   SD3 The driver's load page (Driver): the card near the top, the gear banner first, the requirements
//       block as the server sends it (its amount withheld) as plain text (markup in it stays text), each
//       number with a Copy button, no shipment-issues line, the "not shown" count, the read date
//   SD4 The switch off (every stop-details route 404): no section on dispatch's load details, no card on
//       the driver's page
//   SDx no page errors, nothing but GETs, at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is
// served from 127.0.0.1 (--port, default 3196; 3000, 3003, 5173 and 3901 refused, and so is a port in use),
// every /api request is answered in the browser with made-up fixtures, every other host is aborted, and
// nothing but GETs is answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/ratecon-stop-details.mjs
//   node scripts/e2e/ratecon-stop-details.mjs --phase before --dist /abs/path/to/a/base/build/client/dist
// --phase before marks a "before" run on a base build: a row that can't pass there records BEFORE, not FAIL,
// and the run exits 0. --shots is an absolute folder outside the checkout (default
// ~/LogisX-replica/reports/cc/work/dec10-meeting/D/screens); screenshots are <phase>-<size>-<step>-<what>.png
// and the results go to results-<phase>.md there. Run it outside the Claude Code Bash sandbox (Chrome binds
// its own sockets). After: exit 0 only when every row PASSes.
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
const TAG = 'ratecon-stop-details'
const PORT = Number(arg('--port') || 3196)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'D', 'screens'))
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
const APP_ZONE = 'America/New_York'
const SUPER_ADMIN = { id: 91311, username: 'qa-stops-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Stops Super Admin', companyName: '', mustChangePassword: false }
const DRIVER_NAME = 'Driver QA Stops'
const DRIVER = { id: 91312, username: 'qa-stops-driver', role: 'Driver', driverName: DRIVER_NAME, email: '', fullName: DRIVER_NAME, companyName: '', mustChangePassword: false }
const LOAD_ID = 'QA-7701'
const SETTINGS_URL = '/api/admin/ratecon-stop-details/settings'
const STAFF_URL = `/api/loads/${LOAD_ID}/stop-details`
const DRIVER_URL = `/api/driver/loads/${LOAD_ID}/stop-details`
const REQUIREMENTS = 'Hard hats, safety vests and closed-toe shoes are required on site.\nDrivers are rejected without PPE.\n'
  + 'Slide the tandems to the rear-most hole before dropping a trailer at Door 12. A $100 deduction applies when the tandems are not slid.\n'
  + '<b>QA not markup</b>'
const GEAR = [
  { text: 'Hard hats, safety vests and closed-toe shoes are required on site.', where: 'Customer requirements' },
  { text: 'Drivers are rejected without PPE.', where: 'Customer requirements' },
]
const STOPS = [
  {
    seq: 1, kind: 'pickup', name: 'QA Paper Mill', address: '100 Test Mill Rd, Springfield, IL 62701', stopType: 'Drop trailer',
    windows: [{ label: 'Ready Date/Time', value: '12/10 08:00 - 16:00' }],
    numbers: { stop: ['7000000001', 'SAMPLE12345'], appointment: ['900000001'], reference: ['10000001-00001'] },
    lines: [{ commodity: 'Kraft paper rolls', weight: '43,500 lb', units: 'Bale', count: '1', pallets: '', temp: '', ref: '10000001-00001' }],
    instructions: [{ text: 'Check in at the guard shack.', gear: false }],
  },
  { seq: 2, kind: 'delivery', name: 'QA Box Plant', address: '200 Sample Ave, Riverton, WY 82501', stopType: '', windows: [], numbers: { stop: ['DEL-0000-42'], appointment: [], reference: [] }, lines: [], instructions: [] },
]
const STAFF_ANSWER = { v: 1, equipment: 'Van - Min L=53 W=102 H=110', stops: STOPS, customerRequirements: REQUIREMENTS, gear: GEAR, shipmentIssues: ['Shipment issues: [contact withheld] (8-5), after hours [contact withheld].'], footnote: 'From the rate con. Questions: contact dispatch.', createdAt: '2026-12-10T15:00:00Z' }
// The driver's copy: the block under the 10-21 rules, its amount withheld in place.
const DRIVER_REQUIREMENTS = REQUIREMENTS.replace('A $100 deduction', 'A [amount withheld] deduction')
const DRIVER_ANSWER = { v: 1, equipment: 'Van - Min L=53 W=102 H=110', stops: STOPS, customerRequirements: DRIVER_REQUIREMENTS, gear: GEAR, footnote: 'From the rate con. Questions: contact dispatch.', withheld: 1, createdAt: '2026-12-10T15:00:00Z' }
const HEADERS = ['Load ID', 'Driver', 'Job Status', 'Pickup Info', 'Pickup Address', 'Drop-off Info', 'Drop-off Address', 'Payment']
const ROW = {
  'Load ID': LOAD_ID, Driver: DRIVER_NAME, 'Job Status': 'In Transit',
  'Pickup Info': 'QA Paper Mill REF/PU#: 7000000001, PU#: SAMPLE12345, APPT#: 900000001, REF#: 10000001-00001', 'Pickup Address': '100 Test Mill Rd, Springfield, IL 62701',
  'Drop-off Info': 'QA Box Plant DEL#: DEL-0000-42', 'Drop-off Address': '200 Sample Ave, Riverton, WY 82501', Payment: '$1,250.00', _rowIndex: 2, _id: 2,
}
const DASHBOARD = {
  timestamp: '2026-12-10T15:00:00.000Z', hiddenLoads: [],
  kpis: { activeLoads: 1, unassignedLoads: 0, completedThisWeek: 0, completedThisMonth: 0, fleetUtilization: { assigned: 1, total: 1 }, revenue: { total: 0, paid: 0, pending: 0 } },
  unassignedJobs: [], jobTrackingHeaders: HEADERS, completedHeaders: HEADERS, activeJobs: [ROW], completedJobs: [], fleet: [], drivers: [DRIVER_NAME], driverQueues: {},
}
const driverHeaders = HEADERS.filter((h) => h !== 'Payment')
const DRIVER_PAYLOAD = {
  loads: [{ ...Object.fromEntries(driverHeaders.map((h) => [h, ROW[h]])), _rowIndex: 2, _accepted: true, _expenseWindow: { state: 'active' } }],
  driverInfo: null, truck: null, messages: [], notifications: [], expenses: [], drivers: [],
  headers: { jobTracking: driverHeaders, carrierDB: [] }, onboarding: null, application: null, invoices: [],
  sharedDocuments: [], truckDocuments: [], profilePictureUrl: '', driverDirectoryId: 0,
}

// `on`: the switch in effect (every stop-details route answers); off, they answer 404 as the server does.
function answerGet(pathname, { user, on, settings }) {
  const ok = (body) => ({ status: 200, body })
  const notFound = { status: 404, body: { error: 'Not found' } }
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user, appTimeZone: APP_ZONE })
  if (pathname === SETTINGS_URL) return ok(settings)
  if (pathname === STAFF_URL) return on && user.role !== 'Driver' ? ok(STAFF_ANSWER) : notFound
  if (pathname === DRIVER_URL) return on ? ok(DRIVER_ANSWER) : notFound
  if (pathname === '/api/dashboard') return ok(DASHBOARD)
  if (pathname === `/api/driver/${encodeURIComponent(DRIVER_NAME)}`) return ok(DRIVER_PAYLOAD)
  if (pathname.startsWith(`/api/loads/${LOAD_ID}/driver-instructions`)) return notFound
  if (pathname === '/api/load-ratings/averages') return ok({ averages: {} })
  if (pathname === '/api/truck-assignments') return ok({ assignments: [] })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-stops-no-key' })
  if (pathname === '/api/locations/latest') return ok({ locations: [] })
  if (pathname === '/api/driver/position') return ok({ ok: false, reason: 'no_position' })
  if (pathname === '/api/dispatch-notifications') return ok({ notifications: [], unreadCount: 0 })
  if (pathname === '/api/admin/deleted-loads') return ok({ loads: [], count: 0 })
  if (pathname.startsWith('/api/documents/')) return ok({ documents: [] })
  // The rest of Data issues, each answered with nothing to report.
  if (pathname === '/api/expenses/fuel-analytics') return ok({ duplicateReceipts: [], duplicateSummary: null })
  if (pathname === '/api/admin/onboarding-doc-failures') return ok({ failures: [] })
  if (pathname === '/api/eld/linxup/health') return ok({ enabled: false, hasToken: false, messageCounts: {}, unlinkedPositions: 0 })
  if (pathname === '/api/fuel/verify') return ok({ trucks: [], sweepHasRun: false })
  if (pathname === '/api/admin/period-lock-issues') return ok({ locksReadable: true, auditReadable: true, lockedPeriods: [], lockedCount: 0, refusals: [], invoices: [], invoiceSummary: {} })
  if (pathname === '/api/admin/ratecon-stall-watchdog') return ok({ settings: { enabled: false, updatedAt: null, updatedBy: null }, envOff: false, mailboxConfigured: false, blocked: 'off', status: null, stall: null, rules: { checkEveryMinutes: 5, waitMinutes: 10, lookbackDays: 14, mailbox: 'RATECONs' } })
  if (pathname === '/api/ratecon-stall') return ok({ on: false, waiting: 0, oldestSince: null })
  if (pathname === '/api/admin/cancelled-loads/settings') return ok({ enabled: false, updatedAt: null, updatedBy: null })
  if (pathname === '/api/config/maintenance') return ok({ enabled: false })
  return null
}

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the rate-con stop details check"}')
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
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

// ---------------------------------------------------------------- page helpers
async function openPage(browser, size, opts) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') { nonGets.push(`${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' }) }
    const out = answerGet(u.pathname, opts)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  return { ctx, page }
}
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)

async function openDispatchDetail(page) {
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' })
  await page.locator('[role="tab"]', { hasText: 'Active' }).first().click({ timeout: 15000 })
  const panel = page.locator('[role="tabpanel"][data-state="active"]')
  const row = panel.locator('tbody tr, .mobile-load-card').filter({ hasText: LOAD_ID }).first()
  await row.waitFor({ state: 'visible', timeout: 15000 })
  await row.click()
  await page.locator('[role="dialog"]').first().waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
}
async function openDriverLoad(page) {
  await page.goto(`${BASE}/driver`, { waitUntil: 'domcontentloaded' })
  await page.locator('.load-card').filter({ hasText: LOAD_ID }).first().click({ timeout: 15000 })
  await page.locator('.load-detail').waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
}

// ---------------------------------------------------------------- the steps
async function switchRun(browser, size) {
  const { ctx, page } = await openPage(browser, size, { user: SUPER_ADMIN, on: false, settings: { enabled: false, effective: false, denyListLoaded: false, updatedAt: null, updatedBy: null } })
  try {
    await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
    const section = page.locator('section.section', { has: page.locator('.section-title', { hasText: 'Every rate-con detail, per stop' }) })
    await section.locator('.sd-switch-meta, .sd-switch-error').first().waitFor({ state: 'visible', timeout: 15000 })
    const box = section.locator('[data-testid="stop-details-switch"]')
    const v = {
      word: norm(await section.locator('.sd-switch-word').textContent()),
      disabled: await box.isDisabled(),
      note: norm(await section.locator('.sd-switch-note').textContent().catch(() => '')),
      meta: norm(await section.locator('.sd-switch-meta').textContent().catch(() => '')),
    }
    const f = await shot(page, size, 'SD1', 'switch-off-deny-list-not-loaded')
    record(`SD1-${size.tag}`, 'The switch on Data issues: Off; without the deny list it says so and can\'t be turned on',
      'Off; disabled; the deny-list note; "Never changed (off)"', JSON.stringify(v),
      v.word === 'Off' && v.disabled && /deny list isn't loaded/.test(v.note) && v.meta === 'Never changed (off)', f)
  } catch (e) {
    record(`SD1-${size.tag}`, 'The switch on Data issues', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function dispatchRun(browser, size, on) {
  const { ctx, page } = await openPage(browser, size, { user: SUPER_ADMIN, on, settings: {} })
  const step = on ? 'SD2' : 'SD4'
  try {
    await openDispatchDetail(page)
    const section = page.locator('[data-testid="stop-details-section"]')
    if (!on) {
      await page.waitForTimeout(800)
      const f = await shot(page, size, step, 'dispatch-detail-switch-off')
      record(`${step}-${size.tag}-dispatch`, 'The switch off: no "From the rate con" section on dispatch\'s load details', 'no section', `${await section.count()} section(s)`, (await section.count()) === 0, f)
      return
    }
    await section.waitFor({ state: 'visible', timeout: 15000 })
    await section.scrollIntoViewIfNeeded()
    const t = norm(await section.innerText())
    const req = section.locator('[data-testid="sdv-requirements"]')
    const reqText = await req.evaluate((el) => el.textContent)
    const reqHtml = await req.evaluate((el) => el.innerHTML)
    // innerText follows CSS text-transform (the staff banner's title is upper-cased), so compare in one case.
    const tl = t.toLowerCase()
    const v = {
      gearFirst: tl.indexOf('required gear and safety') >= 0 && tl.indexOf('required gear and safety') < tl.indexOf('customer requirements'),
      equipment: t.includes('Equipment: Van - Min L=53 W=102 H=110'),
      whole: reqText === REQUIREMENTS,
      plain: !/<b>/i.test(reqHtml.replace(/&lt;b&gt;/g, '')),
      preWrap: await req.evaluate((el) => getComputedStyle(el).whiteSpace === 'pre-wrap'),
      numbers: t.includes('7000000001; SAMPLE12345') && t.includes('900000001') && t.includes('DEL-0000-42'),
      issues: t.includes('Shipment issues (dispatch only)'),
    }
    const f = await shot(page, size, step, 'dispatch-detail-from-the-rate-con')
    record(`${step}-${size.tag}`, 'Dispatch\'s load details: gear first, equipment, the requirements whole as plain text, every number, the shipment-issues line',
      'every check true', JSON.stringify(v), Object.values(v).every(Boolean), f)
    if (size.viewport.width < 640) { const w = await sideways(page); record(`${step}-${size.tag}-scroll`, 'At 390 no sideways scroll on the load details', '<= 1', String(w), w <= 1) }
  } catch (e) {
    record(`${step}-${size.tag}-dispatch`, 'Dispatch\'s load details', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function driverRun(browser, size, on) {
  const { ctx, page } = await openPage(browser, size, { user: DRIVER, on, settings: {} })
  const step = on ? 'SD3' : 'SD4'
  try {
    await openDriverLoad(page)
    const card = page.locator('[data-testid="load-stop-details"]')
    if (!on) {
      await page.waitForTimeout(800)
      const f = await shot(page, size, step, 'driver-load-switch-off')
      record(`${step}-${size.tag}-driver`, 'The switch off: no rate-con card on the driver\'s load page', 'no card', `${await card.count()} card(s)`, (await card.count()) === 0, f)
      return
    }
    await card.waitFor({ state: 'visible', timeout: 15000 })
    const t = norm(await card.innerText())
    const req = card.locator('[data-testid="lsd-requirements"]')
    const copyLabels = await card.locator('button[aria-label^="Copy "]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
    const v = {
      nearTop: await card.evaluate((el) => el.getBoundingClientRect().top < window.innerHeight),
      gearFirst: /^! ?Required gear and safety/.test(t),
      whole: (await req.evaluate((el) => el.textContent)) === DRIVER_REQUIREMENTS,
      amountWithheld: t.includes('A [amount withheld] deduction applies when the tandems are not slid.') && !t.includes('$100'),
      readOn: /Read from the rate con on Dec 10, 2026/.test(t),
      plain: !/<b>/i.test((await req.evaluate((el) => el.innerHTML)).replace(/&lt;b&gt;/g, '')),
      copies: copyLabels.includes('Copy Pickup # SAMPLE12345') && copyLabels.includes('Copy Appointment # 900000001') && copyLabels.includes('Copy Delivery # DEL-0000-42'),
      noIssues: !t.includes('Shipment issues'),
      withheld: t.includes("1 line from the rate con isn't shown here."),
    }
    const f = await shot(page, size, step, 'driver-load-rate-con-card')
    record(`${step}-${size.tag}`, 'The driver\'s load page: the card near the top, gear first, the requirements whole as plain text, a Copy button per number, no shipment-issues line',
      'every check true', JSON.stringify(v), Object.values(v).every(Boolean), f)
    if (size.viewport.width < 640) { const w = await sideways(page); record(`${step}-${size.tag}-scroll`, 'At 390 no sideways scroll on the driver\'s load page', '<= 1', String(w), w <= 1) }
  } catch (e) {
    record(`${step}-${size.tag}-driver`, 'The driver\'s load page', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Rate-con stop details, ${PHASE}`, '',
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
      await switchRun(browser, size)
      await dispatchRun(browser, size, true)
      await driverRun(browser, size, true)
      await dispatchRun(browser, size, false)
      await driverRun(browser, size, false)
    }
  } finally {
    await browser.close()
    server.close()
  }
  record('SDx-errors', 'No page errors and nothing but GETs', 'none', `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; non-GETs ${JSON.stringify(nonGets)}`, pageErrors.length === 0 && nonGets.length === 0)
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
