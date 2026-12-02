#!/usr/bin/env node
// LogisX — what staff see while Google refuses the app's Gemini key, on made-up data only.
//
// At 1280x800 and 390x844:
//   G1  a Super Admin, the dashboard answering a billing outage (aiOutage): the red banner at the
//       top of the dashboard, above its header, with Google's cause, how to pay and since when;
//       no sideways scroll
//   G2  a Dispatcher, the same answer: the same banner
//   G3  a Super Admin, the dashboard answering aiOutage null: no banner
//   G4  a Super Admin drops a made-up rate con on the Job Board and the extract answers 503 with
//       cause billing: the drop zone names the billing payment, not "switched off"
//
// Like chr-send-badge.mjs this boots no server.js, opens no database, reads no settings file or
// key and signs nobody in. It serves the checkout's built client/dist from its own static server
// on 127.0.0.1 (E2E_PORT, default 3186) and answers every /api request in the browser with
// made-up fixtures. Every request to another host is aborted.
//
//   npm --prefix scripts/e2e ci     (once; playwright-core)
//   npm --prefix client run build   (the build under test)
//   node scripts/e2e/ai-outage-banner.mjs
//
// Env: E2E_PORT (default 3186; 3000 and 5173 are refused, and so is a port in use), HEADED=1,
// CHROME_PATH, E2E_WORK_DIR, SHOT_DIR (an absolute folder outside the checkout; screenshots are
// taken only when it is set). Exit 0 only when every step PASSes.
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import paths from './paths.cjs'

const PORT = Number(process.env.E2E_PORT || 3186)
const HOST = '127.0.0.1'
const BASE = `http://${HOST}:${PORT}`
const HEADED = process.env.HEADED === '1'
const DIST = path.join(paths.REPO, 'client', 'dist')
const SIZES = [
  { tag: '1280x800', viewport: { width: 1280, height: 800 } },
  { tag: '390x844', viewport: { width: 390, height: 844 } },
]

function die(msg) {
  console.error(`ai-outage-banner: ${msg}`)
  process.exit(2)
}

if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) die(`E2E_PORT must be a port number from 1024 to 65535; got "${process.env.E2E_PORT}"`)
if (PORT === 3000 || PORT === 5173) die(`refusing port ${PORT}: 3000 is production's port on the VPS and 5173 is Vite's`)
if (!fs.existsSync(path.join(DIST, 'index.html'))) die(`no ${path.join(DIST, 'index.html')}: run \`npm --prefix client run build\` first`)
if (process.env.SHOT_DIR) {
  const dir = process.env.SHOT_DIR
  if (!path.isAbsolute(dir)) die('SHOT_DIR must be an absolute path')
  const rel = path.relative(paths.REPO, path.resolve(dir))
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) die(`SHOT_DIR ${dir} is inside the checkout: pick a folder outside it`)
}

// ---------------------------------------------------------------- made-up fixtures
const USERS = {
  'Super Admin': { id: 91201, username: 'qa-ai-superadmin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA AI Super Admin', companyName: '', mustChangePassword: false },
  Dispatcher: { id: 91202, username: 'qa-ai-dispatcher', role: 'Dispatcher', driverName: '', email: '', fullName: 'QA AI Dispatcher', companyName: '', mustChangePassword: false },
}
const OUTAGE = {
  cause: 'billing',
  since: '2026-03-02T19:54:21.000Z',
  lastRefusedAt: '2026-03-02T20:00:32.000Z',
  title: 'Google Gemini needs a billing payment',
  body: "Google is refusing the app's AI requests: the AI Studio billing account has an outstanding balance. Until it's fixed, emailed rate cons don't become loads, dropping a rate con on the board fails, and receipt scans and invoice drafts need manual entry. A Super Admin pays it at aistudio.google.com/billing. Meanwhile a Super Admin can enter loads by hand under New Job.",
}
const HEADERS = ['Load ID', 'Driver', 'Status', 'Pickup', 'Drop-off', 'Rate']
const dashboard = (aiOutage) => ({
  timestamp: new Date().toISOString(),
  aiOutage,
  kpis: { activeLoads: 0, unassignedLoads: 0, completedThisWeek: 0, completedThisMonth: 0, fleetUtilization: { assigned: 0, total: 0 }, revenue: { total: 0, paid: 0, pending: 0 } },
  unassignedJobs: [], jobTrackingHeaders: HEADERS, completedHeaders: HEADERS, completedJobs: [], activeJobs: [],
  fleet: [], drivers: [], driverQueues: {},
})
const BILLING_LINE = "Rate cons can't be read: Google Gemini's billing needs a payment (a Super Admin pays it at aistudio.google.com/billing). Enter this load manually for now."

