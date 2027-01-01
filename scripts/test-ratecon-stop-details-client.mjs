#!/usr/bin/env node
// Every rate-con detail, per stop: the screens (client/src/lib/rateconStopDetails.js and its components).
//
//   §1 the lib: the answer read safely, the number rows, the commodity cells, the switch's words
//   §2 RateConStopDetailsView, rendered: gear first, the equipment line, the customer requirements whole
//      as plain text (markup in it stays text), the shipment-issues lines only on staff screens
//   §3 the driver's LoadStopDetails, mounted: nothing on a 404 or 403 (the switch off, not his load), the
//      gear banner, the requirements block whole, every number with its Copy button
//   §4 the review: the numbers section only for a review read with the switch on, each number field once,
//      the stop details handed to the view; a review read with it off shows today's sections
//   §5 none of the new screens renders HTML from the server (no v-html)
//
// No DOM, no server. Vue comes from this checkout's client/node_modules; the components under test come
// from LOGISX_ROOT (default: this checkout).
//   node scripts/test-ratecon-stop-details-client.mjs
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HERE = path.join(__dirname, '..')
const ROOT = process.env.LOGISX_ROOT || HERE
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p))
const read = (...p) => (exists(...p) ? fs.readFileSync(path.join(ROOT, ...p), 'utf8') : '')

let pass = 0
const failures = []
function ok(name, cond, detail) {
  if (cond) { pass++; return }
  failures.push(name)
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}
const eq = (name, a, e) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`)
const section = (t) => console.log(`\n── ${t}`)

const clientRequire = createRequire(path.join(HERE, 'client', 'package.json'))
const Vue = clientRequire('vue')
const { parse, compileScript } = clientRequire('vue/compiler-sfc')
const { renderToString } = clientRequire('vue/server-renderer')
const drain = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }

function visible(html) {
  const s = String(html)
  let out = ''
  let i = 0
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    if (lt === -1) { out += s.slice(i); break }
    out += s.slice(i, lt)
    if (s.startsWith('<!--', lt)) { const end = s.indexOf('-->', lt + 4); i = end === -1 ? s.length : end + 3 } else { const end = s.indexOf('>', lt + 1); out += ' '; i = end === -1 ? s.length : end + 1 }
  }
  return out.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}

const stubbed = []
const stub = (name) => Vue.defineComponent({
  name, inheritAttrs: false,
  setup(_, { attrs }) { return () => { stubbed.push({ name, attrs: { ...attrs } }); return Vue.h('div', { 'data-stub': name }) } },
})
const passthrough = (tag = 'div') => Vue.defineComponent({ inheritAttrs: false, setup(_, { slots }) { return () => Vue.h(tag, slots.default ? slots.default() : []) } })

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
    else deps[spec] = await import(pathToFileURL(path.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`)).href)
  }
  return new Function('__deps', body)(deps)
}
const ssrHtml = (Comp, props) => renderToString(Vue.createSSRApp(Comp, props))

function mountInMemory(Comp, props) {
  const node = (type, tag) => Vue.markRaw({ type, tag, children: [], parent: null, props: {}, text: '', addEventListener() {}, removeEventListener() {} })
  const ops = {
    insert(child, parent, anchor) {
      if (child.parent) ops.remove(child)
      const i = anchor ? parent.children.indexOf(anchor) : -1
      if (i >= 0) parent.children.splice(i, 0, child); else parent.children.push(child)
      child.parent = parent
    },
    remove(child) { const p = child.parent; if (!p) return; const i = p.children.indexOf(child); if (i >= 0) p.children.splice(i, 1); child.parent = null },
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
  const root = node('el', 'root')
  const app = Vue.createRenderer(ops).createApp(Comp, props)
  app.mount(root)
  const textOf = (n) => (n.type === 'text' ? n.text : n.type === 'el' ? n.children.map(textOf).join(' ') : '')
  const all = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => all(c, pred, out)); return out }
  return { text: () => textOf(root).replace(/\s+/g, ' ').trim(), all: (pred) => all(root, pred), unmount: () => app.unmount() }
}

