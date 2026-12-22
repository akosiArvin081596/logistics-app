#!/usr/bin/env node
// LogisX — a sidebar click opens its page when the page's own file can't be loaded, as in a tab
// opened before a deploy, on made-up data only (a made-up Super Admin):
//   SC1 after a deploy: the tab is on /dashboard, the old Drivers file is gone (404) until the page is
//       loaded afresh; a click on Driver Database opens /drivers after one full load
//   SC2 no deploy, one dropped request: the same click opens /drivers
//   SC3 the file is missing for good: one full load, then the notice, and no second load
//   SC3b the notice's Reload, once the file is back, opens the page and the notice is gone
//   SC4 the page's stylesheet is the missing file: /drivers opens, with its styles
//   SC5 Back to a page whose file is gone opens that page
//   SC6 a file that fails after the user has moved on to another page leaves them where they are
//   SC7 a page whose file loads opens with no full load, as before
//   SC8 the notice at 1280 x 800 and 390 x 844: on screen, uncovered, no sideways scroll
//   SC9 no internet, at both sizes: the notice at once, still in the app, no automatic reload used up
//   SC9b Reload while offline stays in the app: the text blinks off and back, the button keeps its focus
//   SC9c back online, Reload opens the page that was asked for
//   SCy no write from any page
//
// Like payroll-check-screen.mjs: no server.js process, database, settings file, key or real sign-in.
// The checkout's built client/dist is served from 127.0.0.1 with server.js's own rule for a bundle file
// that isn't there (404, no-store), every /api request is answered in the browser, and every other host
// is aborted. A deploy is played by answering 404 for one built file until index.html is asked for again.
//   npm --prefix scripts/e2e ci     (once; playwright-core)
//   npm run build:client            (the build under test)
//   node scripts/e2e/stale-chunk-reload.mjs
// Env: E2E_PORT (default: a free port; 3000, 5173 and 3901 are refused), HEADED=1, CHROME_PATH,
// E2E_WORK_DIR, STEPS (e.g. SC1,SC2), SHOT_DIR (an absolute folder outside the checkout; default
// ~/LogisX-replica/screens/stale-chunk-reload). Run it outside the Bash sandbox (Chrome binds its own
// sockets). Exit 0 only when every row PASSes.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'
import paths from './paths.cjs'

const HOST = '127.0.0.1'
const REFUSED_PORTS = [3000, 5173, 3901]
const ASKED_PORT = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : 0
const DIST = path.join(paths.REPO, 'client', 'dist')
const SHOT_DIR = process.env.SHOT_DIR || path.join(os.homedir(), 'LogisX-replica', 'screens', 'stale-chunk-reload')
const STEPS = (process.env.STEPS || '').split(',').map((s) => s.trim()).filter(Boolean)
const DESKTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }
const NOTICE = '[data-testid="chunk-load-notice"]'
const NOTICE_TEXT = 'Couldn\'t load this page. Reload'
const SETTLE_MS = 2500

function die(msg) {
  console.error(`stale-chunk-reload: ${msg}`)
  process.exit(2)
}
if (process.env.E2E_PORT && (!Number.isInteger(ASKED_PORT) || ASKED_PORT < 1024 || ASKED_PORT > 65535)) die(`E2E_PORT must be a port number from 1024 to 65535; got "${process.env.E2E_PORT}"`)
if (REFUSED_PORTS.includes(ASKED_PORT)) die(`refusing port ${ASKED_PORT}`)
if (!fs.existsSync(path.join(DIST, 'index.html'))) die(`no ${path.join(DIST, 'index.html')}: run \`npm run build:client\` first`)
if (!path.isAbsolute(SHOT_DIR)) die('SHOT_DIR must be an absolute path')
{
  const rel = path.relative(paths.REPO, SHOT_DIR)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) die(`SHOT_DIR ${SHOT_DIR} is inside the checkout: pick a folder outside it`)
}

