// A deploy replaces the page files, so a tab opened before it asks for one that is gone and the click does
// nothing. One full load of the page the user asked for fetches the current files.
import { ref } from 'vue'

const STORE_KEY = 'logisx.chunkReload.v1'
export const RELOAD_WINDOW_MS = 30_000

// Chrome and Edge, Firefox, Safari, then Vite's own message for a page's stylesheet.
const LOAD_FAILED = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for/i

// The page that failed again right after its full load; '' shows no notice.
export const failedPage = ref('')

// Errors Vite reported as failed loads, so a browser that words its message differently still counts.
const reported = new WeakSet()

export function noteChunkLoadError(error) {
  if (error && typeof error === 'object') reported.add(error)
}

export function isChunkLoadError(error) {
  return reported.has(error) || LOAD_FAILED.test(error?.message || '')
}

function tabStorage() {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function readClaims(storage) {
  try {
    const claims = JSON.parse(storage.getItem(STORE_KEY))
    return claims && typeof claims === 'object' ? claims : {}
  } catch {
    return {}
  }
}

// True at most once per page in 30 seconds. The answer has to outlive the load it allows, so where it can't
// be stored it is false: the notice, never a reload loop.
export function claimReload(path, now = Date.now(), storage = tabStorage()) {
  if (!storage) return false
  const recent = Object.entries(readClaims(storage)).filter(([, at]) => at <= now && now - at < RELOAD_WINDOW_MS)
  if (recent.some(([claimed]) => claimed === path)) return false
  try {
    storage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries([...recent, [path, now]])))
    return true
  } catch {
    return false
  }
}

// Only a false is trusted: a browser also says true on a network that has no internet.
const isOffline = () => navigator.onLine === false

// False, with nothing loaded, when offline: a full load would put the browser's error page over the app.
// Assigning the address the tab already shows only scrolls when it has a #, so that case reloads.
export function loadPage(fullPath, loc = window.location, offline = isOffline) {
  if (offline()) return false
  if (new URL(fullPath, loc.href).href === loc.href) loc.reload()
  else loc.assign(fullPath)
  return true
}

// Claims are kept by path alone: a query or # can hold a link's private key, which must not be stored.
// Offline is asked first, so the page keeps its one automatic load for when the connection is back.
export function recoverPage(to, { claim = claimReload, load = loadPage, offline = isOffline } = {}) {
  if (!offline() && claim(to.path)) load(to.fullPath)
  else failedPage.value = to.fullPath
}
