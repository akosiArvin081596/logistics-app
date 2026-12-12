#!/usr/bin/env node
// LogisX — C.H. Robinson plan emails: the Data issues panel and the driver's note, on made-up data only, at 1280 x 800
// and 390 x 844. As a made-up Super Admin on Data issues:
//   PE0 never changed: the "C.H. Robinson plan emails" panel shows its line, Off, "Never changed (off)", "Off: the inbox is
//       not read.", no nickname and no email
//   PE1 a made-up Preview: Preview picked; the lists "Would assign (Preview)", "Needs a person" (with the server's words for
//       why) and "Next-load replies (not assigned)"; a first line holding "<b>" shows as text, never as markup; the
//       line for the mail left alone
//   PE2 picking On asks first: Cancel puts the radio back on Preview and sends nothing; Turn on sends one PUT { mode: "on" }
//       with X-Requested-With (answered in the browser with a made-up 200) and the panel follows
//   PE3 a made-up 403 answer: the panel shows the server's own words and the radios stay on Preview
//   PE4 a nickname added (one POST { nickname, driverName } with X-Requested-With) and removed (one DELETE of its id)
// As a made-up Driver on his load page (390 x 844 only), from the Pending tab, where a plan-assigned (Dispatched) load waits:
//   PE5 a load with a note: "From the C.H. Robinson plan email" and the line as plain text, under the load; a load whose
//       note answers 404 (the switch not On) shows no note card
//   PEx no page errors, nothing sent but the steps' own writes, and at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served from
// 127.0.0.1 (--port, default 3197; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request is
// answered in the browser with made-up fixtures (empty answers for the rest of Data issues and the driver app), every
// other host is aborted (Google Maps is a stub).
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/chr-plan-email-assign.mjs
//   node scripts/e2e/chr-plan-email-assign.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of main: a row that can't pass there records BEFORE with what it
// saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this checkout's).
// --shots is an absolute folder outside the checkout (default ~/LogisX-replica/reports/cc/work/dec10-meeting/E/screens);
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
const TAG = 'chr-plan-email-assign'
const PORT = Number(arg('--port') || 3197)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'E', 'screens'))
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
const ADMIN_URL = '/api/admin/chr-plan-email'
const MODE_URL = `${ADMIN_URL}/mode`
const NICKNAMES_URL = `${ADMIN_URL}/nicknames`
const APP_ZONE = 'America/New_York'
const TITLE = 'C.H. Robinson plan emails'
const NOTE_LABEL = 'From the C.H. Robinson plan email'
const SUPER_ADMIN = { id: 91397, username: 'qa-plan-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Plan Super Admin', companyName: '', mustChangePassword: false }
const DRIVER_NAME = 'QA Driver Alder'
const DRIVER = { id: 91398, username: 'qa-plan-driver', role: 'Driver', driverName: DRIVER_NAME, email: '', fullName: DRIVER_NAME, companyName: '', mustChangePassword: false }
const DRIVERS = ['QA Driver Alder', 'QA Driver Birch', 'QA Driver Cedar']
const LOAD_NOTE = '900100001'
const LOAD_NONE = '900100002'
const LINE = `${LOAD_NOTE}-LIVE LOAD IN SPRINGFIELD TODAY BEFORE 1700 AND WILL LIVE UNLOAD TOMORROW IN RIVERTON, WY AT 0800`
const MARKUP_LINE = `${LOAD_NOTE}-LIVE LOAD <b>TODAY</b> BEFORE 1700`
const NEVER = { mode: 'off', updatedAt: null, updatedBy: null, replica: false, pollMinutes: 5, listDays: 14, lastRun: null, nicknames: [], drivers: DRIVERS, emails: [], ignored: { automatic_request: 0, not_plan: 0, not_chr_sender: 0 } }
const PREVIEW = {
  ...NEVER,
  mode: 'preview',
  updatedAt: '2026-12-10T15:00:00.000Z',
  updatedBy: 'qa-plan-admin',
  lastRun: { at: '2026-12-10T15:05:00.000Z', state: 'ok', code: '', counts: {} },
  nicknames: [{ id: 7, nickname: 'ALDY', driverName: DRIVERS[0] }],
  emails: [
    { id: 1, receivedAt: '2026-12-10T14:58:00.000Z', mode: 'preview', subject: 'ALDY', loadId: LOAD_NOTE, driverName: DRIVERS[0], instruction: MARKUP_LINE, outcome: 'would_assign', reason: '', reasonText: '' },
    { id: 2, receivedAt: '2026-12-10T14:40:00.000Z', mode: 'preview', subject: 'ZED', loadId: '900100006', driverName: '', instruction: '900100006-LIVE LOAD IN RIVERTON', outcome: 'skipped', reason: 'unknown_nickname', reasonText: 'The subject is not exactly one nickname on the list.' },
    { id: 3, receivedAt: '2026-12-10T14:30:00.000Z', mode: 'preview', subject: 'ALDY NEW PLAN', loadId: '900100007', driverName: '', instruction: '', outcome: 'skipped', reason: 'unknown_nickname', reasonText: 'The subject is not exactly one nickname on the list.' },
    { id: 4, receivedAt: '2026-12-10T14:20:00.000Z', mode: 'preview', subject: 'RE: ALDY', loadId: '900100008', driverName: DRIVERS[0], instruction: '900100008-LOADED ON TRAILER 5521', outcome: 'next_load_reply', reason: 'next_load_reply', reasonText: 'A reply in an email thread that reads like the next load\'s plan: replies are never assigned.' },
  ],
  ignored: { automatic_request: 3, not_plan: 1, not_chr_sender: 0 },
}
const ON_SAVED = { ...PREVIEW, mode: 'on', updatedAt: '2026-12-10T16:00:00.000Z', updatedBy: SUPER_ADMIN.username, changed: true }
const REFUSED = { status: 403, body: { error: 'Cross-site request refused', code: 'CROSS_SITE_REFUSED' } }
const IGNORED_LINE = 'Left alone in the last 14 days: 3 automatic C.H. Robinson requests, 1 other C.H. Robinson email.'
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// The page's own instant format (fmtAppInstant): en-US, the app zone, its short label.
const whenText = (iso) => new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: APP_ZONE, timeZoneName: 'short',
}).format(new Date(iso))