// ---------------------------------------------------------------- the static server
// `world` is what one run's server does with one built file, and what it was asked for.
//   gone: a pattern of built files answered 404; healsOnLoad: the next page load brings them back
//   slow: a pattern held for slowMs, then answered 404
const newWorld = () => ({ gone: null, healsOnLoad: false, slow: null, slowMs: 0, pageLoads: [], missed: [] })
let world = newWorld()
let base = ''

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
function serveDist(req, res) {
  let rel
  try { rel = decodeURIComponent(new URL(req.url, base).pathname) } catch { rel = '/' }
  const missing = () => {
    world.missed.push(rel)
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('Not found')
  }
  // A WebSocket handshake isn't caught by the browser's request routing and arrives here: not a page load.
  if (rel.startsWith('/socket.io/')) {
    res.writeHead(404)
    return res.end()
  }
  if (world.slow && world.slow.test(rel)) return void setTimeout(missing, world.slowMs)
  if (world.gone && world.gone.test(rel)) return missing()
  const file = path.resolve(DIST, '.' + path.posix.normalize(rel))
  const found = file.startsWith(DIST + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
  if (!found && rel.startsWith('/assets/')) return missing()
  const target = found ? file : path.join(DIST, 'index.html')
  // Not a missing icon, which a browser window also asks for.
  if (!found && (req.headers.accept || '').includes('text/html')) {
    world.pageLoads.push(rel)
    if (world.healsOnLoad) world.gone = null
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
  fs.createReadStream(target).pipe(res)
}

// ---------------------------------------------------------------- the browser's made-up answers
const SUPER_ADMIN = { id: 1, username: 'qa-stale-admin', role: 'Super Admin', driverName: '', email: '', fullName: 'QA Stale Tab Admin', companyName: '', mustChangePassword: false }
const ANSWERS = {
  '/api/auth/session': { authenticated: true, user: SUPER_ADMIN, appTimeZone: 'America/New_York' },
  '/api/auth/setup-check': { needsSetup: false },
  '/api/dispatch-notifications': { notifications: [], unreadCount: 0 },
  '/api/invoices': { invoices: [], summary: null },
}
const writes = []

async function openTab(browser, startPath, viewport = DESKTOP) {
  const phone = viewport.width < 640
  const ctx = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1, serviceWorkers: 'block' })
  await ctx.route('**/*', (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.origin !== base || u.pathname.startsWith('/socket.io/')) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') writes.push(`${req.method()} ${u.pathname}`)
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ANSWERS[u.pathname] || {}) })
  })
  const page = await ctx.newPage()
  await page.goto(`${base}${startPath}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.sidebar a[href="/drivers"]', { state: 'attached', timeout: 15000 })
  await page.waitForFunction((p) => location.pathname === p, startPath, { timeout: 15000 })
  await page.waitForLoadState('networkidle')
  return { ctx, page }
}

// ---------------------------------------------------------------- helpers
const rows = []
function record(step, title, expected, observed, ok) {
  rows.push({ step, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}  ${title}\n        expected: ${expected}\n        observed: ${observed}`)
}
async function shot(page, name) {
  fs.mkdirSync(SHOT_DIR, { recursive: true, mode: 0o700 })
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) })
}
const clickNav = (page, to) => page.locator(`.sidebar a[href="${to}"]`).click()
const pathOf = (page) => new URL(page.url()).pathname
const heading = (page, text, ms = 10000) => page.getByRole('heading', { name: text, exact: true }).waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false)
const noticeShown = (page, ms = 10000) => page.waitForSelector(NOTICE, { state: 'visible', timeout: ms }).then(() => true, () => false)
const describe = (page, extra) => `at ${pathOf(page)}; full loads ${JSON.stringify(world.pageLoads)}; missing files ${JSON.stringify(world.missed.map((m) => m.replace(/-[\w-]{8}\./, '-<hash>.')))}${extra ? `; ${extra}` : ''}`

