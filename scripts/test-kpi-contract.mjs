#!/usr/bin/env node
// Deterministic check on the admin KPI page's side of the GET /api/admin/kpis
// contract: client/src/lib/kpiView.js, and the fixture it is checked against.
//
// What it pins:
//   1. scripts/fixtures/kpi-response.sample.json has the §4 shape of the frozen
//      contract: every field, type and allowed value, every metric key in catalog
//      order, a display string beside every figure. The shape check is itself
//      checked: broken copies of the fixture must each be refused.
//   2. The fixture covers what the page must handle: every status, kind and
//      confidence, a series with a gap between months that have figures, an
//      estimate with its assumptions, a stale approval, and before/after rows
//      that are date_not_set, insufficient and ok.
//   3. kpiView.js maps every value the contract names to a label (nothing lands
//      on "Unknown"), never throws on any metric, passes the server's display
//      strings through untouched, plots a month with no figure as a GAP (never
//      as 0), groups each metric exactly once, and builds the settings PUT body
//      from the changed fields only.
//   4. The page's components work out no figure (no toFixed, toLocaleString or
//      Math on a KPI value), and the route and sidebar entry are Super Admin only.
//   5. MUTANTS of kpiView.js, each a plausible regression, must each fail §3.
//   6. The server's own answer has the same shape: lib/kpi-metrics.js
//      computeKpis() on small fake inputs, stored the way server.js
//      kpiStoreResult() stores it, then buildKpiResponse(), passes the §1 check,
//      with weekly figures off and on (R16).
//   R16: the weekly block's shape (Saturday-Friday weeks, only the last the week
//   to date, last week never the week to date, a withheld comparison says why),
//   weeklyView() passing the server's strings through and plotting a missing
//   week as a gap, and the approve dialog's weekly sentence.
//   R4: last week, the week before, kpi.weekly_since and each metric's previous
//   week and coversWeekly in the shape; the week rule and the weekly sentence on
//   weekly-mode metrics only (L4); "Approve weekly figures too" only where a
//   valid approval predates weekly figures (K30), and it only ever approves,
//   through the same set event as the switch; the week-to-date row (L3).
//
// The figures in the fixture are FAKE. No network, no server, no database, no Vue.
//
//   node scripts/test-kpi-contract.mjs      # exits 1 on any failure

import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { createRequire } from 'module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const CLIENT_SRC = path.join(ROOT, 'client', 'src')
const LIB_PATH = path.join(CLIENT_SRC, 'lib', 'kpiView.js')
const LIB_SRC = fs.readFileSync(LIB_PATH, 'utf8')
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'kpi-response.sample.json'), 'utf8'))

let pass = 0
let fail = 0
function report(results) {
  for (const r of results) {
    if (r.ok) pass++
    else {
      fail++
      console.error(`FAIL  ${r.name}${r.detail ? `\n        ${r.detail}` : ''}`)
    }
  }
}
function collector() {
  const results = []
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: ok ? '' : detail })
  const same = (name, actual, expected) => {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    check(name, a === e, `expected ${e}\n        actual   ${a}`)
  }
  return { results, check, same }
}
const clone = (v) => JSON.parse(JSON.stringify(v))

// ══ 1. The §4 shape ═══════════════════════════════════════════════════════════
const METRIC_KEYS = [
  'freight_tons_stated', 'freight_tons_estimated', 'loads_delivered', 'revenue', 'miles_driven', 'on_time_rate',
  'fleet_trucks', 'active_units', 'fuel_mpg', 'fuel_savings', 'co2_tonnes', 'ai_tasks', 'ai_hours_saved', 'automated_tasks',
  'dispatch_calls', 'truck_utilization', 'paid_mile_share',
  'loaded_miles', 'paid_miles', 'deadhead_miles', 'unloaded_miles',
]
const ENUM = {
  kind: ['real', 'estimate', 'proxy', 'not_tracked'],
  unit: ['count', 'usd', 'lb_tons', 'miles', 'pct', 'trucks', 'units', 'mpg', 'gallons', 't_co2', 'hours'],
  status: ['ok', 'partial', 'missing', 'not_tracked'],
  confidence: ['high', 'medium', 'low', 'none'],
  comparisonKind: ['mom', 'yoy', 't3m_yoy'],
  comparisonStatus: ['ok', 'missing'],
  event: ['ai_dispatch', 'dedicated'],
  precision: ['month', 'day'],
  beforeAfterStatus: ['ok', 'date_not_set', 'missing', 'insufficient'],
  runKind: ['nightly', 'manual', 'boot'],
  runStatus: ['ok', 'partial', 'failed', 'running'],
  digestStatus: ['pending', 'claimed', 'sent', 'failed', 'no_recipient'],
}
const METRIC_FIELDS = [
  'key', 'label', 'unit', 'kind', 'group', 'status', 'missingReason', 'definition', 'definitionVersion',
  'assumptions', 'source', 'warnings', 'value', 'display', 'current', 'totals', 'series', 'comparisons',
  'beforeAfter', 'coverage', 'confidence', 'breakdown', 'computedDay', 'approval',
]

const isStr = (v) => typeof v === 'string'
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isNumOrNull = (v) => v === null || isNum(v)
const isBool = (v) => typeof v === 'boolean'
const isYmd = (v) => isStr(v) && /^\d{4}-\d{2}-\d{2}$/.test(v)
const isYm = (v) => isStr(v) && /^\d{4}-(0[1-9]|1[0-2])$/.test(v)
const isIso = (v) => isStr(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && Number.isFinite(Date.parse(v))
const nextMonth = (ym) => {
  const [y, m] = ym.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

// R16: a metric's weekly block. A weekly one holds consecutive Saturday-to-Friday
// weeks, oldest first, only the last of them the week to date; last week is its
// last complete row and its comparison is never the week to date's. A
// monthly-only or not-tracked one holds its reason and no weeks.
const WEEK_ROW_FIELDS = ['weekStart', 'weekEnd', 'to', 'label', 'value', 'display', 'coverage', 'partial']
const dayPlus = (d, n) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n, 12)).toISOString().slice(0, 10)
function weeklyErrors(w, where, need, exactKeys, figure, top) {
  const mode = w && typeof w === 'object' ? w.mode : undefined
  need(['weekly', 'monthly_only', 'not_tracked'].includes(mode), `${where}.mode`, `"${mode}" not allowed`)
  if (mode !== 'weekly') {
    if (exactKeys(w, ['mode', 'weekRule', 'reason'], where)) need(isStr(w.weekRule) && isStr(w.reason) && w.reason.length > 0, where, 'a block with no weeks must say why')
    return
  }
  if (!exactKeys(w, ['mode', 'weekRule', 'series', 'current', 'previous', 'toDate', 'comparison'], where)) return
  need(isStr(w.weekRule) && w.weekRule.length > 0, `${where}.weekRule`, 'not a sentence')
  const row = (x, at) => {
    if (!exactKeys(x, WEEK_ROW_FIELDS, at)) return false
    figure(x, at)
    need(isYmd(x.weekStart) && new Date(`${x.weekStart}T12:00:00Z`).getUTCDay() === 6, `${at}.weekStart`, 'not a Saturday')
    need(isYmd(x.weekEnd) && x.weekEnd === dayPlus(x.weekStart, 6), `${at}.weekEnd`, 'not the Friday after weekStart')
    need(isYmd(x.to) && x.to >= x.weekStart && x.to <= x.weekEnd, `${at}.to`, 'not inside its week')
    need(isStr(x.label) && x.label.length > 0 && isNumOrNull(x.coverage) && isBool(x.partial), at, 'label/coverage/partial')
    need(x.partial || x.to === x.weekEnd, at, 'a complete week runs to its Friday')
    return true
  }
  need(Array.isArray(w.series), `${where}.series`, 'not an array')
  const series = Array.isArray(w.series) ? w.series : []
  series.forEach((x, i) => {
    if (!row(x, `${where}.series[${i}]`)) return
    if (i > 0) need(x.weekStart === dayPlus(series[i - 1].weekStart, 7), `${where}.series[${i}]`, 'weeks not consecutive and ascending')
    if (i < series.length - 1) need(x.partial === false, `${where}.series[${i}]`, 'only the last week may be the week to date')
  })
  const complete = series.filter((x) => x && x.partial === false)
  if (w.current !== null && row(w.current, `${where}.current`)) {
    need(w.current.partial === false && JSON.stringify(w.current) === JSON.stringify(complete[complete.length - 1]), `${where}.current`, 'not the last complete week')
  }
  if (w.toDate !== null && row(w.toDate, `${where}.toDate`)) {
    need(w.toDate.partial === true && JSON.stringify(w.toDate) === JSON.stringify(series[series.length - 1]), `${where}.toDate`, 'not the series\' week to date')
  }
  // R4: last week is the answer's last week, and previous the stored week just before it.
  const lastWeek = top && typeof top === 'object' ? top.lastWeek : null
  const weekBefore = top && typeof top === 'object' ? top.weekBefore : null
  if (w.current !== null) need(!!lastWeek && w.current.weekStart === lastWeek.weekStart, `${where}.current`, 'not the answer\'s last week')
  if (w.previous !== null && row(w.previous, `${where}.previous`)) {
    need(w.previous.partial === false && !!weekBefore && w.previous.weekStart === weekBefore.weekStart, `${where}.previous`, 'not the answer\'s week before, complete')
    need(series.some((x) => JSON.stringify(x) === JSON.stringify(w.previous)), `${where}.previous`, 'not one of the stored weeks')
  }
  if (w.comparison !== null && exactKeys(w.comparison, ['kind', 'label', 'display', 'status', 'note'], `${where}.comparison`)) {
    const c = w.comparison
    need(c.kind === 'wow' && isStr(c.label) && isStr(c.display) && c.display.length > 0, `${where}.comparison`, 'kind/label/display')
    need(['ok', 'missing', 'withheld'].includes(c.status), `${where}.comparison.status`, `"${c.status}" not allowed`)
    need(isStr(c.note) && (c.status === 'withheld') === (c.note.length > 0), `${where}.comparison.note`, 'a withheld comparison, and only one, says why')
    need(w.current !== null, `${where}.comparison`, 'a comparison with no last week')
  }
}

