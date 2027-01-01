#!/usr/bin/env node
// The customer tracking link's Super Admin screens, the CLIENT's half: the driver picker on the
// links page, its "Open link", the dashboard's shortcut and the preview page. The server decides
// which drivers a link shows and what the preview answers, behind its own role gate
// (scripts/test-customer-track-link.js §18-§19); this pins the screens:
//
//   §1 client/src/lib/customerTrackLinks.js: the preview's words for each answer that ends it, the
//      shortcut's rule (a Super Admin's, only while the links are on and a link is active), the
//      driver list's view and one-line summary, the names ticked when the picker opens, a search,
//      what a save changes and whether it shows the customer more, the confirmations' words.
//   §2 the dashboard's shortcut (CustomerLinkShortcut.vue), mounted: a Super Admin's link to the
//      preview, in a new tab, only while the customer has an active link; every other role renders
//      nothing and asks nothing; a change on another screen is read again.
//   §3 the links page (CustomerTrackLinksView.vue), mounted: "Open link" beside Regenerate while a
//      link is active and the links are on; the picker opens on the list as it stands, a save that
//      shows less goes at once, one that shows more asks first, "Show every driver" asks and sends
//      null; an unreadable list says so; no request for any other role.
//   §4 the preview page, from source: FleetTrackView.vue's preview reads the preview route with the
//      session and no token, says what it is, and stops on the answers that end it; the customer's
//      own page still sends its token and no cookie; the route is Super Admin only, with no sidebar.
//   §5 the dashboard shows the shortcut to a Super Admin only.
//
// Made-up values only. No DOM, no server, no network. Vue comes from this checkout's client/node_modules.
//   node scripts/test-customer-track-links-client.mjs      # exits 1 on any failure
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))
const read = (rel) => (exists(rel) ? fs.readFileSync(path.join(ROOT, rel), 'utf8') : '')
const clientRequire = createRequire(path.join(ROOT, 'client', 'package.json'))
const Vue = clientRequire('vue')
const { parse, compileScript } = clientRequire('vue/compiler-sfc')

