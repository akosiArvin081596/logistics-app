// What staff see when Google refuses the app's Gemini key (the server's lib/gemini-outage.js).
// The server names the cause ('billing', 'key', 'quota', 'access'); these only show it.

export const AI_UNAVAILABLE_TYPE = 'ai-unavailable'
export const AI_RESTORED_TYPE = 'ai-restored'

// A 503 from POST /api/loads/ratecon/extract with no cause: no key is set on the server.
export const RATECON_SWITCHED_OFF = 'Rate-con reading is switched off on the server. Enter this load manually for now.'

const RATECON_UNAVAILABLE = Object.freeze({
  billing: "Rate cons can't be read: Google Gemini's billing needs a payment (a Super Admin pays it at aistudio.google.com/billing). Enter this load manually for now.",
  key: "Rate cons can't be read: Google Gemini rejects the app's key. Ask a Super Admin. Enter this load manually for now.",
  quota: "Rate cons can't be read: Google Gemini's quota is used up. Try again later, or enter this load manually for now.",
  access: "Rate cons can't be read: Google Gemini refuses the app. Ask a Super Admin. Enter this load manually for now.",
})

// The drop zone's line for a 503, by the server's `cause`.
export function rateConUnavailableText(cause) {
  return Object.prototype.hasOwnProperty.call(RATECON_UNAVAILABLE, cause) ? RATECON_UNAVAILABLE[cause] : RATECON_SWITCHED_OFF
}

// The dashboard banner's fields (GET /api/dashboard's aiOutage), or null to show nothing.
// The server serves the dashboard to Super Admins and Dispatchers only; this checks it again.
export function aiOutageOf(data, role) {
  if (role !== 'Super Admin' && role !== 'Dispatcher') return null
  const o = data && data.aiOutage
  if (!o || typeof o.title !== 'string' || !o.title || typeof o.body !== 'string') return null
  return { title: o.title, body: o.body, since: typeof o.since === 'string' ? o.since : '' }
}
