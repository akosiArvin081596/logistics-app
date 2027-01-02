#!/usr/bin/env node
// When Google refuses the app's Gemini key (an unpaid billing balance, a revoked key, a used-up
// quota), every Gemini feature stops at once. Super Admins and Dispatchers are told why: a
// dispatch notice, a dashboard banner while it lasts, the cause on a rate-con drop's refusal and
// in n8n's failure email (the 503 body), and a notice when Google answers again.
//
//   §1 lib/gemini-errors.js: outageCause() by Google's answer (billing read from the message,
//      a quota 429 that mentions billing stays quota), err.outage, the outcome seam.
//   §2 lib/gemini-outage.js: one notice per outage, a repeat only after 6 h, a new one on a
//      cause change, "working again" once and only after an outage, status() for the banner.
//   §3 server.js and the lib adapters, as source: the seam wired to the tracker, the notice
//      stored, sent live and the dashboard told; every adapter reports an answer; both rate-con
//      503s carry `cause`; the dashboard (Super Admin and Dispatcher) serves aiOutage; the
//      notice types are not Super-Admin-only.
//   §4 the client: the drop zone's line by cause, the banner's fields by role, the banner
//      rendered, its place on the dashboard, the notice icons.
//   §5 the recovery check (lib/gemini-outage.js createRecoveryCheck, fake clock and check): no
//      call while Gemini works, within 15 min of a refusal or of its own last check, or while
//      one is in flight; an answer clears the banner with one notice; a refusal or a throw
//      keeps it, with no new notice; server.js's call and its startsJob() timer, as source.
//
// Made-up values only. No server, no network. lib/ and client/ come from LOGISX_ROOT (default:
// this checkout); server.js from scripts/lib/server-source.js (SERVER_JS for a base copy).
//   node scripts/test-gemini-outage.mjs

import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HERE = path.join(__dirname, '..')
const ROOT = process.env.LOGISX_ROOT || HERE
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p))
const read = (...p) => (exists(...p) ? fs.readFileSync(path.join(ROOT, ...p), 'utf8') : '')
const rootRequire = createRequire(path.join(ROOT, 'package.json'))
const hereRequire = createRequire(path.join(HERE, 'package.json'))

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
function load(rel) {
  try { return rootRequire(path.join(ROOT, rel)) } catch { return null }
}

