#!/usr/bin/env node
// B11, owner decision 2026-10-15: wherever a truck's live position, distance or
// ETA is shown, a last fix older than 30 minutes says how old it is ("Last seen
// 3 h ago"), and one older than 2 hours shows no distance and no ETA.
//
//   §1 client/src/lib/fixAge.js: the two thresholds (over 30 minutes, over 2
//      hours; exactly at each is still fresh), the wording through
//      formatAgeMs(), ISO / epoch / Date input, an unknown age (no text, no ETA)
//   §2 DriverRouteMap (the dispatch load detail and the public tracker), with a
//      feed's fixAt: rendered and mounted, a fresh fix keeps its miles, ETA and
//      arrival; 45 minutes old adds "Last seen 45 min ago"; 3 hours old shows
//      "Last seen 3 h ago" and no miles, no ETA, no arrival; without fixAt (the
//      driver app's own position) nothing changes
//   §3 the customer tracking page (TrackLoadView), mounted on a payload: it never
//      says how old the fix is (the customer sees where the truck is, not how long
//      ago): a 3-hour fix with an ETA still in the payload shows "Not available"
//      and hands the map no arrival; 45 minutes shows the ETA; no fix "Not
//      available yet"; the map gets no fix time. A truck stopped on evidence shows
//      "Stopped" and its drive left, no clock time and never "On time"; a payload
//      a link's token opened shows the driver in place of the truck; the page
//      sends the token after its # in its header; the all-trucks page's "#f="
//      hand-off leaves the address before any request, whatever the answer (a
//      per-load link's plain "#<token>" stays); through the real vue-router's
//      web history, neither the address nor history.state.current holds "#f="
//      after setup, nor after "Track another load" and Back
//   §4 the dispatch tracking map (TrackingMap), mounted on /api/locations/latest:
//      each driver row's age text and the glance metrics' distance and ETA
//   §5 the parts only a live map reaches (the marker popup, the route summary,
//      the route's distance label) and the load detail's fix time, from source
//
// No DOM, no server. Vue comes from this checkout's client/node_modules; the
// files under test come from LOGISX_ROOT (default: this checkout).
//   node scripts/test-fix-age-tracking.mjs
//   LOGISX_ROOT=/path/to/base node scripts/test-fix-age-tracking.mjs   # a base checkout: fails
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HERE = path.join(__dirname, '..')
const ROOT = process.env.LOGISX_ROOT || HERE
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p))
const read = (...p) => (exists(...p) ? fs.readFileSync(path.join(ROOT, ...p), 'utf8') : '')
const CLIENT_DIR = path.join(HERE, 'client')

let pass = 0
const failures = []
function ok(name, cond) {
  if (cond) { pass++; return }
  failures.push(name)
  console.log(`  FAIL  ${name}`)
}

const clientRequire = createRequire(path.join(CLIENT_DIR, 'package.json'))
const Vue = clientRequire('vue')
const { parse, compileScript } = clientRequire('vue/compiler-sfc')
const { renderToString } = clientRequire('vue/server-renderer')
const drain = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
// Rendered HTML to its visible text: comments dropped, tags as spaces, the two
// entities the renderer emits here decoded, whitespace collapsed.
function text(html) {
  const s = String(html)
  let out = ''
  let i = 0
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    if (lt === -1) { out += s.slice(i); break }
    out += s.slice(i, lt)
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      i = end === -1 ? s.length : end + 3
    } else {
      const end = s.indexOf('>', lt + 1)
      out += ' '
      i = end === -1 ? s.length : end + 1
    }
  }
  return out.replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}