function answerAdminGet(pathname, panelState) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: APP_ZONE })
  if (pathname === ADMIN_URL) return ok(panelState)
  // The rest of Data issues, each answered with nothing to report.
  if (pathname === '/api/admin/cancelled-loads/settings') return ok({ enabled: false, updatedAt: null, updatedBy: null })
  if (pathname === '/api/expenses/fuel-analytics') return ok({ duplicateReceipts: [], duplicateSummary: null })
  if (pathname === '/api/admin/onboarding-doc-failures') return ok({ failures: [] })
  if (pathname === '/api/eld/linxup/health') return ok({ enabled: false, hasToken: false, messageCounts: {}, unlinkedPositions: 0 })
  if (pathname === '/api/fuel/verify') return ok({ trucks: [], sweepHasRun: false })
  if (pathname === '/api/admin/period-lock-issues') return ok({ locksReadable: true, auditReadable: true, lockedPeriods: [], lockedCount: 0, refusals: [], invoices: [], invoiceSummary: {} })
  if (pathname === '/api/admin/ratecon-stall-watchdog') {
    return ok({ settings: { enabled: false, updatedAt: null, updatedBy: null }, envOff: false, mailboxConfigured: false, blocked: 'off', status: null, stall: null, rules: { checkEveryMinutes: 5, waitMinutes: 10, lookbackDays: 14, mailbox: 'RATECONs' } })
  }
  if (pathname === '/api/ratecon-stall') return ok({ on: false, waiting: 0, oldestSince: null })
  if (pathname === '/api/dispatch-notifications') return ok({ notifications: [], unreadCount: 0 })
  if (pathname === '/api/config/maintenance') return ok({ enabled: false })
  return null
}

