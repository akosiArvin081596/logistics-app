// The customer tracking link's Super Admin side: the preview's addresses and words, the dashboard
// shortcut's rule, and the driver picker's views of the server's answer. The server decides which
// drivers a link shows and what the preview answers; this only names them and works out what a
// save would change. Pinned by scripts/test-customer-track-links-client.mjs.
import { normDriver } from './driverName.js'

export const LINKS_URL = '/api/admin/customer-track-links'
export const DRIVERS_URL = `${LINKS_URL}/drivers`
export const PREVIEW_URL = `${LINKS_URL}/preview`
// The signed-in page that shows the preview (router: admin-customer-tracking-link-preview).
export const PREVIEW_PAGE = '/admin/customer-tracking-links/preview'
// The one customer with a link; the preview's answer is the customer's own, so it carries no name.
const CUSTOMER_NAME = 'C.H. Robinson'

export const WORDS = Object.freeze({
  previewLine: `Preview: what ${CUSTOMER_NAME} sees`,
  previewSub: 'Signed in as a Super Admin. The customer\'s link opens this same page; opening it here doesn\'t count as the customer opening it.',
  openLink: 'Open link',
  openLinkHelp: 'Open link shows, signed in, exactly what the customer\'s link shows now. The link itself can\'t be shown again: only its fingerprint is kept.',
  shortcut: `Open ${CUSTOMER_NAME} link`,
  shortcutTitle: `A signed-in preview of what ${CUSTOMER_NAME}'s tracking link shows`,
  noActiveLink: `${CUSTOMER_NAME} has no active link, so the customer sees nothing.`,
  switchedOff: 'Customer tracking links are switched off on the server, so the customer\'s link answers as not found.',
  signedOut: 'Sign in again as a Super Admin to see the preview.',
  forbidden: 'Only a Super Admin can see this preview.',
  previewGone: 'The preview isn\'t available.',
  driversTitle: 'Drivers on this link',
  driversHelp: `Under "Trucks without a load", the page lists only the drivers ticked here. Until a list is saved it lists every driver. The loads table always shows ${CUSTOMER_NAME}'s own loads, whoever drives them.`,
  driversEvery: 'Every driver: no list saved.',
  driversNone: 'No driver: no truck without a load is listed.',
  driversUnreadable: 'The saved list can\'t be read, so no truck without a load is listed. Choose the drivers again and save.',
  driversUnknown: 'The driver list couldn\'t be loaded. Try again in a moment.',
  choose: 'Choose drivers',
  everyDriver: 'Show every driver',
  pickerLegend: `Tick ${CUSTOMER_NAME}'s drivers`,
  find: 'Find a driver',
  notActive: 'not active',
  later: 'A driver added to the app later isn\'t shown until you tick them here.',
  save: 'Save list',
  cancel: 'Cancel',
  saved: 'The driver list is saved.',
  everySaved: 'Every driver is shown again.',
  saveFailed: 'The driver list could not be saved.',
})

// One driver however the name is typed: the client's one driver-name key (normDriver(), case and
// spacing aside) after NFC, as the server matches a customer's driver list.
const key = (s) => normDriver(String(s == null ? '' : s).normalize('NFC'))
const byName = (a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0)
const names = (a) => (Array.isArray(a) ? a.filter((n) => typeof n === 'string' && n) : [])

// The words that end the preview: its answer says there is nothing to show, or the session can't
// see it. null for every other answer, which the page treats as the customer's page would.
export function previewStopText(status, code) {
  if (status === 401) return WORDS.signedOut
  if (status === 403) return WORDS.forbidden
  if (status !== 404) return null
  if (code === 'NO_ACTIVE_LINK') return WORDS.noActiveLink
  if (code === 'FEATURE_OFF') return WORDS.switchedOff
  return WORDS.previewGone
}

// The dashboard's shortcut: a Super Admin's, only while the links are on and the customer has an
// active link (GET LINKS_URL's answer). The preview route's own gate is the real one.
export function shortcutShown(role, answer) {
  return role === 'Super Admin' && !!answer && typeof answer === 'object' && answer.enabled === true && !!answer.active && typeof answer.active === 'object'
}

