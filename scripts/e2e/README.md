# Browser end-to-end harness (`scripts/e2e/`)

Playwright (`playwright-core`) drives the real LogisX UI in Chrome for Testing. It signs in as each role, works through
the screens, captions every step on the page, screenshots it, and writes one verdict per step to a results table. In this
repo, "test" means this: a real browser run through the UI, headed so a person can watch, on a local server **and** on staging.

It is **not part of `npm run ci`** or of `ci.yml`, and it never runs on deploy. It is its own npm package (`package.json`
here): the root install, `ci.yml` and the deploy never install it, and `scripts/run-unit-tests.js` only runs the top-level
`scripts/test-*` / `check-*` files. Its own workflow, `.github/workflows/e2e.yml`, runs the sections the made-up seed
supports on every PR into `main` and every push to `main`, on made-up data only (see "CI").

What it covers today, by section (`ONLY` picks them):

- **Trucks (steps 1–12, R1–R16).** Truck photos and drivers' identity files are stored and served only as what their
  bytes are. Truck amounts are validated (400 `INVALID_AMOUNT`) and cost edits audited. The Trucks forms keep their input
  through refreshes and refused saves. The photo, admin-fee and fuel limits hold, and the driver-file routes send the
  right cache headers (#393, #394). Round 3 (R12–R16): the unused driver-files route answers no files, hexadecimal
  amounts and unit numbers with control characters are refused, the driver's "has a photo" follows the stored bytes,
  and two renames to case variants of one unit number at the same moment leave one truck with it.
- **Sign-out / sign-in (S1–S7).** Account data does not survive a change of user in the same tab (#395). Sign-out ends
  on the app's own login form with no network and while the server is down. Other tabs stop showing the previous
  person: they follow a sign-out, leave for a clean `/login` when the session ends without one, and reload as the
  different person another tab signed in. `/login` after a confirmed sign-out renders without a session round-trip; a
  second tap on Sign In sends nothing.
- **Dispatcher data (D1–D3).** A Dispatcher's copies of the dashboard and of a load carry no broker/contact values, and
  the sheet reader (`GET /api/data`) is Super Admin only.
- **Maintenance notice (M1).** A popup dismissal in one tab belongs to the person who dismissed it. Local only, on a
  server booted with the notice on.
- **Money path (P1, E1, N1, N1b, F1, E2, B1, RC1).** Clearing a fixed-pay driver's daily rate in the Drivers Database
  stores 0 and leaves the other pay type's value alone (P1, local and staging). A driver's new expense carries the unit
  and owner of their truck when the truck stores a spacing variant of their name (E1). A rename on the Users page also
  moves the rows stored under a spacing variant of the old name (N1), and re-spelling an account onto the spacing its
  own directory row carries saves rather than being refused as a merge (N1b). An Active Loads edit writes only the cell
  that changed, so formula cells survive (F1). A Fuel expense stored under a percentage-paid driver's name with its
  space doubled is deducted from their pay on the Financials page (E2). The startup expense backfill stamps the truck
  onto an expense filed under a driver's own account spelling when the truck assignment covering it stores that name
  with a different spacing (B1, planted before boot). A rate-con import onto a load whose Payments Table row already exists writes only the cells that change, so
  text cells stay text (RC1). E1, N1, N1b, E2 and B1 are planted and local only. F1 and RC1 are SKIPPED in every run
  for now: they read a row's formulas and cell formats with the Google API, which the harness no longer reaches (see
  "Safety rails"). The names section (K1–K3) is SKIPPED for the same reason.
- **ELD link (L1–L3).** A truck added today, with no load in any finalized month, links to an ELD device and unlinks
  from the Trucks page even while months are finalized (L1, L2; local and staging). A linked truck whose own Job
  Tracking loads reach a finalized month is still refused (409 `PERIOD_FINALIZED`), over finalized months only: every
  one of them when a row of that truck has an unreadable date, otherwise just the months its loads reach (L3, local
  only; it writes back any link the refusal failed to protect). One sign-in; `ONLY=eldlink`.
- **Invoice editor (I1–I14b).** In the draft invoice editor (Dashboard → Completed → a delivered load → Draft Invoice
  Email), ORDER # takes any printable character but `<` and `>`, 80 max, and the SUBJECT the server builds carries it as
  typed (I2, I3). An optional NOTES box prints in a labelled "Notes" box beside the totals on the invoice PDF, only when
  it is non-empty, and never in the email body (I4–I6). Approve sends the note and the Order #, and Job Tracking is
  unchanged (I7); on a server with no mail target the load dialog then says no Gmail draft was created, never "Draft
  ready in Gmail" (I7r). A note saved on the approved draft record pre-fills the next editor and its dryRun PDF, and a
  preview sent with no notes key prints it too (I8, I8b, planted, local only); the pre-filled note is labelled as carried
  over until it is typed into (I8h). The server refuses a note over 500 characters, a note that is not text, and an Order # with `<` (I9).
  The Email message tab holds the message in an editable box, pre-filled with the generated text, above the read-only
  signature, logo and confidentiality notice, with To and Subject as before (I10); a typed one survives a tab switch and
  a re-render (I11), an empty one is refused on the form (I11b), and Reset brings the generated text back (I12). On a
  Bison load, whose message names the Order #, the Move # and the PO # (IB, local): the untouched message keeps its PO #
  sentence through the render of a field it does not name (I10c) and follows an Order # change (I10b), and a typed
  message that change leaves stale is flagged, holds Approve, and offers "Keep my message" and "Use the new message"
  (I11c). The server refuses an empty, too long or non-text message (I13), and the message it generates for a Bison load
  whose Order # could not be read does not name our load id as the Order # (I13f). With
  the fake Gmail (`E2E_FAKE_GMAIL=1`, local only), the Gmail draft carries the typed message exactly, line breaks
  included, above the unchanged signature, and is created read (`\Seen`), so the unread-mail poll that ingests rate-cons
  never takes it for one (I14); an unedited approve carries the generated message, also read (I14b).
  One sign-in; `ONLY=invoice`. The worktree needs the POD files linked (`E2E_LINK_PODS=1`, see `prep-worktree.sh`).
- **Investor terms (T0).** What a prospective investor is shown on `/invest` today: two test investors (`QA-TEST
  Investor A` / `B`) fill the application in fresh anonymous browsers, open the Master Participation & Management
  Agreement and the Commercial Vehicle Lease on the signature page, sign all three documents, and open both again from
  the review ("Signed — View Document"). Each preview PDF carries the default 50/50 terms and no `AMENDMENT`, and the
  master's §3.3 and the lease's §2.01 read the same for A and B. Nothing is submitted (the read-only W-9 check,
  `POST /api/public/investor-w9-check`, is let through as a non-write). No sign-in and no logins file; local and staging.
  `ONLY=terms STEPS=T0`.
- **Per-investor payment terms (T1–T11).** The Super Admin creates a split and a lease invite link on `/investors`
  (T1, T2; "2,000" is refused inline). An anonymous applicant who opens a link sees the terms read-only and the
  amendment in the preview PDFs, and the page never sends terms itself (T3–T5). Plain `/invest` is still T0's contract
  (T6). Terms cannot be changed through the API (T7). The lease application is submitted and its invite is used: the
  link then answers `INVITE_USED`, and `/investor-applications` shows the lease (T8; local, or `E2E_TERMS_SUBMIT=1`). A
  revoke stops a tab mid-flow (T9). The investor detail modal survives a list refresh (T10). An admin edit mid-flow
  clears the signatures (T11). Tc cleans up. Two sign-ins (the Super Admin and a throwaway test Investor). Local and
  staging. `ONLY=terms`, and see "The investor terms section" for why T0 and T1–T11 need two server processes.
- **Investor fixes (F1–F14).** Investor config writes (F1), legal documents across investors (F2), the admin fund and
  fuel targets (F3), the investor detail modal (F4, F5), acceptances that would collide with a record or an account:
  an Investor account's email is accepted over, any other role's is refused (F6), the application status select, its
  refusals and its notice for an existing account (F7), duplicate investor
  records (F8), previews of an id that is no investor (F9), the split shown in Admin Tools and in the investor's My
  Loads note (F10), the `/invest` help text (F11), the
  account-number eye, the Docs count and a refused delete's message (F12), the `/invest` thank-you after a reload
  (F13), and the public onboarding banking route (F14). FXc lists every failing resource as the run's own probe or
  the app's. Every actor is a `QA-TEST-INV-*` account, record or application the run creates and deletes (F6c's
  throwaway Driver account included).
  Local only (`DB_PATH`); three sign-ins; `ONLY=investorfixes`. Its F-numbers are its own: the money path's F1 is a
  different step.
- **Investor report (R1–R6, Rx).** The downloadable report and the tax CSV of one investor, as a Super Admin previewing
  their portal gets them, against PR #405's three choices (`lib/investor-report-options.js`). A junk date and a start
  after the end are refused with 400 `INVALID_DATE` / `INVALID_RANGE` before the ledger reconcile runs (R3). A
  one-month report's Investor Payout equals that month on the Payouts page (R1). A mid-month range covers the whole
  month: the period label, the note and Gross Revenue (R2). The tax CSV names the previewed investor, from the Tax
  Shield button and from `?as_user_id=` (R4a, R4b). A truck with no recorded purchase price makes the figures that
  need it "Not available", never `$0`, in the CSV (R4b) and the report (R5). The portal shows the whole-months hint
  under its date inputs (R6). Nothing is written but the preview's audit lines and the ledger's own refresh (Rx).
  Local and staging; one sign-in; `ONLY=report`. Its R-numbers are its own: the truck section's R1–R16 are different
  steps.
