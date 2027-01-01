#!/usr/bin/env node
// LogisX — the re-read of loads in progress (rate-con stop details for loads created without them), on made-up
// data only, at 1280 x 800 and 390 x 844. As a made-up Super Admin on Data issues:
//   RR1 the panel below the stop-details switch: its words, "No preview yet.", Preview ready, the switch-off note
//       (applied details stay hidden until the switch goes on), the emailed rate cons' sweep waiting for the switch,
//       the CSV link off while nothing is listed
//   RR2 Preview: one POST to its route; the readings it kept, each with its Load ID, its rate con's file name and
//       every stop's numbers by kind, its gear lines and equipment; the totals, the budget used, a waiting load, the
//       loads left out grouped by reason
//   RR3 Export preview (CSV): a download link to the Super Admin route; the file it serves has the panel's columns
//   RR4 Apply ticked: one load ticked, Apply asks first, then one POST with that load and the preview's time; the
//       Apply log entry (who, when, the load published) shows after
//   RR5 the deny list not loaded: the note, and Preview can't start
//   RRx no page errors, no write but the two POSTs, at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is
// served from 127.0.0.1 (--port, default 3199; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every
// /api request is answered in the browser with made-up fixtures, every other host is aborted.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/ratecon-details-reread.mjs
//   node scripts/e2e/ratecon-details-reread.mjs --phase before --dist /abs/path/to/a/base/build/client/dist
// --phase before marks a "before" run on a base build: a row that can't pass there records BEFORE, not FAIL, and
// the run exits 0. --shots is an absolute folder outside the checkout (default
// ~/LogisX-replica/reports/cc/work/dec10-meeting/F/screens); screenshots are <phase>-<size>-<step>-<what>.png and the
// results go to results-<phase>.md there. Run it outside the Claude Code Bash sandbox (Chrome binds its own
// sockets). After: exit 0 only when every row PASSes.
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
const TAG = 'ratecon-details-reread'
const PORT = Number(arg('--port') || 3199)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'dec10-meeting', 'F', 'screens'))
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
const SUPER_ADMIN = { id: 91321, username: 'qa-reread-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Reread Super Admin', companyName: '', mustChangePassword: false }
const STATE_URL = '/api/admin/ratecon-stop-details/reread'
const PREVIEW_URL = `${STATE_URL}/preview`
const APPLY_URL = `${STATE_URL}/apply`
const EXPORT_URL = `${STATE_URL}/export.csv`
const SETTINGS_URL = '/api/admin/ratecon-stop-details/settings'
const SHOWN_AT = '2026-12-10T15:20:00.000Z'
const SWITCH = { enabled: false, effective: false, denyListLoaded: true, updatedAt: null, updatedBy: null }
const BUDGET = { windowUsed: 4, windowMax: 6, dayUsed: 4, dayMax: 60, pausedUntil: null, ingestionPaused: false }
const FLAGS = { denyListLoaded: true, switchOn: false, geminiConfigured: true, driveConfigured: true }
const EMPTY = {
  ...FLAGS, run: { status: 'none', startedAt: null, startedBy: null, finishedAt: null, updatedAt: null, note: '' },
  totals: { eligible: 0, read: 0, gained: 0, published: 0, waiting: 0, skipped: [] }, budget: { ...BUDGET, windowUsed: 0, dayUsed: 0 }, loads: [], lastApply: null,
}
const READINGS = [
  {
    loadId: 'QA-9901', status: 'pending', reason: '', reasonText: '', waiting: '', waitingText: '', month: '2026-12', eligible: true, read: true, readAt: '2026-12-10T15:05:00.000Z',
    file: { name: 'Load QA-9901.pdf', source: 'drive', created: '2026-12-01T10:00:00.000Z' },
    gain: { stops: 2, pickups: 1, deliveries: 1, numbers: { stop: 3, appointment: 1, reference: 1 }, lines: 1, instructions: 2, gear: ['Hard hats and safety vests are required on site.'], equipment: 'Van - Min L=53 W=102 H=110', requirements: true, shipmentIssues: 0 },
    stops: [
      { seq: 1, kind: 'pickup', name: 'QA Paper Mill', numbers: { stop: ['7000000001', 'SAMPLE12345'], appointment: ['900000001'], reference: ['REF-0001'] }, lines: 1 },
      { seq: 2, kind: 'delivery', name: 'QA Box Plant', numbers: { stop: ['DEL-0000-42'], appointment: [], reference: [] }, lines: 0 },
    ],
  },
  {
    loadId: 'QA-9902', status: 'pending', reason: '', reasonText: '', waiting: '', waitingText: '', month: '2026-12', eligible: true, read: true, readAt: '2026-12-10T15:06:00.000Z',
    file: { name: 'QA-9902.pdf', source: 'dropped', created: '2026-12-02T09:00:00.000Z' },
    gain: { stops: 2, pickups: 1, deliveries: 1, numbers: { stop: 2, appointment: 0, reference: 0 }, lines: 0, instructions: 0, gear: [], equipment: '', requirements: false, shipmentIssues: 0 },
    stops: [
      { seq: 1, kind: 'pickup', name: 'QA Foods DC', numbers: { stop: ['P0000-111'], appointment: [], reference: [] }, lines: 0 },
      { seq: 2, kind: 'delivery', name: 'QA Grocery', numbers: { stop: ['DL-0000-7'], appointment: [], reference: [] }, lines: 0 },
    ],
  },
  { loadId: 'QA-9903', status: 'waiting', reason: '', reasonText: '', waiting: 'budget', waitingText: 'Waiting for a reading slot (6 every 15 minutes, 60 a day)', month: '2026-12', eligible: true, read: false, file: { name: 'Load QA-9903.pdf', source: 'drive', created: '' }, readAt: '' },
  { loadId: 'QA-9904', status: 'skipped', reason: 'no_rate_con', reasonText: 'No rate con found for the load', waiting: '', waitingText: '', month: '2026-12', eligible: true, read: false, file: null, readAt: '' },
  { loadId: 'QA-9905', status: 'skipped', reason: 'delivered', reasonText: 'Delivered: not in progress', waiting: '', waitingText: '', month: '2026-12', eligible: false, read: false, file: null, readAt: '' },
  { loadId: 'QA-9906', status: 'skipped', reason: 'closed_month', reasonText: 'A date on the load is in a closed month', waiting: '', waitingText: '', month: '2026-11', eligible: false, read: false, file: null, readAt: '' },
]
const PREVIEWED = {
  ...FLAGS, run: { status: 'done', startedAt: '2026-12-10T15:00:00.000Z', startedBy: 'qa-reread-superadmin', finishedAt: SHOWN_AT, updatedAt: SHOWN_AT, note: '' },
  totals: { eligible: 4, read: 2, gained: 2, published: 0, waiting: 1, skipped: [{ reason: 'closed_month', text: 'A date on the load is in a closed month', count: 1 }, { reason: 'delivered', text: 'Delivered: not in progress', count: 1 }, { reason: 'no_rate_con', text: 'No rate con found for the load', count: 1 }] },
  budget: BUDGET, loads: READINGS, lastApply: null,
}
const APPLIED_AT = '2026-12-10T15:30:00.000Z'
const appliedState = () => ({
  ...PREVIEWED,
  loads: READINGS.map((l) => (l.loadId === 'QA-9901' ? { ...l, status: 'published', gain: undefined, stops: undefined } : l)),
  totals: { ...PREVIEWED.totals, gained: 1, published: 1 },
  lastApply: { at: APPLIED_AT, by: 'qa-reread-superadmin', published: ['QA-9901'], skipped: [] },
})
const CSV = '"Load ID","Status","Why","Assigned month","Rate con file","From","Read at","Stop","Stop kind","Stop name","Pickup or delivery #s","Appointment #s","Ref #s","Commodity lines","Gear lines","Equipment"\r\n'
  + '"QA-9901","Would gain","","2026-12","Load QA-9901.pdf","Rate Confirmations folder","2026-12-10T15:05:00.000Z","1","Pickup","QA Paper Mill","7000000001; SAMPLE12345","900000001","REF-0001","1","Hard hats and safety vests are required on site.","Van - Min L=53 W=102 H=110"\r\n'