// Compile a committed SFC's <script setup> + <template> into a component.
// Imports are resolved from `overrides` first; a .vue import becomes a stub
// that records its props; a relative .js import is loaded from ROOT.
const stubbed = []
function stub(name) {
  return Vue.defineComponent({
    name, inheritAttrs: false,
    setup(_, { attrs }) {
      return () => { stubbed.push({ name, attrs: { ...attrs } }); return Vue.h('div', { 'data-stub': name }) }
    },
  })
}
const lastStub = (name) => [...stubbed].reverse().find((s) => s.name === name) || null
const attr = (a, kebab, camel) => (a == null ? undefined : (kebab in a ? a[kebab] : a[camel]))
async function compileComponent(rel, overrides = {}) {
  const file = path.join(ROOT, rel)
  if (!fs.existsSync(file)) throw new Error(`${rel} does not exist`)
  const dir = path.dirname(file)
  const { descriptor } = parse(fs.readFileSync(file, 'utf8'), { filename: path.basename(file) })
  let body = compileScript(descriptor, { id: path.basename(file), inlineTemplate: true }).content
  const specs = []
  body = body.replace(/^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, names, q, spec) => {
    specs.push(spec)
    const binds = names.split(',').map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/\s+as\s+/, ': '))
    return `const { ${binds.join(', ')} } = __deps[${JSON.stringify(spec)}];`
  })
  body = body.replace(/^import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, name, q, spec) => {
    specs.push(spec)
    return `const ${name} = __deps[${JSON.stringify(spec)}].default;`
  })
  body = body.replace(/^export default\s*/m, 'return ')
  if (/^\s*(import|export)\s/m.test(body)) throw new Error(`${rel}: an import/export this harness cannot map`)
  const deps = { vue: overrides.vue || Vue }
  for (const spec of specs) {
    if (spec === 'vue') continue
    if (spec in overrides) deps[spec] = overrides[spec]
    else if (spec.endsWith('.vue')) deps[spec] = { default: stub(path.basename(spec, '.vue')) }
    else deps[spec] = await import(pathToFileURL(path.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`)).href)
  }
  return new Function('__deps', body)(deps)
}
async function ssr(Comp, props) {
  return text(await renderToString(Vue.createSSRApp(Comp, props)))
}

// A minimal in-memory renderer, so a component can be MOUNTED (watchers run,
// awaits resolve, the template re-renders) without a DOM. `plugins` are installed
// first (a router), as the app's main.js installs them.
function mountInMemory(Comp, props, { components = {}, plugins = [] } = {}) {
  const node = (type, tag) => Vue.markRaw({ type, tag, children: [], parent: null, props: {}, style: {}, text: '', addEventListener() {}, removeEventListener() {} })
  const ops = {
    insert(child, parent, anchor) {
      if (child.parent) ops.remove(child)
      const i = anchor ? parent.children.indexOf(anchor) : -1
      if (i >= 0) parent.children.splice(i, 0, child); else parent.children.push(child)
      child.parent = parent
    },
    remove(child) {
      const p = child.parent
      if (!p) return
      const i = p.children.indexOf(child)
      if (i >= 0) p.children.splice(i, 1)
      child.parent = null
    },
    createElement: (tag) => node('el', tag),
    createText: (t) => Object.assign(node('text'), { text: t }),
    createComment: (t) => Object.assign(node('comment'), { text: t }),
    setText(n, t) { n.text = t },
    setElementText(el, t) { el.children = []; if (t) ops.insert(Object.assign(node('text'), { text: t }), el) },
    parentNode: (n) => n.parent,
    nextSibling(n) { const p = n.parent; if (!p) return null; return p.children[p.children.indexOf(n) + 1] || null },
    querySelector: () => null,
    setScopeId() {},
    patchProp(el, key, prev, next) { el.props[key] = next },
    // Markup Vue hoisted as one static string (an icon's SVG): kept as its visible text.
    insertStaticContent(content, parent, anchor) {
      const n = Object.assign(node('text'), { text: String(content).replace(/<[^>]*>/g, ' ') })
      ops.insert(n, parent, anchor)
      return [n, n]
    },
  }
  const { createApp } = Vue.createRenderer(ops)
  const root = node('el', 'root')
  const app = createApp(Comp, props)
  for (const p of plugins) app.use(p)
  for (const [name, c] of Object.entries(components)) app.component(name, c)
  app.mount(root)
  const textOf = (n) => (n.type === 'text' ? n.text : n.type === 'el' ? n.children.map(textOf).join(' ') : '')
  return { root, app, text: () => textOf(root).replace(/\s+/g, ' ').trim(), unmount: () => app.unmount() }
}

const MIN = 60 * 1000
const HOUR = 60 * MIN
const ago = (ms) => new Date(Date.now() - ms).toISOString()

// ══ §1 the helper ════════════════════════════════════════════════════════════
let fa = null
try { fa = exists('client', 'src', 'lib', 'fixAge.js') ? await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'lib', 'fixAge.js')).href) : null } catch { fa = null }
ok('§1 client/src/lib/fixAge.js exists', !!fa)
if (fa) {
  const NOW = Date.parse('2026-10-15T16:00:00Z')
  ok('§1 the thresholds: 30 minutes and 2 hours', fa.LAST_SEEN_AFTER_MS === 30 * MIN && fa.NO_ETA_AFTER_MS === 2 * HOUR)
  ok('§1 the age of an ISO fix, an epoch fix and a Date fix',
    fa.fixAgeMs('2026-10-15T13:00:00Z', NOW) === 3 * HOUR && fa.fixAgeMs(NOW - 5 * MIN, NOW) === 5 * MIN && fa.fixAgeMs(new Date(NOW - MIN), NOW) === MIN)
  ok('§1 a fix a little ahead of this clock is 0 old; a missing or unreadable one has no age',
    fa.fixAgeMs(NOW + 5000, NOW) === 0 && fa.fixAgeMs(null, NOW) === null && fa.fixAgeMs('', NOW) === null && fa.fixAgeMs('not a time', NOW) === null)
  ok('§1 at 30 minutes exactly: no "Last seen"; one minute later: "Last seen 31 min ago"',
    fa.lastSeenText(30 * MIN) === '' && fa.lastSeenText(31 * MIN) === 'Last seen 31 min ago')
  ok('§1 "Last seen 3 h ago" at 3 h 20 min; "Last seen 2 d ago" at 50 h',
    fa.lastSeenText(3 * HOUR + 20 * MIN) === 'Last seen 3 h ago' && fa.lastSeenText(50 * HOUR) === 'Last seen 2 d ago')
  ok('§1 an unknown age says nothing', fa.lastSeenText(null) === '' && fa.lastSeenText(NaN) === '')
  ok('§1 ETA and distance allowed up to 2 hours exactly, not a millisecond more',
    fa.fixAllowsEta(0) === true && fa.fixAllowsEta(2 * HOUR) === true && fa.fixAllowsEta(2 * HOUR + 1) === false)
  ok('§1 never for an unknown age', fa.fixAllowsEta(null) === false && fa.fixAllowsEta(NaN) === false)
  const hides = typeof fa.fixHidesFigures === 'function'
  ok('§1 fixHidesFigures() is exported', hides)
  if (hides) {
    ok('§1 a fix over 2 hours old, or one whose time can\'t be read, hides distance and ETA',
      fa.fixHidesFigures('2026-10-15T13:59:59Z', NOW) === true && fa.fixHidesFigures('not a time', NOW) === true)
    ok('§1 a fix of 2 hours or less hides nothing', fa.fixHidesFigures('2026-10-15T14:00:00Z', NOW) === false)
    ok('§1 no fix at all hides nothing: the planned figures were never measured from a fix',
      fa.fixHidesFigures(null, NOW) === false && fa.fixHidesFigures(undefined, NOW) === false && fa.fixHidesFigures('', NOW) === false)
  }
}

// ══ §2 DriverRouteMap ════════════════════════════════════════════════════════
const MAP_DEPS = {
  '../../composables/useApi': { useApi: () => ({ get: async () => ({}) }) },
  '../../composables/useGoogleMaps': { useGoogleMaps: () => ({ load: async () => ({}), createMap: async () => ({}) }), createDotPin: () => ({}) },
  '../../composables/useDriverPosition': { useDriverPosition: () => ({ startPhoneGps() {} }) },
  '../../composables/useVoiceGuidance': { useVoiceGuidance: () => ({ unlock() {} }) },
}
const MAP_HEADERS = ['Load ID', 'Job Status', 'Driver', 'Pickup Address', 'Drop-off Address', 'Origin Lat', 'Origin Lng', 'Dest Lat', 'Dest Lng']
const mapLoad = (status) => ({ 'Load ID': '7700123', 'Job Status': status, Driver: 'Driver A', 'Pickup Address': 'Town A, TX', 'Drop-off Address': 'Town B, GA', 'Origin Lat': '29.7', 'Origin Lng': '-95.3', 'Dest Lat': '33.7', 'Dest Lng': '-84.4' })
const LIVE = { latitude: 30.1, longitude: -94.2, source: 'eld' }
let RouteMap = null
try { RouteMap = await compileComponent('client/src/components/driver/DriverRouteMap.vue', MAP_DEPS) } catch (err) { ok(`§2 DriverRouteMap compiles in this harness (${err.message})`, false) }
if (RouteMap) {
  const base = { load: mapLoad('In Transit'), headers: MAP_HEADERS, driverPosition: LIVE, dispatchMode: true, showArrival: true }
  const old = await ssr(RouteMap, { ...base, fixAt: ago(3 * HOUR + 5 * MIN) })
  ok(`§2 rendered, a 3-hour fix: "Last seen 3 h ago" and why there is no ETA (${old.slice(0, 120)})`,
    old.includes('Last seen 3 h ago. No distance or ETA until the truck reports again.'))
  const mid = await ssr(RouteMap, { ...base, fixAt: ago(45 * MIN + 10000) })
  ok(`§2 rendered, a 45-minute fix: "Last seen 45 min ago", nothing withheld (${mid.slice(0, 120)})`,
    mid.includes('Last seen 45 min ago') && !mid.includes('No distance or ETA'))
  const fresh = await ssr(RouteMap, { ...base, fixAt: ago(10 * MIN) })
  ok('§2 rendered, a 10-minute fix: no "Last seen"', !/Last seen/.test(fresh))
  const own = await ssr(RouteMap, { ...base })
  ok('§2 rendered, no fixAt (the driver app): no "Last seen"', !/Last seen/.test(own))
  ok('§2 the prop defaults to null', /fixAt: \{ type: \[String, Number\], default: null \}/.test(read('client', 'src', 'components', 'driver', 'DriverRouteMap.vue')))

  // Mounted, with the map script and /api/route answering as in production.
  class Marker { constructor(o) { Object.assign(this, o) } addEventListener() {} }
  class Polyline { constructor(o) { this.o = { ...o } } setMap() {} get(k) { return this.o[k] } set(k, v) { this.o[k] = v } setPath() {} }
  class LatLngBounds { extend() {} getCenter() { return { lat: 0, lng: 0 } } }
  globalThis.google = { maps: { marker: { AdvancedMarkerElement: Marker }, Polyline, LatLngBounds, MapTypeControlStyle: { HORIZONTAL_BAR: 1 }, ControlPosition: { TOP_LEFT: 1 } } }
  const liveDeps = {
    ...MAP_DEPS,
    '../../composables/useApi': { useApi: () => ({ get: async () => ({ routes: [{ route: [{ latitude: 30.1, longitude: -94.2 }, { latitude: 32, longitude: -88 }, { latitude: 33.7, longitude: -84.4 }], distanceMiles: 85.2, etaMinutes: 95, steps: [] }], recommendedIdx: 0 }) }) },
    '../../composables/useGoogleMaps': { useGoogleMaps: () => ({ load: async () => globalThis.google.maps, createMap: async () => ({ fitBounds() {}, setCenter() {}, setZoom() {}, panTo() {} }) }), createDotPin: () => ({ addEventListener() {} }) },
  }
  let LiveMap = null
  try { LiveMap = await compileComponent('client/src/components/driver/DriverRouteMap.vue', liveDeps) } catch (err) { ok(`§2 DriverRouteMap mounts in this harness (${err.message})`, false) }
  if (LiveMap) {
    const mountAt = async (fixAt) => {
      const m = mountInMemory(LiveMap, { ...base, ...(fixAt === undefined ? {} : { fixAt }) })
      await drain()
      const t = m.text()
      m.unmount()
      return t
    }
    const freshTxt = await mountAt(ago(10 * MIN))
    ok(`§2 mounted, a 10-minute fix: miles, ETA and arrival as before (${freshTxt.slice(0, 120)})`,
      freshTxt.includes('85.2 mi') && freshTxt.includes('1h 35m ETA') && /Estimated arrival/.test(freshTxt) && !/Last seen/.test(freshTxt))
    const midTxt = await mountAt(ago(45 * MIN + 10000))
    ok('§2 mounted, a 45-minute fix: miles and ETA kept, and "Last seen 45 min ago"',
      midTxt.includes('85.2 mi') && midTxt.includes('1h 35m ETA') && midTxt.includes('Last seen 45 min ago'))
    const oldTxt = await mountAt(ago(3 * HOUR + 5 * MIN))
    ok(`§2 mounted, a 3-hour fix: no miles, no ETA, no arrival, and "Last seen 3 h ago" (${oldTxt.slice(0, 120)})`,
      !/\bmi\b/.test(oldTxt) && !/\bETA\b/.test(oldTxt.replace('No distance or ETA until the truck reports again.', '')) && !/Estimated arrival/.test(oldTxt) && oldTxt.includes('Last seen 3 h ago'))
    ok(`§2 mounted, a 3-hour fix: the Navigate button stays (only distance and ETA hide) (${oldTxt.slice(0, 80)})`, /\bNavigate\b/.test(oldTxt))
    const badTxt = await mountAt('not a time')
    ok('§2 mounted, an unreadable fix time: no miles, no ETA (an unknown age never shows one)', !/\bmi\b/.test(badTxt) && !/1h 35m ETA/.test(badTxt))
    const ownTxt = await mountAt(undefined)
    ok('§2 mounted, no fixAt (the driver app): miles and ETA exactly as before', ownTxt.includes('85.2 mi') && ownTxt.includes('1h 35m ETA') && !/Last seen/.test(ownTxt))
  }
  delete globalThis.google
}

// ══ §3 the customer tracking page ═══════════════════════════════════════════
const routerDeps = {
  // replace(): the address changes as vue-router changes it, its saved copy (history.state.current) included.
  'vue-router': {
    useRoute: () => ({ params: { loadId: 'T-100' }, path: '/track/T-100', query: {} }),
    useRouter: () => ({ push() {}, replace: async (to) => { window.history.replaceState({ ...(window.history.state || {}), current: to.path }, '', to.path) } }),
  },
  'socket.io-client': { io: () => ({ on() {}, emit() {}, disconnect() {} }) },
}
let Track = null
try { Track = await compileComponent('client/src/views/TrackLoadView.vue', routerDeps) } catch (err) { ok(`§3 TrackLoadView compiles in this harness (${err.message})`, false) }
if (Track) {
  const payload = (lastPing, eta) => ({
    loadId: 'T-100', status: 'In Transit', stages: [], phases: [],
    origin: { city: 'Town A', state: 'TX', zip: '' }, destination: { city: 'Town B', state: 'GA', zip: '' },
    originLat: 29.7, originLng: -95.3, destLat: 33.7, destLng: -84.4, truckUnit: '',
    lastPing, eta, route: [], distanceMiles: 812.4, etaMinutes: 750,
    scheduledPickup: '', scheduledDelivery: '', deliveredAt: null, actualPickup: null, actualDelivery: null,
  })
  const ETA = { distanceMiles: 120.5, minutesRemaining: 125, expectedAt: new Date(Date.now() + 125 * MIN).toISOString(), onTime: true }
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  // `hash`: the page's address after its #, read once when the page opens. `status`: the
  // answer's code; `offline`: the request fails. `events` records each address change and
  // request in order.
  const page = async (body, { hash = '', status = 200, offline = false } = {}) => {
    const sent = []
    const replaced = []
    const events = []
    globalThis.fetch = async (url, init) => {
      events.push('request')
      sent.push({ url, headers: { ...((init && init.headers) || {}) } })
      if (offline) throw new TypeError('made-up network failure')
      return { status, ok: status >= 200 && status < 300, json: async () => body }
    }
    globalThis.window = { location: { hash, pathname: '/track/T-100', search: '' }, history: { state: null, replaceState: (s, t, u) => { events.push('address'); replaced.push(u) } } }
    stubbed.length = 0
    const m = mountInMemory(Track, {}, { components: { 'router-link': stub('router-link') } })
    await drain()
    const t = m.text()
    const map = lastStub('DriverRouteMap')
    m.unmount()
    delete globalThis.window
    return { t, map: map ? map.attrs : null, sent, replaced, events }
  }
  const NO_AGE_RE = /Last seen|\bago\b|not reported its position/i
  const oldAt = ago(3 * HOUR + 5 * MIN)
  const old = await page(payload({ lat: 31, lng: -92, at: oldAt }, ETA))
  ok(`§3 a 3-hour fix, ETA still in the payload: "Not available", and no age (${old.t.slice(0, 160)})`,
    /Estimated arrival Not available We'll show an ETA as soon as we have one\./.test(old.t) && !old.t.includes('2h 5m') && !old.t.includes('120.5 mi') && !NO_AGE_RE.test(old.t))
  ok('§3 ...and the map gets no fix time and no arrival',
    attr(old.map, 'fix-at', 'fixAt') == null && attr(old.map, 'show-arrival', 'showArrival') === false && attr(old.map, 'arrival-at', 'arrivalAt') == null)
  const midAt = ago(45 * MIN + 10000)
  const mid = await page(payload({ lat: 31, lng: -92, at: midAt }, ETA))
  ok(`§3 a 45-minute fix: the ETA, and no "Last seen" or age (${mid.t.slice(0, 160)})`,
    mid.t.includes('2h 5m') && mid.t.includes('~120.5 mi') && !NO_AGE_RE.test(mid.t))
  ok('§3 ...and the map gets the arrival and no fix time', attr(mid.map, 'show-arrival', 'showArrival') === true && attr(mid.map, 'arrival-at', 'arrivalAt') === ETA.expectedAt && attr(mid.map, 'fix-at', 'fixAt') == null)
  // A truck stopped on evidence, its fix 2 h 30 min old (inside the server's 3-hour window).
  const STOPPED = { distanceMiles: 287.4, minutesRemaining: 255, expectedAt: null, onTime: null, arrivalLocal: null, stopped: true }
  const parked = await page(payload({ lat: 31, lng: -92, at: ago(150 * MIN) }, STOPPED))
  ok(`§3 a truck stopped on evidence: "Stopped" with its drive left, no clock time, no "On time", no age (${parked.t.slice(0, 200)})`,
    /Estimated arrival Stopped 4h 15m drive left · ~287\.4 mi/.test(parked.t) && !/On time|Not available|Today|Tomorrow|[AP]M E[SD]T/.test(parked.t) && !NO_AGE_RE.test(parked.t))
  ok('§3 ...the map gets no arrival for it', attr(parked.map, 'show-arrival', 'showArrival') === false && attr(parked.map, 'arrival-at', 'arrivalAt') == null)
  const parkedLate = await page(payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, { ...STOPPED, onTime: false }))
  ok(`§3 ...one that can't make its appointment even leaving now: "Delayed" (${parkedLate.t.slice(0, 200)})`, /Stopped 4h 15m drive left · ~287\.4 mi Delayed/.test(parkedLate.t))
  // A link's token: in the page's header, and a name it opened in place of the truck.
  const TOKEN = 'qa_made_up_load_track_token_'.padEnd(43, '0')
  const named = await page({ ...payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, ETA), truckUnit: '', driverName: 'Pat Example' }, { hash: `#${TOKEN}` })
  ok(`§3 a payload a link's token opened: the driver's name in place of the truck (${named.t.slice(0, 220)})`,
    /Driver Pat Example/.test(named.t) && !/Assigned truck|Truck #/.test(named.t))
  ok('§3 ...the token after the # went in the X-Fleet-Track-Token header, the page asking no-store',
    named.sent.length > 0 && named.sent.every((s) => s.headers['X-Fleet-Track-Token'] === TOKEN))
  ok('§3 ...a per-load link\'s token ("#<token>") stays in the address (a bookmark keeps it)', named.replaced.length === 0)
  // The all-trucks page's hand-off ("#f=<token>"): cleared from the address before the first
  // request, whatever comes back, and still sent in the header from memory.
  const NAMED = { ...payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, ETA), truckUnit: '', driverName: 'Pat Example' }
  const BARE = { ...payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, ETA), truckUnit: '101' }
  for (const [label, body, opts] of [
    ['a name', NAMED, {}],
    ['no name (the switch off, a driver to follow, a load off the list)', BARE, {}],
    ['a 503', { error: 'unavailable' }, { status: 503 }],
    ['a 429', { error: 'rate_limited' }, { status: 429 }],
    ['a 500', { error: 'track_failed' }, { status: 500 }],
    ['a 404', { error: 'not_found' }, { status: 404 }],
    ['no answer (offline)', null, { offline: true }],
  ]) {
    const r = await page(body, { hash: `#f=${TOKEN}`, ...opts })
    ok(`§3 the all-trucks hand-off with ${label}: cleared from the address before any request, sent in the header from memory`,
      JSON.stringify(r.replaced) === JSON.stringify(['/track/T-100']) && r.events[0] === 'address' && r.sent.length > 0
        && r.sent.every((s) => s.headers['X-Fleet-Track-Token'] === TOKEN))
  }
  const perLoadDown = await page({ error: 'unavailable' }, { hash: `#${TOKEN}`, status: 503 })
  ok('§3 ...a per-load link\'s plain "#<token>" stays in the address whatever the answer',
    perLoadDown.replaced.length === 0 && perLoadDown.sent.every((s) => s.headers['X-Fleet-Track-Token'] === TOKEN))
  const badHandoff = await page(BARE, { hash: '#f=not-a-token' })
  ok('§3 ...a hand-off that holds no token: nothing sent, the address left as it is', badHandoff.replaced.length === 0 && badHandoff.sent.every((s) => !('X-Fleet-Track-Token' in s.headers)))
  const bare = await page({ ...payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, ETA), truckUnit: '101' }, { hash: '#not-a-token' })
  ok(`§3 a bare answer: the truck as before; no token sent for a hash that isn't one (${bare.t.slice(0, 200)})`,
    /Assigned truck Truck #101/.test(bare.t) && !/Driver Pat/.test(bare.t) && bare.sent.every((s) => !('X-Fleet-Track-Token' in s.headers)))
  const fresh = await page(payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, ETA))
  ok('§3 a 5-minute fix: the ETA and no age', fresh.t.includes('2h 5m') && !/Last seen/.test(fresh.t))
  // The badge shows the ETA on the receiver's clock, zone named (lib/eta-on-time.js).
  const zoned = await page(payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, { ...ETA, onTime: false, arrivalLocal: 'Oct 15, 2:30 PM CDT' }))
  ok(`§3 the badge names the verdict and the ETA with its zone (${zoned.t.slice(0, 200)})`, /Delayed\s*ETA Oct 15, 2:30 PM CDT/.test(zoned.t))
  ok(`§3 ...and the ETA line above it reads the same clock, so one ETA never shows as two times (${zoned.t.slice(0, 200)})`,
    /~120\.5 mi · Oct 15, 2:30 PM CDT/.test(zoned.t) && !/~120\.5 mi · [A-Z][a-z]{2} \d+, \d{4}, \d+:\d+ [AP]M E[SD]T/.test(zoned.t))
  ok(`§3 without the receiver's clock the ETA line keeps US Eastern, labelled (${fresh.t.slice(0, 200)})`, /~120\.5 mi · [A-Z][a-z]{2} \d+, \d{4}, \d+:\d+ [AP]M E[SD]T/.test(fresh.t))
  ok('§3 ...and a payload without it shows the verdict alone', /On time/.test(fresh.t) && !/ETA Oct/.test(fresh.t))
  const noEta = await page(payload({ lat: 31, lng: -92, at: ago(5 * MIN) }, null))
  ok(`§3 a 5-minute fix with no ETA (no drop-off coordinates): "Not available yet", not the old-fix wording (${noEta.t.slice(0, 160)})`,
    /Not available yet/.test(noEta.t) && !/not reported its position recently/.test(noEta.t) && !/Last seen/.test(noEta.t))
  const none = await page(payload(null, null))
  ok('§3 no fix: "Not available yet", as before, and no fix time for the map',
    /Not available yet/.test(none.t) && !/Last seen/.test(none.t) && attr(none.map, 'fix-at', 'fixAt') == null)

  // The hand-off through the real vue-router and its web history, on a browser history kept
  // here (each entry's address and state, as structured-cloned by a browser). The router
  // keeps its own copy of the address in history.state; Back must not bring the token back.
  const browser = (url) => {
    const entries = [{ url, state: null }]
    let index = 0
    const listeners = {}
    const parts = (u) => { const m = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(u); return { pathname: m[1], search: m[2] || '', hash: m[3] || '' } }
    const local = (u) => String(u).replace(/^\w+:\/\/[^/]+/, '')
    const copy = (s) => (s == null ? null : JSON.parse(JSON.stringify(s)))
    const location = {
      protocol: 'http:', host: '127.0.0.1:3198',
      get pathname() { return parts(entries[index].url).pathname },
      get search() { return parts(entries[index].url).search },
      get hash() { return parts(entries[index].url).hash },
    }
    const history = {
      get state() { return entries[index].state },
      get length() { return entries.length },
      replaceState(state, title, u) { entries[index] = { url: u == null ? entries[index].url : local(u), state: copy(state) } },
      pushState(state, title, u) { entries.splice(index + 1); entries.push({ url: local(u), state: copy(state) }); index += 1 },
      go(delta) { index += delta; for (const f of listeners.popstate || []) f({ state: entries[index].state }) },
      back() { this.go(-1) },
    }
    const win = {
      location, history, scrollX: 0, scrollY: 0,
      addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f) },
      removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter((g) => g !== f) },
    }
    return { win, location, history, entries, at: () => entries[index] }
  }
  const b = browser(`/track/T-100#f=${TOKEN}`)
  Object.assign(globalThis, { window: b.win, location: b.location, history: b.history })
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, querySelector: () => null }
  const realSent = []
  globalThis.fetch = async (url, init) => { realSent.push({ ...((init && init.headers) || {}) }); return { status: 200, ok: true, json: async () => BARE } }
  let realRouter = null
  try { realRouter = clientRequire('vue-router/dist/vue-router.prod.cjs') } catch (err) { ok(`§3 vue-router loads in this harness (${err.message})`, false) }
  if (realRouter) {
    const Routed = await compileComponent('client/src/views/TrackLoadView.vue', { 'vue-router': realRouter, 'socket.io-client': routerDeps['socket.io-client'] })
    const router = realRouter.createRouter({ history: realRouter.createWebHistory('/'), routes: [{ path: '/track', component: Routed }, { path: '/track/:loadId', component: Routed }] })
    // The app's first navigation (router.install() makes the same one), then the page.
    await router.push(router.options.history.location)
    const atOpen = b.history.state && b.history.state.current
    const m = mountInMemory(Routed, {}, { plugins: [router], components: { 'router-link': stub('router-link') } })
    await drain()
    const afterSetup = { url: b.at().url, current: b.history.state && b.history.state.current }
    // "Track another load", then Back.
    await router.push('/track')
    await drain()
    router.back()
    await drain()
    const afterBack = { url: b.at().url, current: b.history.state && b.history.state.current, route: router.currentRoute.value.fullPath }
    const everything = JSON.stringify(b.entries)
    m.unmount()
    ok(`§3 (check) the router itself saved the opening address with the hand-off in history.state.current (${atOpen})`, atOpen === `/track/T-100#f=${TOKEN}`)
    ok(`§3 the hand-off cleared through the router at setup: the address and history.state.current hold no "#f=" (${JSON.stringify(afterSetup)})`,
      afterSetup.url === '/track/T-100' && afterSetup.current === '/track/T-100')
    ok(`§3 ..."Track another load", then Back: the address, history.state.current and the route hold no "#f=" (${JSON.stringify(afterBack)})`,
      afterBack.url === '/track/T-100' && afterBack.current === '/track/T-100' && afterBack.route === '/track/T-100')
    ok('§3 ...no history entry or saved state holds the token anywhere, and the first request still sent it from memory',
      !everything.includes(TOKEN) && !everything.includes('#f=') && realSent.length > 0 && realSent[0]['X-Fleet-Track-Token'] === TOKEN)
  }
  for (const k of ['window', 'location', 'history']) delete globalThis[k]
  delete globalThis.fetch
  delete globalThis.document
}