function answerGet(state, pathname) {
  if (pathname === '/api/auth/session') return { status: 200, body: { authenticated: true, user: USERS[state.role], appTimeZone: 'America/New_York' } }
  if (pathname === '/api/dashboard') return { status: 200, body: dashboard(state.outage) }
  if (pathname === '/api/load-ratings/averages') return { status: 200, body: { averages: {} } }
  if (pathname === '/api/truck-assignments') return { status: 200, body: { assignments: [] } }
  if (pathname === '/api/config/maps-key') return { status: 200, body: { key: 'qa-ai-no-key' } }
  if (pathname === '/api/locations/latest') return { status: 200, body: { locations: [] } }
  if (pathname === '/api/dispatch-notifications') return { status: 200, body: { notifications: [], unreadCount: 0 } }
  return null
}

// ---------------------------------------------------------------- the static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }

function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, BASE).pathname) } catch { rel = '/' }
  if (rel.startsWith('/api/') || rel.startsWith('/socket.io/') || rel.startsWith('/uploads/')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not served by the AI outage check"}')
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
const unanswered = new Set()
const pageErrors = []
function record(step, title, expected, observed, ok) {
  if (!ok) exitCode = 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}  ${title}: expected ${expected}; observed ${observed}`)
}

async function shot(page, name) {
  if (!process.env.SHOT_DIR) return
  const dir = path.resolve(process.env.SHOT_DIR)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  await page.screenshot({ path: path.join(dir, `ai-outage-banner-${name}.png`) })
}

// ---------------------------------------------------------------- page helpers
async function openPage(browser, size, state) {
  const phone = size.viewport.width < 640
  const ctx = await browser.newContext({ viewport: size.viewport, deviceScaleFactor: phone ? 3 : 1, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.host !== `${HOST}:${PORT}`) return route.abort()
    if (u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    state.reqs.push({ method: req.method(), path: u.pathname })
    if (req.method() === 'POST' && u.pathname === '/api/loads/ratecon/extract') {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'ratecon_extract_unavailable', cause: 'billing' }) })
    }
    if (req.method() !== 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    const out = answerGet(state, u.pathname)
    if (out === null) unanswered.add(u.pathname)
    return route.fulfill({ status: out ? out.status : 200, contentType: 'application/json', body: JSON.stringify(out ? out.body : {}) })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${size.tag}: ${String(e.message || e).slice(0, 200)}`))
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' })
  return { ctx, page }
}

const BANNER = '.ai-outage'
async function appears(page, selector, ms) {
  try { await page.waitForSelector(selector, { state: 'visible', timeout: ms }); return true } catch { return false }
}
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim()

