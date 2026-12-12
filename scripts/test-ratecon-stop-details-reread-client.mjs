#!/usr/bin/env node
// The re-read of loads in progress, on Data issues: client/src/lib/rateconStopDetailsReread.js and
// RateConStopDetailsRereadPanel.vue.
//
//   §1 the lib: the answer read safely; the totals, the budget, a reading's gains and each stop's numbers in
//      words; the loads left out grouped by reason; the Apply log line; Apply's body carries the preview's time
//   §2 the panel, mounted: without the deny list only the note; with readings, each load's Load ID, rate con
//      file and every stop's numbers to check by hand, the gear lines, the equipment, the totals and budget,
//      the switch-off note, the waiting and left-out loads, the Export preview (CSV) link; Preview posts;
//      Apply all and Apply ticked ask first, then send the preview's time; the Apply log entry after
//   §3 none of it renders HTML from the server (no v-html), and Data issues shows the panel beside the switch
//
// No DOM, no server. Vue comes from this checkout's client/node_modules; the files under test from
// LOGISX_ROOT (default: this checkout). Made-up loads only.
//   node scripts/test-ratecon-stop-details-reread-client.mjs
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
const drain = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }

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
  body = body.replace(/^export default\s*/m, 'return ')
  if (/^\s*(import|export)\s/m.test(body)) throw new Error(`${rel}: an import/export this harness cannot map`)
  const deps = { vue: Vue }
  for (const spec of specs) {
    if (spec === 'vue') continue
    if (spec in overrides) deps[spec] = overrides[spec]
    else deps[spec] = await import(pathToFileURL(path.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`)).href)
  }
  return new Function('__deps', body)(deps)
}

// A renderer with no DOM: elements keep their props (handlers included), so a click is a call.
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
  const byTest = (id) => all(root, (n) => n.type === 'el' && n.props['data-testid'] === id)[0] || null
  return { root, text: () => textOf(root).replace(/\s+/g, ' ').trim(), textOf: (n) => (n ? textOf(n).replace(/\s+/g, ' ').trim() : ''), all: (pred) => all(root, pred), byTest, unmount: () => app.unmount() }
}

const LIB_PATH = path.join(ROOT, 'client', 'src', 'lib', 'rateconStopDetailsReread.js')
const lib = fs.existsSync(LIB_PATH) ? await import(pathToFileURL(LIB_PATH).href) : null

// A server answer (made up): two readings to check, one waiting, three left out, an earlier Apply.
const ANSWER = {
  denyListLoaded: true, switchOn: false, geminiConfigured: true, driveConfigured: true,
  run: { status: 'done', startedAt: '2030-01-02T15:00:00.000Z', startedBy: 'qa_super_admin', finishedAt: '2030-01-02T15:20:00.000Z', updatedAt: '2030-01-02T15:20:00.000Z', note: '' },
  totals: { eligible: 6, read: 4, gained: 2, published: 0, waiting: 1, skipped: [{ reason: 'no_rate_con', text: 'No rate con found for the load', count: 2 }, { reason: 'delivered', text: 'Delivered: not in progress', count: 1 }] },
  budget: { windowUsed: 4, windowMax: 6, dayUsed: 14, dayMax: 60, pausedUntil: null, ingestionPaused: false },
  loads: [
    {
      loadId: 'QA-8801', status: 'pending', month: '2030-01', eligible: true, read: true, readAt: '2030-01-02T15:05:00.000Z',
      file: { name: 'Load QA-8801.pdf', source: 'drive', created: '2030-01-01T10:00:00.000Z' },
      gain: { stops: 2, pickups: 1, deliveries: 1, numbers: { stop: 3, appointment: 1, reference: 1 }, lines: 1, instructions: 2, gear: ['Hard hats are required on site.'], equipment: 'Van - Min L=53', requirements: true, shipmentIssues: 0 },
      stops: [
        { seq: 1, kind: 'pickup', name: 'QA Mill', numbers: { stop: ['7000000001', 'SAMPLE12345'], appointment: ['900000001'], reference: ['REF-0001'] }, lines: 1 },
        { seq: 2, kind: 'delivery', name: 'QA Plant', numbers: { stop: ['DEL-0000-42'], appointment: [], reference: [] }, lines: 0 },
      ],
    },
    {
      loadId: 'QA-8802', status: 'pending', month: '2030-01', eligible: true, read: true, readAt: '2030-01-02T15:06:00.000Z',
      file: { name: 'QA-8802.pdf', source: 'dropped', created: '' },
      gain: { stops: 2, pickups: 1, deliveries: 1, numbers: { stop: 2, appointment: 0, reference: 0 }, lines: 0, instructions: 0, gear: [], equipment: '', requirements: false, shipmentIssues: 0 },
      stops: [
        { seq: 1, kind: 'pickup', name: '', numbers: { stop: ['PU-1'], appointment: [], reference: [] }, lines: 0 },
        { seq: 2, kind: 'delivery', name: 'QA Store', numbers: { stop: ['DL-2'], appointment: [], reference: [] }, lines: 0 },
      ],
    },
    { loadId: 'QA-8803', status: 'waiting', waiting: 'budget', waitingText: 'Waiting for a reading slot (6 every 15 minutes, 60 a day)', eligible: true, month: '2030-01' },
    { loadId: 'QA-8804', status: 'skipped', reason: 'no_rate_con', reasonText: 'No rate con found for the load', eligible: true, month: '2030-01' },
    { loadId: 'QA-8805', status: 'skipped', reason: 'no_rate_con', reasonText: 'No rate con found for the load', eligible: true, month: '2030-01' },
    { loadId: 'QA-8806', status: 'skipped', reason: 'delivered', reasonText: 'Delivered: not in progress', eligible: false, month: '2030-01' },
    { loadId: '', status: 'pending' },
    'garbage',
  ],
  lastApply: null,
}

// ------------------------------------------------------------------ §1
section('§1 the lib')
if (!lib) ok('client/src/lib/rateconStopDetailsReread.js exists', false)
else {
  const s = lib.readState(ANSWER)
  eq('the answer read: loads with a Load ID only, the run, the totals', [s.loads.map((l) => l.loadId), s.run.status, s.totals.gained, s.totals.skipped.length], [['QA-8801', 'QA-8802', 'QA-8803', 'QA-8804', 'QA-8805', 'QA-8806'], 'done', 2, 2])
  const g = lib.readState(null)
  eq('garbage reads as nothing: no deny list, no run, no loads', [g.denyListLoaded, g.run.status, g.loads.length, g.lastApply, g.budget.windowMax, g.budget.dayMax], [false, 'none', 0, null, 6, 60])
  eq('a load left out carries no gains; a pending one its stops', [s.loads[3].gain, s.loads[3].stops, s.loads[0].stops.length], [null, [], 2])
  eq('the totals in words', lib.totalsText(s.totals), '6 loads in progress in an open month without stop details · 4 read · 2 would gain stop details · 1 waiting · 3 left out.')
  eq('the budget in words, and a pause', [lib.budgetText(s.budget), lib.budgetText({ ...s.budget, pausedUntil: 'X' }, (v) => `at ${v}`)],
    ['Rate-con readings: 4 of 6 in the last 15 minutes, 14 of 60 today.', "Rate-con readings: 4 of 6 in the last 15 minutes, 14 of 60 today. Paused until at X after Google's rate limit."])
  eq('what a load would gain', lib.gainText(s.loads[0].gain), '2 stops (1 pickup, 1 delivery) · 3 pickup or delivery #s · 1 appointment # · 1 ref # · 1 commodity line · 2 instructions · 1 gear line · customer requirements')
  eq('each stop\'s numbers by kind, to compare with the PDF', s.loads[0].stops.map(lib.stopLine),
    ['Stop 1 · Pickup · QA Mill: Pickup # 7000000001; SAMPLE12345 · Appointment # 900000001 · Ref # REF-0001', 'Stop 2 · Delivery · QA Plant: Delivery # DEL-0000-42'])
  eq('a stop with no numbers says so', lib.stopLine({ seq: 3, kind: 'delivery', name: '', numbers: { stop: [], appointment: [], reference: [] } }), 'Stop 3 · Delivery: no numbers read')
  eq('the rate con\'s file, by where it came from', [lib.fileText(s.loads[0].file), lib.fileText(s.loads[1].file), lib.fileText(null)],
    ['Rate Confirmations folder: Load QA-8801.pdf', 'Dropped rate con: QA-8802.pdf', 'No rate con'])
  eq('the loads left out, grouped by reason, largest first', lib.skippedGroups(s.loads).map((x) => [x.reason, x.loadIds]), [['no_rate_con', ['QA-8804', 'QA-8805']], ['delivered', ['QA-8806']]])
  eq('the Apply log line: who, when, the loads published, how many left out',
    lib.applyLogText({ at: 'T', by: 'qa_super_admin', published: ['QA-8801', 'QA-8802'], skipped: [{ loadId: 'QA-8803', text: 'x' }] }, (v) => `on-${v}`, (v) => v.toUpperCase()),
    'Last Apply by QA_SUPER_ADMIN on on-T: 2 loads published (QA-8801, QA-8802). 1 load left out.')
  eq("Apply's body carries the preview's time, all or the ticked loads",
    [lib.applyBody({ all: true, shownAt: 'S' }), lib.applyBody({ loadIds: ['QA-8801'], shownAt: 'S' })], [{ all: true, shownAt: 'S' }, { loadIds: ['QA-8801'], shownAt: 'S' }])
  eq('the emailed rate cons\' sweep in one line, off and on', [lib.sweepText(lib.readState({}).sweep), lib.sweepText(lib.readState({ sweep: { on: true, lastAt: 'L', keptToday: 1 } }).sweep, (v) => `at ${v}`)],
    ['New emailed rate cons are read only while the switch above is on.', 'New emailed rate cons are read every 5 minutes: 1 load given stop details in the last 24 hours. Last look at L.'])
  eq('the run in words', [lib.runText(lib.readState({})), lib.runText(lib.readState({ run: { status: 'running', startedAt: 'A', startedBy: 'qa', note: 'sheet_unreadable' } }))],
    ['No preview yet.', "Preview started by qa on A; still reading. Job Tracking couldn't be read, so the preview is waiting. It tries again in a few minutes."])
  eq('the routes', [lib.STATE_URL, lib.PREVIEW_URL, lib.APPLY_URL, lib.EXPORT_URL, lib.CHANGED_EVENT],
    ['/api/admin/ratecon-stop-details/reread', '/api/admin/ratecon-stop-details/reread/preview', '/api/admin/ratecon-stop-details/reread/apply', '/api/admin/ratecon-stop-details/reread/export.csv', 'ratecon-stop-details-reread:changed'])
}

// ------------------------------------------------------------------ §2
section('§2 the panel, mounted')
async function panel(answer, { applyAnswer, applyError } = {}) {
  const posts = []
  const toasts = []
  const api = {
    get: async () => JSON.parse(JSON.stringify(answer)),
    post: async (url, body) => {
      posts.push({ url, body })
      if (url.endsWith('/apply') && applyError) throw applyError
      if (url.endsWith('/apply')) return applyAnswer
      return { started: true, ...answer, run: { ...answer.run, status: 'running' } }
    },
  }
  const Comp = await compileComponent('client/src/components/shared/RateConStopDetailsRereadPanel.vue', {
    '../../composables/useApi': { useApi: () => api },
    '../../composables/useToast': { useToast: () => ({ show: (m) => toasts.push(m) }) },
    '../../composables/useSocketRefresh': { useSocketRefresh: () => {} },
    '../../utils/datetime': { fmtAppInstant: (v) => `when(${v})` },
    '../../utils/sharedLogin': { actorLabel: (v) => `who(${v})` },
  })
  const m = mountInMemory(Comp, {})
  await drain()
  return { m, posts, toasts }
}
try {
  const none = await panel({ ...ANSWER, denyListLoaded: false, loads: [], run: { status: 'none' } })
  const t0 = none.m.text()
  ok('without the deny list: the note, and Preview can\'t start', t0.includes("deny list isn't loaded") && none.m.byTest('reread-preview').props.disabled === true, t0.slice(0, 300))
  none.m.unmount()

  const { m, posts, toasts } = await panel(ANSWER, {
    applyAnswer: {
      published: ['QA-8801', 'QA-8802'], skipped: [],
      state: { ...ANSWER, loads: ANSWER.loads.slice(2), lastApply: { at: '2030-01-02T15:30:00.000Z', by: 'qa_super_admin', published: ['QA-8801', 'QA-8802'], skipped: [] } },
    },
  })
  const t = m.text()
  ok('each reading to check: its Load ID, its rate con file, every stop\'s numbers by kind',
    t.includes('QA-8801') && t.includes('Rate Confirmations folder: Load QA-8801.pdf') && t.includes('Stop 1 · Pickup · QA Mill: Pickup # 7000000001; SAMPLE12345 · Appointment # 900000001 · Ref # REF-0001')
      && t.includes('Dropped rate con: QA-8802.pdf'), t.slice(0, 600))
  ok('...its gear lines and equipment', t.includes('Hard hats are required on site.') && t.includes('Equipment: Van - Min L=53'))
  ok('the totals and the budget used', t.includes('6 loads in progress in an open month without stop details · 4 read · 2 would gain stop details') && t.includes('4 of 6 in the last 15 minutes, 14 of 60 today'))
  ok('the switch off: kept, hidden until it goes on; the sweep says it waits for the switch', !!m.byTest('reread-switch-off') && m.textOf(m.byTest('reread-switch-off')).includes('stay hidden from dispatch and drivers until it goes on')
    && m.textOf(m.byTest('reread-sweep')) === 'New emailed rate cons are read only while the switch above is on.')
  // This renderer joins nodes with a space ("QA-8803 : ..."); a browser doesn't.
  ok('the waiting load and why', m.textOf(m.byTest('reread-waiting')).replace(/ :/g, ':').includes('QA-8803: Waiting for a reading slot'), m.textOf(m.byTest('reread-waiting')))
  ok('the loads left out, by reason, in the server\'s words', m.textOf(m.byTest('reread-skipped')).includes('No rate con found for the load (2): QA-8804, QA-8805') && m.textOf(m.byTest('reread-skipped')).includes('Delivered: not in progress (1): QA-8806'))
  const exp = m.byTest('reread-export')
  eq('Export preview (CSV): a download link to the Super Admin route', [exp && exp.tag, exp && exp.props.href, exp && exp.props.download !== undefined, m.textOf(exp)], ['a', '/api/admin/ratecon-stop-details/reread/export.csv', true, 'Export preview (CSV)'])
  // Preview posts.
  await m.byTest('reread-preview').props.onClick()
  await drain()
  eq('Preview: one POST to its route', posts.map((p) => [p.url, p.body]), [['/api/admin/ratecon-stop-details/reread/preview', {}]])
  ok('...while it reads, the button says so and can\'t be pressed again', m.byTest('reread-preview').props.disabled === true && m.textOf(m.byTest('reread-preview')).includes('reading'))
  m.unmount()

  // Apply ticked: asks first, then sends only the ticked load and the preview's time.
  const a = await panel(ANSWER, { applyAnswer: { published: ['QA-8802'], skipped: [], state: { ...ANSWER, lastApply: { at: '2030-01-02T15:30:00.000Z', by: 'qa_super_admin', published: ['QA-8802'], skipped: [] } } } })
  const box = a.m.all((n) => n.tag === 'input' && n.props['aria-label'] === 'Tick QA-8802')[0]
  box.props.onChange({ target: { checked: true } })
  await drain()
  eq('ticking one load: Apply ticked (1)', a.m.textOf(a.m.byTest('reread-apply-ticked')), 'Apply ticked (1)')
  await a.m.byTest('reread-apply-ticked').props.onClick()
  await drain()
  ok('Apply asks before it writes', a.posts.length === 0 && a.m.textOf(a.m.byTest('reread-confirm')).includes('Publish the stop details read for the 1 ticked load?'), a.m.textOf(a.m.byTest('reread-confirm')))
  await a.m.byTest('reread-confirm-publish').props.onClick()
  await drain()
  eq('...then sends the ticked load and the time of the preview on screen', a.posts.map((p) => [p.url, p.body]),
    [['/api/admin/ratecon-stop-details/reread/apply', { loadIds: ['QA-8802'], shownAt: '2030-01-02T15:20:00.000Z' }]])
  eq('the Apply log entry shows after: who, when, the loads published', a.m.textOf(a.m.byTest('reread-apply-log')),
    'Last Apply by who(qa_super_admin) on when(2030-01-02T15:30:00.000Z): 1 load published (QA-8802).')
  ok('...and a toast says how many', a.toasts.includes('1 load published.'), JSON.stringify(a.toasts))
  a.m.unmount()

  // Apply all.
  const b = await panel(ANSWER, { applyAnswer: { published: ['QA-8801', 'QA-8802'], skipped: [], state: ANSWER } })
  await b.m.byTest('reread-apply-all').props.onClick()
  await drain()
  ok('Apply all asks first, naming how many', b.m.textOf(b.m.byTest('reread-confirm')).includes('all 2 loads listed'))
  await b.m.byTest('reread-confirm-publish').props.onClick()
  await drain()
  eq('...then sends all, with the preview\'s time', b.posts.map((p) => p.body), [{ all: true, shownAt: '2030-01-02T15:20:00.000Z' }])
  b.m.unmount()

  // The preview moved on while it was on screen: the server refuses; the panel shows why and the preview it has now.
  const now = { ...ANSWER, run: { ...ANSWER.run, updatedAt: '2030-01-02T15:40:00.000Z', note: 'drive_unreadable', status: 'running' }, loads: ANSWER.loads.slice(1) }
  const changed = Object.assign(new Error('The preview changed while you were looking at it, so nothing was published. Look at it again, then apply.'), { status: 409, code: 'PREVIEW_CHANGED', data: { code: 'PREVIEW_CHANGED', state: now } })
  const c = await panel(ANSWER, { applyError: changed })
  c.m.all((n) => n.tag === 'input' && n.props['aria-label'] === 'Tick QA-8801')[0].props.onChange({ target: { checked: true } })
  await drain()
  await c.m.byTest('reread-apply-ticked').props.onClick()
  await drain()
  await c.m.byTest('reread-confirm-publish').props.onClick()
  await drain()
  const ct = c.m.text()
  ok('a preview that changed meanwhile: the refusal said, nothing ticked, the confirm closed, the server\'s current preview shown',
    ct.includes('The preview changed while you were looking at it') && !c.m.byTest('reread-confirm') && !ct.includes('QA-8801') && ct.includes('QA-8802')
      && c.m.textOf(c.m.byTest('reread-apply-ticked')) === 'Apply ticked (0)', ct.slice(0, 400))
  ok('...and the folder note on the run line', c.m.textOf(c.m.byTest('reread-run')).includes("The Rate Confirmations folder couldn't be read; its loads wait"))
  c.m.unmount()
} catch (e) { ok('§2', false, e.stack || e.message) }

// ------------------------------------------------------------------ §3
section('§3 no HTML from the server; Data issues shows the panel')
const src = read('client', 'src', 'components', 'shared', 'RateConStopDetailsRereadPanel.vue')
ok('RateConStopDetailsRereadPanel.vue exists and uses no v-html', !!src && !/v-html|innerHTML/.test(src))
const view = read('client', 'src', 'views', 'DataIssuesView.vue')
ok('Data issues shows the panel right below the stop-details switch', /<RateConStopDetailsSwitchPanel \/>\s*\n\s*<RateConStopDetailsRereadPanel \/>/.test(view)
  && view.includes("import RateConStopDetailsRereadPanel from '../components/shared/RateConStopDetailsRereadPanel.vue'"))

console.log(`\ntest-ratecon-stop-details-reread-client: ${pass} passed, ${failures.length} failed`)
if (failures.length) process.exit(1)
