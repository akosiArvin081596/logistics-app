#!/usr/bin/env node
// LogisX — the Cancelled loads list's switch on Data issues, on made-up data only, at 1280 x 800 and 390 x 844.
// As a made-up Super Admin on Data issues:
//   CS0 never changed: the "Cancelled loads list" panel shows its line, Off and "Never changed (off)"
//   CS1 a made-up on state: On, and "Last changed by <made-up account> on <date and time>"
//   CS2 a click on the control sends one PUT { enabled: true } with X-Requested-With (answered in the browser with a
//       made-up 200), and the panel follows: On, and the new "Last changed" line
//   CS3 a made-up 403 answer, then a made-up 400 answer: the panel shows the server's own words and stays Off
//   CSx no page errors, nothing sent but the panel's PUTs, and at 390 no sideways scroll
// Like completed-loads-filters.mjs: no server.js, database, settings file, key or sign-in. A built client is served from
// 127.0.0.1 (--port, default 3196; 3000, 3003, 5173 and 3901 refused, and so is a port in use), every /api request is
// answered in the browser with made-up fixtures (empty answers for the rest of Data issues), every other host is
// aborted, and nothing but GETs and the panel's PUTs is answered.
//   npm --prefix scripts/e2e ci          (once; playwright-core)
//   npm run build:client                 (the build under test)
//   node scripts/e2e/cancelled-loads-switch-panel.mjs
//   node scripts/e2e/cancelled-loads-switch-panel.mjs --phase before --dist /abs/path/to/a/main/build/client/dist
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
const TAG = 'cancelled-loads-switch-panel'
const PORT = Number(arg('--port') || 3196)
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
const SETTINGS_URL = '/api/admin/cancelled-loads/settings'
const APP_ZONE = 'America/New_York'
const SUPER_ADMIN = { id: 91302, username: 'qa-switch-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Switch Super Admin', companyName: '', mustChangePassword: false }
const ACCOUNT = 'qa-switch-admin'
const NEVER = { enabled: false, updatedAt: null, updatedBy: null }
const ON_STATE = { enabled: true, updatedAt: '2026-12-01T15:00:00.000Z', updatedBy: ACCOUNT }
const SAVED = { enabled: true, updatedAt: '2026-12-10T14:30:00.000Z', updatedBy: SUPER_ADMIN.username, changed: true }
const REFUSALS = [
  { tag: '403', status: 403, body: { error: 'Cross-site request refused', code: 'CROSS_SITE_REFUSED' } },
  { tag: '400', status: 400, body: { error: 'The switch is true or false.', code: 'INVALID_SETTINGS' } },
]
const TITLE = 'Cancelled loads list'
const BLURB = 'Shows Super Admins every cancelled load with when, who and why. View only.'
const NEVER_LINE = 'Never changed (off)'
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// The page's own instant format (fmtAppInstant): en-US, the app zone, its short label.
const whenText = (iso) => new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: APP_ZONE, timeZoneName: 'short',
}).format(new Date(iso))
const changedLine = (s) => norm(`Last changed by ${s.updatedBy} on ${whenText(s.updatedAt)}`)

function answerGet(pathname, settings) {
  const ok = (body) => ({ status: 200, body })
  if (pathname === '/api/auth/session') return ok({ authenticated: true, user: SUPER_ADMIN, appTimeZone: APP_ZONE })
  if (pathname === SETTINGS_URL) return ok(settings)
  // The rest of Data issues, each answered with nothing to report.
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

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the Cancelled loads switch check"}')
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
  const crop = path.join(SHOTS, `${PHASE}-${size.tag}-${step}-${what}-panel.png`)
  if (await panel(page).count()) await panel(page).first().screenshot({ path: crop })
  return path.basename(file)
}

// ---------------------------------------------------------------- page helpers
const panel = (page) => page.locator('section.section', { has: page.locator('.section-title', { hasText: TITLE }) })
const settle = async (page) => { await page.mouse.move(1, 1); await page.waitForTimeout(450) }

