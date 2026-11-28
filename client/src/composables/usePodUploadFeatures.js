import { ref } from 'vue'
import { podFeatures, SWITCHES_READ_MS } from '../lib/podScanRouting'

// The upload card's two POD and BOL switches (POD_UPLOAD_NORMALIZE_ENABLED and
// POD_UPLOAD_SCAN_ALL_ENABLED), from GET /api/auth/session's `features`
// (lib/podScanRouting.js podFeatures()). A restart can change them under an open page,
// so the card reads them again at each pick and each upload: refresh(), one fresh read
// each time, which never throws. Only an answer that names a switch on turns it on: no
// answer, an error or a read past its time leaves both off, and the card does what it
// did before them. The newest read decides, so a late answer to an older read changes
// nothing. `api` is the caller's useApi().
const normalize = ref(false)
const scanAll = ref(false)
let lastStarted = 0
let lastSettled = 0

export function usePodUploadFeatures(api) {
  async function refresh() {
    const mine = ++lastStarted
    let read = null
    try {
      const data = await api.get('/api/auth/session', { timeout: SWITCHES_READ_MS })
      if (data && typeof data === 'object' && data.features && typeof data.features === 'object') read = podFeatures(data)
    } catch {
      read = null
    }
    if (mine > lastSettled) {
      lastSettled = mine
      normalize.value = read ? read.normalize : false
      scanAll.value = read ? read.scanAll : false
    }
    return { normalize: normalize.value, scanAll: scanAll.value }
  }
  return { normalize, scanAll, refresh }
}