// ══ §4 the dispatch tracking map ════════════════════════════════════════════
{
  const locations = [
    { driver: 'Driver Fresh', latitude: 30, longitude: -95, speed: 20, timestamp: ago(5 * MIN), source: 'routemate', noGps: false, distanceMiles: 80, etaMinutes: 90, etaStatus: 'on_time', activeLoads: [{ loadId: 'L1', status: 'In Transit' }] },
    { driver: 'Driver Mid', latitude: 31, longitude: -94, speed: 0, timestamp: ago(45 * MIN + 10000), source: 'routemate', noGps: false, distanceMiles: 70, etaMinutes: 60, etaStatus: 'on_time', activeLoads: [{ loadId: 'L2', status: 'In Transit' }] },
    { driver: 'Driver Old', latitude: 32, longitude: -93, speed: 0, timestamp: ago(3 * HOUR + 5 * MIN), source: 'routemate', noGps: false, distanceMiles: 60, etaMinutes: 50, pickupEtaMinutes: 20, etaStatus: 'delayed', activeLoads: [{ loadId: 'L3', status: 'Dispatched' }] },
  ]
  const deps = {
    '../../composables/useApi': { useApi: () => ({ get: async (u) => (u === '/api/locations/latest' ? { locations: locations.map((l) => ({ ...l })) } : { available: false }) }) },
    '../../composables/useSocket': { useSocket: () => ({ connect() {}, register() {}, on() {}, off() {} }) },
    '../../composables/useGoogleMaps': {
      useGoogleMaps: () => ({ load: () => new Promise(() => {}), createMap: async () => ({}) }),
      createDotPin: () => ({}), createTruckArrow: () => ({}), createFuelPricePin: () => ({}),
    },
  }
  globalThis.cancelAnimationFrame = () => {}
  let Tracking = null
  try { Tracking = await compileComponent('client/src/components/dashboard/TrackingMap.vue', deps) } catch (err) { ok(`§4 TrackingMap compiles in this harness (${err.message})`, false) }
  if (Tracking) {
    stubbed.length = 0
    const m = mountInMemory(Tracking, { visible: true })
    await drain()
    const t = m.text()
    const glance = stubbed.filter((s) => s.name === 'DriverGlanceMetrics').slice(-3).map((s) => s.attrs)
    m.unmount()
    ok(`§4 a 5-minute fix keeps its short age; 45 minutes and 3 hours read "Last seen" (${t.slice(0, 200)})`,
      /Driver Fresh .*5m ago/.test(t) && /Driver Mid .*Last seen 45 min ago/.test(t) && /Driver Old .*Last seen 3 h ago/.test(t) && !/Driver Fresh [^]*?Last seen[^]*?Driver Mid/.test(t))
    const [g1, g2, g3] = glance
    ok('§4 the fresh and the 45-minute rows keep their distance and ETA',
      glance.length === 3 && attr(g1, 'distance-miles', 'distanceMiles') === 80 && attr(g1, 'eta-minutes', 'etaMinutes') === 90 &&
      attr(g2, 'distance-miles', 'distanceMiles') === 70 && attr(g2, 'eta-minutes', 'etaMinutes') === 60)
    ok('§4 the 3-hour row gets no distance, no ETA, no shipper ETA and no on-time verdict',
      !!g3 && attr(g3, 'distance-miles', 'distanceMiles') == null && attr(g3, 'eta-minutes', 'etaMinutes') == null && attr(g3, 'eta-epoch-ms', 'etaEpochMs') == null &&
      attr(g3, 'pickup-eta-minutes', 'pickupEtaMinutes') == null && attr(g3, 'pickup-eta-epoch-ms', 'pickupEtaEpochMs') == null && attr(g3, 'eta-status', 'etaStatus') === 'unknown')
  }
  delete globalThis.cancelAnimationFrame
}