// Every problem with `r` as a list of sentences; [] when it has the §4 shape.
function shapeErrors(r) {
  const errors = []
  const need = (ok, where, what) => { if (!ok) errors.push(`${where}: ${what}`) }
  const exactKeys = (obj, keys, where) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { errors.push(`${where}: not an object`); return false }
    for (const k of keys) need(Object.prototype.hasOwnProperty.call(obj, k), where, `missing "${k}"`)
    for (const k of Object.keys(obj)) need(keys.includes(k), where, `unexpected field "${k}"`)
    return true
  }
  const figure = (obj, where) => {
    need(isNumOrNull(obj.value), where, 'value is not a number or null')
    need(isStr(obj.display) && obj.display.length > 0, where, 'display is not a non-empty string')
  }

  // R16: `weekly` (top level and per metric) is there only while KPI_WEEKLY_ENABLED is on.
  const hasWeekly = !!r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'weekly')
  if (!exactKeys(r, ['asOfDay', 'timeZone', 'generatedAt', 'job', 'settings', 'metrics', ...(hasWeekly ? ['weekly'] : [])], 'response')) return errors
  if (hasWeekly && exactKeys(r.weekly, ['weekRule', 'approvalNote', 'since', 'lastWeek', 'weekBefore'], 'weekly')) {
    need(isStr(r.weekly.weekRule) && r.weekly.weekRule.length > 0 && isStr(r.weekly.approvalNote) && r.weekly.approvalNote.length > 0, 'weekly', 'weekRule/approvalNote not sentences')
    // R4: when weekly figures began, and the two complete weeks the Monday email compares.
    need(r.weekly.since === null || isIso(r.weekly.since), 'weekly.since', 'not an ISO instant or null')
    const week = (x, at) => {
      if (!exactKeys(x, ['weekStart', 'weekEnd', 'label', 'shortLabel'], at)) return
      need(isYmd(x.weekStart) && new Date(`${x.weekStart}T12:00:00Z`).getUTCDay() === 6 && x.weekEnd === dayPlus(x.weekStart, 6), at, 'not a Saturday-to-Friday week')
      need(isStr(x.label) && x.label.length > 0 && isStr(x.shortLabel) && x.shortLabel.length > 0, at, 'label/shortLabel not strings')
    }
    if (r.weekly.lastWeek !== null) week(r.weekly.lastWeek, 'weekly.lastWeek')
    if (r.weekly.weekBefore !== null) {
      week(r.weekly.weekBefore, 'weekly.weekBefore')
      need(!!r.weekly.lastWeek && r.weekly.weekBefore.weekStart === dayPlus(r.weekly.lastWeek.weekStart, -7), 'weekly.weekBefore', 'not the week just before last week')
    }
  }
  need(isYmd(r.asOfDay), 'asOfDay', 'not YYYY-MM-DD')
  need(isStr(r.timeZone) && r.timeZone.length > 0, 'timeZone', 'not a string')
  need(isIso(r.generatedAt), 'generatedAt', 'not an ISO instant')

  const job = r.job
  if (exactKeys(job, ['enabled', 'snapshotSchedule', 'digestSchedule', 'lastRun', 'nextSnapshotAt', 'nextDigestAt', 'preview', 'lastDigest'], 'job')) {
    if (exactKeys(job.enabled, ['snapshot', 'digest'], 'job.enabled')) {
      need(isBool(job.enabled.snapshot) && isBool(job.enabled.digest), 'job.enabled', 'not booleans')
    }
    need(isStr(job.snapshotSchedule) && isStr(job.digestSchedule), 'job', 'schedules are not strings')
    if (job.lastRun !== null && exactKeys(job.lastRun, ['id', 'kind', 'status', 'startedAt', 'finishedAt', 'durationMs', 'errors'], 'job.lastRun')) {
      const run = job.lastRun
      need(ENUM.runKind.includes(run.kind), 'job.lastRun.kind', `"${run.kind}" not allowed`)
      need(ENUM.runStatus.includes(run.status), 'job.lastRun.status', `"${run.status}" not allowed`)
      need(isIso(run.startedAt), 'job.lastRun.startedAt', 'not an ISO instant')
      need(run.finishedAt === null || isIso(run.finishedAt), 'job.lastRun.finishedAt', 'not an ISO instant or null')
      need(isNumOrNull(run.durationMs), 'job.lastRun.durationMs', 'not a number or null')
      need(Array.isArray(run.errors), 'job.lastRun.errors', 'not an array')
      for (const [i, e] of (Array.isArray(run.errors) ? run.errors : []).entries()) {
        if (exactKeys(e, ['metric', 'code'], `job.lastRun.errors[${i}]`)) need(isStr(e.metric) && isStr(e.code), `job.lastRun.errors[${i}]`, 'not strings')
      }
    }
    need(job.nextSnapshotAt === null || isIso(job.nextSnapshotAt), 'job.nextSnapshotAt', 'not an ISO instant or null')
    need(job.nextDigestAt === null || isIso(job.nextDigestAt), 'job.nextDigestAt', 'not an ISO instant or null')
    if (exactKeys(job.preview, ['status', 'at'], 'job.preview')) {
      need(ENUM.digestStatus.includes(job.preview.status), 'job.preview.status', `"${job.preview.status}" not allowed`)
      need(job.preview.at === null || isIso(job.preview.at), 'job.preview.at', 'not an ISO instant or null')
    }
    if (job.lastDigest !== null && exactKeys(job.lastDigest, ['slotKey', 'status', 'at'], 'job.lastDigest')) {
      need(isStr(job.lastDigest.slotKey) && isStr(job.lastDigest.status), 'job.lastDigest', 'not strings')
      need(job.lastDigest.at === null || isIso(job.lastDigest.at), 'job.lastDigest.at', 'not an ISO instant or null')
    }
  }

  const s = r.settings
  if (exactKeys(s, ['aiDispatchStart', 'dedicatedStart', 'baselineMpg', 'recipients', 'defaultRecipientConfigured'], 'settings')) {
    if (exactKeys(s.aiDispatchStart, ['value', 'source', 'evidence'], 'settings.aiDispatchStart')) {
      need(s.aiDispatchStart.value === null || isYmd(s.aiDispatchStart.value), 'settings.aiDispatchStart.value', 'not YYYY-MM-DD or null')
      need(['derived', 'admin'].includes(s.aiDispatchStart.source), 'settings.aiDispatchStart.source', 'not derived/admin')
      need(isStr(s.aiDispatchStart.evidence), 'settings.aiDispatchStart.evidence', 'not a string')
    }
    if (exactKeys(s.dedicatedStart, ['value', 'source', 'precision'], 'settings.dedicatedStart')) {
      const d = s.dedicatedStart
      need(d.value === null || isYmd(d.value) || isYm(d.value), 'settings.dedicatedStart.value', 'not YYYY-MM, YYYY-MM-DD or null')
      need(d.precision === (d.value === null ? null : (isYm(d.value) ? 'month' : 'day')), 'settings.dedicatedStart.precision', 'does not match the value (month / day / null)')
      need(d.source === null || d.source === 'admin', 'settings.dedicatedStart.source', 'not admin/null')
    }
    need(s.baselineMpg === null || (isNum(s.baselineMpg) && s.baselineMpg >= 3 && s.baselineMpg <= 15), 'settings.baselineMpg', 'not 3-15 or null')
    need(Array.isArray(s.recipients) && s.recipients.length <= 10 && s.recipients.every(isStr), 'settings.recipients', 'not up to 10 strings')
    need(isBool(s.defaultRecipientConfigured), 'settings.defaultRecipientConfigured', 'not a boolean')
  }

  need(Array.isArray(r.metrics), 'metrics', 'not an array')
  const asOfMonth = isYmd(r.asOfDay) ? r.asOfDay.slice(0, 7) : ''
  for (const m of Array.isArray(r.metrics) ? r.metrics : []) {
    const at = `metrics.${m?.key ?? '?'}`
    const metricWeekly = !!m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, 'weekly')
    need(!metricWeekly || hasWeekly, at, 'a weekly block without the answer\'s weekly rule')
    if (!exactKeys(m, metricWeekly ? [...METRIC_FIELDS, 'weekly'] : METRIC_FIELDS, at)) continue
    if (metricWeekly) weeklyErrors(m.weekly, `${at}.weekly`, need, exactKeys, figure, r.weekly)
    need(isStr(m.key) && isStr(m.label) && isStr(m.group) && isStr(m.definition), at, 'key/label/group/definition not strings')
    need(ENUM.kind.includes(m.kind), `${at}.kind`, `"${m.kind}" not allowed`)
    need(ENUM.unit.includes(m.unit), `${at}.unit`, `"${m.unit}" not allowed`)
    need(ENUM.status.includes(m.status), `${at}.status`, `"${m.status}" not allowed`)
    need(ENUM.confidence.includes(m.confidence), `${at}.confidence`, `"${m.confidence}" not allowed`)
    need(Number.isInteger(m.definitionVersion) && m.definitionVersion >= 1, `${at}.definitionVersion`, 'not a positive integer')
    need(m.missingReason === null || isStr(m.missingReason), `${at}.missingReason`, 'not a string or null')
    if (m.status === 'missing' || m.status === 'not_tracked') {
      need(isStr(m.missingReason) && m.missingReason.length > 0, `${at}.missingReason`, 'a missing metric must say why')
      need(m.confidence === 'none', `${at}.confidence`, 'a missing metric has confidence none')
      need(m.value === null, `${at}.value`, 'a missing metric has no value (never 0)')
    }
    need(Array.isArray(m.assumptions) && m.assumptions.every(isStr), `${at}.assumptions`, 'not strings')
    need(Array.isArray(m.warnings) && m.warnings.every(isStr), `${at}.warnings`, 'not strings')
    if (m.source !== null && exactKeys(m.source, ['label', 'url'], `${at}.source`)) {
      need(isStr(m.source.label) && isStr(m.source.url) && /^https:\/\//.test(m.source.url), `${at}.source`, 'label/url not strings or url not https')
    }
    figure(m, at)
    if (exactKeys(m.current, ['from', 'to', 'value', 'display', 'label'], `${at}.current`)) {
      figure(m.current, `${at}.current`)
      need(isYmd(m.current.from) && isYmd(m.current.to), `${at}.current`, 'from/to not YYYY-MM-DD')
      need(isStr(m.current.label), `${at}.current.label`, 'not a string')
      need(m.value === m.current.value && m.display === m.current.display, at, 'value/display differ from current.value/current.display')
    }
    need(Array.isArray(m.totals), `${at}.totals`, 'not an array')
    for (const [i, t] of (Array.isArray(m.totals) ? m.totals : []).entries()) {
      if (exactKeys(t, ['label', 'from', 'to', 'value', 'display'], `${at}.totals[${i}]`)) {
        figure(t, `${at}.totals[${i}]`)
        need(isStr(t.label) && isYmd(t.from) && isYmd(t.to), `${at}.totals[${i}]`, 'label/from/to')
      }
    }
    need(Array.isArray(m.series), `${at}.series`, 'not an array')
    const series = Array.isArray(m.series) ? m.series : []
    for (const [i, p] of series.entries()) {
      if (exactKeys(p, ['period', 'value', 'display', 'coverage'], `${at}.series[${i}]`)) {
        figure(p, `${at}.series[${i}]`)
        need(isYm(p.period), `${at}.series[${i}].period`, 'not YYYY-MM')
        need(isNumOrNull(p.coverage), `${at}.series[${i}].coverage`, 'not a number or null')
        if (i > 0) need(p.period === nextMonth(series[i - 1].period), `${at}.series[${i}]`, 'months not consecutive and ascending')
      }
    }
    if (series.length) {
      need(series[0].period === '2025-04', `${at}.series`, 'does not start at 2025-04')
      need(series[series.length - 1].period === asOfMonth, `${at}.series`, 'does not end at the as-of month')
    }
    need(Array.isArray(m.comparisons), `${at}.comparisons`, 'not an array')
    for (const [i, c] of (Array.isArray(m.comparisons) ? m.comparisons : []).entries()) {
      const w = `${at}.comparisons[${i}]`
      if (!exactKeys(c, ['kind', 'label', 'basePeriod', 'value', 'baseValue', 'deltaPct', 'display', 'status'], w)) continue
      figure(c, w)
      need(ENUM.comparisonKind.includes(c.kind), `${w}.kind`, `"${c.kind}" not allowed`)
      need(ENUM.comparisonStatus.includes(c.status), `${w}.status`, `"${c.status}" not allowed`)
      need(isStr(c.label) && isStr(c.basePeriod), w, 'label/basePeriod not strings')
      need(isNumOrNull(c.baseValue) && isNumOrNull(c.deltaPct), w, 'baseValue/deltaPct not numbers or null')
      if (c.status === 'missing') need(c.deltaPct === null, w, 'a missing comparison has no deltaPct')
    }
    need(Array.isArray(m.beforeAfter), `${at}.beforeAfter`, 'not an array')
    for (const [i, b] of (Array.isArray(m.beforeAfter) ? m.beforeAfter : []).entries()) {
      const w = `${at}.beforeAfter[${i}]`
      // R10: a whole-month entry (paid-mile share) carries its precision, its
      // months per side and the contract-month and month-to-date rows.
      const whole = b && typeof b === 'object' && Object.prototype.hasOwnProperty.call(b, 'precision')
      const keys = whole
        ? ['event', 'date', 'precision', 'status', 'before', 'after', 'contractMonth', 'monthToDate', 'deltaPct', 'display', 'note']
        : ['event', 'date', 'status', 'before', 'after', 'deltaPct', 'display', 'note']
      if (!exactKeys(b, keys, w)) continue
      need(ENUM.event.includes(b.event), `${w}.event`, `"${b.event}" not allowed`)
      need(ENUM.beforeAfterStatus.includes(b.status), `${w}.status`, `"${b.status}" not allowed`)
      if (whole) {
        need(ENUM.precision.includes(b.precision), `${w}.precision`, `"${b.precision}" not allowed`)
        need(b.precision === 'month' ? isYm(b.date) : isYmd(b.date), `${w}.date`, 'not the precision\'s shape (YYYY-MM for a month, YYYY-MM-DD for a day)')
        const period = (p, where) => {
          if (!exactKeys(p, ['label', 'from', 'to', 'value', 'display', 'n', 'coverage', 'loadedLegOnly', 'nothingOnFile'], where)) return
          figure(p, where)
          need(isStr(p.label) && p.label.length > 0 && isYmd(p.from) && isYmd(p.to), where, 'label/from/to')
          need([p.n, p.loadedLegOnly, p.nothingOnFile].every((x) => Number.isInteger(x) && x >= 0), where, 'counts not counts')
          if (exactKeys(p.coverage, ['num', 'den'], `${where}.coverage`)) need(Number.isInteger(p.coverage.num) && Number.isInteger(p.coverage.den), `${where}.coverage`, 'not counts')
        }
        need(Array.isArray(b.contractMonth), `${w}.contractMonth`, 'not an array')
        for (const [j, p] of (Array.isArray(b.contractMonth) ? b.contractMonth : []).entries()) period(p, `${w}.contractMonth[${j}]`)
        if (b.monthToDate !== null) period(b.monthToDate, `${w}.monthToDate`)
      } else {
        need(b.date === null || isYmd(b.date), `${w}.date`, 'not YYYY-MM-DD or null')
      }
      if (b.status === 'date_not_set') need(b.date === null, w, 'date_not_set carries a date')
      for (const side of ['before', 'after']) {
        if (whole && b[side] !== null) {
          const sw = `${w}.${side}`
          if (exactKeys(b[side], ['value', 'n', 'display', 'months', 'label', 'dropped', 'coverage', 'loadedLegOnly', 'nothingOnFile'], sw)) {
            figure(b[side], sw)
            need(Array.isArray(b[side].months) && b[side].months.every(isYm) && Array.isArray(b[side].dropped) && b[side].dropped.every(isYm), sw, 'months/dropped not YYYY-MM lists')
            need(isStr(b[side].label) && [b[side].n, b[side].loadedLegOnly, b[side].nothingOnFile].every((x) => Number.isInteger(x) && x >= 0), sw, 'label/counts')
            if (exactKeys(b[side].coverage, ['num', 'den'], `${sw}.coverage`)) need(Number.isInteger(b[side].coverage.num) && Number.isInteger(b[side].coverage.den), `${sw}.coverage`, 'not counts')
          }
          continue
        }
        if (b[side] !== null && exactKeys(b[side], ['value', 'n', 'display'], `${w}.${side}`)) {
          figure(b[side], `${w}.${side}`)
          need(Number.isInteger(b[side].n) && b[side].n >= 0, `${w}.${side}.n`, 'not a count')
        }
      }
      need(isNumOrNull(b.deltaPct) && isStr(b.display) && isStr(b.note), w, 'deltaPct/display/note')
    }
    if (exactKeys(m.coverage, ['num', 'den', 'ratio', 'what', 'from', 'to'], `${at}.coverage`)) {
      const c = m.coverage
      need(Number.isInteger(c.num) && Number.isInteger(c.den) && c.num >= 0 && c.den >= 0, `${at}.coverage`, 'num/den not counts')
      need(isNumOrNull(c.ratio) && isStr(c.what), `${at}.coverage`, 'ratio/what')
      need((c.from === null || isYmd(c.from)) && (c.to === null || isYmd(c.to)), `${at}.coverage`, 'from/to not YYYY-MM-DD or null')
    }
    need(m.breakdown === null || Array.isArray(m.breakdown), `${at}.breakdown`, 'not an array or null')
    for (const [i, b] of (Array.isArray(m.breakdown) ? m.breakdown : []).entries()) {
      if (exactKeys(b, ['label', 'value', 'display'], `${at}.breakdown[${i}]`)) {
        figure(b, `${at}.breakdown[${i}]`)
        need(isStr(b.label), `${at}.breakdown[${i}].label`, 'not a string')
      }
    }
    need(m.computedDay === null || isYmd(m.computedDay), `${at}.computedDay`, 'not YYYY-MM-DD or null')
    if (exactKeys(m.approval, ['approved', 'by', 'at', 'stale', ...(hasWeekly ? ['coversWeekly'] : [])], `${at}.approval`)) {
      const a = m.approval
      need(isBool(a.approved) && isBool(a.stale), `${at}.approval`, 'approved/stale not booleans')
      need((a.by === null || isStr(a.by)) && (a.at === null || isIso(a.at)), `${at}.approval`, 'by/at')
      need(!(a.stale && a.approved), `${at}.approval`, 'a stale approval reads as approved')
      // R4 (K29): only a valid approval can cover the weekly figures.
      if (hasWeekly) need(isBool(a.coversWeekly) && !(a.coversWeekly && !a.approved), `${at}.approval.coversWeekly`, 'not a boolean, or covers weekly figures without an approval')
    }
  }
  return errors
}

