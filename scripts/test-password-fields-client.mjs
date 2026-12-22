#!/usr/bin/env node
// Users › Edit User's password fields (B21). A browser's saved-login autofill
// once put the signed-in admin's own password into another account's "New
// password" field, and Save reset that account to it.
//
//   §1 src/lib/passwordFields.js: both blank keeps the current password (no
//      password sent); one filled, or two that differ, cannot be saved; two
//      that match send that password; the hint under the pair
//   §2 the form, MOUNTED: both password fields are new-password fields that
//      open empty and hidden; Full Name and Email carry an autocomplete token
//      Chrome's autofill doesn't recognise (it ignores "off" for a name or an
//      email and offered the signed-in admin's own), and open with the edited
//      account's stored values; the edited account's username sits read-only
//      in an autocomplete="username" field, so no saved login can be dropped
//      into it; it is one <form>
//   §3 Save: enabled with both blank (and the update carries no password);
//      disabled while only one is filled (what autofill does) or the two
//      differ, with the hint; enabled once they match (and the update carries
//      that password); submitting with Enter while they differ sends nothing;
//      both fields are cleared when the dialog closes and on the next open
//   §4 the eye buttons: each shows and hides its own field, says which it
//      will do, and is a type="button" (it never submits)
//   §5 the Linked Driver help line, tied to its select
//   §6 the login page keeps autocomplete="username" / "current-password"
//   §7 the login page's eye button, MOUNTED: a type="button" beside the
//      password field that shows and hides it, says which it will do
//      (aria-label, aria-pressed), names the field (aria-controls), keeps the
//      value and puts the caret back, doesn't take focus on a press, and the
//      password is hidden again when Sign In (or Enter) sends it
//   §8 Users › Disable and Enable. The row rule (src/lib/accountSwitch.js):
//      Disable on an enabled Dispatcher that isn't you, Enable on any disabled
//      account, and the same answer as the server's own rules for every role.
//      The table, MOUNTED: who gets which button, the "Disabled"
//      label with when, by whom and why, both dialogs, the reason's limit (the
//      server's own), a refusal kept on screen, one request per answer. The
//      page and the store, MOUNTED: the two requests, the "unchanged" answer,
//      and a failed list reload that is not a failed disable
//
// No DOM, no server: the component is compiled from its .vue file and mounted
// on an in-memory renderer. Vue comes from client/node_modules; the component
// from LOGISX_ROOT (default: this checkout).
//   node scripts/test-password-fields-client.mjs
//   LOGISX_ROOT=/path/to/base node scripts/test-password-fields-client.mjs   # a base checkout: fails
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath, pathToFileURL } from 'url'
import { serverSource } from './lib/server-source.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HERE = path.join(__dirname, '..')
const ROOT = process.env.LOGISX_ROOT || HERE
const CLIENT_DIR = path.join(HERE, 'client')

let pass = 0
const failures = []
function ok(name, cond) {
  if (cond) { pass++; return }
  failures.push(name)
  console.log(`  FAIL  ${name}`)
}

const clientRequire = createRequire(path.join(CLIENT_DIR, 'package.json'))
const Vue = clientRequire('vue')
const { parse, compileScript } = clientRequire('vue/compiler-sfc')
// vModelText asks whether a mounted input has focus when the model changes
// under it (el.getRootNode(), then instanceof Document / ShadowRoot); there is
// no DOM here, so nothing ever has focus.
globalThis.document = globalThis.document || { activeElement: null, addEventListener() {}, removeEventListener() {} }
globalThis.Document = globalThis.Document || class Document {}
globalThis.ShadowRoot = globalThis.ShadowRoot || class ShadowRoot {}

// The autocomplete field names a browser fills from its own records (HTML's
// autofill field names), plus "on" and "off", which Chrome's address autofill
// ignores. A token outside this list is one Chrome doesn't fill.
const AUTOFILL_TOKENS = new Set([
  'on', 'off', 'name', 'honorific-prefix', 'given-name', 'additional-name', 'family-name', 'honorific-suffix',
  'nickname', 'username', 'new-password', 'current-password', 'one-time-code', 'organization-title', 'organization',
  'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level4', 'address-level3',
  'address-level2', 'address-level1', 'country', 'country-name', 'postal-code', 'cc-name', 'cc-given-name',
  'cc-additional-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type',
  'transaction-currency', 'transaction-amount', 'language', 'bday', 'bday-day', 'bday-month', 'bday-year', 'sex',
  'url', 'photo', 'tel', 'tel-country-code', 'tel-national', 'tel-area-code', 'tel-local', 'tel-local-prefix',
  'tel-local-suffix', 'tel-extension', 'email', 'impp', 'webauthn',
])
const notAutofilled = (el) => {
  const value = el && typeof el.props.autocomplete === 'string' ? el.props.autocomplete.trim().toLowerCase() : ''
  return value !== '' && !AUTOFILL_TOKENS.has(value.split(/\s+/).pop())
}

const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }

// Compile a committed SFC's <script setup> + <template> into a component.
// Imports come from `overrides` first; a .vue import becomes an empty stub; a
// relative .js import is loaded from ROOT. Static hoisting is off: a long
// static run (the login page's brand panel) would otherwise become an HTML
// string that only a DOM renderer can insert.
async function compileComponent(rel, overrides = {}) {
  const file = path.join(ROOT, rel)
  if (!fs.existsSync(file)) throw new Error(`${rel} does not exist`)
  const dir = path.dirname(file)
  const { descriptor } = parse(fs.readFileSync(file, 'utf8'), { filename: path.basename(file) })
  let body = compileScript(descriptor, { id: path.basename(file), inlineTemplate: true, templateOptions: { compilerOptions: { hoistStatic: false } } }).content
  const specs = []
  body = body.replace(/^import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, names, q, spec) => {
    specs.push(spec)
    const binds = names.split(',').map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/\s+as\s+/, ': '))
    return `const { ${binds.join(', ')} } = __deps[${JSON.stringify(spec)}];`
  })
  body = body.replace(/^import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\2;?[ \t]*$/gm, (_, name, q, spec) => {
    specs.push(spec)
    return `const ${name} = __deps[${JSON.stringify(spec)}].default;`
  })
  body = body.replace(/^export default\s*/m, 'return ')
  if (/^\s*(import|export)\s/m.test(body)) throw new Error(`${rel}: an import/export this harness cannot map`)
  const deps = { vue: Vue }
  for (const spec of specs) {
    if (spec === 'vue') continue
    if (spec in overrides) deps[spec] = overrides[spec]
    else if (spec.endsWith('.vue')) deps[spec] = { default: Vue.defineComponent({ name: path.basename(spec, '.vue'), render: () => null }) }
    else deps[spec] = await import(pathToFileURL(path.join(dir, spec.endsWith('.js') ? spec : `${spec}.js`)).href)
  }
  return new Function('__deps', body)(deps)
}