const HEADERS = ['Load ID', 'Driver', 'Job Status', 'Payment']
const DASHBOARD = {
  timestamp: '2026-12-10T15:00:00.000Z', hiddenLoads: [],
  kpis: { activeLoads: 0, unassignedLoads: 0, completedThisWeek: 0, completedThisMonth: 0, fleetUtilization: { assigned: 0, total: 0 }, revenue: { total: 0, paid: 0, pending: 0 } },
  unassignedJobs: [], jobTrackingHeaders: HEADERS, completedHeaders: HEADERS, activeJobs: [], completedJobs: [], fleet: [], drivers: [], driverQueues: {},
}

// The page's answers. `world.state` is what GET answers for the re-read now; the POSTs move it on.
function answerGet(pathname, world) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: APP_ZONE })
  if (pathname === STATE_URL) return ok(world.state)
  if (pathname === SETTINGS_URL) return ok({ ...SWITCH, denyListLoaded: world.state.denyListLoaded })
  if (pathname === '/api/dashboard') return ok(DASHBOARD)
  if (pathname === '/api/dispatch-notifications') return ok({ notifications: [], unreadCount: 0 })
  if (pathname === '/api/admin/deleted-loads') return ok({ loads: [], count: 0 })
  if (pathname === '/api/config/maps-key') return ok({ key: 'qa-reread-no-key' })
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
    res.end('{"error":"not served by the re-read check"}')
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
const writes = []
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
// `world`: { state } as GET answers it; a POST to preview or apply moves it on and is kept in `writes`.
async function openPage(browser, size, world) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() === 'POST' && u.pathname === PREVIEW_URL) {
      writes.push({ size: size.tag, method: 'POST', path: u.pathname, body: req.postDataJSON(), xrw: req.headers()['x-requested-with'] || '' })
      const running = { ...world.state, run: { ...world.state.run, status: 'running', startedAt: '2026-12-10T15:00:00.000Z', startedBy: SUPER_ADMIN.username } }
      world.state = PREVIEWED
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ started: true, ...running }) })
    }
    if (req.method() === 'POST' && u.pathname === APPLY_URL) {
      writes.push({ size: size.tag, method: 'POST', path: u.pathname, body: req.postDataJSON(), xrw: req.headers()['x-requested-with'] || '' })
      world.state = appliedState()
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ at: APPLIED_AT, by: SUPER_ADMIN.username, published: ['QA-9901'], skipped: [], state: world.state }) })
    }
    if (req.method() !== 'GET') {
      writes.push({ size: size.tag, method: req.method(), path: u.pathname, unexpected: true })
      return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"not answered in this check"}' })
    }
    if (u.pathname === EXPORT_URL) return route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', headers: { 'content-disposition': 'attachment; filename="rate-con-re-read-preview-2026-12-10.csv"' }, body: CSV })
    const out = answerGet(u.pathname, world)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  return { ctx, page }
}
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
async function openPanel(page) {
  await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
  const panel = page.locator('[data-testid="reread-panel"]')
  await panel.locator('[data-testid="reread-budget"], .rr-error, .rr-note').first().waitFor({ state: 'visible', timeout: 15000 })
  await panel.scrollIntoViewIfNeeded()
  await settle(page)
  return panel
}
const text = async (loc) => ((await loc.count()) ? norm(await loc.first().innerText()) : '')

