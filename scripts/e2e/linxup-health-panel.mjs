#!/usr/bin/env node
// LogisX — the Linxup section on Data issues, on made-up data only, at 1280 x 800 and 390 x 844.
// As a made-up Super Admin on Data issues, with GET /api/eld/linxup/health answered by made-up fixtures:
//   LH1 storedPositions with a time: "Newest stored Linxup position" shows that date and time and the 30-day line;
//       "Last message since the last restart" shows the made-up in-memory time and its "last written" line
//   LH2 storedPositions with newestPositionAt null: "None stored"
//   LH3 storedPositions null (the server couldn't read it): "Couldn't be read", never "None stored"
//   LH4 lastReceived null: "Last message since the last restart" shows "none yet", and the section has no bare "never"
//   LHx no page errors, nothing sent but GETs, and at 390 no sideways scroll
// Like cancelled-loads-switch-panel.mjs: no server.js, database, settings file, key or sign-in. A built client is
// served from 127.0.0.1 (--port, default 3198; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every
// /api request is answered in the browser with made-up fixtures (empty answers for the rest of Data issues), every
// other host is aborted, and only GETs are answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/linxup-health-panel.mjs
//   node scripts/e2e/linxup-health-panel.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
// --phase before marks a "before" run, on a build of main: a row that can't pass there records BEFORE with what it
// saw, not FAIL, and the run exits 0. --dist is an absolute path to a built client/dist (default: this checkout's).
// --shots is an absolute folder outside the checkout (default ~/LogisX-replica/reports/cc/work/linxup-panel-1210/screens);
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
const TAG = 'linxup-health-panel'
const PORT = Number(arg('--port') || 3198)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const PHASE = arg('--phase') || 'after'
const DIST = path.resolve(arg('--dist') || path.join(paths.REPO, 'client', 'dist'))
const SHOTS = path.resolve(arg('--shots') || path.join(os.homedir(), 'LogisX-replica', 'reports', 'cc', 'work', 'linxup-panel-1210', 'screens'))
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
const HEALTH_URL = '/api/eld/linxup/health'
const APP_ZONE = 'America/New_York'
const SUPER_ADMIN = { id: 91318, username: 'qa-linxup-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Linxup Super Admin', companyName: '', mustChangePassword: false }
const STORED_AT = '2026-12-09T21:47:00.000Z'
const LAST_AT = '2026-12-10T13:05:00.000Z'
const WRITTEN_AT = '2026-12-10T13:05:02.000Z'
// The route's answer apart from the two fields each step sets.
const HEALTH_BASE = {
  provider: 'linxup', enabled: true, hasToken: true, speedUnit: 'mph',
  lastReceived: null, lastWritten: null, lastError: null, messageCounts: {}, unlinkedPositions: 0,
  speedUnitCheck: { verdicts: {}, lastAlarm: null },
  feeds: [], feedSummary: null, feedThresholds: null, lastFeedSweep: null, lastFeedSweepError: null,
}
const STORED_WITH_TIME = { newestPositionAt: STORED_AT, windowDays: 30, positionsInWindow: 4321, devicesInWindow: 2 }
const STORED_NONE = { newestPositionAt: null, windowDays: 30, positionsInWindow: 0, devicesInWindow: 0 }
const TITLE = 'GPS positions not tied to a driver'
const STORED_LABEL = 'Newest stored Linxup position'
const LAST_LABEL = 'Last message since the last restart'
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// The page's own instant format (fmtTimestamp): en-US, the app zone, its short label.
const whenText = (iso) => new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: APP_ZONE, timeZoneName: 'short',
}).format(new Date(iso))

function answerGet(pathname, health) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: APP_ZONE })
  if (pathname === HEALTH_URL) return ok(health)
  // The rest of Data issues, each answered with nothing to report.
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
    res.end('{"error":"not served by the Linxup panel check"}')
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

// One page on Data issues, with the Linxup health route answering `health`. Anything but a GET is kept and refused.
async function openPage(browser, size, health) {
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
    const out = answerGet(u.pathname, health)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
  try {
    await section(page).locator('.rollup-card').first().waitFor({ state: 'visible', timeout: 15000 })
  } catch {
    // A build without the cards: the step records what it saw.
  }
  await settle(page)
  return { ctx, page }
}

// Every card in the Linxup section, keyed by its label: { value, note }.
async function cards(page) {
  const s = section(page)
  const out = {}
  if (!(await s.count())) return { shown: false, byLabel: out, text: '' }
  const all = s.locator('.rollup-card')
  const n = await all.count()
  for (let i = 0; i < n; i++) {
    const c = all.nth(i)
    const part = async (sel) => { const l = c.locator(sel); return (await l.count()) ? norm(await l.first().textContent()) : '' }
    out[await part('.rollup-label')] = { value: await part('.rollup-value'), note: await part('.rollup-note') }
  }
  return { shown: true, byLabel: out, text: norm(await s.first().textContent()) }
}
const cardText = (v, label) => {
  if (!v.shown) return 'no Linxup section'
  const c = v.byLabel[label]
  return c ? `"${label}": value "${c.value}", note "${c.note}"` : `no "${label}" card (cards: ${Object.keys(v.byLabel).map((k) => `"${k}"`).join(', ') || 'none'})`
}
const cardIs = (v, label, value, note) => !!(v.shown && v.byLabel[label] && v.byLabel[label].value === value && v.byLabel[label].note === note)
async function measureSideways(page, size, step) {
  if (size.viewport.width >= 640) return
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  sideways.push({ step, over })
}