// One page on Data issues: GET settings answers `settings`; the panel's PUT answers `putAnswer`, and each one sent is
// kept in `seen.puts` with its body and X-Requested-With.
async function openPage(browser, size, { settings, putAnswer = null }) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  const seen = { puts: [] }
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() === 'PUT' && u.pathname === SETTINGS_URL) {
      let body
      try { body = JSON.parse(req.postData() || 'null') } catch { body = '(not JSON)' }
      seen.puts.push({ body, xrw: req.headers()['x-requested-with'] || '' })
      const out = putAnswer || { status: 405, body: { error: 'No PUT is expected in this step' } }
      return route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) })
    }
    if (req.method() !== 'GET') { nonGets.push(`${size.tag}: ${req.method()} ${u.pathname}`); return route.fulfill({ status: 405, contentType: 'application/json', body: '{"error":"GET only in this check"}' }) }
    const out = answerGet(u.pathname, settings)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/admin/data-issues`, { waitUntil: 'domcontentloaded' })
  try {
    await panel(page).locator('.cl-switch-meta, .cl-switch-error').first().waitFor({ state: 'visible', timeout: 15000 })
  } catch {
    // A build without the panel: the step records what it saw.
  }
  await settle(page)
  return { ctx, page, seen }
}
async function view(page) {
  const p = panel(page)
  if (!(await p.count())) return { shown: false, blurb: '', word: '', meta: '', errors: [], checked: null, disabled: null }
  const text = async (sel) => { const l = p.locator(sel); return (await l.count()) ? norm(await l.first().textContent()) : '' }
  const box = p.locator('input[role="switch"]')
  const hasBox = (await box.count()) > 0
  return {
    shown: true,
    blurb: await text('.cl-switch-blurb'),
    word: await text('.cl-switch-word'),
    meta: await text('.cl-switch-meta'),
    errors: (await p.locator('.cl-switch-error').allTextContents()).map(norm).filter(Boolean),
    checked: hasBox ? await box.first().isChecked() : null,
    disabled: hasBox ? await box.first().isDisabled() : null,
  }
}
const brief = (v) => (v.shown
  ? `${v.word || '(no On/Off word)'}, checked=${v.checked}, disabled=${v.disabled}, line "${v.blurb}", meta "${v.meta}"${v.errors.length ? `, error "${v.errors.join(' | ')}"` : ''}`
  : 'no "Cancelled loads list" panel')
const putsText = (seen) => `${seen.puts.length} PUT(s)${seen.puts.map((p) => ` [body ${JSON.stringify(p.body)}, X-Requested-With "${p.xrw}"]`).join('')}`
async function measureSideways(page, size, step) {
  if (size.viewport.width >= 640) return
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  sideways.push({ step, over })
}
async function clickSwitch(page) {
  await panel(page).locator('input[role="switch"]').first().click({ timeout: 8000 })
  await settle(page)
}

// ---------------------------------------------------------------- the steps
async function step(browser, size, label, title, opts, fn) {
  let ctx = null
  try {
    const opened = await openPage(browser, size, opts)
    ctx = opened.ctx
    await fn(opened)
  } catch (e) {
    record(`${label}-${size.tag}`, title, 'the step runs', `stopped: ${String(e.message || e).slice(0, 160)}`, false)
  } finally {
    if (ctx) await ctx.close()
  }
}

async function run(browser, size) {
  const neverTitle = 'Never changed: the panel shows its line, Off and "Never changed (off)"'
  await step(browser, size, 'CS0', neverTitle, { settings: NEVER }, async ({ page, seen }) => {
    const v = await view(page)
    const f = await shot(page, size, 'CS0', 'never-changed-off')
    await measureSideways(page, size, 'CS0')
    record(`CS0-${size.tag}`, neverTitle,
      `"${BLURB}"; Off, unchecked, enabled; "${NEVER_LINE}"; no error; no PUT`, `${brief(v)}; ${putsText(seen)}`,
      v.shown && v.blurb === BLURB && v.word === 'Off' && v.checked === false && v.disabled === false && v.meta === NEVER_LINE && !v.errors.length && !seen.puts.length, f)
  })

  const onTitle = 'A made-up on state: On, and "Last changed by <account> on <date and time>"'
  await step(browser, size, 'CS1', onTitle, { settings: ON_STATE }, async ({ page, seen }) => {
    const v = await view(page)
    const f = await shot(page, size, 'CS1', 'on-last-changed')
    await measureSideways(page, size, 'CS1')
    record(`CS1-${size.tag}`, onTitle,
      `On, checked; "${changedLine(ON_STATE)}"; no error; no PUT`, `${brief(v)}; ${putsText(seen)}`,
      v.shown && v.word === 'On' && v.checked === true && v.meta === changedLine(ON_STATE) && !v.errors.length && !seen.puts.length, f)
  })

  const clickTitle = 'A click sends one PUT { enabled: true } with X-Requested-With, and the panel follows'
  await step(browser, size, 'CS2', clickTitle, { settings: NEVER, putAnswer: { status: 200, body: SAVED } }, async ({ page, seen }) => {
    await clickSwitch(page)
    const v = await view(page)
    const f = await shot(page, size, 'CS2', 'clicked-on')
    await measureSideways(page, size, 'CS2')
    const p = seen.puts[0]
    record(`CS2-${size.tag}`, clickTitle,
      `1 PUT [body {"enabled":true}, X-Requested-With "XMLHttpRequest"]; then On, checked, "${changedLine(SAVED)}", no error`,
      `${putsText(seen)}; then ${brief(v)}`,
      seen.puts.length === 1 && JSON.stringify(p.body) === '{"enabled":true}' && p.xrw === 'XMLHttpRequest'
        && v.word === 'On' && v.checked === true && v.meta === changedLine(SAVED) && !v.errors.length, f)
  })

  for (const refusal of REFUSALS) {
    const refusedTitle = `A made-up ${refusal.status} answer: the panel shows the server's own words and stays Off`
    await step(browser, size, `CS3-${refusal.tag}`, refusedTitle, { settings: NEVER, putAnswer: refusal }, async ({ page, seen }) => {
      await clickSwitch(page)
      const v = await view(page)
      const f = await shot(page, size, 'CS3', `refused-${refusal.tag}-server-words`)
      await measureSideways(page, size, `CS3-${refusal.tag}`)
      record(`CS3-${refusal.tag}-${size.tag}`, refusedTitle,
        `1 PUT; error "${refusal.body.error}"; Off, unchecked; "${NEVER_LINE}"`, `${putsText(seen)}; ${brief(v)}`,
        seen.puts.length === 1 && v.errors.includes(refusal.body.error) && v.word === 'Off' && v.checked === false && v.meta === NEVER_LINE, f)
    })
  }

  if (size.viewport.width < 640) {
    const worst = sideways.filter((s) => s.over > 1)
    record(`CSx-${size.tag}-scroll`, 'At 390 the page has no sideways scroll', 'scrollWidth - innerWidth <= 1 on every step',
      sideways.length ? sideways.map((s) => `${s.step} ${s.over}`).join(', ') : 'nothing measured', sideways.length > 0 && worst.length === 0)
  }
}

function writeResults() {
  const file = path.join(SHOTS, `results-${PHASE}.md`)
  const cell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const lines = [
    `# Cancelled loads list switch panel, ${PHASE}`, '',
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
  record('CSx-errors', 'No page errors, and nothing sent but GETs and the panel\'s PUTs', 'none',
    `${pageErrors.length} page error(s)${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}; other writes ${JSON.stringify(nonGets)}`, pageErrors.length === 0 && nonGets.length === 0)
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