{
  const { results, check, same } = collector()
  const errors = shapeErrors(FIXTURE)
  check('§4 fixture has the contract shape', errors.length === 0, errors.slice(0, 8).join('\n        '))
  same('§1 every metric key once, in catalog order', FIXTURE.metrics.map((m) => m.key), METRIC_KEYS)

  // The shape check must refuse each of these broken copies.
  const broken = [
    ['a figure with no display', (r) => { r.metrics[0].display = '' }],
    ['a series value sent as text', (r) => { r.metrics[2].series[0].value = 'n/a' }],
    ['a kind the contract does not name', (r) => { r.metrics[0].kind = 'guess' }],
    ['a missing comparison with a delta', (r) => { r.metrics[0].comparisons[1].deltaPct = 0.1 }],
    ['a stale approval that reads approved', (r) => { r.metrics[1].approval.approved = true }],
    ['a field outside the contract', (r) => { r.metrics[3].driverName = 'Zed Sentinel' }],
    ['date_not_set carrying a date', (r) => { r.metrics[15].beforeAfter[1].date = '2026-06-01' }],
    ['value differing from current.value', (r) => { r.metrics[3].value = 1 }],
    ['months out of order', (r) => { const s = r.metrics[2].series; [s[3], s[4]] = [s[4], s[3]] }],
    ['a missing metric shown as 0', (r) => { r.metrics[9].value = 0; r.metrics[9].current.value = 0 }],
    ['a run status the contract does not name', (r) => { r.job.lastRun.status = 'done' }],
    ['eleven recipients', (r) => { r.settings.recipients = Array.from({ length: 11 }, (_, i) => `r${i}@example.test`) }],
    ['a contract start whose precision does not match its value', (r) => { r.settings.dedicatedStart = { value: '2026-09', source: 'admin', precision: 'day' } }],
    ['a whole-month side listing a day as a month', (r) => { r.metrics[16].beforeAfter[0].before.months = ['2026-04-01'] }],
    ['a whole-month entry without its contract-month rows', (r) => { delete r.metrics[16].beforeAfter[0].contractMonth }],
    // R16
    ['a weekly row starting on a Monday', (r) => { r.metrics[2].weekly.series[0].weekStart = '2026-07-06' }],
    ['a week to date before the last week', (r) => { const s = r.metrics[2].weekly.series; [s[12], s[13]] = [s[13], s[12]] }],
    ['last week taken from the week to date', (r) => { r.metrics[2].weekly.current = clone(r.metrics[2].weekly.toDate) }],
    ['a withheld comparison without its note', (r) => { r.metrics[3].weekly.comparison.note = '' }],
    ['a monthly-only metric with a series', (r) => { r.metrics[8].weekly.series = [] }],
    ['a weekly block with no week rule on the answer', (r) => { delete r.weekly }],
    ['a weekly figure sent as text', (r) => { r.metrics[2].weekly.series[4].value = '12' }],
    // R4
    ['a previous week that is the week to date', (r) => { r.metrics[2].weekly.previous = clone(r.metrics[2].weekly.toDate) }],
    ['a previous week two weeks back', (r) => { r.metrics[2].weekly.previous = clone(r.metrics[2].weekly.series[10]) }],
    ['a weekly block without its previous week', (r) => { delete r.metrics[3].weekly.previous }],
    ['last week starting on a Sunday', (r) => { r.weekly.lastWeek.weekStart = '2026-09-27' }],
    ['the week before not the week before last week', (r) => { r.weekly.weekBefore = { weekStart: '2026-09-12', weekEnd: '2026-09-18', label: 'Sep 12-18, 2026', shortLabel: 'Sep 12-18' } }],
    ['a weekly answer without when weekly figures began', (r) => { delete r.weekly.since }],
    ['a weekly answer without its short label', (r) => { delete r.weekly.lastWeek.shortLabel }],
    ['weekly figures covered without an approval', (r) => { r.metrics[6].approval.coversWeekly = true }],
    ['an approval that does not say whether it covers weekly figures', (r) => { delete r.metrics[0].approval.coversWeekly }],
    ['a metric\'s last week other than the answer\'s', (r) => { r.weekly.lastWeek = { weekStart: '2026-09-19', weekEnd: '2026-09-25', label: 'Sep 19-25, 2026', shortLabel: 'Sep 19-25' }; r.weekly.weekBefore = null }],
  ]
  for (const [name, breakIt] of broken) {
    const copy = clone(FIXTURE)
    breakIt(copy)
    check(`shape check refuses: ${name}`, shapeErrors(copy).length > 0, 'the broken copy passed')
  }
  report(results)
}

