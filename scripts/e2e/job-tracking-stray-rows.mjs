#!/usr/bin/env node
// LogisX — the "Job Tracking rows out of place" section on Data issues, on made-up data only, at 1280 x 800 and 390 x 844.
// As a made-up Super Admin on Data issues, with GET /api/admin/job-tracking-stray-rows answered by made-up fixtures:
//   JT1 two rows listed: a load written from column X (its load number found in Y) and a row with values but no
//       Load ID, each with its sheet row, its columns as runs, the Load ID cell and why it's listed; the queue bar
//       offers the section with its count
//   JT2 a clean tab: the plain "none" state ("All clear — no Job Tracking row is out of place."), no table
//   JT3 the read fails: "Couldn't load" with Retry, never the "none" state
//   JTx no page errors, nothing sent but GETs, and at 390 no sideways scroll
// Like linxup-health-panel.mjs: no server.js, database, settings file, key or sign-in. A built client is served from
// 127.0.0.1 (--port, default 3193; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request is
// answered in the browser with made-up fixtures (empty answers for the rest of Data issues), every other host is
// aborted, and only GETs are answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/job-tracking-stray-rows.mjs
//   node scripts/e2e/job-tracking-stray-rows.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of main: a row that can't pass there records BEFORE with what it
// saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this checkout's).
// --shots is an absolute folder outside the checkout (default ~/LogisX-replica/reports/cc/work/b42-append-anchor/screens);
// the screenshots are named <phase>-<size>-<step>-<what it shows>.png and the results go to results-<phase>.md there.
// Run it outside the sandbox (Chrome binds its own sockets). After: exit 0 only when every row PASSes.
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
const TAG = 'job-tracking-stray-rows'
const PORT = Number(arg('--port') || 3193)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'b42-append-anchor', 'screens'))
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
const STRAY_URL = '/api/admin/job-tracking-stray-rows'
const APP_ZONE = 'America/New_York'
const SUPER_ADMIN = { id: 91319, username: 'qa-strayrows-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Stray Rows Super Admin', companyName: '', mustChangePassword: false }
const SHAPE = { readable: true, lastHeaderColumn: 'Z', loadIdColumn: 'B', rowsScanned: 742, truncated: false }
const LISTED = {
  ...SHAPE,
  rows: [
    { row: 739, columns: ['X', 'Y', 'Z', 'AI', 'AL'], columnCount: 5, loadId: '', loadIdLike: '771200401', loadIdLikeColumn: 'Y', pastHeaders: true, noLoadId: true },
    { row: 741, columns: ['A', 'C', 'L', 'O'], columnCount: 4, loadId: '', loadIdLike: '', loadIdLikeColumn: '', pastHeaders: false, noLoadId: true },
  ],
  total: 2,
}
const CLEAN = { ...SHAPE, rows: [], total: 0 }
const EXPECTED_ROWS = [
  ['739', 'X–Z, AI, AL', 'none; 771200401 in column Y', 'values past the last column and no Load ID'],
  ['741', 'A, C, L, O', 'none', 'no Load ID'],
]
const TITLE = 'Job Tracking rows out of place'
const CLEAR_TEXT = 'All clear — no Job Tracking row is out of place.'
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const LINXUP_HEALTH = {
  provider: 'linxup', enabled: true, hasToken: true, speedUnit: 'mph', lastReceived: null, lastWritten: null, lastError: null,
  messageCounts: {}, unlinkedPositions: 0, storedPositions: null, speedUnitCheck: { verdicts: {}, lastAlarm: null },
  feeds: [], feedSummary: null, feedThresholds: null, lastFeedSweep: null, lastFeedSweepError: null,
}