// Google's answers, made up in Google's shapes.
const body = (code, status, message, reasons = []) => JSON.stringify({
  error: { code, message, status, details: reasons.map((reason) => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' })) },
})
const BILLING_403 = body(403, 'PERMISSION_DENIED', 'Your billing account has an outstanding balance. Make a payment at https://aistudio.google.com/billing to restore service. For more information, see https://billing.example.invalid/help.')
const QUOTA_429 = body(429, 'RESOURCE_EXHAUSTED', 'You exceeded your current quota, please check your plan and billing details.', ['RESOURCE_EXHAUSTED'])
const PREPAY_429 = body(429, 'RESOURCE_EXHAUSTED', 'Your prepayment credits are depleted. Please go to AI Studio to manage your project and billing.')
const KEY_400 = body(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', ['API_KEY_INVALID'])
const IP_403 = body(403, 'PERMISSION_DENIED', 'The caller is not allowed from this address (made-up).', ['API_KEY_IP_ADDRESS_BLOCKED'])
const BILLING_DISABLED_403 = body(403, 'PERMISSION_DENIED', 'This API needs billing on the project (made-up).', ['BILLING_DISABLED'])
const SERVICE_403 = body(403, 'PERMISSION_DENIED', 'The API is not enabled for project 000000000000 (made-up).', ['SERVICE_DISABLED'])

// ------------------------------------------------------------------ §1 lib/gemini-errors.js
const ge = load('lib/gemini-errors.js')
ok('§1 lib/gemini-errors.js loads', !!ge)
ok('§1 it exports outageCause, onGeminiOutcome and geminiAnswered',
  !!ge && typeof ge.outageCause === 'function' && typeof ge.onGeminiOutcome === 'function' && typeof ge.geminiAnswered === 'function')
if (ge && typeof ge.outageCause === 'function') {
  eq('§1 the cause of each refusal', [
    ge.outageCause(403, BILLING_403),
    ge.outageCause(429, PREPAY_429),
    ge.outageCause(403, BILLING_DISABLED_403),
    ge.outageCause(429, QUOTA_429),
    ge.outageCause(429, ''),
    ge.outageCause(400, KEY_400),
    ge.outageCause(403, IP_403),
    ge.outageCause(401, ''),
    ge.outageCause(403, SERVICE_403),
    ge.outageCause(403, ''),
    ge.outageCause(403, '<html>proxy page, no JSON</html>'),
  ], ['billing', 'billing', 'billing', 'quota', 'quota', 'key', 'key', 'key', 'access', 'access', 'access'])
  eq('§1 billing is read from a raw, non-JSON body too', ge.outageCause(403, 'Your billing account has an outstanding balance.'), 'billing')
  const big = 'x'.repeat(200000) + ' outstanding balance'
  const t0 = Date.now()
  const capped = ge.outageCause(403, big)
  ok('§1 a huge body is read capped and fast', Date.now() - t0 < 200 && capped === 'access')
}
if (ge && typeof ge.onGeminiOutcome === 'function') {
  const seen = []
  ge.onGeminiOutcome((o) => seen.push(o))
  const billing = ge.geminiFailure(403, BILLING_403)
  eq('§1 an unavailable failure carries its cause', [billing.kind, billing.outage], ['unavailable', 'billing'])
  eq('§1 the dead-key 400 is unavailable with cause key', [ge.geminiFailure(400, KEY_400).kind, ge.geminiFailure(400, KEY_400).outage], ['unavailable', 'key'])
  const transient = ge.geminiFailure(500, body(500, 'INTERNAL', 'made-up'))
  const defect = ge.geminiFailure(400, body(400, 'INVALID_ARGUMENT', 'Invalid JSON payload (made-up).'))
  eq('§1 a transient or defect failure has no cause', [transient.kind, transient.outage, defect.kind, defect.outage], ['transient', '', 'defect', ''])
  eq('§1 the message format is unchanged', billing.message.startsWith('Gemini 403: {'), true)
  ge.geminiAnswered()
  eq('§1 the seam hears unavailable failures and answers, nothing else',
    seen.map((o) => (o.ok ? 'answered' : `refused:${o.err.outage}`)), ['refused:billing', 'refused:key', 'refused:key', 'answered'])
  ge.onGeminiOutcome(() => { throw new Error('made-up notice failure') })
  const origError = console.error
  console.error = () => {}
  let threw = false
  try { ge.geminiFailure(403, BILLING_403); ge.geminiAnswered() } catch { threw = true }
  console.error = origError
  ok('§1 a listener that throws never breaks a Gemini call', !threw)
  ge.onGeminiOutcome(null)
}

// ------------------------------------------------------------------ §2 lib/gemini-outage.js
const go = load('lib/gemini-outage.js')
ok('§2 lib/gemini-outage.js loads', !!go && typeof go.createGeminiOutage === 'function')
if (go && typeof go.createGeminiOutage === 'function') {
  let clock = Date.parse('2026-03-02T15:00:00Z')
  const sent = []
  const t = go.createGeminiOutage({ now: () => clock, notify: (n) => sent.push(n) })
  const refusal = (cause) => ({ kind: 'unavailable', outage: cause })

  eq('§2 working: no banner', t.status(), null)
  t.answered()
  eq('§2 an answer with no outage sends nothing', sent.length, 0)
  t.failed({ kind: 'transient', outage: '' })
  t.failed({ kind: 'defect', outage: '' })
  t.failed(null)
  eq('§2 transient and defect failures send nothing', [sent.length, t.status()], [0, null])

  t.failed(refusal('billing'))
  eq('§2 the first refusal sends one notice', sent.map((n) => [n.type, n.cause, n.title]), [['ai-unavailable', 'billing', 'Google Gemini needs a billing payment']])
  ok('§2 the billing notice says what stops, how to pay and what to do meanwhile',
    /outstanding balance/.test(sent[0].body) && /aistudio\.google\.com\/billing/.test(sent[0].body)
    && /emailed rate cons don't become loads/.test(sent[0].body) && /New Job/.test(sent[0].body))
  clock += 60 * 1000
  t.failed(refusal('billing'))
  clock += 5 * 60 * 60 * 1000
  t.failed(refusal('billing'))
  eq('§2 more refusals within 6 hours send nothing more', sent.length, 1)
  eq('§2 the banner: cause, since the first refusal, the last refusal, the notice text', t.status(), {
    cause: 'billing',
    since: '2026-03-02T15:00:00.000Z',
    lastRefusedAt: '2026-03-02T20:01:00.000Z',
    title: sent[0].title,
    body: sent[0].body,
  })
  clock += 60 * 60 * 1000
  t.failed(refusal('billing'))
  eq('§2 still refused after 6 hours: one repeat', sent.map((n) => n.type), ['ai-unavailable', 'ai-unavailable'])
  t.failed(refusal('quota'))
  eq('§2 a new cause: a new notice and a new banner', [sent.length, sent[2].cause, t.status().cause, t.status().title], [3, 'quota', 'quota', "Google Gemini's quota is used up"])
  t.answered()
  eq('§2 Google answers again: one "working again" notice, no banner', [sent.length, sent[3].type, sent[3].title, t.status()], [4, 'ai-restored', 'Google Gemini is working again', null])
  t.answered()
  eq('§2 a second answer sends nothing', sent.length, 4)
  t.failed({ kind: 'unavailable', outage: 'made-up-cause' })
  eq('§2 an unknown cause reads as access', [sent[4].cause, sent[4].title], ['access', 'Google Gemini refuses the app'])
  eq('§2 every cause has a title and a fix line', Object.keys(go.CAUSES).sort(), ['access', 'billing', 'key', 'quota'])
  ok('§2 no notice quotes a project number or a URL other than AI Studio billing',
    sent.every((n) => !/\d{6,}/.test(`${n.title} ${n.body}`) && !/https?:\/\//.test(`${n.title} ${n.body}`)))
}

// ------------------------------------------------------------------ §3 server.js, as source
let SRC = ''
try { SRC = hereRequire('./scripts/lib/server-source.js').serverSource() } catch { SRC = '' }
ok('§3 server.js reads', SRC.length > 0)
const between = (from, to) => {
  const a = SRC.indexOf(from)
  if (a < 0) return ''
  const b = SRC.indexOf(to, a + from.length)
  return b < 0 ? '' : SRC.slice(a, b)
}
const wiring = between('const geminiOutage = require("./lib/gemini-outage").createGeminiOutage({', 'let rateConGeminiUnavailableAt')
ok('§3 one outage tracker, built beside the rate-con extractor', wiring.length > 0)
ok('§3 its notice is stored, sent live and refreshes the dashboard',
  /insertDispatchNotification\.run\(notice\.type, notice\.title, notice\.body,/.test(wiring)
  && /emitDispatchNotice\(\{ type: notice\.type, title: notice\.title, body: notice\.body \}\)/.test(wiring)
  && /notifyChange\("dashboard"\)/.test(wiring))
ok('§3 the seam feeds the tracker',
  /onGeminiOutcome\(\(outcome\) => \(outcome\.ok \? geminiOutage\.answered\(\) : geminiOutage\.failed\(outcome\.err\)\)\)/.test(wiring))
ok('§3 server.js imports the seam', /const \{ geminiFailure, geminiAnswered, onGeminiOutcome \} = require\("\.\/lib\/gemini-errors"\);/.test(SRC))
const extractor = between('async function runRateConGemini(base64) {', '\n}\n')
ok('§3 the rate-con extractor reports an answer right after the !resp.ok throw, before the body is read',
  /throw geminiFailure\(resp\.status[^\n]*\n\t\t\t\}\n\t\t\tgeminiAnswered\(\);\n\t\t\tconst data = await resp\.json\(\);/.test(extractor))
ok('§3 the extractor no longer names a LlamaParse fallback', extractor.length > 0 && !/LlamaParse/.test(extractor))
for (const rel of ['lib/expense-ai.js', 'lib/receipt-ocr.js', 'lib/ratecon-stop-details-gemini.js']) {
  const s = read(...rel.split('/'))
  ok(`§3 ${rel} reports an answer right after its !resp.ok throw`,
    /require\("\.\/gemini-errors"\)/.test(s) && /geminiAnswered/.test(s.split('\n').find((l) => /require\("\.\/gemini-errors"\)/.test(l)) || '')
    && /throw geminiFailure\(resp\.status[^\n]*\n\t\t\t\}\n\t\t\tgeminiAnswered\(\);/.test(s))
}
const n8nRoute = between('app.post("/api/n8n/extract-pdf-via-gemini"', '\n});\n')
const dragRoute = between('app.post("/api/loads/ratecon/extract"', '\n});\n')
ok('§3 n8n\'s extract 503 names the cause (the failure email quotes this body)',
  /return res\.status\(503\)\.json\(\{ error: "pdf_extract_unavailable", cause: err\.outage \|\| "access" \}\);/.test(n8nRoute))
ok('§3 the drop\'s extract 503 names the cause',
  /return res\.status\(503\)\.json\(\{ error: "ratecon_extract_unavailable", cause: err\.outage \|\| "access" \}\);/.test(dragRoute))
ok('§3 with no key set, both still answer 503 without a cause (switched off)',
  /if \(!GEMINI_API_KEY\) return res\.status\(503\)\.json\(\{ error: "pdf_extract_unavailable" \}\);/.test(n8nRoute)
  && /if \(!GEMINI_API_KEY\) return res\.status\(503\)\.json\(\{ error: "ratecon_extract_unavailable" \}\);/.test(dragRoute))
const dashboard = between('app.get("/api/dashboard", requireRole("Super Admin", "Dispatcher"),', '\n});\n')
ok('§3 the dashboard (Super Admin and Dispatcher) serves the banner', /aiOutage: geminiOutage\.status\(\),/.test(dashboard))
const onlySa = (SRC.match(/const SUPER_ADMIN_ONLY_NOTICE_TYPES = Object\.freeze\((\[[^\]]*\])\)/) || [])[1] || ''
ok('§3 the notices reach Dispatchers too (not Super-Admin-only)', onlySa.length > 0 && !/ai-unavailable|ai-restored/.test(onlySa))
if (go) eq('§3 the server\'s notice types', [go.UNAVAILABLE_TYPE, go.RESTORED_TYPE], ['ai-unavailable', 'ai-restored'])

// ------------------------------------------------------------------ §4 the client
let view = null
try {
  view = exists('client', 'src', 'lib', 'aiOutageText.js')
    ? await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'lib', 'aiOutageText.js')).href)
    : null
} catch { view = null }
ok('§4 client/src/lib/aiOutageText.js exists and loads', !!view)
if (view) {
  eq('§4 the notice types match the server\'s', [view.AI_UNAVAILABLE_TYPE, view.AI_RESTORED_TYPE], ['ai-unavailable', 'ai-restored'])
  ok('§4 a billing 503: pay at AI Studio, enter by hand meanwhile',
    /billing needs a payment/.test(view.rateConUnavailableText('billing')) && /aistudio\.google\.com\/billing/.test(view.rateConUnavailableText('billing'))
    && /Enter this load manually for now\.$/.test(view.rateConUnavailableText('billing')))
  ok('§4 key, quota and access each get their own line',
    new Set(['billing', 'key', 'quota', 'access'].map(view.rateConUnavailableText)).size === 4)
  eq('§4 no cause (no key set) keeps the switched-off line', [undefined, '', 'made-up', '__proto__'].map(view.rateConUnavailableText),
    Array(4).fill('Rate-con reading is switched off on the server. Enter this load manually for now.'))
  const data = { aiOutage: { cause: 'billing', since: '2026-03-02T15:00:00.000Z', lastRefusedAt: '2026-03-02T16:00:00.000Z', title: 'Made-up title', body: 'Made-up body.' } }
  eq('§4 the banner for a Super Admin and a Dispatcher', ['Super Admin', 'Dispatcher'].map((r) => view.aiOutageOf(data, r)),
    Array(2).fill({ title: 'Made-up title', body: 'Made-up body.', since: '2026-03-02T15:00:00.000Z' }))
  eq('§4 no banner for any other role, or with nothing to show', [
    view.aiOutageOf(data, 'Driver'), view.aiOutageOf(data, 'Investor'), view.aiOutageOf(data, undefined),
    view.aiOutageOf({ aiOutage: null }, 'Super Admin'), view.aiOutageOf({}, 'Dispatcher'), view.aiOutageOf(null, 'Super Admin'),
    view.aiOutageOf({ aiOutage: { title: '', body: 'x' } }, 'Super Admin'),
  ], [null, null, null, null, null, null, null])
}

const CLIENT_DIR = path.join(HERE, 'client')
let Vue = null
let renderToString = null
let sfc = null
try {
  const clientRequire = createRequire(path.join(CLIENT_DIR, 'package.json'))
  Vue = clientRequire('vue')
  sfc = clientRequire('vue/compiler-sfc')
  renderToString = clientRequire('vue/server-renderer').renderToString
} catch { Vue = null }
// Rendered HTML to its visible text: comments dropped, tags as spaces. A scan, not a regex replace (the same walk as
// scripts/test-deleted-loads-view.mjs).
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
async function compileComponent(rel, overrides) {
  const file = path.join(ROOT, rel)
  if (!fs.existsSync(file)) throw new Error(`${rel} does not exist`)
  const { descriptor } = sfc.parse(fs.readFileSync(file, 'utf8'), { filename: path.basename(file) })
  let code = sfc.compileScript(descriptor, { id: path.basename(file), inlineTemplate: true }).content
  code = code.replace(/^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, names, q, spec) => {
    const binds = names.split(',').map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/\s+as\s+/, ': '))
    return `const { ${binds.join(', ')} } = __deps[${JSON.stringify(spec)}];`
  })
  code = code.replace(/^export default\s*/m, 'return ')
  if (/^\s*(import|export)\s/m.test(code)) throw new Error(`${rel}: an import this harness cannot map`)
  return new Function('__deps', code)({ vue: Vue, ...overrides })
}
const BANNER = 'client/src/components/dashboard/AiOutageBanner.vue'
if (Vue) {
  let Banner = null
  try { Banner = await compileComponent(BANNER, { '../../utils/datetime': { fmtAppInstant: (iso) => `[${iso}]` } }) } catch { Banner = null }
  ok(`§4 ${BANNER} exists and compiles`, !!Banner)
  if (Banner) {
    const shown = text(await renderToString(Vue.createSSRApp(Banner, { outage: { title: 'Made-up title', body: 'Made-up body.', since: '2026-03-02T15:00:00.000Z' } })))
    eq('§4 the banner shows the title, the body and since when', shown, 'Made-up title Made-up body. Since [2026-03-02T15:00:00.000Z]')
    const empty = await renderToString(Vue.createSSRApp(Banner, { outage: null }))
    eq('§4 no outage, nothing rendered', text(empty), '')
  }
} else {
  ok('§4 vue loads from client/node_modules', false)
}
const dash = read('client', 'src', 'views', 'DashboardView.vue')
ok('§4 the dashboard shows the banner first, from the server\'s aiOutage by role',
  /<div class="flex flex-col">\n {4}<AiOutageBanner v-if="aiOutage" :outage="aiOutage" \/>/.test(dash)
  && /const aiOutage = computed\(\(\) => aiOutageOf\(store\.data, auth\.user\?\.role\)\)/.test(dash))
