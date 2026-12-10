#!/usr/bin/env node
// The Super Admin "Cancelled loads" page (list only) and its "Cancelled loads (N)"
// link on Active Loads: display only. GET /api/admin/cancelled-loads sends every
// value; its role gate and switch are the real controls
// (scripts/test-cancelled-loads-route.js).
//
//   §1 client/src/lib/cancelledLoadsView.js: who may see the link and page, the
//      link text, the Eastern date and labelled time, "Not recorded" for every
//      blank, the shared-login label, one note per recordedBy value the server
//      sends, the rate-con cell and line, the switched-off answer and its line,
//      the error line
//   §2 rendered (mounted without a DOM):
//      the link: a Super Admin gets "Cancelled loads (N)" after one GET; nothing
//      while the route hasn't answered, nothing when it says FEATURE_OFF (asked
//      again at the next dashboard:changed, shown once the route answers); no
//      number on another failure; a Dispatcher, Driver or Investor gets nothing
//      and asks nothing
//      the page and the rate-con dialog: the plan's column order, the blanks,
//      the shared login, "Also deleted", View only when rateCon.canView (for a
//      row with a Load ID) and opening the rate-con tile for that load, "Limited
//      to the owner" and the server's sentence otherwise, the switched-off line
//      alone, the server's words on a 503, the phone cards, nothing for any
//      other role
//   §3 wiring, from source: Super Admin route, the link on Active Loads only for
//      a Super Admin, GET only, no restore / revive / un-cancel / edit control,
//      no file URL anywhere but the reused tile
//   §4 each new SFC compiles (vue/compiler-sfc)
//
// Made-up values only. No DOM, no server. Vue comes from this checkout's
// client/node_modules; the files under test come from LOGISX_ROOT (default: this
// checkout).
//   node scripts/test-cancelled-loads-view.mjs
//   LOGISX_ROOT=/path/to/base node scripts/test-cancelled-loads-view.mjs   # a base checkout: fails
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
function eq(name, got, want) {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  ok(`${name}${g === w ? '' : `  (got ${g}, want ${w})`}`, g === w)
}

const clientRequire = createRequire(path.join(CLIENT_DIR, 'package.json'))
const Vue = clientRequire('vue')
const { parse, compileScript, compileTemplate } = clientRequire('vue/compiler-sfc')
const drain = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }

// Compile a committed SFC's <script setup> + <template> into a component.
// Imports resolve from `overrides` first; a .vue import becomes a stub that
// records its props and renders its default slot; a relative .js import loads
// from ROOT.
const stubbed = []
function stub(name) {
  return Vue.defineComponent({
    name, inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => { stubbed.push({ name, attrs: { ...attrs } }); return Vue.h('div', { 'data-stub': name }, slots.default ? slots.default() : []) }
    },
  })
}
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
  const deps = { vue: Vue }
  for (const spec of specs) {
    if (spec === 'vue') continue
    if (spec in overrides) deps[spec] = overrides[spec]
    else if (spec.endsWith('.vue')) deps[spec] = { default: stub(path.basename(spec, '.vue')) }
    else if (spec.startsWith('.')) deps[spec] = await import(pathToFileURL(path.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`)).href)
    else throw new Error(`${rel}: no override for ${spec}`)
  }
  return new Function('__deps', body)(deps)
}

// A minimal in-memory renderer, so a component can be MOUNTED (watchers run,
// awaits resolve, the template re-renders) without a DOM.
function mountInMemory(Comp, props, install = () => {}) {
  const node = (type, tag) => Vue.markRaw({ type, tag, children: [], parent: null, props: {}, text: '' })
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
  }
  const { createApp } = Vue.createRenderer(ops)
  const root = node('el', 'root')
  const app = createApp(Comp, props)
  install(app)
  app.mount(root)
  const textOf = (n) => (n.type === 'text' ? n.text : n.type === 'el' ? n.children.map(textOf).join(' ') : '')
  const all = (n, pred, out = []) => { if (pred(n)) out.push(n); for (const c of n.children || []) all(c, pred, out); return out }
  const clean = (s) => s.replace(/\s+/g, ' ').trim()
  return {
    text: () => clean(textOf(root)),
    textOf: (n) => clean(textOf(n)),
    all: (pred) => all(root, pred),
    unmount: () => app.unmount(),
  }
}

const RouterLinkStub = Vue.defineComponent({
  name: 'RouterLink',
  props: { to: { type: [String, Object], default: null } },
  setup(props, { slots }) {
    return () => Vue.h('a', { 'data-to': JSON.stringify(props.to) }, slots.default ? slots.default() : [])
  },
})
const withRouterLink = (app) => app.component('RouterLink', RouterLinkStub)

// An api stub: every call is recorded as "METHOD url"; get answers with reply().
function apiStub(reply) {
  const calls = []
  const rec = (method) => async (url) => { calls.push(`${method} ${url}`); if (method !== 'GET') throw new Error('not a GET'); return reply(url) }
  return { calls, api: { get: rec('GET'), post: rec('POST'), put: rec('PUT'), patch: rec('PATCH'), del: rec('DELETE') } }
}
const httpError = (status, code, message) => Object.assign(new Error(message || `Request failed (${status})`), { status, code: code || '', data: {} })

const LIB_REL = 'client/src/lib/cancelledLoadsView.js'
const LINK = 'client/src/components/dashboard/CancelledLoadsLink.vue'
const DIALOG = 'client/src/components/dashboard/CancelledLoadRateCon.vue'
const VIEW = 'client/src/views/CancelledLoadsView.vue'
const SERVER_LIB = 'lib/cancelled-loads-view.js'

// ------------------------------------------------------------------ §1 lib
const dt = await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'utils', 'datetime.js')).href)
dt.setAppTimeZone('America/New_York')
let lib = null
try {
  lib = exists(...LIB_REL.split('/')) ? await import(pathToFileURL(path.join(ROOT, LIB_REL)).href) : null
} catch { lib = null }
ok(`§1 ${LIB_REL} exists and loads`, !!lib)

let serverValues = null
try { serverValues = createRequire(path.join(ROOT, 'package.json'))(`./${SERVER_LIB}`).RECORDED_BY_VALUES } catch { serverValues = null }
ok(`§1 the route's ${SERVER_LIB} exports RECORDED_BY_VALUES`, Array.isArray(serverValues) && serverValues.length > 0)

if (lib) {
  eq('§1 only a Super Admin may see the link and page',
    ['Super Admin', 'Dispatcher', 'Driver', 'Investor', '', undefined, 'super admin'].map(lib.canSeeCancelledLoads),
    [true, false, false, false, false, false, false])
  eq('§1 the link names N, including 0', [3, 0].map(lib.cancelledLoadsLinkText), ['Cancelled loads (3)', 'Cancelled loads (0)'])
  eq('§1 no number while N is unknown or not a count', [null, undefined, -1, 2.5, '3'].map(lib.cancelledLoadsLinkText),
    ['Cancelled loads', 'Cancelled loads', 'Cancelled loads', 'Cancelled loads', 'Cancelled loads'])

  const cells = (l, i) => lib.cancelledLoadCells(l, i)
  // 2026-10-31T03:30:00Z is Fri Oct 30, 11:30 PM EDT (already Oct 31 in UTC);
  // 2026-11-01 05:30Z and 06:30Z are both 1:30 AM, either side of the DST end.
  const late = cells({ cancelledAt: '2026-10-31T03:30:00Z' })
  eq('§1 an evening cancel: the Eastern date, no zone label; the time with its label', [late.date, late.time],
    [{ text: 'Oct 30, 2026', missing: false }, { text: '11:30 PM EDT', missing: false }])
  eq('§1 either side of the DST end: Nov 1, 1:30 AM EDT then 1:30 AM EST', [
    cells({ cancelledAt: '2026-11-01T05:30:00Z' }).date.text, cells({ cancelledAt: '2026-11-01T05:30:00Z' }).time.text,
    cells({ cancelledAt: '2026-11-01T06:30:00Z' }).date.text, cells({ cancelledAt: '2026-11-01T06:30:00Z' }).time.text,
  ], ['Nov 1, 2026', '1:30 AM EDT', 'Nov 1, 2026', '1:30 AM EST'])

  const NR = { text: 'Not recorded', missing: true }
  const none = cells({ loadId: '7700103', hasLoadId: true, recordedBy: 'none', cancelledAt: '', cancelledBy: '', reason: '' })
  eq('§1 no record: date, time, cancelled by and reason all read "Not recorded"', [none.date, none.time, none.by, none.reason], [NR, NR, NR, NR])
  const noReason = cells({ recordedBy: 'cancel-button', cancelledAt: '2026-07-01T14:00:00Z', cancelledBy: 'made-up-admin-b', reason: '  ' })
  eq('§1 a cancel recorded before reasons were: time and account shown, the reason "Not recorded"',
    [noReason.date.missing, noReason.time.missing, noReason.by, noReason.reason], [false, false, { text: 'made-up-admin-b', missing: false }, NR])
  eq('§1 a time the formatter can\'t read is "Not recorded", never a guess', [cells({ cancelledAt: '2026-07-01 14:00:00' }).date, cells({ cancelledAt: 'garbage' }).time], [NR, NR])
  eq('§1 the shared login is named as the login, not a person', [
    cells({ cancelledBy: 'super_admin' }).by.text,
    cells({ cancelledBy: ' Super_Admin ' }).by.text,
    cells({ cancelledBy: 'made-up-admin-b' }).by.text,
  ], ['super_admin · shared login, person not recorded', 'Super_Admin · shared login, person not recorded', 'made-up-admin-b'])

  eq('§1 the five notes, word for word', ['cancel-button', 'status-override', 'driver-status', 'changed-after', 'none'].map(lib.recordedByNote), [
    'Cancel button',
    'Status override',
    'Driver status screen',
    "Changed after its last recorded cancel, so this cancel wasn't recorded",
    'No record: cancelled before the app kept cancel records, or by editing the sheet',
  ])
  if (Array.isArray(serverValues)) {
    eq('§1 every recordedBy value the route sends has a note, and no note is for a value it never sends',
      [...serverValues].sort(), Object.keys(lib.RECORDED_BY_NOTES).sort())
    ok('§1 ...and each note is non-empty', serverValues.every((v) => lib.recordedByNote(v).length > 0))
  }
  eq('§1 an unknown recordedBy gets no note', [lib.recordedByNote('guess'), lib.recordedByNote(undefined), lib.recordedByNote('toString')], ['', '', ''])

  eq('§1 the load number, a row without one, the "Also deleted" mark', [
    (({ loadId, loadIdText, alsoDeleted }) => ({ loadId, loadIdText, alsoDeleted }))(cells({ loadId: '7700101', hasLoadId: true, alsoDeleted: true })),
    (({ loadId, loadIdText, alsoDeleted }) => ({ loadId, loadIdText, alsoDeleted }))(cells({ loadId: '', hasLoadId: false, alsoDeleted: 'true' })),
  ], [
    { loadId: '7700101', loadIdText: '7700101', alsoDeleted: true },
    { loadId: '', loadIdText: 'No load ID', alsoDeleted: false },
  ])
  const extras = cells({ driver: 'Made-Up Driver A', pickup: 'Springfield, IL', dropoff: '', pickupAt: '11/02/2026 08:00' })
  eq('§1 driver, route and pickup as sent; a missing one reads "—"', [extras.driver, extras.route, extras.pickup, cells({}).driver, cells({}).route, cells({}).pickup],
    ['Made-Up Driver A', 'Springfield, IL → —', '11/02/2026 08:00', '—', '—', '—'])
  eq('§1 rows are keyed on their sheet row, else their place in the list', [cells({ rowIndex: 12 }, 0).key, cells({ rowIndex: 0 }, 3).key, cells({}, 4).key], ['row-12', 'i-3', 'i-4'])

  const withId = { loadId: '7700101' }
  eq('§1 the rate-con cell: View only when the server says canView and the row has a Load ID', [
    lib.rateConCell({ canView: true, note: '' }, withId),
    lib.rateConCell({ canView: true, note: '' }, { loadId: '' }),
    lib.rateConCell({ canView: false, note: 'Viewing rate cons is limited to the owner.' }, withId),
    lib.rateConCell({ canView: 'true' }, withId),
    lib.rateConCell(null, withId),
  ], [
    { kind: 'view', text: 'View' },
    { kind: 'none', text: '—' },
    { kind: 'limited', text: 'Limited to the owner' },
    { kind: 'limited', text: 'Limited to the owner' },
    { kind: 'limited', text: 'Limited to the owner' },
  ])
  eq('§1 the line above the list: none for a viewer, else the server\'s own sentence', [
    lib.rateConNote({ canView: true, note: '' }),
    lib.rateConNote({ canView: false, note: 'Your session is out of date. Sign in again to view rate cons.' }),
    lib.rateConNote({ canView: false, note: '' }),
    lib.rateConNote(null),
  ], ['', 'Your session is out of date. Sign in again to view rate cons.', 'Viewing rate cons is limited to the owner.', 'Viewing rate cons is limited to the owner.'])

  eq('§1 404 FEATURE_OFF is the switched-off answer, and only it', [
    lib.isCancelledLoadsOff(httpError(404, 'FEATURE_OFF')),
    lib.isCancelledLoadsOff(httpError(404, '')),
    lib.isCancelledLoadsOff(httpError(403, 'FEATURE_OFF')),
    lib.isCancelledLoadsOff(null),
  ], [true, false, false, false])
  eq('§1 the switched-off line says where a Super Admin turns the list on', lib.CANCELLED_LOADS_OFF_TEXT,
    'The cancelled loads list is switched off. A Super Admin turns it on in Data issues.')
  eq('§1 the error line: the server\'s words for an unreadable sheet or records, 403, else a fallback', [
    lib.cancelledLoadsErrorText(httpError(503, 'SHEET_UNREADABLE', 'Job Tracking could not be read (made-up).')),
    lib.cancelledLoadsErrorText(httpError(503, 'RECORDS_UNREADABLE', 'The cancel records could not be read (made-up).')),
    lib.cancelledLoadsErrorText(httpError(403, '', 'Forbidden')),
    lib.cancelledLoadsErrorText(httpError(503, 'OTHER', 'Something internal (made-up).')),
    lib.cancelledLoadsErrorText(httpError(500, '', 'boom')),
  ], [
    'Job Tracking could not be read (made-up).',
    'The cancel records could not be read (made-up).',
    'Only a Super Admin can see cancelled loads.',
    'The cancelled loads could not be loaded. Try again in a moment.',
    'The cancelled loads could not be loaded. Try again in a moment.',
  ])
  ok('§1 the page says where blanks come from, that super_admin is a shared login, and that it is a list only',
    /shows Not recorded/.test(lib.CANCELLED_LOADS_INTRO) && /super_admin is a shared login/.test(lib.CANCELLED_LOADS_INTRO) && /This page is a list only\.$/.test(lib.CANCELLED_LOADS_INTRO))
}

// ------------------------------------------------------------- §2 the link
async function mountLink(role, reply) {
  const { calls, api } = apiStub(reply)
  const handlers = []
  const Comp = await compileComponent(LINK, {
    '../../composables/useApi': { useApi: () => api },
    '../../composables/useSocketRefresh': { useSocketRefresh: (event, fn) => handlers.push({ event, fn }) },
    '../../stores/auth': { useAuthStore: () => ({ user: role ? { role } : null, isSuperAdmin: role === 'Super Admin' }) },
  })
  const m = mountInMemory(Comp, null, withRouterLink)
  await drain()
  return { m, calls, handlers }
}
let linkOk = false
try { linkOk = !!(await compileComponent(LINK, {
  '../../composables/useApi': { useApi: () => ({}) },
  '../../composables/useSocketRefresh': { useSocketRefresh: () => {} },
  '../../stores/auth': { useAuthStore: () => ({ user: null }) },
})) } catch { linkOk = false }
ok(`§2 ${LINK} exists and compiles`, linkOk)
if (linkOk) {
  let n = 3
  const on = await mountLink('Super Admin', () => ({ loads: [], count: n, rateCon: { canView: true, note: '' } }))
  eq('§2 Super Admin, list on: "Cancelled loads (N)"', on.m.text(), 'Cancelled loads (3)')
  const a = on.m.all((x) => x.tag === 'a')[0]
  ok('§2 Super Admin: the link points at the Cancelled loads page', !!a && JSON.parse(a.props['data-to'] || 'null')?.name === 'admin-cancelled-loads')
  eq('§2 Super Admin: N is asked of the route, once', on.calls, ['GET /api/admin/cancelled-loads'])
  eq('§2 a cancel (dashboard:changed) asks again', on.handlers.map((h) => h.event), ['dashboard:changed'])
  n = 4
  on.handlers[0].fn()
  await drain()
  eq('§2 ...and N follows', [on.m.text(), on.calls.length], ['Cancelled loads (4)', 2])
  on.m.unmount()

  const pending = await mountLink('Super Admin', () => new Promise(() => {}))
  eq('§2 before the route answers: nothing yet (no flash of a link the server may have switched off)', [pending.m.text(), pending.m.all((x) => x.tag === 'a').length, pending.calls.length], ['', 0, 1])
  pending.m.unmount()

  let linkAnswer = 'off'
  const off = await mountLink('Super Admin', () => {
    if (linkAnswer === 'off') throw httpError(404, 'FEATURE_OFF', 'The cancelled loads list is switched off on this server.')
    if (linkAnswer === 'down') throw httpError(500, '', 'boom')
    return { loads: [], count: 2, rateCon: { canView: true, note: '' } }
  })
  eq('§2 list switched off (404 FEATURE_OFF): no link', [off.m.text(), off.m.all((x) => x.tag === 'a').length], ['', 0])
  linkAnswer = 'down'
  off.handlers[0].fn()
  await drain()
  eq('§2 ...a later failure that isn\'t FEATURE_OFF keeps it hidden', [off.m.text(), off.calls.length], ['', 2])
  linkAnswer = 'on'
  off.handlers[0].fn()
  await drain()
  eq('§2 ...and once a Super Admin turns the list on, the next dashboard:changed shows it with N', [off.m.text(), off.calls.length], ['Cancelled loads (2)', 3])
  linkAnswer = 'off'
  off.handlers[0].fn()
  await drain()
  eq('§2 ...and turned off again, it goes', [off.m.text(), off.m.all((x) => x.tag === 'a').length], ['', 0])
  off.m.unmount()

  const down = await mountLink('Super Admin', () => { throw httpError(500, '', 'boom') })
  eq('§2 any other failure: the link with no number', down.m.text(), 'Cancelled loads')
  down.m.unmount()

  for (const role of ['Dispatcher', 'Driver', 'Investor', null]) {
    const r = await mountLink(role, () => ({ loads: [], count: 3 }))
    eq(`§2 ${role || 'no user'}: no link, no request`, [r.m.text(), r.m.all((x) => x.tag === 'a').length, r.calls], ['', 0, []])
    r.m.unmount()
  }
}

// ------------------------------------------- §2 the page and the dialog, mounted
const LOADS = [
  { loadId: '7700101', hasLoadId: true, rowIndex: 12, recordedBy: 'cancel-button', cancelledAt: '2026-10-31T03:30:00Z', cancelledDay: '2026-10-30',
    cancelledBy: 'super_admin', cancelledByRole: 'Super Admin', cancelledBySharedLogin: true, reason: 'Made-up reason: the shipper closed early',
    driver: 'Made-Up Driver A', pickup: 'Springfield, IL', dropoff: 'Riverton, WY', pickupAt: '11/02/2026 08:00', alsoDeleted: true },
  { loadId: '7700102', hasLoadId: true, rowIndex: 20, recordedBy: 'driver-status', cancelledAt: '2026-07-01T14:00:00Z', cancelledDay: '2026-07-01',
    cancelledBy: '', cancelledByRole: '', cancelledBySharedLogin: false, reason: '', driver: 'Made-Up Driver B', pickup: '', dropoff: '', pickupAt: '', alsoDeleted: false },
  { loadId: '7700103', hasLoadId: true, rowIndex: 31, recordedBy: 'none', cancelledAt: '', cancelledDay: '', cancelledBy: '', cancelledByRole: '',
    cancelledBySharedLogin: false, reason: '', driver: '', pickup: '', dropoff: '', pickupAt: '', alsoDeleted: false },
  { loadId: '', hasLoadId: false, rowIndex: 40, recordedBy: 'none', cancelledAt: '', cancelledDay: '', cancelledBy: '', cancelledByRole: '',
    cancelledBySharedLogin: false, reason: '', driver: '', pickup: '', dropoff: '', pickupAt: '', alsoDeleted: false },
]
const pass_ = (tag) => Vue.defineComponent({ setup(_, { slots }) { return () => Vue.h(tag, null, slots.default ? slots.default() : []) } })
const TABLE = { Table: pass_('table'), TableHeader: pass_('thead'), TableBody: pass_('tbody'), TableRow: pass_('tr'), TableHead: pass_('th'), TableCell: pass_('td') }
async function mountView({ reply, mobile = false, role = 'Super Admin' }) {
  const { calls, api } = apiStub(reply)
  const handlers = []
  const Comp = await compileComponent(VIEW, {
    '../composables/useApi': { useApi: () => api },
    '../composables/useSocketRefresh': { useSocketRefresh: (event, fn) => handlers.push({ event, fn }) },
    '../composables/useViewport': { useViewport: () => ({ isMobile: Vue.ref(mobile) }) },
    '../stores/auth': { useAuthStore: () => ({ user: role ? { role } : null, isSuperAdmin: role === 'Super Admin' }) },
    '@/components/ui/table': TABLE,
  })
  stubbed.length = 0
  const m = mountInMemory(Comp, null, withRouterLink)
  await drain()
  return { m, calls, handlers }
}
const buttons = (m, label) => m.all((x) => x.tag === 'button' && m.textOf(x) === label)
const lastDialog = () => stubbed.filter((s) => s.name === 'CancelledLoadRateCon').pop()
const dialogLoadId = (d) => (d ? d.attrs.loadId ?? d.attrs['load-id'] : undefined)
let viewOk = false
try { viewOk = !!(await compileComponent(VIEW, {
  '../composables/useApi': { useApi: () => ({}) },
  '../composables/useSocketRefresh': { useSocketRefresh: () => {} },
  '../composables/useViewport': { useViewport: () => ({ isMobile: Vue.ref(false) }) },
  '../stores/auth': { useAuthStore: () => ({ user: null }) },
  '@/components/ui/table': TABLE,
})) } catch (err) { ok(`§2 ${VIEW} compiles in this harness (${err.message})`, false) }
ok(`§2 ${VIEW} exists and compiles`, viewOk)
if (viewOk) {
  const viewer = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length, rateCon: { canView: true, note: '' } }) })
  const vt = viewer.m.text()
  const heads = viewer.m.all((x) => x.tag === 'th').map((x) => viewer.m.textOf(x))
  eq('§2 the columns in the plan\'s order: date, time, cancelled by, reason, load number, rate confirmation; then driver, route, pickup', heads,
    ['Cancelled date', 'Time', 'Cancelled by', 'Reason', 'Load number', 'Rate confirmation', 'Driver', 'Route', 'Pickup'])
  const rowsTxt = viewer.m.all((x) => x.tag === 'tr').slice(1).map((x) => viewer.m.textOf(x))
  eq('§2 one row per load, as sent: newest recorded first, then the rest', rowsTxt, [
    'Oct 30, 2026 11:30 PM EDT super_admin · shared login, person not recorded Made-up reason: the shipper closed early Cancel button 7700101 Also deleted View Made-Up Driver A Springfield, IL → Riverton, WY 11/02/2026 08:00',
    'Jul 1, 2026 10:00 AM EDT Not recorded Not recorded Driver status screen 7700102 View Made-Up Driver B — —',
    'Not recorded Not recorded Not recorded Not recorded No record: cancelled before the app kept cancel records, or by editing the sheet 7700103 View — — —',
    'Not recorded Not recorded Not recorded Not recorded No record: cancelled before the app kept cancel records, or by editing the sheet No load ID — — — —',
  ])
  const missing = viewer.m.all((x) => x.props && /\bcl-missing\b/.test(String(x.props.class || '')))
  ok(`§2 every "Not recorded" is marked to be dimmed (${missing.length})`, missing.length === 10 && missing.every((x) => viewer.m.textOf(x) === 'Not recorded'))
  ok('§2 the page says what it is, and where blanks come from', /Cancelled loads/.test(vt) && /shows Not recorded/.test(vt) && /This page is a list only\./.test(vt))
  eq('§2 a viewer: View on each row with a Load ID, no restricted line', [buttons(viewer.m, 'View').length, /Limited to the owner|limited to the owner/.test(vt)], [3, false])
  eq('§2 the dialog stays closed until View is pressed', lastDialog() && lastDialog().attrs.open, false)
  buttons(viewer.m, 'View')[1].props.onClick()
  await drain()
  eq('§2 View opens the rate-con dialog for that row\'s load', [lastDialog().attrs.open, dialogLoadId(lastDialog())], [true, '7700102'])
  lastDialog().attrs.onClose()
  await drain()
  eq('§2 closing it closes it', lastDialog().attrs.open, false)
  eq('§2 the page asked one thing, with a GET', viewer.calls, ['GET /api/admin/cancelled-loads'])
  eq('§2 a cancel (dashboard:changed) reloads the list', viewer.handlers.map((h) => h.event), ['dashboard:changed'])
  viewer.handlers[0].fn()
  await drain()
  eq('§2 ...with the same GET', viewer.calls, ['GET /api/admin/cancelled-loads', 'GET /api/admin/cancelled-loads'])
  viewer.m.unmount()

  const owner = 'Viewing rate cons is limited to the owner.'
  const limited = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length, rateCon: { canView: false, note: owner } }) })
  const lt = limited.m.text()
  eq('§2 a Super Admin the viewer list leaves out: no View, "Limited to the owner" on every row, the server\'s sentence once', [
    buttons(limited.m, 'View').length,
    (lt.match(/Limited to the owner/g) || []).length,
    lt.split(owner).length - 1,
  ], [0, 4, 1])
  ok('§2 ...and the dialog is never opened', stubbed.filter((s) => s.name === 'CancelledLoadRateCon').every((s) => s.attrs.open === false))
  limited.m.unmount()
  const stale = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length, rateCon: { canView: false, note: 'Your session is out of date. Sign in again to view rate cons.' } }) })
  ok('§2 a session without an account id: the server\'s "sign in again" sentence', stale.m.text().includes('Your session is out of date. Sign in again to view rate cons.') && buttons(stale.m, 'View').length === 0)
  stale.m.unmount()
  const noGate = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length }) })
  eq('§2 an answer without rateCon offers no View', buttons(noGate.m, 'View').length, 0)
  noGate.m.unmount()

  const OFF_LINE = 'The cancelled loads list is switched off. A Super Admin turns it on in Data issues.'
  let pageAnswer = 'off'
  const offPage = await mountView({ reply: () => {
    if (pageAnswer === 'off') throw httpError(404, 'FEATURE_OFF', 'The cancelled loads list is switched off on this server.')
    return { loads: LOADS, count: LOADS.length, rateCon: { canView: true, note: '' } }
  } })
  eq('§2 switched off: the title, the way back and the off line naming Data issues, nothing else', offPage.m.text(), `Cancelled loads Back to the dashboard ${OFF_LINE}`)
  eq('§2 ...no row, no Retry', [offPage.m.all((x) => x.tag === 'tr' || x.tag === 'li').length, buttons(offPage.m, 'Retry').length], [0, 0])
  pageAnswer = 'on'
  offPage.handlers[0].fn()
  await drain()
  eq('§2 ...turned on while the page is open: the next dashboard:changed lists the loads', [offPage.calls.length, offPage.m.all((x) => x.tag === 'tr').length - 1, offPage.m.text().includes(OFF_LINE)], [2, 4, false])
  pageAnswer = 'off'
  offPage.handlers[0].fn()
  await drain()
  eq('§2 ...and turned off again: the off line alone, the old list gone', offPage.m.text(), `Cancelled loads Back to the dashboard ${OFF_LINE}`)
  offPage.m.unmount()

  const recordsDown = await mountView({ reply: () => { throw httpError(503, 'RECORDS_UNREADABLE', 'The app\'s cancel records could not be read (made-up).') } })
  const rd = recordsDown.m.text()
  ok('§2 records unreadable: the server\'s words and Retry, never a page of "Not recorded"', rd.includes('The app\'s cancel records could not be read (made-up).') && buttons(recordsDown.m, 'Retry').length === 1 && !/Not recorded/.test(rd.replace(/shows Not recorded/, '')))
  recordsDown.m.unmount()
  const sheetDown = await mountView({ reply: () => { throw httpError(503, 'SHEET_UNREADABLE', 'Job Tracking could not be read (made-up).') } })
  ok('§2 sheet unreadable: the server\'s words and Retry', sheetDown.m.text().includes('Job Tracking could not be read (made-up).') && buttons(sheetDown.m, 'Retry').length === 1)
  sheetDown.m.unmount()
  const refused = await mountView({ reply: () => { throw httpError(403, '', 'Forbidden') } })
  ok('§2 a 403: "Only a Super Admin can see cancelled loads."', refused.m.text().includes('Only a Super Admin can see cancelled loads.') && !refused.m.text().includes('Forbidden'))
  refused.m.unmount()

  const empty = await mountView({ reply: () => ({ loads: [], count: 0, rateCon: { canView: true, note: '' } }) })
  ok('§2 no cancelled loads: says so', empty.m.text().includes('No cancelled loads.') && empty.m.all((x) => x.tag === 'table').length === 0)
  empty.m.unmount()

  const phone = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length, rateCon: { canView: true, note: '' } }), mobile: true })
  const cards = phone.m.all((x) => x.tag === 'li')
  eq('§2 phone: one card per load, no table', [cards.length, phone.m.all((x) => x.tag === 'table').length], [4, 0])
  eq('§2 phone: the card is headed by the load number, then every field labelled in the same order',
    phone.m.textOf(cards[0]),
    '7700101 Also deleted Cancelled date Oct 30, 2026 Time 11:30 PM EDT Cancelled by super_admin · shared login, person not recorded Reason Made-up reason: the shipper closed early Cancel button Rate con View Driver Made-Up Driver A Route Springfield, IL → Riverton, WY Pickup 11/02/2026 08:00')
  eq('§2 phone: View on the cards with a Load ID', buttons(phone.m, 'View').length, 3)
  phone.m.unmount()

  for (const role of ['Dispatcher', 'Driver', 'Investor', null]) {
    const r = await mountView({ reply: () => ({ loads: LOADS, count: LOADS.length, rateCon: { canView: true, note: '' } }), role })
    eq(`§2 the page, ${role || 'no user'}: renders nothing and asks nothing`, [r.m.text(), r.calls], ['', []])
    r.m.unmount()
  }
}