let pass = 0
let fail = 0
function ok(label, cond, detail = '') {
  if (cond) { pass++; return }
  fail++
  console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`)
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(label, a === e, `expected ${e}\n        actual   ${a}`)
}
const section = (t) => console.log(`\n${t}`)

const LIB = 'client/src/lib/customerTrackLinks.js'
const SHORTCUT = 'client/src/components/dashboard/CustomerLinkShortcut.vue'
const LINKS_PAGE = 'client/src/views/CustomerTrackLinksView.vue'
const FLEET_PAGE = 'client/src/views/FleetTrackView.vue'
const LINKS_URL = '/api/admin/customer-track-links'
const DRIVERS_URL = `${LINKS_URL}/drivers`
const PREVIEW_URL = `${LINKS_URL}/preview`
const PREVIEW_PAGE = '/admin/customer-tracking-links/preview'
const NOT_SA = ['Dispatcher', 'Driver', 'Investor', 'super admin', '', null]

let lib = null
try { lib = exists(LIB) ? await import(pathToFileURL(path.join(ROOT, LIB)).href) : null } catch (err) { console.log(`  (${LIB} did not load: ${err.message})`) }
const has = (...names) => !!lib && names.every((n) => typeof lib[n] === 'function')

// ------------------------------------------------------------------ made-up data
const ABNER = 'Abner Madeup'
const BEA = 'Bea Madeup'
const CYRUS = 'Cyrus Madeup'
const DORA = 'Dora Madeup'
const ELI = 'Eli Madeup'
const ACTIVE = [ABNER, BEA, CYRUS, DORA, ELI].map((name) => ({ name, active: true }))
const LINK = { id: 7, customer: 'chr', customerName: 'C.H. Robinson', active: true, createdAt: '2026-12-01T15:00:00Z', createdBy: 'made_up_admin', revokedAt: null, revokedBy: null, lastUsedAt: null }
const everyView = () => ({ customer: 'chr', mode: 'every', chosen: [], options: ACTIVE.slice(), updatedAt: null, updatedBy: null })
const listView = (chosen) => ({ customer: 'chr', mode: 'list', chosen: chosen.slice(), options: ACTIVE.slice(), updatedAt: '2026-12-10T15:00:00Z', updatedBy: 'made_up_admin' })
const linksAnswer = ({ drivers = everyView(), active = true, enabled = true } = {}) => ({
  enabled,
  customer: { key: 'chr', name: 'C.H. Robinson' },
  denyListLoaded: true,
  active: active ? LINK : null,
  links: active ? [LINK] : [],
  settings: { showDriverAndHours: false, showIdleTrucks: true, dayOffRuleActive: false, updatedAt: null, updatedBy: null },
  drivers,
  heldSince: null,
})

// ------------------------------------------------------------------ §1 the lib
section('§1 client/src/lib/customerTrackLinks.js')
ok(`§1 ${LIB} loads`, !!lib)
if (lib) {
  eq('§1 the addresses: the links, the list\'s save, the preview route and its page', [lib.LINKS_URL, lib.DRIVERS_URL, lib.PREVIEW_URL, lib.PREVIEW_PAGE], [LINKS_URL, DRIVERS_URL, PREVIEW_URL, PREVIEW_PAGE])
  eq('§1 the preview says what it is', lib.WORDS.previewLine, 'Preview: what C.H. Robinson sees')
}
if (has('previewStopText')) {
  eq('§1 the answers that end the preview: signed out, another role, no active link, switched off, any other 404',
    [lib.previewStopText(401), lib.previewStopText(403), lib.previewStopText(404, 'NO_ACTIVE_LINK'), lib.previewStopText(404, 'FEATURE_OFF'), lib.previewStopText(404)],
    ['Sign in again as a Super Admin to see the preview.', 'Only a Super Admin can see this preview.', 'C.H. Robinson has no active link, so the customer sees nothing.',
      'Customer tracking links are switched off on the server, so the customer\'s link answers as not found.', 'The preview isn\'t available.'])
  eq('§1 ...and the ones that don\'t: the page treats a 200, 429, 500 or 503 as the customer\'s page would', [200, 429, 500, 503].map((s) => lib.previewStopText(s)), [null, null, null, null])
}
if (has('shortcutShown')) {
  const answer = linksAnswer()
  eq('§1 the shortcut: a Super Admin\'s, while the links are on and the customer has an active link',
    [lib.shortcutShown('Super Admin', answer), lib.shortcutShown('Super Admin', linksAnswer({ active: false })), lib.shortcutShown('Super Admin', linksAnswer({ enabled: false })),
      lib.shortcutShown('Super Admin', null), lib.shortcutShown('Super Admin', { enabled: true, active: true })],
    [true, false, false, false, false])
  eq('§1 ...never another role\'s, whatever the answer', NOT_SA.map((r) => lib.shortcutShown(r, answer)), NOT_SA.map(() => false))
}
if (has('driversView', 'driversSummary')) {
  const raw = { mode: 'list', chosen: [ABNER, '', 7, BEA], options: [{ name: ABNER, active: true }, { name: '' }, null, { name: CYRUS, active: 'yes' }], updatedAt: '2026-12-10T15:00:00Z', updatedBy: 5, extra: 'x' }
  eq('§1 the list\'s view keeps names and the listed fields only, every one checked', lib.driversView(raw),
    { mode: 'list', chosen: [ABNER, BEA], options: [{ name: ABNER, active: true }, { name: CYRUS, active: false }], updatedAt: '2026-12-10T15:00:00Z', updatedBy: null })
  eq('§1 ...a mode it doesn\'t know reads as unreadable, with nothing chosen; no answer is none',
    [lib.driversView({ mode: 'all', chosen: [ABNER] }).mode, lib.driversView({ mode: 'all', chosen: [ABNER] }).chosen, lib.driversView(null), lib.driversView('every')], ['unreadable', [], null, null])
  eq('§1 the summary: every driver, the names chosen, none, unreadable, not loaded',
    [lib.driversSummary(everyView()), lib.driversSummary(listView([ABNER, BEA])), lib.driversSummary(listView([CYRUS])), lib.driversSummary(listView([])),
      lib.driversSummary({ mode: 'unreadable', chosen: [], options: [] }), lib.driversSummary(null)],
    ['Every driver: no list saved.', `2 drivers: ${ABNER}, ${BEA}`, `1 driver: ${CYRUS}`, 'No driver: no truck without a load is listed.',
      'The saved list can\'t be read, so no truck without a load is listed. Choose the drivers again and save.', 'The driver list couldn\'t be loaded. Try again in a moment.'])
}
if (has('startTicks', 'filterOptions')) {
  const withInactive = { ...everyView(), options: [...ACTIVE, { name: 'Faye Madeup', active: false }] }
  eq('§1 the picker opens on the list as it stands: every active driver while none is saved, the saved names, nothing while unreadable',
    [lib.startTicks(withInactive), lib.startTicks(listView([BEA])), lib.startTicks({ mode: 'unreadable', chosen: [], options: ACTIVE }), lib.startTicks(null)],
    [[ABNER, BEA, CYRUS, DORA, ELI], [BEA], [], []])
  eq('§1 a saved list opens in its choices\' spelling, each driver once (case, spaces and accent form aside)',
    lib.startTicks({ mode: 'list', chosen: ['abner  MADEUP', ABNER, BEA, 'Zoë Madeup'], options: [...ACTIVE, { name: 'Zoë Madeup', active: true }] }), [ABNER, BEA, 'Zoë Madeup'])
  eq('§1 a search: case and spaces aside, in the server\'s order; an empty one shows every choice',
    [lib.filterOptions(ACTIVE, '  MADEUP ').length, lib.filterOptions(ACTIVE, 'bea').map((o) => o.name), lib.filterOptions(ACTIVE, '').length, lib.filterOptions(null, 'x')],
    [5, [BEA], 5, []])
}
if (has('isTicked', 'setTick')) {
  eq('§1 ticks are kept by driver: a choice reads ticked whatever the case, spacing or accent form the name was ticked in',
    [lib.isTicked(['ABNER  madeup'], ABNER), lib.isTicked(['Zoë Madeup'], 'Zoë Madeup'), lib.isTicked([BEA], ABNER), lib.isTicked(null, ABNER)], [true, true, false, false])
  eq('§1 ...unticking a choice takes off every spelling of that driver; ticking it keeps one, in the choice\'s spelling',
    [lib.setTick(['ABNER  madeup', BEA, 'abner madeup'], ABNER, false), lib.setTick(['abner madeup', BEA], ABNER, true)], [[BEA], [BEA, ABNER]])
}
if (has('pickerChange', 'saveConfirm')) {
  eq('§1 from every driver, a list shows less: sent in name order, one per driver, no confirmation',
    lib.pickerChange(everyView(), [CYRUS, ABNER, 'abner  MADEUP']), { drivers: [ABNER, CYRUS], added: [ABNER, CYRUS], removed: [], showsMore: false })
  eq('§1 a saved list with a name taken off: shows less', lib.pickerChange(listView([ABNER, BEA]), [ABNER]), { drivers: [ABNER], added: [], removed: [BEA], showsMore: false })
  eq('§1 ...with a name added: shows more', lib.pickerChange(listView([ABNER]), [ABNER, DORA]), { drivers: [ABNER, DORA], added: [DORA], removed: [], showsMore: true })
  eq('§1 a list while the saved one can\'t be read shows more (none is listed now); an empty one doesn\'t',
    [lib.pickerChange({ mode: 'unreadable', chosen: [], options: ACTIVE }, [ELI]).showsMore, lib.pickerChange({ mode: 'unreadable', chosen: [], options: ACTIVE }, []).showsMore], [true, false])
  eq('§1 the save\'s confirmation names how many and who is added', lib.saveConfirm(lib.pickerChange(listView([ABNER]), [ABNER, DORA])),
    { title: 'Save the driver list?', message: `Under "Trucks without a load", C.H. Robinson's page will list only the 2 drivers ticked, now including ${DORA}.`, confirmText: 'Save list' })
  eq('§1 going back to every driver says it includes drivers off the contract', [lib.EVERY_CONFIRM.title, /including drivers who aren't on its contract/.test(lib.EVERY_CONFIRM.message), lib.EVERY_CONFIRM.confirmText],
    ['Show every driver?', true, 'Show every driver'])
}

// ------------------------------------------------------------------ in-memory mount
// No DOM: an in-memory renderer (the one scripts/test-payroll-check-client.mjs uses).
globalThis.document = globalThis.document || { activeElement: null, addEventListener() {}, removeEventListener() {} }
globalThis.Document = globalThis.Document || class Document {}
globalThis.ShadowRoot = globalThis.ShadowRoot || class ShadowRoot {}
function mountInMemory(Comp) {
  const node = (type, tag) => Vue.markRaw({
    type, tag, children: [], parent: null, props: {}, text: '', value: '', checked: false, listeners: {},
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn) },
    removeEventListener(ev, fn) { this.listeners[ev] = (this.listeners[ev] || []).filter((x) => x !== fn) },
    getRootNode() { return {} },
    focus() {},
  })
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
    patchProp(el, key, prev, next) {
      el.props[key] = next
      if (key === 'value') el.value = next
      if (key === 'checked') el.checked = next
    },
  }
  const warnings = []
  const root = node('el', 'root')
  const app = Vue.createRenderer(ops).createApp(Comp)
  app.config.warnHandler = (msg) => warnings.push(String(msg))
  app.mount(root)
  const textOf = (n) => (!n ? '' : n.type === 'text' ? n.text : n.type === 'el' ? n.children.map(textOf).join(' ') : '')
  const all = (n, pred, out = []) => {
    if (!n) return out
    if (n.type === 'el' && pred(n)) out.push(n)
    for (const ch of n.children || []) all(ch, pred, out)
    return out
  }
  return {
    root, warnings,
    findAll: (pred, from = root) => all(from, pred),
    find: (pred, from = root) => all(from, pred)[0] || null,
    text: (n = root) => textOf(n).replace(/\s+/g, ' ').trim(),
    unmount: () => app.unmount(),
  }
}
const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }
const evt = (el) => ({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el })
const handlers = (el, name) => (Array.isArray(el.props[name]) ? el.props[name] : [el.props[name]]).filter((fn) => typeof fn === 'function')
async function press(el) {
  if (!el || (el.props.disabled != null && el.props.disabled !== false)) return
  for (const fn of handlers(el, 'onClick')) { const r = fn(evt(el)); if (r && r.catch) r.catch(() => {}) }
  await drain()
}
async function tick(el, checked) {
  if (!el) return
  el.checked = checked
  for (const fn of handlers(el, 'onChange')) fn(evt(el))
  await drain()
}