// The driver app's payload for his two made-up loads, as a Driver is served it (no rate column, broker contacts blank).
const DRIVER_HEADERS = ['Load ID', 'Job Status', 'Driver', 'Pickup Address', 'Drop-off Address', 'Broker Contact Name', 'Phone Number', 'Email', 'Pickup Appointment', 'Drop-off Appointment']
const driverLoad = (i, id) => ({
  _rowIndex: i, 'Load ID': id, 'Job Status': 'Dispatched', Driver: DRIVER_NAME,
  'Pickup Address': '100 Made-Up Rd, Springfield, IL 62701', 'Drop-off Address': '200 Made-Up Ave, Riverton, WY 82501',
  'Broker Contact Name': '', 'Phone Number': '', Email: '', 'Pickup Appointment': '2026-12-11 08:00', 'Drop-off Appointment': '2026-12-12 17:00',
  _accepted: true, _expenseWindow: { state: 'active' },
})
const DRIVER_PAYLOAD = {
  loads: [driverLoad(2, LOAD_NOTE), driverLoad(3, LOAD_NONE)], driverInfo: null, truck: null, messages: [], notifications: [], expenses: [], drivers: [],
  headers: { jobTracking: DRIVER_HEADERS, carrierDB: [] }, onboarding: null, application: null, invoices: [],
  sharedDocuments: [], truckDocuments: [], profilePictureUrl: '', driverDirectoryId: 0,
}
const NOTE_ANSWERS = {
  [LOAD_NOTE]: { status: 200, body: { note: { label: NOTE_LABEL, text: MARKUP_LINE, receivedAt: '2026-12-10T14:58:00.000Z' } } },
  [LOAD_NONE]: { status: 404, body: { error: 'Not found', code: 'FEATURE_OFF' } },
}
function answerDriverGet(pathname) {
  if (pathname === '/api/auth/session') return { status: 200, body: { authenticated: true, user: DRIVER, appTimeZone: APP_ZONE } }
  if (pathname === `/api/driver/${encodeURIComponent(DRIVER_NAME)}`) return { status: 200, body: DRIVER_PAYLOAD }
  const note = /^\/api\/driver\/loads\/([^/]+)\/plan-note$/.exec(pathname)
  if (note) return NOTE_ANSWERS[decodeURIComponent(note[1])] || { status: 200, body: { note: null } }
  if (pathname === '/api/config/maps-key') return { status: 200, body: { key: 'qa-plan-no-key' } }
  if (pathname === '/api/locations/latest') return { status: 200, body: { locations: [] } }
  if (pathname === '/api/driver/position') return { status: 200, body: { ok: false, reason: 'no_position' } }
  if (pathname.startsWith('/api/documents/')) return { status: 200, body: { documents: [] } }
  if (pathname.startsWith('/api/geocode/load/')) return { status: 200, body: { originLat: 39.78, originLng: -89.65, destLat: 43.02, destLng: -108.38 } }
  return null
}
// Google Maps as an inert stub: every property and call answers another stub.
const MAPS_STUB = `(() => {
  const handler = {
    get(target, prop) {
      if (prop === 'then') return undefined
      if (prop === Symbol.toPrimitive) return () => 0
      if (prop === Symbol.iterator) return function* () {}
      if (prop in target) return target[prop]
      const next = make()
      target[prop] = next
      return next
    },
    apply() { return make() },
    construct() { return make() },
  }
  function make() { return new Proxy(function () {}, handler) }
  window.google = window.google || {}
  window.google.maps = make()
})();`

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the plan email check"}')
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
const strayWrites = []
const pageErrors = []
const sideways = []
function record(step, title, expected, observed, ok, shotFile = '') {
  const verdict = ok ? 'PASS' : PHASE === 'before' ? 'BEFORE' : 'FAIL'
  if (verdict === 'FAIL') exitCode = 1
  rows.push({ step, title, expected, observed, verdict, shotFile })
  console.log(`${verdict}  ${step}  ${title}: expected ${expected}; observed ${observed}`)
}
const panel = (page) => page.locator('section.section', { has: page.locator('.section-title', { hasText: TITLE }) })
async function shot(page, size, step, what, crop = null) {
  fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 })
  const file = path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}.png`)
  await page.screenshot({ path: file, fullPage: true })
  if (crop && (await crop.count())) await crop.first().screenshot({ path: path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}-crop.png`) })
  return path.basename(file)
}
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }
async function measureSideways(page, size, step) {
  if (size.viewport.width >= 640) return
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  sideways.push({ step, over })
}