// The dialog: the load-detail rate-con tile, handed the load and the dialog's open state.
const dialogs = []
const DIALOG_UI = {
  Dialog: Vue.defineComponent({ inheritAttrs: false, setup(_, { attrs, slots }) { return () => { dialogs.push({ ...attrs }); return attrs.open ? Vue.h('div', null, slots.default ? slots.default() : []) : null } } }),
  DialogContent: pass_('div'), DialogHeader: pass_('div'), DialogTitle: pass_('h2'), DialogDescription: pass_('p'),
}
let Dialog = null
try { Dialog = await compileComponent(DIALOG, { '@/components/ui/dialog': DIALOG_UI }) } catch (err) { ok(`§2 ${DIALOG} compiles in this harness (${err.message})`, false) }
ok(`§2 ${DIALOG} exists and compiles`, !!Dialog)
if (Dialog) {
  stubbed.length = 0
  const closes = []
  const d = mountInMemory(Dialog, { loadId: '7700101', open: true, onClose: () => closes.push(1) })
  await drain()
  const tile = stubbed.filter((s) => s.name === 'RateConPdfSection').pop()
  eq('§2 the dialog holds the rate-con tile for that load, open', tile ? [tile.attrs.loadId ?? tile.attrs['load-id'], tile.attrs.open] : null, ['7700101', true])
  ok('§2 the dialog is titled with the load number', d.text().startsWith('7700101'))
  dialogs[dialogs.length - 1]['onUpdate:open'](false)
  eq('§2 dismissing the dialog asks the page to close it', closes.length, 1)
  d.unmount()
  stubbed.length = 0
  const shut = mountInMemory(Dialog, { loadId: '7700101', open: false })
  await drain()
  eq('§2 closed: no tile, so nothing is fetched', stubbed.filter((s) => s.name === 'RateConPdfSection').length, 0)
  shut.unmount()
}