const LIB_PATH = path.join(ROOT, 'client', 'src', 'lib', 'rateconStopDetails.js')
const lib = fs.existsSync(LIB_PATH) ? await import(pathToFileURL(LIB_PATH).href) : null

// A server answer as the driver view sends it (made up).
const REQUIREMENTS = 'Hard hats and safety vests are required.\nSlide the tandems to the rear before dropping a trailer. A $100 deduction applies if not.\n<b>Not markup</b>'
const ANSWER = {
  v: 1,
  equipment: 'Van - Min L=53 W=102 H=110',
  stops: [
    { seq: 1, kind: 'pickup', name: 'Sample Mill', address: '100 Test Rd, Springfield, IL 62701', stopType: 'Drop trailer', windows: [{ label: 'Ready Date/Time', value: '12/10 08:00' }],
      numbers: { stop: ['7000000001', 'SAMPLE12345'], appointment: ['900000001'], reference: [] },
      lines: [{ commodity: 'Paper rolls', weight: '43,500 lb', units: 'Bale', count: '1', pallets: '', temp: '', ref: '' }],
      instructions: [{ text: 'Check in at the guard shack.', gear: false }] },
    { seq: 2, kind: 'delivery', name: 'Sample Grocery', address: '', stopType: '', windows: [], numbers: { stop: ['DEL-0000-42'], appointment: [], reference: ['PO-55501'] }, lines: [], instructions: [] },
  ],
  customerRequirements: REQUIREMENTS,
  gear: [{ text: 'Hard hats and safety vests are required.', where: 'Customer requirements' }],
  shipmentIssues: ['Shipment issues: [contact withheld]'],
  withheld: 2,
  footnote: 'From the rate con. Questions: contact dispatch.',
  createdAt: '2030-01-02T15:00:00Z',
}

// ------------------------------------------------------------------ §1
section('§1 the lib')
if (!lib) ok('client/src/lib/rateconStopDetails.js exists', false)
else {
  const v = lib.readView(ANSWER)
  eq('the answer read as sent: equipment, stops, the requirements as one text', [v.equipment, v.stops.length, v.customerRequirements], [ANSWER.equipment, 2, REQUIREMENTS])
  eq('garbage reads as empty', [lib.isEmptyView(lib.readView(null)), lib.isEmptyView(lib.readView({ stops: 'x', customerRequirements: 5 }))], [true, true])
  eq('the number rows, labelled for the stop', lib.numberRows(v.stops[0]).map((r) => [r.label, r.values]), [['Pickup #', ['7000000001', 'SAMPLE12345']], ['Appointment #', ['900000001']]])
  eq('...a delivery\'s', lib.numberRows(v.stops[1]).map((r) => r.label), ['Delivery #', 'Ref #'])
  eq('the commodity cells in the table\'s order', lib.lineParts(v.stops[0].lines[0]).map((p) => p.label), ['Commodity', 'Est. weight', 'Units', 'Count'])
  eq('what was left out, in words', [lib.withheldText(0), lib.withheldText(1)], ['', "1 line from the rate con isn't shown here. Ask dispatch if you need it."])
  eq('a review whose stop details were read carries the list fields', [lib.hasListFields({ 'Pickup Ref #': '' }), lib.hasListFields({ 'More Pickup #': '' }), lib.hasListFields({ 'P/U Reference Number': 'x' })], [true, true, false])
  let serverLists = null
  try { serverLists = createRequire(path.join(ROOT, 'server.js'))('./lib/ratecon-stop-details.js').LIST_FIELDS } catch { serverLists = null }
  eq('the list fields are the server\'s (lib/ratecon-stop-details.js LIST_FIELDS), each shown in the review', [lib.LIST_FIELD_KEYS, lib.LIST_FIELD_KEYS.every((k) => lib.NUMBER_FIELDS.some((f) => f.key === k))], [serverLists, true])
  eq('the routes, the load ID encoded', [lib.staffUrl('A/1'), lib.driverUrl('A 1')], ['/api/loads/A%2F1/stop-details', '/api/driver/loads/A%201/stop-details'])
  eq('the switch read safely', lib.readSettings({ enabled: true, effective: true, denyListLoaded: true, updatedBy: ' super_admin ' }), { enabled: true, effective: true, denyListLoaded: true, updatedAt: null, updatedBy: 'super_admin' })
  eq('...never changed', lib.lastChangedText({}), 'Never changed (off)')
  eq('the read date of a kept record; none for a review', [lib.readOnText(lib.readView({ createdAt: '2030-01-02T15:00:00Z' }), () => 'Jan 2, 2030'), lib.readOnText(lib.readView({}))],
    ['Read from the rate con on Jan 2, 2030', ''])
}