// ---------------------------------------------------------------- the admin page
// One page on Data issues: GET the panel answers `panelState`; each write the steps expect is answered by `writes`
// (keyed "METHOD path") and kept in `seen.writes` with its body and X-Requested-With; any other write is stray.
async function openAdmin(browser, size, { panelState, writes = {} }) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  const seen = { writes: [] }
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') {
      const key = `${req.method()} ${u.pathname}`
      let body
      try { body = JSON.parse(req.postData() || 'null') } catch { body = '(not JSON)' }
      const answer = writes[key]
      if (!answer) {
        strayWrites.push(`${size.tag}: ${key}`)
        return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"No write is expected here"}' })
      }
      seen.writes.push({ key, body, xrw: req.headers()['x-requested-with'] || '' })
      return route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) })
    }
    const out = answerAdminGet(u.pathname, panelState)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
  try {
    await panel(page).locator('[data-testid="pe-last-run"], .pe-error').first().waitFor({ state: 'visible', timeout: 15000 })
  } catch {
    // A build without the panel: the step records what it saw.
  }
  await settle(page)
  return { ctx, page, seen }
}
async function view(page) {
  const p = panel(page)
  if (!(await p.count())) return { shown: false }
  const texts = async (sel) => (await p.locator(sel).allTextContents()).map(norm).filter(Boolean)
  const checked = await p.locator('input[type="radio"]:checked').count() ? await p.locator('input[type="radio"]:checked').first().getAttribute('value') : null
  const groups = {}
  for (const g of await p.locator('.pe-group').all()) groups[norm(await g.locator('.pe-group-title').textContent())] = (await g.locator('tbody tr').allTextContents()).map(norm)
  return {
    shown: true,
    blurb: (await texts('.pe-blurb'))[0] || '',
    checked,
    meta: await texts('.pe-meta'),
    errors: await texts('.pe-error'),
    confirm: (await texts('.pe-confirm span'))[0] || '',
    nicknames: (await p.locator('table[aria-label="Nicknames"] tbody tr').allTextContents()).map(norm),
    groups,
    boldInside: await p.locator('.pe-group b').count(),
  }
}
const brief = (v) => (v.shown ? `checked=${v.checked}, meta ${JSON.stringify(v.meta)}, groups ${JSON.stringify(Object.keys(v.groups))}, nicknames ${v.nicknames.length}${v.errors.length ? `, error ${JSON.stringify(v.errors)}` : ''}${v.confirm ? `, confirm "${v.confirm}"` : ''}` : 'no "C.H. Robinson plan emails" panel')
const writesText = (seen) => `${seen.writes.length} write(s)${seen.writes.map((w) => ` [${w.key} ${JSON.stringify(w.body)} X-Requested-With "${w.xrw}"]`).join('')}`
async function pick(page, value) {
  await panel(page).locator(`input[type="radio"][value="${value}"]`).first().check({ timeout: 8000 })
  await settle(page)
}