// The server's driver list for the screen, every field checked; null when the answer has none.
// mode: 'every' (no list saved), 'list' (chosen) or 'unreadable' (no truck is listed).
export function driversView(raw) {
  if (!raw || typeof raw !== 'object') return null
  const mode = ['every', 'list', 'unreadable'].includes(raw.mode) ? raw.mode : 'unreadable'
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .filter((o) => o && typeof o === 'object' && typeof o.name === 'string' && o.name)
    .map((o) => ({ name: o.name, active: o.active === true }))
  return {
    mode,
    chosen: mode === 'list' ? names(raw.chosen) : [],
    options,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null,
  }
}

// One line for the list as it stands.
export function driversSummary(view) {
  if (!view) return WORDS.driversUnknown
  if (view.mode === 'every') return WORDS.driversEvery
  if (view.mode === 'unreadable') return WORDS.driversUnreadable
  if (!view.chosen.length) return WORDS.driversNone
  return `${view.chosen.length} driver${view.chosen.length === 1 ? '' : 's'}: ${view.chosen.join(', ')}`
}

// The names ticked when the picker opens: the saved list, each in its choice's spelling and once,
// or, while none is saved, every active driver (what the page lists now). Nothing while the saved
// list can't be read.
export function startTicks(view) {
  if (!view) return []
  if (view.mode === 'list') {
    const spelling = new Map(view.options.map((o) => [key(o.name), o.name]))
    const seen = new Map()
    for (const n of view.chosen) if (!seen.has(key(n))) seen.set(key(n), spelling.get(key(n)) || n)
    return [...seen.values()]
  }
  if (view.mode === 'every') return view.options.filter((o) => o.active).map((o) => o.name)
  return []
}

// Ticks are kept by driver, not by spelling: a choice is ticked when any ticked name is that driver,
// and ticking or unticking it replaces every spelling of that driver.
export function isTicked(ticked, name) {
  const k = key(name)
  return names(ticked).some((n) => key(n) === k)
}
export function setTick(ticked, name, on) {
  const k = key(name)
  const rest = names(ticked).filter((n) => key(n) !== k)
  return on ? [...rest, name] : rest
}

// The choices a search shows, in the server's order.
export function filterOptions(options, query) {
  const q = key(query)
  const list = Array.isArray(options) ? options : []
  return q ? list.filter((o) => key(o.name).includes(q)) : list
}

// What saving `ticked` would do: the names sent, who is added and taken off, and whether the
// customer would see more than now (a name added to a saved list, or any list while the saved one
// can't be read). From every driver, a list shows less.
export function pickerChange(view, ticked) {
  const seen = new Map()
  for (const n of names(ticked)) if (!seen.has(key(n))) seen.set(key(n), n)
  const drivers = [...seen.values()].sort(byName)
  const before = view && view.mode === 'list' ? view.chosen : []
  const had = new Set(before.map(key))
  const now = new Set(drivers.map(key))
  const added = drivers.filter((n) => !had.has(key(n)))
  const removed = before.filter((n) => !now.has(key(n)))
  const showsMore = !!view && ((view.mode === 'list' && added.length > 0) || (view.mode === 'unreadable' && drivers.length > 0))
  return { drivers, added, removed, showsMore }
}

// The confirmations: a save that shows the customer more, and going back to every driver.
export function saveConfirm(change) {
  const n = change.drivers.length
  return {
    title: 'Save the driver list?',
    message: `Under "Trucks without a load", ${CUSTOMER_NAME}'s page will list only the ${n} driver${n === 1 ? '' : 's'} ticked${change.added.length ? `, now including ${change.added.join(', ')}` : ''}.`,
    confirmText: WORDS.save,
  }
}
export const EVERY_CONFIRM = Object.freeze({
  title: 'Show every driver?',
  message: `Under "Trucks without a load", ${CUSTOMER_NAME}'s page lists every driver again, including drivers who aren't on its contract.`,
  confirmText: WORDS.everyDriver,
})