// A committed SFC's <script setup> + <template> as a component of its imports; every import must be
// given, a default import as { default }.
function factory(rel) {
  const file = path.join(ROOT, rel)
  if (!fs.existsSync(file)) return null
  const { descriptor } = parse(fs.readFileSync(file, 'utf8'), { filename: path.basename(file) })
  let body = compileScript(descriptor, { id: path.basename(file), inlineTemplate: true, templateOptions: { compilerOptions: { hoistStatic: false } } }).content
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
  if (/^\s*(import|export)\s/m.test(body)) throw new Error(`${rel}: an import or export this harness cannot map`)
  return (deps) => {
    const missing = specs.filter((s) => s !== 'vue' && !Object.prototype.hasOwnProperty.call(deps, s))
    if (missing.length) throw new Error(`${rel}: no stub for ${missing.join(', ')}`)
    return new Function('__deps', body)({ vue: Vue, ...deps })
  }
}
const stub = (tag) => Vue.defineComponent({ name: tag, inheritAttrs: false, setup: (_, { attrs, slots }) => () => Vue.h(tag, { ...attrs }, slots.default ? slots.default() : []) })
// ConfirmModal as the page meets it: nothing while closed; its title, message and two buttons while open.
const ConfirmStub = Vue.defineComponent({
  name: 'ConfirmModal',
  props: { open: Boolean, title: String, message: String, confirmText: String, danger: Boolean, confirmDisabled: Boolean },
  emits: ['confirm', 'cancel'],
  setup(props, { emit }) {
    return () => (props.open ? Vue.h('x-confirm', { danger: props.danger }, [
      Vue.h('x-title', {}, props.title || ''),
      Vue.h('x-message', {}, props.message || ''),
      Vue.h('button', { 'data-role': 'cancel', onClick: () => emit('cancel') }, 'Cancel'),
      Vue.h('button', { 'data-role': 'confirm', disabled: props.confirmDisabled, onClick: () => emit('confirm') }, props.confirmText || 'Confirm'),
    ]) : null)
  },
})
const auth = (role) => ({ useAuthStore: () => ({ user: role ? { role } : null, isSuperAdmin: role === 'Super Admin' }) })
const socketStub = () => {
  const s = { events: [] }
  s.mod = { useSocketRefresh: (event, reload) => { s.events.push(event); s.reload = reload } }
  return s
}