// ------------------------------------------------------------------ §2
section('§2 RateConStopDetailsView, rendered')
try {
  const View = await compileComponent('client/src/components/shared/RateConStopDetailsView.vue')
  const staff = await ssrHtml(View, { view: lib.readView(ANSWER), showIssues: true })
  const t = visible(staff)
  ok('the gear banner comes first', t.indexOf('Required gear and safety') >= 0 && t.indexOf('Required gear and safety') < t.indexOf('Customer requirements'), t.slice(0, 120))
  ok('the equipment line whole', t.includes('Equipment: Van - Min L=53 W=102 H=110'))
  ok('the requirements whole, the deduction too, in one pre-wrap block', t.includes('Slide the tandems to the rear before dropping a trailer. A $100 deduction applies if not.') && /class="sdv-pre"/.test(staff))
  ok('markup inside the rate con stays text', staff.includes('&lt;b&gt;Not markup&lt;/b&gt;') && !staff.includes('<b>Not markup'))
  ok('every number, joined', t.includes('7000000001; SAMPLE12345') && t.includes('DEL-0000-42'))
  ok('staff: the shipment-issues lines', t.includes('Shipment issues (dispatch only)'))
  const noIssues = visible(await ssrHtml(View, { view: lib.readView(ANSWER), showIssues: false }))
  ok('without showIssues: none', !noIssues.includes('Shipment issues'))
} catch (e) { ok('§2', false, e.message) }

// ------------------------------------------------------------------ §3
section('§3 the driver\'s LoadStopDetails, mounted')
async function driverCard(answerOrError) {
  const useApi = () => ({ get: async () => { if (answerOrError instanceof Error) throw answerOrError; return answerOrError } })
  const Comp = await compileComponent('client/src/components/driver/LoadStopDetails.vue', { '../../composables/useApi': { useApi } })
  const m = mountInMemory(Comp, { loadId: 'LX770001' })
  await drain()
  return m
}
try {
  const notFound = Object.assign(new Error('Not found'), { status: 404 })
  const forbidden = Object.assign(new Error('Forbidden'), { status: 403 })
  eq('a 404 (switch off, no details) and a 403 (not his load): nothing at all', [(await driverCard(notFound)).text(), (await driverCard(forbidden)).text()], ['', ''])
  const failed = await driverCard(Object.assign(new Error('x'), { status: 503 }))
  ok('a failure: one line and Try again', failed.text().includes("The rate-con details couldn't be loaded.") && failed.text().includes('Try again'))
  // The driver's answer carries the block with its amount withheld (the server's 10-21 rules).
  const m = await driverCard({ ...ANSWER, customerRequirements: REQUIREMENTS.replace('$100', '[amount withheld]') })
  const t = m.text()
  ok('gear first, then the equipment, the requirements block as sent, then the stops',
    t.startsWith('! Required gear and safety') && t.indexOf('Van - Min L=53') < t.indexOf('Slide the tandems') && t.indexOf('A [amount withheld] deduction applies if not.') < t.indexOf('Stop 1'), t.slice(0, 200))
  eq('every number with its own Copy button', m.all((n) => n.tag === 'button' && /^Copy /.test(String(n.props['aria-label'] || ''))).map((n) => n.props['aria-label']),
    ['Copy Pickup # 7000000001', 'Copy Pickup # SAMPLE12345', 'Copy Appointment # 900000001', 'Copy Delivery # DEL-0000-42', 'Copy Ref # PO-55501'])
  ok('no shipment-issues lines on the driver\'s card', !t.includes('Shipment issues'))
  ok('what was left out is said', t.includes("2 lines from the rate con aren't shown here."))
  ok('the read date is said', /Read from the rate con on [A-Z][a-z]{2} \d{1,2}, 2030/.test(t), t.slice(-200))
} catch (e) { ok('§3', false, e.message) }

