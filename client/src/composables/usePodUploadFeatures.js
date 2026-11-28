import { ref } from 'vue'
import { podFeatures, SWITCHES_READ_MS } from '../lib/podScanRouting'

// The upload card's two POD and BOL switches, from GET /api/auth/session's `features`. A restart
// can change them under an open page, so refresh() reads them at each pick and upload; only an
// answer naming a switch on turns it on, and the newest read decides, so a late one changes nothing.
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
