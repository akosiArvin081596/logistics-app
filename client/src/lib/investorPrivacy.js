// The "Investor privacy" panel on Investor Portals (lib/investor-document-privacy-switch.js and
// lib/investor-read-only-switch.js on the server). Pure, so their runners, scripts/test-<name>.js, read
// it as the browser does.
import { readSettings as readSwitch } from './cancelledLoadsSwitch.js'

export const SETTINGS_URL = '/api/admin/investor-document-privacy/settings'
export const CHANGED_EVENT = 'investors:changed'
export const PANEL_TITLE = 'Investor privacy'
export const TITLE = 'Investor document privacy'
export const BLURB = 'When on, an investor can list and open only the load documents of their own loads, can open only the legal files of their own trucks and profile, and sees no truck notes. Arvin approves turning it on.'
export const ENV_OFF_NOTE = 'Switched off on the server (INVESTOR_DOCUMENT_PRIVACY_OFF). The switch below has no effect until that is removed.'
export const REPAIR_LABEL = 'Save as off'
export const DAMAGED_NOTE = `The saved setting is damaged, so the app can't tell whether this is on or off. "${REPAIR_LABEL}" repairs it.`
export const DAMAGED_EFFECT = "Until then, investors can't open their load documents or legal files, and see no truck notes."

// The panel's switches, in order. Each is stored, saved and answered on its own.
export const SWITCHES = [
  { url: SETTINGS_URL, title: TITLE, blurb: BLURB, envOffNote: ENV_OFF_NOTE, damagedEffect: DAMAGED_EFFECT },
  {
    url: '/api/admin/investor-read-only/settings',
    title: "Investors can't change trucks or legal files",
    blurb: "When on, an investor can't add a truck or upload or delete a legal document. Staff still can. Arvin approves turning it on.",
    envOffNote: 'Switched off on the server (INVESTOR_READ_ONLY_OFF). The switch below has no effect until that is removed.',
    damagedEffect: "Until then, investors can't add a truck or upload or delete a legal document.",
  },
]

// The answer as the panel keeps it: the switch, who changed it last, the server's emergency off, and
// whether the stored setting is damaged (the server answers neither on nor off).
export function readSettings(answer) {
  return { ...readSwitch(answer), envOff: Boolean(answer && answer.envOff === true), damaged: Boolean(answer && answer.enabled === null) }
}

export function stateWord(state) {
  if (state.damaged) return 'Damaged'
  return state.enabled ? 'On' : 'Off'
}

// The confirmation after a save. What is stored is not what applies while the server keeps it off.
export function savedText(title, state) {
  if (state.enabled && state.envOff) return `"${title}" is saved as on, but the server keeps it off.`
  return `"${title}" is ${state.enabled ? 'on' : 'off'}.`
}