// ---------------------------------------------------------------- the steps
async function bannerRun(browser, size, step, role) {
  const state = { role, outage: OUTAGE, reqs: [] }
  const { ctx, page } = await openPage(browser, size, state)
  try {
    const shown = await appears(page, BANNER, 15000)
    const text = shown ? flat(await page.locator(BANNER).first().textContent()) : ''
    // The banner is the dashboard column's first element, above the "Operations Dashboard" header.
    const first = shown && await page.evaluate(() => {
      const b = document.querySelector('.ai-outage')
      const h = document.querySelector('.dash-header')
      return !!(b && h && b.parentElement === h.parentElement && (b.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING)
        && b.parentElement.firstElementChild === b)
    })
    const sideways = await page.evaluate(() => document.scrollingElement.scrollWidth > window.innerWidth + 1)
    await shot(page, `${step}-${size.tag}`)
    const want = [OUTAGE.title, 'outstanding balance', 'aistudio.google.com/billing', 'New Job', 'Since ']
    record(`${step}-${size.tag}`, `${role}: a billing outage shows the banner`, 'the banner, first above the header, with the title, the cause, how to pay, New Job and since when; no sideways scroll',
      `shown ${shown}, first ${first}, missing ${JSON.stringify(want.filter((w) => !text.includes(w)))}, sideways scroll ${sideways}`,
      shown && first && want.every((w) => text.includes(w)) && !sideways)
  } finally {
    await ctx.close()
  }
}

async function noOutageRun(browser, size) {
  const state = { role: 'Super Admin', outage: null, reqs: [] }
  const { ctx, page } = await openPage(browser, size, state)
  try {
    const header = await appears(page, '.dash-header', 15000)
    await page.waitForTimeout(1000)
    const count = await page.locator(BANNER).count()
    await shot(page, `G3-${size.tag}`)
    record(`G3-${size.tag}`, 'Gemini working (aiOutage null): no banner', 'the dashboard renders, no banner', `dashboard ${header}, banners ${count}`, header && count === 0)
  } finally {
    await ctx.close()
  }
}

async function dropRun(browser, size) {
  const state = { role: 'Super Admin', outage: OUTAGE, reqs: [] }
  const { ctx, page } = await openPage(browser, size, state)
  try {
    const zone = await appears(page, '.rc-dz', 15000)
    if (zone) {
      await page.locator('.rc-dz input[type="file"]').first().setInputFiles({ name: 'made-up-ratecon.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% made-up rate con for the e2e check\n%%EOF\n') })
    }
    const errShown = zone && await appears(page, '.rc-dz .rc-msg-error', 15000)
    const line = errShown ? flat(await page.locator('.rc-dz .rc-msg-error span').first().textContent()) : ''
    const posted = state.reqs.filter((r) => r.method === 'POST' && r.path === '/api/loads/ratecon/extract').length
    await shot(page, `G4-${size.tag}`)
    record(`G4-${size.tag}`, 'A drop while Google refuses for billing: the drop zone says why', `one extract POST; the line "${BILLING_LINE}"`,
      `drop zone ${zone}, extract POSTs ${posted}, line "${line}"`, zone && posted === 1 && line === BILLING_LINE)
  } finally {
    await ctx.close()
  }
}

async function main() {
  if (await portInUse(PORT)) die(`port ${PORT} is in use (another e2e server?): set E2E_PORT to a free one`)
  const server = http.createServer(serveDist)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve) })
  console.log(`ai-outage-banner: serving ${DIST} on ${BASE} (made-up data; no server.js)`)
  const browser = await chromium.launch({ executablePath: await paths.chromePath(), headless: !HEADED })
  try {
    for (const size of SIZES) {
      await bannerRun(browser, size, 'G1', 'Super Admin')
      await bannerRun(browser, size, 'G2', 'Dispatcher')
      await noOutageRun(browser, size)
      await dropRun(browser, size)
    }
  } finally {
    await browser.close()
    server.close()
  }
  console.log(`ai-outage-banner: endpoints answered with {} (not part of the verdict): ${[...unanswered].sort().join(', ') || 'none'}`)
  if (pageErrors.length) console.log(`ai-outage-banner: page errors (not part of the verdict): ${pageErrors.join(' | ')}`)
  process.exit(exitCode)
}

main().catch((e) => {
  console.error(`ai-outage-banner: aborted: ${e.stack || e}`)
  process.exit(1)
})