// ══ 6. The server's own answer ════════════════════════════════════════════════
{
  const { results, check } = collector()
  const require = createRequire(import.meta.url)
  const M = require('../lib/kpi-metrics.js')
  const day = '2026-10-09'
  const loads = []
  const add = (d, status, extra) => loads.push({ loadId: `T-${loads.length + 1}`, status, day: d, contractIdBlank: loads.length % 2 === 0, driverKey: `zed sentinel ${loads.length % 3}`, truckKey: 'zed-1', detailsText: 'Weight: 40,000 lbs', revenue: 2500, ...extra })
  for (const d of ['2025-09-04', '2025-09-18', '2025-10-02', '2026-04-14', '2026-05-12', '2026-06-09', '2026-07-07', '2026-08-04', '2026-09-01', '2026-09-15', '2026-10-06']) add(d, 'Delivered')
  add('2026-09-20', 'In Transit', { revenue: 0 })
  const eldDaily = []
  for (let i = 1; i <= 30; i++) eldDaily.push({ day: `2026-09-${String(i).padStart(2, '0')}`, truckId: 'zed-1', miles: i % 7 === 0 ? 0 : 350 })
  const inputs = {
    asOfDay: day,
    settings: { aiDispatchStart: null, dedicatedStart: null, baselineMpg: null },
    loads, ratecon: [], eldDaily,
    trucks: [{ id: 'zed-1', status: 'Active', createdDay: '2026-04-15', inServiceDay: null, retiredDay: null, hasEld: true }],
    fleetHistory: [],
    fuelReceipts: [{ day: '2026-09-10', amount: 500, gallons: 100, status: 'Approved' }, { day: '2026-09-20', amount: 520, gallons: 104, status: '' }],
    arrivals: [{ loadId: 'T-10', appointmentText: '09/15/2026 14:00', destLng: -95.3, eldArriveMs: Date.parse('2026-09-15T18:00:00Z'), receiverEvents: [], deliveredDay: '2026-09-15' }],
    loadMiles: [], activity: { aiReceipts: ['2026-09-10'], aiExpenseInsights: [], geofenceStatuses: ['2026-09-15'], invoiceAutogenRuns: [] },
  }
  const out = M.computeKpis(inputs)
  const computedAt = '2026-10-09T08:00:00.000Z'
  const snapshots = out.metrics.map((m) => ({
    day, metric_key: m.key, value: Number.isFinite(m.value) ? m.value : null, display: m.display, status: m.status, confidence: m.confidence,
    definition_version: 1, computed_at: computedAt,
    payload: JSON.stringify({ current: m.current, totals: m.totals, comparisons: m.comparisons, beforeAfter: m.beforeAfter, coverage: m.coverage, warnings: m.warnings, assumptions: m.assumptions, breakdown: m.breakdown, missingReason: m.missingReason }),
  }))
  const series = out.metrics.flatMap((m) => m.series.map((x) => ({ metric_key: m.key, period: x.period, value: x.value, display: x.display, coverage: x.coverage, computed_at: computedAt })))
  const job = { enabled: { snapshot: true, digest: true }, snapshotSchedule: 'Daily at 4:00 AM Eastern', digestSchedule: 'Mondays at 9:00 AM Eastern',
    lastRun: { id: 1, kind: 'nightly', status: 'ok', startedAt: computedAt, finishedAt: computedAt, durationMs: 900, errors: [] },
    nextSnapshotAt: '2026-10-10T08:00:00.000Z', nextDigestAt: '2026-10-12T13:00:00.000Z', preview: { status: 'pending', at: null }, lastDigest: null }
  const response = M.buildKpiResponse({ asOfDay: day, timeZone: 'America/New_York', generatedAt: computedAt, job,
    settings: { aiDispatchStart: null, dedicatedStart: null, baselineMpg: null, recipients: [] }, defaultRecipientConfigured: true,
    derived: out.derived, snapshots, series, approvals: [] })
  const errors = shapeErrors(JSON.parse(JSON.stringify(response)))
  check('§6 the server-built answer has the contract shape', errors.length === 0, errors.slice(0, 8).join('\n        '))
  check('§6 no metric is approved by default', response.metrics.every((m) => m.approval.approved === false))
  check('§6 no load id or driver key in the answer', !/T-\d|zed sentinel/.test(JSON.stringify(response)))
  check('§6 weekly off: no weekly field anywhere in the answer', !/"weekly"/.test(JSON.stringify(response)))

  // R16: the same run with weekly figures, its rows stored the way server.js
  // kpiStoreResult() stores them, then the answer with weekly on.
  const outW = M.computeKpis({ ...inputs, weekly: true })
  const weeklyRows = outW.metrics.flatMap((m) => (m.weekly && m.weekly.mode === 'weekly' ? m.weekly.rows : []).map((x) => ({
    metric_key: m.key, week_start: x.weekStart, week_end: x.weekEnd, to_day: x.to, partial: x.partial ? 1 : 0, label: x.label,
    value: Number.isFinite(x.value) ? x.value : null, display: x.display, coverage: Number.isFinite(x.coverage) ? x.coverage : null,
    vs_label: x.vs ? x.vs.label : null, vs_display: x.vs ? x.vs.display : null, vs_status: x.vs ? x.vs.status : null,
  })))
  // R4: two approvals either side of when weekly figures began (K29).
  const since = '2026-10-09T08:30:00.000Z'
  const approvals = [
    { metric_key: 'loads_delivered', approved: 1, definition_version: 1, settings_hash: '', approved_by: 'fixture-admin', approved_at: '2026-10-09T09:00:00.000Z' },
    { metric_key: 'revenue', approved: 1, definition_version: 1, settings_hash: '', approved_by: 'fixture-admin', approved_at: '2026-10-08T09:00:00.000Z' },
  ]
  const responseW = M.buildKpiResponse({ asOfDay: day, timeZone: 'America/New_York', generatedAt: computedAt, job,
    settings: { aiDispatchStart: null, dedicatedStart: null, baselineMpg: null, recipients: [] }, defaultRecipientConfigured: true,
    derived: outW.derived, snapshots, series, approvals, weekly: true, weeklyRows, weeklySince: since })
  const errorsW = shapeErrors(JSON.parse(JSON.stringify(responseW)))
  check('§6 weekly on: the server-built answer has the contract shape', errorsW.length === 0, errorsW.slice(0, 8).join('\n        '))
  check('§6 weekly on: every metric has a weekly block, 16 of them weeks', responseW.metrics.every((m) => m.weekly) && responseW.metrics.filter((m) => m.weekly.mode === 'weekly').length === 16)
  const byKeyW = (k) => responseW.metrics.find((m) => m.key === k)
  check('§6 weekly on: last week, the week before and when weekly figures began come from the server',
    responseW.weekly?.lastWeek?.weekStart === '2026-09-26' && responseW.weekly?.weekBefore?.weekStart === '2026-09-19' && responseW.weekly?.since === since
      && byKeyW('loads_delivered').weekly.previous?.weekStart === '2026-09-19', JSON.stringify(responseW.weekly))
  check('§6 weekly on: an approval after kpi.weekly_since covers the weekly figures, one before does not (K29)',
    byKeyW('loads_delivered').approval.coversWeekly === true && byKeyW('revenue').approval.approved === true && byKeyW('revenue').approval.coversWeekly === false,
    JSON.stringify([byKeyW('loads_delivered').approval, byKeyW('revenue').approval]))
  check('§6 weekly on: no load id or driver key in the answer', !/T-\d|zed sentinel/.test(JSON.stringify(responseW)))
  report(results)
}

