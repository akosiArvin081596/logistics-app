// Users › Disable and Enable: which button an account's row gets, and what the
// "Disabled" label says. The server is the gate (lib/account-disable.js) and its
// refusals show as they come; this only keeps a button off a row it always refuses.

// The reason's limit, as on the server (REASON_MAX there).
export const REASON_MAX = 200

// The roles the server accepts a disable for today. It refuses every Super Admin while
// it reads no protected-account list: add 'Super Admin' here once it reads one.
const DISABLE_ROLES = ['Dispatcher']

const fold = (name) => String(name || '').trim().toLowerCase()

// The server's own test: the same id, or the same username.
function isSelf(user, me) {
  return Number(user.id) === Number(me.id) || (!!fold(me.username) && fold(user.Username) === fold(me.username))
}

// 'disable', 'enable' or '' (no button) for one row of GET /api/users.
// `me` is the signed-in account; with nobody known, no Disable is offered.
export function accountSwitch(user, me) {
  if (user.Disabled) return 'enable'
  if (!me || isSelf(user, me)) return ''
  return DISABLE_ROLES.includes(user.Role) ? 'disable' : ''
}

// "Disabled Dec 1, 10:30 AM EST by boss_one: left the company", without the parts
// the server doesn't hold. `formatTime` is the shared app-zone formatter.
export function disabledNote(user, formatTime) {
  const by = user.DisabledBy
  const who = by ? ` by ${by.username || `account #${by.id}`}` : ''
  const why = user.DisabledReason ? `: ${user.DisabledReason}` : ''
  return `Disabled ${formatTime(user.DisabledAt)}${who}${why}`
}