// ------------------------------------------------------------------ §4
section('§4 the review')
async function review(fields, stopDetails) {
  stubbed.length = 0
  const overrides = {
    '@/components/ui/dialog': { Dialog: passthrough(), DialogContent: passthrough(), DialogHeader: passthrough(), DialogTitle: passthrough(), DialogDescription: passthrough() },
    '../../composables/useApi': { useApi: () => ({ post: async () => ({}) }) },
    '../../composables/useToast': { useToast: () => ({ show() {} }) },
    '../../composables/useDeletedLoadChoice': { useDeletedLoadChoice: () => ({ state: { open: false, choice: null, note: '' }, answer() {}, ask() {} }) },
    '../../stores/auth': { useAuthStore: () => ({ isSuperAdmin: true }) },
  }
  const Comp = await compileComponent('client/src/components/shared/RateConReviewModal.vue', overrides)
  return { html: await ssrHtml(Comp, { open: true, fields, warnings: [], pdfBase64: '', fileName: 'x.pdf', stopDetails }), stubs: stubbed.slice() }
}
try {
  const offFields = { 'Load Number': 'LX770001', 'P/U Reference Number': '7000000001' }
  const off = await review(offFields, null)
  ok('a review read with the switch off: no numbers section, no stop details', !visible(off.html).includes('Pickup & delivery numbers') && !off.stubs.some((s) => s.name === 'RateConStopDetailsView'))
  const onFields = { ...offFields, 'More Pickup #': 'SAMPLE12345', 'Pickup Appointment #': '900000001', 'Pickup Ref #': '', 'More Delivery #': '', 'Delivery Appointment #': '', 'Delivery Ref #': '', 'Delivery Reference Number': '' }
  const on = await review(onFields, ANSWER)
  const t = visible(on.html)
  ok('stop details read: the numbers section, each field labelled', t.includes('Pickup & delivery numbers') && t.includes('More pickup #s') && t.includes('Delivery appointment #s'))
  eq('...the 24-field Pickup # shown once, as read, and the added ones in their own field',
    [(on.html.match(/id="rc-p-u-reference-number"/g) || []).length, /id="rc-p-u-reference-number"[^>]*value="7000000001"|value="7000000001"[^>]*id="rc-p-u-reference-number"/.test(on.html), (on.html.match(/id="rc-more-pickup-"/g) || []).length],
    [1, true, 1])
  ok('...the stop details handed to the view as read', on.stubs.some((s) => s.name === 'RateConStopDetailsView' && s.attrs.view && s.attrs.view.customerRequirements === REQUIREMENTS))
} catch (e) { ok('§4', false, e.message) }

// ------------------------------------------------------------------ §5
section('§5 no HTML from the server')
for (const rel of ['client/src/components/shared/RateConStopDetailsView.vue', 'client/src/components/driver/LoadStopDetails.vue', 'client/src/components/dashboard/RateConStopDetailsSection.vue', 'client/src/components/shared/RateConStopDetailsSwitchPanel.vue']) {
  const src = read(...rel.split('/'))
  ok(`${path.basename(rel)} exists and uses no v-html`, !!src && !/v-html|innerHTML/.test(src))
}

console.log(`\ntest-ratecon-stop-details-client: ${pass} passed, ${failures.length} failed`)
if (failures.length) process.exit(1)