// ══ 2. What the fixture covers ════════════════════════════════════════════════
{
  const { results, check } = collector()
  const ms = FIXTURE.metrics
  for (const s of ENUM.status) check(`fixture has a metric with status ${s}`, ms.some((m) => m.status === s))
  for (const k of ENUM.kind) check(`fixture has a metric of kind ${k}`, ms.some((m) => m.kind === k))
  for (const c of ENUM.confidence) check(`fixture has a metric with confidence ${c}`, ms.some((m) => m.confidence === c))
  check('fixture has a series gap between months with figures', ms.some((m) => {
    const v = m.series.map((p) => p.value)
    return v.some((x, i) => x === null && v.slice(0, i).some((y) => y !== null) && v.slice(i + 1).some((y) => y !== null))
  }))
  check('fixture has an estimate with assumptions', ms.some((m) => m.kind === 'estimate' && m.status === 'ok' && m.assumptions.length > 0))
  check('fixture has a stale approval', ms.some((m) => m.approval.stale))
  check('fixture has an approved metric', ms.some((m) => m.approval.approved))
  for (const s of ['date_not_set', 'insufficient', 'ok']) {
    check(`fixture has a before/after row ${s}`, ms.some((m) => m.beforeAfter.some((b) => b.status === s)))
  }
  check('fixture has a whole-month before/after row with a dropped month', ms.some((m) => m.beforeAfter.some((b) => b.precision === 'month' && b.before && b.before.dropped.length)))
  check('fixture has a missing comparison', ms.some((m) => m.comparisons.some((c) => c.status === 'missing')))
  check('fixture has a breakdown and a null breakdown', ms.some((m) => m.breakdown) && ms.some((m) => m.breakdown === null))
  check('fixture has an empty series', ms.some((m) => m.series.length === 0))
  check('fixture has a warning', ms.some((m) => m.warnings.length > 0))
  check('fixture has a source link', ms.some((m) => m.source && m.source.url))
  // R16
  for (const mode of ['weekly', 'monthly_only', 'not_tracked']) check(`fixture has a weekly block in mode ${mode}`, ms.some((m) => m.weekly && m.weekly.mode === mode))
  check('fixture has a weekly gap between weeks with figures', ms.some((m) => {
    const v = m.weekly && Array.isArray(m.weekly.series) ? m.weekly.series.map((p) => p.value) : []
    return v.some((x, i) => x === null && v.slice(0, i).some((y) => y !== null) && v.slice(i + 1).some((y) => y !== null))
  }))
  check('fixture has a withheld and an ok weekly comparison', ms.some((m) => m.weekly?.comparison?.status === 'withheld') && ms.some((m) => m.weekly?.comparison?.status === 'ok'))
  check('fixture has a metric with no weekly block', ms.some((m) => !m.weekly))
  // R4 (K30): each case the "Approve weekly figures too" button is decided on.
  check('fixture has a weekly metric approved before weekly figures began', ms.some((m) => m.weekly?.mode === 'weekly' && m.approval.approved && !m.approval.coversWeekly))
  check('fixture has a weekly metric whose approval covers its weekly figures', ms.some((m) => m.weekly?.mode === 'weekly' && m.approval.coversWeekly))
  check('fixture has a monthly-only metric approved before weekly figures began', ms.some((m) => m.weekly?.mode === 'monthly_only' && m.approval.approved && !m.approval.coversWeekly))
  check('fixture has an approved metric with no weekly block', ms.some((m) => !m.weekly && m.approval.approved))
  report(results)
}

// ══ 3. kpiView.js ═════════════════════════════════════════════════════════════
// The labels the page must show, written out here rather than read from the
// module, so a changed or missing mapping fails.
const KIND_LABEL = { real: 'Real', estimate: 'Estimate', proxy: 'Proxy', not_tracked: 'Not tracked' }
const STATUS_LABEL = { missing: 'Missing data', not_tracked: 'Not tracked' }
const EVENT_LABEL = { ai_dispatch: 'AI dispatch', dedicated: 'Dedicated contracts' }

