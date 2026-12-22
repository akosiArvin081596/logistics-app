// The "Investor privacy" panel on Investor Portals (lib/investor-document-privacy-switch.js on the
// server). Pure, so scripts/test-investor-document-privacy-switch.js reads it as the browser does.
import { readSettings as readSwitch } from './cancelledLoadsSwitch.js'

export const SETTINGS_URL = '/api/admin/investor-document-privacy/settings'
export const CHANGED_EVENT = 'investors:changed'
export const PANEL_TITLE = 'Investor privacy'
export const TITLE = 'Investor document privacy'
export const BLURB = 'When on, an investor can list and open only the load documents of their own loads. Arvin approves turning it on.'
export const ENV_OFF_NOTE = 'Switched off on the server (INVESTOR_DOCUMENT_PRIVACY_OFF). The switch below has no effect until that is removed.'
export const REPAIR_LABEL = 'Save as off'
export const DAMAGED_NOTE = `The saved setting is damaged, so the app can't tell whether this is on or off. "${REPAIR_LABEL}" repairs it.`
export const DAMAGED_EFFECT = "Until then, investors can't open their load documents."

// The answer as the panel keeps it: the switch, who changed it last, the server's emergency off, and
// whether the stored setting is damaged (the server answers neither on nor off).
export function readSettings(answer) {
  return { ...readSwitch(answer), envOff: Boolean(answer && answer.envOff === true), damaged: Boolean(answer && answer.enabled === null) }
}

export function stateWord(state) {
  if (state.damaged) return 'Damaged'
  return state.enabled ? 'On' : 'Off'
}