// ------------------------------------------------------------------ §2 the dashboard's shortcut
section('§2 the dashboard\'s shortcut (CustomerLinkShortcut.vue), mounted')
const SHORT = factory(SHORTCUT)
ok(`§2 ${SHORTCUT} exists`, !!SHORT)
async function mountShortcut(role, answer) {
  const api = { gets: [], answer }
  api.get = async (url) => {
    api.gets.push(url)
    const a = typeof api.answer === 'function' ? api.answer() : api.answer
    if (a instanceof Error) throw a
    return a
  }
  const socket = socketStub()
  const Comp = SHORT({
    '../../composables/useApi': { useApi: () => api },
    '../../stores/auth': auth(role),
    '../../composables/useSocketRefresh': socket.mod,
    '../../lib/customerTrackLinks': lib,
  })
  const m = mountInMemory(Comp)
  await drain()
  return { m, api, socket, link: () => m.find((n) => n.tag === 'a') }
}
if (SHORT && lib) {
  const sa = await mountShortcut('Super Admin', linksAnswer())
  const a = sa.link()
  eq('§2 a Super Admin with an active link: the shortcut, opening the preview in a new tab',
    a && [a.props.href, a.props.target, a.props.rel, sa.m.text(a), a.props.title], [PREVIEW_PAGE, '_blank', 'noopener', 'Open C.H. Robinson link', 'A signed-in preview of what C.H. Robinson\'s tracking link shows'])
  eq('§2 ...after one read of the links, re-read on customer-track-links:changed', [sa.api.gets, sa.socket.events], [[LINKS_URL], ['customer-track-links:changed']])
  sa.api.answer = linksAnswer({ active: false })
  await sa.socket.reload()
  await drain()
  eq('§2 ...the link revoked on another screen: the shortcut goes', [!!sa.link(), sa.api.gets.length], [false, 2])
  eq('§2 ...and Vue warned of nothing', sa.m.warnings, [])
  for (const [label, answer] of [['no active link', linksAnswer({ active: false })], ['the links switched off', linksAnswer({ enabled: false })],
    ['a refused read', Object.assign(new Error('made-up refusal'), { status: 403 })]]) {
    const m = await mountShortcut('Super Admin', answer)
    eq(`§2 a Super Admin, ${label}: no shortcut`, [!!m.link(), m.m.text()], [false, ''])
  }
  for (const role of NOT_SA) {
    const m = await mountShortcut(role, linksAnswer())
    eq(`§2 ${JSON.stringify(role)}: no shortcut, and no request`, [!!m.link(), m.api.gets], [false, []])
  }
}