async function step(label, title, size, fn, opener) {
  let ctx = null
  try {
    const opened = await opener()
    ctx = opened.ctx
    await fn(opened)
  } catch (e) {
    record(`${label}-${size.tag}`, title, 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    if (ctx) await ctx.close()
  }
}

async function adminRun(browser, size) {
  const t0 = 'Never changed: the panel shows its line, Off and nothing read'
  await step('PE0', t0, size, async ({ page, seen }) => {
    const v = await view(page)
    const f = await shot(page, size, 'PE0', 'never-changed-off', panel(page))
    await measureSideways(page, size, 'PE0')
    const want = ['Never changed (off)', 'Off: the inbox is not read.', 'No nickname yet: no email matches until one is added.', 'No plan email recorded.']
    record(`PE0-${size.tag}`, t0, `Off checked; ${JSON.stringify(want)}; no list; no write`, `${brief(v)}; ${writesText(seen)}`,
      v.shown && v.checked === 'off' && want.every((w) => v.meta.includes(w)) && !Object.keys(v.groups).length && !seen.writes.length, f)
  }, () => openAdmin(browser, size, { panelState: NEVER }))

  const t1 = 'A made-up Preview: the three lists, the server\'s words, text as text, the mail left alone'
  await step('PE1', t1, size, async ({ page, seen }) => {
    const v = await view(page)
    const f = await shot(page, size, 'PE1', 'preview-lists', panel(page))
    await measureSideways(page, size, 'PE1')
    const would = v.groups['Would assign (Preview) (1)'] || []
    const person = v.groups['Needs a person (2)'] || []
    const next = v.groups['Next-load replies (not assigned) (1)'] || []
    const changed = `Last changed by ${PREVIEW.updatedBy} on ${whenText(PREVIEW.updatedAt)}`
    record(`PE1-${size.tag}`, t1,
      `Preview checked; "${changed}"; lists Would assign (1) with "${MARKUP_LINE}" as text, Needs a person (2) with the reason, Next-load replies (1); no <b> element; "${IGNORED_LINE}"`,
      `${brief(v)}; would ${JSON.stringify(would)}; person ${JSON.stringify(person)}; next ${JSON.stringify(next)}; <b> elements ${v.boldInside}`,
      v.shown && v.checked === 'preview' && v.meta.includes(norm(changed)) && v.meta.includes(IGNORED_LINE)
        && would.length === 1 && would[0].includes(MARKUP_LINE) && person.length === 2 && person.every((r) => r.includes('The subject is not exactly one nickname on the list.'))
        && next.length === 1 && next[0].includes('900100008') && v.boldInside === 0 && v.nicknames.length === 1 && !seen.writes.length, f)
  }, () => openAdmin(browser, size, { panelState: PREVIEW }))

  const t2 = 'On asks first: Cancel sends nothing; Turn on sends one PUT { mode: "on" } and the panel follows'
  await step('PE2', t2, size, async ({ page, seen }) => {
    await pick(page, 'on')
    const asked = await view(page)
    await panel(page).getByRole('button', { name: 'Cancel' }).click()
    await settle(page)
    const cancelled = await view(page)
    const afterCancel = seen.writes.length
    await pick(page, 'on')
    await panel(page).getByRole('button', { name: 'Turn on' }).click()
    await settle(page)
    const v = await view(page)
    const f = await shot(page, size, 'PE2', 'turned-on', panel(page))
    await measureSideways(page, size, 'PE2')
    const w = seen.writes[0]
    record(`PE2-${size.tag}`, t2,
      'a confirm line; after Cancel Preview checked and 0 writes; then 1 PUT [PUT /api/admin/chr-plan-email/mode {"mode":"on"} X-Requested-With "XMLHttpRequest"]; On checked, no error',
      `asked: ${brief(asked)}; after Cancel: ${brief(cancelled)}, ${afterCancel} write(s); then ${writesText(seen)}; ${brief(v)}`,
      Boolean(asked.confirm) && cancelled.checked === 'preview' && !cancelled.confirm && afterCancel === 0
        && seen.writes.length === 1 && w.key === `PUT ${MODE_URL}` && JSON.stringify(w.body) === '{"mode":"on"}' && w.xrw === 'XMLHttpRequest'
        && v.checked === 'on' && !v.errors.length, f)
  }, () => openAdmin(browser, size, { panelState: PREVIEW, writes: { [`PUT ${MODE_URL}`]: { status: 200, body: ON_SAVED } } }))

  const t3 = 'A made-up 403: the server\'s own words, and the radios stay on Preview'
  await step('PE3', t3, size, async ({ page, seen }) => {
    await pick(page, 'off')
    const v = await view(page)
    const f = await shot(page, size, 'PE3', 'refused-403-server-words', panel(page))
    await measureSideways(page, size, 'PE3')
    record(`PE3-${size.tag}`, t3, `1 PUT {"mode":"off"}; error "${REFUSED.body.error}"; Preview checked`, `${writesText(seen)}; ${brief(v)}`,
      seen.writes.length === 1 && JSON.stringify(seen.writes[0].body) === '{"mode":"off"}' && v.errors.includes(REFUSED.body.error) && v.checked === 'preview', f)
  }, () => openAdmin(browser, size, { panelState: PREVIEW, writes: { [`PUT ${MODE_URL}`]: REFUSED } }))

  const t4 = 'A nickname added (one POST) and removed (one DELETE of its id)'
  const added = { ...NEVER, nicknames: [{ id: 12, nickname: 'BIRCHY', driverName: DRIVERS[1] }] }
  await step('PE4', t4, size, async ({ page, seen }) => {
    const p = panel(page)
    await p.locator('.pe-add input[type="text"]').fill('birchy')
    await p.locator('.pe-add select').selectOption(DRIVERS[1])
    await p.getByRole('button', { name: 'Add' }).click()
    await settle(page)
    const v1 = await view(page)
    const f = await shot(page, size, 'PE4', 'nickname-added', panel(page))
    await p.getByRole('button', { name: 'Remove BIRCHY' }).click()
    await settle(page)
    const v2 = await view(page)
    await measureSideways(page, size, 'PE4')
    const [post, del] = seen.writes
    record(`PE4-${size.tag}`, t4,
      `POST ${NICKNAMES_URL} {"nickname":"birchy","driverName":"${DRIVERS[1]}"} then DELETE ${NICKNAMES_URL}/12, both with X-Requested-With; the list shows BIRCHY, then none`,
      `${writesText(seen)}; nicknames after add ${JSON.stringify(v1.nicknames)}, after remove ${JSON.stringify(v2.nicknames)}`,
      seen.writes.length === 2 && post.key === `POST ${NICKNAMES_URL}` && JSON.stringify(post.body) === JSON.stringify({ nickname: 'birchy', driverName: DRIVERS[1] })
        && del.key === `DELETE ${NICKNAMES_URL}/12` && post.xrw === 'XMLHttpRequest' && del.xrw === 'XMLHttpRequest'
        && v1.nicknames.length === 1 && v1.nicknames[0].includes('BIRCHY') && v2.nicknames.length === 0, f)
  }, () => openAdmin(browser, size, { panelState: NEVER, writes: { [`POST ${NICKNAMES_URL}`]: { status: 201, body: added }, [`DELETE ${NICKNAMES_URL}/12`]: { status: 200, body: NEVER } } }))
}

// ---------------------------------------------------------------- the driver's load page
async function openDriver(browser, size) {
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
  const seen = { notes: [] }
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.hostname === 'maps.googleapis.com' && u.pathname === '/maps/api/js') {
      const cb = u.searchParams.get('callback') || ''
      const call = /^[A-Za-z_$][\w$]*$/.test(cb) ? `window[${JSON.stringify(cb)}] && window[${JSON.stringify(cb)}]();` : ''
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: MAPS_STUB + call })
    }
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') {
      strayWrites.push(`${size.tag}: ${req.method()} ${u.pathname}`)
      return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only on the driver page"}' })
    }
    if (/\/plan-note$/.test(u.pathname)) seen.notes.push(u.pathname)
    const out = answerDriverGet(u.pathname)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag} driver: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/driver`, { waitUntil: 'domcontentloaded' })
  // A plan-assigned load is Dispatched: it waits on the Pending tab for the driver's accept.
  await page.locator('.sub-tab', { hasText: 'Pending' }).first().click({ timeout: 15000 })
  await page.locator('.load-card').first().waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
  return { ctx, page, seen }
}
async function openLoad(page, id) {
  await page.locator('.load-card').filter({ hasText: id }).first().click()
  await page.locator('.load-detail').waitFor({ state: 'visible', timeout: 15000 })
  await settle(page)
}

async function driverRun(browser, size) {
  const t5 = 'The driver\'s load: the plan email\'s line as plain text under the load; none when the note answers 404'
  await step('PE5', t5, size, async ({ page, seen }) => {
    await openLoad(page, LOAD_NOTE)
    const note = page.locator('[data-testid="plan-note"]')
    await note.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    const shown = await note.count()
    const label = shown ? norm(await note.locator('.pn-label').textContent()) : ''
    const text = shown ? norm(await page.locator('[data-testid="plan-note-text"]').textContent()) : ''
    const bold = shown ? await note.locator('b').count() : -1
    const f = await shot(page, size, 'PE5', 'driver-load-with-note', note)
    await measureSideways(page, size, 'PE5')
    await page.locator('.load-detail').getByRole('button', { name: /Back/ }).click()
    await settle(page)
    await openLoad(page, LOAD_NONE)
    const none = await page.locator('[data-testid="plan-note"]').count()
    await shot(page, size, 'PE5', 'driver-load-without-note')
    record(`PE5-${size.tag}`, t5,
      `the card shows "${NOTE_LABEL}" and "${MARKUP_LINE}" as text (0 <b> elements); the other load shows no card; both notes asked for`,
      `card ${shown}, label "${label}", text "${text}", <b> ${bold}; other load cards ${none}; asked ${JSON.stringify(seen.notes)}`,
      shown === 1 && label.toLowerCase() === NOTE_LABEL.toLowerCase() && text === MARKUP_LINE && bold === 0 && none === 0
        && seen.notes.includes(`/api/driver/loads/${LOAD_NOTE}/plan-note`) && seen.notes.includes(`/api/driver/loads/${LOAD_NONE}/plan-note`), f)
  }, () => openDriver(browser, size))
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# C.H. Robinson plan emails, ${PHASE}`, '',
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
    for (const size of SIZES) await adminRun(browser, size)
    await driverRun(browser, SIZES[1])
  } finally {
    await browser.close()
    server.close()
  }
  const worst = sideways.filter((s) => s.over > 1)
  record('PEx-390x844-scroll', 'At 390 the pages have no sideways scroll', 'scrollWidth - innerWidth <= 1 on every step',
    sideways.length ? sideways.map((s) => `${s.step} ${s.over}`).join(', ') : 'nothing measured', sideways.length > 0 && worst.length === 0)
  record('PEx-errors', 'No page errors, and nothing sent but the steps\' own writes', 'none',
    `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; other writes ${JSON.stringify(strayWrites)}`, pageErrors.length === 0 && strayWrites.length === 0)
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
