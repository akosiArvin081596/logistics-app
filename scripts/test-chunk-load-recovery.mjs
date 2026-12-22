#!/usr/bin/env node
// § A page whose file can't be loaded (client/src/lib/chunkLoadRecovery.js): which errors count, at most one
//   full load per page in 30 seconds, then the notice; with no connection the notice at once and no load; and a
//   tripwire on the files that wire it in. The whole flow in a browser: scripts/e2e/stale-chunk-reload.mjs.
//   Exit 1 on any failure.
import fs from 'node:fs'
import { RELOAD_WINDOW_MS, claimReload, failedPage, isChunkLoadError, loadPage, noteChunkLoadError, recoverPage } from '../client/src/lib/chunkLoadRecovery.js'

let failures = 0
function ok(label, cond, detail = '') {
  if (!cond) failures++
  console.log(`${cond ? 'ok   ' : 'FAIL '} ${label}${!cond && detail ? ` (${detail})` : ''}`)
}
const eq = (label, got, want) => ok(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v) } }
}

// ---------------------------------------------------------------- which errors count
const file = 'https://app.example.test/assets/DriversDbView-abc12345.js'
for (const [who, message] of [
  ['Chrome', `Failed to fetch dynamically imported module: ${file}`],
  ['Firefox', `error loading dynamically imported module: ${file}`],
  ['Safari', 'Importing a module script failed.'],
  ['Vite, a stylesheet', 'Unable to preload CSS for /assets/DriversDbView-abc12345.css'],
]) ok(`${who}'s failed load counts`, isChunkLoadError(new TypeError(message)))
for (const [what, error] of [
  ['a failed API call', new TypeError('Failed to fetch')],
  ['a page\'s own bug', new TypeError("Cannot read properties of undefined (reading 'name')")],
  ['an error with no message', new Error('')],
  ['a thrown string', 'boom'],
  ['nothing', undefined],
]) ok(`${what} doesn't count`, !isChunkLoadError(error))
const unknownWording = new Error('module indisponible')
ok('an unknown wording doesn\'t count by itself', !isChunkLoadError(unknownWording))
noteChunkLoadError(unknownWording)
ok('...and counts once Vite reported that error', isChunkLoadError(unknownWording))
ok('...but not another error with the same words', !isChunkLoadError(new Error('module indisponible')))
noteChunkLoadError(undefined)
noteChunkLoadError('boom')
ok('a report with no error object is ignored', !isChunkLoadError('boom'))

// ---------------------------------------------------------------- once per page in 30 seconds
const T = 1_800_000_000_000
eq('the window is 30 seconds', RELOAD_WINDOW_MS, 30_000)
{
  const s = memoryStorage()
  eq('the first failure may load the page', claimReload('/drivers', T, s), true)
  eq('a second within 30 s may not', claimReload('/drivers', T + 29_999, s), false)
  eq('another page still may', claimReload('/invoices', T + 5_000, s), true)
  eq('...and the first still may not', claimReload('/drivers', T + 6_000, s), false)
  eq('after 30 s it may again', claimReload('/drivers', T + 30_000, s), true)
  eq('entries past the window are dropped', Object.keys(JSON.parse(Object.values(s.data)[0])).sort(), ['/drivers', '/invoices'])
  claimReload('/kpis', T + 90_000, s)
  eq('...all of them', Object.keys(JSON.parse(Object.values(s.data)[0])), ['/kpis'])
}
for (const bad of ['{not json', 'null', '7', '"x"']) {
  eq(`a stored value of ${bad} reads as no earlier load`, claimReload('/drivers', T, memoryStorage({ 'logisx.chunkReload.v1': bad })), true)
}
eq('a time in the future (the clock was moved back) doesn\'t block', claimReload('/drivers', T, memoryStorage({ 'logisx.chunkReload.v1': JSON.stringify({ '/drivers': T + 60_000 }) })), true)
eq('no storage: never a load', claimReload('/drivers', T, null), false)
eq('storage that refuses the write: never a load', claimReload('/drivers', T, { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }), false)

