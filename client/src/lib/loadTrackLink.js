// The load's own tracking page's links (server: lib/load-track-links.js). A token sits
// after the # of /track/<load>, so the browser never sends it to a server on its own;
// the page sends it in one header. With a valid one the page may show the load's
// driver's name in place of the truck; with none it is the page a load number opens.
// Pure apart from the two dashboard calls, which go through the caller's useApi().

export const TRACK_TOKEN_HEADER = 'X-Fleet-Track-Token'
export const TRACK_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
// What the server issues: this site's tracker path, then the token.
const ISSUED_PATH_RE = /^\/track\/[A-Za-z0-9._%-]{1,120}#[A-Za-z0-9_-]{43}$/

// The token after the # of a page's address, or null.
export function tokenFromHash(hash) {
  const raw = typeof hash === 'string' ? hash : ''
  const t = raw.startsWith('#') ? raw.slice(1) : raw
  return TRACK_TOKEN_RE.test(t) ? t : null
}

// The all-trucks page's link to a load's own page: with names on, that page opens with
// the link's own token after its # so it may show the driver's name (the server decides);
// otherwise, or with no token, the bare path.
export function fleetTrackPageUrl(trackUrl, token, namesOn) {
  if (typeof trackUrl !== 'string' || !trackUrl) return null
  return namesOn === true && TRACK_TOKEN_RE.test(String(token || '')) ? `${trackUrl}#${token}` : trackUrl
}

// The headers a tracker request sends: the token only when there is one.
export function trackHeaders(token) {
  return TRACK_TOKEN_RE.test(String(token || '')) ? { Accept: 'application/json', [TRACK_TOKEN_HEADER]: token } : { Accept: 'application/json' }
}

// An issued path made absolute on this site, or null for anything else.
export function trackLinkUrl(origin, path) {
  return typeof path === 'string' && ISSUED_PATH_RE.test(path) ? `${origin}${path}` : null
}

// "Copy tracking link": a new link for the load, each copy its own. Throws the server's
// refusal (its words) when none can be made.
export async function newTrackLink(api, loadId, origin) {
  const body = await api.post(`/api/loads/${encodeURIComponent(loadId)}/track-link`, {})
  const url = trackLinkUrl(origin, body && body.path)
  if (!url) throw new Error('The tracking link could not be made. Try again.')
  return url
}

// Every link the load has, revoked at once: how many.
export async function revokeTrackLinks(api, loadId) {
  const body = await api.post(`/api/loads/${encodeURIComponent(loadId)}/track-links/revoke`, {})
  return Number.isInteger(body && body.revoked) && body.revoked > 0 ? body.revoked : 0
}

export function revokedText(n) {
  if (!n) return 'This load had no tracking links to revoke.'
  return `${n} tracking link${n === 1 ? '' : 's'} revoked. Each now opens the page a load number opens.`
}

// The server shows the name only while "Show driver names and hours of service" is on (lib/load-track-links.js).
export const TRACK_LINK_NOTE = "While driver names are on for customers, a copied tracking link shows this load's driver's name until the load is delivered."
