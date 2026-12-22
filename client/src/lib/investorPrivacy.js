// The "Investor privacy" panel on Investor Portals (lib/investor-document-privacy-switch.js on the
// server). Pure, so scripts/test-investor-document-privacy-switch.js reads it as the browser does.
import { readSettings as readSwitch } from './cancelledLoadsSwitch.js'

export const SETTINGS_URL = '/api/admin/investor-document-privacy/settings'
export const CHANGED_EVENT = 'investors:changed'
export const PANEL_TITLE = 'Investor privacy'
export const TITLE = 'Investor document privacy'
export const BLURB = 'Will set which load and legal documents an investor’s portal shows and opens. Nothing uses this switch yet, so turning it on changes nothing for now.'
export const ENV_OFF_NOTE = 'Switched off on the server (INVESTOR_DOCUMENT_PRIVACY_OFF). The switch below has no effect until that is removed.'

// The answer as the panel keeps it: the switch, who changed it last, and the server's emergency off.
export function readSettings(answer) {
  return { ...readSwitch(answer), envOff: Boolean(answer && answer.envOff === true) }
}