// ---------------------------------------------------------------- the load itself, and the notice
function fakeLocation(href) {
  const calls = []
  return { calls, href, reload: () => calls.push('reload'), assign: (to) => calls.push(`assign ${to}`) }
}
{
  const from = fakeLocation('https://app.example.test/dashboard')
  loadPage('/drivers?tab=1', from)
  eq('another page is opened by its address', from.calls, ['assign /drivers?tab=1'])
  const same = fakeLocation('https://app.example.test/track-fleet#made-up-key')
  loadPage('/track-fleet#made-up-key', same)
  eq('the address already shown is reloaded', same.calls, ['reload'])
}
{
  const s = memoryStorage()
  const loads = []
  const to = { path: '/track-fleet', fullPath: '/track-fleet?x=1#made-up-key' }
  const deps = (now) => ({ claim: (p) => claimReload(p, now, s), load: (p) => loads.push(p) })
  recoverPage(to, deps(T))
  eq('first failure: one full load of the whole address', [loads, failedPage.value], [[to.fullPath], ''])
  recoverPage(to, deps(T + 1_000))
  eq('second failure: the notice, no load', [loads.length, failedPage.value], [1, to.fullPath])
  ok('no query or # is ever stored', !/made-up-key|x=1/.test(JSON.stringify(s.data)))
}
{
  failedPage.value = ''
  const s = memoryStorage()
  const loads = []
  let offline = true
  const to = { path: '/drivers', fullPath: '/drivers?tab=1' }
  const deps = (now) => ({ claim: (p) => claimReload(p, now, s), load: (p) => loads.push(p), offline: () => offline })
  recoverPage(to, deps(T))
  eq('offline: the notice at once, no load', [loads, failedPage.value], [[], to.fullPath])
  eq('...and the page\'s one automatic load isn\'t used up', s.data, {})
  const from = fakeLocation('https://app.example.test/dashboard')
  eq('Reload while offline does nothing, and says so', [loadPage(failedPage.value, from, () => offline), from.calls], [false, []])
  const same = fakeLocation('https://app.example.test/drivers?tab=1')
  eq('...nor does it reload the address already shown', [loadPage(failedPage.value, same, () => offline), same.calls], [false, []])
  offline = false
  eq('back online, Reload opens the page asked for', [loadPage(failedPage.value, from, () => offline), from.calls], [true, ['assign /drivers?tab=1']])
  failedPage.value = ''
  recoverPage(to, deps(T + 1_000))
  eq('back online, a failure still gets its one automatic load', [loads, failedPage.value], [[to.fullPath], ''])
  recoverPage(to, deps(T + 2_000))
  eq('...and only one', [loads.length, failedPage.value], [1, to.fullPath])
}

// ---------------------------------------------------------------- the wiring
const read = (rel) => fs.readFileSync(new URL(`../client/src/${rel}`, import.meta.url), 'utf8')
const router = read('router/index.js')
const main = read('main.js')
ok('the router hands failed loads to recoverPage', /router\.onError\([\s\S]{0,300}isChunkLoadError\(error\)[\s\S]{0,200}recoverPage\(to\)/.test(router))
ok('...and ignores one the user has moved on from, or while a fresh page is loading', /to !== latest \|\| isLeavingPage\(\)/.test(router))
ok('main.js marks Vite\'s failed loads before the router starts', main.includes("'vite:preloadError'") && main.indexOf("'vite:preloadError'") < main.indexOf('app.use(router)'))
ok('...and leaves the error to its caller', !/preventDefault/.test(main))
ok('App.vue shows the notice', read('App.vue').includes('<ChunkLoadNotice />'))

console.log(failures ? `\n${failures} FAILED` : '\nall ok')
process.exit(failures ? 1 : 0)
