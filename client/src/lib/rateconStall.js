// The rate-con stall watchdog's words and its banner's view (lib/ratecon-stall-watchdog.js on the
// server). Pure, so scripts/test-ratecon-stall-watchdog.js reads it as the browser does.

export const BANNER_URL = '/api/ratecon-stall'
export const ADMIN_URL = '/api/admin/ratecon-stall-watchdog'
export const SETTINGS_URL = `${ADMIN_URL}/settings`
export const CHANGED_EVENT = 'ratecon-stall:changed'
export const BANNER_ROLES = Object.freeze(['Super Admin', 'Dispatcher'])
// The server checks every 5 minutes and says when its answer changes; this catches a missed event.
export const BANNER_POLL_MS = 5 * 60 * 1000
export const BANNER_TICK_MS = 30 * 1000
// The panel asks as often as the server checks, so its "Last check" time shows a watchdog that stopped.
export const PANEL_POLL_MS = 5 * 60 * 1000
export const HOURLY_TEXT = 'After 3 refused sign-ins in a row it checks once an hour, until the switch is turned off and on again.'
const WAIT_MINUTES = 10

// "35 min", "2 h 5 min".
export function waitText(minutes) {
  const m = Math.max(0, Math.floor(minutes))
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

// The banner answer as the page keeps it: a count and the oldest receive time, nothing else.
export function readBanner(answer) {
  const waiting = answer && Number.isInteger(answer.waiting) && answer.waiting > 0 ? answer.waiting : 0
  const since = answer && typeof answer.oldestSince === 'string' ? Date.parse(answer.oldestSince) : NaN
  return {
    on: Boolean(answer && answer.on === true),
    waiting,
    oldestMs: Number.isFinite(since) ? since : null,
  }
}

// The banner's title and message, or null when nothing is waiting.
export function bannerView(banner, nowMs) {
  if (!banner || !banner.on || !(banner.waiting > 0)) return null
  const wait = banner.oldestMs === null
    ? `over ${WAIT_MINUTES} min`
    : waitText(Math.max(WAIT_MINUTES, (nowMs - banner.oldestMs) / 60000))
  if (banner.waiting === 1) {
    return {
      title: 'A rate con is waiting',
      message: `A rate con has waited ${wait}. Add it from the Job Board, or check n8n.`,
    }
  }
  return {
    title: `${banner.waiting} rate cons are waiting`,
    message: `${banner.waiting} rate cons are waiting; the oldest has waited ${wait}. Add them from the Job Board, or check n8n.`,
  }
}

// Why no check runs, for the Super Admin screen.
export const BLOCKED_TEXT = Object.freeze({
  env_off: 'Switched off on the server (RATECON_STALL_WATCHDOG_ENABLED). The switch below has no effect until that is removed. Nothing is checked.',
  off: 'Off. Nothing is checked and no mailbox connection is made.',
  no_mailbox: 'This server has no mailbox set (GMAIL_USER and GMAIL_APP_PASSWORD), so nothing is checked.',
})

// The last check, in one line: OK only when a check found nothing; a failed one never reads OK.
export function resultText(status) {
  if (!status || !status.result) return status && status.checking ? 'Checking the mailbox…' : 'Not checked yet.'
  if (status.result === 'ok') return 'OK: nothing waiting.'
  if (status.result === 'waiting') {
    const n = Number.isInteger(status.waiting) ? status.waiting : 0
    return `${n} waiting.`
  }
  if (status.result === 'failed') return `Couldn't check: ${status.reason || 'the check failed.'}`
  return 'Not checked yet.'
}