// ------------------------------------------------------------ §3 wiring
const ROUTER = read('client', 'src', 'router', 'index.js')
const routeBlock = (ROUTER.match(/\{\s*(?:\/\/[^\n]*\n\s*)*path: '\/admin\/cancelled-loads',[\s\S]*?\n {2}\}/) || [''])[0]
ok('§3 the page has a route, /admin/cancelled-loads, named admin-cancelled-loads', /name: 'admin-cancelled-loads'/.test(routeBlock) && /import\('\.\.\/views\/CancelledLoadsView\.vue'\)/.test(routeBlock))
ok('§3 the page\'s route is Super Admin only', /meta: \{ roles: \['Super Admin'\] \}/.test(routeBlock))

const ACTIVE = read('client', 'src', 'components', 'dashboard', 'ActiveLoadsTab.vue')
eq('§3 Active Loads shows the link once, only to a Super Admin', ACTIVE.match(/<CancelledLoadsLink\b[^>]*>/g) || [], ['<CancelledLoadsLink v-if="auth.isSuperAdmin" />'])
ok('§3 ...beside "Deleted loads"', /<DeletedLoadsLink v-if="auth\.isSuperAdmin" \/>\s*<CancelledLoadsLink v-if="auth\.isSuperAdmin" \/>/.test(ACTIVE) && /^import CancelledLoadsLink from '\.\/CancelledLoadsLink\.vue'$/m.test(ACTIVE))