const DRIVERS_JS = /^\/assets\/DriversDbView-.*\.js$/
const DRIVERS_CSS = /^\/assets\/DriversDbView-.*\.css$/
const DASHBOARD_JS = /^\/assets\/DashboardView-.*\.js$/

// ---------------------------------------------------------------- the steps
async function opensDrivers(browser, step, title, setUp) {
  const { ctx, page } = await openTab(browser, '/dashboard')
  world.pageLoads = []
  await setUp(page)
  await clickNav(page, '/drivers')
  const shown = await heading(page, 'Driver Database')
  await shot(page, step.toLowerCase())
  record(step, title, 'at /drivers with the Driver Database heading within 10 s, after exactly one full load of /drivers, no notice',
    describe(page, `heading ${shown}`),
    shown && pathOf(page) === '/drivers' && world.pageLoads.join() === '/drivers' && await page.locator(NOTICE).count() === 0)
  await ctx.close()
}

const RUN = {
  SC1: (browser) => opensDrivers(browser, 'SC1', 'After a deploy: a click on Driver Database in an old tab opens the page', () => { world.gone = DRIVERS_JS; world.healsOnLoad = true }),

  SC2: (browser) => opensDrivers(browser, 'SC2', 'One dropped request, no deploy: the click still opens the page', async (page) => {
    await page.route((u) => DRIVERS_JS.test(u.pathname), (route) => route.abort('connectionreset'), { times: 1 })
  }),

  SC3: async (browser) => {
    const { ctx, page } = await openTab(browser, '/dashboard')
    world.pageLoads = []
    world.gone = DRIVERS_JS
    await clickNav(page, '/drivers')
    const shown = await noticeShown(page)
    await page.waitForTimeout(SETTLE_MS)
    const text = shown ? (await page.locator(NOTICE).innerText()).replace(/\s+/g, ' ').trim() : ''
    record('SC3', 'The file is missing for good: one full load, then the notice', 'one full load of /drivers, then "Couldn\'t load this page. Reload", and no second load',
      describe(page, `notice "${text}"`), shown && text === NOTICE_TEXT && world.pageLoads.join() === '/drivers')
    world.gone = null
    if (shown) await page.locator(`${NOTICE} button`).click()
    const opened = shown && await heading(page, 'Driver Database')
    record('SC3b', 'The notice\'s Reload, once the file is back', 'the Driver Database heading, no notice, one more full load',
      describe(page, `heading ${opened}; notices ${await page.locator(NOTICE).count()}`),
      opened && pathOf(page) === '/drivers' && await page.locator(NOTICE).count() === 0 && world.pageLoads.length === 2)
    await ctx.close()
  },

  SC4: async (browser) => {
    const { ctx, page } = await openTab(browser, '/dashboard')
    world.pageLoads = []
    world.gone = DRIVERS_CSS
    world.healsOnLoad = true
    await clickNav(page, '/drivers')
    const shown = await heading(page, 'Driver Database')
    const styled = await page.evaluate(() => [...document.styleSheets].some((s) => /DriversDbView-/.test(s.href || '') && s.cssRules.length > 0))
    record('SC4', 'The page\'s stylesheet is the missing file: the page opens with its styles', 'at /drivers with the heading and the page\'s own stylesheet, after one full load',
      describe(page, `heading ${shown}; stylesheet ${styled}`), shown && styled && pathOf(page) === '/drivers' && world.pageLoads.join() === '/drivers')
    await ctx.close()
  },

  SC5: async (browser) => {
    const { ctx, page } = await openTab(browser, '/dashboard')
    await clickNav(page, '/drivers')
    await heading(page, 'Driver Database')
    await page.reload({ waitUntil: 'networkidle' })
    world.pageLoads = []
    world.gone = DASHBOARD_JS
    world.healsOnLoad = true
    await page.evaluate(() => history.back())
    const at = await page.waitForFunction(() => location.pathname === '/dashboard' && !!document.querySelector('.sidebar a.active[href="/dashboard"]'), null, { timeout: 10000 }).then(() => true, () => false)
    await page.waitForTimeout(SETTLE_MS)
    record('SC5', 'Back to a page whose file is gone opens that page', 'at /dashboard, its sidebar entry active, after one full load, no notice',
      describe(page, `dashboard active ${at}`), at && pathOf(page) === '/dashboard' && world.pageLoads.join() === '/dashboard' && await page.locator(NOTICE).count() === 0)
    await ctx.close()
  },

  SC6: async (browser) => {
    const { ctx, page } = await openTab(browser, '/dashboard')
    world.pageLoads = []
    world.slow = DRIVERS_JS
    world.slowMs = 1500
    await clickNav(page, '/drivers')
    await clickNav(page, '/invoices')
    const shown = await heading(page, 'Invoices')
    await page.waitForTimeout(world.slowMs + SETTLE_MS)
    record('SC6', 'A file that fails after the user moved on changes nothing', 'still at /invoices, the old file asked for and missed, no full load, no notice',
      describe(page, `Invoices heading ${shown}`), shown && pathOf(page) === '/invoices' && world.missed.some((m) => DRIVERS_JS.test(m)) && world.pageLoads.length === 0 && await page.locator(NOTICE).count() === 0)
    await ctx.close()
  },

  SC7: async (browser) => {
    const { ctx, page } = await openTab(browser, '/dashboard')
    world.pageLoads = []
    await page.evaluate(() => { window.__sameTab = true })
    await clickNav(page, '/invoices')
    const invoices = await heading(page, 'Invoices')
    await clickNav(page, '/drivers')
    const drivers = await heading(page, 'Driver Database')
    const same = await page.evaluate(() => window.__sameTab === true)
    record('SC7', 'Pages whose files load open as before', 'Invoices then Driver Database, in the same document, no full load',
      describe(page, `Invoices ${invoices}, Drivers ${drivers}, same document ${same}`), invoices && drivers && same && world.pageLoads.length === 0)
    await ctx.close()
  },

  SC8: async (browser) => {
    for (const size of [DESKTOP, PHONE]) {
      world = newWorld()
      const { ctx, page } = await openTab(browser, '/dashboard', size)
      world.gone = DRIVERS_JS
      if (size === PHONE) await page.locator('.mobile-menu-btn').click()
      await clickNav(page, '/drivers')
      const shown = await noticeShown(page)
      await page.waitForTimeout(500)
      await shot(page, `sc8-notice-${size.width}`)
      const fit = shown ? await page.evaluate((sel) => {
        const box = document.querySelector(sel)
        const btn = box.querySelector('button')
        const r = box.getBoundingClientRect()
        const b = btn.getBoundingClientRect()
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
        return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), button: Math.round(b.height), uncovered: btn.contains(hit), sideways: document.scrollingElement.scrollWidth > innerWidth }
      }, NOTICE) : null
      record(`SC8-${size.width}`, `The notice at ${size.width} x ${size.height}`, 'wholly on screen, its button at least 40 px tall and uncovered, no sideways scroll',
        JSON.stringify(fit), !!fit && fit.left >= 0 && fit.top >= 0 && fit.right <= size.width && fit.bottom <= size.height && fit.button >= 40 && fit.uncovered && !fit.sideways)
      await ctx.close()
    }
  },

  SC9: async (browser) => {
    for (const size of [DESKTOP, PHONE]) {
      world = newWorld()
      const { ctx, page } = await openTab(browser, '/dashboard', size)
      world.pageLoads = []
      await page.evaluate(() => { window.__sameTab = true })
      // Read in the page: after a full load with no connection the tab is the browser's own error page.
      const state = () => page.evaluate((sel) => ({
        inApp: window.__sameTab === true && !!document.querySelector('.sidebar'),
        notice: (document.querySelector(sel)?.innerText || '').replace(/\s+/g, ' ').trim(),
        focused: document.activeElement === document.querySelector(`${sel} button`),
        claims: (() => { try { return Object.keys(sessionStorage).filter((k) => /chunkReload/.test(k)).length } catch { return -1 } })(),
      }), NOTICE).catch((e) => ({ inApp: false, notice: '', focused: false, claims: -1, error: String(e.message).split('\n')[0] }))
      const tell = (s, extra = '') => `tab at ${page.url().replace(base, '')}; ${JSON.stringify(s)}${extra}`

      await ctx.setOffline(true)
      if (size === PHONE) await page.locator('.mobile-menu-btn').click()
      await clickNav(page, '/drivers')
      await noticeShown(page, 5000)
      await page.waitForTimeout(SETTLE_MS)
      const first = await state()
      await shot(page, `sc9-offline-${size.width}`)
      record(`SC9-${size.width}`, `No internet at ${size.width} x ${size.height}: the app's own notice`, 'the app still on screen in the same document, the notice, no automatic reload used up',
        tell(first), first.inApp && first.notice === NOTICE_TEXT && first.claims === 0)

      const button = page.locator(`${NOTICE} button`)
      const usable = first.inApp && first.notice === NOTICE_TEXT
      let blinked = false
      if (usable) {
        const watch = page.waitForFunction((sel) => getComputedStyle(document.querySelector(`${sel} span`)).visibility === 'hidden', NOTICE, { timeout: 3000 }).then(() => true, () => false)
        await button.focus()
        await page.keyboard.press('Enter')
        blinked = await watch
        await page.waitForTimeout(1000)
      }
      const second = await state()
      record(`SC9b-${size.width}`, 'Reload while still offline', 'the app and the notice still on screen, the text gone for a moment and back, focus still on Reload',
        tell(second, `; blinked ${blinked}`), usable && second.inApp && second.notice === NOTICE_TEXT && second.focused && second.claims === 0 && blinked)

      await ctx.setOffline(false)
      if (second.inApp && second.notice) await button.click()
      const opened = await heading(page, 'Driver Database')
      const third = await state()
      record(`SC9c-${size.width}`, 'Back online: Reload', 'at /drivers with the Driver Database heading after one full load, no notice',
        tell(third, `; heading ${opened}; full loads ${JSON.stringify(world.pageLoads)}`), opened && pathOf(page) === '/drivers' && third.notice === '' && world.pageLoads.join() === '/drivers')
      await ctx.close()
    }
  },
}