// ══ §5 what only a live map reaches, from source ════════════════════════════
{
  const TM = read('client', 'src', 'components', 'dashboard', 'TrackingMap.vue')
  const popupAt = TM.indexOf('function buildDriverPopupContent(')
  const popup = popupAt < 0 ? '' : TM.slice(popupAt, TM.indexOf('\n}\n', popupAt))
  ok('§5 the marker popup says "Last seen" for an old fix', /const lastSeen = locLastSeen\(loc\)/.test(popup) && /if \(lastSeen\) html \+=/.test(popup))
  ok('§5 the popup\'s ETA, miles remaining and miles to pickup need a fix of 2 hours or less',
    /const showEta = locShowsEta\(loc\)/.test(popup) && /if \(showEta && loc\.etaMinutes != null/.test(popup) &&
    /if \(showEta && loc\.distanceMiles != null/.test(popup) && /if \(showEta && selectedDriver\.value === loc\.driver && originLatLng\.value/.test(popup))
  ok('§5 the route summary hides miles and ETA for an old fix and shows its age',
    /v-if="selectedShowsEta && routeDistance != null"/.test(TM) && /v-if="selectedShowsEta && routeEta != null"/.test(TM) && /\{\{ selectedLastSeen \}\}/.test(TM))
  ok('§5 the route\'s distance label needs a fix of 2 hours or less', /if \(routeDistance\.value != null && selectedShowsEta\.value\)/.test(TM))
  ok('§5 a selected driver with no GPS fix keeps the planned pickup-to-drop-off figures (only a fix over 2 hours old hides them)',
    /const selectedShowsEta = computed\(\(\) => !!selectedDriverLoc\.value && !fixHidesFigures\(selectedDriverLoc\.value\.noGps \? null : selectedDriverLoc\.value\.timestamp, now\.value\)\)/.test(TM))
  ok('§5 the helpers read lib/fixAge.js on the 10 s clock',
    /return lastSeenText\(fixAgeMs\(loc && loc\.timestamp, now\.value\)\)/.test(TM) && /return fixAllowsEta\(fixAgeMs\(loc && loc\.timestamp, now\.value\)\)/.test(TM))
  const ACTIVE = read('client', 'src', 'components', 'dashboard', 'ActiveLoadsTab.vue')
  ok('§5 the dispatch load detail hands the map the ELD fix time',
    /<DriverRouteMap\b[^>]*:fix-at="mapDriverPosition \? mapDriverPosition\.fixAt : null"/.test(ACTIVE) && /fixAt: l\.timestamp \|\|/.test(ACTIVE))
}

if (failures.length) {
  console.error(`\n${pass} passed, ${failures.length} failed`)
  process.exit(1)
}
console.log(`\n${pass} passed, 0 failed`)
process.exit(0)