// `stray`: { status, body } for the route under test.
function answerGet(pathname, stray) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: APP_ZONE })
  if (pathname === STRAY_URL) return stray
  // The rest of Data issues, each answered with nothing to report.
  if (pathname === '/api/eld/linxup/health') return ok(LINXUP_HEALTH)
  if (pathname === '/api/expenses/fuel-analytics') return ok({ duplicateReceipts: [], duplicateSummary: null })
  if (pathname === '/api/admin/onboarding-doc-failures') return ok({ failures: [] })
  if (pathname === '/api/fuel/verify') return ok({ trucks: [], sweepHasRun: false })
  if (pathname === '/api/admin/period-lock-issues') return ok({ locksReadable: true, auditReadable: true, lockedPeriods: [], lockedCount: 0, refusals: [], invoices: [], invoiceSummary: {} })
  if (pathname === '/api/admin/cancelled-loads/settings') return ok({ enabled: false, updatedAt: null, updatedBy: null })
  if (pathname === '/api/admin/ratecon-stall-watchdog') {
    return ok({ settings: { enabled: false, updatedAt: null, updatedBy: null }, envOff: false, mailboxConfigured: false, blocked: 'off', status: null, stall: null, rules: { checkEveryMinutes: 5, waitMinutes: 10, lookbackDays: 14, mailbox: 'RATECONs' } })
  }
  if (pathname === '/api/ratecon-stall') return ok({ on: false, waiting: 0, oldestSince: null })
  if (pathname === '/api/dispatch-notifications') return ok({ notifications: [], unreadCount: 0 })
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
    res.end('{"error":"not served by the stray-rows check"}')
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
const sideways = []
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
  const crop = path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}-section.png`)
  if (await section(page).count()) await section(page).first().screenshot({ path: crop })
  return path.basename(file)
}

// ---------------------------------------------------------------- page helpers
const section = (page) => page.locator('section.section', { has: page.locator('.section-title', { hasText: TITLE }) })
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }

// One page on Data issues, with the stray-rows route answering `stray`. Anything but a GET is kept and refused.
async function openPage(browser, size, stray) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (req.method() !== 'GET') {
      nonGets.push(`${size.tag}: ${req.method()} ${u.pathname}`)
      return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' })
    }
    if (!u.pathname.startsWith('/api/')) return route.continue()
    const out = answerGet(u.pathname, stray)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
  try {
    await section(page).locator('.stray-table, .q-clear, .q-error').first().waitFor({ state: 'visible', timeout: 15000 })
  } catch {
    // A build without the section: the step records what it saw.
  }
  await settle(page)
  return { ctx, page }
}

// The section as shown: whether it is there, its table's rows (cell texts), and its status box.
async function view(page) {
  const s = section(page)
  if (!(await s.count())) return { shown: false, rows: [], clear: '', error: '', retry: false, text: '' }
  const trs = s.locator('table.stray-table tbody tr')
  const n = await trs.count()
  const tableRows = []
  for (let i = 0; i < n; i++) {
    const tds = trs.nth(i).locator('td')
    const m = await tds.count()
    const cells = []
    for (let j = 0; j < m; j++) cells.push(norm(await tds.nth(j).textContent()))
    tableRows.push(cells)
  }
  const part = async (sel) => { const l = s.locator(sel); return (await l.count()) ? norm(await l.first().textContent()) : '' }
  return {
    shown: true, rows: tableRows, clear: await part('.q-clear'), error: await part('.q-error span'),
    retry: (await s.locator('.q-error button', { hasText: 'Retry' }).count()) > 0, text: norm(await s.first().textContent()),
  }
}
async function barToggle(page) {
  const b = page.locator('.issue-bar button', { hasText: TITLE })
  return (await b.count()) ? norm(await b.first().textContent()) : ''
}
async function measureSideways(page, step) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  sideways.push({ step, over })
}

// ---------------------------------------------------------------- the steps
async function step(browser, size, label, title, stray, fn) {
  let ctx = null
  try {
    const opened = await openPage(browser, size, stray)
    ctx = opened.ctx
    await fn(opened)
  } catch (e) {
    record(`${label}-${size.tag}`, title, 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    if (ctx) await ctx.close()
  }
}

async function run(browser, size) {
  const phone = size.viewport.width < 640
  const listTitle = 'two rows listed: row, columns as runs, Load ID cell, why'
  await step(browser, size, 'JT1', listTitle, { status: 200, body: LISTED }, async ({ page }) => {
    const v = await view(page)
    const toggle = await barToggle(page)
    const f = await shot(page, size, 'JT1', 'rows-listed')
    if (phone) await measureSideways(page, 'JT1')
    record(`JT1-${size.tag}`, listTitle, JSON.stringify(EXPECTED_ROWS), v.shown ? JSON.stringify(v.rows) : 'no section',
      v.shown && JSON.stringify(v.rows) === JSON.stringify(EXPECTED_ROWS), f)
    record(`JT1-${size.tag}-bar`, 'The queue bar offers the section with its count', `"${TITLE} (2)"`, toggle ? `"${toggle}"` : 'no toggle',
      toggle === `${TITLE} (2)`, f)
    record(`JT1-${size.tag}-none`, 'A section with rows shows no "none" state', 'no "All clear" in the section', v.clear ? `"${v.clear}"` : 'none shown',
      v.shown && !v.clear, f)
  })

  const cleanTitle = 'a clean tab: the plain "none" state, no table'
  await step(browser, size, 'JT2', cleanTitle, { status: 200, body: CLEAN }, async ({ page }) => {
    const v = await view(page)
    const f = await shot(page, size, 'JT2', 'none')
    if (phone) await measureSideways(page, 'JT2')
    record(`JT2-${size.tag}`, cleanTitle, `"${CLEAR_TEXT}" and no table rows`,
      v.shown ? `"${v.clear}"; ${v.rows.length} table row(s)` : 'no section', v.shown && v.clear === CLEAR_TEXT && v.rows.length === 0, f)
  })

  const failTitle = 'the read fails: "Couldn\'t load" with Retry, never "none"'
  await step(browser, size, 'JT3', failTitle, { status: 502, body: { error: "The Job Tracking sheet couldn't be read. Try again." } }, async ({ page }) => {
    const v = await view(page)
    const f = await shot(page, size, 'JT3', 'could-not-load')
    if (phone) await measureSideways(page, 'JT3')
    const expected = "Couldn't load — The Job Tracking sheet couldn't be read. Try again."
    record(`JT3-${size.tag}`, failTitle, `"${expected}" with a Retry button; no "All clear"`,
      v.shown ? `"${v.error}"; Retry ${v.retry ? 'shown' : 'missing'}; clear "${v.clear}"` : 'no section',
      v.shown && v.error === expected && v.retry && !v.clear, f)
  })

  if (phone) {
    const worst = sideways.filter((s) => s.over > 1)
    record(`JTx-${size.tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1 on every step',
      sideways.length ? sideways.map((s) => `${s.step} ${s.over}`).join(', ') : 'nothing measured', sideways.length > 0 && worst.length === 0)
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Job Tracking rows out of place on Data issues, ${PHASE}`, '',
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
    for (const size of SIZES) await run(browser, size)
  } finally {
    await browser.close()
    server.close()
  }
  record('JTx-errors', 'No page errors, and nothing sent but GETs', 'none',
    `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; other requests ${JSON.stringify(nonGets)}`, pageErrors.length === 0 && nonGets.length === 0)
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