function viewChecks(v) {
  const { results, check, same } = collector()
  const guard = (name, fn) => {
    try {
      fn()
    } catch (err) {
      check(`${name} does not throw`, false, String(err?.stack || err).split('\n').slice(0, 3).join('\n        '))
    }
  }

  // Badges: every value the contract names has a label.
  guard('badges', () => {
    for (const k of ENUM.kind) {
      const b = v.kindBadge({ status: 'ok', kind: k })
      check(`kind ${k} has its badge`, b.known !== false && b.label === KIND_LABEL[k], `got ${JSON.stringify(b)}`)
    }
    for (const s of ENUM.status) {
      const b = v.kindBadge({ status: s, kind: 'real' })
      check(`status ${s} has a badge`, b.known !== false && b.label === (STATUS_LABEL[s] || 'Real'), `got ${JSON.stringify(b)}`)
    }
    const confidence = ENUM.confidence.map((c) => v.confidenceBadge(c))
    check('every confidence has a badge', confidence.every((b) => b.known !== false && b.label), JSON.stringify(confidence))
    check('confidence badges are distinct', new Set(confidence.map((b) => b.label)).size === ENUM.confidence.length)
    for (const s of ENUM.runStatus) check(`run status ${s} has a badge`, v.runStatusBadge(s).known !== false)
    for (const k of ENUM.runKind) check(`run kind ${k} has a label`, v.runKindLabel(k) !== 'Unknown')
    for (const s of ENUM.digestStatus) check(`digest status ${s} has a badge`, v.digestStatusBadge(s).known !== false)
    for (const e of ENUM.event) same(`event ${e} label`, v.eventLabel(e), EVENT_LABEL[e])
    check('an unknown kind shows "Unknown", never throws', v.kindBadge({ status: 'ok', kind: 'later' }).label === 'Unknown')
    check('an unknown status shows "Unknown"', v.kindBadge({ status: 'later', kind: 'real' }).label === 'Unknown')
    for (const m of FIXTURE.metrics) {
      const b = v.kindBadge(m)
      const expected = STATUS_LABEL[m.status] || KIND_LABEL[m.kind]
      check(`${m.key}: badge reads "${expected}"`, b.label === expected && b.known !== false, `got ${JSON.stringify(b)}`)
      check(`${m.key}: confidence badge`, v.confidenceBadge(m.confidence).known !== false)
    }
  })

  // Sparkline: a month with no figure is a gap, never a 0.
  guard('sparkline', () => {
    for (const m of FIXTURE.metrics) {
      const s = v.sparkline(m.series)
      const nullIdx = m.series.flatMap((p, i) => (p.value === null ? [i] : []))
      const numIdx = m.series.flatMap((p, i) => (p.value === null ? [] : [i]))
      same(`${m.key}: every month without a figure is a gap`, s.gaps.map((g) => g.index), nullIdx)
      same(`${m.key}: every month with a figure is a point`, s.points.map((p) => p.index), numIdx)
      check(`${m.key}: points stay inside the box`, s.points.every((p) => p.y >= 0 && p.y <= s.height && p.x >= 0 && p.x <= s.width))
      const xs = [...s.points, ...s.gaps].sort((a, b) => a.index - b.index).map((p) => p.x)
      check(`${m.key}: months run left to right`, xs.every((x, i) => i === 0 || x > xs[i - 1]))
      check(`${m.key}: hasData`, s.hasData === numIdx.length > 0)
      check(`${m.key}: point labels are the server's display`, s.points.every((p) => p.display === m.series[p.index].display)
        && s.gaps.every((g) => g.display === m.series[g.index].display))
    }
    const loads = FIXTURE.metrics.find((m) => m.key === 'loads_delivered')
    const ls = v.sparkline(loads.series)
    check('loads: the Dec–Mar gap splits the line in two', ls.lines.length === 2, `got ${ls.lines.length} line(s)`)
    same('loads: first and last month', [ls.first, ls.last], ['2025-04', '2026-10'])
    const open = v.sparkline(loads.series, { openPeriod: '2026-10' })
    const openAt = open.points.length ? `${open.points[open.points.length - 1].x.toFixed(2)},` : '?'
    check('the month in progress is a dashed step, not part of the line',
      open.openLine.includes(openAt) && open.openIndex === 18 && open.lines.length === 2 && !open.lines.some((l) => l.includes(openAt)),
      JSON.stringify({ openLine: open.openLine, openIndex: open.openIndex, lines: open.lines.length }))
    same('no open month when the series ends before it', [v.sparkline(loads.series, { openPeriod: '2026-11' }).openLine, v.sparkline(loads.series).openIndex], ['', -1])
    const iso = v.sparkline([{ period: '2026-01', value: 5, display: '5' }, { period: '2026-02', value: null, display: 'No records' }, { period: '2026-03', value: 7, display: '7' }])
    check('a lone month either side of a gap draws no line across it', iso.lines.length === 0 && iso.points.length === 2 && iso.gaps.length === 1)
    const flat = v.sparkline([3, 3, 3].map((value, i) => ({ period: `2026-0${i + 1}`, value, display: '3' })))
    check('a flat series sits mid-height', flat.points.every((p) => p.y === flat.height / 2))
    const up = v.sparkline([1, 9, 4].map((value, i) => ({ period: `2026-0${i + 1}`, value, display: String(value) })))
    check('the highest month is drawn highest', up.points[1].y < up.points[2].y && up.points[2].y < up.points[0].y)
    const zero = v.sparkline([{ period: '2026-01', value: 0, display: '0' }, { period: '2026-02', value: 4, display: '4' }])
    check('a real 0 is plotted (it is a figure, not a gap)', zero.points.length === 2 && zero.gaps.length === 0)
    const empty = v.sparkline([])
    check('an empty series has nothing to draw', !empty.hasData && empty.lines.length === 0 && empty.first === '')
    check('no series at all does not throw', v.sparkline(undefined).hasData === false)
  })

  guard('groups', () => {
    const groups = v.groupMetrics(FIXTURE.metrics)
    same('groups: every metric exactly once', groups.flatMap((g) => g.metrics.map((m) => m.key)).sort(), [...METRIC_KEYS].sort())
    same('groups: in the order each first appears', groups.map((g) => g.key), [...new Set(FIXTURE.metrics.map((m) => m.group))])
    check('groups: catalog order kept inside a group', groups.every((g) => {
      const idx = g.metrics.map((m) => METRIC_KEYS.indexOf(m.key))
      return idx.every((x, i) => i === 0 || x > idx[i - 1])
    }))
    same('group label from a key', v.groupLabel('fuel_and_carbon'), 'Fuel and carbon')
    same('group label kept when already words', v.groupLabel('Fleet'), 'Fleet')
    same('group label for none', v.groupLabel(''), 'Other')
  })

  guard('rows', () => {
    for (const m of FIXTURE.metrics) {
      for (const c of m.comparisons) {
        const row = v.comparisonRow(c)
        check(`${m.key}: comparison "${c.label}" shown as sent`, row.display === c.display && row.label === c.label && row.muted === (c.status !== 'ok'))
      }
      for (const b of m.beforeAfter) {
        const row = v.beforeAfterRow(b, (d) => `<${d}>`)
        check(`${m.key}/${b.event}: event label`, row.event === EVENT_LABEL[b.event])
        check(`${m.key}/${b.event}: date`, row.dateText === (b.date ? `<${b.date}>` : 'Date not set'), `got ${row.dateText}`)
        check(`${m.key}/${b.event}: sides as sent`, row.before === (b.before ? b.before.display : '') && row.after === (b.after ? b.after.display : ''))
        check(`${m.key}/${b.event}: note and display as sent`, row.note === b.note && row.display === b.display)
      }
    }
    const notSet = v.beforeAfterRow({ event: 'dedicated', date: null, status: 'date_not_set', before: null, after: null, deltaPct: null, display: '', note: 'Set it.' })
    same('date_not_set row', [notSet.dateText, notSet.statusLabel, notSet.hasSides, notSet.muted], ['Date not set', 'Date not set', false, true])
    const insufficient = v.beforeAfterRow({ event: 'ai_dispatch', date: '2026-04-13', status: 'insufficient', before: { value: null, n: 0, display: 'No data' }, after: { value: 0.7, n: 40, display: '70.0%' }, deltaPct: null, display: 'Not enough data', note: 'n' })
    same('insufficient row', [insufficient.statusLabel, insufficient.before, insufficient.after, insufficient.muted], ['Not enough data', 'No data', '70.0%', true])
    same('missing row label', v.beforeAfterRow({ event: 'dedicated', status: 'missing' }).statusLabel, 'Missing data')
    same('ok row has no status label', v.beforeAfterRow({ event: 'dedicated', date: '2026-09-14', status: 'ok', before: { display: 'a' }, after: { display: 'b' }, display: '+1%', note: '' }).statusLabel, '')
    // R10: a whole-month entry, as sent.
    const share = FIXTURE.metrics.find((m) => m.key === 'paid_mile_share').beforeAfter[0]
    const wm = v.beforeAfterRow(share, (d) => v.fmtSettingDate(d))
    same('whole months: the month in words', wm.dateText, 'June 2026')
    same('whole months: each side names its months, as sent', [wm.wholeMonths, wm.beforeMonths.label, wm.beforeMonths.display, wm.afterMonths.label], [true, 'April-May 2026', '61.2%', 'July-September 2026'])
    same('whole months: counts, never a share', wm.beforeMonths.counts, '38 of 41 loads fully known · 1 loaded leg only · 2 nothing on file')
    same('whole months: the dropped month', wm.beforeMonths.dropped, ['2026-03'])
    same('whole months: contract month and month to date', [wm.contractRows.map((r) => [r.label, r.display]), wm.monthToDate.label, wm.monthToDate.display], [[['June 2026', '70.4%']], 'October 1-9, 2026', '75.0%'])
    const equalWindows = v.beforeAfterRow(FIXTURE.metrics.find((m) => m.key === 'truck_utilization').beforeAfter[0])
    same('equal windows: no whole-month fields', [equalWindows.wholeMonths, equalWindows.beforeMonths, equalWindows.contractRows, equalWindows.monthToDate], [false, null, [], null])

    for (const m of FIXTURE.metrics) {
      const text = v.coverageText(m.coverage)
      check(`${m.key}: coverage is "num of den", nothing worked out`,
        text === `${m.coverage.what}: ${m.coverage.num.toLocaleString('en-US')} of ${m.coverage.den.toLocaleString('en-US')}` && !text.includes('%'), `got ${text}`)
    }
    same('coverage counts get separators', v.coverageText({ num: 1234, den: 5678, ratio: 0.5, what: 'Loads' }), 'Loads: 1,234 of 5,678')
    same('coverage never shows the ratio', v.coverageText({ num: 1, den: 3, ratio: 0.33, what: '' }), '1 of 3')
    same('coverage with no counts', v.coverageText({ what: 'Call records' }), 'Call records')
    same('coverage absent', v.coverageText(null), '')
  })

  guard('approval', () => {
    for (const m of FIXTURE.metrics) {
      const a = v.approvalView(m.approval)
      check(`${m.key}: approval answer`, a.answer === (m.approval.approved ? 'Yes' : 'No'))
      check(`${m.key}: stale note`, a.staleNote === (m.approval.stale ? 'Approval reset: definition or settings changed' : ''), `got "${a.staleNote}"`)
    }
    same('only true approves', ['true', 1, 'yes', null, undefined].map((approved) => v.approvalView({ approved }).answer), ['No', 'No', 'No', 'No', 'No'])
    same('no approval object', v.approvalView(undefined), { approved: false, answer: 'No', stale: false, staleNote: '', by: '', at: '' })
    const yes = v.approvalConfirmText('Loads delivered', true)
    check('approve dialog says what it means', yes.body.includes('Social posts and the investor data room may use this figure') && yes.title.includes('Loads delivered'))
    const no = v.approvalConfirmText('Loads delivered', false)
    check('withdraw dialog says what it means', no.body.includes('may no longer use this figure') && no.action === 'Withdraw approval')
  })

  // R16: the weekly block, as the server sent it.
  guard('weekly', () => {
    const byKey = (k) => FIXTURE.metrics.find((m) => m.key === k)
    const lw = byKey('loads_delivered').weekly
    const w = v.weeklyView(lw)
    same('weekly: last week and this week so far, the server\'s strings', [w.mode, w.lastWeek.label, w.lastWeek.display, w.toDate.label, w.toDate.display],
      ['weekly', 'Sep 26-Oct 2, 2026', '14', 'Oct 3-9, 2026 (to date)', '3'])
    same('weekly: the comparison as sent', [w.comparison.label, w.comparison.display, w.comparison.muted, w.comparison.note], ['vs Sep 19-25', '+16.7%', false, ''])
    same('weekly: the rule as sent', w.rule, lw.weekRule)
    same('weekly: one point per week, labelled by the server', w.points.map((p) => [p.period, p.display]), lw.series.map((x) => [x.label, x.display]))
    const spark = v.sparkline(w.points, { openPeriod: w.openPeriod })
    same('weekly: a week with no figure is a gap, never 0', spark.gaps.map((g) => g.display), ['No records'])
    check('weekly: the week to date is drawn dashed', spark.openIndex === lw.series.length - 1 && spark.openLine !== '')
    const rv = v.weeklyView(byKey('revenue').weekly)
    same('weekly: a withheld comparison is muted and says why', [rv.comparison.muted, rv.comparison.display, rv.comparison.note], [true, 'Not available', byKey('revenue').weekly.comparison.note])
    const mo = v.weeklyView(byKey('fuel_mpg').weekly)
    same('weekly: a monthly-only metric shows its reason and no weeks', [mo.mode, mo.reason, mo.points.length, mo.lastWeek, mo.comparison], ['monthly_only', 'Monthly only: fuel receipts don\'t line up with weeks.', 0, null, null])
    same('weekly: not tracked shows its reason', v.weeklyView(byKey('dispatch_calls').weekly).reason, 'Not tracked, so there are no weekly figures.')
    same('weekly: no block, no view', [v.weeklyView(undefined), v.weeklyView(null)], [null, null])
    const empty = v.weeklyView({ mode: 'weekly', weekRule: 'r', series: [], current: null, toDate: null, comparison: null })
    same('weekly: before the first weekly run, nothing to show', [empty.lastWeek, empty.toDate, empty.comparison, empty.points.length, empty.openPeriod], [null, null, null, 0, ''])
    const withNote = v.approvalConfirmText('Loads delivered', true, FIXTURE.weekly.approvalNote)
    check('approve dialog adds the server\'s weekly sentence', withNote.body.endsWith(' This approval also covers its weekly figures.') && withNote.body.startsWith('Social posts'))
    same('approve dialog without weekly figures is as before', v.approvalConfirmText('Loads delivered', true, '').body, v.approvalConfirmText('Loads delivered', true).body)
    check('withdraw dialog never gains the weekly sentence', !v.approvalConfirmText('Loads delivered', false, FIXTURE.weekly.approvalNote).body.includes('weekly'))

    // L4: the week rule and the approve dialog's weekly sentence only on a weekly-mode metric.
    same('L4: no week rule on a monthly-only or not-tracked card', [mo.rule, v.weeklyView(byKey('dispatch_calls').weekly).rule], ['', ''])
    const note = FIXTURE.weekly.approvalNote
    same('L4: the weekly sentence goes to a weekly metric\'s dialog only',
      ['loads_delivered', 'fuel_mpg', 'dispatch_calls', 'miles_driven'].map((k) => v.approvalWeeklyNote(byKey(k), note)), [note, '', '', ''])
    same('L4: no sentence while weekly figures are off', v.approvalWeeklyNote(byKey('loads_delivered'), ''), '')

    // K30: "Approve weekly figures too", only where a valid approval predates weekly figures.
    for (const m of FIXTURE.metrics) {
      const expected = m.weekly?.mode === 'weekly' && m.approval.approved === true && m.approval.coversWeekly === false
      check(`K30: ${m.key}: the weekly re-approve button ${expected ? 'shows' : 'stays hidden'}`, v.weeklyApprovalView(m).pending === expected)
    }
    const wk = (approval, mode = 'weekly') => v.weeklyApprovalView({ key: 'x', weekly: { mode }, approval }).pending
    same('K30: shown for a weekly metric approved before weekly figures began, and only then', [
      wk({ approved: true, coversWeekly: false }), wk({ approved: true, coversWeekly: true }), wk({ approved: false, coversWeekly: false }),
      wk({ approved: true }), wk({ approved: true, coversWeekly: false }, 'monthly_only'), wk({ approved: true, coversWeekly: false }, 'not_tracked'),
      v.weeklyApprovalView({ key: 'x', approval: { approved: true, coversWeekly: false } }).pending, wk({ approved: 'true', coversWeekly: false }),
    ], [true, false, false, false, false, false, false, false])
    const pending = v.weeklyApprovalView(byKey('revenue'))
    same('K30: the card says why and names the action', [pending.note, pending.action], ['Weekly figures not approved yet', 'Approve weekly figures too'])
    const again = v.weeklyApprovalConfirmText('Gross load revenue', note)
    check('K30: the confirm names the metric and says it covers the weekly figures',
      again.title.includes('“Gross load revenue”') && again.body.startsWith('Social posts and the investor data room may use this figure.') && again.body.endsWith(` ${note}`)
        && again.action === 'Approve weekly figures too', JSON.stringify(again))
    check('K30: a metric with no label is still named', v.weeklyApprovalConfirmText('', note).title.includes('this metric'))
  })

  guard('job', () => {
    same('durations', [38500, 125000, 120000, 500, 0, null, -1, NaN].map((ms) => v.durationText(ms)), ['39 s', '2 min 5 s', '2 min', '<1 s', '<1 s', '', '', ''])
    same('409 says a run is going', v.recomputeErrorMessage({ status: 409, code: 'KPI_RUN_IN_PROGRESS', message: 'Server sentence' }), 'A run is already in progress')
    same('429 says wait', v.recomputeErrorMessage({ status: 429, message: 'Server sentence' }), 'Please wait before recomputing again')
    same('anything else is the server sentence', v.recomputeErrorMessage({ status: 500, message: 'Server sentence' }), 'Server sentence')
    same('no sentence at all', v.recomputeErrorMessage({ status: 0 }), 'The recompute could not be started.')
  })

  guard('settings', () => {
    const fx = FIXTURE.settings
    same('form from the fixture', v.settingsFormFrom(fx), { aiDispatchStart: '', dedicatedStart: '', baselineMpg: '', recipients: '' })
    same('an unchanged form sends nothing', v.settingsChanges(fx, v.settingsFormFrom(fx)), { body: {}, changed: [], errors: {} })
    const form = (over) => ({ ...v.settingsFormFrom(fx), ...over })
    same('only the changed field is sent (MPG)', v.settingsChanges(fx, form({ baselineMpg: '7.5' })).body, { baselineMpg: 7.5 })
    same('a number from the number box', v.settingsChanges(fx, form({ baselineMpg: 7 })).body, { baselineMpg: 7 })
    same('only the changed field is sent (dedicated)', v.settingsChanges(fx, form({ dedicatedStart: '2026-06-01' })).body, { dedicatedStart: '2026-06-01' })
    same('a derived AI start overridden', v.settingsChanges(fx, form({ aiDispatchStart: '2026-05-02' })).body, { aiDispatchStart: '2026-05-02' })
    const admin = { ...fx, aiDispatchStart: { value: '2026-05-01', source: 'admin', evidence: '' }, dedicatedStart: { value: '2026-06-01', source: 'admin' }, baselineMpg: 8, recipients: ['ops@example.test'] }
    same('form from admin-set settings', v.settingsFormFrom(admin), { aiDispatchStart: '2026-05-01', dedicatedStart: '2026-06-01', baselineMpg: '8', recipients: 'ops@example.test' })
    const adminForm = (over) => ({ ...v.settingsFormFrom(admin), ...over })
    same('"Use data" clears the override to null', v.settingsChanges(admin, adminForm({ aiDispatchStart: '' })).body, { aiDispatchStart: null })
    same('clearing dedicated sends null', v.settingsChanges(admin, adminForm({ dedicatedStart: '' })).body, { dedicatedStart: null })
    same('clearing MPG sends null', v.settingsChanges(admin, adminForm({ baselineMpg: '' })).body, { baselineMpg: null })
    same('same MPG written differently is no change', v.settingsChanges(admin, adminForm({ baselineMpg: '8.0' })).body, {})
    for (const bad of ['2.9', '15.1', '0', '-4', 'abc', 'Infinity']) {
      const r = v.settingsChanges(fx, form({ baselineMpg: bad }))
      check(`MPG "${bad}" is refused before asking`, !!r.errors.baselineMpg && !('baselineMpg' in r.body))
    }
    for (const okMpg of ['3', '15', '6.5']) check(`MPG "${okMpg}" is accepted`, !v.settingsChanges(fx, form({ baselineMpg: okMpg })).errors.baselineMpg)
    check('a date that is not YYYY-MM-DD is refused', !!v.settingsChanges(fx, form({ dedicatedStart: '06/01/2026' })).errors.dedicatedStart)
    // R10 (test 27): the contract start takes a month or a day; the AI start a day only.
    same('the contract start as a month', v.settingsChanges(fx, form({ dedicatedStart: '2026-09' })).body, { dedicatedStart: '2026-09' })
    same('the contract start as a day', v.settingsChanges(fx, form({ dedicatedStart: '2026-09-15' })).body, { dedicatedStart: '2026-09-15' })
    for (const bad of ['2026-13', '2026-9', '2019-12', '2101-01', 'September']) {
      check(`contract start "${bad}" is refused before asking`, !!v.settingsChanges(fx, form({ dedicatedStart: bad })).errors.dedicatedStart && !('dedicatedStart' in v.settingsChanges(fx, form({ dedicatedStart: bad })).body))
    }
    check('the AI dispatch start still refuses a month', !!v.settingsChanges(fx, form({ aiDispatchStart: '2026-09' })).errors.aiDispatchStart)
    same('a month in words', v.fmtSettingDate('2026-09'), 'September 2026')
    same('a day through the day formatter', v.fmtSettingDate('2026-09-15', (d) => `<${d}>`), '<2026-09-15>')
    same('nothing readable is blank', [v.fmtSettingDate(''), v.fmtSettingDate(null), v.fmtSettingDate('soon')], ['', '', ''])
    same('split a day', v.splitDedicatedStart('2026-09-05'), { month: '2026-09', day: '5' })
    same('split a month', v.splitDedicatedStart('2026-09'), { month: '2026-09', day: '' })
    same('join', [v.joinDedicatedStart('2026-09', ''), v.joinDedicatedStart('2026-09', '5'), v.joinDedicatedStart('2026-09', '15'), v.joinDedicatedStart('', '5')], ['2026-09', '2026-09-05', '2026-09-15', ''])
    const monthAdmin = { ...fx, dedicatedStart: { value: '2026-09', source: 'admin', precision: 'month' } }
    same('form from a month setting', v.settingsFormFrom(monthAdmin).dedicatedStart, '2026-09')
    same('a month setting made exact', v.settingsChanges(monthAdmin, { ...v.settingsFormFrom(monthAdmin), dedicatedStart: '2026-09-15' }).body, { dedicatedStart: '2026-09-15' })
    same('recipients trimmed, lower-cased, each once', v.parseRecipients(' A@Example.test\na@example.test, b@example.test;\n\n'), ['a@example.test', 'b@example.test'])
    same('recipients changed', v.settingsChanges(fx, form({ recipients: 'B@example.test' })).body, { recipients: ['b@example.test'] })
    same('recipients only re-cased are no change', v.settingsChanges(admin, adminForm({ recipients: 'OPS@example.test' })).body, {})
    same('emptied recipients send []', v.settingsChanges(admin, adminForm({ recipients: '' })).body, { recipients: [] })
    const eleven = Array.from({ length: 11 }, (_, i) => `r${i}@example.test`).join('\n')
    check('eleven recipients are refused', !!v.settingsChanges(fx, form({ recipients: eleven })).errors.recipients)
    const tenPlusDuplicate = `${Array.from({ length: 10 }, (_, i) => `r${i}@example.test`).join('\n')}\nR0@example.test`
    check('ten plus a duplicate is ten', !v.settingsChanges(fx, form({ recipients: tenPlusDuplicate })).errors.recipients)
    same('a 400 names its field', v.settingsErrorFrom({ status: 400, message: 'Baseline MPG must be 3 to 15.', data: { error: 'x', code: 'INVALID_KPI_SETTINGS', field: 'baselineMpg' } }),
      { field: 'baselineMpg', message: 'Baseline MPG must be 3 to 15.' })
    same('a field outside the form is shown on the form', v.settingsErrorFrom({ message: 'No.', data: { field: '__proto__' } }), { field: null, message: 'No.' })
  })

  return results
}