async function main() {
  paths.warnNodeVersion('stale-chunk-reload')
  for (const s of STEPS) if (!RUN[s]) die(`STEPS names "${s}"; the steps are ${Object.keys(RUN).join(', ')}`)
  const server = http.createServer(serveDist)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(ASKED_PORT, HOST, resolve) })
  const { port } = server.address()
  if (REFUSED_PORTS.includes(port)) { server.close(); die(`the system picked port ${port}: set E2E_PORT to a free one`) }
  base = `http://${HOST}:${port}`
  console.log(`stale-chunk-reload: serving ${DIST} on ${base} (made-up data; no server.js process)`)
  let browser = null
  try {
    browser = await chromium.launch({ executablePath: await paths.chromePath(), headless: process.env.HEADED !== '1' })
    for (const [step, fn] of Object.entries(RUN)) {
      if (STEPS.length && !STEPS.includes(step)) continue
      world = newWorld()
      try { await fn(browser) } catch (e) { record(step, 'the step ran to its end', 'no abort', String(e.stack || e).split('\n').slice(0, 3).join(' '), false) }
    }
    record('SCy', 'No page sends a write', 'none', writes.join(', ') || 'none', writes.length === 0)
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
  const passed = rows.filter((r) => r.ok).length
  console.log(`stale-chunk-reload: ${passed}/${rows.length} PASS; screenshots ${SHOT_DIR}`)
  process.exitCode = passed === rows.length ? 0 : 1
}

main().catch((e) => {
  console.error(`stale-chunk-reload: aborted: ${e.stack || e}`)
  process.exitCode = 1
})