const LINK_SRC = read(...LINK.split('/'))
const VIEW_SRC = read(...VIEW.split('/'))
const DIALOG_SRC = read(...DIALOG.split('/'))
const LIB_SRC = read(...LIB_REL.split('/'))
const NEW = [[LINK, LINK_SRC], [VIEW, VIEW_SRC], [DIALOG, DIALOG_SRC], [LIB_REL, LIB_SRC]]
ok('§3 the link renders only when canSeeCancelledLoads() says so and the route has answered, and asks nothing otherwise',
  /<router-link v-if="shown"/.test(LINK_SRC) && /const visible = computed\(\(\) => canSeeCancelledLoads\(auth\.user\?\.role\)\)/.test(LINK_SRC) &&
  /const shown = computed\(\(\) => visible\.value && state\.value === 'on'\)/.test(LINK_SRC) && /if \(!visible\.value\) return/.test(LINK_SRC))
ok('§3 the page renders only when canSeeCancelledLoads() says so, and asks nothing otherwise',
  /^ {2}<div v-if="visible" class="cancelled-loads-page/m.test(VIEW_SRC) && /const visible = computed\(\(\) => canSeeCancelledLoads\(auth\.user\?\.role\)\)/.test(VIEW_SRC) &&
  /async function load\(\) \{\n {2}if \(!visible\.value\) return/.test(VIEW_SRC))
ok('§3 switched off, the page shows the off line and nothing else of the list',
  /<p v-if="off" class="cl-off" role="status">\{\{ CANCELLED_LOADS_OFF_TEXT \}\}<\/p>/.test(VIEW_SRC) && /<p v-if="!off" class="cl-desc">/.test(VIEW_SRC))
for (const [rel, src] of NEW) {
  ok(`§3 ${path.basename(rel)} exists`, src.length > 0)
  ok(`§3 ${path.basename(rel)}: GET only (no post, put, patch, delete or raw fetch)`, src.length > 0 && !/api\.(post|put|patch|del)\(|\bfetch\(|XMLHttpRequest\b|axios/.test(src))
  ok(`§3 ${path.basename(rel)}: no file URL (uploads, ratecon.pdf, an href, a download, window.open)`,
    src.length > 0 && !/\/uploads|ratecon\.pdf|\bhref\b|\bdownload\b|window\.open|\/api\/loads\//i.test(src))
}
const gets = [...LINK_SRC.matchAll(/api\.get\(([^)]*)\)/g), ...VIEW_SRC.matchAll(/api\.get\(([^)]*)\)/g)].map((m) => m[1])
eq('§3 the link and the page read only GET /api/admin/cancelled-loads', gets, ["'/api/admin/cancelled-loads'", "'/api/admin/cancelled-loads'"])
const controls = [...(VIEW_SRC + DIALOG_SRC).matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].trim())
eq('§3 a list only: the page\'s only controls are View and Retry (no restore, revive, un-cancel, edit or export)',
  [...new Set(controls)].sort(), ['Retry', 'View'])
ok('§3 ...and no wording offers one', VIEW_SRC.length > 0 && !/\b(restore|revive|un-?cancel|edit|export)\b/i.test(VIEW_SRC.replace(/<style[\s\S]*$/, '')))
eq('§3 View renders only where rateConCell() said "view", in both layouts', VIEW_SRC.match(/<button v-if="r\.rateCon\.kind === 'view'"/g) || [], [`<button v-if="r.rateCon.kind === 'view'"`, `<button v-if="r.rateCon.kind === 'view'"`])
ok('§3 View opens the rate-con dialog, which holds the load-detail tile unchanged',
  /<CancelledLoadRateCon :load-id="rateConLoadId" :open="rateConOpen" @close="rateConOpen = false" \/>/.test(VIEW_SRC) &&
  /<RateConPdfSection :load-id="loadId" :open="open" \/>/.test(DIALOG_SRC) && /^import RateConPdfSection from '\.\/RateConPdfSection\.vue'$/m.test(DIALOG_SRC))
ok('§3 the lib imports only the date helpers, the shared-login label and the tile\'s wording',
  [...LIB_SRC.matchAll(/^import .* from '([^']+)'$/gm)].map((m) => m[1]).join() === '../utils/datetime.js,../utils/sharedLogin.js,./rateConView.js')
ok('§3 the date is a date-only fmtAppDate(); the time carries hour and minute',
  /fmtAppDate\(at, \{ fallback: '' \}\)/.test(LIB_SRC) && /fmtAppInstant\(at, \{ hour: 'numeric', minute: '2-digit', fallback: '' \}\)/.test(LIB_SRC))
ok('§3 no money: neither the page nor the lib names a rate, pay, total or amount',
  [VIEW_SRC.replace(/<style[\s\S]*$/, ''), LIB_SRC].every((s) => s.length > 0 && !/\b(rate|payment|pay|total|amount|revenue)\b|\$\{?\s*\d|toFixed\(/i.test(s.replace(/rate con(firmation)?s?|rateCon\w*|RATECON_\w*|rateConView/gi, ''))))

for (const [rel, src] of NEW.filter(([r]) => r.endsWith('.vue'))) {
  let errs = ['missing']
  if (src) {
    try {
      const { descriptor, errors } = parse(src, { filename: path.basename(rel) })
      const script = compileScript(descriptor, { id: path.basename(rel) })
      const tpl = compileTemplate({ source: descriptor.template.content, filename: path.basename(rel), id: path.basename(rel), compilerOptions: { bindingMetadata: script.bindings } })
      errs = [...errors, ...tpl.errors].map(String)
    } catch (err) { errs = [err.message] }
  }
  eq(`§4 ${path.basename(rel)} compiles (vue/compiler-sfc)`, errs, [])
}

if (failures.length) {
  console.error(`\ncancelled-loads-view: ${pass} passed, ${failures.length} failed`)
  process.exit(1)
}
console.log(`\ncancelled-loads-view: ${pass} passed, 0 failed`)
process.exit(0)