- **Lease payouts (LA–LH, LP, LS, LV, LW, LX, LY).** A QA-LEASE investor made through the real flows (a $2,000 lease invite, the
  applicant's `/invest` walk-through, the acceptance), given a profit, an idle and a loss month. With
  `INVESTOR_LEASE_PAYOUTS_ENABLED` off the split pays; on, the lease pays ($2,000 in the profit and loss months, $0 in the
  idle month under `INVESTOR_LEASE_DOWNTIME=unpaid`, $2,000 under `paid`, still $2,000 with the truck in Maintenance and
  $0 with it Inactive); a split investor's Payouts are unchanged. LS sets the status on the Trucks page: the form saves
  Maintenance, and refuses Inactive (409 `PERIOD_FINALIZED`, naming the truck's service payment in the finalized month
  LV closed), so the copy takes that one. A closed month is read twice with the flag on (LV):
  its row, created and finalized by the first read, still reads as the lease on the second, with no carried loss and
  lease wording on the Payouts page, the statement and the report. The months LV closed then keep exactly what they
  settled at through every later switch: the flag off (LE), the truck's status (LS), and downtime `paid` followed by the
  flag off again (LY), on the ledger, the portal, the Payouts console and page, the statement and the report, while the
  open months follow each switch.
  The admin side too: the invite form's lease warning (shown with the flag off, gone with it on) and an edit through
  the Payout Basis panel with its Change history line.
  The section restarts the server itself to switch the flag. Local only (`DB_PATH`); one sign-in; `ONLY=lease`. Its
  L-numbers are its own: the ELD-link section's L1–L3 are different steps.
- **Driver instructions (DI0–DI6).** The staff screen of the rate-con driver instructions: a Dispatcher opens an active
  load and sees the Driver instructions section; an edit holding the deny value is refused with the field kind only;
  Mark reviewed; a pending re-issue side by side and Keep current; the section at 390 x 844. Local only (`DB_PATH`), on a
  server booted with `E2E_DRIVER_INSTRUCTIONS_DENY=<an invented value>`; two sign-ins; `ONLY=instructions`. See "The
  driver instructions section", which also covers `instructions-screen.mjs`, the same steps on made-up data.

Beside the browser run, `payout-parity.mjs` compares every investor's payout figures between two builds, to the cent and
to the word (see "The payout parity check"), and `phone-layout.mjs` checks the load detail's header actions and the
Tracking page's Fuel & Route card at 390x844, 768x1024 and 1280x800 on made-up data, with no server.js, database or sign-in
(see "The phone layout check").

Every "Expected" column states the behaviour **after** the fix. A run on a build without it (a BEFORE baseline) is
expected to FAIL exactly the fix rows.

## Safety rails

- **Never production.** `e2e.mjs` refuses `app.logisx.com`. Staging, `staging-app.logisx.com`, is allowed.
  `boot-server.sh` refuses ports 3000 (production on the VPS) and 5173 (Vite), and any port already in use. It binds the
  server to 127.0.0.1.
- **The local data is made up by default.** `setup-db.cjs` with no `SOURCE_DB` builds the database from the app's own
  schema with invented records only (see `setup-db.cjs` below). Real data is used only on purpose: `SOURCE_DB` naming a
  database under `~/LogisX-replica/` (refused inside any checkout or worktree) gives a private copy of it, unsanitized,
  PII included. Either way the database, the logins, the screenshots, the results and the server logs all live in the
  **work dir**, which is created `0700` outside every checkout. The scripts refuse a database outside the work dir or a
  symlinked one. They also refuse a work dir that is inside a checkout, contains one, or is open to other users. A
  `SOURCE_DB` is only ever opened read-only, and it is copied with SQLite's backup API, never `cp`.
- **Verified on made-up data:** part 1 of the recipe below (`ONLY=trucks,dispatcher`: steps 1–12, R1–R16, D1–D3), all
  PASS on 2026-10-23. The other sections have not been run on the made-up database yet; until they are, a step that
  needs records the seed does not hold may FAIL or SKIP there.
- **No real settings file and no Google key, ever.** `prep-worktree.sh` links only the two `node_modules` folders.
  `boot-server.sh` refuses a worktree that holds a `.env` or a `service-account-key.json` (a file or a link), and it
  never reads either. There is no settings file: `boot-server.sh` puts every setting on the server's command line,
  made-up values only (no real key, sheet, folder, inbox or account; the fixture's book as `SPREADSHEET_ID`, a made-up
  archive book and session value, no Drive folder, no Google credentials path), and blanks every outbound credential
  and forces every integration and default-ON alert off. The server preloads `fake-google.cjs`: `require("googleapis")`
  answers a stand-in, dotenv loads nothing, and any read of a settings file or a Google key is refused and logged.
  `scripts/test-e2e-no-real-keys.js` (in `npm run check`) holds all of this.
- **What leaves the machine, and what does not.**
  - **Google Sheets and Drive: nothing.** The stand-in serves Sheets from `<db>.sheets.json`, a copy of the made-up
    fixture `fixtures/e2e-sheets.json` made beside the database at its first boot (lib/replica-sheets.js, the local
    replica's Sheets stub, does the reading and writing). `setup-db.cjs` removes the copy with the database, so a new
    database starts from a fresh one; a restart on the same database keeps what the run wrote. Every Drive call is
    refused (403). The key file is never opened and no token is ever requested. The server is given the fixture's book
    (`SPREADSHEET_ID=e2e-made-up-sheet`, whatever the caller exported) and a made-up archive book, so neither
    production's sheet nor its archive is ever named.
  - **Goes out: Maps calls that Google refuses.** Its Google Maps calls go out with the blanked key, and Google refuses
    them: the server log shows `Routes API HTTP error … 403` (`PERMISSION_DENIED`). A page that draws a map also asks
    Google for the Maps script, with the blank browser key.
  - **Does not go out:** no write to production, no mail (Gmail is blanked) and no pushes (the n8n webhook, Routemate,
    Linxup and ScanKit are blanked or off).
  - **The data.** By default both halves are made up: the database is `setup-db.cjs`'s made-up seed, whose driver
    (`QA E2E Driver One`) and truck (`QA-E2E-T1`) are the fixture's, and the loads come from the made-up fixture. With
    `SOURCE_DB` the database is a copy of real data while the loads are still the fixture's. Steps that look for a real
    load on the sheet (a delivered load with a POD, a Bison load, a load per driver) find the fixture's three `QA-E2E-`
    loads instead, and say so or SKIP.
  - **The rate-con Drive folder is never reached.** `server.js` has no default for `RATECON_DRIVE_FOLDER_ID`, and
    `boot-server.sh` blanks it like a key: the rate-con Drive features are off, no Drive call is made, and the server
    log carries one `[ratecon-drive]` warning at start saying so. `POST /api/loads/from-ratecon` (RC1) archives a
    rate-con to disk only for an attached PDF, and RC1 attaches none. It sends no addresses either, so the route makes
    no geocode or Distance Matrix call, and it never calls the Gemini extraction (`POST /api/loads/ratecon/extract`).
  - **The invoice section's draft calls do not ask Drive.** `POST /api/loads/:loadId/draft-invoice` (the `?dryRun=1`
    opens and I7's approve) looks for the load's rate-con in the Drive folder only when one is configured; with the
    setting blank it skips both Drive steps (by name and by content), and the draft goes on without a rate-con. The
    POD is read from disk (the linked files, see `prep-worktree.sh`), so the POD's own Drive fallback is not reached.
    Gemini is blanked, so nothing is extracted. Each invoice render (Chromium) loads the invoice template's Google Font.
  - **The email's logo is answered locally.** The email HTML names production's logo
    (`https://app.logisx.com/logo.avif`), which the Email message tab (I10–I14b) and the harness's own rendering of a
    captured draft would load. The invoice section's browser answers that one URL with the local server's `/logo.avif`
    and aborts anything else to that host, so the browser sends nothing to production.
  - **The fake Gmail (`E2E_FAKE_GMAIL=1`, I14 and I14b).** `boot-server.sh` gives the server obviously fake Gmail
    credentials (`e2e-fake@logisx.invalid`) and preloads `fake-gmail.cjs` into it. Every IMAP APPEND (a Gmail draft) is
    captured in `<work dir>/fake-gmail/`, in the server's own process, and every SMTP connection is refused before it
    opens: nothing reaches Gmail. The one thing a send would still put on the network is nodemailer's own DNS lookup of
    `smtp.gmail.com`, and nothing in the invoice section sends mail. The boot is refused when `fake-gmail.cjs` is
    missing, and the server is stopped when its log does not show the fake in place, because those credentials would
    otherwise be tried against the real Gmail.
- **Sheet writes land in the run's fixture copy only.** The lease section's LD adds one `QA-LEASE-` row through the
  app's own `POST /api/data` (LX deletes it by its load id), and any step that saves a load through the app writes
  `<db>.sheets.json`. The harness itself never opens a sheet: the lease section checks the server's log shows
  `fake-google.cjs` in place before LD writes.
- **SKIPPED: F1, RC1 and the names section (K1–K3).** Each read and restored a sheet row's formulas, its cells'
  entered types and their formats with the Google API and the main checkout's key. The harness no longer has a key,
  and the stand-in keeps a formula as its text and has no formats, so on it these steps would pass on any build.
  They record SKIP with that reason; porting them needs a stand-in that models formulas and formats. Their earlier
  code is in git history (before this change).
- **Passwords are never printed or written to a file.** They live in the macOS Keychain (service `logisx-e2e-local`,
  one account per login; `keychain.cjs`) and are read into memory when a run starts. The logins file (`0600`) holds
  names and ids only. The scripts print ids and booleans only.
- **Identity documents are masked** in saved screenshots (`MASK_PII`, on by default). The live headed page is not masked.
- **Stop by PID only.** `stop-server.sh` kills the one process `boot-server.sh` recorded. It does so only while that process
  is still a `server.js` running from the worktree it was booted from. Never `pkill`: other worktrees run servers too.

## Install

```bash
npm --prefix scripts/e2e ci      # playwright-core only, pinned; the root and client installs are untouched
```

- **Browser:** the Chrome for Testing that the app's own `puppeteer` dependency already downloaded to `~/.cache/puppeteer`.
  It is found with `puppeteer.executablePath()`. `CHROME_PATH` picks another binary. If it is missing, run
  `npx puppeteer browsers install chrome` in the main checkout.
- **Node:** run everything on `.nvmrc`'s version, 22.23.2. `better-sqlite3` is a native module built for that ABI, so on
  another Node the database scripts die with `NODE_MODULE_VERSION`. The scripts that need it warn when `node -v` differs.
  `eval "$(fnm env)"` does not work in a worktree, so prefix each command with `fnm exec --using=22.23.2`, as the recipes
  below do. The shell scripts also take `NODE_BIN`, the path of a `node` binary.

## Files

| File | What it is |
|---|---|
| `e2e.mjs` | The run. Captions every step on screen, screenshots it, and writes `results-<tag>.md`. |
| `paths.cjs` | Where everything is: this checkout, the main checkout, the installs, the work dir. Every other script resolves through it. `node scripts/e2e/paths.cjs work-dir` prints the work dir. It also holds the one copy of the private-directory rule (`assertPrivateDir()`: owned by this user, closed to group and other), which the work dir and the fake Gmail's capture folder are both held to. Requiring it has no effect, so the fake can load it while it is preloaded. |
| `setup-db.cjs` | Makes the run's database in the work dir with five logins: made-up by default (`seed-made-up.cjs`); a copy of a real database only when `SOURCE_DB` names one under `~/LogisX-replica/`. |
| `source-db.cjs` | The one rule for a real `SOURCE_DB` (`setup-db.cjs`, `payout-parity.mjs`): only under `~/LogisX-replica/`, never inside a checkout or worktree (symlinks resolved, any folder holding `.git`). |
| `seed-made-up.cjs` | The made-up database: the app's own schema (server.js booted once on an empty file), the five logins and the driver's truck, application and onboarding, all invented. |
| `plant-before-boot.cjs` | Plants what B1 needs in a copy BEFORE a server boots on it (one expense), or removes it (`--remove`). |
| `app-day.cjs` | The business day (`APP_TIMEZONE`, via `lib/app-time.js`) the made-up seed's assignment and B1's expense both take their day from, and that day's first instant. |
| `release-note.cjs` | The driver app's notice after a sign-in ("What's new", or a first-time driver's tour offer), which sits over the whole app until the driver answers it. Every flow that signs a Driver in through the login form calls it (`e2e.mjs`'s `login()` and `signInHere()`, `driver-walkthrough.mjs` off camera), and it answers as a driver would: I acknowledge, or Skip for now. It fails the step, by name, when the note or the offer stays up after its tap or the server doesn't take the answer. `driver-release-notices.mjs` tests the note itself and never calls it. |
| `verify-creds.cjs` | Confirms the logins file matches a copy. Prints booleans and ids only. |
| `prep-worktree.sh` | Makes a worktree bootable: links the main checkout's `node_modules` and `client/node_modules` (nothing else), then builds `client/dist`. With `E2E_LINK_PODS=1` it also links the main checkout's POD files into `uploads/`, for the invoice section. |
| `fake-google.cjs` | The Google stand-in `boot-server.sh` preloads into every server it boots: `googleapis` answers Sheets from the run's copy of `fixtures/e2e-sheets.json` and refuses Drive; dotenv loads nothing; a read of a `.env` or a Google key is refused and logged. |
| `fixtures/e2e-sheets.json` | The made-up Sheets book (Job Tracking with production's 26 headers, Payments Table, Job Details, Carrier Database; `QA-E2E-` loads only). Never written: each database gets its own copy. |
| `boot-server.sh` / `stop-server.sh` | Start a local server on a copy with every outbound effect off; stop exactly that PID. |
| `fake-gmail.cjs` | A stand-in for Gmail, preloaded into a server booted with `E2E_FAKE_GMAIL=1`: it captures each IMAP APPEND in the work dir and refuses SMTP. Its `readCapturedDrafts(dir)` reads the captures back (I14, I14b). |
| `ci-run.sh` | The whole CI run on the made-up seed, the same command locally and in `e2e.yml` (see "CI"). |
| `ci-gate.cjs` | The verdict on one part's `results-<tag>.md` for CI: fails on a FAIL row, a SKIP not on the part's allow list, no PASS, or a run never stamped finished. |
| `ci-keychain.cjs` | A stand-in for macOS's `security` for a run with no Keychain: service `logisx-e2e-ci` only, the run's generated passwords in a `0600` file inside the work dir. |
| `stored-format-audit.cjs` | Read-only tally of the stored truck photos and CDL files: data-URI label vs actual bytes. |
| `payout-parity.mjs` | Not a browser run: boots two builds on two identical private copies and compares every investor's payout answers between them (see "The payout parity check"). |
| `phone-layout.mjs` | A browser run on made-up data only: serves the built `client/dist` from its own static server and answers every `/api` request in the browser (see "The phone layout check"). The driver-instructions routes answer as with their flag off. |
| `instructions-screen.mjs` | The driver instructions staff screen on made-up data: the same static server and fixtures, with the instructions routes answered by PR 2's runtime in-process (see "The driver instructions section"). |
| `driver-instructions-screen.mjs` | The driver's own load instructions at 390 x 844 on made-up data: the driver app as a made-up Driver, with the driver route answered by PR 4's runtime in-process (see "The driver instructions section"). |
| `driver-fuel-screen.mjs` | The driver app's Fuel section with the driver gallons flag (DRIVER_FUEL_GALLONS_ENABLED) at 390 x 844 and 1280 x 800, and the driver's lines on Tracking's Fuel & Route card at 1280 x 800, on made-up data with the same static server (see "The driver fuel check"). |
| `driver-welcome.mjs` | The driver's "Welcome to the Team!" card at 375 x 667, 390 x 664 and 390 x 664 with a 125% font, on made-up data with the same static server: the card's top, close (x) and "Let's Get Started" are reachable (#569). |
| `driver-document-sign.mjs` | The driver's document-signing screen at the same sizes, on made-up data with the same static server, with the phone's toolbars simulated (vh 100 px taller than the window): the screen fits, and its close (x), Sign button and "Back to Documents" are reachable (#571). |
| `driver-emergency-contacts.mjs` | The emergency contacts item on the driver's onboarding lock screen (`EMERGENCY_CONTACTS_ENABLED`) at 375 x 667 and 390 x 664, on made-up data with the same static server: the item and the progress it counts in, one contact refused before anything is sent, the second contact saving and moving the signing step on, Edit reading the list again, and a refusal only the server gives shown in words. The contacts PUT is judged in-process by `lib/emergency-contacts.js`, the server's own rules. |
| `driver-emergency-contacts-profile.mjs` | Emergency contacts after onboarding (`EMERGENCY_CONTACTS_ENABLED`), on made-up data with the same static server: the driver's sign-in prompt at 375 x 667 and 390 x 664 ("Remind me later" writes no storage and it returns at a reload; "Add now" saves two; none for a moving truck or with the flag off), the Kit card's tel: links, and the office panel at 1280 x 800 and 390 x 844 as a Super Admin (Drivers page detail, edit and save through the staff route) and a Dispatcher (Fleet & Drivers dialog), hidden with the flag off. |
| `driver-videos.mjs` | The driver's "Training videos" card (`DRIVER_TRAINING_VIDEOS_ENABLED`) at 375 x 667, 390 x 664 and 390 x 664 with a 125% font, on made-up data with the same static server: where the card shows for each placement the payload names, the tap-to-load YouTube frame and its attributes, the YouTube link, the 16:9 frame (see "The driver training videos check"). |
| `driver-release-notices.mjs` | New-feature notices for drivers (`lib/driver-releases.js`, `DRIVER_RELEASE_NOTICES_ENABLED`) at 390 x 844 and 1280 x 800, on made-up data with the same static server: "What's new" right after a sign-in, confirmed with "I acknowledge" (the note stays until then, and the button shows it's working), "Show me" as the big blue button and its tour with no Skip, ending in an "I acknowledge" that saves and closes the note, a confirmation that can't be saved closing with its line, nothing new on a page already open, and no forced sign-out: every row counts the logout calls, and only a driver's own tap on Logout makes one. It proves a page already open and a driver with a load In Transit are left alone, and the login page says nothing about an update; also a note left unanswered, a page left open past its session, a moving truck's open page, a sign-in on a moving truck, a truck with no reading, a failed read of the release state, a failed Performance answer, a load's page open as the answer lands, the kill switch, a shared phone, a first-time driver, a Super Admin, a sign-in that lands on the lock screen, and the Drivers page's "Driver notices" record for a Super Admin (off with the switch, a line when it can't be read, a Driver sent away), with each notice's lines and tour steps and the whole app tour once, word for word from the list and the tour's own steps (1280 x 800). It saves the LIVE note's screens (the note, I acknowledge at work, the not-saved line, the record, at both sizes) to `SHOT_DIR`. |
| `past-performance.mjs` | Past Performance and the release that brings it, at 390 x 844 on made-up data with the same static server: the note with "Show me" as the big blue button and "I acknowledge" the smaller one under it, the release tour with no Skip ending in "I acknowledge" (saved, then the tour and the note close), the tab named Past Performance with this week on top and each past week's turns and "Driving hours: coming soon" under it, the "weren't counted" line, the Loads bar in each of its four colors (3.5, 5.5, 6, 8), and a moving truck's note, where Show me starts nothing and the note's own "I acknowledge" answers it. Screens go to `SHOT_DIR` (default `~/LogisX-replica/reports/cc/work/past-performance/screens`). |
| `personal-tab-screen.mjs` | The Personal tab on Expenses (Super Admin, read only) at 1280 x 800 and 390 x 844, on made-up data with the same static server and the receipt's week switched on: the sub-tab right after All Expenses, every line with the server's total, one driver picked (his lines, each row's short tag with the full sentence on hover, the reversed line left out of the total), the dates sent as from/to, the phone's cards with the full sentence, and a Dispatcher with no such tab and no request. `/api/expenses/personal/lines`, `/api/expenses/all` and the waiting list are answered by server.js's own routes lifted in-process (`scripts/lib/personal-world.js`). Screens go to `SHOT_DIR` (default `~/LogisX-replica/reports/cc/work/personal-tab/screens`). |
| `admin-driver-performance.mjs` | The dashboard's Driver Performance tab for a Super Admin, at 1280 x 800 (and its cards at 390 x 844) on made-up data with the same static server: the tab last, after Fleet & Drivers; each driver's row in the server's order with his own tab's words (this week's figure, pace word, bar color, what's left, last week's final figure); a row opening what counted this week and last and his past weeks with "Driving hours: coming soon"; "Not on the board" collapsed, then each name with its reason; "Board by unit", the board's tiles and periods in plain markup; no Vant rule on the page and the body still in DM Sans; no tab with the switch off (404) or for a Dispatcher, who never asks. Screens go to `SHOT_DIR` (default `~/LogisX-replica/reports/cc/work/admin-driver-performance/screens`). |
| `payroll-check-screen.mjs` | The before-payroll check's page (Super Admin, read only, `PAYROLL_CHECK_ENABLED`) at 1280 x 800 and 390 x 844, on made-up data with the same static server and the browser's clock pinned to the made-up world's (Sat Oct 17, 12:00 ET; September closed): Invoices' "Before-payroll check" link after one ask of the route with no week; the page's request for the last finished week, its eight Fridays, the server's totals, every item under its driver and week with its tag and the server's sentence, and the roll-up, as tables at 1280 and cards at 390 with no sideways scroll; at 390 x 844 and 360 x 780 the link wholly on screen, at least 40 px tall and opened by a tap, the Invoices header with no sideways scroll; at 1000 x 800 and 820 x 900 every Invoices header control wholly inside the header and the window, uncovered, and at 1280 x 800 the header still one row; another week picked; a closed week's 400 in the server's words; the month locks made unreadable for one request (the server's 503 words and Try again, then the lists back); with the switch off, no link and a "not switched on" page; a Dispatcher sent away from both with no link and no request; no write from any page. `/api/admin/payroll-check` is answered by server.js's own route and `payrollCheck()` lifted in-process (`scripts/lib/work-days-world.js`). Screens go to `SHOT_DIR` (default `~/LogisX-replica/reports/cc/work/payroll-check-page/screens`). |
| `eld-link-forward-screen.mjs` | An ELD link or swap counted from its instant forward (`ELD_LINK_FORWARD_ONLY_ENABLED`) on the Trucks page, at a true 1280 x 800 and a true 390 x 844 (isMobile, deviceScaleFactor 2), on made-up data with the same static server: T-101's unlink passes and its toast says from when it has no device; T-202's unlink, whose finalized-month load is still running, is refused in the narrowed stop's words under its row; T-101's link to D-11 says from when its readings come from D-11; the page never wider than the window. GET /api/trucks, the device picker and the two link routes are server.js's own, lifted in-process (`scripts/lib/work-days-world.js`). Screens go to `SHOT_DIR` (default `~/LogisX-replica/reports/cc/work/eld-swap-forward/pr-b/screens`). |
| `invoice-performance-page.mjs` | The weekly performance page on a driver's weekly invoice, on made-up data with the same static server: one invoice drawn by the app's own renderer (`lib/policy-renderer.js`, its Chromium) with the page `lib/invoice-performance-copy.js` words from the real rules, and a control drawn without it; the driver's View PDF (390 x 844) and the Super Admin's viewer on /invoices (1280 x 800) ask the same path and are served the same bytes; the PDF's text, page by page (`lib/pdf-shown-text.js`), holds every line of the page on one page after the invoice's own, which read as the control's. Screens go to `SHOT_DIR` (default `~/LogisX-replica/screens/invoice-performance-page`); the made-up PDF to the work dir. |
| `stale-chunk-reload.mjs` | A sidebar click in a tab opened before a deploy, on made-up data with the same static server answering 404 for one built file: the page opens after one full load (its script gone, one dropped request, its stylesheet gone, or on Back); a file missing for good gives one full load, then the "Couldn't load this page. Reload" notice (at 1280 x 800 and 390 x 844), whose button opens the page once the file is back; a file that fails after the user moved on, and pages whose files load, cause no full load. Not in CI. Screens go to `SHOT_DIR` (default `~/LogisX-replica/screens/stale-chunk-reload`). |
| `voice-notes.mjs` | Voice notes in Messages (client) on made-up data with the same static server: record and play on the dashboard, the driver app at 390 x 844 (truck moving and parked) and the investor portal, with the microphone and recorder stubbed and playback served with Range (see "The voice notes check"). |
| `driver-walkthrough.mjs` | Records the driver app walkthrough video on the e2e server (made-up seed plus `walkthrough/plant.cjs`): a CDP screencast per chapter, then the MP4, VTT and poster with the system ffmpeg (see "The driver app walkthrough video"). |
| `walkthrough/storyboard.cjs` | The walkthrough's chapters, each beat's caption (`say`) and `DEMO`, every made-up value it shows. |
| `walkthrough/captions.cjs` | Caption cues and WebVTT from `say` plus the measured beat times, and the storyboard lint. Pure. |
| `walkthrough/plant.cjs` | Plants the walkthrough's made-up driver, truck, three loads, alerts, messages and invoice into a fresh made-up database, before the recording server boots on it. |

**The work dir** (`E2E_WORK_DIR`, default `$TMPDIR/logisx-e2e`, or `/tmp/logisx-e2e` without `TMPDIR`) holds everything
a run produces. None of it belongs in the repo. As a second guard, the root `.gitignore` covers these names under
`scripts/e2e/`. macOS cleans `$TMPDIR` up over time, so for anything you need to keep, set `E2E_WORK_DIR` to a private
directory outside every checkout.

| In the work dir | What it is |
|---|---|
| `*.db` (+ `-wal`, `-shm`) | The run's databases: made up by default. A database made with `SOURCE_DB` is **a private copy of real data, PII included**: never copy it elsewhere. |
| `logins.json` (`0600`) | The five logins' names and ids: Super Admin, Driver, two Investors (`investor`, `investor2`), Dispatcher. No passwords: those are in the Keychain. |
| `shots/<tag>/`, `results-<tag>.md` | A run's screenshots and verdict table. On a `SOURCE_DB` copy, the screenshots show real data. |
| `server-<port>.log`, `server-<port>.pid` | The server's output, and the PID `stop-server.sh` stops. |
| `fake-gmail/` (`0700`) | The drafts the fake Gmail captured (`E2E_FAKE_GMAIL=1`): each holds a real recipient, and the real invoice and POD PDFs of the load under test. |
| `plant-journal.json` | Exists only while a planted value, a row the money path created, F1's planted sheet cell or RC1's sheet rows are live (see "Planting"). |
| `walkthrough-login.json` (`0600`) | The walkthrough driver's name, id and Keychain item (`walkthrough/plant.cjs`). No password. |

## Local run

Run every command from the checkout under test (a worktree, or the main checkout), except `setup-db.cjs`, which needs a
worktree:

```bash
fnm exec --using=22.23.2 npm --prefix scripts/e2e ci                        # once
# Once per worktree: link the main checkout's two node_modules folders as fix-bug.md step 3 says (running prep-worktree.sh is
# still blocked by the secrets guard, whose rule predates this script linking only the installs). Never link .env or the key:
# boot-server.sh refuses a worktree holding either.
# setup-db.cjs boots this checkout's server.js once (boot-server.sh), so run it from a worktree, not the main checkout.
W="$(node scripts/e2e/paths.cjs work-dir)"                                   # the work dir (created 0700)
fnm exec --using=22.23.2 node scripts/e2e/setup-db.cjs "$W/qa.db"            # made-up data (no SOURCE_DB); add --force to replace it
fnm exec --using=22.23.2 node scripts/e2e/verify-creds.cjs "$W/qa.db"        # expect "password matches=true must_change_password=0" x5
# Part 1: trucks + Dispatcher data (5 sign-ins)
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"   # waits until it answers
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-trucks ONLY=trucks,dispatcher DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs                          # add HEADED=1 to watch it
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 2: the sign-out section, on a fresh server process (up to 20 sign-ins)
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-signout ONLY=signout \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 3: the maintenance notice, on a server booted with it ON (3 sign-ins)
E2E_MAINTENANCE_NOTICE=1 fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-maintenance ONLY=maintenance \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 4: the money path (2 or 3 sign-ins; it fits beside part 1 on one server process). B1's expense is planted
# BEFORE the boot (the server stopped): the startup backfill it shows runs once, as the server starts.
fnm exec --using=22.23.2 node scripts/e2e/plant-before-boot.cjs "$W/qa.db"   # --force replaces a planted row
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-moneypath ONLY=moneypath DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 5: the invoice editor (1 sign-in). The draft route reads a load's POD from the checkout's uploads/ on disk,
# so link the main checkout's POD files first (once per worktree; the main checkout has its own), by hand as
# fix-bug.md step 3 says: prep-worktree.sh (E2E_LINK_PODS=1) is blocked by the secrets guard.
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-invoice ONLY=invoice DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 5b: the Gmail draft itself (I14, I14b; 1 sign-in), on a server whose Gmail is the fake: each draft is
# captured in $W/fake-gmail and nothing is sent. The variable goes to both commands.
E2E_FAKE_GMAIL=1 fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
E2E_FAKE_GMAIL=1 BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-invoice-gmail ONLY=invoice STEPS=I14 \
  DB_PATH="$W/qa.db" fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 6: the investor terms (T0 renders 16 previews, T1-T11 about 17; the preview route allows 30 per 15 minutes
# per IP, so each half gets a fresh server process). T8 submits a test application: DB_PATH lets it, and Tc
# soft-deletes it and then hard-deletes it from the copy by id.
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-terms-t0 ONLY=terms STEPS=T0 \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-terms ONLY=terms STEPS=T1,T2,T3,T4,T5,T6,T7,T8,T9,T10,T11 DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 7: the investor fixes (3 sign-ins, 5 public applications), on a fresh server process
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-investorfixes ONLY=investorfixes DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 8: the investor report (1 sign-in, up to 5 report and 3 tax-CSV requests); it fits beside any part but the
# sign-out section on one server process
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-report ONLY=report DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 9: the lease payouts (1 sign-in). Boot it with boot-server.sh: the section restarts that server by its pid file
# (flag on for LV, off for LE, on with downtime unpaid, then paid) and leaves it booted with the flag off.
fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-lease ONLY=lease DB_PATH="$W/qa.db" \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# Part 10: the driver instructions (2 sign-ins), on a server booted with them ON and an INVENTED deny value, given
# to the run too. Never a real value.
E2E_DRIVER_INSTRUCTIONS_DENY=T8273641 fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3181 "$W/qa.db"
BASE_URL=http://127.0.0.1:3181 PHASE=after OUT_TAG=after-instructions ONLY=instructions DB_PATH="$W/qa.db" \
  E2E_DRIVER_INSTRUCTIONS_DENY=T8273641 fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh 3181
# The same screen on made-up data (no server.js, database or sign-in; PR 2's routes in-process)
E2E_DRIVER_INSTRUCTIONS_DENY=T8273641 fnm exec --using=22.23.2 node scripts/e2e/instructions-screen.mjs
# The driver's own load instructions at 390 x 844 on made-up data (PR 4's driver route in-process)
E2E_DRIVER_INSTRUCTIONS_DENY=T8273641 fnm exec --using=22.23.2 node scripts/e2e/driver-instructions-screen.mjs
# The payout parity check (no browser, no server of yours: it boots its own two)
REF_A=main REF_B=HEAD FLAG=off fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
REF_A=main REF_B=HEAD FLAG=on fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
```

- Headless: part 1 takes about 1.5 minutes, part 2 about 2.5 minutes, part 3 about 30 s, part 4 about 2.5 minutes, part 5 about
  1.5 minutes (headed about 3.5 minutes), part 5b well under a minute, part 6 about 1.5 minutes (T0) and 2–3 minutes
  (T1–T11), part 7 about 1.5 minutes (headed about 2.5 minutes), part 8 about 10 s (headed about 30 s), part 9 about
  1.5 minutes (up to 90 s more while the server's cached copy of the sheet catches up with the load LD adds). The
  parity check takes about 30 s per flag setting.
- Parts 5 and 5b can be one run on the fake-Gmail server (both commands with `E2E_FAKE_GMAIL=1`, no `STEPS`). I7's
  approve is then captured too, and I7r, which is scored only on a server with no mail target, reads INFO.
- B1 deletes its expense and puts its assignment's spelling back when it runs, so plant again before every boot that
  B1 is to read. A run whose server booted before the plant scores B1 INFO (the boot never saw the row); a copy with
  nothing planted SKIPs it.
- Headed (`HEADED=1`) takes roughly two to three times as long. Headed uses slowMo 350 ms, a 1.6 s pause on every
  caption (none on the timing-critical ones), 1400×900 admin and investor windows, and a 430×900 driver window.
- A BEFORE baseline is the same run on the build without the fix, with `PHASE=before`. Use a second copy from
  `setup-db.cjs`, so both phases start from the same data.
- The parts can run side by side on different ports, each on its own copy (`setup-db.cjs` reuses the Keychain's
  passwords, so one set of logins serves every copy). Start the part that plants values (part 1) last: a run refuses to
  start while `plant-journal.json` exists.

⚠️ **Login limiter:** `POST /api/auth/login` allows 20 attempts per 15 minutes per server process, counting every
attempt. Per section: `trucks` 3, `signout` up to 20, `dispatcher` 2, `maintenance` 3, `names` 2, `eldlink` 1, `invoice` 1, `terms` 2 (the Super Admin and T7's throwaway test Investor; 0 with `STEPS=T0`), `investorfixes` 3, `report` 1, `lease` 1 (its restarts keep the session) and `moneypath` up to 3 (the
Super Admin and the driver, plus the Super Admin again when E1 has to file on the driver's behalf). The sign-out figure is its
worst case: one fewer on a build without S4a's second half, and one fewer where S7 sends one sign-in (so 19 on a build
with the fixes). It fills a whole window, so run it on a fresh server process, as the recipe does. **All five together
are more than one window holds**, which is why the recipe restarts the server between the parts; the run prints a
warning when the sections it was given can exceed 20. If a step answers 429, the window is spent. To rerun single
sign-out cases, use `STEPS` (e.g. `ONLY=signout STEPS=S5a,S7`), on a server with sign-ins left in its window. S1a,
S1b, S4b, S5a and S6 sign in once; S2a, S2b, S3, S5b and S5c twice; S4a once or twice (its second half signs the
Dispatcher in); S7 two or three times.

⚠️ **`DB_PATH` must be the file the server was booted with.** The run proves it before planting anything: it writes a
sentinel into its own test truck and reads it back through the API. On a mismatch you get a `10*` FAIL row and the
planted cases SKIP. They are never silently mis-tested.

### `setup-db.cjs <db> [--force]`

**Made-up data by default.** With no `SOURCE_DB` (unset or empty), no existing database is opened. `seed-made-up.cjs`
makes `<db>` (inside the work dir) an empty file and boots this checkout's `server.js` on it once with `boot-server.sh`
(made-up settings, the Google stand-in, `E2E_NO_CLIENT=1`, a free port), so the schema is the one the app creates on a
new install. It then makes the records through the app's own routes and stops that server by its PID with
`stop-server.sh`:

| Record | How | Made-up value |
|---|---|---|
| Super Admin | `POST /api/auth/setup` | `qa-e2e-admin` |
| Dispatcher, two Investors | `POST /api/users` | `qa-e2e-dispatcher`, `qa-e2e-investor1`, `qa-e2e-investor2` |
| Driver | `POST /api/users` | `qa-e2e-driver`, driver name `QA E2E Driver One` (the fixture's driver of `QA-E2E-1001` and `-1003`) |
| Truck | `POST /api/trucks` | `QA-E2E-T1` (the fixture's truck), assigned to that driver, with a JPEG photo drawn at run time (the app's jimp) |
| Application | SQL, server stopped | the driver's accepted application, a PNG `cdl_front` drawn at run time, `example.test` mail, no SSN or licence number |
| Onboarding | SQL, server stopped | the driver `fully_onboarded` on that application 60 days ago (the Kit tab renders; the driver app's welcome card, shown for 14 days after onboarding, does not cover the run's taps) |
| Assignment start | SQL, server stopped | the truck's assignment starts at the first instant of the business day (`APP_TIMEZONE`, `app-day.cjs`) the route made it on. The route stores its UTC instant, which from 8 PM Eastern names tomorrow, and B1's plant would find no assignment covering today |

Every login gets `must_change_password = 0` and no session is left. The seed server's log, pid file and Sheets copy are
removed, so the run's first boot starts a fresh copy of the fixture. The truck is not `QA-TEST-`: the run deletes
those as its own leftovers, and R2a needs a truck that is not one of its own.

**Real data only on purpose, from `~/LogisX-replica/`.** `SOURCE_DB=<path>` copies that database instead. It is
accepted only under `~/LogisX-replica/` (symlinks resolved first), and refused inside any checkout or worktree (this
one, the main checkout, or any folder holding `.git`), with a message saying to unset it. The copy is real data: keep
its screenshots and results out of the repo.

- The source is opened **read-only** (`{ readonly: true, fileMustExist: true }`) and copied with SQLite's backup API.
  The copy must be inside the work dir.
- Super Admin: `scripts/reset-super-admin-password.js` runs on the copy. It also ends `super_admin`'s sessions on the copy
  (no other account's) and writes its system audit row there.
- Driver: a Driver whose `driver_name` matches (case-insensitively) the `assigned_driver` of exactly one truck with an
  image photo. The Driver must be `fully_onboarded` (or have no onboarding status), so the Kit tab renders, and their
  application's `cdl_front` must be an image. The logins file's existing driver is kept while they still qualify;
  otherwise the lowest user id wins.
- Investor: the `Investor` with the lowest id. With none, the logins file has no `investor` entry and R8 SKIPs.
- Second Investor (`investor2`): the `Investor` with the next-lowest id. With fewer than two, there is no `investor2`
  entry and M1 SKIPs.
- Dispatcher: the `Dispatcher` with the lowest id. With none, there is no `dispatcher` entry, and S2a, S3, S5b, S5c, S7
  and D1–D3 SKIP.
- The Driver, both Investors and the Dispatcher each get a random password (a bcryptjs hash,
  `must_change_password = 0`) on the copy only.

Either way, the passwords go to the Keychain and the names and ids to `logins.json`, whose `seed` says `made-up` or
`copy`. The Keychain's passwords are reused (for the made-up logins, while the logins file names the same made-up
user), so one set of logins works for every database. The script prints ids, never a password. Switching between a
made-up database and a copy in the same work dir (with the default Keychain service) replaces those passwords, so the
other kind's databases need `setup-db.cjs` again (or give each kind its own `E2E_WORK_DIR` and `E2E_KEYCHAIN_SERVICE`).

### `plant-before-boot.cjs <db> [--force | --remove]`

B1 shows the startup expense backfill, which runs once, as the server starts, so its input must be in the copy before
the boot. The script plants the case the backfill's spacing step exists for: a receipt filed under a driver's own
account spelling, while the truck assignment covering its date stores the name with a different spacing.

- **Driver:** a Driver account whose name has two words. The logins file's driver is preferred, else the lowest-id
  Driver account that qualifies. No other account's name reads as the same driver, and no account, directory row or
  assignment holds the name with its space doubled. The account has a truck assignment stored under exactly its own
  spelling that covers today.
- **The row:** the expense is filed under the account's own spelling, dated today in `APP_TIMEZONE` (US Eastern unless
  set; `app-day.cjs`, the day the made-up seed's assignment starts on too), in a month that is not
  finalized. The truck is blank and the owner 0; type Other, $0.01. `load_id` is `QA-TEST-B1` and the description
  `QA-TEST-B1-<timestamp>`, and `timestamp` records when it was planted.
- **The assignment:** re-spelled in the copy with its space doubled. `b1-plant.json` (`0600`, in the work dir) records
  the expense, assignment and account ids, never a name.
- **Output:** ids, the date and the truck's unit number only.

The backfill takes an assignment found only across spacing while no other account holds the name, the rule the money
stamps apply (`findTruckForDriverStamp()`). A receipt under a spelling no account uses is left unattributed on purpose,
so B1 plants the account's own spelling.

It refuses:

- a copy outside the work dir, or a symlink;
- a copy any process has open (`lsof`): a server booted on it has already run its backfill, so stop it first;
- a copy that already holds B1's row. `--force` replaces it, and `--remove` deletes it; both put the assignment's
  spelling back first.

The run finds the row by its `load_id` and description, deletes it at the end of B1, and puts the assignment's spelling
back from the account's own name. A run that dies mid-B1 leaves `b1-plant.json`: `--remove` (with the server stopped)
restores the assignment.

### `prep-worktree.sh [<worktree>]`

It defaults to the checkout it is in. It symlinks `node_modules` and `client/node_modules` from the main checkout
(the parent of `git rev-parse --git-common-dir`; `MAIN_CHECKOUT` overrides), and nothing else, in any mode: never the
main checkout's settings file or Google key (`boot-server.sh` refuses a worktree holding either). Both are gitignored,
so the worktree stays clean. It then runs `npm run build:client`. It never runs `npm install` or `npm ci`, which would
rewrite `client/package-lock.json`.

⚠️ If it prints `WARNING: package.json differs`, the branch changed its dependencies and the linked `node_modules` may
lack a package. Resolve that before reading a boot failure as a code bug.

**`E2E_LINK_PODS=1` (the invoice section).** `POST /api/loads/:loadId/draft-invoice` reads a load's POD from
`<checkout>/uploads` on disk, which a worktree does not have, so without this every Draft Invoice Email answers 400
"POD not found for this load". With it, the script makes `uploads/` a real directory in the worktree (the server
creates one at boot anyway; it is gitignored) and symlinks each top-level `*_POD_*` file of the main checkout's
`uploads/` into it. They are links, not copies, and nothing else is linked: no receipts, onboarding files or invoices.
It refuses an `uploads` that is itself a symlink. Remove the links with
`find <worktree>/uploads -maxdepth 1 -type l -name '*_POD_*' -delete`, before `git worktree remove`.

### `boot-server.sh <worktree> <port> <db>` and `stop-server.sh <port>`

The boot script refuses:

- ports 3000 and 5173, and any port already in use;
- a DB outside the work dir, or a symlink;
- a worktree without `client/dist` or `node_modules`;
- a worktree that holds a `.env` or a `service-account-key.json`, as a file or a link (it never opens either);
- a missing `fake-google.cjs`, or a fixture that is missing or a symlink, or a `<db>.sheets.json` that is a symlink;
- a server whose log does not show `fake-google.cjs` in place (`fake-google: googleapis is a stand-in …`; it is stopped);
- with `E2E_FAKE_GMAIL=1`: a missing `fake-gmail.cjs`, a capture directory that is a symlink, or a server whose log
  does not show the fake in place (it is stopped).

It binds to 127.0.0.1, runs `NODE_ENV=development`, and logs to `<work dir>/server-<port>.log`. It preloads
`fake-google.cjs` into the server (`NODE_OPTIONS`, for the server alone) and copies `fixtures/e2e-sheets.json` to
`<db>.sheets.json` at the first boot on `<db>`. It reads no settings file: it forces these on the command line, over
whatever the caller exported:

- **Made-up settings:** `SPREADSHEET_ID=e2e-made-up-sheet` (the fixture's book), `ARCHIVE_SPREADSHEET_ID=e2e-made-up-archive`,
  `GOOGLE_DRIVE_FOLDER_ID=` (empty), `SESSION_SECRET=e2e-made-up-session`, `APP_TIMEZONE=America/New_York`, and
  `GOOGLE_APPLICATION_CREDENTIALS=` (empty). `scripts/test-e2e-no-real-keys.js` checks every literal value in the script
  for secret shapes and every key, secret, token or password setting for blank or made-up.
- **Credentials and keys blanked:** Gmail (unless `E2E_FAKE_GMAIL=1`, below), n8n invoice webhook, Gemini, Google Maps
  (server and browser), Routemate, ScanKit and Linxup.
- **The rate-con Drive folder blanked:** `RATECON_DRIVE_FOLDER_ID=` (empty). `server.js` has no default, so the rate-con
  Drive features are off (see "What leaves the machine").
- **Mail recipients named, at example.test:** `ADMIN_NOTIFY_EMAIL=admin@example.test`,
  `BISON_INVOICE_EMAIL=bison-ap@example.test` and `DEFAULT_INVOICE_EMAIL=ap@example.test`. None
  has a default in code, so these keep the admin notifications and the invoice drafts addressed as in production, to
  a reserved name nothing delivers to (and with Gmail blanked or faked, nothing is sent anyway).
- **Feature flags off:** `ROUTEMATE/LINXUP/SCANKIT/INVOICE_AUTOGEN/PERIOD_FINALIZE/FUEL_GALLONS_RECOVERY/RATECON_RECONCILE/RATECON_INDEX_APPLY/FUEL_EVENTS/CHAT_ORPHAN_SWEEP_ENABLED=false`.
- **Default-ON alerts off:** `ELD_STALE/FUEL_LOW/EXPENSE_DUPLICATE/INVOICE_UNDATED/RATECON_EXTRACT_ALERT_ENABLED=false`.
- **The maintenance notice:** off (`MAINTENANCE_NOTICE_ENABLED=false`) unless the script is run with
  `E2E_MAINTENANCE_NOTICE=1`, which turns it on for M1 (`MAINTENANCE_NOTICE_ENABLED=true`). The audience is pinned to
  `investor` either way. The notice only shows a popup and a banner; it sends nothing.
- **Gmail:** blanked, unless the script is run with `E2E_FAKE_GMAIL=1` (I14, I14b). Then the server gets
  `GMAIL_USER=e2e-fake@logisx.invalid` and a fake app password, `E2E_FAKE_GMAIL_DIR=<work dir>/fake-gmail` (made `0700`),
  and `NODE_OPTIONS=--require "<this checkout>/scripts/e2e/fake-gmail.cjs"`, set for the server alone (the script runs
  no other node after it). The fake captures each IMAP APPEND there and refuses SMTP. The script refuses to boot when
  `fake-gmail.cjs` is missing, or when the capture directory is a symlink, and it calls the server ready only once the
  server's log shows the fake's hooks in place (`fake-gmail: imap.gmail.com goes to a fake IMAP server …`, printed
  with the boot output); otherwise it stops the server. Every other rail above still holds: the n8n invoice webhook
  stays blanked, so the fake is the only mail target.
- **The lease payout flag:** `INVESTOR_LEASE_PAYOUTS_ENABLED` is passed as the caller set it, and is `false` when unset
  or empty. The lease section and `payout-parity.mjs` set it explicitly. The lease settings
  (`INVESTOR_LEASE_DOWNTIME`, `_PRORATE`, `_RETIREMENT`) pass through from the caller's environment, else the server's
  defaults.
- **The rate-con driver instructions:** off (`RATECON_DRIVER_INSTRUCTIONS_ENABLED=false`, `CARRIER_ACCOUNT_NUMBERS_DENY_SECRET=`
  empty) unless the script is run with `E2E_DRIVER_INSTRUCTIONS_DENY=<an invented value>`, which turns them on with that
  value as the only deny-list entry (never printed; never a real value). The driver screen flag stays off and the Drive
  uploader blank either way, so no sweep runs.
- **The driver training videos:** off (`DRIVER_TRAINING_VIDEOS_ENABLED=false`) unless the script is run with
  `E2E_DRIVER_VIDEOS=1`, which turns them on for a browser check of the Training videos card. The server only names
  where the card shows; the page contacts YouTube only when a tester taps the player.

`E2E_NO_CLIENT=1` boots without `client/dist`, for an API-only run (`payout-parity.mjs`, which never asks for a page).

`stop-server.sh <port>` reads `<work dir>/server-<port>.pid`. It sends SIGTERM only if that PID is still a `server.js`
whose working directory is the worktree it was booted from. Otherwise it kills nothing.

## CI

`.github/workflows/e2e.yml` runs `ci-run.sh` on every PR into `main`, every push to `main`, and by hand. It is its own
workflow, not a job in `ci.yml`: `ci.yml`'s `verify` job is production's gate and must need every job in that file
(`scripts/test-release-gate.js` §4), and `deploy.yml`'s CI wait is sized to `ci.yml`. So the browser run never slows the
unit check or a deploy, and it is not a required check.

- **Made-up data only.** `ci-run.sh` refuses `SOURCE_DB`, builds the made-up database with `setup-db.cjs`, and boots every
  server with `boot-server.sh` (the Google stand-in, made-up settings, every outbound effect off). No secret, settings
  file, key or Keychain: the logins' passwords are generated for the run and kept by `ci-keychain.cjs` (service
  `logisx-e2e-ci`) in a `0600` file inside the `0700` work dir.
- **The workflow** has `permissions: contents: read`, no `pull_request_target`, no secret and no environment, checks out
  without keeping a token, and uses only the two actions `ci.yml` uses, at the same pinned SHAs. It installs the app
  (`npm ci`), the harness (`npm --prefix scripts/e2e ci`), Playwright's Chromium with its system libraries, builds the
  client, and runs `ci-run.sh` with `E2E_WORK_DIR` under `runner.temp` and `E2E_BROWSER=playwright`. Nothing is uploaded:
  the verdicts go to the log and the job summary, and the screenshots go away with the runner.
- **How a part fails.** `e2e.mjs` exits 0 with FAIL rows (see "Verdicts and exit code"), so `ci-gate.cjs` reads each
  part's results table: a FAIL row (an aborted block is one), a SKIP not on that part's allow list, no PASS at all, or a
  run never stamped finished fails the part. `e2e.mjs` exiting non-zero fails it too. Every part runs even after one
  failed; `ci-run.sh` then exits 1 and the job fails. An allowed SKIP that starts passing is noted, so it can come off
  the list.

Each part boots a fresh server process on the run's database (the sign-in and preview limiters are per process):

| Part | Sections and steps | Allowed SKIPs | Server |
|---|---|---|---|
| `trucks-dispatcher` | `trucks` (1–12, R1–R16), `dispatcher` (D1–D3) | none | as booted |
| `signout` | `signout` (S1–S7) | none | as booted |
| `maintenance` | `maintenance` (M1) | none | `E2E_MAINTENANCE_NOTICE=1` |
| `moneypath` | `moneypath` with `STEPS=P1,E1,N1,B1` (N1b included); B1's expense planted before the boot | none | as booted |
| `terms-t0` | `terms`, `STEPS=T0` | none | as booted |
| `terms` | `terms`, `STEPS=T1`–`T11` | none | as booted |
| `investorfixes` | `investorfixes` (F1–F14) | none | as booted |
| `lease` | `lease` (LA–LH, LP, LS, LV, LW, LX, LY) | LV, LY (no finalized month on the seed), LG (no second investor with ledger rows) | the section restarts it to switch the flag |
| `instructions` | `instructions` (DI0–DI6) | none | `E2E_DRIVER_INSTRUCTIONS_DENY=T8273641` (invented) |

Not run in CI: `names`, and the money path's F1 and RC1 (they SKIP in every run: they read sheet formulas and cell
formats with the Google API, which the stand-in does not model); `eldlink` (the seed has no ELD device and no finalized
month); `invoice` (it needs a delivered load's POD files on disk and a Bison load); `report` (the seed has no Investor
who owns a truck); and the money path's E2, which waits for the Financials month table that the current Fleet P&L
replaced, so it fails on any data until it is rewritten for that page. They still run locally as "Local run" says.

A whole run takes about 11 minutes headless on a Mac, and about 10 minutes for the job in CI (9 for the parts; the job's
timeout is 25). To rehearse it exactly, on a new work dir and a port nothing else
uses (run it outside the Claude Code sandbox, which blocks `lsof`, `ps` and the browser):

```bash
(cd scripts/e2e && fnm exec --using=22.23.2 ./node_modules/.bin/playwright-core install chromium)          # once
E2E_WORK_DIR=~/LogisX-replica/screens/<task>/run1 E2E_PORT=3191 E2E_BROWSER=playwright \
  fnm exec --using=22.23.2 bash scripts/e2e/ci-run.sh                         # E2E_CI_PARTS=moneypath,lease picks parts
```

## Staging

```bash
BASE_URL=https://staging-app.logisx.com LOGINS_FILE="$W/logins-staging.json" PHASE=after OUT_TAG=staging \
  fnm exec --using=22.23.2 node scripts/e2e/e2e.mjs
```

- **No `DB_PATH`:** nothing can be planted in a remote database. Steps 10a–e, 11b–f, R3a–b, R15 and R16 SKIP, and so
  does R8 when the logins file has no `investor` entry. M1 SKIPs too (local only: the notice is off on staging), and so
  do E1, N1, N1b, E2 and B1 (F1 and RC1 always SKIP, see "Safety rails"). P1 runs on
  a real driver (see the money-path section). I8 SKIPs (it plants the saved note), and I7 fills the form but SKIPs
  its Approve unless `E2E_INVOICE_APPROVE=1`: an approve creates a real Gmail draft wherever the server has a mail
  target. I10–I12 and I13–I13e run there (the editor, and dryRun and preview page fetches, which create nothing). IB
  SKIPs (local only: it hands the dryRun a synthetic rate-con), and so do I10b, I10c and I11c, which run in its editor;
  I13f runs when staging lists the Bison load and could not read its Order #, and SKIPs otherwise. I14 and I14b SKIP
  (they need the local fake Gmail). The investor-fixes section SKIPs as a whole (local only). Everything else runs
  unchanged, and the script discovers every id itself.
- **Expected differences:** staging's environment refresh strips identity documents. So 11a (the Kit's CDL) FAILs there,
  R10 scores only its truck-photo half, and on a build that still has the driver-files route R12 can only be
  `PASS (vacuous)` (the route answers, with no files to return).
- **Safe there:** R12 and D1–D3 only read; the sign-out section only signs in and out. R13 and R14 edit and delete
  `QA-TEST-*` trucks, like the rest of the truck section.
- **Logins file:** `logins.json`'s shape, with staging names, and each entry naming its Keychain item, for example
  `{"superAdmin": {"username": "e2e_playwright", "keychain": {"service": "logisx-staging"}}}` (the staging
  automation account). No passwords: `e2e.mjs` reads each from the Keychain when it starts. `driver`, `investor` and
  `dispatcher` are optional. Keep it in the work dir, `0600`.
- **`ONLY=terms STEPS=T0` needs no logins file.** It signs nobody in, so a run of only login-free steps starts without
  one (point `LOGINS_FILE` at a path that does not exist to prove it). It writes nothing on staging.
- **`ONLY=terms` T1–T11 need only `superAdmin`** in the logins file: T7 makes its own throwaway test Investor and deletes
  it. They write on staging: the invites T1, T2 and T11 create (revoked by Tc unless used), T7's user and T10's
  investor record (both deleted), and their audit lines (which stay). T8 SKIPs there unless `E2E_TERMS_SUBMIT=1`; with
  it, T8 submits a real application (which also sends staging's new-application emails wherever it has a mail target),
  and Tc can only soft-delete it. Run T0 and T1–T11 at least 15 minutes apart (the preview limiter, see the terms section).
- **`ONLY=report` needs only `superAdmin`** in the logins file. Without `DB_PATH`, R3 scores its status codes only and
  Rx the browser's requests only (see the report section). It creates nothing on staging: it writes the preview's
  audit lines and whatever the payout ledger's own refresh writes when its Payouts page is opened.
- ⚠️ **A full run writes on staging.** It creates, edits and deletes `QA-TEST-*` trucks, and their audit rows stay.
  `ONLY=signout` only signs in and out. `ONLY=moneypath` saves one real driver's pay terms four times and then puts the
  row back as it was read; its `update_driver_pay` audit lines stay (SQLite only).

## Environment

| Env | Meaning |
|---|---|
| `BASE_URL` | Required by `e2e.mjs`. Refuses `app.logisx.com` (production). |
| `PHASE` | `before` or `after`. Only names the output; the "Expected" column is always the after-the-fix behaviour. |
| `OUT_TAG` | Writes `shots/<tag>/` and `results-<tag>.md` instead of `<PHASE>`, so a rehearsal cannot overwrite a baseline. |
| `ONLY` | A comma-separated list of sections: `trucks` (1–12, R1–R16), `signout` (S1–S7), `dispatcher` (D1–D3), `maintenance` (M1), `moneypath` (P1, E1, N1, N1b, F1, E2, B1, RC1), `names` (K1–K3), `eldlink` (L1–L3), `invoice` (I1–I14b), `terms` (T0–T11), `investorfixes` (F1–F14), `report` (R1–R6, Rx), `lease` (LA–LH, LP, LS, LV, LW, LX, LY). Unset: all twelve, in that order, then step 12's clean-up — more sign-ins than one limiter window holds (see above). |
| `STEPS` | Only these sign-out, money-path or invoice cases, e.g. `STEPS=S5a,S7` (each has its own browser context), `STEPS=P1,F1` or `STEPS=E2,B1,RC1` (`P1` selects P1a and P1b; `N1` selects N1 and N1b), `STEPS=I8,I9` (`I3` selects I3a–c, `I7` selects I7, I7r and I7j, `I8` selects I8, I8b and I8h, `I9` selects I9 and I9a–c, `I10` selects I10, I10b and I10c, `I11` selects I11, I11b and I11c, `I13` selects I13 and I13a–f, `I14` selects I14 and I14b, and `I10B`, `I10C`, `I11C`, `I13F` or `I14B` runs that step alone; I1 opens the editor whenever any of I1–I7 or I10–I12 is picked, and IB the Bison load's whenever I10b, I10c or I11c is), `STEPS=T0` or `STEPS=T1,T2,…,T11` (a terms step also runs the steps it builds on: T3 and T9 run T1, T4 and T7 run T2, T5 runs T4, T8 runs T5), `STEPS=R3,R4` for the report section (`R4` selects R4a and R4b; R2 runs R1; Rx runs whenever any other report step does). The other sections ignore it, the truck section's R1–R16 included. |
| `HEADED=1` | A visible browser. |
| `DB_PATH` | The copy the server runs on (inside the work dir). It is used **only** to plant stored values for steps 10, 11b–f, R3 and R15, to stage and clean up R16, to plant and read back E1, N1, N1b and E2, to read and delete B1's planted expense, to delete the rows RC1's import writes, to plant P1's own driver, to plant and delete I8's saved invoice note, to delete the draft records an approve writes with the fake Gmail (I7, I14, I14b), to let T8 submit a test application and hard-delete it (by id) after Tc's soft delete, and for the investor-fixes section (see there). The report section only reads it: R3's ledger check and Rx's row counts. Unset: those rows SKIP, P1 uses a real driver, T8 SKIPs unless `E2E_TERMS_SUBMIT=1`, the investor-fixes section SKIPs, and R3 and Rx score without the database. |
| `E2E_REPORT_INVESTOR` | The report section's investor, a `users.id`, instead of the one it picks. It must be an Investor who owns a truck. |
| `E2E_TERMS_SUBMIT=1` | Lets T8 submit its test lease application on a server that is not on this machine (it writes an application; Tc soft-deletes it). Locally `DB_PATH` enables T8. |
| `E2E_INVOICE_APPROVE=1` | Lets I7 press Approve on a server that is not on this machine. Off by default: an approve creates a real Gmail draft wherever the server has a mail target. Locally `boot-server.sh` blanks them, so I7 always approves there. |
| `E2E_LINK_PODS=1` | For `prep-worktree.sh`, not `e2e.mjs`: link the main checkout's POD files into the worktree's `uploads/`, for the invoice section. |
| `E2E_FAKE_GMAIL=1` | For `boot-server.sh` **and** `e2e.mjs`: boot the server with the fake Gmail, and let I14 and I14b run against it (local only, with `DB_PATH`). Unset: they SKIP. |
| `E2E_FAKE_GMAIL_DIR` | For `e2e.mjs`: where the fake's captures are read. Default: `<work dir>/fake-gmail`, where `boot-server.sh` points the server. It must be inside the work dir. |
| `E2E_BISON_LOAD` | The Bison steps' load (IB, I10b, I10c, I11c, I13f): a delivered Bison load with a POD. Default: `99000201`. |
| `LOGINS_FILE` | The logins' names and ids (no passwords). Default: `<work dir>/logins.json`. Not needed when every section given is login-free (`ONLY=terms STEPS=T0`). T1–T11 need only its `superAdmin`. |
| `E2E_KEYCHAIN_SERVICE` | The Keychain service `setup-db.cjs` stores the local logins' passwords under, and `e2e.mjs` reads them from. Default: `logisx-e2e-local`. An entry's own `keychain` item wins. |
| `E2E_WORK_DIR` | The work dir. Default: `$TMPDIR/logisx-e2e`. It must be private, outside every checkout, and contain none. |
| `SOURCE_DB` | A database under `~/LogisX-replica/` to copy, opened read-only (refused inside any checkout). Unset: the made-up database (`setup-db.cjs`); `payout-parity.mjs` requires it. |
| `APP_DIR` | The checkout whose `node_modules` (better-sqlite3, bcryptjs, puppeteer, dotenv) and `scripts/` are used. Default: this checkout once it has installs (or `prep-worktree.sh`'s links), else the main checkout. |
| `MAIN_CHECKOUT` | The main checkout. Default: the parent of `git rev-parse --git-common-dir`. |
| `CHROME_PATH` | Another Chrome binary. Default: the app's puppeteer Chrome for Testing. |
| `E2E_BROWSER=playwright` | Drive the Chromium build `playwright-core` is released with (`./node_modules/.bin/playwright-core install chromium` in `scripts/e2e`), as CI does. `CHROME_PATH` still wins; any other value is refused. |
| `E2E_SECURITY_BIN` | The `security` binary `keychain.cjs` runs. Default: `/usr/bin/security`. `ci-run.sh` sets `ci-keychain.cjs`. |
| `E2E_CI_PARTS`, `E2E_PORT` | For `ci-run.sh`: the parts to run (default: all) and the servers' port (default 3181). |
| `NODE_BIN` | The `node` binary the shell scripts run. Default: `node` on `PATH`. |
| `MASK_PII=0` | Stops masking the driver's identity documents in saved screenshots. Masking only affects the saved PNGs; the live page is not masked. |
| `EXTRA=1` | Adds X1, an INFO probe of the Edit-modal-vs-refresh bug. R1 now scores the same behaviour, so X1 is redundant. |
| `CAPTION_PAUSE_MS`, `SLOWMO` | Override the pacing. Headed defaults: 1600 / 350. |
| `DRIVER_VIEWPORT` | The driver window. Default: `430x900`. |
| `S3_LATENCY_MS`, `S3_KBPS` | The CDP throttle of S3, S6 and S7. Default: +2500 ms per request, 24 KB/s each way. |
| `E2E_MAINTENANCE_NOTICE=1` | For `boot-server.sh`, not `e2e.mjs`: boot with the maintenance notice on, for M1. |
| `E2E_DRIVER_VIDEOS=1` | For `boot-server.sh`, not `e2e.mjs`: boot with the driver training videos on, for a browser check of the Training videos card. |

## Verdicts and exit code

- **PASS** / **FAIL**: judged against the after-the-fix expectation.
- **PASS (vacuous)**: the check held only because the feature it guards does not exist yet (step 7, R3b).
- **INFO**: not scored.
- **SKIP**: the case could not be planted, or its login is missing.

The results header totals them. The exit code is 0 when the run completed, FAIL rows included (a BEFORE baseline is
expected to fail). It is 1 when a block aborted, and 2 when the run refused to start.

## The truck steps (1–12, R1–R16)

| Step | What |
|---|---|
| 1 | Super Admin signs in. |
| 2a–c | Add Truck: attach three non-images as the photo: an SVG, PDF bytes named `scan.jpg`, and a plain `.pdf`. |
| 3 | Add a fresh `QA-TEST-…` truck ("truck A") with a real canvas-made JPEG and costs (1000 / 40 / 600 yr / 1200 yr). |
| 4 | Edit truck A: type `1e999` into Insurance and Save. |
| 5a–h | API bad amounts: `"Infinity"`, `-5`, `"abc"`, `"1e999"`, `1000001`, IRP `"Infinity"`, the 1,000,000 boundary, and a POST with `"Infinity"`. |
| 6 | Edit Insurance 1150 and IRP 1800 in the UI, then open `/api/admin/audit-trail?entity=truck&limit=10`. Expects one `update_truck_costs` row with "fixed costs $1,190.00/mo → $1,390.00/mo". |
| 7 | Save again with no changes; expects no new cost row. |
| 8a–h | API photo: HTML, SVG, HTML labelled JPEG, a malformed value, and a POST with HTML must be refused. A real PNG, `""` and a real JPEG must still be accepted. |
| 9 | The driver signs in, opens a load and expands Truck Details; the photo renders. |
| 10a–e | Planted truck photos, opened at `/api/driver/me/truck-photo`. |
| 11a | The Kit tab's CDL renders. |
| 11b–f | Planted `cdl_front` values, opened at `/api/driver/me/identity-file/cdl-front`. A real PDF must still serve. |
| 12 | Restore every planted value and delete every test truck. |

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| R1 | **UI.** Open Edit on truck A and type Insurance 2468 without saving. A page `fetch` then `PUT`s a notes change on truck B. The script waits for the `trucks:changed` reload (`GET /api/trucks`, whose body carries B's new notes). | Modal still open, 2468 still in the box, nothing saved |
| R11 | **UI.** Edit truck A and type Insurance 1357. Meanwhile a page `fetch` saves new Notes on the same truck, as another person would. Then Save. | Both survive: Insurance 1357 and the other person's notes (the Save sends only the changed fields) |
| R2a | **UI.** Edit A, set Unit # to an existing unit (the lowest-id non-QA truck from `/api/trucks`), Save. | 400 "Unit number already exists" shown inline; modal open; the typed unit kept |
| R2b | **UI.** Add Truck with that unit, a note and Insurance 777. | 400; every field kept; the error shown inline or as a toast; no duplicate created |
| R4 | API `PUT` A photo = real PNG bytes under `data:image/jpeg`, then `GET /api/trucks`. **UI:** the Edit dialog's preview `src`. | Photo returned as `data:image/png;base64,…` |
| R5a–b | API `PUT` A photo = a valid JPEG header (640×480) padded to 2.5 MiB; a 45-byte PNG whose IHDR says 5000×4000 (20 MP). | 413 `IMAGE_TOO_LARGE` each; stored photo unchanged |
| R6a–d | API `PUT` `adminFeePct` 150, -5, "abc"; then 40 followed by "". | 400 `INVALID_AMOUNT` / `admin_fee_pct` ×3; then 200, stored 50 |
| R7a–e | API `PUT` fuel tank 600 and MPG 25, then the 500 / 20 boundary; then a Super Admin `POST` with fuel tank 600 (the create verb). | 400 `INVALID_AMOUNT` naming the field and its limit; the boundary values 200; the POST 400 |
| R7f | **UI.** Edit A, type 600 into Fuel Tank (gallons), Save. | Inline error naming the fuel tank; no request sent |
| R9 | **UI.** Super Admin adds `…-R9` with Fuel Tank 180 and Avg MPG 6.8, then opens the audit trail. | The `create_truck` line names 180 gal and 6.8 MPG |
| R8 | **Third context: the Investor** signs in, and a page `fetch` sends `POST /api/trucks {unitNumber:"QA-TEST-INV-…", fuel_tank_gallons:400}`. **UI:** the Investor's own Trucks page, Tank column. | 200, `FuelTankGallons` 0, Tank "200 gal (default)" |
| R3a | **Planted, local only.** Put a real PDF in `cdl_front` and reload the driver app, so the Kit card is a PDF card. An in-page `fetch` (`cache: 'no-store'`) reads the headers. **UI:** tap the Kit card and record the browser's download name. | `Content-Disposition: attachment; filename="CDL-Front.pdf"` (matched case-insensitively); the tap downloads `CDL-Front.pdf` |
| R3b | **Planted.** Put the canvas JPEG in `cdl_front`: headers, plus the Kit thumbnail decoding. | 200 `image/jpeg`, no attachment header. A PASS is **vacuous** when R3a shows the build sends no attachment header at all |
| R10 | The driver's file routes, read in the page with `cache: 'no-store'`: `/api/driver/me/identity-file/cdl-front` and `/api/driver/me/truck-photo`, then the photo again with `If-None-Match`. | identity-file `Cache-Control: private, no-store`; truck-photo `private, no-cache` with an ETag, and the matching `If-None-Match` answers 304 with no body. With no identity file on the server (staging), only the truck-photo half is scored |
| R13a–b | API `PUT` truck A `insuranceMonthly: "0x10"`, then `driverPayDaily: "0x10"` (a value that is stored is put back). | 400 each (insurance: `INVALID_AMOUNT`, field `insurance_monthly`); stored values unchanged |
| R14a–d | API `POST` a unit number containing U+0007, then one containing U+202E; then `PUT` both onto a truck of its own (`…-R14`, deleted after). A truck that is created is deleted again; a rename is put back. | 400 `INVALID_UNIT_NUMBER`, field `unitNumber`; nothing created or renamed |
| R16 | **Local only.** Two new trucks (`…-R16A`, `…-R16B`) are renamed by two page `fetch`es that leave in the same tick, to `…-R16-DUP` and `…-r16-dup`. Each save also assigns a throwaway driver (`QA-TEST-DRV-<timestamp>-A/-B`), so the route's active-load check (a live read of the sheet) runs inside the save. Then `GET /api/trucks`. | Exactly one 200 and one 400 "Unit number already exists"; one truck with that unit number, case-insensitively |
| R15 | **Planted, local only.** The driver's truck photo becomes HTML bytes under a `data:image/jpeg` label. The driver's page reads `GET /api/driver/<name>` and `truck.has_photo`; then **UI:** a fresh driver app, a load's Truck Details. | `has_photo` 0 (Truck Details offers no photo) |
| R12 | A Super Admin page `fetch` of `GET /api/trucks/<the driver's truck>/driver-files`, summarized in the page (labels, types and sizes only). | No files come back (404, or anything that is not the driver-files payload); the answer is recorded as it is. A payload with no files is `PASS (vacuous)` |

**Run order:** steps 1–8, then R1, R11, R2a–b, R4–R7 and R9, then R13 and R14, then R8, then step 9, then the
`DB_PATH` check and R16, then steps 10–11, then R3, R10, R15 and R12. Step 12's clean-up runs last, after every other
section that runs.

**R16's throwaway drivers.** Assigning a driver writes a `truck_assignments` row and a `drivers_directory` row, and a
truck with an assignment row cannot be deleted (409 `TRUCK_REFERENCED`). So R16 clears its two trucks' drivers,
deletes both rows through `DB_PATH` by exact name, then its two trucks. Only names that start `QA-TEST-DRV-` are ever
deleted, and a run starts by deleting any that an aborted run left behind. No real driver's assignment is touched.
When one save is refused but answered long before the other, the two did not overlap in the server, and the row is
`PASS (vacuous)`. A save that failed (500) is INFO.

**Deleting test trucks.** A truck whose costs, reserve, purchase price, driver or ELD link feed an open month cannot
be deleted (409 `OPEN_MONTH_TRUCK_FIGURES`). Every truck delete in the run goes through `qaDeleteTruck()`: it re-reads
the truck, touches only a unit number that starts `QA-TEST-`, sets those values back to 0 or blank through the
Trucks API (audited, as a person's edits are), unlinks the ELD device, then deletes the truck. Any other truck is left
alone.

**Trucks it creates:**

- Kept for the run: `QA-TEST-<timestamp>` (truck A), `…-B` (R1's other save) and `…-R9`. The Investor creates
  `QA-TEST-INV-<timestamp>` (R8).
- Short-lived: `…-BADAMT`, `…-BADPHOTO` and `…-BADFUEL`, deleted at once, and only if the build accepts them. R14's
  `…-R14` and whatever its POSTs create, and R16's `…-R16A` / `…-R16B`, are deleted at the end of their step.
- Clean-up (step 12) deletes every one of them. A run also starts by deleting any `QA-TEST-*` leftovers.

**Planting.** Steps 10, 11b–f, R3 and R15 write test values straight into the copy (`DB_PATH`): the driver's truck
`photo`, or their application's `cdl_front`. E1 plants the driver's truck's `assigned_driver`, and E2 a directory row's
`pay_type` and `pay_percentage`. The originals are kept in memory only, and they are restored after each block and on
Ctrl-C. The money path also creates rows (a directory row, an account, expenses, an assignment, an invoice) and
deletes them again by id. While a plant or a created row is live, `plant-journal.json` records tables and ids only,
never values. If a run dies mid-plant, that file blocks the next run: recreate the copy (`setup-db.cjs … --force`,
which also starts the fixture copy again), then delete the journal.

R3 turns the driver tab's HTTP cache off over CDP. The Kit URL has no cache-buster, so on a build that lets the browser
cache it, step 11a's real CDL could otherwise answer for the planted value.

## The sign-out section (S1–S7)

Run it alone with `ONLY=signout` (and single cases with `STEPS`). The AFTER behaviour:

- **(a)** Sign-out ends with a full page load of `/login` (`location.replace`).
- **(b)** Signing in as a DIFFERENT person than the page last showed (e.g. after a session expired without a sign-out)
  ends with a full page load of that person's home page.
- **(c)** The same person again, or a first sign-in on a fresh page, keeps in-app navigation.
- **(d)** A tab left open stops showing a person the browser's session no longer belongs to, without being touched. It
  leaves for a fresh `/login` when another tab signs out or finds the session gone, and it reloads as the new person
  when another tab signs someone else in.

**The evidence:** each case plants a JS global, `window.__qaMarker = 'page-1'`. A full page load discards it; an in-app
route change (`router.push`) keeps it. Each case also counts the main frame's document requests: a full load makes one.

**Isolation:** every case runs in its own browser context, so no case inherits another's cookie. Nothing is planted in
the DB and no data is written. The only side effects are sign-ins and sign-outs, which touch `last_login_at` and the
session store.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| S1a | The Super Admin signs in, waits for the dashboard's KPIs, plants the marker and clicks the sidebar's **Logout**. | `/login` is a fresh page: marker `undefined`, one document load. |
| S1b | The same with the Driver in a 430×900 context, clicking the driver app's **Logout** (`button.header-btn.danger`). | `/login` is a fresh page: marker `undefined`. |
| S2a | The session expires on the Super Admin's `/trucks` with no sign-out (see below). The app routes itself to `/login` in-app, where the marker is still there. The **Dispatcher** then signs in through the form on that page. | A full page load of `/dashboard`: marker `undefined`, and the session is the Dispatcher's. |
| S2b | **Control.** The same, but the **same Super Admin** signs back in. | In-app navigation: marker still `'page-1'`, and the session is the Super Admin's. |
| S3 | The Super Admin loads `/dashboard` with full data and signs out with the sidebar. The network is throttled and the **Dispatcher** signs in on the same tab. The screenshot is taken 700 ms after the Dispatcher's dashboard requests `/api/dashboard`, before the response. | A fresh page (KPI skeleton, header "Loading..."): nothing from the previous account on screen or in the page's store. |
| S4a | The Super Admin on `/dashboard` plants the marker. `context.setOffline(true)`, then the sidebar's **Logout**; 3 s later the page is read. Then online again, and the **Dispatcher** signs in on that form (only when there is one). | The app's own login form at `/login`, not the browser's error page (`chrome-error://`); the marker still set. Then a full page load of `/dashboard` (marker `undefined`) with the Dispatcher's session. |
| S4b | The same, with the server "down": `page.route` answers `POST /api/auth/logout` and the **document** request for `/login` with 502 and a small HTML body. | The app's own login form at `/login`, in-app (marker still set); never the 502 body. |
| S5a | **One context, two tabs**, both the Super Admin: A on `/dashboard`, B on `/trucks` with its marker. A presses the sidebar's **Logout**; B is polled for 6 s and never touched. | Within ~5 s, B is on `/login` as a fresh page (marker `undefined`), with no truck data: no table rows, an empty trucks store, none of the unit numbers it listed in its text. |
| S5b | The same two tabs. `context.clearCookies()` (the session "ends" without a sign-out); A goes to `/login`, and the **Dispatcher** signs in through the form there. B is polled for 10 s and never touched. | B leaves by itself for a fresh `/login` (marker `undefined`), holding nobody and none of the Super Admin's rows or unit numbers. It does not have to follow the later sign-in. |
| S5c | The same two tabs. `context.clearCookies()`; A is closed and the app is opened in a **new tab A**, whose own `GET /api/auth/session` gets no answer (`page.route` on A only, aborted with `internetdisconnected`; B's requests are untouched). A shows its sign-in form without deciding "signed out", and the **Dispatcher** signs in there. B is polled for 10 s and never touched. | Within ~10 s, by itself: B is loaded again (marker `undefined`) as the Dispatcher. Its auth store and its server session are the Dispatcher's, and it shows their view of `/trucks` or their home. Nothing only the Super Admin gets is left: no Owner column, no sidebar link to a page a Dispatcher may not open. |
| S6 | The Super Admin on `/dashboard`; the CDP throttle (as S3's) goes on, then the sidebar's **Logout**. An init script in every document of the context records when the app booted (its Vue instance, or its first `/api/` request, whichever is first), when the login form became visible, and every `/api/` request. | No `GET /api/auth/session` before the login form is visible: the form appears without a session round-trip. The boot-to-form time is recorded. |
| S7 | S2's expiry path (the app routes itself to `/login` in-app), then the throttle, and the **Dispatcher** signs in: a different person, so the sign-in loads a fresh page. After the first sign-in answers and before that page arrives, Sign In is tapped again (see below). | Exactly one `POST /api/auth/login`: the button stays disabled until the fresh page replaces this one. |

**How S2's expiry is driven.** The app has exactly one in-app route to `/login` without a sign-out, and S2 uses it:

1. `/trucks` is loaded while `GET /api/auth/session` gets **no answer**. `page.route` aborts it with
   `internetdisconnected`, as on a weak signal.
2. The auth store keeps the tab's saved user and shows the Super Admin's `/trucks`, with `isReconnecting = true`. The
   session check keeps retrying in the background.
3. `context.clearCookies()` makes the session "expire", and the route block is lifted.
4. `context.setOffline(true)`, then `(false)`, fires the browser's own `online` event.
5. The store's wake listener re-checks at once and gets `authenticated:false`. The path is `_reconnectNow` →
   `onSessionResolved` → `router.replace` → the guard → `/login`.

This takes about 300 ms, and the marker is still there. Two other routes look plausible but do not work, so they are not
used:

- **API 401s:** they do not redirect anywhere. After `clearCookies`, in-app navigation to `/dashboard` and `/trucks`
  gets 401s, and the page stays where it was.
- **`history.pushState` + `popstate` to `/login`:** this only changes the URL bar. The router stays on `/trucks` and no
  login form renders.

**How S3's throttle is driven.** CDP `Network.emulateNetworkConditions` adds +2500 ms per request, at 24 KB/s each way.

- It is applied **after** the sign-out, so a build that reloads `/login` is not slowed. It is removed when the case ends.
- Under it, `/api/dashboard` takes about 2.7 s to its headers and about 4.7 s to the full body.
- The screenshot comes at about 760 ms, so a response cannot land first: the verdict is deterministic by the latency
  floor. If it ever did, the row would be scored INFO ("window missed"), not PASS/FAIL.

**What S3 looks for.** `/api/dashboard` strips one thing for a Dispatcher: the broker/contact columns (`server.js`'s
`BROKER_WITHHELD_RE`, which `e2e.mjs` mirrors; keep the two in step). They are blanked, and a JSON contact blob is
reduced to its name. The dashboard never renders those columns for any role, and the Revenue grid is gated on the client
by role, so no Super Admin-only **value** can appear as text. S3 therefore checks two things:

- **On screen:** whether the previous account's payload is rendered (KPI values, rows, the "Updated …" header).
- **In memory:** whether the page's dashboard store holds the Super Admin's payload, identified by its timestamp and read
  through the app's Pinia instance. It also counts the Super Admin-only cells in it: the cells whose value differs from
  the Dispatcher's own copy.

Only counts are written out, never values.

**How S7's second tap is made.** While a page load is pending, DevTools holds every command to the page until the new
page has committed. So in S7's window no Playwright action and no CDP call reaches the old page: both answer from the
new one. The page's own script still runs, as a person's tap would still land. Before the first press, S7 wraps the
page's `fetch`; 400 ms after the first `POST /api/auth/login` answers, the page clicks Sign In itself (`click()` does
nothing on a disabled button, as a tap does nothing). It records the button's state, its marker and every sign-in POST
it sent in `sessionStorage` (key `qa.e2e.s7`), which the fresh page in the same tab reads and then removes. The
network's own count of `POST /api/auth/login` is recorded beside it, and both must be 1. The timeline (the fresh page's
document request and commit) shows the window. When the fresh page committed first, the row is INFO.

**How S7 wakes the app.** S2 toggles `context.setOffline()` to fire the browser's `online` event. S7 dispatches an
`online` event in the page instead, so the CDP throttle it applies next is the only network emulation set on the page.

**What S5b and S5c show, and why they differ.** A tab that shows someone follows every change of cookie owner another
tab records: the epoch in `localStorage`, which every sign-in, every sign-out and every definitive "signed out" answer
stamps.

- **S5b:** A's `/login` asks the server, which answers "signed out", and A stamps the epoch. B follows that stamp to a
  fresh `/login` within ~50 ms, before anyone signs in. Showing nobody, it has nothing to follow when the Dispatcher then
  signs in on A. That is the design: no tab keeps showing the signed-out person. If B ever ends up showing the
  Dispatcher on a fresh page instead (its own check answered after the sign-in), the row is INFO: not wrong, and S5c
  scores that branch.
- **S5c:** the first stamp B sees must be the Dispatcher's sign-in, which is the store's "different person → reload"
  branch. So A must not decide "signed out" first, and its session check gets no answer. A must also be a new tab. A tab
  keeps its saved user in `sessionStorage`, and one that still has it restores the Super Admin while its check gets no
  answer, then routes itself from `/login` to `/dashboard`: there is no form to sign in on. A new tab starts with an
  empty `sessionStorage`, so it shows the form (after about 3 s of unanswered checks) and keeps re-checking in the
  background.
- **Telling the two views apart on `/trucks`:** a Dispatcher loads the same truck list as a Super Admin, so rows and
  unit numbers cannot. The Super Admin-only parts can: the Trucks table's Owner column, and the sidebar links to pages
  the app's own router closes to a Dispatcher (their `meta.roles`). S5c counts both, before and after.

## The Dispatcher data section (D1–D3)

`ONLY=dispatcher`. The Dispatcher signs in through the form; a second context signs the Super Admin in, only to read the
same things for comparison, so a 0 cannot come from data with nothing to withhold. The broker/contact columns are the
headers matching `BROKER_WITHHELD_RE` (the mirror of `server.js`). Counts only; every value stays in memory, or in the
page.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| D1 | The payload of the Dispatcher's own dashboard request, `GET /api/dashboard` (captured from the network). | 0 non-empty cells in any broker/contact column (not even a name). |
| D2 | A page `fetch` of `GET /api/load/<id>`, as the Dispatcher and as the Super Admin. The load is the one with the most broker/contact values in the Super Admin's dashboard. | 200, with every broker/contact field blank for the Dispatcher (the Super Admin's copy still has them). |
| D3a–c | The Dispatcher's page `fetch`es of `GET /api/data` in three request shapes (the Job Tracking tab and two others), summarized in the page: the non-empty cells of broker/contact columns in every row list of the answer, and how many values look like an email address or a phone number. | 403 each: the sheet reader is Super Admin only. |

"Phone-looking" is a pattern (ten digits in the usual groupings), so it can also count a long reference number; the
email count is the sharper signal. Everything here is read-only, and safe on staging.

## The maintenance notice section (M1)

`ONLY=maintenance`, local only, on a server booted with `E2E_MAINTENANCE_NOTICE=1`. It SKIPs when the notice is off
(`GET /api/config/maintenance`), when its audience has no investors, or without the logins file's `investor2`.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| M1a | In **one tab**: Investor A signs in, sees the popup, closes it and signs out with the sidebar; Investor B signs in on the same tab. | B sees the popup: a dismissal belongs to the person who dismissed it. |
| M1b | B closes it (if shown) and signs out; A signs back in on that tab. | A does not see it again. `PASS (vacuous)` when B did not see it either: the tab's one dismissal then hides it from everyone. |

## The money-path section (P1, E1, N1, N1b, F1, E2, B1, RC1)

`ONLY=moneypath` (`STEPS` picks cases). The Super Admin signs in once, and every case but E1 shares that page; E1 signs
the driver in. With `DB_PATH`, the run first proves the server reads that file (a throwaway directory row must appear
in the Drivers Database list; `MP*` FAIL otherwise, and E1, N1, N1b, E2, B1 and RC1 SKIP). Names stay in memory: the
results name rows by id, and a spacing variant is described, never printed. No pay figure of a real driver is written
out either. `MPc` reports every restore and delete.

**Run order:** the DB check, then B1 (it reads its expense as the boot left it, before anything else runs), then P1,
E1, N1, N1b, F1, E2 and RC1.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| P1a | **UI.** Drivers Database, Edit on a fixed-pay driver: the Daily Rate is set to the driver's current resolved rate and saved, then emptied and saved. The stored terms are read back from the list the page loads, and the dialog is reopened for the screenshot. | Daily rate stored as 0; the percentage and the pay type as they were |
| P1b | **UI.** The same driver: the rate set again and saved, then typed as 0 and saved. | The same |
| E1 | **Planted, local only.** The driver's truck stores a spacing variant of their name (the space doubled). The driver files an expense for one of their own loads whose receipt window is open, from their own page as the app does, with no receipt. The stored expense is read from `DB_PATH`. | The expense carries that truck's unit and owner |
| N1 | **Planted, local only.** A throwaway Driver account (`qa-test-n1-<timestamp> driver`) beside a directory row spelled `QA-TEST-N1-<timestamp> Driver`, with an expense, a truck assignment and a Draft invoice stored under the account's name with its space doubled. The run first confirms Job Tracking has no row for it. **UI:** Users page, Edit, Linked Driver set to the directory spelling, Save. | Every planted row carries the new name: the expense and the assignment as spelled, the invoice lowercase (that column's own convention) |
| N1b | **Planted, local only.** A throwaway Driver account (`QA-TEST-N1B-<timestamp> Driver`) beside its own directory row, planted as the same name with its space doubled (the app adds no second directory row for it), with one expense under each spelling. The run first confirms Job Tracking has no row for it. **UI:** Users page, Edit, Linked Driver set to the directory spelling (offered as stored), Save. | Saved, not 409 `DRIVER_RENAME_IS_MERGE`: the account and both expenses carry the directory spelling, and that directory row is still the only one for the name, unchanged |
| F1 | **SKIPPED for now (see "Safety rails"); what it checked:** Local only. A load from the Super Admin's Active Loads, its sheet row read with the service account (formulas as formulas). **UI:** the load opened from the dashboard, Edit, Details changed (a `QA-F1-<timestamp>` suffix), Save changes. The row is read again. | Only the Details cell changed; every formula cell of the row is still a formula |
| E2 | **Planted, local only.** A percentage-paid driver who earns revenue in the month (see below). **UI:** Financials, the month's row in Monthly Performance (the current month, MTD; see below), the drill-down's Driver Pay table: the driver's Pay is read. A Fuel expense ($250, or half the driver's month net when that is smaller) is planted under their name with its space doubled, dated in that month, and the month is opened again. The response behind each opening is read too. | The driver's Pay drops by the planted amount × their percentage (±$1: the page shows whole dollars). The month's Fuel Spend rises by the planted amount on every build: the control that the receipt counts in the month |
| B1 | **Planted before boot, local only** (`plant-before-boot.cjs`). An expense with a blank truck, under a driver's own account spelling, dated today inside a truck assignment re-spelled with the space doubled. **UI:** Expenses, All, its description typed into the search box: the row's truck line (`data-field="truck"`, under the driver in the Driver column). The stored row is read too. | The startup backfill stamped it: the Driver column's truck line shows the assignment's truck (`#<unit>`), and the row stores that truck's unit and owner |
| RC1 | **SKIPPED for now (see "Safety rails"); what it checked:** Local only. A Payments Table row planted for a synthetic load `QA-RC1-<timestamp>`: the text `00123` (Invoice Number), the text `=QA` (Payment Status) and a formula (Amount Due To Carrier, `=<Payment Amount>-<Tender Fee>`), both texts written RAW; Payment Amount blank. The page then sends `POST /api/loads/from-ratecon` as the review modal does: the load number, a rate of $1,234.00 and a Details note, with no PDF. The row is read back: each cell's entered type (grid data) and the `FORMULA` render. **UI:** the Data Manager, Payments Table, searched for the load, before and after. | Only the blank Payment Amount changed (filled with the rate). The text `00123` and the text `=QA` are still text, the formula is still the same formula, and every other cell is as planted |

**Why P1 sets the rate first.** Every month but the current one may be finalized, and the month-end lock refuses a
directory edit that moves a finalized month's pay. The rate is first set to what the driver is already paid (their own
rate, else their truck's, else the $250 default), so neither save moves a figure the pay math reads. A refusal is
still possible on data that disagrees, and is scored INFO with the server's reason.

- **Local (`DB_PATH`):** a planted directory row, `QA-TEST-DRV-<timestamp>-P1`: fixed, rate 0, owner-operator share 37 %.
  The share is the inactive pay type's value that must survive. It is deleted at the end.
- **Staging (no `DB_PATH`):** a real fixed-pay driver whose resolved rate a clear cannot move. Their row is put back
  exactly as it was read, and the `update_driver_pay` audit lines stay.

**E1's fallback.** If none of the driver's loads takes a receipt today, the Super Admin files the expense on the
driver's behalf, which reaches the same truck lookup; the row says so. The expense is deleted and the truck's name
restored at the end.

**Why N1 renames by case.** The Users page offers only names in the drivers directory as a Linked Driver. A rename onto a
name the directory already holds is refused as a merge. So the one rename this page can make is a re-spelling of the
account's own directory name. The throwaway account, its directory row and every planted row are deleted at the end,
by id, and the run then counts what is left under the throwaway name (it expects none).

**What N1b adds.** The other re-spelling the page can make is by spacing: the list trims only the ends of a name, so a
directory row stored with its space doubled is offered as stored. Such a row, and the rows under its spelling, are the
account's own, and a build without the fix refuses the re-spelling as a merge (409 `DRIVER_RENAME_IS_MERGE`, its
`mergeTargets` naming that directory row and the expense). Its toast then reads "Cannot rename" between two names that
render identically. Any other refusal (a 409 with another code) is INFO. The same clean-up and count as N1 follow.

**F1's formula cell.** A row that already has a formula keeps it as the test's subject. Otherwise `=1+1` is written
into an empty column that no feature reads (never a money, status, date, contact, address or driver column; a column
that reads like progress or holds a link only when nothing else is empty). The run then waits, up to about 80 s,
until the server's cached copy of the sheet shows the computed value, as a person opening the load would see it.
Afterwards every cell that differs from the first read is written back (formulas and numbers as entered, text as
plain text), the planted formula is cleared, and the row is read once more to confirm it matches.

**E2's driver.** The driver pay month rows are keyed by the directory row that wins for the name (the lowest id, as
the pay math picks it). E2 uses a percentage-paid driver with revenue in the current month when there is one. With
none, it switches the fixed-pay driver with the most revenue this month to percentage (40 %) in the copy for the step,
and restores the directory row's pay type and percentage at the end. The name must have a space to double, and no
account or directory row may hold the doubled spelling. The planted expense is deleted by id. The results report the
Pay's move as a share of the expected deduction; they give it in dollars only when the percentage is the 40 % the
step set and the receipt is the default $250. The month is the current one (the receipt dated today). When no driver
has revenue in it yet, early in a month, it is the previous month while that is still open (not finalized in
`period_locks`), with the receipt dated its last day. With neither, E2 SKIPs.

**Why B1 is planted before boot.** The backfill runs once per boot, over every expense with a blank truck, so a row
planted into a running server's copy is never seen. B1 reads what the row stores: a unit means it was stamped; `NULL` means an older build
ran the backfill and found no truck (it rewrote unmatched rows); `''` means no truck was found by a build that writes
only matched rows, or that no boot has processed it yet. The run compares the row's plant time with the server's pid
file to tell those apart: a server that booted before the plant scores INFO.
The backfill leaves finalized months alone, so the row is dated today, in an open month.

**RC1's rows** (while it ran; it is SKIPPED for now). The rows RC1 and the import write are the first free rows below each tab's data. Each is snapshotted
first and must be empty. The import appends one Job Tracking row, updates the planted Payments Table row, and appends
one Job Details row, which carries no load id (the tab's key column is unnamed), so it is recognized by position and
by the Payment it holds. At the end each row that differs from its snapshot is put back from it (values and formats,
`updateCells`), only when it holds this step's load, and read again. Each tab's data must then end where it did. The
import's rows in the copy are deleted as well: its dispatch notification, and any document or `load_coordinates` row
(none, with no PDF and no addresses). Its `create_load_ratecon` audit line stays, as the harness's other audit lines
do. The server's 60 s cache of Job Tracking can still list the load for up to a minute after the clean-up. While the
sheet rows are live, `plant-journal.json` records their addresses.

## The names section (K1–K3)

`ONLY=names`. **SKIPPED in every run for now** (see "Safety rails"): the steps planted rows in Job Tracking and put
each back from a snapshot of its entered values and formats read with the Google API and the main checkout's key,
which the harness no longer has; the Sheets stand-in does not model formats or formulas. The table below is what the
steps checked, for when a stand-in that models both brings them back.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| K1 | The Dispatcher dispatches a real load to a driver name that reads as a built-in property name, through the request the Job Board's Assign sends (its dropdown cannot offer such a name). The row is read back. | 400 `DRIVER_NAME_RESERVED` naming the field; the row is unchanged |
| K2 | That name is stored in the Driver cell of a completed load in the current open month (as someone with access to the sheet could), after a baseline read. **UI:** the Super Admin opens the Dashboard and Financials. | Both load (200); an unrelated driver's figure and the fleet revenue match the baseline; the load counts as unassigned |
| K3 | The Dispatcher edits a load and saves a harmless changed cell as a value the sheet would store as a formula, then as a plain signed number. | The first is refused 400 `FORMULA_NOT_ALLOWED`, shown on the page, with nothing written; the plain number is saved |

**Run order.** K1 and K3 run first and K2 last. **After a BEFORE run, stop that server and never reuse it:** a build
without the fix can be left in a broken state for the rest of that process, so every run gets a fresh server.

## The invoice editor section (I1–I14b)

`ONLY=invoice` (`STEPS` picks cases). The Super Admin signs in once and every step shares that page. The editor is
`InvoiceDraftPreviewModal.vue`: it opens with `POST /api/loads/:loadId/draft-invoice?dryRun=1` and re-renders as you
type with `POST /api/loads/:loadId/invoice-preview`. The evidence is the page's own requests and responses, the form,
the Gmail draft the fake captured (I14, I14b), and the invoice PDF the server rendered: each `invoicePdfBase64` is
decoded and its text read in Node with the app's
own `pdfjs-dist` (`client/node_modules/pdfjs-dist/legacy/build/pdf.mjs`). The "Notes" label prints letter-spaced and
upper-cased (`N O T E S`), so it is matched with its spaces removed. Only ids, booleans, codes and the typed test
values are written out: the subject is shown from `Order #` on (`<broker>` stands for the broker's name), and the
Job Tracking row, the recipient and every amount stay in memory.

**The load** is discovered at run time, from the Super Admin's own `GET /api/dashboard` and `GET /api/documents/<id>`
(no draft budget spent): a Completed load whose status reads delivered, completed or POD received, with a POD.
Non-Bison loads come first (a Bison load renders nothing until its Order # and PO # are typed), then loads with a
Payment (so the dryRun renders a PDF), then loads with no draft yet (no second confirm on Approve). The first whose
dryRun answers 200 is used, trying at most four. A Bison load still works: I1 ticks "This rate confirmation has no PO
#", and a load with no derivable total gets 1234.00 typed (Approve then confirms the edited total).

**Budgets, per server process:** one sign-in; `POST …/draft-invoice` (25 per 15 minutes per user, the `?dryRun=1`
opens included) about thirteen times (I1, I7's approve, I8's reopen, IB's open, I13a–d, I13f, and one open and one
approve each in I14 and I14b), plus one per candidate whose dryRun failed; `POST …/invoice-preview` (120 per 15
minutes) about thirty-five times. A second full run inside 15 minutes can run out of draft requests: restart the server
between runs.

**What it writes:** the approve (I7) mints the next invoice number, in the copy. Locally it creates no mail draft
and no draft record: `boot-server.sh` blanks Gmail and the n8n invoice webhook, so the route answers 200 with
`preview: true`. I8 plants one `load_invoice_drafts` row, recorded in `plant-journal.json` by id, and deletes it at the
end of I8, at the end of the section, and on Ctrl-C. `Ic` reports the delete. Nothing writes the sheet: I7j proves it
for the load under test. On a server booted with `E2E_FAKE_GMAIL=1`, every approve (I7, I14, I14b) also mints a
number, is captured in `<work dir>/fake-gmail/` (nothing is sent), and writes a draft record in the copy. The run
records each such record in `plant-journal.json` and deletes it by id once its step has read the capture: left in
place, its note would pre-fill the next editor as carried over, and change I2's render on the next run. The
records' `invoice_draft_created` audit lines stay, as the harness's other audit lines do.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| I1 | **UI.** Dashboard → Completed → the load (searched by number) → **Draft Invoice Email**. A page `fetch` of `GET /api/load/<id>` then reads the load's Job Tracking row, before any edit. | The editor opens (the dryRun answers 200); the row is read (kept in memory) |
| I2 | **UI.** Type `9900310-$700 ADV` into ORDER #. The invoice-preview response it triggers is read. | No error under the field; the hint "Invoice only — Job Tracking is not changed." shows; the SUBJECT in the response and on the form ends `Order #9900310-$700 ADV`; the PDF prints `Order: #9900310-$700 ADV` |
| I3a | **UI.** Type `A (ADV): 50% + fee & 'tax' @ dock`. | Accepted; the SUBJECT ends with it, with a literal `&` (never `&amp;`), and so does the PDF |
| I3b | **UI.** Type `9900310<b>`. | The error "Must start with a letter or number — any characters except < and >, 80 max." under the field; no preview request carries it; Approve disabled |
| I3c | **UI.** Paste an 81-character value (select all, then text insertion, as a paste); then put back `9900310-$700 ADV`. | The field holds the first 80 characters (`maxlength="80"`); the put-back value renders |
| I4 | **UI.** Type a three-line note into NOTES: `Advance $700 paid at pickup.` / `Detention 2h — see POD.` / `Ref <ADV-9900310> & thanks`. The viewer is then panned and zoomed onto the totals row for the screenshot. | The counter reads `79 / 500`; the PDF has the "Notes" label followed by the three lines, in order, exactly as typed (`<ADV-9900310>` and `&` literal, no `&amp;`); the preview's email body does not carry the note |
| I5 | **UI.** Clear NOTES. | No "Notes" label and none of the note's text in the PDF; its text and positions are identical to I2's render (the same fields, no note), so the totals box stands alone with no gap or blank box |
| I6 | **UI.** Type a note, then **Reset to extracted values**. | NOTES empty with no "edited" badge; the next preview (notes `""`) has no "Notes" section |
| I7 | **UI.** Type a note and the Order # `9900310-$700 ADV`, then **Approve & Create Draft**, accepting any confirm. The approve request is read. Local only unless `E2E_INVOICE_APPROVE=1`. | The request body carries `notes` exactly as typed and `orderNumber: "9900310-$700 ADV"` |
| I7r | The approve's response, then the message under the load's title in the load dialog (`.draft-result`) once the editor closes. | Scored only when the response has `preview: true` (no mail target — locally always, since `boot-server.sh` blanks Gmail and the n8n webhook): the message does **not** say "Draft ready in Gmail" and says no Gmail draft was created ("Invoice … was generated, but no Gmail draft was created — this server has no mail account configured."). Any other response (a real draft): INFO. The row also lists the response (200, `preview: true`, the server's note "No Gmail/n8n draft target configured"; its own PDF prints the note) |
| I7j | A page `fetch` of `GET /api/load/<id>` again, compared field by field with I1's read. | Identical: the editor wrote nothing to Job Tracking |
| I8 | **Planted, local only.** A `load_invoice_drafts` row for the load with a two-line note (and minimal other columns). `GET /api/loads/<id>/invoice-draft` must return it first, which proves `DB_PATH` is the server's file (otherwise it is deleted again and I8 SKIPs). **UI:** reload the page and open the editor again. | NOTES is pre-filled with the saved note exactly; the dryRun echoes it; the dryRun's own PDF prints it under "Notes" |
| I8b | **Planted, local only**, while I8's note is there: a page `fetch` of `POST /api/loads/<id>/invoice-preview` with an otherwise valid body and **no** `notes` key, as a tab still running a bundle from before Notes sends it. | Its PDF prints the saved note under "Notes": the approve's rule for an omitted key (the last approved note), so that tab previews what it would send |
| I8h | **Planted, local only**, in I8's editor: the NOTES box is read with the pre-filled note untouched; then **UI:** click into it and type ` (edited)` at the end of the note. | While untouched, "Carried over from this load's last approved invoice — clear it or use Reset if it no longer applies." shows under NOTES; after typing it is gone. SKIPs when I8 had no note to pre-fill |
| I9, I9a–c | Page `fetch`es of `POST /api/loads/<id>/invoice-preview` with `X-Requested-With`, as `useApi` sends them. The body is otherwise valid (invoice #, invoice date, total, recipient, and an Order #, `9900310`, that every build accepts); I9 is that body as it is, the control. | I9: 200. I9a, notes of 501 characters: 400 `INVOICE_NOTES_TOO_LONG`. I9b, `notes: ["x"]`: 400 `INVOICE_NOTES_INVALID`. I9c, `orderNumber: "a<b"`: 400 `ORDER_NUMBER_INVALID` |
| I10 | **UI.** The "Email message" tab, in I1's editor. The latest render's email HTML is also rendered the way a mail client shows it (see below), for the message the untouched draft carries. | A `<textarea data-testid="idp-email-body">` that takes typing, holding the generated message from the greeting to "Thank you,": the response's `emailBodyDefault`, the text the untouched draft renders above its signature, and for a load that is not Bison's the harness's own copy of the generated text. Below it, `[data-testid="idp-email-signature"]` shows the signature, the logo and the confidentiality notice with nothing editable, and the response's `emailSignatureHtml` is byte-identical to the signature before the fix. The To and Subject lines as before (read-only: the recipient and the form's SUBJECT). The box is the tab's only editable element |
| I11 | **UI.** A six-line message typed into the box (a blank line, `<b>not bold</b>`, `&`, quotes); the Invoice tab and back; then a note typed into NOTES, and its render. | The "edited" badge (`[data-testid="idp-email-body-edited"]`) and no error; the text as typed, line breaks included, after the tab switch and after the render; the badge stays. Whether the render's request carried the message is recorded, not scored: an edit may travel on the approve alone |
| I11b | **UI.** The box emptied, then left with blanks and line breaks only. | The inline error (`[data-testid="idp-email-body-error"]`) each time, and Approve disabled |
| I12 | **UI.** **Reset to extracted values** (for a Bison load the Order # is typed again first, as in I6). | The generated message back in the box (the render's `emailBodyDefault`; for a load that is not Bison's, the harness's copy), no badge and no error |
| IB | **Local.** The Bison load (below): the page reloaded, Completed Loads → the load → **Draft Invoice Email**, the editor's own dryRun handed the synthetic Bison rate-con; then the Email message tab. | The dryRun answers 200 with the rate-con's Order # `9900312`, PO # `4455667` and Move # `8899001` (source `upload`); the form's ORDER # and PO # show them; the generated message names all three (`Order # 9900312.` … `8899001 & PO #4455667`) |
| I10c | **UI**, in IB's editor, the message untouched: a note typed into NOTES (a field the message does not name), and its render. | The box still holds the dryRun's generated message exactly, its PO # sentence (`& PO #4455667`) included, and no "edited" badge. The render's request is recorded: whether it sent the PO # |
| I10b | **UI**, the message still untouched: `9900313` typed into ORDER # (a number the message names), and its render. | The box follows the render: it holds the render's `emailBodyDefault`, which names `Order # 9900313.` where it named the Order # before, and no "edited" badge |
| I11c | **UI.** A message typed into the box; ORDER # changed to `7101854`; the Invoice tab; back, **Keep my message**; ORDER # changed to `9900315`; **Use the new message**. Screenshots `i11c-1-stale-hint`, `i11c-2-stale-footer`, `i11c-3-kept`, then the row's own. | After the first change: `[data-testid="idp-email-body-stale"]` shows, with "Keep my message" (`idp-email-body-keep`) and "Use the new message" (`idp-email-body-use-default`), and the typed text is kept. From the Invoice tab: the footer's `[data-testid="idp-email-body-stale-foot"]` shows and Approve is disabled. Keep my message: the hint clears, Approve is enabled, the typed text is unchanged and the "edited" badge stays. After the second change, Use the new message: the box holds the new render's `emailBodyDefault` (naming `Order # 9900315.`), no badge, no hint |
| I13 | A page fetch of `POST …/invoice-preview` with I9's body and a message of exactly 5,000 characters (the control). | 200. `PASS (vacuous)` when the response has no `emailBodyDefault` (a build that ignores the field) |
| I13a–d | Page fetches of `POST …/draft-invoice?dryRun=1` (a query parameter: nothing is created) with the body the editor opens with, `{}`, plus `emailBody`: `""`, blanks and line breaks only, 5,001 characters, and `42`. | 400 `INVOICE_EMAIL_BODY_EMPTY` (a, b), `INVOICE_EMAIL_BODY_TOO_LONG` (c), `INVOICE_EMAIL_BODY_INVALID` (d) |
| I13e | The same four messages on `POST …/invoice-preview`, with I9's body. | The same four refusals |
| I13f | A page fetch of `POST …/draft-invoice?dryRun=1` on the Bison load with the body the editor opens with, `{}`: no rate-con to read, so its Order # could not be read (`needsOrderNumber`, `orderNumberSource: "load-id-fallback"`). When the Order # was read (a server that reaches the rate-con), SKIP. | `emailBodyDefault` does not name our load id as the Order # (`Order # 99000201`): it is not Bison's Order # |
| I14 | **Local, fake Gmail** (`E2E_FAKE_GMAIL=1`, `DB_PATH`). The page reloaded and the editor opened afresh; a six-line message typed into the box; **Approve & Create Draft**. The draft the fake captured is read back and rendered (below). | One draft captured, with the IMAP flags `\Draft` and `\Seen`. The message above the signature reads exactly as typed: the lines in order, each line break a break, the blank line visible, `<b>not bold</b>` as text. Then the signature, logo and notice, byte-identical to before, and nothing after them. To and Subject as the tab and the form showed them; the invoice PDF and every POD the dryRun listed attached |
| I14b | **Local, fake Gmail.** The editor opened afresh, nothing typed, **Approve & Create Draft**. | One draft captured, with `\Draft` and `\Seen`; the message above the signature is the one the tab showed, and the generated text; the signature, To, Subject and attachments as in I14. Whether the draft's HTML is byte-identical to the email HTML the editor rendered is recorded |
| Ic | Local only. | The planted row, and the draft records the approves wrote with the fake Gmail, deleted; no plant journal left |

**Run order:** I1–I6, then I10, I11, I11b and I12 (in I1's editor, before I7's approve closes it), I7 (I7r, I7j), I8
(I8b, I8h), I9, then IB, I10c, I10b and I11c (IB reloads the page onto the Bison load's editor), I13 (I13a–e), I13f,
I14, I14b, and Ic.

**The Bison load (IB, I10c, I10b, I11c, I13f).** A Bison message names the load's Order #, Move # and PO #, where a
message for any other broker names only our load number, so a field change can only move a Bison message. The load is
`99000201`, a delivered Bison load with a POD on the local copy (`E2E_BISON_LOAD` picks another; the steps SKIP, with the
reason, when it is not a delivered Bison load with a POD). Locally its rate-con is out of reach: it lives in the
production Drive folder, which `boot-server.sh` leaves unconfigured, and no local document row holds a rate-con file. So its own dryRun
cannot read an Order #, which is exactly I13f's case. For the editor steps, IB hands the editor's own dryRun request a
synthetic Bison rate-con (`page.route` adds `rateconPdfBase64` to the request's body, `{}`: an upload, one of the
route's own rate-con sources). The PDF carries only the "Billing Information" block that `lib/broker-invoice.js`'s
deterministic scan reads (`Order #: 9900312`, `LEG #:`, `PO #: 4455667`, `Move #: 8899001`), with no trailer, total or
address, so the trailer check, the total and the recipient stay the load's own. The editor then holds what production's
does when the rate-con is found. Only that one request is changed, and the dryRun creates nothing. It is local only: a
server that reaches the real rate-con would read that one first.

**How a captured draft is read (I14, I14b).** The fake's `readCapturedDrafts(dir)` runs in a child process, so
nothing that module loads can touch the run's own connections; the drafts that appeared since the click are the
approve's. Their HTML is rendered in a blank page of the run's browser with none of the app's CSS, so a paragraph keeps
its margins as in a mail client, and nothing is fetched but the logo (answered locally). The text a reader sees is that
page's `innerText`, and the message is what comes above the signature's `--` line: a blank line typed must read as a
blank line, and a single line break as a single one. The screenshots `i14-captured-draft.png` and
`i14b-captured-draft.png` show that rendering under a header naming the capture's flags, To, Subject and attachments;
`i14-edited-body.png` and `i14b-generated-body.png` show the editor just before Approve.

**The signature the harness holds the fix to.** `INV_SIGNATURE_HTML` in `e2e.mjs` is the signature, logo and
confidentiality notice exactly as `lib/broker-invoice.js` wrote them at `61406a1`, and I10, I14 and I14b require those
bytes. The generated message of a load that is not Bison's is held the same way (`invGeneratedText()`: four paragraphs,
a blank line between each). A deliberate change to either must update the harness with it.

**On the build without the editable message** (`61406a1`, the BEFORE baseline): I1–I9 PASS. I10 FAILs: the Email
message tab has no editable element, its message is a read-only preview of the whole email (message, signature, logo
and notice in one block), and typing into it changes nothing. I11, I11b and I12 FAIL (no box). I13 is
`PASS (vacuous)`, and I13a–e FAIL: the server ignores `emailBody` and answers 200. On a server with the fake Gmail,
I14 FAILs without sending an approve (no box to type into), and I14b FAILs on `\Seen` alone: the draft is created
unread, with the flag `\Draft` only, while its message, signature, To, Subject and attachments already hold. (That
baseline predates the Bison steps: IB, I10b, I10c, I11c and I13f were added in the next round.)

**On the build with the editable message, before the review follow-ups** (`bae837e`): every earlier row passes, I14
and I14b included (with the fake), IB opens the Bison editor, and I10b passes (the untouched box already follows the
Order #). I10c FAILs: the render of a NOTES change is sent no PO # the dispatcher did not type, so the untouched Bison
message loses its PO # sentence ("… The driver ID number for pickup is 8899001."). I11c FAILs: the stale hint and the
footer's note show and "Use the new message" works, but there is no "Keep my message", and Approve stays enabled on the
Invoice tab. I13f FAILs: the generated message reads "… for Bison Transport Order # 99000201.", our load id.

**On a build without the feature** (a BEFORE baseline): the Order # keeps its old rule (letters, numbers, spaces and
`. _ / # -`, 40 max), so I2 and I3a are refused by the form, I3c's field holds 40 characters, and I3b's refusal carries
the old sentence (a FAIL on the wording: `<` is refused on both builds). The editor has no NOTES box, so I4–I6 FAIL. I7
finds Approve disabled (the `$` in the Order #). The draft table has no `notes` column, so I8 and I8b FAIL. The server
ignores `notes`, so I9a and I9b answer 200. I1, I7j, I9 (the control) and I9c pass on both builds. There is no
approve there, so no I7r row, and I8h SKIPs (nothing is pre-filled).

**On a build with Notes but before the follow-ups** (`718e386`): I7r FAILs — the load dialog says "✓ Draft ready in
Gmail" although the response is `preview: true` and no draft exists — and I8h FAILs (no "carried over" hint). Every
other row passes.

## The investor terms section (T0–T11)

### T0: what `/invest` shows today

`ONLY=terms STEPS=T0`, local and staging, no sign-in: `/invest` is public, and it sends a signed-in user elsewhere. Each test
investor gets a **fresh anonymous browser context**. It records what a prospective investor is shown before any change
to the payment terms, so the Expected column is the same on every row: default 50/50 terms, no `AMENDMENT`, identical
for A and B.

**The walk-through, per investor** (`InvestorApplyView.vue`, as a person does it; the guided wizard, which opens by
itself, is closed with its own button):

1. Step 1 of 3: the application, all fake. Legal name and contact `QA-TEST Investor A <timestamp>` (B for the second),
   `QA-TEST DBA A`, `1xx QA-TEST Street, Testville, TX 75001`, a `(555) 010-01xx` phone, `qa-test+<ts>a@example.com`,
   EIN `00-000000x`.
2. Step 2 of 3: one fake vehicle (VIN `QATEST0000000000A`). Then each document card opens the signature page
   (`InvestorSignModal.vue`), which fetches its preview. The master and the lease are read, and the viewer is pointed
   at the page carrying the clause for a second screenshot (the iframe's `#page=` open parameter; the document is not
   touched). Each document is signed as a person signs it: the consent box, the typed name (the same QA-TEST name),
   strokes drawn on the canvas, **Sign Document**. The page then renders the preview again, with the signature.
3. Step 3 of 3: fake banking (`QA-TEST Bank`, routing `000000000`), then **Review & Complete**, which only opens the
   review modal. There, "Signed — View Document" for the master and the lease: both read, as above.
4. **Confirm & Complete Onboarding is never pressed.** On top of that, every request from these pages that is not a GET,
   the preview route or the read-only W-9 check is aborted in the browser; T0l lists any that was attempted.

**The read-only W-9 check.** Step 1's Continue, and each W-9 signature, send `POST /api/public/investor-w9-check`: it
asks whether the W-9 can print the typed legal name, business name, address and signature name (the application's own
`lib/w9-input.js` check), and answers 200 `{ ok: true }` or the 400 the application would get. It stores, renders and
sends nothing, so the pages let it through (`TERMS_READ_ONLY_POSTS` in `e2e.mjs`). T0l and Tm list it, with its
status, apart from the writes, and it never counts as one. Everything else that is not a GET or the preview, above all
`POST /api/public/investor-apply`, is still aborted. T0 sends it four times (twice per investor), under its own limiter
(60 per 15 minutes per IP).

**How a PDF is read.** Every document is the stateless preview, `POST /api/public/investor-preview-pdf/<docKey>`.
The page reads it with `res.blob()`, and Chromium keeps no copy of a body read that way (Playwright's `Response.body()`
answers empty). So the preview request is passed through a route: `route.fetch()` sends the page's own request
(method, headers, body) to the server, the harness keeps the bytes, and `route.fulfill()` hands the page that exact
response. The text is read with the app's own `pdfjs-dist`, as in the invoice section, whitespace collapsed; images are
counted from the operator list.

| Step | How it is shown | Expected |
|---|---|---|
| T0a / T0e | A / B: the master agreement's preview on the signature page, before signing. | `distributed according to a 50/50 split` and `Participant Distribution (50%)` present; `AMENDMENT` (upper case, so the boilerplate "amendment" of §7.06 does not count) absent |
| T0b / T0f | A / B: the lease's preview on the signature page, before signing. | `50/50 profit participation model` present; no `AMENDMENT` |
| T0c / T0g | A / B: the master from the review modal, "Signed — View Document". | As T0a, and the signed copy is the signer's: their typed name is in the text, and the drawn signature is embedded (more images than the unsigned copy) |
| T0d / T0h | A / B: the lease from the review modal. | As T0b, with the same signer check |
| T0i | The master's §3.3, from `3.3 Revenue Participation` up to `3.4 Settlement Cycle`, in all four master PDFs (A and B, signature page and review). | Present in all four and identical; the row quotes it |
| T0j | The lease's §2.01, from `2.01 Lease Payments` up to `2.02`, in all four lease PDFs. | Present in all four and identical; the row quotes it |
| T0k | The JSON body keys the page sent to the preview route (sorted), unsigned and signed, and those of `banking` and `vehicles[0]`; the preview count per investor. | INFO: recorded for a later regression check |
| T0l | Every write the pages attempted; the read-only `POST /api/public/investor-w9-check` calls are let through and listed apart, with their status, as non-writes. | No attempted write (the W-9 check is not one), and both walk-throughs reached the review |
| T0m | The browser console's errors, page errors and failed API requests on `/invest`. | INFO |

**Why the typed name is checked the way it is.** The renderer replaces the signer's signature slot ("Participant
signature", "Lessee signature") with the drawn image, so the typed name is never printed on the signature line. It
appears because the same name was given as the legal name and the contact, and the signature shows up as images: the
unsigned copies have none, the signed master three and the signed lease two.

**Budget and writes.** No sign-in. The preview route allows 30 renders per 15 minutes per IP, and each investor makes
8 (three opens, three re-renders after signing, two from the review), so a run makes 16: a second run against the same
server within 15 minutes gets 429s. Locally, restart the server between runs. The preview route writes nothing, and the
application is never submitted, so the section leaves nothing behind locally or on staging. The QA-TEST data lives only
in the two browser contexts, which are closed at the end.

### T1–T11: per-investor payment terms

`ONLY=terms STEPS=T1,T2,T3,T4,T5,T6,T7,T8,T9,T10,T11`, local and staging. The feature (the shared contract): a Super
Admin creates a personal invite link on `/investors` that carries payment terms, either a 50/50 split with extra details
or a fixed monthly lease. The applicant who opens it sees them read-only and signs contracts carrying them as
"AMENDMENT NO. 1". Plain `/invest` keeps T0's contract. The steps address the UI by the contract's `data-test` names
(`invites-panel`, `invite-name`, `invite-email`, `invite-type-split|lease`, `invite-amount`, `invite-details`,
`invite-create`, `invite-link`, `invite-terms-card`, `sign-terms`, `review-terms`, `invite-error` with `data-code`,
`investor-terms-section`).

**Who signs in:** the Super Admin once; every admin step shares that page. T7 signs in once more, as a throwaway test
Investor (`QA-TEST-INV-<timestamp>`) that it creates through `POST /api/users` with a random password held in memory
only, and deletes at its end. Applicants are fresh anonymous contexts with T0's safety net: every write but the preview
route, the read-only W-9 check (let through and listed as a non-write) and T8's one submit is aborted in the browser,
and a successful submit is kept from leaving for `logisx.com`.
Invite tokens are credentials: the results never print one (the link dialog's screenshot does show it; the invites are
revoked or used by the end of the run).

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| T1 | **UI.** `/investors` → the invites panel → the form: `QA-TEST Invite Split <ts>`, `qa-test+<ts>@example.com`, split, details "Quarterly review call with owner.", Create. | `POST /api/admin/investor-invites` 201; a dialog whose `invite-link` value matches `/\/invest\?invite=[A-Za-z0-9_-]{43}$/`; the panel's row shows Active and a 50/50 summary |
| T2 | **UI.** A lease invite: amount "2,000", then Create; then "2000", with details of two lines, the second typed with a U+202E (right-to-left override) inside it. | "2,000": an inline error (one that is gone once the amount is valid, or `aria-invalid`) and no invite with that email in `GET /api/admin/investor-invites?status=all`. "2000": 201, the link, a row showing Active and $2,000.00; the saved details are both lines with no bidirectional control character, and none is shown in the panel |
| T3a | **Anonymous.** The split link, step 1 filled (`QA-TEST Investor S <ts>`), step 2. | `invite-terms-card` shows "50/50" and the details, with no input, select, textarea or contenteditable in it. Also recorded: the URL keeps `?invite=`, and the token travels in `X-Invite-Token`, not in the URL of `GET /api/public/investor-invite` |
| T3b | The master agreement card: the preview PDF. | Contains "AMENDMENT NO. 1", the details and "50/50 profit split"; not "Fixed monthly lease payment" |
| T3c | That preview's request body. | `invite_token` (the link's own) and no key that reads as terms (`pay`, `lease`, `amount`, `detail`, `term`, `split`, `amend`, `revision`) beyond T0's list |
| T4a | **Anonymous.** The lease link (`QA-TEST Investor L <ts>`): step 2's card, and `sign-terms` on each signature page. | The card, and `sign-terms` on the master and the lease, read-only and showing $2,000.00; the card's details carry no bidirectional control character; no `sign-terms` on the W-9 |
| T4b | The master agreement's preview. | Contains "$2,000.00" and "fixed monthly lease payment"; not "distributed according to a 50/50 split" |
| T4c | The vehicle lease's preview. | Contains "$2,000.00" and "Fixed Monthly Lease Payment"; not "Disbursements shall be calculated based on the 50/50 profit participation model" |
| T5a | All three signed, fake banking, Review & Complete. | 3/3 signed; `review-terms` shown, read-only, with $2,000.00 |
| T5b | Review → "Signed — View Document", the master agreement. | Contains "$2,000.00"; more images than T4b's unsigned copy (the drawn signature is embedded) |
| T6a | **Anonymous.** Plain `/invest` (`QA-TEST Investor N <ts>`), step 2. | No `invite-terms-card`, no `invite-error`, no `GET /api/public/investor-invite` |
| T6b | The master's preview. | "distributed according to a 50/50 split" and "Participant Distribution (50%)"; no "AMENDMENT"; §3.3 equal to T0's |
| T6c | The lease's preview. | "50/50 profit participation model"; no "AMENDMENT"; §2.01 equal to T0's |
| T6d | The preview bodies, unsigned (master, lease) and signed (the master re-render). | Exactly T0's keys (T0k); signed adds `signatureImage`, `signatureText` |
| T7a | **The test Investor**, page fetches: `PUT /api/investor/config?ownerId=<own id>` `{"investor_split_pct":"99"}`, with a GET before and after. | 403; the GETs agree |
| T7b | `POST /api/admin/investor-invites`. | 403 |
| T7c | `PUT /api/admin/investor-invites/<the lease invite>`. | 403 |
| T7d | **Anonymous** (a cookie-less request context): the master preview with the lease token and `payment_type: "split"`, `lease_amount: "1"` (plus `paymentType`, `leaseAmount`, `details`, `amendment_details`). | The PDF still shows $2,000.00; no $1.00, no injected details, no 50/50 §3.3 |
| T7e | **Super Admin**: `PUT /api/investor/config` with no `ownerId`; the body is the global `investor_split_pct` as read, so a build that still accepts it writes nothing new. | 400 `OWNER_ID_REQUIRED` |
| T7f | `DELETE /api/users/<the test Investor>`. | 200 |
| T8a | **Local (`DB_PATH`) or `E2E_TERMS_SUBMIT=1`.** T5's page: Confirm & Complete Onboarding; then the admin panel. | 200 with an application id (recorded in "Discovered ids"); the body carries the token and `invite_terms_revision`; the lease row shows Used |
| T8b | The lease link, opened again in a fresh context. | `invite-error` with `data-code="INVITE_USED"`; no form |
| T8c | **UI.** `/investor-applications`: the chip under the lease applicant's name (`application-terms` in the row found by `application-name`), the row's View button and status select, and the row's detail. | The chip reads "Lease $2,000/mo"; View and the select sit fully inside the table's box; the detail shows $2,000.00 (the API's `payment_terms_summary`, `payment_terms` and `paymentTerms` are recorded too) |
| T8d | `PUT /api/admin/investor-invites/<the used invite>` (amount 2500). | 409 `INVITE_LOCKED` |
| T9 | T3's tab, still on step 2 of the split link. **UI:** the Super Admin presses Revoke on its row (a native confirm is accepted; an in-page one is confirmed, with the reason "QA-TEST e2e" when it asks). The tab then opens a document. | The revoke answers 200; the tab shows `invite-error` with `data-code="INVITE_REVOKED"` |
| T10 | **UI.** Add Investor `QA-TEST-INV-<ts>-REC`, its name clicked in the Investor Directory (the detail modal), then a page fetch `PUT /api/investors/<id>` (a notes change), which refreshes the list over the socket. | 2 s later the modal and its `investor-terms-section` are still visible. The record is deleted at the end |
| T11 | An API-made lease invite ($1,500). **Anonymous:** its link, the master signed. The Super Admin `PUT`s the amount to 1750 (`expectedRevision`). The tab opens the lease. | The lease preview carries the new `X-Payment-Terms-Revision`; the page shows "LogisX updated the payment terms in your invitation. Please review and sign the agreements again."; the master is no longer signed |
| Tm | Every anonymous page of T3–T11. | INFO: aborted writes (the read-only `POST /api/public/investor-w9-check` is not one: it is let through and listed apart, with its status), console errors, renders per page |
| Tc | **Always runs.** | Every invite the run made that is still active is revoked (and any earlier run's `QA-TEST Invite …` left active). Every application it made (and any earlier run's QA-TEST one) is soft-deleted, then, locally, hard-deleted by id. The test user and record are deleted. Ids only |

**Steps build on each other.** T3 and T9 use T1's split link, T4 and T7d T2's lease link, T5 continues T4's tab, T8
submits T5's application, and T9 reuses T3's tab (it opens its own when T3 did not run). `STEPS` adds what a picked step
needs, and those steps record their rows too. A step whose input is missing records one FAIL row, "not reached", naming
what was missing.

**What it writes, and where it is cleaned up:**

- **Invites:** T1's split, T2's lease (and a second one if the build wrongly saves "2,000"), T11's. Tc revokes each one
  still active; T8's lease is used, and T9's split is already revoked. Their rows and audit lines stay.
- **T7's throwaway Investor account:** deleted at T7's end, or by Tc. Its `investor_config` rows go with it (the
  delete's own cascade).
- **T8's application** (local, or `E2E_TERMS_SUBMIT=1`): Tc soft-deletes it through `DELETE /api/investor-applications/<id>`.
  Locally it then deletes it from the copy by exact id, with its `investor_onboarding`, `investor_onboarding_documents` and
  `investor_payment_info` rows. It deletes only an application with a QA-TEST name that has been soft-deleted. It also
  deletes the three signed PDFs the server wrote under this checkout's `uploads/investor-onboarding-signed/`, each only
  when its sha256 equals the artifact hash the row recorded. On staging the soft-deleted row stays.
- **T10's investor record:** deleted at T10's end, or by Tc.
- Nothing is planted, so the section needs no `plant-journal.json`. A run that dies mid-way leaves at most these rows,
  and the next run's Tc revokes and deletes the QA-TEST ones it finds.

**Budget.**

- **Previews:** `POST /api/public/investor-preview-pdf` allows 30 renders per 15 minutes per IP, and refused requests
  count. T1–T11 make about 17: T3 1, T4 4, T5 3, T6 3, T7d 1, T9 1 (the refused one), and T11 3–4. T0 makes 16.
  **T0 and T1–T11 together (33) do not fit one window**, and the run warns when the steps picked add up to more than 30.
  So run them as two parts, each on a fresh server process locally, or 15 minutes apart on staging. The recipe's part 6
  does this.
- **Sign-ins:** 2 (the Super Admin and the test Investor). `GET /api/public/investor-invite` (60 per 15 minutes) is
  called a handful of times, and so is the read-only `POST /api/public/investor-w9-check` (60 per 15 minutes).

**Staging.** The logins file needs only `superAdmin`. Everything but T8 runs there as it does locally. T8 SKIPs unless
`E2E_TERMS_SUBMIT=1`: it writes a real application, which also sends staging's new-application emails wherever staging
has a mail target, and Tc can only soft-delete it.

**On a build without the feature:** T6 PASSes on both builds; it is the regression control, holding plain `/invest` to
T0. T7f and Tc PASS as well.

**What the steps assume about the UI** (not fixed by the contract; check them against the built feature):

- The create form sits in the invites panel. It is either already open, or behind the panel's closed `<details>` or a
  button whose name reads like "New invite" (T1 tries all three).
- The type choice may be a radio or a button: a radio is checked (forced, for a styled one), anything else clicked.
  `invite-amount` shows once "lease" is chosen.
- The link dialog closes with a Close / Done / OK button, or on Escape.
- A row in the panel is the smallest element holding the invitee's name and a status word (Active / Used / Revoked /
  Expired). Its summary carries "50/50" (split) or "$2,000.00" (lease). Revoke is a button in that row.
- The inline error for "2,000" is an element with `role="alert"`, an error / invalid / danger class, red text, or
  `aria-invalid="true"` on the amount box.
- `invite-terms-card` is shown on step 2 of 3 (Fleet & Documents). The cards' text carries "50/50" or "$2,000.00".
  `sign-terms` shows on the master and lease signature pages only.
- The revision notice is found by its text.
- The detail modal on `/investors` is a fixed-position element under `<body>` that holds the record's name.
- `/investor-applications` has a column whose header reads "Terms", and the detail dialog (`role="dialog"`) has a
  "Payment Terms" section.
- An invite link may pre-fill and lock the legal name or email; a locked field is left as it is, and the name the form
  holds is used.

## The investor-fixes section (F1–F14)

`ONLY=investorfixes`, **local only** (`DB_PATH`): it plants rows (F3, F10b, F12b), reads what an acceptance created
(F6), reads an accepted application's bank row (F14), and removes the applications afterwards, which the API can
only soft-delete. On any other server, or without `DB_PATH`, the whole section SKIPs.

**Test actors only.** The copy holds real investors. Every investor account, investor record, truck and application
the section touches is one it creates, named `QA-TEST-INV-<stamp>-…` with emails `qa-test+<stamp>-…@example.com`:

- **FX0** (Super Admin API): investor accounts A and B (`POST /api/users`, random passwords kept in memory only), an
  investor record for each (`POST /api/investors`), and a truck owned by A. The run proves `DB_PATH` is the server's
  file by finding account A in it under the id the API lists.
- **FX1** (the public `POST /api/public/investor-apply`, fake data): applications P and Q with the same company name,
  and C whose email is account A's. F13 makes application E through the `/invest` UI.
- **F6c** (Super Admin API, then the public API): a throwaway Driver account (`qa-test-inv-<stamp>-drv`, a random
  password in memory only, and **no driver name**, so neither its create nor its delete syncs the Carrier Database
  sheet, and no finance row matches its cascade name), and application D with its email.

No real investor is signed in as, edited, uploaded for or accepted, and the logins file's investor logins are not used.
An acceptance's temporary password is never written out; in the screenshot of the credentials dialog it is masked.
Saved screenshots also blur, for the moment of the shot, every table row that is not QA-TEST data. A blur rather than
a mask, because a mask box is drawn over a row even where an open dialog covers it.

**What leaves the machine.** Nothing beyond the other sections: mail is blanked, so the applications' confirmation
emails and the acceptances' welcome emails go nowhere. Each application renders its three signed PDFs in the server's
Chromium, and `/invest` renders previews the same way. `/invest` sends an applicant to the public site 5 s after
submitting: the run answers that navigation with a local placeholder page and aborts any other request to the
`logisx.com` hosts.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| F1a | Investor A's page fetch: `PUT /api/investor/config?ownerId=<A's id>` `{"investor_split_pct":"99"}` with `X-Requested-With` | 403; `GET /api/investor/config` unchanged; no per-investor row written |
| F1b | Super Admin's page fetch: `PUT /api/investor/config` with no `ownerId`, sending the global split's own value (nothing changes) | 400 `OWNER_ID_REQUIRED` |
| F1c | **UI.** `/investors`, investor B's Split % cell: 45, Save. The copy's `audit_trail` is read | 200, and an audit row records the split change |
| F2a | **UI.** Investor A uploads a document from their Legal Documents panel. B's page fetch: `DELETE /api/legal-documents/<A's id>`. A's panel is reloaded | B refused (4xx); the document still listed for A |
| F2b, F2c | B's page fetch: `POST /api/legal-documents/upload` with `investorId` = A's record (F2b), or `truckId` = A's truck (F2c). **UI:** A's panel. `driverId` is not tried: every driver on the copy is real | Refused (4xx), or not stored against A (not in A's list) |
| F3 | **Planted:** A's own `investor_config` rows `maintenance_fund_monthly` 98765 and `fuel_savings_target_pct` 87. **UI:** Expenses → Maintenance Fund and Fuel Logs; the two GETs behind them | The global values (800, 15%), not the planted ones |
| F10a | The global split set to 55 (`PUT /api/investor/config`; set in the copy if the build refuses that). **UI:** Admin Tools, Fleet Configuration. Put back at once | "Owner Take %" shows 55 |
| F10b | **Planted:** A's own split stored as `"150"`. **UI:** A's portal, My Loads expanded (the note renders with no loads) | The "Your Share" note shows the split the server applies (100) |
| F9 | **UI:** `/investor-portals`, then `/investor-portals/99999999`; the page's own requests under `/api/investor` are watched. Page fetch `GET /api/investor?as_user_id=99999999`, compared with the Super Admin's own `GET /api/investor` | 404 `INVESTOR_NOT_FOUND`; the page renders the "Investor not found" card (naming the id, with "Back to Investor Portals") and no portal: no "Previewing" banner, no portal section, no fleet numbers, no portal data request |
| F8 | Page fetch: `POST /api/investors` twice with one name and carrier name | The second 409 with a code; one record |
| F5 | **UI:** `/investors` → + Add Investor (a record with no application) → its detail modal. The Investor Directory is the `table.inv-table` whose header has "Investor Name" (see below) | "No application data linked" |
| F4 | With that modal open, a page fetch `PUT /api/investors/<id>` (notes); the server emits `investors:changed`; 2 s | The modal still open |
| F11 | **UI:** `/invest`, the guided tour resumed at its banking card, its FAQ link "Is my banking info secure?" | No "encrypted … at rest" claim, and none that bank details can be updated any time from the dashboard |
| F13 | **UI:** the whole `/invest` flow for application E (three documents signed on the canvas), then a reload | "Thank you, <name>" after the reload |
| F13n | While F13 signs, a trial click on each sign dialog's × (INFO) | An observation: whether the guided tour covers the × |
| F7a | **UI:** `/investor-applications`, "Accepted" picked in P's status select; native and in-page dialogs and the `PUT …/status` are watched | A confirmation before anything is sent. (An AFTER build's dialog is confirmed, so P is accepted for what follows.) |
| F6a | Page fetch `PUT /api/investor-applications/:id/status` "Accepted" for Q (the same company name as P); the copy is read for accounts, records and trucks made | 409 with a code; Q not left Accepted; nothing made |
| F6b | Page fetch `PUT /api/investor-applications/:id/status` "Accepted" for C (A's email); the copy's whole-table counts of `users`, `investors` and `trucks` are read before and after, and its `audit_trail` | 200 `{ success: true, accountCreated: false, existingUserId: <A's id> }` with the message, exactly, "Accepted. This application's email matches Investor account #<A's id>, so no new account, investor record or trucks were created. Confirm it is the same person before acting on its banking or vehicle details."; C Accepted; the three counts unchanged; one `accept_investor_existing_account` audit row for C. (Mail is blanked, so "no email" is not observable.) |
| F6c | A throwaway QA-TEST **Driver** account (`POST /api/users`, no driver name) and application D with its email (`POST /api/public/investor-apply`, fake data); page fetch `PUT /api/investor-applications/:id/status` "Accepted" for D; the copy's whole-table counts of `users`, `investors` and `trucks` before and after, and the `audit_trail` rows for D (recorded, not scored) | 409 `{ code: "USER_ALREADY_EXISTS", error }` with the error, exactly, "An account with this email already exists (Driver #<its id>) and it is not an investor account, so this application can't be accepted with that email."; D keeps its status (not Accepted); the three counts unchanged; nothing created for D. FXz deletes the Driver account (API) and D (soft delete, then by id in the copy) |
| F12b | **Planted:** a fourth document row on application E. **UI:** the list's cell under the "Docs" header (found by its header text, not its position), then E's detail; the list API's `docs_total` for E | The Docs denominator, the API's `docs_total` and the detail all give the real count (4) |
| F7b | **UI:** "Accepted" picked in application Q's row (Q has accepted P's company name), the confirmation accepted; the list re-reads | 409 `INVESTOR_RECORD_CONFLICT`; the select back at Q's stored status, the server's message shown, Q still listed and nothing created (the copy's counts unchanged) |
| F7d | C put back by page fetch at the status it had before F6b; **UI:** "Accepted" picked in C's row (C's email is account A's), the confirmation accepted; the list re-reads | 200 `accountCreated: false` with F6b's exact message ("Accepted. This application's email matches Investor account #<A's id>, …"); the on-page notice `data-test="application-status-notice"` shows it (a warning toast is recorded); C's row reads Accepted; no credentials dialog; the copy's counts unchanged; one `accept_investor_existing_account` audit row for C |
| F7c | E soft-deleted by page fetch (the open list is not refreshed); "Reviewed" picked in its row | 409 `APPLICATION_DELETED` with the server's message shown; after the list re-reads, E's row is gone (or, still listed, shows the stored status) |
| F12a | **UI:** `/investors`, P's record → Banking → the eye by the account number | A real reveal (the full number) or no toggle |
| F14 | A public page (no session) fetches `POST /api/public/investor-onboarding/<P>/banking` with a well-formed random token (a UUID, the removed routes' shape; in the query and the body). New applications get no token, and the route must be gone whatever token is sent | 404; P's bank row unchanged |
| F12c | **UI:** `/investors`, the REC record deleted in the copy first, then Remove → Delete. The route's only refusal is an id it cannot find | The page shows the server's reason ("Investor not found") |
| FXc | Every failing resource (an HTTP 4xx/5xx or a request with no answer: its page, method, path and status; numeric ids as `:id`, uploads cut to their folder, never a query string) on every page the section opened, split into the run's own probes and the app's. A probe is a page fetch of the run (it carries `X-QA-Probe: <step>`), a UI request a step sends on purpose (F7b, F7c, F12c) or the harness's `logisx.com` block. Console "Failed to load resource" lines are matched to their resource; other console errors are listed | Recorded, not scored |
| FXz | Clean-up (below) | Nothing left; the global split as it was |

**Run order:** FX0, F1, F2, F3, F10, F9, F8, F5, F4, F11, F13 (+F13n), FX1, F7a, F6 (F6a, F6b, F6c), F12b, F7b, F7d,
F7c, F12a, F14, F12c, FXc, FXz. F7a accepts P, which F6a, F7b, F12a and F14 need. F6a's refused acceptance leaves Q as
it was, so F7b can pick "Accepted" in Q's row. F6b accepts C, so F7d first puts C back at its earlier status by page
fetch. F12b plants on E before F7c removes it.

**On a build without the exact acceptance wording** (the server change that names an Investor account's match and
refuses any other role's): F6b and F7d FAIL on the message alone (everything else about them holds), and F6c FAILs
outright, because that build accepts D over the Driver's email with 200 and marks it Accepted. Its steps still run to
the end and FXz removes the account and D.

**The Investor Directory's table, and the invites panel's.** `/investors` has two `table.inv-table` elements whenever
the Personal Invite Links panel lists an invite: the panel reuses the class, and its default filter is "all", so one
revoked invite an earlier terms run left is enough. `locator('table.inv-table')` then matches both, and Playwright's
strict mode fails the step (F5 did, and F4 and F12c, which need F5's record, SKIPped). The section addresses the
directory as the `table.inv-table` whose header has "Investor Name", and every directory row (F1c, F5, F12a, F12c)
through it. The panel's rows carry no `td.name-cell` (its name is a `div.name-cell`) and no `tr.clickable-row`, so the
terms section's `findInvestorRow()` (T10) matches the directory only.

**Budgets per server process:** three sign-ins; five public applications (`POST /api/public/investor-apply` allows 10 per
15 minutes per address); about six `/invest` PDF previews (30 per 15 minutes).

**Clean-up (FXz), in the `finally`:** the API first (legal documents, trucks, investor records, accounts, then the
applications' soft delete), then the copy by exact id: the applications with their documents, onboarding and payment
rows and the signed PDFs they name under this checkout's `uploads/`, and whatever the API refused. Then the QA-TEST
accounts' `investor_config`, `investor_payouts` and `investor_payout_history` rows, and the `audit_trail` and
`dispatch_notifications` rows written during the section (this private server only). The row records what is still
above the start mark, table by table: a login session is expected, and so is the global split's row when F10a's `PUT`
re-wrote it with its own value. The section's rows are listed in `plant-journal.json` (ids only) while they exist, and
Ctrl-C deletes them from the copy.

## The investor report section (R1–R6, Rx)

`ONLY=report` (`STEPS` picks steps), local and staging. The Super Admin signs in once and every step shares that page.
It covers PR #405 and its three owner-approved choices: a mid-month date range covers whole months, a truck with no
recorded purchase price makes the figures that need it "Not available" (never a silent `$0`), and the portal says so
under its date inputs. The choices live in `lib/investor-report-options.js`, the one file the owner or client edits.

**Where the expected text comes from.** The hint, the footnote, "Not available", "Not recorded", the CSV count label
and the `UNPRICED_TRUCKS` switch are read from `lib/investor-report-options.js` in the checkout the run starts from.
A build without the file gets the contract's text instead; the results header says which (`reportText`). The two note
sentences R2 looks for ("covers the whole of each month", and the exact-dates sentence) are the section's own copy.
The range mode is the server's: `reportRangeMode` in the preview's own `GET /api/investor` response. A build without
that field is judged as `whole-months`, the owner's choice. ⚠️ On staging the text still comes from the local
checkout, so run from the commit staging runs.

**The investor** is picked through the API (`GET /api/users`, `GET /api/trucks`): an Investor who owns at least one
truck. One with a truck whose purchase price is not recorded (0 or empty) comes first, then the lowest id.
`E2E_REPORT_INVESTOR=<users.id>` overrides the pick. The header records `reportInvestor` and the case that applied
(`reportTruckCase`).

**The month** comes from the preview's own `GET /api/investor/payouts`: the most recent month with a non-zero payout,
a finalized one first (`reportMonth`). If every month is `$0`, R1 scores INFO.

**Real figures.** The report and the CSV carry real per-investor money, on a local copy and on staging. The rows print
booleans, ids and month keys only. The PDFs and CSVs are read in memory, and a file the UI downloads is read and
deleted at once. A failing check prints only the value's shape, with every run of digits collapsed to `#` (`"$#"`,
`"#%"`, `"Not available"`). The screenshots are clipped to the report controls: `r1`/`r2` show the date inputs and
Download Report, `r4a` the Export CSV button, and `r6` the header's buttons and the hint. None shows a PDF page or a
figure.

**How the documents are read.** The PDF text comes from the app's own `pdfjs-dist` (`pdfText()`). A P&L line's value is
the text on the label's baseline, to its right. A KPI's value is the text 11 pt below its upper-cased label, at the
same x (`kpiRow()` in `server.js`). The period comes from the header's `Period:` line (M/D/YYYY, ISO or a long date).
The CSV is parsed as `lib/csv.js` writes it, and its formula guard (a leading `'`) is undone.

| Step | How it is shown | Expected (AFTER) |
|---|---|---|
| R3 | Runs first, before anything in the run reconciles the ledger. Page fetches of `GET /api/investor/report?as_user_id=<id>` with `start=junk`, with `end=<year>-02-30`, and with a start (the 20th of last month) after the end (the 10th). Locally, the investor's `investor_payouts` rows and the `investor_payout_history` count are read before and after each request. The row is recorded after the portal's Payouts read, and says whether that read refreshed the ledger. | 400 `INVALID_DATE` (field `start`), 400 `INVALID_DATE` (field `end`), 400 `INVALID_RANGE`; the ledger unchanged |
| R1 | **UI.** Open `/investor-portals/<id>`, type the month's 1st and last day into the report's date inputs, and click **Download Report**. | The download is a PDF, and its request carries `as_user_id=<id>` and the dates as typed. "Investor Payout" equals that month's `effectiveAmount` in `GET /api/investor/payouts?as_user_id=` (the Payouts page's figure) |
| R2 | **UI.** The same month, from the 10th to the 20th. | `whole-months`: the header's period reads the 1st to the last day; the note contains "covers the whole of each month"; Gross Revenue equals R1's. `exact-dates`: the period reads the typed dates, and the note has "Driver Pay, the fixed costs and Investor Payout cover whole months; revenue and trip expenses cover the exact dates you chose." |
| R4a | **UI.** The Tax Shield section's **Export CSV** in the preview. The response is read, and any download deleted. | The request carries `as_user_id=<id>`, and the CSV's "Investor" row is the investor's username, not "All Investors". SKIP when the preview renders no such button; the row then says what a request without `as_user_id` (the component's request today) answers |
| R4b | A page fetch of `GET /api/investor/tax-csv?as_user_id=<id>`. | "Investor" names the investor. With an unpriced truck (`not-available`): Total Fleet Purchase Price and At-Risk Capital Remaining read "Not available"; the row "Trucks without a recorded purchase price" holds the count; Purchase Price (per truck), Section 179 Deduction (100%) and Annual Depreciation (Year 1) read the priced trucks' average, or "Not recorded" when none is priced; no price field reads `$0`. Every truck priced, or `UNPRICED_TRUCKS = 'zero'`: no count row and no "Not available" |
| R5 | R1's PDF (a page fetch of the same report when R1 did not run). | With an unpriced truck: the footnote, filled in with the counts, is present; Total Purchase Price, Current Market Value (80%), Total Investment and Payoff Progress read "Not available" (Business ROI reads no price and keeps its number); Purchase Price (per truck) and Section 179 Deduction as in R4b. Every truck priced: no footnote and no "Not available" |
| R6 | The preview's header, after R2. | `whole-months`: the `RANGE_HINT` text shows (whether it sits below the date inputs is reported, not scored). `exact-dates`: no hint. No `reportRangeMode` in the response: FAIL |
| Rx | The browser's non-GET requests (sign-in and socket.io polling aside), and locally the tables that grew in the copy since the sign-in. | No non-GET request. Only `sessions`, `audit_trail` (`investor_preview_view`, `investor_preview_report`, `investor_payouts_view`, `investor_payout_detail_view`) and the two ledger tables grew; no plant journal |

**What it writes.** It creates nothing and plants nothing; `DB_PATH` is only read. The app writes, as it does for a
person previewing the portal: a session, the preview's audit lines (`investor_preview_view` for each
`GET /api/investor`, `investor_preview_report` for each report request, `investor_payouts_view`), and whatever the
ledger's own reconcile writes when the Payouts page is read (a row for a completed month that has none, or an owed
amount refreshed in an open month, with its history row). Locally all of it lands in the copy. Nothing touches the sheet.

**Budgets per server process:** one sign-in; up to five `GET /api/investor/report` (R3 three, R1 and R2 one each);
two or three `GET /api/investor/tax-csv`. #405 gives both routes a per-user limiter shaped like the statement limiter
(20 per 15 minutes), so two full runs fit in one window even if the routes share it.

**R3's ledger half can be vacuous.** When the ledger is already up to date, a reconcile writes nothing, so an unchanged
ledger cannot show whether one ran. The row then says the Payouts read that followed wrote nothing either, and the
status codes are the evidence.

**On PR #405's head before these choices** (`d8a4a64`, the BEFORE baseline, on a local copy with an investor who owns
an unpriced truck): R3 FAILs (`start=junk` answers 500; the impossible date and the reversed range answer 200 with a
PDF). R1 PASSes (the payout already reads the ledger). R2 FAILs: the period reads the typed dates, the note has no
whole-months sentence, and Gross Revenue differs from R1's there. R4a SKIPs: `InvestorView.vue` does not mount
`TaxShieldSection` at that head, so there is no button; a request without `as_user_id` answers "All Investors". R4b
FAILs on the `$` prices and the missing count row; its "Investor" row already names the investor, through
`?as_user_id=`. R5 FAILs (no footnote, `$` figures), R6 FAILs (no `reportRangeMode`, no hint), and Rx PASSes. With an
investor whose trucks are all priced (`E2E_REPORT_INVESTOR`), R4b and R5 pass on that build too.

## The lease payouts section (LA–LH, LP, LS, LV, LW, LX, LY)

`ONLY=lease`, **local only** (`DB_PATH`, and a server `boot-server.sh` started). It tests the shared contract's lease
payouts: `INVESTOR_LEASE_PAYOUTS_ENABLED` (a money flag that ships off) and `INVESTOR_LEASE_DOWNTIME` (`unpaid`, the
default, or `paid`). The flag is read at boot, so **the section restarts the server itself**: it reads
`<work dir>/server-<port>.pid` for BASE_URL's port (the worktree it runs from) and calls `stop-server.sh` and
`boot-server.sh` with the same worktree, port and `DB_PATH`. It restarts only after LC has proved `DB_PATH` is that
server's database (the account the server reports is in the file). The session survives each restart (the session
store is the database). LX leaves the server booted with the flag off, `boot-server.sh`'s default. On a build without
the feature (`GET /api/investor-payout-settings` is not there) LA–LE still run, as today's baseline, and LV, LF, LFu,
LG, LH, LS and LY SKIP.

**The test investor** is `QA-LEASE Investor <stamp>` (`qa-test+<digits>-lease-payouts@example.com`, a fake VIN
`QALEASE<digits>`), made the way a real one is: LA creates the invite in the invites panel, LB fills and signs the
application as an anonymous applicant, LC accepts it on `/investor-applications`. **The months** are 2025-02 (profit),
2025-03 (idle) and 2025-04 (loss): before the copy's first finalized month, so their ledger rows stay open (owed) and
follow the flag. A finalized month's row is settled the first time it is written, so it would keep its flag-off amount.
LA refuses a copy where any of the three is finalized.

**The closed month (LV)** is the copy's latest finalized month before the current one. Those three months never
exercised a closed one, and LE, which read the account's ledger first, did so with the flag off, so every closed month
was settled as the split before the flag was ever on. That is how a late-stamped lease month's second read (the Split %
re-applied, its loss carried, split wording on the statement and report) went unseen here until staging showed it on
2026-09-30. So LV runs before LE and makes the account's first ledger read, with the flag on: the closed month is given
a maintenance service payment first (the route refuses a date in a finalized month, so the copy takes it directly and
the row says so), which makes it a month with activity that ran at a loss, and so one the split would carry. Then the
ledger is read (the row is created and finalized there and then), the statement, the report and the Payouts page are
read, and the ledger once more: the two ledger answers must be identical. LV SKIPs when the copy has no finalized month
from the profit month on, and FAILs when the account already has ledger rows (it would not be the first read).

| Step | How it is shown | Expected |
|---|---|---|
| LA | Checks: the server reads the made-up fixture copy (its log shows `fake-google.cjs` in place); the three months are open in the copy. **UI:** `/investors` → invites panel → a lease invite, 2000, Create | The form shows `This changes the contract only. Payouts are still calculated from the Split % column.` while lease payouts are off (hidden when the server was booted with them on); 201 and the link dialog |
| LB | **Anonymous**, the invite link: step 1 (QA-LEASE data), one vehicle, the master agreement, the lease and the W-9 signed on the canvas, fake banking, Confirm & Complete Onboarding | `POST /api/public/investor-apply` 200 with an application id |
| LC | **UI:** `/investor-applications`, "Accepted" picked in the row's status select, the confirmation accepted (the temporary password is masked in the shot). With the feature: `GET /api/investors/:id/payout-basis` | 200 `accountCreated`, a truck made; the response's `payoutBasis` `{ recorded: true, type: "lease", leaseAmount: 2000 }`; the basis `current` a lease of 2000 from `signed_terms`, `signedTerms` the same |
| LD | The truck in service from 2025-02-01 (**UI:** Trucks → Edit; the form refuses a date inside a finalized month, as it does for any truck, with 409 `PERIOD_FINALIZED`, so the copy takes it directly and the row says so). With the feature, `PUT /api/investors/:id/payout-basis` a lease of 2000 from 2025-02: it refuses a start before a closed month (409 `BASIS_MONTH_CLOSED`, and the copy's months from 2025-05 are closed), so the copy then takes the row directly, written as the PUT writes it, and the row says so. A delivered $5,000 load `QA-LEASE-<digits>-P` on 2025-02-14 with the account's Owner ID, through `POST /api/data` (the columns found by the app's own header patterns). A $3,000 maintenance service payment on the truck on 2025-04-10 (`POST /api/maintenance-fund`) | Each saved; the basis schedule is one lease row from 2025-02; the portal reads the load (the server caches the sheet for 60 s, so this polls up to 90 s) |
| LP | **UI:** `/investors` → the QA-LEASE investor's name → its Payout Basis panel: Edit, the same lease (2000) from the first month it may change (`earliestEditableMonth`) with a note, Save | The panel's status is `Recorded, not yet applied: lease payouts are switched off. Payouts still use the Split %.` (flag off); the form's PUT 200; one more Change history line, naming the note; the schedule: the lease from 2025-02, then the same lease from that month |
| LV | Restarted with the flag on and `INVESTOR_LEASE_DOWNTIME=unpaid`. The closed month (above) given a $3,000 maintenance service payment in the copy. `GET /api/investor/payouts` (the account's first ledger read); the copy's `finalized_breakdown` for that month; its statement (`GET /api/investor/payouts/<month>/statement`) and the report over it, both as text; **UI:** the Payouts page (`/investor-portals/<id>`), that month's row expanded; then `GET /api/investor/payouts` again and `GET /api/investor` | First read: the row finalized, paying $2,000 as the lease (reason null, `splitPct` null, `monthShare` 2000, nothing carried or deferred, `carriedLossOutstanding` 0), and the frozen breakdown the lease; the statement prints "How your payment is calculated", "Fixed monthly lease payment", "Lease payment for <month>", L7 and $2,000, and none of "investor split", "Your share of net profit", "Loss carried forward", "now computes to"; the report prints L9 and L8, no `Investor Payout (<n>%)`, no carry or "which have changed since" sentence; the page's row shows $2,000 as "Fixed monthly lease payment", L1 in the section, and no "Your Share", carried-loss or "records changed" text; the second read identical to the first, and the portal's month the lease with nothing carried |
| LE | Flag off (restarted off first if the server was booted with it on). `GET /api/investor/payouts` and `GET /api/investor` for the account. A split investor (the lowest-id other investor with ledger rows) recorded: its answer and its Payouts section's text | Profit month: the split share (above $0, not $2,000), `owed`; idle $0; loss $0 with the loss deferred; no `payoutBasis` key outside the months LV closed (those still read exactly as they settled, the lease: a month settled as a lease stays the lease with the flag off); the portal's `payable` equals the ledger |
| LEu | **UI:** the account's Payouts in the portal preview (`/investor-portals/<id>`), the profit month's row expanded | The row shows the split amount and no "Fixed monthly lease" |
| LF | Restarted with the flag on and `INVESTOR_LEASE_DOWNTIME=unpaid`; `GET /api/investor-payout-settings`; the same two answers | Enabled, downtime unpaid; profit and loss months pay 2000 (`payoutBasis` lease, reason null, `breakdown.splitPct` null, `monthShare` 2000, nothing carried or deferred); the idle month pays 0 (reason `downtime`); the portal's month carries the same basis and payable |
| LFu | **UI:** as LEu | The row shows $2,000 and "Fixed monthly lease" (L1) |
| LW | Flag on. **UI:** `/investors` → invites panel → the create form with a lease picked (nothing is created); then the QA-LEASE investor's Payout Basis panel | No lease warning on the form; the panel's status `Applied to payouts from February 2025` |
| LG | The split investor again, flag on | Its answer identical to LE's (values, keys, key order: paths only if not) and its Payouts section's text identical (compared by hash; its screenshots are blurred) |
| LH | Restarted with the flag on and `INVESTOR_LEASE_DOWNTIME=paid` | Downtime paid; all three months pay 2000, the idle month included (reason null); the split investor's answer still identical to LE's |
| LS | Flag on, downtime paid. **UI:** Trucks → Edit → Status: the truck set to `Maintenance`, then `Inactive`, then `Active` again (the copy takes the status directly when the form refuses, and the row says so); the three months read after each, and the portal preview's Payouts with the truck Inactive | Maintenance: all three months still pay 2000 (reason null: a truck in the shop is still under its lease); Inactive: all three pay 0 (reason `not_in_service`), the profit month's row shows L6; Active again: 2000 each; after each change the months LV closed read exactly as they settled (their P&L lines aside, which stay live) |
| LY | Flag on, downtime paid (as LH and LS left it); then restarted with the flag off. Each time: `GET /api/investor/payouts` and `GET /api/investor` for the months LV closed; the open idle month; `GET /api/payouts` and **UI:** the Payouts console (`/payouts`, the account's section; everything else blurred) at LV's latest closed month and the idle closed month before it; **UI:** the Payouts page (portal preview), the same two rows expanded; the latest closed month's statement and the report from the idle closed month to it, as text | Every month LV closed exactly as LV read it (amount, earnings, recomputed amount, carry, basis and reason, and the portal's month): the idle closed month $0 for downtime with L5 and "nothing due" on the console and L5 on the page; the latest $2,000 as "Fixed monthly lease payment", without L5; no "which have changed since it closed" on the page; the statement the text LV read; the report L9 and L8, no `Investor Payout (<n>%)`, carry or change sentence. The open idle month follows the switch: 2000 (reason null) under `paid`, the split's 0 with no `payoutBasis` with the flag off |
| LX | **Always runs.** The server restarted as booted (flag off); the sheet row deleted through `DELETE /api/data/<row>` after finding it by its load id and re-reading that row right before the delete (row numbers shift under other writes); the application soft-deleted by the API; then, from the copy by exact id: the account's ledger, history, basis and config rows, the maintenance entry, the truck, the investor record, the application with its documents, onboarding and banking rows (and the signed PDFs the server wrote, each only when its hash matches), the invite, the account | Each removed; no plant journal left |

**What leaves the machine.** Nothing beyond the other sections: mail is blanked, so the application's and the
acceptance's emails go nowhere, and the one sheet write is to the run's copy of the made-up fixture. While the section's rows exist,
`plant-journal.json` lists them (ids, and the sheet row's load id); Ctrl-C deletes the copy's rows, and a sheet row left
by a run that died is deleted by hand by that load id.

**Screenshots.** The investors, applications and trucks pages list real people beside the QA-LEASE ones: every table
row that is not QA data is blurred for the moment of the shot, and the split investor's Payouts section is blurred as a
whole. The verdicts come from the API and the page text, never from pixels.

**Budgets per server process:** one sign-in (each restart starts fresh windows anyway); about eight `/invest` previews;
one public application.

## The payout parity check (`payout-parity.mjs`)

Proves that every existing investor's payout figures stay identical, to the cent and to the word, between two builds:
typically `main` and the branch that changes the payout math. No browser: it drives the API.

```bash
# from the checkout under test; defaults: REF_A=main, REF_B=HEAD, FLAG=off
REF_A=main REF_B=HEAD FLAG=off fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
REF_A=main REF_B=HEAD FLAG=on  fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
# a working tree as it stands, uncommitted edits included
REF_A=main DIR_B=/path/to/worktree fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
# a throwaway mutation of one side (a unified diff, -p1), to prove the check catches it
REF_A=main REF_B=main PATCH_B=/path/to/change.patch fnm exec --using=22.23.2 node scripts/e2e/payout-parity.mjs
```

**How it runs.**

1. Each side is exported into `<work dir>/parity-<stamp>-flag-<off|on>/`: `git archive` of `REF_A` / `REF_B` (committed
   content only), or, with `DIR_A` / `DIR_B`, that checkout's tracked and untracked, non-ignored files as they stand
   (symlinks skipped). `PATCH_A` / `PATCH_B` apply to that export only. Each export links the main checkout's
   `node_modules` and `client/node_modules`, and nothing else; nothing is installed and no client is built
   (`E2E_NO_CLIENT=1`).
   It warns when a side's package manifests differ from the main checkout's.
2. **One** read-only `.backup()` of `SOURCE_DB` (required, no default: a database under `~/LogisX-replica/`, refused
   inside any checkout or worktree, by the same rule as `setup-db.cjs`) becomes side A's copy; the
   repo's `reset-super-admin-password.js` sets a random password on it (from this process's memory, through
   `NEW_PASSWORD`, never printed) and clears `must_change_password`; that copy is then backed up once more for side B.
   The two databases start byte-for-byte equal.
3. Both servers boot through this checkout's `boot-server.sh`, so every integration, mail, alert, autogen,
   period-close and ELD job is off exactly as for the browser run, and each reads its Sheets from its own copy of the
   made-up fixture through `fake-google.cjs` (no key, no settings file). The loads are therefore the fixture's three
   `QA-E2E-` loads on both sides; every other figure comes from the database copies, so load-driven payout figures
   are compared on those loads only. Ports are random and free (never 3000, 3003
   or 5173; `PORT_A` / `PORT_B` pick them). `FLAG=on` boots B with `INVESTOR_LEASE_PAYOUTS_ENABLED=true`; A always runs
   with it off. The lease settings pass through to both.
4. The Super Admin signs in on each. The investors are every `ownerId` of `GET /api/payouts` and every account with role
   Investor (`GET /api/users`), from both servers.
5. Every request goes to both servers at once, in the same order, so each copy's reconcile writes the same rows:
   - `GET /api/payouts` (first, and again after every investor's reconcile)
   - per investor (`?as_user_id=`): `GET /api/investor`, `GET /api/investor/payouts`,
     `GET /api/investor/payouts/:period/detail` for each ledger period and the current month, `GET
     /api/investor/load-report` (monthly and weekly JSON, monthly CSV and PDF, `limit=53`), `GET /api/investor/tax-csv`,
     `GET /api/investor/report` (no dates: the whole history)
   - last, `GET /api/investor/payouts/:period/statement` for every ledger row (a Chromium render each; a month that is
     not printable answers the same 409 on both, which is compared too). The exports have no statement cache, so every
     statement is rendered, never served from a file an earlier run left.
6. **Compared:** status, content type and content disposition; JSON deeply (every value and type, every key, and the key
   order, so a new field or a moved one is a difference); CSV line by line; PDFs by their text (the app's `pdfjs-dist`),
   page by page, word by word. A difference prints its path (`.payouts[3].recomputedAmount: value differs`), or for a
   document the page and the word or line span that differs, never the values.
7. **Portal against ledger, on each server alone:** for every month of `production.monthlyEarnings` in `GET /api/investor`:
   `payable` must equal the ledger row's `recomputedAmount`; an open (`owed`, not finalized) row's `amount` must equal it
   too; the current month's `payableIfClosedNow` must equal it; a completed month must have a ledger row. A settled row
   whose amount differs from today's recompute is listed "for information": a settled figure is frozen on purpose (see
   CLAUDE.md, "Money tables that outlive their inputs"). A disagreement found here is a finding to report, not something
   the run fixes.
8. **Clean-up, whatever happened** (Ctrl-C too): both servers stopped by their recorded PIDs, the links unlinked, then
   the run directory (both exports, both database copies) and both server logs deleted. Only `<work dir>/parity-<tag>.md`
   stays: counts, owner ids, month keys and paths.

**The only normalisations:**

| | Where | What | Why |
|---|---|---|---|
| N1 | JSON | An ISO-8601 date-time at or after the run's start (1 s of slack) becomes `<written during this run>` | A ledger row the reconcile creates during the run is stamped with the moment it was written, which differs by milliseconds between the two servers. A timestamp from before the run is compared as it is |
| N2 | PDF text, CSV, content disposition | The run's own day(s), in the process's zone and in Houston's, as `Weekday, Month D, YYYY`, `Month D, YYYY`, `MM/DD/YYYY`, `M/D/YYYY` and `YYYY-MM-DD`, becomes `<run date>` | The generation date the documents print: the statement's "Issued" and "Figures as of", the report's header date and file name, the tax CSV's date and file name. Only matters for a run that crosses midnight |

Nothing else is normalised: no key is skipped and no figure is rounded.

**Output and exit code.** Counts (investors, investor-months read in detail, statements, request pairs, per endpoint
with every status and body type seen on both sides, e.g. `200 PDF x24, 409 JSON PAYOUT_NOT_SETTLEABLE x28`), the
difference paths, the portal-against-ledger findings, and the number of errors each server logged. The logged lines
themselves (emails masked, Google Maps refusals left out) are printed only when they explain a difference: a server
error, or one side logging more than the other. A 5xx's own `error` text is shown beside its path. Exit 0: identical;
1: a difference (or nothing compared); 2: refused or could not set up.

**Limiters.** Statements allow 20 per 15 minutes per IP, the report and the tax CSV 20 per signed-in user, per server
process. Before a window would run out, both servers are restarted on the same copies (the session is in the
database), so the run never meets a 429; a 429 is reported as a difference if it ever appears.

**Caveats.**

- Both servers read the same local sheet, each through its own 60 s cache. A write to that sheet during the run (another
  local run's rows) can show up as a difference; rerun before chasing it.
- A run that crosses midnight in Houston sees the current month change between requests; N2 covers the documents'
  dates, but not a month rolling over. Do not run it then.
- The copies are unsanitized production data. Everything lives in the work dir and is deleted by the run.

**Validated (2026-09-30, on `61406a1` against itself, a prod-mirror copy: 3 investors, 26 ledger rows):** 81 request
pairs, all identical, `FLAG=off` and `FLAG=on`, about 30 s each. A 1-dollar mutation (`PATCH_B` changing
`Math.round(netProfit * investorSplit)` to `Math.floor(…)` in `computeInvestorMonthlyEarnings()`) was caught in 13
pairs (the ledger's `recomputedAmount`, `monthEarnings`, `monthShare` and the current month in `GET /api/payouts` and
`GET /api/investor/payouts`, six detail reads, two reports, one statement), and B's own portal-against-ledger check
flagged 5 months where the unchanged portal copy of the rule now disagreed with the ledger's. On every run, one settled
row (owner 5, 2026-06, paid and finalized) differs from today's recompute: a frozen figure, listed for information.

## The driver instructions section (DI0–DI6) and `instructions-screen.mjs`

The staff screen of the rate-con driver instructions (plan PR 3): `DriverInstructionsSection.vue` in the load detail of
the Job Board and Active Loads, for a Super Admin or a Dispatcher. The server is the gate; the section displays what it
is sent.

`e2e.mjs`, `ONLY=instructions`, on a server booted with `E2E_DRIVER_INSTRUCTIONS_DENY` (Part 10):

- **DI0** the server can check the chosen active load's details (`GET .../driver-instructions` 200). It answers 503
  `INSTRUCTIONS_UNVERIFIED` when its Job Tracking row or one of the two sheets holding the load's own amounts (Payments
  Table, Job Details) can't be read or lacks the id or amount column; DI0 then reads both header rows through the app as
  the Super Admin (status and booleans only), checks the section's plain message, and stops: nothing is planted. On the
  local sheet as of 2026-10-21, Job Details has no column matching `/load.?id/i`, so DI0 stops there.
- **DI1–DI5** plant made-up instructions (a `needs_review` row in the copy, for an active load that had none), then:
  the section renders (status, the driver preview, the reasons, the item drivers don't see); an added reference holding
  the deny value is refused (400 `INSTRUCTIONS_CONTENT_NOT_ALLOWED`, rule `number`, field `references`) and the screen
  names the field kind only; Mark reviewed; a planted pending reading side by side, then Keep current; 390 x 844.
- **DI6** removes the planted row, its versions and the refused-number row the run caused (the audit rows stay in the
  copy).
- Screenshots are of the section alone, with the "last reviewed by" line (an account name) masked: the page around it
  shows the copy's real loads, so no full-page shot is taken.

`instructions-screen.mjs` runs the same steps (IS1–IS7) on made-up data only, for a machine whose local sheet can't
serve those routes. It serves the built `client/dist` from its own static server (`E2E_PORT`, default 3182; 3000, 3901
and 5173 refused), answers the session, the dashboard and every other `/api` request in the browser with made-up
fixtures, and hands the instructions routes to PR 2's own runtime (`lib/driver-instructions-runtime.js`, `create()` +
`mount()`) on an express app in the same process, with an in-memory database, made-up sheet rows and the invented deny
value. IS6 also measures the phone list cards (Active Loads and Job Board) whose rows carry instruction codes: the
badge stays inside the card. IS7 runs a second runtime with the flag off: 404 with no code, no section, and the
console holds only the browser's own "Failed to load resource … 404" line for the opened load, which is expected
while the flag is off: the section asks, and the 404 is its answer. The console lines about requests the check
aborts on purpose (the socket, other hosts) are set aside. Nothing leaves the machine; full page screenshots are fine
(all made-up). `SHOTS_DIR` puts them outside the work dir.

`driver-instructions-screen.mjs` (DS1–DS6, DSx) is the driver's side, at 390 x 844, the same way (`E2E_PORT`, default
3184): a made-up Driver opens `/driver`; `GET /api/driver/:driverName` is built from two made-up rows and annotated by
the runtime's `annotateDriverLoads()`, and `GET /api/driver/loads/:loadId/instructions` is answered by PR 4's runtime
in-process (both flags on, the invented deny value). It checks the list chips (codes only), the card first under the
route banner, critical requirements first, Copy buttons at least 44 px tall, a 40-character reference wrapping inside
the card, flagged items absent, directions and warehouse notes collapsed, Copy, the "being checked by dispatch" line,
no sideways scroll, and with the driver screen flag off: no key, no chips, no card and no request to the route. The
socket event isn't sent here (the socket is aborted); `scripts/test-driver-instructions-routes.js` §12 covers it.

## The phone layout check (`phone-layout.mjs`)

Two phone-width layout bugs (2026-10-19): on a 390 px screen the load detail's header actions ran off the dialog, so
Edit and Delete could not be reached, and on Tracking the Active Loads panel covered the Fuel & Route card's header.
W3 adds the Expenses list, which scrolled sideways once the Personal pill and buttons joined its rows.
This check is the one in this folder that touches **no real data**: it boots no `server.js`, opens no database, reads no
`.env` or key and signs nobody in. It serves the checkout's built `client/dist` from its own static server on
`127.0.0.1:$E2E_PORT` (default 3181; 3000, 5173 and a port in use are refused) and answers every `/api` request in the
browser with made-up fixtures (load `QA-PHONE-1001`, drivers such as "Pat Example", made-up coordinates and truck
stops). The session it answers is a made-up Super Admin or Dispatcher, so the client shows what that role sees; the
server's role gates are not under test. The Google Maps script is answered with a stub that draws nothing, and every
other request to another host is aborted (Google Fonts too, so the page uses its fallback font). An `/api` write is
answered 200 and listed (Wx expects none). The server stops when the run ends: there is no PID to stop.

```bash
npm run build:client                                                         # the build under test
fnm exec --using=22.23.2 node scripts/e2e/phone-layout.mjs                    # add HEADED=1 to watch it
# 768 px and up unchanged, measured: a run on main's build first (it writes desktop-geometry-main.json), then the branch's
W="$(node scripts/e2e/paths.cjs work-dir)"
OUT_TAG=main fnm exec --using=22.23.2 node scripts/e2e/phone-layout.mjs                        # on main's build
DESKTOP_BASELINE="$W/desktop-geometry-main.json" fnm exec --using=22.23.2 node scripts/e2e/phone-layout.mjs   # on the branch's
```

Chrome needs to bind its own sockets, which the Claude Code Bash sandbox refuses ("Failed to create a
ProcessSingleton"): run it outside that sandbox.

| Step | What it does | Expected |
|---|---|---|
| W1-SA, W1-DSP | 390x844, touch. `/dashboard?load=QA-PHONE-1001` opens the load detail. Each header control's box, and `document.elementFromPoint` at its centre: Copy tracking link, Override, Edit, Delete (Super Admin only) and the dialog's Close. | Every box lies inside the viewport and the element at its centre is that control |
| W1-\*s, W2-\*s | `scrollWidth` of the page against `innerWidth`, with the load detail open and on Tracking. | `scrollWidth <= innerWidth`, and `innerWidth` is 390 on the phone |
| W1-\*t | A tap on the screen point where Edit shows (not `locator.tap()`, which would scroll the clipped dialog first). | The "Edit Load — QA-PHONE-1001" form opens |
| W2-SA, W2-DSP | 390x844. `/tracking`, "Pat Example" tapped in Active Loads, so the Fuel & Route card shows with its truck-stop list. The hit test of the card's header, its title and its collapse arrow, and the Active Loads panel's box against the header's. | All three inside the viewport, the topmost element at each centre inside the header, and the panel clear of the header |
| W2-\*t | A tap on the header's screen point. | The card collapses (`aria-expanded="false"`) |
| W1m-\*, W2m-\*, W1d-\*, W2d-\* | The same steps with a mouse at 768x1024 (`m`, the first width the load detail's header is one row again) and at 1280x800 (`d`). W1m/W1d-\*r: the title and every action on one row, the last action at the row's right edge. W2m/W2d-\*r: the card 270 px wide and the Active Loads panel's `max-height` `calc(100% - 20px)`. | As on the phone, plus the wider layout as before |
| Wg | With `DESKTOP_BASELINE`: every box measured at 768 and 1280 px (the dialog, its title and actions; the map, the panel, the card and its header), both roles, against the baseline file. | Identical |
| W3\*-&lt;width&gt;-SA, -DSP | `/expenses`, All Expenses, 25 made-up receipts (five with a Personal line: waiting, carried, on an approved invoice, reversed and still waiting, and one Reverse can take; one in a finalized month; long vendor, place and description texts). Eleven sizes: 375, 390, 768, 899, 900, 1024, 1100 with the sidebar folded (`f`), 1245, 1246, 1280 and 1440 px. The suffix is `m` from 640 px and `d` from 1024. | The cards on a phone and while the list panel is narrower than 900 px (every size up to 1024 with the sidebar open; 1245 and 1246 by the measured width), else the 9-column table (1100 folded, 1280, 1440) |
| W3\*s | `scrollWidth` against `clientWidth` of the list panel (`.sub-panel`), and of the page against `innerWidth`. | No sideways scroll in either |
| W3\*p | Each `.personal-pill`'s box against its card's or cell's content box, and its text. | Five pills, each inside; in the table the short tag ("Personal -$45.00 · waiting") with the full sentence as its `title`, in a card the full sentence |
| W3\*c | Table sizes only: `scrollWidth` against `clientWidth` of every header and cell (cells clip), and each action button's box against its cell. | Nothing cut (the one-line texts that end in an ellipsis cut only themselves) and every button inside its cell |
| W3\*b | Super Admin: each Personal, Undo Personal and Reverse Personal button scrolled into view and hit-tested at its centre. Dispatcher: the count of those buttons. | Every button takes a tap (Undo Personal twice, Reverse Personal once); a Dispatcher has none |
| W3-\*t | Phone sizes: every sub-tab's box against the viewport. | All six (Super Admin) or four (Dispatcher) inside |
| Wx | Writes the page sent. | None |

Output, in the work dir: `shots/<OUT_TAG>/`, `results-<OUT_TAG>.md` and `desktop-geometry-<OUT_TAG>.json`
(`OUT_TAG` defaults to `phone-layout`). The screenshots show made-up data only. Exit 0 only when every row PASSes; on a
build without the fix, W1-\*, W1-\*t, W2-\* and W2-\*t FAIL, and on a build before the Expenses table fit (PR
`fix/expense-table-fits`) W3 FAILs at 1280 and 1440 (no `exp-table`, the panel scrolls sideways) and at 768 to 1024 (the
13-column table instead of the cards). The Expenses answers (`/api/expenses/all`, trucks, the drivers directory, the
waiting corrections, a 1x1 PNG for each receipt thumbnail) are given only on the W3 pages, so W1 and W2 see what they
saw before and the desktop geometry file holds no Expenses boxes.

## The voice notes check (`voice-notes.mjs`)

The client of voice notes (MESSAGE_VOICE_NOTES_ENABLED, plan 2026-10-22 PR 2) in Chrome, on made-up data only, like
`phone-layout.mjs`: no `server.js`, database, `.env`, key or sign-in. The built `client/dist` is served on
`127.0.0.1:$E2E_PORT` (default 3611); every `/api` request is answered in the browser (a made-up Super Admin, the driver
"Pat Example" on load `QA-VOICE-1`, the investor `qa-voice-investor`, a session with `features.voiceNotes: true`), except
`GET /api/messages/<id>/voice`, which the static server answers with `scripts/fixtures/voice-note-chrome-fake-mic.m4a` (a
synthetic tone, no voice) and Range support. Chrome for Testing has no AAC encoder, so `getUserMedia` and
`MediaRecorder` are stubbed in the page: the recorder hands back that fixture, typed `audio/mp4`. Uploads to
`/api/messages/voice` are captured (URL, headers, body) and answered as the server would.

```bash
npm run build:client
SHOT_DIR=/an/absolute/folder/outside/the/checkout fnm exec --using=22.23.2 node scripts/e2e/voice-notes.mjs   # HEADED=1 to watch
```

Run it outside the Claude Code Bash sandbox (Chrome binds its own sockets).

| Step | What it does | Expected |
|---|---|---|
| V1 | Dashboard `/messages`, 1280x800: the list line of the first conversation, then Play on the driver's note. | "Voice note (0:42)"; a 206 for `/api/messages/9101/voice` |
| V2 | Mic, about 1.3 s, Stop, review, Send. | One POST to `/api/messages/voice` with no query; `audio/mp4` body equal to the recording; `X-Message-To`, `X-Message-Load-Id` and `X-Message-From: Dispatch` percent-encoded; an `Idempotency-Key`; the sent note shows as a player |
| V3 | Driver app, 390x844 touch, a fresh ELD fix at 55 mph; the Messages tab. | The mic is natively disabled and described by `#vn-drive-note` ("Voice notes are off while the truck is moving. Park first, then record."); Dispatch's note plays (206) |
| V4 | The same, parked 10 minutes; record and send. | The mic works, the note reads "Record only when parked."; one POST to Dispatch with no `X-Message-From` |
| V5 | Investor portal, 1280x800: Play, then record and send. | A 206; one POST to `admin` |

Output, in the work dir: `results-<OUT_TAG>.md` (`OUT_TAG` defaults to `voice-notes`), and the screenshots in `SHOT_DIR`
(default `<work dir>/shots/<OUT_TAG>/`). The screenshots show made-up data only. Other writes, unanswered endpoints and
page errors are listed, not scored. Exit 0 only when every row PASSes.

## The driver fuel check (`driver-fuel-screen.mjs`)

The driver app's Fuel section with the driver gallons flag (plan R14 PR 2), like `phone-layout.mjs`: no `server.js`,
database, `.env`, key or sign-in. The built `client/dist` is served on `127.0.0.1:$E2E_PORT` (default 3186); every
`/api` request is answered in the browser (a made-up Driver, "Driver QA", on load `QA-FUEL-1`, truck "Unit 901",
Riverton to Lakeside). The two fuel answers carry blocks built by the server's own `planDriverFuel()` on made-up
figures; the flag-off steps leave the block out.

```bash
npm run build:client
SHOTS_DIR=/an/absolute/folder/outside/the/checkout fnm exec --using=22.23.2 node scripts/e2e/driver-fuel-screen.mjs   # HEADED=1 to watch
ONLY=card SHOTS_DIR=/an/absolute/folder/outside/the/checkout fnm exec --using=22.23.2 node scripts/e2e/driver-fuel-screen.mjs   # the DFA steps alone
```

Run it outside the Claude Code Bash sandbox (Chrome binds its own sockets).

| Step | What it does | Expected |
|---|---|---|
| DF1-DF10 | 390x844 touch: the load opened, the Fuel section opened, one world each (before pickup, in transit, refuel now, no reading, stale, no tank size, load not mapped, position old and none, extra stops, a run longer than a full tank). | Each world's plain sentences; no working (minus, reserve, MPG, %); the stops and Refresh; DF1's collapsed badge "Add 40 gal"; DF6's header chip "Fuel range: not available"; no sideways scroll; row text at least 14 px; Refresh at least 44 px |
| DF11 | Route Options opened with the flag on. | No Google gallons; the toll stays |
| DF12 | The flag off. | Today's panel ("How we know"), no sum under the hero, no block, the badge "Fuel stop needed", Route Options with their gallons |
| DF1d, DF6d, DF12d | 1280x800. | The block one column, at most 520 px wide; today's panel with the flag off; no sideways scroll |
| DFC1-DFC6, DFC8 | 390x844 touch, the Loads list: the header chip with miles (flag on and off), no figure (flag on and off), refuel now, a very long name, a failed read. | "Fuel range: 225 miles left until empty", "Fuel range: not available", "Refuel now", or no chip on a failed read; whole, on screen and on its own row; Password and Logout on screen and taking a tap; the page starts below the header at the height the header reports; no sideways scroll |
| DFC7, DFC7n, DFC7s | The first fuel answer held back 4 s: 390x844, then 360x800 and 320x568 with the long name. | The header and the page don't move when it arrives |
| DFC1d, DFC3d | 1280x800. | The same, with the chip on the buttons' row |
| DFT1-DFT5 | The chip tapped with a load, 390x844 touch: on the road; a newer load queued behind it; only queued loads; the flag off (DFT4, DFT4b on a run that clears, DFT4c at refuel now, DFT4d on a route of 0, DFT4e at refuel now with no fill-ups on record); from Messages. | The right load's page, its Fuel section open and its title in view below the header; no toast; with the flag off, one range figure on the first screen, the badge's the same, and "How we know" with no sentence of figures, only typical and best on its bar |
| DFT6 | On a load's own page, with another load on the road; then again after shutting the section. | That load's Fuel section opens, and opens again |
| DFT7-DFT10 | The chip tapped with no load to open: flag on (held past 3 s), flag off, "not available" on both flags, only an offer not yet accepted. | The chip's own line as a toast, on screen; no working; the screen stays |
| DFT11 | The password dialog over the chip: a tap at the chip's place, then a scripted press on the chip. | No load opens and no toast; once closed, the tap works |
| DFT12 | The chip's geometry and keyboard. | A labelled button; a 44 px target on a shorter chip, across its width; every point of Password and Logout's rounded shape still theirs; Tab reaches it with a ring; Enter opens the load |
| DFT13a, DFT13b | The onboarding and failed-load lock screens. | A plain chip; a tap changes nothing |
| DFT14, DFT15 | A delivered load's page on screen, with a load on the road, then with no other load. | On to the load on the road; with no other load, the toast and the page stays |
| DFT16, DFT16b | Two loads under way, the newer row at Heading to Shipper: the other In Transit, then the other left At Receiver. | The load In Transit; then the load heading to its shipper |
| DFT28 | Fuel opened by hand on a load's page; shut, then the chip tapped on that page; then, in a new browser, the chip tapped from the list. Flag off. | The same section text and title badge all three ways; the taps ask no more trip plans or stops than the hand-open |
| DFT1r, DFT1t | Route Options and a tall instructions card landing 2.5 s late, with `overflow-anchor: none`; then the same after a wheel. | The title holds its place below the header; after the driver's touch, the page isn't pulled back |
| DFT1d, DFT7d | 1280x800. | A load's Fuel section opens; with no load, the toast |
| DFO1-DFO6 | Offline shown and cleared at 390, 360 and 320 wide, with a two-word and a very long name. A stand-in for the server's socket lets the build's own socket.io client connect and drop. | The header, the page and the first item don't move at all; the long name's header is the short name's height; Offline, the chip and the buttons whole and on screen |
| DFO7, DFO8 | The same on a load's own page at 360x800, and at 768x1024 with the long name. | The same |
| DFM1-DFM3, DFM1d | Messages opened: 390x844 (two names), 320x568 (long name), 1280x800. | At least 85 px between the input bar and the tab bar; input and Send take a tap; the messages at least 100 px tall |
| DFA1d, DFA2d | 1280x800: the driver's Fuel section opened on the same answers, then Tracking as a made-up Super Admin, Driver QA focused (his load opens itself), with the block and then with none (flag off). `ONLY=card` runs these alone. | With the block: under "What the driver sees", his Fuel section's lines word for word, no control in the box; without: no box and none of his lines. Both: the card's own verdict, the card 270 px wide, no sideways scroll, and only the range, trip plan and stops asked. The Tracking page's own errors are listed in the row, not in its verdict (as `phone-layout.mjs` W2) |
| DFx | Page errors, console errors and writes over the run. | None, but the browser's line for the steps' own 400s |

Output, in the work dir: `results-<OUT_TAG>.md` (`OUT_TAG` defaults to `driver-fuel-screen`), and the screenshots in
`SHOTS_DIR` (default `<work dir>/shots/<OUT_TAG>/`). The screenshots show made-up data only. Exit 0 only when every row
PASSes.

## The driver training videos check (`driver-videos.mjs`)

The driver app's "Training videos" card (DRIVER_TRAINING_VIDEOS_ENABLED, driver videos plan PR 1), like
`driver-welcome.mjs`: no `server.js`, database, `.env`, key or sign-in. The built `client/dist` is served on
`127.0.0.1:$E2E_PORT` (default 3188); every `/api` request is answered in the browser (a made-up Driver, "Casey
Example", user id 90104), with the payload's `trainingVideos` as each step sets it (no key is the flag off). Every
request to another host is aborted, the YouTube frame included, and Chromium resolves nothing but 127.0.0.1, so nothing leaves
the machine.

```bash
npm run build:client
SHOT_DIR=/an/absolute/folder/outside/the/checkout fnm exec --using=22.23.2 node scripts/e2e/driver-videos.mjs   # HEADED=1 to watch
```

Run it outside the Claude Code Bash sandbox (Chrome binds its own sockets).

| Step | What it does | Expected |
|---|---|---|
| V0 | No `trainingVideos` key: the lock screen (documents_signed) and the Kit tab (fully_onboarded). | No card, no "Training videos" text |
| V1 | documents_pending, the key null. | No card |
| V2 | documents_signed, `"onboarding"`. | The card inside the lock screen, after "Documents Received!" and before "Start Driving" |
| V3 | Before any tap. | No iframe; no request to a YouTube host; one button named "Play the ELD video (loads YouTube)", at least 44 x 44 |
| V4 | A tap on that button. | One iframe: src `https://www.youtube-nocookie.com/embed/GV9ztmoomgw?rel=0&playsinline=1&cc_load_policy=1&cc_lang_pref=en&hl=en`, the plan's title, allow, allowfullscreen, referrerpolicy and sandbox; focus on it; the only requests the tap adds go to `www.youtube-nocookie.com` (aborted) |
| V5 | The YouTube link, before and after the tap. | href `https://www.youtube.com/watch?v=GV9ztmoomgw`, `target="_blank"`, `rel="noopener noreferrer"`, at least 44 px tall |
| V6 | The frame, before and after the tap. | 16:9 within 1 px, inside the window; no sideways scroll |
| V7 | The walkthrough video, once its files exist (SKIP until then). | controls, `preload="none"`, no autoplay, a poster, an English captions track on by default, an MP4 source, no media request before play |
| V8 | fully_onboarded, `"kit"`. | No lock screen; the card on the Kit tab, "Rewatch any time." |
| V9 | At 390 x 664 with the 125% font, before the tap. | No two parts of the card overlap; the button and link inside the window, at least 44 px |

Output, in the work dir: `results-<OUT_TAG>.md` (`OUT_TAG` defaults to `driver-videos`), and the screenshots in
`SHOT_DIR` (default `<work dir>/shots/<OUT_TAG>/`). The screenshots show made-up data only. Exit 0 only when no row
FAILs (a SKIP is not a failure).

For the same card on the e2e server (the made-up seed's `qa-e2e-driver`, fully onboarded, so the Kit card), boot it
with `E2E_DRIVER_VIDEOS=1 fnm exec --using=22.23.2 scripts/e2e/boot-server.sh "$PWD" 3191 "$W/qa.db"`.

## The driver app walkthrough video (`driver-walkthrough.mjs`)

Our own silent "how to use the app" video for drivers (plan 2026-10-30, PR 2), filmed on the e2e server with made-up
data only, captioned through WebVTT. The committed result is three files in `client/src/assets/driver-videos/`, and
`scripts/test-driver-walkthrough-media.js` checks them. **Every frame is reviewed before anything is committed**: the
video ships in the public repo and is served to drivers.

- **Data.** The default made-up seed (`setup-db.cjs`, never `SOURCE_DB`, never `E2E_LINK_PODS`), then
  `walkthrough/plant.cjs`: driver "Casey Example" (`casey.example`, fully onboarded 60 days ago), truck T-101, loads
  LX-20311 (Delivered), LX-20398 (In Transit) and LX-20417 (Dispatched), alerts, two messages and last week's invoice.
  Every value comes from `DEMO` in `walkthrough/storyboard.cjs`. The POD and receipt pictures are drawn by the browser at
  run time and say "SAMPLE — NOT A REAL DOCUMENT".
- **Own work dir and Keychain service.** Use a private `E2E_WORK_DIR` and `E2E_KEYCHAIN_SERVICE=logisx-e2e-walkthrough`,
  so the seed's passwords never replace the ones other e2e databases use. The driver's password is in that service,
  account `walkthroughDriver`; nothing prints it.
- **Recording.** One take per chapter, through `Page.startScreencast` (JPEG, 780 x 1688, each frame's timestamp kept),
  in a 390 x 844, 2x, touch context with an iPhone user agent. The tap cursor and spotlight come from
  `scripts/docs/lib/video-fx.js`; its caption band is hidden (captions live in the VTT only). Each frame lasts until the
  next one (`frames.ffconcat`), so a still screen needs no repeated frames. The browser reaches the e2e server only: every
  other host is aborted and listed in `timeline.json` (the web font, so text renders in the fallback font).
- **Refusals.** A base other than `127.0.0.1`/`localhost`, ports 3000 and 5173, an `--out` inside a checkout, a storyboard
  that fails its lint, a chapter whose starting state is wrong (`--only` lists the chapters before it too: `--only=5,6`).
- **Not filmed.** The route map and fuel panel (no Maps key on the e2e server), voice notes, time off and load
  instructions (their flags are off here), and the training videos card itself.

```bash
# The steps, all made-up (the lead's run script does them in order, with a heavy slot and the e2e lock):
export E2E_WORK_DIR=/a/private/folder/outside/the/checkout E2E_KEYCHAIN_SERVICE=logisx-e2e-walkthrough
fnm exec --using=22.23.2 node scripts/e2e/setup-db.cjs "$E2E_WORK_DIR/walkthrough.db" --force
fnm exec --using=22.23.2 node scripts/e2e/walkthrough/plant.cjs "$E2E_WORK_DIR/walkthrough.db"
fnm exec --using=22.23.2 bash scripts/e2e/boot-server.sh "$PWD" 3192 "$E2E_WORK_DIR/walkthrough.db"
fnm exec --using=22.23.2 node scripts/e2e/driver-walkthrough.mjs --base=http://127.0.0.1:3192 --out=/an/absolute/folder/outside/the/checkout
fnm exec --using=22.23.2 bash scripts/e2e/stop-server.sh 3192
node scripts/test-driver-walkthrough-media.js --media-dir=<that --out folder>
```

| Mode | What it does |
|---|---|
| (none) | Films every chapter (or `--only=<n or id>[,…]`), writes `frames/NN-<id>/` and `timeline.json`, then encodes once every chapter is recorded (`--no-encode` skips it). |
| `--dry` | No browser: the storyboard lint and each chapter's shortest length from its captions. |
| `--captions-only` | Rebuilds the VTT and `transcript.txt` from `timeline.json` and the storyboard. Wording changes go in the storyboard, then this; never edit the VTT. |
| `--encode-only` | Re-encodes the recorded frames: MP4 (H.264 High 4.0, CRF 26, raised to 28 at most to stay at or under 12 MB, no audio, faststart), the poster from the title card at 1.5 s (390 px, at most 150 KB), the VTT, and contact sheets in `review/` (`sheet-NN.jpg`, one frame every 2 s, and `large-NN.jpg`, the same frames at 390 px). |

Exit 0 done; 1 a chapter failed (nothing encoded; the message names the step); 2 could not start (no server, no
ffmpeg, a refusal of the arguments, a lint problem); 3 a refusal or block from the browser or the network, printed as
received and never retried. Needs the system `ffmpeg` (Homebrew). Run it outside the Claude Code Bash sandbox (Chrome
binds its own sockets). The frames, takes and review sheets are made up but large: delete the `--out` folder once the
files are committed.

## Teardown (once the whole QA cycle is done)

```bash
fnm exec --using=22.23.2 scripts/e2e/stop-server.sh <port>
W="$(node scripts/e2e/paths.cjs work-dir)" && echo "$W"
find "$W" -maxdepth 1 -type f \( -name '*.db' -o -name '*.db-*' -o -name 'creds*.json' -o -name 'logins*.json' -o -name 'results-*.md' \
  -o -name 'parity-*.md' -o -name 'server-*.log' -o -name 'plant-journal.json' -o -name 'desktop-geometry-*.json' \) -print -delete
rm -rf -- "$W/shots"   # real data: the dashboard, truck lists, the driver's truck photo, the Kit page (identity documents masked)
rm -rf -- "$W/fake-gmail"   # the drafts the fake Gmail captured: a real recipient, and the load's invoice and POD PDFs
```

The local logins' passwords exist only on the copies and in the Keychain; remove them there with
`for a in superAdmin driver investor investor2 dispatcher; do security delete-generic-password -s logisx-e2e-local -a "$a"; done`. In each worktree, the four symlinks and `client/dist` are gitignored;
they can stay or go. So are the POD links `E2E_LINK_PODS=1` made; before removing a worktree, delete them
(`find <worktree>/uploads -maxdepth 1 -type l -name '*_POD_*' -delete`) along with the four symlinks.