// An in-memory renderer: elements are plain objects holding their props and
// listeners, a Teleport to "body" lands in `body`, and v-model works through
// the listeners it registers.
function mountInMemory(Comp, props) {
  const node = (type, tag) => Vue.markRaw({
    type, tag, children: [], parent: null, props: {}, text: '', value: '', listeners: {},
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn) },
    removeEventListener(ev, fn) { this.listeners[ev] = (this.listeners[ev] || []).filter((f) => f !== fn) },
    getRootNode() { return {} },
    focus() {},
    get options() { return this.children.filter((c) => c.tag === 'option') },
  })
  const ops = {
    insert(child, parent, anchor) {
      if (child.parent) ops.remove(child)
      const i = anchor ? parent.children.indexOf(anchor) : -1
      if (i >= 0) parent.children.splice(i, 0, child); else parent.children.push(child)
      child.parent = parent
    },
    remove(child) {
      const p = child.parent
      if (!p) return
      const i = p.children.indexOf(child)
      if (i >= 0) p.children.splice(i, 1)
      child.parent = null
    },
    createElement: (tag) => node('el', tag),
    createText: (t) => Object.assign(node('text'), { text: t }),
    createComment: (t) => Object.assign(node('comment'), { text: t }),
    setText(n, t) { n.text = t },
    setElementText(el, t) { el.children = []; if (t) ops.insert(Object.assign(node('text'), { text: t }), el) },
    parentNode: (n) => n.parent,
    nextSibling(n) { const p = n.parent; if (!p) return null; return p.children[p.children.indexOf(n) + 1] || null },
    querySelector: (sel) => (sel === 'body' ? body : null),
    setScopeId() {},
    patchProp(el, key, prev, next) {
      el.props[key] = next
      if (key === 'value') { el._value = next; el.value = next == null ? '' : next }
    },
  }
  const { createApp } = Vue.createRenderer(ops)
  const root = node('el', 'root')
  const body = node('el', 'body')
  const app = createApp(Comp, props)
  app.mount(root)
  const textOf = (n) => (n.type === 'text' ? n.text : n.type === 'el' ? n.children.map(textOf).join(' ') : '')
  const all = (n, pred, out = []) => { if (pred(n)) out.push(n); for (const c of n.children || []) all(c, pred, out); return out }
  return {
    root, body,
    text: () => `${textOf(root)} ${textOf(body)}`.replace(/\s+/g, ' ').trim(),
    findAll: (pred) => [...all(root, pred), ...all(body, pred)],
    find: (pred) => [...all(root, pred), ...all(body, pred)][0] || null,
    textOf: (n) => textOf(n).replace(/\s+/g, ' ').trim(),
    unmount: () => app.unmount(),
  }
}
const evt = () => ({ preventDefault() {}, stopPropagation() {}, target: null })
// Type into a mounted input the way a person (or autofill) does: set its value
// and fire its input event, which reaches both the listener v-model registered
// and any @input handler the template put on the element.
async function type(el, value) {
  el.value = value
  for (const fn of el.listeners.input || []) fn({ target: el })
  if (typeof el.props.onInput === 'function') el.props.onInput({ target: el })
  await drain()
}
async function click(el) {
  if (typeof el.props.onClick === 'function') el.props.onClick(evt())
  await drain()
}

// ══ §1 the pair's rule ════════════════════════════════════════════════════════
const libPath = path.join(ROOT, 'client', 'src', 'lib', 'passwordFields.js')
let lib = null
try { lib = await import(pathToFileURL(libPath).href) } catch { lib = null }
ok('§1 src/lib/passwordFields.js exists', !!lib)
if (lib) {
  const { passwordChange, passwordChangeHint } = lib
  const blank = passwordChange('', '')
  ok('§1 both blank: can save, keeps the current password, sends none', blank.canSave && blank.keepCurrent && blank.password === null)
  ok('§1 undefined counts as blank', passwordChange(undefined, null).keepCurrent)
  const onlyNew = passwordChange('Owner-Pass-1!', '')
  ok('§1 only the new field filled (what autofill does): cannot save', !onlyNew.canSave && onlyNew.mismatch && onlyNew.password === null)
  ok('§1 only the confirm field filled: cannot save', !passwordChange('', 'Owner-Pass-1!').canSave)
  ok('§1 two that differ: cannot save', !passwordChange('Abc-1234!', 'Abc-1234?').canSave)
  ok('§1 two that differ only in case: cannot save', !passwordChange('Abc-1234!', 'abc-1234!').canSave)
  const same = passwordChange('Abc-1234!', 'Abc-1234!')
  ok('§1 two that match: can save, and that password is sent', same.canSave && !same.keepCurrent && same.password === 'Abc-1234!')
  ok('§1 hint: none while both blank or matching', passwordChangeHint('', '') === '' && passwordChangeHint('Abc-1234!', 'Abc-1234!') === '')
  ok('§1 hint: asks for the confirmation while it is empty', passwordChangeHint('Abc-1234!', '') === 'Type the new password again to confirm it.')
  ok('§1 hint: says they differ', passwordChangeHint('Abc-1234!', 'Abc') === "The passwords don't match.")
}