// ---------------------------------------------------------------- the steps
async function firstRun(browser, size) {
  const world = { state: EMPTY }
  const { ctx, page } = await openPage(browser, size, world)
  try {
    let panel = await openPanel(page)
    const section = page.locator('section.section', { has: page.locator('.section-title', { hasText: 'Every rate-con detail, per stop' }) })
    const v1 = {
      inSection: (await section.locator('[data-testid="reread-panel"]').count()) === 1,
      belowSwitch: await page.evaluate(() => {
        const sw = document.querySelector('[data-testid="stop-details-switch"]')
        const rr = document.querySelector('[data-testid="reread-panel"]')
        return !!sw && !!rr && (sw.compareDocumentPosition(rr) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      }),
      title: await text(panel.locator('.rr-title')),
      run: await text(panel.locator('[data-testid="reread-run"]')),
      previewReady: !(await panel.locator('[data-testid="reread-preview"]').isDisabled()),
      switchOff: await text(panel.locator('[data-testid="reread-switch-off"]')),
      sweep: await text(panel.locator('[data-testid="reread-sweep"]')),
      csvOff: (await panel.locator('[data-testid="reread-export"]').getAttribute('aria-disabled')) === 'true',
    }
    const f1 = await shot(page, size, 'RR1', 'panel-no-preview-yet')
    record(`RR1-${size.tag}`, 'The panel below the switch: its title, "No preview yet.", Preview ready, the switch-off note, the sweep waiting for the switch, the CSV link off',
      'every check true', JSON.stringify(v1),
      v1.inSection && v1.belowSwitch && v1.title === 'Re-read the rate cons of loads in progress' && v1.run === 'No preview yet.' && v1.previewReady
        && /stay hidden from dispatch and drivers until it goes on/.test(v1.switchOff) && v1.sweep === 'New emailed rate cons are read only while the switch above is on.' && v1.csvOff, f1)

    await panel.locator('[data-testid="reread-preview"]').click()
    await settle(page)
    const previewPosts = writes.filter((w) => w.size === size.tag && w.path === PREVIEW_URL)
    // The finished preview, as the page reads it again.
    panel = await openPanel(page)
    await panel.locator('[data-testid="reread-pending"]').waitFor({ state: 'visible', timeout: 15000 })
    const pendingText = await text(panel.locator('[data-testid="reread-pending"]'))
    const v2 = {
      onePost: previewPosts.length === 1 && previewPosts[0].xrw === 'XMLHttpRequest',
      load1: pendingText.includes('QA-9901') && pendingText.includes('Rate Confirmations folder: Load QA-9901.pdf'),
      stop1: pendingText.includes('Stop 1 · Pickup · QA Paper Mill: Pickup # 7000000001; SAMPLE12345 · Appointment # 900000001 · Ref # REF-0001'),
      stop2: pendingText.includes('Stop 2 · Delivery · QA Box Plant: Delivery # DEL-0000-42'),
      gear: pendingText.includes('Hard hats and safety vests are required on site.'),
      equipment: pendingText.includes('Equipment: Van - Min L=53 W=102 H=110'),
      load2: pendingText.includes('Dropped rate con: QA-9902.pdf'),
      totals: (await text(panel.locator('[data-testid="reread-totals"]'))).includes('4 loads in progress in an open month without stop details · 2 read · 2 would gain stop details'),
      budget: (await text(panel.locator('[data-testid="reread-budget"]'))).includes('4 of 6 in the last 15 minutes, 4 of 60 today'),
      waiting: (await text(panel.locator('[data-testid="reread-waiting"]'))).includes('QA-9903'),
      skipped: /No rate con found for the load \(1\): QA-9904/.test(await text(panel.locator('[data-testid="reread-skipped"]'))),
    }
    const f2 = await shot(page, size, 'RR2', 'preview-readings-to-check')
    record(`RR2-${size.tag}`, 'Preview: one POST; each reading with its Load ID, its rate con file and every stop\'s numbers; gear, equipment, totals, budget, waiting, left out',
      'every check true', JSON.stringify(v2), Object.values(v2).every(Boolean), f2)

    const link = panel.locator('[data-testid="reread-export"]')
    const csv = await page.evaluate(async (url) => { const r = await fetch(url); return { type: r.headers.get('content-type'), text: await r.text() } }, EXPORT_URL)
    const v3 = {
      href: (await link.getAttribute('href')) === EXPORT_URL,
      download: (await link.getAttribute('download')) !== null,
      on: (await link.getAttribute('aria-disabled')) === 'false',
      header: csv.text.split('\r\n')[0].startsWith('"Load ID","Status","Why","Assigned month","Rate con file"'),
    }
    record(`RR3-${size.tag}`, 'Export preview (CSV): a download link to the Super Admin route; the file has the panel\'s columns', 'every check true', JSON.stringify(v3), Object.values(v3).every(Boolean))

    await panel.locator('input[aria-label="Tick QA-9901"]').check()
    await panel.locator('[data-testid="reread-apply-ticked"]').click()
    await settle(page)
    const asked = await text(panel.locator('[data-testid="reread-confirm"]'))
    const before = writes.filter((w) => w.size === size.tag && w.path === APPLY_URL).length
    await panel.locator('[data-testid="reread-confirm-publish"]').click()
    await panel.locator('[data-testid="reread-apply-log"]').waitFor({ state: 'visible', timeout: 15000 })
    await settle(page)
    const applies = writes.filter((w) => w.size === size.tag && w.path === APPLY_URL)
    const log = await text(panel.locator('[data-testid="reread-apply-log"]'))
    const v4 = {
      askedFirst: before === 0 && /Publish the stop details read for the 1 ticked load\?/.test(asked),
      onePost: applies.length === 1 && JSON.stringify(applies[0].body) === JSON.stringify({ loadIds: ['QA-9901'], shownAt: SHOWN_AT }),
      log: /^Last Apply by .+ on Dec 10, 2026.*: 1 load published \(QA-9901\)\.$/.test(log),
      published: (await text(panel.locator('[data-testid="reread-published"]'))).includes('QA-9901'),
    }
    const f4 = await shot(page, size, 'RR4', 'apply-ticked-log-entry')
    record(`RR4-${size.tag}`, 'Apply ticked: asks first, then one POST with the ticked load and the preview\'s time; the Apply log entry after',
      'every check true', `${JSON.stringify(v4)} log "${log}"`, Object.values(v4).every(Boolean), f4)
    if (size.viewport.width < 640) { const w = await sideways(page); record(`RRx-${size.tag}-scroll`, 'At 390 no sideways scroll on Data issues', '<= 1', String(w), w <= 1) }
  } catch (e) {
    record(`RR1-4-${size.tag}`, 'The re-read panel', 'the steps run', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

async function noDenyList(browser, size) {
  const world = { state: { ...EMPTY, denyListLoaded: false } }
  const { ctx, page } = await openPage(browser, size, world)
  try {
    const panel = await openPanel(page)
    const v = {
      note: /deny list isn't loaded/.test(await text(panel.locator('.rr-note'))),
      previewOff: await panel.locator('[data-testid="reread-preview"]').isDisabled(),
    }
    const f = await shot(page, size, 'RR5', 'no-deny-list')
    record(`RR5-${size.tag}`, 'The deny list not loaded: the note, and Preview can\'t start', 'every check true', JSON.stringify(v), Object.values(v).every(Boolean), f)
  } catch (e) {
    record(`RR5-${size.tag}`, 'The deny list not loaded', 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    await ctx.close()
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Rate-con re-read of loads in progress, ${PHASE}`, '',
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
      await firstRun(browser, size)
      await noDenyList(browser, size)
    }
  } finally {
    await browser.close()
    server.close()
  }
  const unexpected = writes.filter((w) => w.unexpected)
  record('RRx-errors', 'No page errors, and no write but Preview\'s and Apply\'s POSTs', 'none', `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; other writes ${JSON.stringify(unexpected)}`, pageErrors.length === 0 && unexpected.length === 0)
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
