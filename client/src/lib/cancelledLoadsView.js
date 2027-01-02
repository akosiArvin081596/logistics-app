// The Super Admin "Cancelled loads" page and its link on Active Loads: display
// only. GET /api/admin/cancelled-loads sends every value (which loads, when, who,
// why, and whether this account may open rate cons); nothing here works one out.
// The server's role gate is the real control; canSeeCancelledLoads() only keeps
// the link and page from rendering for anyone else.
//
// Pure: no Vue, no network. The '.js' on each import is deliberate, so bare Node
// (scripts/test-cancelled-loads-view.mjs) can import this file as well as Vite.

import { fmtAppDate, fmtAppInstant } from '../utils/datetime.js'
import { actorLabel } from '../utils/sharedLogin.js'
import { RATECON_VIEW_RESTRICTED } from './rateConView.js'

export const CANCELLED_LOADS_ROLE = 'Super Admin'
export const NOT_RECORDED = 'Not recorded'
export const NO_LOAD_ID = 'No load ID'
export const RATECON_LIMITED_CELL = 'Limited to the owner'
export const CANCELLED_LOADS_OFF_TEXT = 'The cancelled loads list is switched off. A Super Admin turns it on in Data issues.'
export const CANCELLED_LOADS_INTRO =
  'Loads whose status is Cancelled, newest first. When, who and why come from the app\'s records: ' +
  'the time and account from mid-June 2026, the reason from August 5, 2026. A load cancelled earlier, ' +
  'or by editing the sheet, shows Not recorded. super_admin is a shared login: its rows name the login, ' +
  'not the person. This page is a list only.'

// The line under the reason: where the shown cancel was recorded, or why none
// is shown. Keyed by the route's recordedBy (RECORDED_BY_VALUES in
// lib/cancelled-loads-view.js; the runner keeps the two sets equal).
export const RECORDED_BY_NOTES = Object.freeze({
  'cancel-button': 'Cancel button',
  'status-override': 'Status override',
  'driver-status': 'Driver status screen',
  'changed-after': "Changed after its last recorded cancel, so this cancel wasn't recorded",
  none: 'No record: cancelled before the app kept cancel records, or by editing the sheet',
})

// May this role see the link and the page?
export function canSeeCancelledLoads(role) {
  return role === CANCELLED_LOADS_ROLE
}

// "Cancelled loads (3)"; plain "Cancelled loads" while the count is unknown.
export function cancelledLoadsLinkText(count) {
  return Number.isInteger(count) && count >= 0 ? `Cancelled loads (${count})` : 'Cancelled loads'
}

export function recordedByNote(recordedBy) {
  return Object.prototype.hasOwnProperty.call(RECORDED_BY_NOTES, recordedBy) ? RECORDED_BY_NOTES[recordedBy] : ''
}

// "Springfield, IL → Riverton, WY"; a missing side reads "—", and "—" alone
// when neither side is known.
export function cancelledLoadRoute(load) {
  const pickup = String(load?.pickup || '').trim()
  const dropoff = String(load?.dropoff || '').trim()
  if (!pickup && !dropoff) return '—'
  return `${pickup || '—'} → ${dropoff || '—'}`
}

// A when / who / why value: a blank reads "Not recorded", never a dash or a
// guess, and is marked so the page can dim it.
function recorded(text) {
  const t = String(text || '').trim()
  return t ? { text: t, missing: false } : { text: NOT_RECORDED, missing: true }
}

// One row of the route's `loads`, as the page shows it. The date is the app
// zone's day with no zone label; the time carries its label (EDT / EST).
export function cancelledLoadCells(load, index = 0) {
  const l = load || {}
  const at = String(l.cancelledAt || '').trim()
  const hasLoadId = l.hasLoadId === true && String(l.loadId || '').trim() !== ''
  const rowIndex = Number(l.rowIndex)
  return {
    key: Number.isInteger(rowIndex) && rowIndex > 0 ? `row-${rowIndex}` : `i-${index}`,
    date: recorded(at && fmtAppDate(at, { fallback: '' })),
    time: recorded(at && fmtAppInstant(at, { hour: 'numeric', minute: '2-digit', fallback: '' })),
    by: recorded(actorLabel(l.cancelledBy)),
    reason: recorded(l.reason),
    note: recordedByNote(l.recordedBy),
    loadId: hasLoadId ? String(l.loadId).trim() : '',
    loadIdText: hasLoadId ? String(l.loadId).trim() : NO_LOAD_ID,
    alsoDeleted: l.alsoDeleted === true,
    driver: String(l.driver || '').trim() || '—',
    route: cancelledLoadRoute(l),
    pickup: String(l.pickupAt || '').trim() || '—',
  }
}

// The Rate confirmation cell. "view" (a View button) only when the server says
// this account may open rate cons and the row has a Load ID to ask for.
export function rateConCell(rateCon, cells) {
  if (rateCon?.canView !== true) return { kind: 'limited', text: RATECON_LIMITED_CELL }
  if (!cells?.loadId) return { kind: 'none', text: '—' }
  return { kind: 'view', text: 'View' }
}

// The one line above the list when this account can't open rate cons: the
// server's own sentence (limited to the owner, or sign in again).
export function rateConNote(rateCon) {
  if (rateCon?.canView === true) return ''
  return String(rateCon?.note || '').trim() || RATECON_VIEW_RESTRICTED
}

// The route answers 404 FEATURE_OFF, after its role gate, while the list is
// switched off.
export function isCancelledLoadsOff(err) {
  return err?.status === 404 && err?.code === 'FEATURE_OFF'
}

// The page's error line: the server's own words for the two "can't read it"
// answers, otherwise a plain fallback.
export function cancelledLoadsErrorText(err) {
  const code = err?.code || ''
  if ((code === 'SHEET_UNREADABLE' || code === 'RECORDS_UNREADABLE') && err?.message) return err.message
  if (err?.status === 403) return 'Only a Super Admin can see cancelled loads.'
  return 'The cancelled loads could not be loaded. Try again in a moment.'
}
