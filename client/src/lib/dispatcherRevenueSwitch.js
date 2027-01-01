// The "Dispatchers don't receive revenue totals" switch on Data issues (lib/dispatcher-revenue-switch.js
// on the server). Pure, so scripts/test-broker-contact-redaction.js reads it as the browser does.
export { readSettings, lastChangedText } from './cancelledLoadsSwitch.js'

export const SETTINGS_URL = '/api/admin/dispatcher-revenue/settings'
// The server announces a change on the dashboard's event, which open dashboards follow too.
export const CHANGED_EVENT = 'dashboard:changed'
export const TITLE = "Dispatchers don't receive revenue totals"
export const BLURB = "On: the server leaves the Total Revenue, Paid and Pending figures out of what it sends a Dispatcher's dashboard. "
  + 'Their screen looks the same, because it never showed them. Super Admins still get all three. '
  + "Each load's own payment is not affected."