const shipped = await import(pathToFileURL(LIB_PATH).href)
report(viewChecks(shipped))

// K30 (review L2): "Approve weekly figures too" may only ever approve. The button
// opens askWeekly(), which sets the confirm to approve; confirm() sends that choice
// through the same set event, and so the existing PUT, as the switch does.
function fnBody(src, head) {
  const at = src.indexOf(`\nfunction ${head} {\n`)
  if (at < 0) return ''
  const end = src.indexOf('\n}\n', at + 1)
  return end < 0 ? '' : src.slice(at + 1, end + 2)
}
function weeklyButtonChecks(src) {
  const ask = fnBody(src, 'ask()')
  const askWeekly = fnBody(src, 'askWeekly()')
  const confirm = fnBody(src, 'confirm()')
  const sets = (body) => body.split('\n').filter((l) => l.includes('next.value =')).map((l) => l.trim())
  const button = src.slice(src.indexOf('class="kpi-approval-weekly"'), src.indexOf('</div>', src.indexOf('class="kpi-approval-weekly"')))
  return [
    { name: 'K30: the weekly button opens askWeekly()', ok: button.includes('@click="askWeekly"') && !button.includes('@click="ask"'), detail: button.slice(0, 200) },
    { name: 'K30: askWeekly() sets the confirm to approve, and nothing else for next', ok: askWeekly.includes('forWeekly.value = true') && JSON.stringify(sets(askWeekly)) === JSON.stringify(['next.value = true']), detail: askWeekly },
    { name: 'K30: the switch\'s ask() clears the weekly confirm', ok: ask.includes('forWeekly.value = false'), detail: ask },
    { name: 'K30: confirm() sends the confirmed choice through the set event (the existing PUT)', ok: confirm.includes("emit('set', { key: props.metric.key, approved: next.value, definitionVersion: props.metric.definitionVersion })"), detail: confirm },
  ].map((r) => ({ ...r, detail: r.ok ? '' : r.detail }))
}