// ══ §2-§5 the form, mounted ═══════════════════════════════════════════════════
const iconStub = (name) => Vue.defineComponent({ name, render: () => Vue.h('svg', { 'data-icon': name }) })
const OVERRIDES = {
  '@/utils/datetime': { fmtAppDate: (v) => String(v), fmtTimestamp: (v) => String(v) },
  'lucide-vue-next': { Eye: iconStub('Eye'), EyeOff: iconStub('EyeOff') },
}
let UserTable = null
try { UserTable = await compileComponent('client/src/components/users/UserTable.vue', OVERRIDES) } catch (err) { ok(`§2 UserTable compiles in this harness (${err.message})`, false) }
if (UserTable) {
  // The page hands the table a saveUser(payload) that resolves once the server
  // accepted the edit (UsersView.vue). Each scenario decides how it answers.
  const updates = []
  let answer = () => Promise.resolve()
  const saveUser = (p) => { updates.push(p); return answer(p) }
  const USERS = [{ id: 7, Username: 'second.admin', Role: 'Super Admin', DriverName: '', Email: 'second@example.test', FullName: 'Second Admin' }]
  const m = mountInMemory(UserTable, { users: USERS, driverNames: ['Driver A'], saveUser, switchAccount: async () => {} })
  await drain()
  const edit = m.find((n) => n.tag === 'button' && n.props.class === 'btn-edit')
  ok('§2 setup: the Edit button renders', !!edit)
  if (edit) await click(edit)
  const byId = (id) => m.find((n) => n.tag === 'input' && n.props.id === id)
  const currentForm = () => m.find((n) => n.tag === 'form')
  const submit = async () => { const f = currentForm(); if (f) f.props.onSubmit(evt()); await drain() }
  const form = currentForm()
  const newPw = byId('edit-user-new-password')
  const confirmPw = byId('edit-user-confirm-password')
  const email = m.find((n) => n.tag === 'input' && n.props.type === 'email')
  const fullName = m.find((n) => n.tag === 'input' && n.props.placeholder === 'e.g. John Smith')
  const username = m.find((n) => n.tag === 'input' && n.props.autocomplete === 'username')
  const save = () => m.find((n) => n.tag === 'button' && m.textOf(n) === 'Save')
  const toggles = () => m.findAll((n) => n.tag === 'button' && /^(Show|Hide) password$/.test(String(n.props['aria-label'] || '')))
  const hint = () => { const p = m.find((n) => n.tag === 'p' && n.props.id === 'edit-user-password-hint'); return p ? m.textOf(p) : null }

  // §2 the fields
  ok('§2 the dialog is one <form> that submits through the guarded save', !!form && typeof form.props.onSubmit === 'function' && form.props.autocomplete === 'off')
  ok('§2 "New password" is a new-password field', !!newPw && newPw.props.autocomplete === 'new-password')
  ok('§2 "Confirm new password" exists and is a new-password field', !!confirmPw && confirmPw.props.autocomplete === 'new-password')
  ok('§2 both open empty and hidden', !!newPw && !!confirmPw && newPw.value === '' && confirmPw.value === '' && newPw.props.type === 'password' && confirmPw.props.type === 'password')
  ok(`§2 Full Name carries a token Chrome's autofill doesn't fill (${fullName && fullName.props.autocomplete})`, notAutofilled(fullName))
  ok(`§2 Email carries a token Chrome's autofill doesn't fill (${email && email.props.autocomplete})`, notAutofilled(email))
  ok('§2 Email and Full Name open with the edited account\'s stored values', !!email && email.value === 'second@example.test' && !!fullName && fullName.value === 'Second Admin')
  ok('§2 the edited account\'s username is a read-only autocomplete="username" field (no saved login can be dropped in)',
    !!username && username.props.readonly !== undefined && username.props.readonly !== false && username.props.value === 'second.admin' && username.props.tabindex === '-1')
  ok('§2 no existing password is ever put in a field', !m.findAll((n) => n.tag === 'input' && /password/.test(String(n.props.autocomplete))).some((n) => n.value))

  if (newPw && confirmPw && save()) {
    // §3 Save
    ok('§3 both blank: Save is enabled, and it is the form\'s submit button', !save().props.disabled && save().props.type === 'submit')
    await submit()
    ok('§3 both blank: the update carries no password (the current one is kept)', updates.length === 1 && !('password' in updates[0].data) && updates[0].id === 7)
    if (edit) await click(edit)
    const n2 = byId('edit-user-new-password')
    const c2 = byId('edit-user-confirm-password')
    await type(n2, 'Owner-Pass-1!')
    ok('§3 only "New password" filled (what autofill does): Save is disabled', save().props.disabled === true)
    ok('§3 ...and the form asks for the confirmation', hint() === 'Type the new password again to confirm it.')
    const before = updates.length
    await submit()
    ok('§3 ...and submitting anyway (Enter) sends nothing', updates.length === before)
    await type(c2, 'Owner-Pass-1?')
    ok('§3 two that differ: Save is disabled, and the form says so', save().props.disabled === true && hint() === "The passwords don't match.")
    ok('§3 ...and the confirm field is marked invalid', c2.props['aria-invalid'] === true)
    await type(c2, 'Owner-Pass-1!')
    ok('§3 two that match: Save is enabled, no hint', !save().props.disabled && hint() === '')
    await submit()
    ok('§3 ...and the update carries that password', updates.length === before + 1 && updates[updates.length - 1].data.password === 'Owner-Pass-1!')
    ok('§3 ...and the dialog closes', !byId('edit-user-new-password'))
    if (edit) await click(edit)
    ok('§3 the next open starts empty again', byId('edit-user-new-password').value === '' && byId('edit-user-confirm-password').value === '')
    await type(byId('edit-user-new-password'), 'Typed-Then-Cancelled-1!')
    const cancel = m.find((n) => n.tag === 'button' && m.textOf(n) === 'Cancel')
    ok('§3 Cancel is a type="button"', !!cancel && cancel.props.type === 'button')
    if (cancel) await click(cancel)
    if (edit) await click(edit)
    ok('§3 a cancelled password is gone on the next open', byId('edit-user-new-password').value === '' && !save().props.disabled)

    // §3b the dialog waits for the server: it closes only on success, and a
    // refusal is shown inline, under the password fields, with what was typed
    // kept (so the admin fixes it instead of reopening and retyping).
    const saveError = () => { const p = m.find((n) => n.tag === 'p' && n.props.id === 'edit-user-save-error'); return p ? m.textOf(p) : '' }
    const refuse = (status, code, message) => () => Promise.reject(Object.assign(new Error(message), { status, code, data: { code, error: message } }))
    const fill = async (pw) => {
      if (!byId('edit-user-new-password') && edit) await click(edit)
      await type(byId('edit-user-new-password'), pw)
      await type(byId('edit-user-confirm-password'), pw)
    }
    const valueOf = (id) => (byId(id) ? byId(id).value : null)
    let release = null
    answer = () => new Promise((resolve, reject) => { release = { resolve, reject } })
    await fill('Pending-Pass-1!')
    const sentBefore = updates.length
    await submit()
    ok('§3b while the save is in flight: the dialog stays open', !!byId('edit-user-new-password') && updates.length === sentBefore + 1)
    const busy = m.find((n) => n.tag === 'button' && n.props.type === 'submit')
    ok('§3b ...and its submit button is disabled and says so', !!busy && busy.props.disabled === true && m.textOf(busy) === 'Saving...')
    await submit()
    ok('§3b ...and a second submit sends nothing more', updates.length === sentBefore + 1)
    if (release) release.reject(Object.assign(new Error('Password must include an uppercase letter.'), { status: 400, code: 'PASSWORD_WEAK' }))
    await drain()
    ok('§3b a 400 PASSWORD_WEAK: the dialog stays open', !!byId('edit-user-new-password'))
    ok(`§3b ...the server's message is shown inline (${saveError()})`, saveError() === 'Password must include an uppercase letter.')
    const errAt = m.findAll((n) => n.tag === 'p').map((n) => n.props.id)
    ok('§3b ...under the password fields, before the buttons', errAt.indexOf('edit-user-password-hint') >= 0 && errAt.indexOf('edit-user-save-error') > errAt.indexOf('edit-user-password-hint'))
    const errP = m.find((n) => n.tag === 'p' && n.props.id === 'edit-user-save-error')
    ok('§3b ...announced as an alert', !!errP && errP.props.role === 'alert')
    ok('§3b ...what was typed is kept, and Save works again', valueOf('edit-user-new-password') === 'Pending-Pass-1!' && valueOf('edit-user-confirm-password') === 'Pending-Pass-1!' && !!save() && !save().props.disabled)
    answer = refuse(400, 'PASSWORD_IS_YOURS', 'This is your own password. Enter a new password for this user.')
    await submit()
    ok('§3b a 400 PASSWORD_IS_YOURS: the dialog stays open with that message', !!byId('edit-user-new-password') && saveError() === 'This is your own password. Enter a new password for this user.')
    ok('§3b ...and both password fields are emptied (they held the admin\'s own password)', valueOf('edit-user-new-password') === '' && valueOf('edit-user-confirm-password') === '')
    answer = refuse(409, 'CONCURRENT_MODIFICATION', 'This account was modified by another request while this one was in progress.')
    await submit()
    ok('§3b any other refusal also stays open and shows the server\'s message', !!byId('edit-user-new-password') && saveError().startsWith('This account was modified'))
    answer = () => Promise.reject(new Error(''))
    await submit()
    ok('§3b a failure with no message says the user was not saved', !!byId('edit-user-new-password') && saveError() === 'This user could not be saved. Try again.')
    answer = () => Promise.resolve()
    await fill('Accepted-Pass-1!')
    await submit()
    const last = updates[updates.length - 1]
    ok('§3b a success closes the dialog', !byId('edit-user-new-password') && !!last && last.data.password === 'Accepted-Pass-1!')
    if (edit) await click(edit)
    ok('§3b the next open shows no old error', saveError() === '')

    // A refusal's message goes as soon as either password field changes: it
    // speaks about what was typed, and stops being true once that changes.
    for (const [field, value] of [['edit-user-new-password', 'Retyped-1!'], ['edit-user-confirm-password', 'Retyped-1!'], ['edit-user-new-password', '']]) {
      answer = refuse(400, 'PASSWORD_WEAK', 'New password must be at least 8 characters')
      await fill('Short-1!')
      await submit()
      const shown = saveError()
      await type(byId(field), value)
      ok(`§3b after a refusal, changing ${field === 'edit-user-new-password' ? '"New password"' : '"Confirm new password"'}${value ? '' : ' to blank'} clears the server's message (${shown} -> ${saveError() || 'none'})`,
        shown === 'New password must be at least 8 characters' && saveError() === '' && !!byId('edit-user-new-password'))
    }
    answer = refuse(400, 'PASSWORD_WEAK', 'New password must be at least 8 characters')
    await fill('Short-1!')
    await submit()
    await type(byId('edit-user-new-password'), '')
    await type(byId('edit-user-confirm-password'), '')
    ok('§3b clearing both password fields after a refusal leaves no message, and Save keeps the current password', saveError() === '' && !save().props.disabled)
    await type(m.find((n) => n.tag === 'input' && n.props.placeholder === 'e.g. John Smith'), 'Second Admin B')
    answer = refuse(409, 'PERIOD_FINALIZED', 'That month is closed.')
    await submit()
    await type(m.find((n) => n.tag === 'input' && n.props.placeholder === 'e.g. John Smith'), 'Second Admin C')
    ok('§3b ...while editing another field leaves a refusal\'s message in place', saveError() === 'That month is closed.')
    answer = refuse(400, 'PASSWORD_IS_YOURS', 'This is your own password. Enter a new password for this user.')
    await fill('Own-Pass-1!')
    await submit()
    ok('§3b PASSWORD_IS_YOURS keeps its message although it empties the fields itself', saveError() === 'This is your own password. Enter a new password for this user.')
    answer = () => Promise.resolve()

    // §4 the eye buttons
    const t = toggles()
    ok(`§4 one eye button per password field (${t.length})`, t.length === 2)
    ok('§4 each is a type="button" that names the field it controls',
      t.length === 2 && t.every((b) => b.props.type === 'button') &&
      t[0].props['aria-controls'] === 'edit-user-new-password' && t[1].props['aria-controls'] === 'edit-user-confirm-password')
    ok('§4 each starts as "Show password", not pressed', t.length === 2 && t.every((b) => b.props['aria-label'] === 'Show password' && b.props['aria-pressed'] === false))
    if (t.length === 2) {
      await click(t[0])
      const after = toggles()
      ok('§4 the first shows "New password" only', byId('edit-user-new-password').props.type === 'text' && byId('edit-user-confirm-password').props.type === 'password')
      ok('§4 ...and now says "Hide password", pressed', after[0].props['aria-label'] === 'Hide password' && after[0].props['aria-pressed'] === true)
      await click(after[1])
      ok('§4 the second shows "Confirm new password"', byId('edit-user-confirm-password').props.type === 'text')
      await click(toggles()[0])
      ok('§4 clicking again hides it', byId('edit-user-new-password').props.type === 'password')
      const closer = m.find((n) => n.tag === 'button' && m.textOf(n) === 'Cancel')
      if (closer) await click(closer)
      if (edit) await click(edit)
      ok('§4 the next open starts hidden', byId('edit-user-new-password').props.type === 'password' && byId('edit-user-confirm-password').props.type === 'password')
    }
  }

  // §5 Linked Driver help
  const help = m.find((n) => n.tag === 'p' && n.props.id === 'edit-user-driver-help')
  const driverSelect = m.find((n) => n.tag === 'select' && n.props.id === 'edit-user-driver')
  ok('§5 the Linked Driver help line', !!help && m.textOf(help) === "Connects this login to a driver profile, so the user sees that driver's loads and pay.")
  ok('§5 ...tied to its select', !!driverSelect && driverSelect.props['aria-describedby'] === 'edit-user-driver-help')
  ok('§5 the Linked Driver field shows for a Super Admin account too (it stays for every role)', !!driverSelect && USERS[0].Role === 'Super Admin' && m.text().includes('Linked Driver'))
  m.unmount()
}