// ------------------------------------------------------------------ §3 the links page
section('§3 the links page (CustomerTrackLinksView.vue), mounted')
const PAGE = factory(LINKS_PAGE)
ok(`§3 ${LINKS_PAGE} exists`, !!PAGE)
// A server for the page: GET answers the state; PUT .../drivers saves it and answers the view.
async function mountPage(role, state) {
  const api = { gets: [], puts: [], posts: [] }
  api.get = async (url) => { api.gets.push(url); return linksAnswer(state) }
  api.put = async (url, body) => {
    api.puts.push([url, body])
    if (url === DRIVERS_URL) {
      state.drivers = body.drivers === null ? { ...everyView(), updatedAt: '2026-12-11T15:00:00Z', updatedBy: 'made_up_admin' } : listView(body.drivers)
      return { drivers: state.drivers, changed: true }
    }
    return { settings: linksAnswer(state).settings, changed: true }
  }
  api.post = async (url, body) => { api.posts.push([url, body]); return {} }
  const toasts = []
  const socket = socketStub()
  const Comp = PAGE({
    '../composables/useApi': { useApi: () => api },
    '../composables/useViewport': { useViewport: () => ({ isMobile: Vue.ref(false) }) },
    '../composables/useToast': { useToast: () => ({ show: (msg, kind) => toasts.push([msg, kind]) }) },
    '../composables/useSocketRefresh': socket.mod,
    '../stores/auth': auth(role),
    '../utils/datetime': { fmtAppInstant: (v) => (v ? `at ${v}` : '—') },
    '@/components/ui/table': { Table: stub('x-table'), TableHeader: stub('x-thead'), TableBody: stub('x-tbody'), TableRow: stub('x-tr'), TableHead: stub('x-th'), TableCell: stub('x-td') },
    '../components/shared/SkeletonLoader.vue': { default: stub('x-skeleton') },
    '../components/shared/EmptyState.vue': { default: stub('x-empty') },
    '../components/shared/ConfirmModal.vue': { default: ConfirmStub },
    '../lib/customerTrackLinks': lib,
  })
  const m = mountInMemory(Comp)
  await drain()
  const button = (label) => m.find((n) => n.tag === 'button' && m.text(n) === label)
  const drivers = () => m.find((n) => n.props['data-testid'] === 'ctl-drivers')
  return {
    m, api, toasts, state, button,
    openLink: () => m.find((n) => n.tag === 'a' && n.props['data-testid'] === 'ctl-open-link'),
    summary: () => { const p = m.find((n) => (n.props.class || '').includes('ctl-drivers-now')); return p ? { text: m.text(p), alert: /ctl-drivers-alert/.test(JSON.stringify(p.props.class)) } : null },
    boxes: () => m.findAll((n) => n.tag === 'input' && n.props.type === 'checkbox', drivers() || m.root),
    boxOf: (name) => {
      const label = m.find((n) => n.tag === 'label' && (n.props.class || '').includes('ctl-picker-item') && m.text(n).startsWith(name), drivers() || m.root)
      return label ? m.find((n) => n.tag === 'input', label) : null
    },
    confirm: () => m.find((n) => n.tag === 'x-confirm'),
  }
}
const ticked = (p) => p.boxes().filter((b) => b.checked).map((b) => p.m.text(b.parent).replace(/ not active$/, ''))
if (PAGE && lib) {
  // Every driver, a list that shows less, saved at once.
  const p = await mountPage('Super Admin', { drivers: everyView() })
  eq('§3 a Super Admin\'s page reads the links once', p.api.gets, [LINKS_URL])
  const open = p.openLink()
  eq('§3 "Open link" beside Regenerate and Revoke, opening the preview in a new tab',
    open && [open.props.href, open.props.target, open.props.rel, p.m.text(open), !!p.button('Regenerate'), !!p.button('Revoke')], [PREVIEW_PAGE, '_blank', 'noopener', 'Open link', true, true])
  ok('§3 ...with a line saying it is a signed-in preview, since the link itself is never shown again', p.m.text().includes('Open link shows, signed in, exactly what the customer\'s link shows now.'))
  eq('§3 the drivers part: its title, the help, and the list as it stands', [p.m.text().includes('Drivers on this link'), p.m.text().includes('the page lists only the drivers ticked here'), p.summary()],
    [true, true, { text: 'Every driver: no list saved.', alert: false }])
  eq('§3 ...no list saved: "Choose drivers", and no "Show every driver" (it already is)', [!!p.button('Choose drivers'), !!p.button('Show every driver')], [true, false])
  await press(p.button('Choose drivers'))
  eq('§3 the picker opens on every active driver ticked (what the page lists now)', ticked(p), [ABNER, BEA, CYRUS, DORA, ELI])
  await tick(p.boxOf(DORA), false)
  await tick(p.boxOf(ELI), false)
  await press(p.button('Save list'))
  eq('§3 two unticked and saved: no confirmation (the customer sees less), the three sent for C.H. Robinson',
    [!!p.confirm(), p.api.puts], [false, [[DRIVERS_URL, { customer: 'chr', drivers: [ABNER, BEA, CYRUS] }]]])
  eq('§3 ...the picker closes, the list reads the three, the save is confirmed', [p.boxes().length, p.summary().text, p.toasts.pop()],
    [0, `3 drivers: ${ABNER}, ${BEA}, ${CYRUS}`, ['The driver list is saved.', 'success']])

  // A saved list: one added asks first; Cancel sends nothing.
  await press(p.button('Choose drivers'))
  eq('§3 a saved list: the picker opens on its names', ticked(p), [ABNER, BEA, CYRUS])
  await tick(p.boxOf(DORA), true)
  await press(p.button('Save list'))
  const ask = p.confirm()
  eq('§3 a name added: the save asks first, naming who is added, before anything is sent',
    ask && [p.m.text(p.m.find((n) => n.tag === 'x-title', ask)), p.m.text(p.m.find((n) => n.tag === 'x-message', ask)), ask.props.danger, p.api.puts.length],
    ['Save the driver list?', `Under "Trucks without a load", C.H. Robinson's page will list only the 4 drivers ticked, now including ${DORA}.`, true, 1])
  await press(p.m.find((n) => n.props['data-role'] === 'confirm'))
  eq('§3 ...confirmed: the four sent', p.api.puts[1], [DRIVERS_URL, { customer: 'chr', drivers: [ABNER, BEA, CYRUS, DORA] }])
  await press(p.button('Choose drivers'))
  await tick(p.boxOf(ABNER), false)
  await press(p.button('Cancel'))
  eq('§3 Cancel: the picker closes, nothing sent, the list as it was', [p.boxes().length, p.api.puts.length, p.summary().text], [0, 2, `4 drivers: ${ABNER}, ${BEA}, ${CYRUS}, ${DORA}`])

  // Back to every driver: asks, then sends null.
  await press(p.button('Show every driver'))
  const every = p.confirm()
  eq('§3 "Show every driver" asks first', every && [p.m.text(p.m.find((n) => n.tag === 'x-title', every)), every.props.danger, p.api.puts.length], ['Show every driver?', true, 2])
  await press(p.m.find((n) => n.props['data-role'] === 'confirm'))
  eq('§3 ...confirmed: null sent (every driver), the list reads every driver again', [p.api.puts[2], p.summary().text, p.toasts.pop()],
    [[DRIVERS_URL, { customer: 'chr', drivers: null }], 'Every driver: no list saved.', ['Every driver is shown again.', 'success']])
  eq('§3 ...and Vue warned of nothing along the way', p.m.warnings, [])
  p.m.unmount()

  // A saved name spelled otherwise than its choice (case and spaces): ticked, counted once, and it unticks.
  const sp = await mountPage('Super Admin', { drivers: { ...listView([BEA]), chosen: ['ABNER  madeup', BEA] } })
  await press(sp.button('Choose drivers'))
  const countLine = () => (sp.m.text().match(/(\d+) ticked\./) || [])[1]
  eq('§3 a saved name in another spelling than its choice: the choice is ticked, and counted once', [!!sp.boxOf(ABNER) && sp.boxOf(ABNER).checked, ticked(sp), countLine()], [true, [ABNER, BEA], '2'])
  await tick(sp.boxOf(ABNER), false)
  eq('§3 ...unticking it takes that driver off', [sp.boxOf(ABNER).checked, ticked(sp), countLine()], [false, [BEA], '1'])
  await press(sp.button('Save list'))
  eq('§3 ...and the save sends the list without that driver', sp.api.puts, [[DRIVERS_URL, { customer: 'chr', drivers: [BEA] }]])
  sp.m.unmount()

  // An unreadable list, a listed driver no longer active, and a list that couldn't be loaded.
  const u = await mountPage('Super Admin', { drivers: { customer: 'chr', mode: 'unreadable', chosen: [], options: ACTIVE.slice(), updatedAt: null, updatedBy: null } })
  eq('§3 a saved list that can\'t be read: said so, marked, and "Show every driver" offered', [u.summary(), !!u.button('Show every driver')],
    [{ text: 'The saved list can\'t be read, so no truck without a load is listed. Choose the drivers again and save.', alert: true }, true])
  await press(u.button('Choose drivers'))
  eq('§3 ...the picker opens with nothing ticked', ticked(u), [])
  await tick(u.boxOf(ELI), true)
  await press(u.button('Save list'))
  eq('§3 ...a list saved from there shows more, so it asks first', [!!u.confirm(), u.api.puts.length], [true, 0])
  u.m.unmount()
  const gone = await mountPage('Super Admin', { drivers: { ...listView([ABNER, 'Faye Madeup']), options: [...ACTIVE, { name: 'Faye Madeup', active: false }] } })
  await press(gone.button('Choose drivers'))
  const faye = gone.boxOf('Faye Madeup')
  eq('§3 a listed driver no longer active: still a choice, ticked, marked "not active"', [!!faye && faye.checked, gone.m.text(faye && faye.parent)], [true, 'Faye Madeup not active'])
  gone.m.unmount()
  const unknown = await mountPage('Super Admin', { drivers: null })
  eq('§3 a list that couldn\'t be loaded: said so, with no picker to open', [unknown.summary(), !!unknown.button('Choose drivers')],
    [{ text: 'The driver list couldn\'t be loaded. Try again in a moment.', alert: true }, false])
  unknown.m.unmount()

  // No link, or the links switched off: no "Open link".
  const none = await mountPage('Super Admin', { drivers: everyView(), active: false })
  const off = await mountPage('Super Admin', { drivers: everyView(), enabled: false })
  eq('§3 no active link, or the links switched off on the server: no "Open link"', [!!none.openLink(), !!off.openLink(), !!off.button('Revoke')], [false, false, true])
  none.m.unmount()
  off.m.unmount()
  for (const role of NOT_SA) {
    const m = await mountPage(role, { drivers: everyView() })
    eq(`§3 ${JSON.stringify(role)}: nothing rendered, nothing asked`, [m.m.text(), m.api.gets, !!m.openLink()], ['', [], false])
    m.m.unmount()
  }
}