const drop = read('client', 'src', 'components', 'shared', 'RateConDropzone.vue')
ok('§4 the drop zone\'s 503 line comes from the server\'s cause', /if \(status === 503\) return rateConUnavailableText\(err\?\.data\?\.cause\)/.test(drop))
const notes = read('client', 'src', 'views', 'NotificationsView.vue')
ok('§4 the notices have their own icons', /if \(type === AI_UNAVAILABLE_TYPE\) return/.test(notes) && /if \(type === AI_RESTORED_TYPE\) return/.test(notes))

// ------------------------------------------------------------------ §5 the recovery check
ok('§5 lib/gemini-outage.js exports createRecoveryCheck', !!go && typeof go.createRecoveryCheck === 'function')
if (go && typeof go.createRecoveryCheck === 'function' && ge && typeof ge.onGeminiOutcome === 'function') {
  const MIN = 60 * 1000
  const T0 = Date.parse('2026-03-02T15:00:00Z')
  // A tracker fed through the real seam, as server.js wires it, and a recovery check on a fake clock.
  const setup = (check) => {
    const s = { clock: T0, sent: [], calls: 0 }
    s.tracker = go.createGeminiOutage({ now: () => s.clock, notify: (n) => s.sent.push(n) })
    ge.onGeminiOutcome((o) => (o.ok ? s.tracker.answered() : s.tracker.failed(o.err)))
    s.rc = go.createRecoveryCheck({ outage: s.tracker, now: () => s.clock, check: () => { s.calls++; return check(s) } })
    return s
  }
  const answers = async () => { ge.geminiAnswered() }
  const refuses = async () => { throw ge.geminiFailure(403, BILLING_403) }
  const noNetwork = async () => { throw new Error('made-up network failure') }

  let s = setup(answers)
  await s.rc.tick()
  s.clock += 60 * MIN
  await s.rc.tick()
  eq('§5 Gemini working: no call, ever', s.calls, 0)

  s.tracker.failed(ge.geminiFailure(403, BILLING_403))
  s.clock += 15 * MIN - 1
  await s.rc.tick()
  eq('§5 within 15 minutes of a refusal: no call', s.calls, 0)
  s.clock += 1
  await s.rc.tick()
  eq('§5 a due check that answers: one call, no banner, exactly one "working again" notice',
    [s.calls, s.tracker.status(), s.sent.map((n) => n.type)], [1, null, ['ai-unavailable', 'ai-restored']])
  s.clock += 60 * MIN
  await s.rc.tick()
  eq('§5 after the recovery: no more calls', s.calls, 1)

  s = setup(refuses)
  s.tracker.failed(ge.geminiFailure(403, BILLING_403))
  const cadence = []
  let threw = false
  try {
    for (let m = 1; m < 6 * 60; m++) {
      s.clock = T0 + m * MIN
      const before = s.calls
      await s.rc.tick()
      if (s.calls > before) cadence.push(m)
    }
  } catch { threw = true }
  ok('§5 a refused check: tick resolves, no crash', !threw)
  eq('§5 a refused check: still down', s.tracker.status() && s.tracker.status().cause, 'billing')
  eq('§5 refused checks: one every 15 minutes, never sooner', cadence, Array.from({ length: 23 }, (_, i) => (i + 1) * 15))
  eq('§5 refused checks within 6 hours send no new notice', s.sent.map((n) => n.type), ['ai-unavailable'])

  s = setup(noNetwork)
  s.tracker.failed(ge.geminiFailure(403, BILLING_403))
  s.clock = T0 + 15 * MIN
  let state = ''
  threw = false
  try { state = await s.rc.tick() } catch { threw = true }
  ok('§5 a check that throws (no network): tick resolves', !threw && s.calls === 1)
  eq('§5 ...and Gemini stays down, with no notice', [s.tracker.status() && s.tracker.status().cause, s.sent.length], ['billing', 1])
  ok('§5 ...and tick says so', state === 'check-failed')
  s.clock = T0 + 29 * MIN
  await s.rc.tick()
  eq('§5 within 15 minutes of its own last check: no call', s.calls, 1)
  s.clock = T0 + 30 * MIN
  await s.rc.tick()
  eq('§5 15 minutes after its own last check: the next call', s.calls, 2)

  let release = null
  s = setup(() => new Promise((resolve) => { release = () => { ge.geminiAnswered(); resolve() } }))
  s.tracker.failed(ge.geminiFailure(403, BILLING_403))
  s.clock = T0 + 15 * MIN
  const first = s.rc.tick()
  s.clock = T0 + 45 * MIN
  const second = await s.rc.tick()
  eq('§5 while a check is in flight: no second call', [s.calls, second], [1, 'busy'])
  release()
  await first
  eq('§5 the slow check answers: no banner, one "working again" notice', [s.tracker.status(), s.sent.map((n) => n.type)], [null, ['ai-unavailable', 'ai-restored']])
  ge.onGeminiOutcome(null)
}