// ══ §3c the page's side of the wait ══════════════════════════════════════════
{
  const view = fs.readFileSync(path.join(ROOT, 'client', 'src', 'views', 'UsersView.vue'), 'utf8')
  const store = fs.readFileSync(path.join(ROOT, 'client', 'src', 'stores', 'users.js'), 'utf8')
  const fnAt = view.indexOf('async function saveUser({ id, data }) {')
  const fn = fnAt >= 0 ? view.slice(fnAt, view.indexOf('\n}\n', fnAt)) : ''
  ok('§3c UsersView hands the table its save as saveUser', /<UserTable\b[^>]*:save-user="saveUser"/.test(view) && !/@update="/.test(view))
  ok('§3c ...which awaits the save and lets a refusal reach the dialog (no catch around it)', fn.includes('await store.updateUser(id, data)') && !/\bcatch\s*\(/.test(fn.slice(0, fn.indexOf('toast('))))
  ok('§3c ...and reloads the list after a success without turning a failed reload into a failed save',
    /store\.loadUsers\(\)\.catch\(/.test(fn) && !/await store\.loadUsers\(\)/.test(fn))
  const upd = store.slice(store.indexOf('async updateUser(id, data) {'), store.indexOf('},', store.indexOf('async updateUser(id, data) {')))
  ok('§3c the store\'s updateUser is the save alone', upd.includes('await api.put(`/api/users/${id}`, data)') && !upd.includes('loadUsers'))
}

// ══ §6 the login page's autofill hints ═══════════════════════════════════════
const login = fs.readFileSync(path.join(ROOT, 'client', 'src', 'views', 'LoginView.vue'), 'utf8')
const loginForm = login.slice(login.indexOf('<!-- LOGIN FORM -->'), login.indexOf('</form>', login.indexOf('<!-- LOGIN FORM -->')))
ok('§6 login: the username field is autocomplete="username"', /v-model="loginForm\.username"[^>]*autocomplete="username"/.test(loginForm))
ok('§6 login: the password field is autocomplete="current-password"', /v-model="loginForm\.password"[^>]*autocomplete="current-password"/.test(loginForm))

// ══ §7 the login page's eye button, MOUNTED ══════════════════════════════════
{
  const logins = []
  const auth = { checkSetupNeeded: async () => false, login: async (username, password) => { logins.push({ username, password }) }, roleHome: '/' }
  let LoginView = null
  try {
    LoginView = await compileComponent('client/src/views/LoginView.vue', {
      'vue-router': { useRouter: () => ({ push() {}, replace() {} }) },
      '../stores/auth': { isLeavingPage: () => false, useAuthStore: () => auth },
      'lucide-vue-next': OVERRIDES['lucide-vue-next'],
    })
  } catch (err) { ok(`§7 LoginView compiles in this harness (${err.message})`, false) }
  if (LoginView) {
    const m = mountInMemory(LoginView, {})
    await drain()
    const pw = () => m.find((n) => n.tag === 'input' && n.props.autocomplete === 'current-password')
    const user = m.find((n) => n.tag === 'input' && n.props.autocomplete === 'username')
    const toggle = () => m.find((n) => n.tag === 'button' && /^(Show|Hide) password$/.test(String(n.props['aria-label'] || '')))
    const form = m.find((n) => n.tag === 'form')
    ok('§7 setup: the sign-in form renders', !!pw() && !!user && !!form)
    const t = toggle()
    ok('§7 the password field has an eye button', !!t)
    if (pw() && user && form && t) {
      const field = pw()
      ok('§7 it is a type="button" (it never submits) and keyboard reachable', t.props.type === 'button' && (t.props.tabindex == null || Number(t.props.tabindex) >= 0) && !t.props.disabled)
      ok('§7 the form\'s only submit button is Sign In', m.findAll((n) => n.tag === 'button' && n.props.type === 'submit').map((n) => m.textOf(n)).join('|') === 'SIGN IN')
      ok('§7 it names the field it controls, and sits in the field\'s box', !!field.props.id && t.props['aria-controls'] === field.props.id && t.parent === field.parent)
      ok('§7 it starts as "Show password", not pressed, with the field hidden', t.props['aria-label'] === 'Show password' && t.props['aria-pressed'] === false && field.props.type === 'password')
      ok('§7 the field asks for no spellcheck or capitals (it may be shown)', field.props.spellcheck === 'false' && field.props.autocapitalize === 'off')
      ok('§7 ...and no autocorrect, so iOS never changes a shown password', field.props.autocorrect === 'off')
      let prevented = false
      if (typeof t.props.onMousedown === 'function') t.props.onMousedown({ preventDefault() { prevented = true }, stopPropagation() {} })
      ok('§7 a mouse or touch press does not take focus from the field', prevented)

      await type(user, 'dispatch.one')
      await type(field, 'Typed-Pass-1!')
      const restored = []
      Object.assign(field, { selectionStart: 4, selectionEnd: 7, setSelectionRange: (a, b) => restored.push([a, b]) })
      globalThis.document.activeElement = field
      await click(t)
      ok('§7 a click shows the password', pw() === field && field.props.type === 'text')
      ok('§7 ...and now says "Hide password", pressed', toggle().props['aria-label'] === 'Hide password' && toggle().props['aria-pressed'] === true)
      ok('§7 ...the value is kept', field.value === 'Typed-Pass-1!')
      ok('§7 ...and the caret and selection are put back', restored.length === 1 && restored[0][0] === 4 && restored[0][1] === 7)
      await click(toggle())
      ok('§7 clicking again hides it', field.props.type === 'password' && toggle().props['aria-label'] === 'Show password' && toggle().props['aria-pressed'] === false)
      globalThis.document.activeElement = null
      restored.length = 0
      await click(toggle())
      ok('§7 with the focus elsewhere it still toggles, and moves no caret', field.props.type === 'text' && restored.length === 0)

      form.props.onSubmit(evt())
      await drain()
      ok('§7 Sign In sends the typed password while it is shown', logins.length === 1 && logins[0].username === 'dispatch.one' && logins[0].password === 'Typed-Pass-1!')
      ok('§7 ...and hides it again first', field.props.type === 'password' && toggle().props['aria-pressed'] === false)
      await click(toggle())
      if (typeof field.props.onKeydown === 'function') field.props.onKeydown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
      await drain()
      ok('§7 Enter in the shown field signs in too, and hides it', logins.length === 2 && logins[1].password === 'Typed-Pass-1!' && field.props.type === 'password')
    }
    m.unmount()
  }
  const loginSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'views', 'LoginView.vue'), 'utf8')
  ok('§7 phone width: the field may shrink, so the eye button is never pushed out of its box',
    /\.input-wrap input \{[^}]*min-width: 0;/.test(loginSrc) && /\.pw-toggle \{[^}]*flex-shrink: 0;/.test(loginSrc))
}

// ══ §8 Disable and Enable ════════════════════════════════════════════════════
{
  const serverRequire = createRequire(import.meta.url)
  const SERVER_RULES = serverRequire(path.join(ROOT, 'lib', 'account-disable.js'))
  const { REASON_MAX: SERVER_MAX, DISABLEABLE_ROLES, disableDecision, enableDecision } = SERVER_RULES
  const ME = { id: 1, username: 'boss_one', role: 'Super Admin' }
  const person = (id, Username, Role, more = {}) => ({ id, Username, Role, FullName: '', Email: '', Disabled: false, DisabledAt: null, DisabledBy: null, DisabledReason: null, ...more })
  const off = (more = {}) => ({ Disabled: true, DisabledAt: '2026-12-01T15:30:00.000Z', DisabledBy: { id: 1, username: 'boss_one' }, DisabledReason: 'left the company', ...more })
  const PEOPLE = [
    person(1, 'boss_one', 'Super Admin'),
    person(2, 'boss_two', 'Super Admin'),
    person(3, 'desk_one', 'Dispatcher'),
    person(4, 'desk_two', 'Dispatcher', off()),
    person(5, 'dan_driver', 'Driver'),
    person(6, 'ivy_invest', 'Investor'),
    person(7, 'boss_three', 'Super Admin', off({ DisabledBy: { id: 90, username: null }, DisabledReason: null })),
  ]

  // The row rule
  let rule = null
  try { rule = await import(pathToFileURL(path.join(ROOT, 'client', 'src', 'lib', 'accountSwitch.js')).href) } catch { rule = null }
  ok('§8 src/lib/accountSwitch.js exists', !!rule)
  if (rule) {
    const { accountSwitch, REASON_MAX } = rule
    ok('§8 rule: each row\'s button', PEOPLE.map((u) => accountSwitch(u, ME)).join('|') === '||disable|enable|||enable')
    ok('§8 rule: a Dispatcher row that is your own gets none, by id or by username as the server matches',
      accountSwitch(person(1, 'renamed', 'Dispatcher'), ME) === '' && accountSwitch(person(44, ' Boss_One ', 'Dispatcher'), ME) === '')
    ok('§8 rule: with nobody known to be signed in, no Disable', accountSwitch(PEOPLE[2], null) === '')
    ok('§8 rule: the limit is the server\'s', REASON_MAX === SERVER_MAX)

    // The buttons against the server's own decisions, role by role and both ways. The roles
    // and the protected list come from server.js, so a change there reaches these cases.
    const serverSrc = serverSource({ root: ROOT })
    const checked = /CREATE TABLE IF NOT EXISTS users \([^;]*?CHECK\(role IN \(([^)]*)\)\)/.exec(serverSrc)
    const roles = [...new Set([
      ...(checked ? [...checked[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : []),
      ...DISABLEABLE_ROLES,
      serverRequire(path.join(ROOT, 'lib', 'users-role-migration.js')).KPI_VIEWER_ROLE,
    ])]
    const listName = (/^const ACCOUNT_DISABLE_LIST = accountDisable\.(\w+);$/m.exec(serverSrc) || [])[1]
    const listed = SERVER_RULES[listName]
    ok(`§8 agreement: the account roles (${roles.join(', ')}) and the protected list (${listName}) are read from the server`,
      roles.length >= 5 && roles.every(Boolean) && !!listed && typeof listed.state === 'string')
    if (listed) {
      const facts = (role, disabledAt) => ({
        flagOn: true, actor: ME, actorLive: true, actorRow: { id: 1, role: 'Super Admin', disabled_at: null },
        target: { id: 50, username: 'someone', role, disabled_at: disabledAt }, otherEnabled: 5, listed,
      })
      const said = (d) => (d.refusal ? d.refusal.code : d.ok ? 'accepted' : 'unchanged')
      for (const role of roles) {
        const answer = said(disableDecision(facts(role, null)))
        const button = accountSwitch(person(50, 'someone', role), ME)
        ok(`§8 agreement: ${role}, enabled: the button (${button || 'none'}) matches the server (${answer})`,
          button === (answer === 'accepted' ? 'disable' : ''))
        const back = said(enableDecision(facts(role, '2026-12-01T15:30:00.000Z')))
        const backButton = accountSwitch(person(50, 'someone', role, off()), ME)
        ok(`§8 agreement: ${role}, disabled: the button (${backButton || 'none'}) matches the server (${back})`,
          backButton === (back === 'accepted' ? 'enable' : ''))
      }
    }
  }

  const ConfirmModal = await compileComponent('client/src/components/shared/ConfirmModal.vue')
  const Table = await compileComponent('client/src/components/users/UserTable.vue', {
    ...OVERRIDES,
    '@/utils/datetime': { fmtAppDate: (v) => String(v), fmtTimestamp: (v) => `<${v}>` },
    '../shared/ConfirmModal.vue': { default: ConfirmModal },
  })
  const buttons = (m, text) => m.findAll((n) => n.tag === 'button' && m.textOf(n) === text)
  const rowOf = (m, username) => m.find((n) => n.tag === 'tr' && m.textOf(n).includes(username))
  const inRow = (m, username, text) => { const row = rowOf(m, username); return buttons(m, text).find((b) => { let p = b; while (p && p !== row) p = p.parent; return !!p }) || null }
  const dialog = (m) => m.find((n) => n.props && n.props.role === 'dialog')
  const inDialog = (m, text) => buttons(m, text).find((b) => { let p = b; while (p && p !== dialog(m)) p = p.parent; return !!p }) || null
  const reasonBox = (m) => m.find((n) => n.tag === 'input' && n.props.id === 'disable-reason')
  const alertText = (m) => { const p = m.find((n) => n.props && n.props.role === 'alert'); return p ? m.textOf(p) : '' }
  const refusal = (status, code, message) => Object.assign(new Error(message), { status, code, data: { code, error: message } })
  const OFF_SENTENCE = disableDecision({ flagOn: false }).refusal.error

  // The table
  const sent = []
  let reply = () => Promise.resolve()
  const m = mountInMemory(Table, { users: PEOPLE, driverNames: [], saveUser: async () => {}, currentUser: ME, switchAccount: (p) => { sent.push(p); return reply(p) } })
  await drain()
  const who = (text) => PEOPLE.filter((u) => inRow(m, u.Username, text)).map((u) => u.Username).join('|')
  ok(`§8 table: Disable shows on the enabled Dispatcher only (${who('Disable') || 'none'})`, who('Disable') === 'desk_one')
  ok(`§8 table: Enable shows on every disabled account (${who('Enable') || 'none'})`, who('Enable') === 'desk_two|boss_three')
  const chips = m.findAll((n) => n.tag === 'span' && m.textOf(n) === 'Disabled' && /\baccount-chip\b/.test(String(n.props.class)))
  ok('§8 table: only the disabled rows carry the "Disabled" label', chips.length === 2)
  ok('§8 table: the label says when, by whom and why, in the app zone\'s format',
    chips.length === 2 && chips[0].props.title === 'Disabled <2026-12-01T15:30:00.000Z> by boss_one: left the company')
  ok('§8 table: ...and leaves out what the server doesn\'t hold (a removed account, no reason)',
    chips.length === 2 && chips[1].props.title === 'Disabled <2026-12-01T15:30:00.000Z> by account #90')

  const disableBtn = inRow(m, 'desk_one', 'Disable')
  const enableBtn = inRow(m, 'desk_two', 'Enable')
  ok('§8 setup: a Disable and an Enable button to press', !!disableBtn && !!enableBtn)
  if (disableBtn && enableBtn) {
    ok('§8 each button\'s name says which account', disableBtn.props['aria-label'] === 'Disable desk_one' && enableBtn.props['aria-label'] === 'Enable desk_two')

    // The Disable dialog
    await click(disableBtn)
    const text = dialog(m) ? m.textOf(dialog(m)) : ''
    ok('§8 disable: a dialog opens and nothing is sent yet', !!dialog(m) && sent.length === 0)
    ok(`§8 disable: it names the account and says what happens (${text})`,
      text.includes('Disable desk_one?') && /signed out everywhere at once/.test(text) && /can't sign in until a Super Admin enables/.test(text) && /records are kept/.test(text))
    const label = m.find((n) => n.tag === 'label' && n.props.for === 'disable-reason')
    ok('§8 disable: the reason box has a label that says it is optional', !!reasonBox(m) && !!label && /Reason/.test(m.textOf(label)) && /optional/.test(m.textOf(label)))
    ok('§8 disable: the box stops at the server\'s limit', !!reasonBox(m) && Number(reasonBox(m).props.maxlength) === SERVER_MAX)
    await type(reasonBox(m), 'x'.repeat(SERVER_MAX))
    ok('§8 disable: ...and counts what is typed', m.textOf(dialog(m)).includes(`${SERVER_MAX} of ${SERVER_MAX} characters`))
    await click(inDialog(m, 'Cancel'))
    ok('§8 disable: Cancel closes it and sends nothing', !dialog(m) && sent.length === 0)
    await click(disableBtn)
    ok('§8 disable: the next open starts with an empty reason', !!reasonBox(m) && reasonBox(m).value === '')

    // One request per answer
    let settle = null
    reply = () => new Promise((resolve, reject) => { settle = { resolve, reject } })
    await type(reasonBox(m), 'left the company')
    const go = inDialog(m, 'Disable')
    go.props.onClick(evt())
    go.props.onClick(evt())
    await drain()
    ok('§8 disable: a double click sends one request, with the account and the reason',
      sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify({ id: 3, action: 'disable', reason: 'left the company' }))
    ok('§8 disable: while it waits the button says so', !!inDialog(m, 'Disabling...'))
    if (inDialog(m, 'Disabling...')) await click(inDialog(m, 'Disabling...'))
    await click(inDialog(m, 'Cancel'))
    ok('§8 disable: ...a third click sends nothing, and the dialog stays until the answer', sent.length === 1 && !!dialog(m))

    // A refusal
    settle.reject(refusal(403, 'ACCOUNT_DISABLE_OFF', OFF_SENTENCE))
    await drain()
    ok(`§8 refusal: the switch being off is shown in the server's words, as an alert (${alertText(m)})`, alertText(m) === OFF_SENTENCE && OFF_SENTENCE.length > 0)
    ok('§8 refusal: the dialog stays open with the reason kept', !!dialog(m) && reasonBox(m).value === 'left the company')
    reply = () => Promise.reject(refusal(409, 'CANNOT_DISABLE_SELF', 'You cannot disable your own account. Ask another Super Admin to do it.'))
    await click(inDialog(m, 'Disable'))
    ok('§8 refusal: it can be sent again, and the new answer replaces the old', sent.length === 2 && alertText(m).startsWith('You cannot disable your own account.'))
    reply = () => Promise.reject(new Error(''))
    await click(inDialog(m, 'Disable'))
    ok('§8 refusal: a failure with no message still says something', !!dialog(m) && alertText(m).length > 0)
    reply = () => Promise.resolve()
    await click(inDialog(m, 'Disable'))
    ok('§8 disable: a success closes the dialog', !dialog(m))
    await click(disableBtn)
    ok('§8 disable: the next open shows no old refusal and no old reason', alertText(m) === '' && reasonBox(m).value === '')
    await click(inDialog(m, 'Disable'))
    ok('§8 disable: the reason stays optional', sent[sent.length - 1].action === 'disable' && sent[sent.length - 1].reason === '' && !dialog(m))

    // The Enable dialog
    const before = sent.length
    await click(enableBtn)
    const enableText = dialog(m) ? m.textOf(dialog(m)) : ''
    ok(`§8 enable: it asks first, naming the account (${enableText})`, enableText.includes('Enable desk_two?') && sent.length === before)
    ok('§8 enable: it repeats when, by whom and why, for touch and keyboard', enableText.includes('Disabled <2026-12-01T15:30:00.000Z> by boss_one: left the company'))
    ok('§8 enable: it asks for no reason', !reasonBox(m))
    reply = () => Promise.reject(refusal(401, 'SESSION_ENDED', 'Your session has ended. Sign in again.'))
    await click(inDialog(m, 'Enable'))
    ok('§8 enable: a refusal is kept on screen too', !!dialog(m) && alertText(m) === 'Your session has ended. Sign in again.')
    reply = () => Promise.resolve()
    await click(inDialog(m, 'Enable'))
    ok('§8 enable: a success closes the dialog', !dialog(m) && sent[sent.length - 1].id === 4 && sent[sent.length - 1].action === 'enable')
  }
  m.unmount()

  // The page and the store
  const calls = []
  const toasts = []
  let listFails = false
  let switchAnswer = { success: true }
  const api = {
    get: async (url) => {
      calls.push(`GET ${url}`)
      if (url === '/api/users' && listFails) throw new Error('Request failed (502)')
      return url === '/api/users' ? { users: PEOPLE } : { headers: [], data: [] }
    },
    post: async (url, body) => { calls.push(`POST ${url} ${JSON.stringify(body)}`); return switchAnswer },
  }
  const pinia = clientRequire('pinia')
  pinia.setActivePinia(pinia.createPinia())
  const storeSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'stores', 'users.js'), 'utf8')
    .replace(/^import .*$/gm, '').replace('export const useUsersStore =', 'return')
  const useUsersStore = new Function('defineStore', 'useApi', storeSrc)(pinia.defineStore, () => api)
  const slot = Vue.defineComponent({ inheritAttrs: false, setup: (_, { slots }) => () => (slots.default ? slots.default() : null) })
  const Page = await compileComponent('client/src/views/UsersView.vue', {
    '../stores/users': { useUsersStore },
    '../stores/auth': { useAuthStore: () => ({ user: ME }) },
    '../composables/useToast': { useToast: () => ({ show: (msg, kind = 'success') => toasts.push(`${kind}: ${msg}`) }) },
    '../composables/useSocketRefresh': { useSocketRefresh() {} },
    '../components/users/UserTable.vue': { default: Table },
    '@/components/ui/card': { Card: slot, CardContent: slot },
  })
  const page = mountInMemory(Page, {})
  await drain()
  const store = useUsersStore()
  const listLoads = () => calls.filter((c) => c === 'GET /api/users').length
  const run = async (username, action) => { await click(inRow(page, username, action)); if (inDialog(page, action)) await click(inDialog(page, action)) }
  const ready = !!inRow(page, 'desk_one', 'Disable') && !!inRow(page, 'desk_two', 'Enable')
  ok('§8 page: it hands the table the signed-in person, so the buttons show', ready)
  if (ready) {
    let skeleton = false
    const stop = Vue.watch(() => store.isLoading, (v) => { if (v) skeleton = true }, { flush: 'sync' })
    let loads = listLoads()
    await click(inRow(page, 'desk_one', 'Disable'))
    await type(reasonBox(page), '  left the company ')
    await click(inDialog(page, 'Disable'))
    ok('§8 page: Disable posts the reason to the disable route', calls.includes('POST /api/users/3/disable {"reason":"left the company"}'))
    ok('§8 page: ...says so, closes the dialog and reloads the list once', toasts.join('|') === 'success: Account disabled' && !dialog(page) && listLoads() === loads + 1)
    toasts.length = 0
    await run('desk_two', 'Enable')
    ok('§8 page: Enable posts to the enable route and says so', calls.some((c) => c.startsWith('POST /api/users/4/enable')) && toasts.join('|') === 'success: Account enabled')

    toasts.length = 0
    loads = listLoads()
    switchAnswer = { success: true, unchanged: true }
    await run('desk_one', 'Disable')
    ok(`§8 page: an account already disabled is said to be so, and the list reloads (${toasts.join('|')})`, toasts.join('|') === 'success: This account was already disabled' && !dialog(page) && listLoads() === loads + 1)
    toasts.length = 0
    await run('desk_two', 'Enable')
    ok('§8 page: ...and one already enabled', toasts.join('|') === 'success: This account was already enabled')

    toasts.length = 0
    switchAnswer = { success: true }
    listFails = true
    await run('desk_one', 'Disable')
    ok(`§8 page: a reload that fails after a disable still says the account was disabled (${toasts.join('|')})`,
      toasts[toasts.length - 1] === 'error: Account disabled, but the list could not be reloaded. Refresh the page.' && !dialog(page) && alertText(page) === '')
    ok('§8 page: every one of those reloads was quiet (the table never gave way to its skeleton)', !skeleton)
    stop()
  }
  page.unmount()
}

console.log(`\n${pass} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