// ══ 4. The page's own files ═══════════════════════════════════════════════════
{
  const { results, check } = collector()
  const read = (rel) => fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8')
  const pageFiles = ['views/KpisView.vue', ...fs.readdirSync(path.join(CLIENT_SRC, 'components', 'kpis')).map((f) => `components/kpis/${f}`)]
  for (const rel of pageFiles) {
    const src = read(rel)
    const hit = src.match(/\btoFixed\(|\btoLocaleString\(|\bMath\.|\bparseFloat\(|\bNumber\(|\* ?100\b/)
    check(`${rel} works out no figure`, !hit, `found "${hit?.[0]}"`)
  }
  // Each page file compiles (script and template) with no error or warning.
  const { parse, compileScript } = createRequire(path.join(ROOT, 'client', 'package.json'))('vue/compiler-sfc')
  for (const rel of pageFiles.filter((f) => f.endsWith('.vue'))) {
    let problem = ''
    try {
      const { descriptor, errors } = parse(read(rel), { filename: path.basename(rel) })
      if (errors.length) problem = String(errors[0].message || errors[0])
      else compileScript(descriptor, { id: path.basename(rel), inlineTemplate: true })
    } catch (err) {
      problem = String(err?.message || err).split('\n')[0]
    }
    check(`${rel} compiles`, !problem, problem)
  }
  const card = read('components/kpis/KpiMetricCard.vue')
  check('the source link opens safely', /target="_blank" rel="noopener noreferrer"/.test(card))
  check('the card shows the weekly block only when the answer carries one', /<KpiWeeklyBlock v-if="metric\.weekly"/.test(card))
  // R4: L4's sentence per metric, K30's button and confirm from kpiView.js, L3's week-to-date row.
  check('L4: the card passes the weekly sentence through approvalWeeklyNote()', /:weekly-note="approvalWeeklyNote\(metric, weeklyNote\)"/.test(card))
  const toggle = read('components/kpis/KpiApprovalToggle.vue')
  check('K30: the toggle decides the button and words its confirm in kpiView.js', toggle.includes('weeklyApprovalView(props.metric)') && toggle.includes('weeklyApprovalConfirmText('))
  for (const r of weeklyButtonChecks(toggle)) check(r.name, r.ok, r.detail)
  const weeklyBlock = read('components/kpis/KpiWeeklyBlock.vue')
  const ddRule = (weeklyBlock.match(/\.kpi-weekly-pair dd \{[^}]*\}/) || [''])[0]
  check('L3: the week to date says "to date" once, without nested brackets', !/This week so far \(\{\{ view\.toDate\.label \}\}\)/.test(weeklyBlock) && /<dt>This week: \{\{ view\.toDate\.label \}\}<\/dt>/.test(weeklyBlock))
  check('L3: a weekly figure never shrinks or wraps mid-number', /flex-shrink: 0;/.test(ddRule) && /white-space: nowrap;/.test(ddRule) && !/overflow-wrap: anywhere/.test(ddRule))
  const router = read('router/index.js')
  const route = /\{\s*path: '\/admin\/kpis',\s*name: 'kpis',\s*component: \(\) => import\('\.\.\/views\/KpisView\.vue'\),\s*meta: \{ roles: \['Super Admin'\] \},\s*\}/.test(router)
  check('route /admin/kpis is Super Admin only', route)
  const sidebar = read('components/layout/AppSidebar.vue')
  const blocks = sidebar.split(/\n  (?=Dispatcher: \[|Investor: \[|Driver: \[)/)
  const adminBlock = blocks[0].slice(blocks[0].indexOf("'Super Admin': ["))
  check('sidebar: KPIs in the Super Admin System group', /\{ divider: true, label: 'System' \}[\s\S]*\{ to: '\/admin\/kpis', icon: '[^']+', label: 'KPIs' \}/.test(adminBlock))
  check('sidebar: KPIs for no other role', blocks.slice(1).every((b) => !b.includes('/admin/kpis')))
  const store = read('stores/kpis.js')
  for (const url of ["api.get('/api/admin/kpis')", '`/api/admin/kpis/approvals/${encodeURIComponent(key)}`', "'/api/admin/kpis/settings'", "'/api/admin/kpis/recompute'"]) {
    check(`store calls ${url}`, store.includes(url))
  }
  check('the page reloads on kpis:changed', read('views/KpisView.vue').includes("useSocketRefresh('kpis:changed'"))
  report(results)
}

// ══ 5. Mutants ════════════════════════════════════════════════════════════════
function mutate(from, to) {
  const n = LIB_SRC.split(from).length - 1
  if (n !== 1) throw new Error(`mutant anchor not found exactly once (${n}x): ${from.slice(0, 80)}`)
  return LIB_SRC.replace(from, () => to)
}
const load = (src) => import(`data:text/javascript;charset=utf-8,${encodeURIComponent(src)}`)
const MUTANTS = [
  ['M1 a kind with no badge mapping', mutate("  estimate: Object.freeze({ label: 'Estimate', tone: 'estimate' }),\n", '')],
  ['M2 a month with no figure plotted as 0', mutate("return typeof value === 'number' && Number.isFinite(value)", 'return Number.isFinite(Number(value))')],
  ['M3 the line joined across a gap', mutate('      gaps.push({ index: i, x: xAt(i), period, display })\n      if (run.length) segments.push(run)\n      run = []\n', '      gaps.push({ index: i, x: xAt(i), period, display })\n')],
  ['M4 a missing metric badged as its kind', mutate('if (Object.prototype.hasOwnProperty.call(STATUS_BADGES, status) && STATUS_BADGES[status]) {', 'if (false) {')],
  ['M5 the stale-approval note dropped', mutate("staleNote: stale ? APPROVAL_STALE_NOTE : ''", "staleNote: ''")],
  ['M6 any truthy value reads as approved', mutate('const approved = approval?.approved === true', 'const approved = !!approval?.approved')],
  ['M7 an unset event date shown blank', mutate('dateText: date ? formatDate(date) : BEFORE_AFTER_STATUS_LABELS.date_not_set', "dateText: date ? formatDate(date) : ''")],
  ['M8 coverage worked out as a percentage', mutate("const counts = `${num.toLocaleString('en-US')} of ${den.toLocaleString('en-US')}`", 'const counts = `${Math.round((num / den) * 100)}%`')],
  ['M9 settings save sends every field', mutate('if (next !== dateOrNull(original[field])) body[field] = next', 'body[field] = next')],
  ['M10 409 shown as a generic failure', mutate("if (err?.status === 409 || err?.code === 'KPI_RUN_IN_PROGRESS') return RECOMPUTE_MESSAGES.inProgress\n", '')],
  ['M11 429 shown as a generic failure', mutate('if (err?.status === 429) return RECOMPUTE_MESSAGES.tooSoon\n', '')],
  ['M12 "Use data" sends an empty string, not null', mutate("return String(text ?? '').trim() || null", "return String(text ?? '').trim()")],
  ['M13 the MPG range check reduced to > 0', mutate('mpg >= MPG_MIN && mpg <= MPG_MAX', 'mpg > 0')],
  ['M14 recipients compared without lower-casing', mutate('const address = part.trim().toLowerCase()', 'const address = part.trim()')],
  ['M15 groups sorted by name instead of catalog order', mutate('  return groups\n}', '  return groups.sort((a, b) => a.label.localeCompare(b.label))\n}')],
  ['M16 the sparkline drawn upside down', mutate('height - pad - ((v - low) / (high - low)) * (height - 2 * pad)', 'pad + ((v - low) / (high - low)) * (height - 2 * pad)')],
  ['M17 the month in progress drawn as part of the solid line', mutate('if (open && lastRun.length > 1) {', 'if (false) {')],
  // R16
  ['M18 a withheld weekly comparison loses its note', mutate("note: String(c.note ?? ''),", "note: '',")],
  ['M19 the week to date not marked open', mutate("openPeriod: toDate ? toDate.label : '',", "openPeriod: '',")],
  ['M20 last week taken from the week to date', mutate('lastWeek: row(weekly.current),', 'lastWeek: row(weekly.toDate),')],
  ['M21 a monthly-only reason replaced', mutate("if (mode !== 'weekly') return { mode, rule: '', reason: String(weekly.reason ?? ''),", "if (mode !== 'weekly') return { mode, rule: '', reason: 'No data',")],
  ['M22 the weekly sentence dropped from the approve dialog', mutate("body: `${APPROVE_BODY}${note ? ` ${note}` : ''}`,\n        action: 'Approve for public use',", "body: APPROVE_BODY,\n        action: 'Approve for public use',")],
  // R4
  ['M23 the weekly re-approve button on a monthly-only metric', mutate("const pending = metric?.weekly?.mode === 'weekly' && a?.approved === true && a?.coversWeekly === false", "const pending = !!metric?.weekly && a?.approved === true && a?.coversWeekly === false")],
  ['M24 the weekly re-approve button without an approval', mutate("metric?.weekly?.mode === 'weekly' && a?.approved === true && a?.coversWeekly === false", "metric?.weekly?.mode === 'weekly' && a?.coversWeekly === false")],
  ['M25 the weekly re-approve button while the answer says nothing (weekly off)', mutate("a?.approved === true && a?.coversWeekly === false", "a?.approved === true && a?.coversWeekly !== true")],
  ['M26 the week rule on a monthly-only card (L4)', mutate("if (mode !== 'weekly') return { mode, rule: '', reason:", "if (mode !== 'weekly') return { mode, rule, reason:")],
  ['M27 the weekly sentence in a monthly-only metric\'s dialog (L4)', mutate("return metric?.weekly?.mode === 'weekly' ? String(weeklyNote ?? '') : ''", "return String(weeklyNote ?? '')")],
  ['M28 the weekly confirm not naming the metric', mutate('title: `Approve “${name}” for its weekly figures too?`,', "title: 'Approve its weekly figures too?',")],
]
for (const [label, src] of MUTANTS) {
  const failed = viewChecks(await load(src)).filter((r) => !r.ok)
  if (failed.length) pass++
  else {
    fail++
    console.error(`FAIL  mutant not caught: ${label}`)
  }
  console.log(`  ${failed.length ? 'caught ' : 'MISSED '} ${label}${failed[0] ? ` — ${failed.length} check(s), e.g. ✗ ${failed[0].name}` : ''}`)
}

// The toggle's own mutants (review L2): each must fail weeklyButtonChecks().
{
  const TOGGLE_SRC = fs.readFileSync(path.join(CLIENT_SRC, 'components', 'kpis', 'KpiApprovalToggle.vue'), 'utf8')
  const mutateToggle = (from, to) => {
    const n = TOGGLE_SRC.split(from).length - 1
    if (n !== 1) throw new Error(`toggle mutant anchor not found exactly once (${n}x): ${from.slice(0, 80)}`)
    return TOGGLE_SRC.replace(from, () => to)
  }
  const TOGGLE_MUTANTS = [
    ['T1 the weekly button confirms the switch\'s state (a withdrawal of a valid approval)', mutateToggle('  forWeekly.value = true\n  next.value = true\n', '  forWeekly.value = true\n  next.value = !view.value.approved\n')],
    ['T2 confirm() flips the weekly choice', mutateToggle("emit('set', { key: props.metric.key, approved: next.value, definitionVersion: props.metric.definitionVersion })", "emit('set', { key: props.metric.key, approved: forWeekly.value ? !view.value.approved : next.value, definitionVersion: props.metric.definitionVersion })")],
    ['T3 the weekly button opens the switch\'s ask()', mutateToggle('@click="askWeekly"', '@click="ask"')],
  ]
  for (const [label, src] of TOGGLE_MUTANTS) {
    const failed = weeklyButtonChecks(src).filter((r) => !r.ok)
    if (failed.length) pass++
    else {
      fail++
      console.error(`FAIL  mutant not caught: ${label}`)
    }
    console.log(`  ${failed.length ? 'caught ' : 'MISSED '} ${label}${failed[0] ? ` — ✗ ${failed[0].name}` : ''}`)
  }
}

console.log(`\nkpi-contract: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