const call = between('async function geminiRecoveryCall() {', '\n}\n')
ok('§5 server.js: geminiRecoveryCall exists and returns early with no key', /^async function geminiRecoveryCall\(\) \{\n\tif \(!GEMINI_API_KEY\) return;\n/.test(call))
ok('§5 the call asks the one model setting, with the key in the x-goog-api-key header and no key= in its URL',
  /fetch\(`https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/\$\{encodeURIComponent\(GEMINI_OCR_MODEL\)\}:generateContent`, \{/.test(call)
  && /headers: \{ "Content-Type": "application\/json", "x-goog-api-key": GEMINI_API_KEY \}/.test(call)
  && call.length > 0 && !/key=/.test(call))
ok('§5 the call is tiny: no thinking, 16 output tokens, temperature 0, a 15 s abort',
  /generationConfig: \{ temperature: 0, maxOutputTokens: 16, thinkingConfig: \{ thinkingBudget: 0 \} \}/.test(call)
  && /setTimeout\(\(\) => controller\.abort\(\), 15000\)/.test(call) && /clearTimeout\(timer\)/.test(call))
ok('§5 not OK throws geminiFailure (the seam reports it); OK reports an answer',
  /if \(!resp\.ok\) \{\n[^\n]*\n\t\t\tthrow geminiFailure\(resp\.status, await resp\.text\(\)\.catch\(\(\) => ""\)\);\n\t\t\}\n\t\tgeminiAnswered\(\);\n/.test(call))
const logLines = call.match(/console\.\w+\([^\n]*/g) || []
ok('§5 one log line, and it never carries Google\'s answer or the key',
  logLines.length === 1 && logLines.every((l) => !/text\(|message|body|GEMINI_API_KEY/.test(l)))
ok('§5 the recovery check is wired to the tracker and the call',
  SRC.includes('const geminiRecovery = require("./lib/gemini-outage").createRecoveryCheck({ outage: geminiOutage, check: geminiRecoveryCall });'))
ok('§5 its timer asks startsJob() and ticks every 60 s',
  SRC.includes('if (startsJob("Gemini recovery check (only while Google refuses the key)")) setInterval(() => { geminiRecovery.tick().catch(() => {}); }, 60 * 1000);'))

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length) process.exit(1)
process.exit(0)