// ---------------------------------------------------------------- the steps
async function step(browser, size, label, title, health, fn) {
  let ctx = null
  try {
    const opened = await openPage(browser, size, health)
    ctx = opened.ctx
    await fn(opened)
  } catch (e) {
    record(`${label}-${size.tag}`, title, 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    if (ctx) await ctx.close()
  }
}

async function run(browser, size) {
  const timeTitle = 'storedPositions with a time: the stored card shows that date and time and the 30-day line'
  const timeHealth = { ...HEALTH_BASE, lastReceived: LAST_AT, lastWritten: WRITTEN_AT, storedPositions: STORED_WITH_TIME }
  await step(browser, size, 'LH1', timeTitle, timeHealth, async ({ page }) => {
    const v = await cards(page)
    const f = await shot(page, size, 'LH1', 'stored-time')
    await measureSideways(page, size, 'LH1')
    const storedNote = '4,321 positions from 2 devices in the last 30 days'
    record(`LH1-${size.tag}`, timeTitle,
      `"${STORED_LABEL}": value "${whenText(STORED_AT)}", note "${storedNote}"`, cardText(v, STORED_LABEL),
      cardIs(v, STORED_LABEL, whenText(STORED_AT), storedNote), f)
    const lastNote = `last written ${whenText(WRITTEN_AT)}`
    record(`LH1-${size.tag}-last`, 'The in-memory line shows its made-up time under "since the last restart"',
      `"${LAST_LABEL}": value "${whenText(LAST_AT)}", note "${lastNote}"`, cardText(v, LAST_LABEL),
      cardIs(v, LAST_LABEL, whenText(LAST_AT), lastNote), f)
  })

  const noneTitle = 'storedPositions with newestPositionAt null: "None stored"'
  await step(browser, size, 'LH2', noneTitle, { ...HEALTH_BASE, storedPositions: STORED_NONE }, async ({ page }) => {
    const v = await cards(page)
    const f = await shot(page, size, 'LH2', 'none-stored')
    await measureSideways(page, size, 'LH2')
    const note = 'none in the last 30 days'
    record(`LH2-${size.tag}`, noneTitle, `"${STORED_LABEL}": value "None stored", note "${note}"`, cardText(v, STORED_LABEL),
      cardIs(v, STORED_LABEL, 'None stored', note), f)
  })

  const unreadTitle = 'storedPositions null: "Couldn\'t be read", never "None stored"'
  await step(browser, size, 'LH3', unreadTitle, { ...HEALTH_BASE, storedPositions: null }, async ({ page }) => {
    const v = await cards(page)
    const f = await shot(page, size, 'LH3', 'could-not-read')
    await measureSideways(page, size, 'LH3')
    const note = 'the database read failed'
    record(`LH3-${size.tag}`, unreadTitle, `"${STORED_LABEL}": value "Couldn't be read", note "${note}"; no "None stored"`,
      cardText(v, STORED_LABEL), cardIs(v, STORED_LABEL, "Couldn't be read", note) && !v.text.includes('None stored'), f)
  })

  const lastTitle = 'lastReceived null: the in-memory line shows "none yet", never a bare "never"'
  await step(browser, size, 'LH4', lastTitle, { ...HEALTH_BASE, storedPositions: STORED_WITH_TIME }, async ({ page }) => {
    const v = await cards(page)
    const f = await shot(page, size, 'LH4', 'last-message-none-yet')
    await measureSideways(page, size, 'LH4')
    const note = 'nothing written since the restart'
    const bareNever = v.shown && /\bnever\b/i.test(v.text)
    record(`LH4-${size.tag}`, lastTitle, `"${LAST_LABEL}": value "none yet", note "${note}"; no "never" in the section`,
      `${cardText(v, LAST_LABEL)}; "never" in the section: ${bareNever ? 'yes' : 'no'}`,
      cardIs(v, LAST_LABEL, 'none yet', note) && !bareNever, f)
  })

  if (size.viewport.width < 640) {
    const worst = sideways.filter((s) => s.over > 1)
    record(`LHx-${size.tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1 on every step',
      sideways.length ? sideways.map((s) => `${s.step} ${s.over}`).join(', ') : 'nothing measured', sideways.length > 0 && worst.length === 0)
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Linxup health panel on Data issues, ${PHASE}`, '',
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
  record('LHx-errors', 'No page errors, and nothing sent but GETs', 'none',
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