// ------------------------------------------------------------------ §4 the preview page, from source
section('§4 the preview page (FleetTrackView.vue in preview mode) and its route, from source')
const fleet = read(FLEET_PAGE)
let compiled = false
try {
  const { descriptor } = parse(fleet, { filename: 'FleetTrackView.vue' })
  compiled = /preview/.test(compileScript(descriptor, { id: 'FleetTrackView.vue', inlineTemplate: true }).content)
} catch (err) { console.log(`  (${FLEET_PAGE} did not compile: ${err.message})`) }
ok(`§4 ${FLEET_PAGE} compiles with its preview`, compiled)
const fetchCall = (fleet.match(/res = await fetch\([\s\S]*?\n {4}\}\)/) || [''])[0]
eq('§4 one fetch: the preview route or the customer\'s, by the preview prop',
  [/defineProps\(\{[\s\S]*?preview: \{ type: Boolean, default: false \}/.test(fleet), /fetch\(props\.preview \? PREVIEW_URL : ENDPOINT,/.test(fetchCall)], [true, true])
eq('§4 the preview sends no token and is read with the Super Admin\'s session; the customer\'s page sends its token and no cookie',
  [/headers: props\.preview \? \{ Accept: 'application\/json' \} : \{ Accept: 'application\/json', \[TOKEN_HEADER\]: token \},/.test(fetchCall),
    /credentials: props\.preview \? 'same-origin' : 'omit',/.test(fetchCall), (fleet.match(/\[TOKEN_HEADER\]/g) || []).length],
  [true, true, 1])
eq('§4 the preview\'s answers that end it: previewStopText() by status and code, then no more polling',
  [/const stop = props\.preview && res \? previewStopText\(res\.status, body && body\.code\) : null/.test(fleet),
    /if \(stop\) \{\s*stopText\.value = stop\s*invalid\.value = true\s*data\.value = null\s*stopPolling\(\)\s*return\s*\}/.test(fleet)], [true, true])
eq('§4 the preview starts without a token; the customer\'s page only with one',
  [/const invalid = ref\(!props\.preview && !token\)/.test(fleet), /if \(props\.preview \|\| token\) poll\(\)/.test(fleet)], [true, true])
eq('§4 the line saying it is a preview, only in preview mode, and the stop words in place of the rows',
  [/<div v-if="preview" class="fleet-preview" role="note"[^>]*>\s*<strong>\{\{ PREVIEW_WORDS\.previewLine \}\}<\/strong>/.test(fleet),
    /<section v-if="view === 'stopped'" class="fleet-message" role="status">\s*<h1 class="fleet-message-title">\{\{ stopText \}\}<\/h1>/.test(fleet),
    /if \(stopText\.value\) return 'stopped'/.test(fleet)], [true, true, true])
const router = read('client/src/router/index.js')
const previewRoute = (router.match(/\{\s*(?:\/\/[^\n]*\n\s*)*path: '\/admin\/customer-tracking-links\/preview',[\s\S]*?\n {2}\}/) || [''])[0]
eq('§4 the route: the preview page on FleetTrackView, Super Admin only, with no sidebar',
  [/name: 'admin-customer-tracking-link-preview'/.test(previewRoute), /component: \(\) => import\('\.\.\/views\/FleetTrackView\.vue'\)/.test(previewRoute),
    /props: \{ preview: true \}/.test(previewRoute), /meta: \{ roles: \['Super Admin'\], noSidebar: true \}/.test(previewRoute), /public|alwaysPublic/.test(previewRoute)],
  [true, true, true, true, false])
ok('§4 the customer\'s own page is still public, with no preview', /path: '\/track-fleet',\s*name: 'track-fleet',\s*component: \(\) => import\('\.\.\/views\/FleetTrackView\.vue'\),\s*meta: \{ public: true, noSidebar: true, alwaysPublic: true \}/.test(router))

// ------------------------------------------------------------------ §5 the dashboard
section('§5 the dashboard shows the shortcut to a Super Admin only')
const dash = read('client/src/views/DashboardView.vue')
eq('§5 DashboardView.vue: the shortcut once, beside the "Updated" stamp, for a Super Admin only',
  [dash.match(/<CustomerLinkShortcut\b[^>]*>/g) || [], dash.includes("import CustomerLinkShortcut from '../components/dashboard/CustomerLinkShortcut.vue'")],
  [['<CustomerLinkShortcut v-if="auth.isSuperAdmin" />'], true])

console.log(`\ntest-customer-track-links-client: ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
