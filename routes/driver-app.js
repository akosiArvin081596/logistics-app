// Driver app routes: position, the driver's view, files, status, location, own time off and emergency contacts.
// Mounted by server.js above the SPA catch-all; the parameters are server.js's own functions and
// consts, passed in ROUTE_CONTEXT. No strict-mode directive: the code keeps server.js's sloppy mode.
module.exports = function mount({ ARRIVAL_PICKUP_RECORDER_ENABLED, CANCELED_STATUS_RE, DATA_DIR, DRIVER_TIME_OFF_SCREEN_ENABLED, DRIVER_TRAINING_VIDEOS_ENABLED, EMERGENCY_CONTACTS_ENABLED, LOAD_PANEL_DOCUMENT_FILTER, ONBOARDING_DOCS, ONBOARDING_RESIGN_ENABLED, SPREADSHEET_ID, STATUS_OVERRIDE_ALLOWED, annotatePickupArrival, app, appStamp, appTodayKey, arrivalRecorder, arrivalRecorderReaders, auditText, autoInvoiceDriverStart, availabilityAttempt, availabilityFlagGate, availabilityOverlap, classifyMovement, colLetter, computeDriverQueues, correctionLinesForInvoices, db, dispatchWriteBlocker, documentFiledUnder, driverAlertsSent, driverAvailability, driverGpsPhases, driverInstructions, driverOwnTimeOff, driverPositionLimiter, driverTrainingVideos, driverWriteLimiter, eldDeviceLinkedSinceMs, eldFeedHealth, eldPosition, emergencyContactRules, emergencyContactsAfterSave, emergencyContactsBody, emergencyContactsCount, emergencyContactsFlagGate, emergencyContactsOwnAccount, emergencyContactsWriteLimiter, emitDispatchNotice, emitLoadEventToDispatch, findCol, findDirectoryRowForDriver, findTruckForDriver, fs, geolib, getCarrierDBFromSQLite, getJobTrackingCached, getSheets, http, ifNoneMatchIncludes, insertDispatchNotification, invoicePayBasesOf, invoiceTotalDue, io, jtCacheInvalidate, liveJobTrackingView, loadBelongsToDriver, loadIdBindingOpts, loadIdFor, loadIdShownFor, locationLimiter, logAudit, logAuditRefusal, markTimeOffRequestNotice, normLoadKey, normalizeDriverName, notifyChange, onboardingResign, parseRoutemateBearing, path, personalLinesForInvoices, personalSummaryByExpense, personalSummaryForRole, readJobTrackingSnapshot, recordStatusChange, requireAuth, requireRole, resolveDriverActor, resolveLoadBinding, resolveSheetDataRow, resolveTruckForDriverName, sanitizeBrokerColumns, saveEmergencyContacts, sendDispatchRefusal, sendLoadBindRefusal, sentIfDriverWriteOnCancelledRow, sentIfDriverWriteOnOthersRow, sentIfLoadOwnershipUnverified, setUploadServeHeaders, sheetRowToObject, storedFileETag, storedFileForServing, storedFileKind, stripSigningEvidence, timeOffRequestDriver, timeOffRequestLimiter, timeOffRequestsFlagGate, tripDayLockCover, triumphDriverStart, truckDocViewLimiter, voiceNoteGate, voiceNotes, withExpenseWindows }) {
// GET /api/driver/me/availability — the signed-in driver's own current and
// upcoming time off, read-only, without the reason; 500 when it can't be read.
// Two path segments under /api/driver/, so `/api/driver/:driverName` can never
// capture it. The request keys ride along when driverOwnTimeOff() sent them.
app.get("/api/driver/me/availability", availabilityFlagGate, requireRole("Driver"), (req, res) => {
	const own = driverOwnTimeOff(req.session.user.driverName, req.session.user);
	if (own.error) return res.status(500).json({ error: "Your time off could not be read." });
	res.json({
		today: own.today, rows: own.rows, ...(own.eldChecked ? { eldChecked: true } : {}),
		...(own.requests ? { requests: own.requests, requestLimits: own.requestLimits, canRequest: own.canRequest, homeDefault: own.homeDefault } : {}),
	});
});

// POST /api/driver/me/availability — a Driver asks for days off for themselves
// (D's rules 1 and 5). Body { from, to, kind?, homeCity, homeState }; kind
// defaults to off_duty, a reason is refused, and where they need to be is
// required. 201 { success, request } as they see it. 400
// TIME_OFF_TOO_SOON (with fromMin) / TIME_OFF_TOO_FAR / INVALID_DATE /
// RANGE_REVERSED / RANGE_TOO_LONG / INVALID_KIND / REASON_NOT_ALLOWED /
// HOME_LOCATION_REQUIRED / INVALID_HOME_CITY / HOME_CITY_TOO_LONG /
// INVALID_HOME_STATE; 409
// TOO_MANY_WAITING, AVAILABILITY_OVERLAP (time off or a request on those days; a
// declined row never blocks), DRIVER_NOT_ON_DIRECTORY or
// DRIVER_DIRECTORY_AMBIGUOUS; 403 DRIVER_ACCOUNT_REQUIRED. No loads check: a
// request changes nothing until staff approve it, and they see the loads then.
app.post("/api/driver/me/availability", timeOffRequestsFlagGate, requireRole("Driver"), timeOffRequestLimiter, (req, res) => {
	try {
		const who = timeOffRequestDriver(req.session.user);
		if (who.refusal) {
			logAuditRefusal(req, "driver_availability_request_blocked", "driver", "",
				`${auditText(req.session.user.driverName, 120) || "a driver"}: ${availabilityAttempt(req.body)} [${who.refusal.body.code}]`, who.refusal.body.code);
			return res.status(who.refusal.status).json(who.refusal.body);
		}
		const { account } = who;
		const today = appTodayKey();
		const v = driverAvailability.validateDriverRequest(req.body, { todayKey: today });
		if (!v.ok) {
			logAuditRefusal(req, "driver_availability_request_blocked", "driver", String(who.directory.id),
				`${who.directory.driver_name}: ${availabilityAttempt(req.body)} [${v.code}]`, v.code);
			return res.status(v.status).json({ error: v.error, code: v.code, ...(v.fromMin ? { fromMin: v.fromMin } : {}), ...(v.fromMax ? { fromMax: v.fromMax } : {}) });
		}
		const { kind, from, to, homeCity, homeState } = v.value;
		const outcome = db.transaction(() => {
			const dir = db.prepare("SELECT id, driver_name FROM drivers_directory WHERE id = ?").get(who.directory.id);
			if (!dir) return { gone: true };
			const waiting = db.prepare("SELECT COUNT(*) AS n FROM driver_availability WHERE directory_id = ? AND cancelled_at IS NULL AND request_status = 'requested' AND to_date >= ?")
				.get(dir.id, today).n;
			if (waiting >= driverAvailability.REQUEST_WAITING_MAX) return { tooMany: true, name: dir.driver_name };
			const clash = availabilityOverlap(dir.id, 0, from, to);
			if (clash) return { clash, name: dir.driver_name };
			const info = db.prepare(`
				INSERT INTO driver_availability (directory_id, driver_name, kind, from_date, to_date, reason, created_by, created_by_user_id, created_at, request_status, source, home_city, home_state)
				VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 'requested', 'driver', ?, ?)
			`).run(dir.id, dir.driver_name, kind, from, to, String(account.username || ""), account.id, new Date().toISOString(), homeCity, homeState);
			const id = Number(info.lastInsertRowid);
			logAudit(req, "driver_availability_request", "driver", String(dir.id),
				`${dir.driver_name}: off ${from}..${to} (${kind}) requested by the driver${driverAvailability.homeAuditNote({ homeCity, homeState })}`);
			const text = driverAvailability.requestNoticeText({ driverName: dir.driver_name, kind, from, to, askedDay: today, homeCity, homeState });
			// No load ID: the panel shows those under each viewer's own rule.
			const metadata = { availabilityId: id, directoryId: dir.id };
			insertDispatchNotification.run("time-off-request", text.title, text.body, JSON.stringify(metadata));
			return { row: db.prepare("SELECT * FROM driver_availability WHERE id = ?").get(id), notice: { type: "time-off-request", title: text.title, body: text.body, metadata } };
		})();
		if (outcome.gone) return res.status(409).json({ error: "Your name isn't on the Drivers list, so the request can't be saved. Message dispatch.", code: "DRIVER_NOT_ON_DIRECTORY" });
		if (outcome.tooMany) {
			logAuditRefusal(req, "driver_availability_request_blocked", "driver", String(who.directory.id), `${outcome.name}: off ${from}..${to} [TOO_MANY_WAITING]`, "TOO_MANY_WAITING");
			return res.status(409).json({ error: `You already have ${driverAvailability.REQUEST_WAITING_MAX} requests waiting. Wait for an answer, or cancel one, before asking again.`, code: "TOO_MANY_WAITING" });
		}
		if (outcome.clash) {
			logAuditRefusal(req, "driver_availability_request_blocked", "driver", String(who.directory.id),
				`${outcome.name}: off ${from}..${to} overlaps ${outcome.clash.from_date}..${outcome.clash.to_date} [AVAILABILITY_OVERLAP]`, "AVAILABILITY_OVERLAP");
			return res.status(409).json({ error: "You already have time off or a request on these days.", code: "AVAILABILITY_OVERLAP", overlapping: { from: outcome.clash.from_date, to: outcome.clash.to_date } });
		}
		notifyChange("drivers");
		emitDispatchNotice(outcome.notice);
		const [request] = driverAvailability.driverRequestsView([outcome.row], { todayKey: today, accountId: account.id, canAct: true });
		res.status(201).json({ success: true, request });
	} catch (err) {
		console.error("[availability] request failed:", err.message);
		res.status(500).json({ error: "Your request could not be saved." });
	}
});

// POST /api/driver/me/availability/:id/cancel — a Driver withdraws their own
// request while it still waits (stamped, never deleted). 404 for another
// driver's row or an unknown id; 409 TIME_OFF_REQUEST_DECIDED once decided
// ("Message dispatch to change it": any change after a decision is dispatch's),
// AVAILABILITY_CANCELLED when already withdrawn.
app.post("/api/driver/me/availability/:id/cancel", timeOffRequestsFlagGate, requireRole("Driver"), timeOffRequestLimiter, (req, res) => {
	try {
		const who = timeOffRequestDriver(req.session.user);
		if (who.refusal) return res.status(who.refusal.status).json(who.refusal.body);
		const id = Number(req.params.id);
		const outcome = db.transaction(() => {
			const row = Number.isInteger(id) && id > 0 ? db.prepare("SELECT * FROM driver_availability WHERE id = ?").get(id) : undefined;
			const check = driverAvailability.driverRequestCancelCheck(row, { accountId: who.account.id, directoryId: who.directory.id });
			if (!check.ok) return { refused: check };
			// The WHERE repeats the check, so a decision that won the row first leaves it as decided.
			const done = db.prepare("UPDATE driver_availability SET cancelled_at = ?, cancelled_by = ? WHERE id = ? AND request_status = 'requested' AND cancelled_at IS NULL")
				.run(new Date().toISOString(), String(who.account.username || ""), row.id);
			if (!done.changes) return { refused: { status: 409, code: "TIME_OFF_REQUEST_DECIDED", error: "This request was already decided. Message dispatch to change it." } };
			logAudit(req, "driver_availability_request_cancel", "driver", String(row.directory_id), `${who.directory.driver_name}: off ${row.from_date}..${row.to_date} (${row.kind}) request cancelled by the driver`);
			markTimeOffRequestNotice(row.id, "cancelled", "driver");
			return { cancelled: row.id };
		})();
		if (outcome.refused) return res.status(outcome.refused.status).json({ error: outcome.refused.error, code: outcome.refused.code });
		notifyChange("drivers");
		io.to("dispatch").emit("time-off-request-decided", { availabilityId: outcome.cancelled, decision: "cancelled", decidedBy: "driver" });
		res.json({ success: true });
	} catch (err) {
		console.error("[availability] request cancel failed:", err.message);
		res.status(500).json({ error: "Your request could not be cancelled." });
	}
});

// ⚠️ requireRole BEFORE the limiter, matching the order stated beside
// crossSiteGuard and used by fuelEventsLimiter / fuelGallonsLimiter: a request we
// are going to refuse anyway must not first consume the budget of the session it
// is not authenticated as. Reversed, an unauthenticated caller could spend a real
// driver's window on 403s.
app.get(["/api/driver/position", "/api/driver/me/position"], requireRole("Driver", "Super Admin"), driverPositionLimiter, (req, res) => {
	try {
		const user = req.session.user;
		const driverName = (user.driverName || user.driver_name || "").trim();
		// A Super Admin using the driver app (/driver permits the role) usually has
		// no linked driver name, and a Driver whose account is not linked to a
		// carrier row is an admin-side gap. Both degrade to the same honest empty
		// answer rather than an error: the map renders its no-pin state, which is
		// also what it does for a truck with no ELD. A 404 here would surface a
		// linkage gap as a broken driver screen.
		if (!driverName) return res.json({ ok: true, position: null, reason: "no_driver_name" });

		// The widened resolver the fuel endpoints use: active truck_assignments
		// row first, falling back to trucks.assigned_driver, matching on
		// normalizeDriverName() rather than SQL TRIM(LOWER()). Reusing it keeps this
		// route from becoming a fourth spelling of "which truck is this driver in".
		const truck = resolveTruckForDriverName(driverName);
		const vehicleId = (truck && truck.routemate_vehicle_id) || "";
		if (!vehicleId) {
			return res.json({
				ok: true, position: null,
				unit: (truck && truck.unit) || "",
				reason: truck ? "truck_not_eld_linked" : "no_truck_assigned",
			});
		}

		// Two rows: the latest clean fix, and the one before it as a heading
		// fallback. idx_rm_tel_clean covers (routemate_vehicle_id, dropped_reason,
		// id DESC) exactly, so this is two index reads.
		const rows = db.prepare(
			`SELECT latitude, longitude, speed, bearing, fuel_pct, location_date_ms,
			        source, engine_hours, geocoded_location
			   FROM routemate_telemetry
			  WHERE routemate_vehicle_id = ? AND dropped_reason = ''
			  ORDER BY id DESC LIMIT 2`
		).all(vehicleId);
		const rm = rows[0] || null;
		const prev = rows[1] || null;

		// Same 14-day visibility window dispatch gets, deliberately: an ELD pings
		// only while the truck is powered, so a 5-minute freshness gate threw away
		// the position of every parked truck and hid it entirely (owner report,
		// 2026-07-27). RECENCY is published as lastPingAge and left to the UI to
		// render as Online/Dormant/Offline — visibility and freshness are different
		// questions. Making this window narrower than dispatch's would put the
		// driver and the dispatcher looking at contradicting maps.
		const STALE_SHOW_MS = 14 * 24 * 60 * 60 * 1000;
		// A linked truck whose ELD has lost GPS reports NULL/0 coordinates. Letting
		// that through pins the truck at the equator, which is worse than no pin.
		const hasFix = rm
			&& Number.isFinite(rm.latitude) && Number.isFinite(rm.longitude)
			&& (rm.latitude !== 0 || rm.longitude !== 0)
			&& Number.isFinite(rm.location_date_ms)
			&& Date.now() - rm.location_date_ms < STALE_SHOW_MS;
		if (!hasFix) {
			return res.json({ ok: true, position: null, unit: (truck && truck.unit) || "", reason: "no_recent_fix" });
		}
		// No fix the device took before it was linked to this truck: it was taken
		// on another vehicle, or wherever the unit sat (B11; the rule
		// /api/locations/latest applies, lib/eld-position.js).
		const linkedSince = eldDeviceLinkedSinceMs(truck.id, vehicleId);
		if (eldPosition.fixPredatesLink(rm.location_date_ms, linkedSince)) {
			return res.json({ ok: true, position: null, unit: (truck && truck.unit) || "", reason: "no_fix_since_link" });
		}

		// Heading: the device's own bearing (numeric degrees or a compass string),
		// else the rhumb-line bearing from the previous clean fix, when that one
		// was taken since the link too. Same two-step, and the same helper, as
		// /api/locations/latest — a driver's camera should point where the
		// dispatcher's arrow points.
		let heading = parseRoutemateBearing(rm.bearing);
		if (heading == null && prev
			&& Number.isFinite(prev.latitude) && Number.isFinite(prev.longitude)
			&& (prev.latitude !== rm.latitude || prev.longitude !== rm.longitude)
			&& !eldPosition.fixPredatesLink(prev.location_date_ms, linkedSince)) {
			heading = geolib.getRhumbLineBearing(
				{ latitude: prev.latitude, longitude: prev.longitude },
				{ latitude: rm.latitude, longitude: rm.longitude },
			);
		}

		const speedMps = Number.isFinite(rm.speed) ? rm.speed : 0;
		const lastPingAge = Date.now() - rm.location_date_ms;
		// Voice notes' driver-safety gate (lib/voice-note-gate.js): since when the
		// truck has been stopped, from its recent clean fixes taken since the link.
		// Null when that can't be shown, which the driver app reads as not stopped
		// long enough.
		// Bounded: at most 120 rows of the same index read as above.
		let stoppedSinceMs = null;
		if (!(speedMps > voiceNoteGate.MOVING_MPS)) {
			const recent = db.prepare(
				`SELECT speed, latitude, longitude, location_date_ms FROM routemate_telemetry
				  WHERE routemate_vehicle_id = ? AND dropped_reason = ''
				  ORDER BY id DESC LIMIT 120`
			).all(vehicleId).filter((f) => !eldPosition.fixPredatesLink(f.location_date_ms, linkedSince));
			stoppedSinceMs = voiceNoteGate.stoppedSinceMs(recent);
		}
		res.json({
			ok: true,
			unit: (truck && truck.unit) || "",
			position: {
				latitude: rm.latitude,
				longitude: rm.longitude,
				// `speed` stays METRES PER SECOND, the column's unit and the unit
				// /api/locations/latest publishes — the Linxup receiver converts
				// mph->m/s on the way in and MOVEMENT_MOVING_MPS compares against it.
				// speedMph is a convenience for the overlay's pill so the conversion
				// is not re-derived (and mis-derived) per component.
				speed: speedMps,
				speedMph: Math.round((speedMps * 2.23694) * 10) / 10,
				heading: heading == null ? null : heading,
				timestamp: new Date(rm.location_date_ms).toISOString(),
				lastPingAge,
				// The provider that wrote this fix, by the rule /api/locations/latest
				// uses — every Linxup fix used to be served as 'routemate'. The driver
				// app reads any source but 'phone' as the truck's device.
				source: eldFeedHealth.deviceProvider(rm) || "eld",
				fuelPct: Number.isFinite(rm.fuel_pct) ? rm.fuel_pct : null,
				// Same three-state classifier the tracking panel uses, computed here
				// so the driver and the dispatcher cannot disagree about whether the
				// truck is moving.
				movement: classifyMovement({ lastPingAge, speed: speedMps }),
				stoppedSinceMs,
			},
		});
	} catch (err) {
		console.error("driver position error:", err.message);
		res.status(500).json({ ok: false, error: "Failed to read position" });
	}
});

// GET /api/driver/:driverName — All data for one driver (single batchGet)
//
// ⚠️ SUPER ADMIN (ANY DRIVER) OR THE NAMED DRIVER, AND NO OTHER ROLE.
// requireRole answers a Dispatcher or an Investor 403 "Forbidden" before the
// handler runs, so a refused caller costs no sheet or database read. This is the
// driver app's payload: the driver's loads, messages, expenses and invoice
// totals, their carrier-directory row and their documents. Its only caller is
// the driver app (client/src/stores/driver.js, reached from the /driver view,
// which admits Driver and Super Admin). Dispatch reads driver data through its
// own routes. If a dispatch screen ever needs this payload, strip what that
// role does not see BEFORE adding it here: `invoices`, `expenses` and the rate
// columns are financial.
//
// The self check folds BOTH sides through normalizeDriverName(), the rule every
// other ownership check here uses (driverOwnsInvoice, loadBelongsToDriver,
// resolveDriverActor), and refuses a blank session name outright rather than
// comparing it, the narrowing driverOwnsInvoice() made so "" never matches "".
// It tests `!== "Super Admin"`, not `=== "Driver"`, so it still holds if the
// role list is ever widened; the column strip and the roster below key on the
// same test for the same reason. Pinned by scripts/test-driver-page-role-gate.js.
app.get("/api/driver/:driverName", requireRole("Super Admin", "Driver"), async (req, res) => {
	try {
		const driverName = decodeURIComponent(req.params.driverName).trim();

		// Super Admin reads any driver; every other caller reads only themself.
		if (req.session.user.role !== "Super Admin") {
			const sessionName = normalizeDriverName(req.session.user.driverName);
			if (!sessionName || normalizeDriverName(driverName) !== sessionName) {
				return res.status(403).json({ error: "Forbidden" });
			}
		}
		// Use the shared 60s in-memory cache so the driver endpoint matches the
		// rest of the load-aggregating endpoints (/api/dashboard, /api/investor,
		// /api/financials, /api/public/track). Cold reads still hit Sheets, but
		// warm reads now respond in ~10ms instead of 2-5s, and drop cancelled +
		// soft-deleted rows the same way the admin KPIs do. A request-local copy:
		// the _docCount / _queuePosition annotations below must not land on the
		// shared cache (see liveJobTrackingView()).
		const jobTracking = liveJobTrackingView(await getJobTrackingCached());
		const carrierDB = getCarrierDBFromSQLite();

		// Find driver column in Job Tracking. Regex covers the common
		// labels we've actually seen ("Driver", "Driver Name", "Assigned Driver")
		// plus "Operator" as a defensive fallback. If a sheet is ever renamed
		// outside these patterns, log it loudly — silent regex misses used to
		// return zero loads with no signal to the driver or the operator.
		const driverCol = findCol(jobTracking.headers, /driver|operator/i);
		if (!driverCol) {
			console.error(`[driver-data] No driver column matched in Job Tracking headers for driverName=${driverName}. Headers: ${JSON.stringify(jobTracking.headers)}`);
		}
		const carrierDriverCol =
			findCol(carrierDB.headers, /driver|operator/i) || carrierDB.headers[0];

		// Filter loads for this driver. normalizeDriverName tolerates internal
		// whitespace variants in the sheet so a typo'd row doesn't silently
		// drop loads from the driver's app.
		const driverNameNorm = normalizeDriverName(driverName);
		const loads = driverCol
			? jobTracking.data.filter(
					(r) => normalizeDriverName(r[driverCol]) === driverNameNorm,
				)
			: [];

		// Build a diagnostic payload for the two empty-load failure modes we've
		// actually seen in production: (1) the Job Tracking sheet header drifts
		// outside the /driver|operator/i regex, (2) the column matches but the
		// session driver name doesn't match any row. Both manifest as "the
		// driver app shows zero loads" with no on-screen signal. Surfacing the
		// reason here lets an admin curl /api/driver/<name> and see what broke
		// without having to tail server logs. Built for Super Admin only: no other
		// caller receives it (scripts/test-documents-role-gates.js).
		const diagnostic = {};
		const buildDiagnostic = req.session.user.role === "Super Admin";
		if (buildDiagnostic && !driverCol) {
			diagnostic.warning = "driver_column_not_matched";
			diagnostic.sheetHeaders = jobTracking.headers;
		} else if (buildDiagnostic && jobTracking.data.length > 0 && loads.length === 0) {
			diagnostic.warning = "no_loads_for_driver";
			diagnostic.driverNameSearched = driverNameNorm;
			diagnostic.sampleDriverNamesInSheet = [
				...new Set(
					jobTracking.data
						.map((r) => (r[driverCol] || "").trim())
						.filter(Boolean),
				),
			].slice(0, 5);
		}

		// Find driver info from Carrier Database
		const driverInfo = carrierDB.data.find(
			(r) =>
				(r[carrierDriverCol] || "").trim().toLowerCase() ===
				driverName.toLowerCase(),
		);

		// Messages from SQLite (fast indexed query). Attachments ride along, so the
		// driver sees the photos and files Dispatch sends (served under /uploads/chat/
		// to the conversation's participants only). Voice notes too, as the reader
		// may play them (lib/voice-notes.js: by account id, never by name).
		const nameLower = driverName.toLowerCase();
		const driverMessages = voiceNotes.voiceThreadRows(req.session.user, db
			.prepare(
				`SELECT id, timestamp, "from", "to", message, load_id AS loadId, read, attachment_url, attachment_type, voice_file, voice_duration_ms, party_user_id
				 FROM messages
				 WHERE LOWER("from") = ? OR LOWER("to") = ?
				 ORDER BY id ASC`,
			)
			.all(nameLower, nameLower));

		// His alerts, newest first: the one read, which the Drivers page's "Alerts
		// sent" shows a Super Admin too (lib/driver-alerts-sent.js).
		const driverNotifications = driverAlertsSent.alertRows(db, driverName);

		// Expenses from SQLite. photo_data is the receipt URL (per
		// saveReceiptToDisk() — base64 is written to /uploads/expense-receipts/
		// on submit and only the URL is stored), so the payload stays small
		// even for drivers with hundreds of expenses. PDF receipts (admin/
		// dispatcher-logged via savePdfReceiptToDisk) are blanked here, a legacy
		// inline one too: their files are staff only (lib/receipt-files.js), and
		// the driver app renders photoData in an <img>.
		const driverExpenses = db
			.prepare(
				`SELECT id, timestamp, driver, load_id AS loadId, type, amount,
				        description, date,
				        CASE WHEN photo_data LIKE '%.pdf' OR photo_data LIKE 'data:application/pdf%' THEN '' ELSE photo_data END AS photoData,
				        status,
				        location_city AS locationCity, location_state AS locationState
				 FROM expenses
				 WHERE LOWER(driver) = ?
				 ORDER BY id DESC`,
			)
			.all(nameLower);
		// Each receipt's Personal line, if any (personalSummaryByExpense()): the
		// amount, the week and the invoice it is on, from the server.
		{
			const personal = personalSummaryByExpense(driverExpenses.map((e) => e.id));
			for (const e of driverExpenses) e.personal = personalSummaryForRole(personal[e.id], "Driver");
		}

		// Count each load's documents (total + per kind).
		//
		// _podCount is the LOAD's: every live POD on it, in any letter case and
		// whoever it is filed under. It is the rule PUT /api/driver/status applies
		// before Delivered, so the app's Delivered step (StatusStepper.vue, the
		// only reader of these counts) offers what the server accepts after a
		// reassignment too. A number only: no document reaches the driver by it.
		//
		// The other four count what his Documents panel lists: live, not a rate
		// con (LOAD_PANEL_DOCUMENT_FILTER), and filed under him
		// (documentFiledUnder()). Kinds are read without letter case; _otherCount
		// is anything that isn't POD, BOL or Receipt.
		const loadIdCol = findCol(jobTracking.headers, /load.?id|job.?id/i);
		const loadIds = loads
			.map((l) => (loadIdCol ? l[loadIdCol] : ""))
			.filter(Boolean);
		const docCounts = Object.create(null);
		const podCounts = Object.create(null);
		const bolCounts = Object.create(null);
		const receiptCounts = Object.create(null);
		const otherCounts = Object.create(null);
		if (loadIds.length) {
			const placeholders = loadIds.map(() => "?").join(",");
			db.prepare(
				`SELECT load_id, COUNT(*) AS n FROM documents
				 WHERE load_id IN (${placeholders}) AND UPPER(type) = 'POD' AND deleted_at IS NULL
				 GROUP BY load_id`,
			).all(...loadIds).forEach((d) => { podCounts[d.load_id] = d.n; });
			const bump = (counts, lid) => { counts[lid] = (counts[lid] || 0) + 1; };
			const listed = db.prepare(
				`SELECT load_id, driver, type FROM documents
				 WHERE load_id IN (${placeholders}) AND ${LOAD_PANEL_DOCUMENT_FILTER}`,
			).all(...loadIds).filter((d) => documentFiledUnder(d, driverName));
			for (const d of listed) {
				bump(docCounts, d.load_id);
				const kind = String(d.type == null ? "" : d.type).toUpperCase();
				if (kind === "BOL") bump(bolCounts, d.load_id);
				else if (kind === "RECEIPT") bump(receiptCounts, d.load_id);
				else if (kind !== "POD") bump(otherCounts, d.load_id);
			}
		}
		loads.forEach((load) => {
			const lid = loadIdCol ? load[loadIdCol] : "";
			load._docCount = docCounts[lid] || 0;
			load._podCount = podCounts[lid] || 0;
			load._bolCount = bolCounts[lid] || 0;
			load._receiptCount = receiptCounts[lid] || 0;
			load._otherCount = otherCounts[lid] || 0;
		});
		// The pickup line on his own rows only (`loads` holds no one else's)
		annotatePickupArrival(jobTracking.headers, loads);

		// Strip rate/revenue columns for every caller but Super Admin, which
		// in practice is the Driver reading their own loads.
		let filteredLoads = loads;
		let filteredHeaders = jobTracking.headers;
		if (req.session.user.role !== "Super Admin") {
			const rateRegex = /rate|amount|revenue|pay|charge|price|cost/i;
			const hiddenCols = new Set(
				jobTracking.headers.filter((h) => rateRegex.test(h)),
			);
			filteredHeaders = jobTracking.headers.filter(
				(h) => !hiddenCols.has(h),
			);
			filteredLoads = loads.map((load) => {
				const cleaned = { ...load };
				hiddenCols.forEach((col) => delete cleaned[col]);
				return cleaned;
			});
		}

		// Sanitize broker contact data for non-Admin roles
		if (req.session.user.role !== "Super Admin") {
			filteredLoads = sanitizeBrokerColumns(filteredHeaders, filteredLoads);
		}
		// A Driver sees his OWN load's Load ID exactly as stored (the developer's D1,
		// 2026-10-21: he gives it at check-in), whatever it holds; never another
		// driver's. Own is decided here, server-side: the session's driver name
		// (the 403 above) against each row's own Driver cell. Only the Load ID cell
		// is put back, from the same row (both copies above map the rows 1:1), and it
		// leaves `_withheldCells`; every other cell stays as served (the Documents
		// cell where n8n copies the Load ID included). Before the accepted badge,
		// the queue position and the receipt window below, which key on it.
		if (req.session.user.role === "Driver" && loadIdCol && driverCol) {
			const self = normalizeDriverName(req.session.user.driverName);
			filteredLoads = filteredLoads.map((load, i) => {
				const row = loads[i];
				if (!row || !self || normalizeDriverName(row[driverCol]) !== self || load[loadIdCol] === row[loadIdCol]) return load;
				const own = { ...load, [loadIdCol]: row[loadIdCol] };
				const still = (load._withheldCells || []).filter((h) => h !== loadIdCol);
				if (still.length) own._withheldCells = still;
				else delete own._withheldCells;
				return own;
			});
		}

		// Attach _accepted flag from load_responses
		const acceptedRows = db.prepare(
			`SELECT load_id FROM load_responses WHERE driver_name = ? AND response = 'accepted'`
		).all(nameLower);
		const acceptedSet = new Set(acceptedRows.map(r => r.load_id));
		const acceptLoadIdCol = jobTracking.headers.find((h) => /load.?id|job.?id/i.test(h));
		filteredLoads.forEach((load) => {
			const lid = acceptLoadIdCol ? (load[acceptLoadIdCol] || "") : "";
			load._accepted = acceptedSet.has(lid);
		});

		// Attach FIFO queue position for "Assigned" loads. Position is derived
		// from load_responses.responded_at (oldest accept = position 1) by the
		// shared computeDriverQueues helper so the driver app and the dispatch
		// board agree on the ordering. Loads not in the "Assigned" state get no
		// _queuePosition; the driver UI treats absence as "this isn't queued".
		const driverQueueForName = computeDriverQueues(
			jobTracking.data,
			jobTracking.headers,
		)[driverNameNorm] || [];
		if (driverQueueForName.length > 0) {
			const posByLoadId = new Map(
				driverQueueForName.map((q) => [q.load_id, q]),
			);
			filteredLoads.forEach((load) => {
				const lid = acceptLoadIdCol ? (load[acceptLoadIdCol] || "").toString().trim() : "";
				const q = lid ? posByLoadId.get(lid) : null;
				if (q) {
					load._queuePosition = q.queue_position;
					load._acceptedAt = q.accepted_at || null;
				}
			});
		}

		// May the driver still add a receipt to each load — active, or delivered
		// in the last 7 days? `_expenseWindow` is the verdict the app renders the
		// expense form from, and the one POST /api/expenses enforces. Fresh row
		// copies; see withExpenseWindows().
		filteredLoads = withExpenseWindows(filteredLoads, jobTracking.headers);
		// Rate-con driver instructions (DRIVER_LOAD_INSTRUCTIONS_SCREEN_ENABLED):
		// `_instructions` { state, highlights } per load, codes only, keyed by each
		// row's own stored Load ID (lib/driver-instructions-runtime.js).
		driverInstructions.annotateDriverLoads(filteredLoads, loads.map((r) => (loadIdCol ? r[loadIdCol] : "")));
		// The stepper's GPS phases (DRIVER_STEPPER_GPS_PHASES_ENABLED): `_gpsPhases` on each
		// active load, judged from the rows as stored (lib/gps-phases.js); off, rows as they are.
		filteredLoads = driverGpsPhases.annotate(filteredLoads, loads, jobTracking.headers);

		// PRIVACY: do not expose other drivers' names to a Driver-role caller.
		// Previously this returned the full carrier driver list to every
		// /api/driver/:name response. The driver UI never consumed it; admin
		// views fetch the list separately via /api/data?sheet=Carrier+Database.
		const carrierDriverNames = req.session.user.role !== "Super Admin"
			? []
			: [
				...new Set(
					carrierDB.data
						.map((r) => (r[carrierDriverCol] || "").trim())
						.filter(Boolean),
				),
			].sort();

		// Assigned truck from SQLite. `photo` is a base64 data URI that can
		// run ~700KB+ for a single truck — we ship `has_photo` only and let
		// the driver app fetch the image lazily from /api/driver/me/truck-photo
		// when the Truck Details accordion expands. Keeps this endpoint small
		// enough to land reliably on a flaky mobile connection. `has_photo` is 1
		// when the first 200 characters of the stored value (read here, not
		// returned) show a photo that route can serve (storedFileKind()); a legacy
		// value whose data-URI header runs longer than that reads as no photo. The truck is found under any spelling of the
		// driver's name (findTruckForDriver()), as the photo route finds it, so
		// one stored under another spacing is still this driver's.
		const truckMatch = findTruckForDriver(driverName);
		const assignedTruckRow = truckMatch ? db.prepare(
			`SELECT id, unit_number, make, model, year, vin, license_plate, status,
			        substr(photo, 1, 200) AS photo_head
			 FROM trucks WHERE id = ?`
		).get(truckMatch.id) : null;
		let assignedTruck = null;
		if (assignedTruckRow) {
			const { photo_head: photoHead, ...truckFields } = assignedTruckRow;
			assignedTruck = { ...truckFields, has_photo: storedFileKind(photoHead) ? 1 : 0 };
		}

		// Truck-scoped legal documents the admin has explicitly marked as
		// driver-visible. Only truck-scoped rows (truck_id > 0, no driver_id,
		// no investor_id) participate. `file_url` is deliberately NOT returned
		// — drivers only ever get the row id and hit the view endpoint, which
		// re-checks the active assignment at request time.
		let truckDocuments = [];
		if (assignedTruck && assignedTruck.id > 0) {
			truckDocuments = db.prepare(
				`SELECT id, doc_type, file_name, notes, strftime('%Y-%m-%dT%H:%M:%SZ', uploaded_at) AS uploaded_at
				 FROM legal_documents
				 WHERE truck_id = ?
				   AND visible_to_driver = 1
				   AND (driver_id IS NULL OR driver_id = 0)
				   AND (investor_id IS NULL OR investor_id = 0)
				 ORDER BY uploaded_at DESC`
			).all(assignedTruck.id);
		}

		// Onboarding data (if driver has an onboarding record).
		// IMPORTANT: drivers must NOT see their own drug test result — legal
		// requirement. We explicitly enumerate the columns returned here and
		// omit drug_test_result / drug_test_file_url / drug_test_uploaded_at.
		// Super Admin / Dispatcher still sees them via /api/drivers-directory/:id/documents.
		const userId = req.session.user.id;
		const onboarding = db.prepare(
			"SELECT id, user_id, application_id, driver_name, status, onboarded_at, strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at FROM driver_onboarding WHERE user_id = ?"
		).get(userId) || null;
		// With ONBOARDING_RESIGN_ENABLED on, each document also says whether a fresh
		// signature is asked for (yes or no only; never the reason or who asked).
		const onboardingDocs = onboarding
			? onboardingResign.driverDocs(db.prepare("SELECT * FROM onboarding_documents WHERE user_id = ? ORDER BY id").all(userId), { enabled: ONBOARDING_RESIGN_ENABLED, strip: stripSigningEvidence })
			: [];
		// Also fetch the original application so the driver Kit can display
		// the documents and qualifications the applicant submitted. SSN is
		// stripped. The CDL/medical card base64 uploads (~2.5MB each, ~8MB
		// total for a typical driver) used to ship inline here, which is what
		// turned a routine /api/driver/* response into an 8MB+ payload and
		// caused drivers on weak signal to see a stale-or-empty loads tab
		// (the fetch would stall or partially-fail before it could refresh
		// the loads list). We now ship a *_type metadata field per file and
		// let the Kit tab lazy-load actual bytes from
		// /api/driver/me/identity-file/:fileType when it renders.
		let application = null;
		if (onboarding?.application_id) {
			const fullApp = db.prepare(
				"SELECT *, strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at FROM job_applications WHERE id = ?"
			).get(onboarding.application_id);
			if (fullApp) {
				const { ssn: _drop, cdl_front, cdl_back, medical_card, ...safeApp } = fullApp;
				// Which kind each file is, from its bytes (storedFileKind()) and never
				// the stored label, so the Kit offers exactly the files
				// GET /api/driver/me/identity-file/:fileType serves: "pdf", "image",
				// or null for none.
				const detectMime = (b64) => {
					const kind = storedFileKind(b64, { pdf: true });
					return kind === "application/pdf" ? "pdf" : kind ? "image" : null;
				};
				application = {
					...safeApp,
					cdl_front_type: detectMime(cdl_front),
					cdl_back_type: detectMime(cdl_back),
					medical_card_type: detectMime(medical_card),
				};
			}
		}
		// Recent invoices (soft-deleted ones are hidden from drivers) — this
		// driver's in any stored spelling, the same normalizeDriverName() match
		// this route applies to its loads above. `driver` is read only to match
		// and is not returned. `adjustment` is returned: the driver already sees
		// it on the invoice PDF. `total_due` is the invoice's total with that
		// adjustment and its Personal lines (invoiceTotalDue(), the PDF's "Total
		// Due"): the figure the driver app shows. personal_total and
		// personal_share_total are returned with it (invoiceTotalDue() refuses a row
		// without them). personal_lines: the Personal lines each carries, with their
		// receipts (personalLinesForInvoices()). scripts/test-driver-invoice-total-due.js
		// pins the exact fields a row carries.
		const driverInvoices = db.prepare(
			`SELECT id, invoice_number, driver, week_start, week_end, loads_count, total_earnings, adjustment, personal_total, personal_share_total, correction_lines_total, expenses_total, status, submitted_at,
			        strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at
			 FROM invoices WHERE deleted_at = '' ORDER BY created_at DESC`
		).all()
			.filter((r) => normalizeDriverName(r.driver) === driverNameNorm)
			.slice(0, 20)
			.map(({ driver: _driver, ...rest }) => ({ ...rest, total_due: invoiceTotalDue(rest) }));
		const driverInvoiceLines = personalLinesForInvoices(driverInvoices.map((r) => r.id));
		for (const inv of driverInvoices) inv.personal_lines = driverInvoiceLines.get(inv.id) || [];
		// correction_lines: the label and amount of each correction line a row
		// carries (only rows that carry one), never who added it or why.
		const driverCorrections = correctionLinesForInvoices(driverInvoices.map((r) => r.id), { driverView: true });
		for (const inv of driverInvoices) if (driverCorrections.has(inv.id)) inv.correction_lines = driverCorrections.get(inv.id);
		// pay_basis: what the card's loads_count holds (days, loads or line items;
		// invoicePayBasis()), read for these rows only.
		const driverInvoiceBases = invoicePayBasesOf(driverInvoices.map((r) => r.id));
		for (const inv of driverInvoices) inv.pay_basis = driverInvoiceBases.get(inv.id) || "daily";

		// Geocode enrichment from the local cache. Lets the driver-mobile-view
		// pre-fill its navigation handoff and render static-map thumbnails
		// without paying for re-geocoding. Lookup key is the lowercased,
		// single-spaced address (same shape geocode_cache stores).
		const pickupAddrCol = findCol(filteredHeaders, /pickup.*address/i);
		const dropAddrCol = findCol(filteredHeaders, /drop.?off.*address|delivery.*address|receiver.*address/i);
		if (filteredLoads.length && (pickupAddrCol || dropAddrCol)) {
			const geoRows = db.prepare("SELECT address, lat, lng FROM geocode_cache").all();
			const geoMap = new Map(
				geoRows.map((r) => [(r.address || "").toLowerCase().replace(/\s+/g, " ").trim(), { lat: r.lat, lng: r.lng }]),
			);
			const lookupGeo = (addr) => {
				if (!addr) return null;
				const norm = String(addr).toLowerCase().replace(/\n/g, " ").replace(/\s+/g, " ").trim();
				return geoMap.get(norm) || null;
			};
			filteredLoads.forEach((load) => {
				if (pickupAddrCol) {
					const geo = lookupGeo(load[pickupAddrCol]);
					if (geo) load._pickupGeo = geo;
				}
				if (dropAddrCol) {
					const geo = lookupGeo(load[dropAddrCol]);
					if (geo) load._dropGeo = geo;
				}
			});
		}

		// Shared documents — files Super Admin uploaded to this driver via /drivers detail modal.
		// Lookup keyed on drivers_directory.id (resolved by driver_name). Guard against id=0 sentinel
		// collision so drivers without a directory row return [] instead of every truck/investor doc.
		let sharedDocuments = [];
		let profilePictureUrl = "";
		let driverDirectoryId = 0;
		// The row is found as the directory sync finds it, so one stored under
		// another spacing of the name is still this driver's (findDirectoryRowForDriver()).
		const directoryMatch = findDirectoryRowForDriver(driverName);
		const directoryRow = directoryMatch ? db.prepare("SELECT id, profile_picture_url FROM drivers_directory WHERE id = ?").get(directoryMatch.id) : null;
		if (directoryRow && directoryRow.id > 0) {
			driverDirectoryId = directoryRow.id;
			profilePictureUrl = directoryRow.profile_picture_url || "";
			sharedDocuments = db.prepare(
				`SELECT id, doc_type, file_name, notes, uploaded_by, strftime('%Y-%m-%dT%H:%M:%SZ', uploaded_at) AS uploaded_at
				 FROM legal_documents WHERE driver_id = ? ORDER BY uploaded_at DESC`
			).all(directoryRow.id);
		}

		res.json({
			loads: filteredLoads,
			driverInfo: driverInfo || null,
			truck: assignedTruck,
			messages: driverMessages,
			notifications: driverNotifications,
			expenses: driverExpenses,
			drivers: carrierDriverNames,
			headers: {
				jobTracking: filteredHeaders,
				carrierDB: carrierDB.headers,
			},
			onboarding: onboarding ? {
				...onboarding,
				documents: onboardingDocs,
				totalDocs: ONBOARDING_DOCS.length,
			} : null,
			application,
			invoices: driverInvoices,
			sharedDocuments,
			truckDocuments,
			profilePictureUrl,
			driverDirectoryId,
			...(Object.keys(diagnostic).length ? { diagnostic } : {}),
			// The driver's own time off (R11 follow-up), only while the screen
			// sub-flag is on: a non-Super-Admin's rows by his SESSION's name,
			// never the URL's; a Super Admin's by the URL's. The session's user
			// rides along so a Super Admin's view is never offered a request. The
			// only availability read in this route (scripts/test-driver-availability-guards.js).
			...(DRIVER_TIME_OFF_SCREEN_ENABLED ? { timeOff: driverOwnTimeOff(req.session.user.role !== "Super Admin" ? req.session.user.driverName : driverName, req.session.user) } : {}),
			// How many emergency contacts the driver has on file (never the contacts), by his
			// session's account id, only while the flag is on; a Super Admin's payload has none.
			...(EMERGENCY_CONTACTS_ENABLED && req.session.user.role !== "Super Admin" ? { emergencyContacts: { required: emergencyContactRules.MIN_CONTACTS, maximum: emergencyContactRules.MAX_CONTACTS, onFile: emergencyContactsCount(req.session.user.id) } } : {}),
			// Where the training videos show, from the session's own onboarding status (never the drug-test columns).
			...(DRIVER_TRAINING_VIDEOS_ENABLED ? { trainingVideos: driverTrainingVideos.trainingVideoPlacement(onboarding ? onboarding.status : null) } : {}),
		});
	} catch (error) {
		console.error("Error fetching driver data:", error.message);
		res.status(500).json({ error: error.message });
	}
});

// GET /api/driver/me/emergency-contacts — the signed-in driver's own contacts. Two
// path segments under /api/driver/, so /api/driver/:driverName never captures it.
app.get("/api/driver/me/emergency-contacts", emergencyContactsFlagGate, requireRole("Driver"), (req, res) => {
	res.set("Cache-Control", "private, no-store");
	try {
		const account = emergencyContactsOwnAccount(req);
		if (!account) return res.status(403).json({ error: "Only a driver's own account has emergency contacts here.", code: "DRIVER_ACCOUNT_REQUIRED" });
		res.json(emergencyContactsBody(account.id));
	} catch (err) {
		console.error("[emergency-contacts] read failed:", err.code || "ERROR");
		res.status(500).json({ error: "Your emergency contacts could not be read.", code: "READ_FAILED" });
	}
});

// PUT /api/driver/me/emergency-contacts — replace the signed-in driver's list. Body
// { contacts: [{ id?, name, relationship, phone }] }, 2 to 5. 400 INVALID_BODY; 422
// EMERGENCY_CONTACTS_MIN / _MAX, CONTACT_*_INVALID or CONTACT_PHONE_DUPLICATE with the
// entry's index; 409 CONTACT_NOT_FOUND for an id not on his list. A save can finish his
// onboarding signing step (emergencyContactsAfterSave()).
app.put("/api/driver/me/emergency-contacts", emergencyContactsFlagGate, requireRole("Driver"), emergencyContactsWriteLimiter, async (req, res) => {
	res.set("Cache-Control", "private, no-store");
	try {
		const account = emergencyContactsOwnAccount(req);
		if (!account) return res.status(403).json({ error: "Only a driver's own account has emergency contacts here.", code: "DRIVER_ACCOUNT_REQUIRED" });
		const out = saveEmergencyContacts(req, account.id, auditText(account.driver_name || account.username, 120), req.body);
		if (out.status === 200) await emergencyContactsAfterSave(req, account.id);
		res.status(out.status).json(out.body);
	} catch (err) {
		console.error("[emergency-contacts] save failed:", err.code || "ERROR");
		res.status(500).json({ error: "Your emergency contacts could not be saved.", code: "SAVE_FAILED" });
	}
});

// GET /api/driver/me/identity-file/:fileType — Stream the requesting driver's
// own CDL Front / CDL Back / Medical Card. Companion to the application_*_type
// metadata in /api/driver/:driverName: the main endpoint advertises which
// files exist (and their MIME type), and this one serves the bytes lazily so
// the Driver Kit only pays the ~2.5MB-per-file cost when the user actually
// opens the Kit tab. Super Admin can also call this against their own session
// (debug).
// Served as what the bytes are — a JPEG, PNG, WebP or PDF — and 404 otherwise
// (storedFileForServing()). A PDF is sent as a download under the name the
// Driver Kit's link already gives it (Content-Disposition: attachment;
// filename="CDL-Front.pdf", "CDL-Back.pdf" or "Medical-Card.pdf"); an image
// stays inline, because the Kit shows it as a CSS background.
app.get("/api/driver/me/identity-file/:fileType", requireAuth, (req, res) => {
	try {
		const user = req.session.user;
		if (user.role !== "Driver" && user.role !== "Super Admin") {
			return res.status(403).json({ error: "Forbidden" });
		}
		const colMap = {
			"cdl-front": "cdl_front",
			"cdl-back": "cdl_back",
			"medical-card": "medical_card",
		};
		// The name each PDF downloads under: the Driver Kit's own for that file
		// (its label with spaces as hyphens, DriverKit.vue), so the header renames
		// nothing a driver already gets.
		const pdfDownloadName = {
			"cdl-front": "CDL-Front.pdf",
			"cdl-back": "CDL-Back.pdf",
			"medical-card": "Medical-Card.pdf",
		};
		// One of the three names above, and nothing else: any other is a 400.
		const col = Object.prototype.hasOwnProperty.call(colMap, req.params.fileType) ? colMap[req.params.fileType] : null;
		if (!col) return res.status(400).json({ error: "Invalid file type" });
		const onboarding = db.prepare(
			"SELECT application_id FROM driver_onboarding WHERE user_id = ?"
		).get(user.id);
		if (!onboarding?.application_id) return res.status(404).json({ error: "Not found" });
		const row = db.prepare(`SELECT ${col} AS data FROM job_applications WHERE id = ?`).get(onboarding.application_id);
		const file = storedFileForServing(row?.data, { pdf: true });
		if (!file) return res.status(404).json({ error: "Not found" });
		res.setHeader("Content-Type", file.contentType);
		// `fileType` is one of the three colMap names by now, so its name is one
		// of the three fixed strings above.
		if (file.contentType === "application/pdf") {
			res.setHeader("Content-Disposition", `attachment; filename="${pdfDownloadName[req.params.fileType]}"`);
		}
		// Not kept by the browser: every use is fetched from the server.
		res.setHeader("Cache-Control", "private, no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.end(file.body);
	} catch (err) {
		console.error("identity-file error:", err.message);
		res.status(500).json({ error: err.message });
	}
});

// GET /api/driver/me/truck-photo — Stream the photo of the truck currently
// assigned to the requesting driver. Paired with truck.has_photo in
// /api/driver/:driverName, this lets LoadDetail render the truck image only
// when the Truck Details accordion is expanded. Served as what the bytes are —
// a JPEG, PNG or WebP — and 404 otherwise (storedFileForServing()). Revalidated
// with the server on every use: sent `private, no-cache` with an ETag taken
// from the stored photo (storedFileETag()), and a request whose If-None-Match
// names that ETag is answered 304 with no body (ifNoneMatchIncludes()).
app.get("/api/driver/me/truck-photo", requireAuth, (req, res) => {
	try {
		const user = req.session.user;
		if (user.role !== "Driver" && user.role !== "Super Admin") {
			return res.status(403).json({ error: "Forbidden" });
		}
		// The truck GET /api/driver/:driverName names, found the same way
		// (findTruckForDriver()): under any spelling of the driver's name.
		const driverName = (user.driverName || user.driver_name || "").trim();
		if (!driverName) return res.status(404).json({ error: "Not found" });
		const truck = findTruckForDriver(driverName);
		const row = truck ? db.prepare("SELECT photo FROM trucks WHERE id = ?").get(truck.id) : null;
		const file = storedFileForServing(row?.photo);
		if (!file) return res.status(404).json({ error: "Not found" });
		// Revalidated with the server on every use: the browser may keep a copy
		// (`no-cache`), but shows it again only once this route has answered 304
		// for it. A different stored photo has a different ETag, so it is sent in
		// full. The 304 carries the ETag and Cache-Control, and no Content-Type.
		const etag = storedFileETag(row.photo);
		res.setHeader("ETag", etag);
		res.setHeader("Cache-Control", "private, no-cache");
		res.setHeader("X-Content-Type-Options", "nosniff");
		if (ifNoneMatchIncludes(req.headers["if-none-match"], etag)) return res.status(304).end();
		res.setHeader("Content-Type", file.contentType);
		res.end(file.body);
	} catch (err) {
		console.error("truck-photo error:", err.message);
		res.status(500).json({ error: err.message });
	}
});

// GET /api/driver/shared-documents/:id/download — Proxy download for driver shared docs
// Ownership check: the requesting user must be the driver the document was uploaded to (or Super Admin).
// Matches the invoice/investor signed-PDF proxy pattern. This is the only path drivers use to access
// their files: the raw /uploads/legal/* path answers a Driver 404 while "Investor document privacy"
// is on (guardLegalDocument in server.js), so the raw file_url never goes to the driver's frontend.
app.get("/api/driver/shared-documents/:id/download", requireAuth, (req, res) => {
	try {
		const docId = parseInt(req.params.id);
		if (!docId || docId <= 0) return res.status(400).json({ error: "Invalid document id" });
		const doc = db.prepare("SELECT * FROM legal_documents WHERE id = ?").get(docId);
		if (!doc) return res.status(404).json({ error: "Document not found" });
		if (!doc.driver_id || doc.driver_id <= 0) {
			return res.status(404).json({ error: "Not a driver shared document" });
		}
		const sessionUser = req.session.user;
		if (sessionUser.role !== "Super Admin") {
			// Ownership check: session user must be the driver this doc was uploaded
			// to. Compared through normalizeDriverName(), so the driver whose
			// directory row GET /api/driver/:driverName found under another spacing
			// of their name (findDirectoryRowForDriver()) can download what it
			// lists. A blank session name is refused, never compared.
			const driverRow = db.prepare("SELECT driver_name FROM drivers_directory WHERE id = ?").get(doc.driver_id);
			if (!driverRow) return res.status(403).json({ error: "Forbidden" });
			const sessionDriver = normalizeDriverName(sessionUser.driver_name || sessionUser.driverName || "");
			if (!sessionDriver || sessionDriver !== normalizeDriverName(driverRow.driver_name)) {
				return res.status(403).json({ error: "Forbidden" });
			}
		}
		if (!doc.file_url) return res.status(404).json({ error: "File missing" });
		const filePath = path.join(DATA_DIR, doc.file_url);
		if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File missing" });
		// Same headers the /uploads mount applies — this route bypasses it, and an
		// admin can upload any ALLOWED_FILE_EXTS type here, so a bare sendFile would
		// serve e.g. an .html shared doc as executable same-origin content.
		setUploadServeHeaders(res, doc.file_name || filePath);
		res.sendFile(filePath);
	} catch (err) {
		console.error("Shared doc download error:", err.message);
		res.status(500).json({ error: err.message });
	}
});

app.get("/api/driver/truck-documents/:id/view", requireAuth, truckDocViewLimiter, (req, res) => {
	try {
		const docId = parseInt(req.params.id);
		if (!docId || docId <= 0) return res.status(400).json({ error: "Invalid document id" });
		const doc = db.prepare(
			"SELECT id, truck_id, driver_id, investor_id, visible_to_driver, file_url, file_name FROM legal_documents WHERE id = ?"
		).get(docId);
		if (!doc) return res.status(404).json({ error: "Document not found" });
		// Only truck-scoped, driver-visible docs flow through here. Any other
		// category (driver-shared, investor-profile) is rejected so this
		// endpoint cannot be used to bypass the other auth paths.
		if (!doc.truck_id || doc.truck_id <= 0 || doc.visible_to_driver !== 1
			|| (doc.driver_id && doc.driver_id > 0) || (doc.investor_id && doc.investor_id > 0)) {
			return res.status(403).json({ error: "Forbidden" });
		}
		const role = req.session.user.role;
		if (role !== "Super Admin" && role !== "Dispatcher") {
			if (role !== "Driver") return res.status(403).json({ error: "Forbidden" });
			// Driver must be the one currently assigned to this truck. Names are
			// compared through normalizeDriverName(), the comparison every
			// ownership check uses, so a driver whose truck is stored under another
			// spacing of their name opens the documents GET /api/driver/:driverName
			// lists for that truck (findTruckForDriver()). A blank session name is
			// refused, never compared.
			const sessionDriver = normalizeDriverName(req.session.user.driverName || req.session.user.driver_name || "");
			if (!sessionDriver) return res.status(403).json({ error: "Forbidden" });
			const active = db.prepare(
				"SELECT driver_name FROM truck_assignments WHERE truck_id = ? AND end_date = ''"
			).all(doc.truck_id).some((a) => normalizeDriverName(a.driver_name) === sessionDriver);
			if (!active) {
				// Fallback: trucks.assigned_driver is kept in sync with the
				// active assignment, so accept that too in case the history
				// table lags.
				const truck = db.prepare("SELECT assigned_driver FROM trucks WHERE id = ?").get(doc.truck_id);
				if (!truck || normalizeDriverName(truck.assigned_driver) !== sessionDriver) {
					return res.status(403).json({ error: "Forbidden" });
				}
			}
		}
		if (!doc.file_url) return res.status(404).json({ error: "File missing" });
		const filePath = path.join(DATA_DIR, doc.file_url);
		if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File missing" });
		// Shared rule (see setUploadServeHeaders): nosniff always, inline for the
		// formats we deliberately render, attachment for everything else. This
		// route used to hand-roll an UNCONDITIONAL inline, so an admin-uploaded
		// .doc/.xls/.csv/.txt truck document stayed inline here while the same
		// bytes downloaded everywhere else. Not exploitable — nosniff plus those
		// Content-Types can't become HTML — but this is the widest audience in the
		// app (every assigned driver), and the product decision that matters is
		// "PDFs and images preview", which the shared rule keeps.
		setUploadServeHeaders(res, doc.file_name || filePath);
		res.sendFile(filePath);
	} catch (err) {
		console.error("Truck doc view error:", err.message);
		res.status(500).json({ error: err.message });
	}
});

// PUT /api/driver/status — Update load status
//
// ⚠️ `requireRole`, NOT `requireAuth` — an INVESTOR could reach this route.
// `requireAuth` only asserts that a session exists, and the ownership check
// below is gated on `role === "Driver"`, so every other role skipped it: Super
// Admin and Dispatcher legitimately, and **Investor** by omission. There are 3
// Investor accounts on production. Every other Job Tracking surface is properly
// scoped (`GET /api/data`, `/api/dashboard`, `/api/load/:loadId` are all
// requireRole("Super Admin","Dispatcher")); this route was the hole.
//
// It mattered before this PR because an Investor could WRITE a status to an
// arbitrary row. It matters differently now: the load binding below answers
// "which row is load X on?" precisely (`ROW_LOAD_MISMATCH` names the row), so
// leaving the route open would have converted a blind write into an accurate
// row-location oracle for any load id an investor can already see on their own
// portal. Narrowing the write while widening the read is the wrong trade — so
// the role gate closes both at once.
//
// No client changes: both callers are Driver or admin surfaces
// (client/src/stores/driver.js, client/src/stores/dashboard.js).
// Mounted BEFORE driverWriteLimiter, matching the
// convention on the fuel-events/fuel-gallons routes, so an unauthorized caller
// cannot spend the rate-limit budget on 403s.
app.put("/api/driver/status", requireRole("Super Admin", "Dispatcher", "Driver"), driverWriteLimiter, async (req, res) => {
	try {
		// `rowData` is deliberately NOT destructured any more — see the load-binding
		// block below. Clients still send it and it is simply ignored, so no client
		// needs a change.
		let { rowIndex: rawRowIndex, newStatus } = req.body;
		// A Dispatcher's key reads as the stored ID; every reply names it as shown
		// (WITHHELD LOAD KEYS).
		const loadId = loadIdFor(req, req.body.loadId);
		const idText = loadIdShownFor(req, loadId);
		const driverName = resolveDriverActor(req, res, req.body.driverName);
		if (driverName === null) return;
		// ⚠️ ROW 1 IS THE HEADER ROW. This route had NO rowIndex validation of any
		// kind — which is why it survived PR #222's sweep for `if (!rowIndex)`,
		// the shape its three siblings carried. The old row re-resolution was
		// gated on `if (rowData && …)` and rowData is OPTIONAL, so `{rowIndex: 1}`
		// with no rowData skipped re-resolution entirely and wrote the Job Tracking
		// HEADER row. Every column in this app is resolved by matching header text,
		// so that one request re-points the dashboard, the driver app,
		// /api/financials, /api/investor, the payout ledger and invoicing at once —
		// silently, with no data row touched and no period guard fired, because no
		// data row WAS touched. Driver-reachable: this is the lowest-privilege
		// write surface in the app. Same helper, status code and body as the
		// siblings, so the four cannot answer differently.
		//
		// ⚠️ `const`, NOT `let` — and that is load-bearing, not tidiness. The whole
		// defect this route carried was that `rowIndex` meant one thing on the way in
		// and another by the time the write happened, because the re-resolution below
		// reassigned it. Nothing reassigns it now, so "the row the caller named is the
		// row that gets written" is true BY CONSTRUCTION rather than by inspection,
		// and the load binding below is what decides whether that row is allowed.
		const rowIndex = resolveSheetDataRow(res, rawRowIndex);
		if (rowIndex === null) return; // 400 already sent

		// ⚠️ `newStatus` WAS UNCONSTRAINED FREE TEXT, on the one status-writing route
		// a **Driver** can reach. PR #223 constrained the admin-only override route and
		// PR #230 closed the locked-month half here, but an OPEN month was unchanged:
		// a driver could write any string at all into the column excludeDroppedLoads()
		// and every completedStatuses branch read — including "Cancelled", which drops
		// the load out of revenue, driver pay and every KPI with none of the reason,
		// notification or `cancel_load` audit that POST /api/dispatch/cancel demands.
		// See STATUS_OVERRIDE_ALLOWED above for why the two routes share one list.
		//
		// Placed AFTER the row guard and BEFORE the ownership check on purpose: it is
		// request validation, not an authorization decision, so it reveals nothing
		// about the load and must not cost an ownership lookup or a full sheet read.
		if (!newStatus || typeof newStatus !== "string") {
			return res.status(400).json({ error: "newStatus is required" });
		}
		// ⚠️ CAP THE LENGTH BEFORE trimming, lower-casing, or echoing it back. The
		// body limit is 50mb and body-parser inflates by default, so a ~50 KB gzip
		// payload expands to a 50 MB string; the INVALID_STATUS branch below echoes
		// the value into the response and this route is Driver-reachable at
		// driverWriteLimiter's 60/min. Refusing early keeps a bad request O(1) instead
		// of several copies of a very large string. 64 clears the longest member of
		// the list ("Heading to Shipper", 18) many times over. Deliberately does NOT
		// echo the value — there is nothing useful to show a caller who sent 50 MB.
		if (newStatus.length > 64) {
			return res.status(400).json({
				error: `That is not a status this route can set. Allowed: ${STATUS_OVERRIDE_ALLOWED.join(", ")}.`,
				code: "INVALID_STATUS",
				allowed: STATUS_OVERRIDE_ALLOWED,
			});
		}
		const canonicalStatus = STATUS_OVERRIDE_ALLOWED.find((s) => s.toLowerCase() === newStatus.trim().toLowerCase());
		if (!canonicalStatus) {
			const cancelling = CANCELED_STATUS_RE.test(newStatus.trim());
			// A cancel attempt lands in the audit trail; an ordinary typo does not —
			// same split as PR #223. This one is a privilege-boundary event (cancel is
			// Super-Admin-only and a Driver can reach this route), so it is worth a
			// trace, while auditing every malformed string would bury that signal.
			// Reuses this route's own `status_update_blocked` action, so a period
			// refusal and a vocabulary refusal read from one place.
			//
			// ⚠️ Two things about this row. (a) `loadId` is caller-supplied and
			// logAudit stores it unbounded, so it is capped here — see the 64-char
			// note above for why a Driver-reachable route cannot trust a body string's
			// length. (b) It is written BEFORE the ownership check below, so a
			// `status_update_blocked` row naming load X is NOT evidence the actor
			// could reach X. That ordering is deliberate (validation is not
			// authorization, and the 400 is byte-identical either way, so it leaks
			// nothing) — but do not read the trail as an access record.
			if (cancelling) {
				// Coalesced like every other refusal on this route — see
				// logAuditRefusal(). A Driver can reach this 60x a minute, and the
				// suppressed count preserves the burst, which is the signal here.
				logAuditRefusal(
					req, "status_update_blocked", "load", String(loadId || "").slice(0, 100),
					`Blocked status write "${newStatus.trim()}" [CANCEL_NOT_A_STATUS_UPDATE] — ${JSON.stringify({ code: "CANCEL_NOT_A_STATUS_UPDATE", periods: [] })}`,
					"CANCEL_NOT_A_STATUS_UPDATE"
				);
			}
			return res.status(400).json({
				error: cancelling
					? "Cancelling a load is not a status update. Use POST /api/dispatch/cancel (Super Admin), which records the reason, notifies the driver and audits the cancellation — a cancelled load drops out of revenue and every KPI, so it must not be set silently."
					: `'${newStatus}' is not a status this route can set. Allowed: ${STATUS_OVERRIDE_ALLOWED.join(", ")}.`,
				// Twin of PR #223's CANCEL_NOT_AN_OVERRIDE: same policy, named for the
				// route the operator actually called, since this one is not an override.
				code: cancelling ? "CANCEL_NOT_A_STATUS_UPDATE" : "INVALID_STATUS",
				allowed: STATUS_OVERRIDE_ALLOWED,
			});
		}
		// Everything downstream — the one-active-job 409, the POD gate, the period
		// guard, the sheet write, the socket event, the dispatch feed, the audit line
		// and load_status_history — must see the CANONICAL spelling, never the raw
		// request string. Reassigning the destructured binding (already `let`, like
		// `rowIndex` below) is what makes that true by construction: it leaves no site
		// that could still read the caller's version, which a separate variable would.
		newStatus = canonicalStatus;

		// SECURITY: drivers can only update loads assigned to them.
		// Admin/Dispatcher use the /api/loads/:loadId/status-override flow,
		// which has its own audit/reason gate, so this guard is Driver-only.
		if (req.session.user.role === "Driver") {
			const owned = await loadBelongsToDriver(loadId, driverName);
			if (sentIfLoadOwnershipUnverified(res, owned)) return;
			if (!owned) return res.status(403).json({ error: "This load is not assigned to you" });
		}
		const sheets = await getSheets();

		// Headers + EVERY data row in one round trip. This route always read the
		// whole tab; routing it through the shared helper means the binding below,
		// the one-active-job scan and the period guard all judge one snapshot, and
		// costs no extra Sheets call (the 300/min quota counts requests, not bytes).
		const snapshot = await readJobTrackingSnapshot(sheets, rowIndex);
		if (!snapshot) {
			// The sheet could not be read, so the row cannot be confirmed to hold this
			// load. Refusing is the only answer that is not a guess, and unlike a
			// period refusal, retrying costs nothing once the read works.
			return sendLoadBindRefusal(
				req, res,
				{
					http: 503,
					code: "SHEET_UNREADABLE",
					error: "Job Tracking could not be read, so the server cannot confirm that this row holds the load you are updating. Nothing was changed. Try again in a moment.",
				},
				"status_update_blocked", loadId, `setting row ${rowIndex} to "${newStatus}"`
			);
		}
		const headers = snapshot.headers;
		const dataRows = snapshot.rows;

		// ⚠️ LOAD BINDING — REPLACES A THREE-STEP `rowMatchesData` RE-RESOLUTION THAT
		// WAS NOT A BINDING AT ALL. PR #248 fixed the four sibling routes and reported
		// this one; it is the LIVE hole, because the POD gate, the audit line, the
		// socket, the dispatch feed and load_status_history all key on the CLAIMED
		// `loadId` while the sheet write went to the caller's `rowIndex` — so a Driver
		// holding a genuine POD for their own load could stamp "Delivered" + a
		// Completion Date onto an ARBITRARY row, including another driver's live load
		// and including a completed one in a closed month.
		//
		// The old code failed on three independent counts, and all three are gone:
		//   1. `rowData` WAS OPTIONAL and the whole re-resolution was gated on it
		//      (`if (rowData && !rowMatchesData(...))`). Omit it and nothing was
		//      re-resolved or compared — the write simply went to `rowIndex`. Not
		//      hypothetical: the legacy public/driver.html (since removed) posted
		//      `values`, NOT `rowData`, so that client always took the ungated path.
		//   2. EVEN SUPPLIED IT WAS NOT A LOAD-ID CHECK. It compared only NON-EMPTY
		//      expected values, so `{}` matched every row, and it need not contain the
		//      Load ID column at all. `rowData` is caller-supplied, so this bound the
		//      write to the caller's own assertion rather than to evidence about the
		//      load — the thing a guard must never do.
		//   3. ITS FALLBACK SILENTLY RETARGETED to the LAST row carrying the id,
		//      last-match-wins across the 87 duplicated ids on this sheet — the guess
		//      #223 refused. So `rowIndex` was advisory in one branch and authoritative
		//      in the other: two trust models in one handler.
		//
		// `rowMatchesData` does NOT survive in any form, and that is deliberate rather
		// than incidental. Once the binding has proved that `rowIndex` holds `loadId`,
		// a rowData comparison could only ever move the write AWAY from a correctly
		// bound row — and it would do so routinely, because rowData carries the status
		// the client last saw and geofence auto-advance (live since 2026-08-05) rewrites
		// that server-side behind the client's back. Keeping it would re-introduce the
		// retarget under a guard built to stop retargeting.
		//
		// `rowData` is still ACCEPTED in the body and ignored, so no client needs a
		// change; it is simply no longer consulted.
		{
			const unbound = resolveLoadBinding(headers, dataRows, rowIndex, loadId, loadIdBindingOpts(req, loadId, {
				// ⚠️ See the rung-4 ⚠️ in resolveLoadBinding(): measured on the
				// production sheet, a blanket AMBIGUOUS_LOAD would have refused 4 real
				// driver taps on load 9900123 and stranded the driver mid-load. The
				// caller's row must still carry the caller's own load id.
				callerRowWinsAmongDuplicates: true,
			}));
			if (unbound) {
				return sendLoadBindRefusal(
					req, res, unbound, "status_update_blocked", loadId,
					`setting row ${rowIndex} to "${newStatus}"`
				);
			}
		}

		const statusIdx = headers.findIndex((h) => /status/i.test(h));
		const dateIdx = headers.findIndex((h) => /status.*update.*date|update.*date/i.test(h));

		if (statusIdx === -1) {
			return res.status(400).json({ error: "Status column not found in sheet" });
		}

		// A cancelled row is not a driver's to move — on the BOUND row, before the
		// POD gate and every write. See sentIfDriverWriteOnCancelledRow().
		if (sentIfDriverWriteOnCancelledRow(req, res, headers, dataRows[rowIndex - 2], "status_update_blocked", loadId)) return;
		// ...and the bound copy must name this driver — see sentIfDriverWriteOnOthersRow().
		if (sentIfDriverWriteOnOthersRow(req, res, headers, dataRows[rowIndex - 2], driverName, "status_update_blocked", loadId)) return;

		// Enforce one active job at a time: block transition to "At Shipper" if another load is active
		//
		// ⚠️ "ANOTHER JOB" IS ANOTHER LOAD ID, NOT ANOTHER ROW. This scan used to
		// exclude only the caller's own row index, which silently assumed one row per
		// load — and `dataRows` comes from readJobTrackingSnapshot(), the RAW whole-tab
		// read, so deduplicateLoads() has NOT run and duplicates are present by
		// construction (87 of 288 distinct load ids sit on 2+ rows). A second live row
		// for the caller's OWN load, same driver, active status therefore read as "you
		// already have an active job" and 409'd the driver off their own load, with the
		// only remedy — delete the stale row — being Super-Admin-only. That is the
		// shape of guard #211 warns gets switched off, at which point it protects
		// nothing.
		//
		// The policy is not invented here: it is the SAME one resolveLoadBinding() was
		// given ten lines above via the callerRowWinsAmongDuplicates opt-in (spelled
		// out there, and deliberately not repeated verbatim here — the family-coherence
		// check in scripts/test-driver-status-row-binding.js counts that literal across
		// the whole file to prove exactly one route opts in, and a prose copy would
		// defeat it, which is the same trap its own "COMMENTS STRIPPED FIRST" note
		// describes), and for the same measured reason (load 9900123: row 383 live,
		// row 388 a cancelled "#9900123" copy). Having the binding accept a
		// duplicated id and then having the very next guard refuse the caller
		// BECAUSE it is duplicated is the two halves of one route disagreeing about
		// what a load is.
		//
		// Skipping on the id is strictly NARROWER than "skip everything for this
		// driver": a genuine second load still 409s, because its id differs. It cannot
		// be widened by a blank cell either — `callerLoadKey` is guaranteed non-empty
		// (resolveLoadBinding's rung 1 already refused a blank id), and it is tested
		// explicitly so the skip is provably inert if that ever stops being true, since
		// otherwise every id-less row would be skipped. `loadIdIdx` is likewise
		// guaranteed >= 0 by the binding's rung 2; the check is defence in depth.
		// The row-index test is kept as well — it costs nothing and is the only cover
		// if a future edit moves this scan above the binding.
		if (/^at shipper$/i.test(newStatus)) {
			const driverCol = headers.findIndex((h) => /driver/i.test(h));
			if (driverCol !== -1) {
				const activeRe = /^(heading to shipper|at shipper|loading|in transit|at receiver)$/i;
				const driverNameNorm = normalizeDriverName(driverName);
				// normLoadKey(), not a raw compare: Job Tracking stores both "990100020"
				// and "#990100020", so a raw compare would fail to recognise the caller's
				// own duplicate exactly when it is spelled the other way — which is the
				// commonest way a duplicate arises. Same normaliser the binding uses.
				const loadIdIdx = headers.findIndex((h) => /load.?id|job.?id/i.test(h));
				const callerLoadKey = normLoadKey(loadId);
				const hasActive = dataRows.some((row, i) => {
					const rIdx = i + 2;
					if (rIdx === rowIndex) return false;
					if (callerLoadKey && loadIdIdx !== -1
						&& normLoadKey((row || [])[loadIdIdx]) === callerLoadKey) return false;
					const drv = normalizeDriverName(row[driverCol]);
					const sts = (row[statusIdx] || "").trim();
					return drv === driverNameNorm && activeRe.test(sts);
				});
				if (hasActive) {
					return res.status(409).json({
						code: "ACTIVE_JOB_CONFLICT",
						error: "You already have an active job. Complete it before starting another.",
					});
				}
			}
		}

		// POD gate: require at least one POD document before allowing a delivered/completed transition.
		// CEO requirement (2026-05-05): drivers and dispatchers cannot mark Delivered without proof.
		// Backend enforcement covers the dispatcher dropdown bypass that the client-side gate misses.
		// `deleted_at IS NULL` is load-bearing: without it a soft-deleted POD would
		// still satisfy the gate, and the load could reach Delivered with no
		// attachable proof — exactly the state DELETE /api/documents/:id refuses to create.
		if (/^(delivered|completed|pod received)$/i.test((newStatus || "").trim())) {
			const podRow = db
				.prepare("SELECT COUNT(*) AS n FROM documents WHERE load_id = ? AND UPPER(type) = 'POD' AND deleted_at IS NULL")
				.get(loadId || "");
			if (!podRow || podRow.n === 0) {
				return res.status(409).json({
					code: "POD_REQUIRED",
					error: "Upload a Proof of Delivery (POD) before marking this load as Delivered.",
				});
			}
		}

		// Read verified row to get old status for logging
		const currentRow = dataRows[rowIndex - 2] || [];
		const oldStatus = currentRow[statusIdx] || "";

		// Build batch update for status column + date column
		const now = new Date();
		// Business wall-clock (APP_TIMEZONE), NOT server-local: this box runs UTC,
		// so the old getter-based build stamped evening deliveries with tomorrow's date.
		// See appStamp() — the date part here decides revenue month,
		// invoice week, and driver-pay day.
		const dateTime = appStamp(now);

		// PERIOD GUARD — on the FINAL resolved row, after the re-resolution above,
		// so it judges the row that actually gets written and not the one the
		// caller claimed. This is the last unguarded path to a completed status:
		// PUT /api/loads/:loadId/status-override got the same treatment in PR #223
		// and is admin-only, so without this a Driver could book a load into a
		// settled month by the route built for them. Mid-trip statuses (At
		// Shipper, In Transit, At Receiver) move $0 and stay unblocked in any
		// month; crossing the completed boundary in either direction does not.
		{
			const before = sheetRowToObject(headers, currentRow);
			const edits = {};
			if (headers[statusIdx]) edits[headers[statusIdx]] = newStatus;
			// The dates this route stamps are part of the AFTER state — inert on
			// production's header order, but see dispatchWriteBlocker() test 2.
			if (dateIdx !== -1 && headers[dateIdx]) edits[headers[dateIdx]] = dateTime;
			if (/^(delivered|completed|pod received)$/i.test(newStatus)) {
				const cIdx = headers.findIndex((h) => /completion.*date/i.test(h));
				if (cIdx !== -1 && headers[cIdx]) edits[headers[cIdx]] = dateTime;
			}
			const blocked = dispatchWriteBlocker(headers, before, edits, tripDayLockCover(headers));
			if (blocked) {
				return sendDispatchRefusal(
					req, res, blocked, "status_update_blocked", loadId,
					`Setting load ${idText || "(unknown)"} to "${newStatus}"`
				);
			}
		}

		const updateData = [
			{ range: `Job Tracking!${colLetter(statusIdx)}${rowIndex}`, values: [[newStatus]] },
		];
		if (dateIdx !== -1) {
			updateData.push({ range: `Job Tracking!${colLetter(dateIdx)}${rowIndex}`, values: [[dateTime]] });
		}
		// Write Completion Date when status is a completed status
		if (/^(delivered|completed|pod received)$/i.test(newStatus)) {
			const compDateIdx = headers.findIndex((h) => /completion.*date/i.test(h));
			if (compDateIdx !== -1) {
				updateData.push({ range: `Job Tracking!${colLetter(compDateIdx)}${rowIndex}`, values: [[dateTime]] });
			}
		}

		// A driver's own Delivered starts the load's invoice (lib/auto-invoice-job.js), and a
		// factored load's Triumph submission (lib/triumph-job.js). With the office switch on, an
		// office user's Delivered starts the invoice too.
		const invoiceStart = autoInvoiceDriverStart(req, {
			loadId,
			oldStatus,
			newStatus,
			route: "Status dropdown",
			readBack: () => readJobTrackingSnapshot(sheets, rowIndex).then((reread) => (reread ? reread.row[statusIdx] || "" : null)),
		});
		const triumphStart = triumphDriverStart(req, { loadId, oldStatus, newStatus });

		await sheets.spreadsheets.values.batchUpdate({
			spreadsheetId: SPREADSHEET_ID,
			requestBody: {
				valueInputOption: "USER_ENTERED",
				data: updateData,
			},
		}).catch(invoiceStart.writeFailed);

		// A factored load goes in line for Triumph once its Delivered is on the sheet. It never
		// throws, and its run starts after this route has answered.
		triumphStart.written();

		// Notify dispatch in real-time
		jtCacheInvalidate();
		invoiceStart.written();
		emitLoadEventToDispatch("status-updated", { loadId, driverName, newStatus });
		insertDispatchNotification.run(
			'status-updated',
			`${driverName}: ${newStatus}`,
			`Load ${loadId}`,
			JSON.stringify({ loadId, driverName, newStatus })
		);
		emitDispatchNotice({
			type: 'status-updated',
			title: `${driverName}: ${newStatus}`,
			body: `Load ${loadId}`,
		});

		logAudit(req, 'update_status', 'load', loadId, `Status changed to "${newStatus}" for load ${loadId} (driver: ${driverName})`);
		recordStatusChange({ loadId, oldStatus, newStatus, source: 'manual', actor: driverName, actorRole: req.session?.user?.role,
			...arrivalRecorder.positionFacts({ enabled: ARRIVAL_PICKUP_RECORDER_ENABLED, newStatus, loadId, headers, row: currentRow, readers: arrivalRecorderReaders }) });
		res.json({ success: true });
	} catch (error) {
		console.error("Error updating driver status:", error.message);
		res.status(500).json({ error: error.message });
	}
});

// POST /api/location — Retired. Phone GPS was superseded by Routemate ELD
// (see lib/routemate-client.js + routemateSyncTelemetry). Route kept so cached
// driver clients on old phones receive a clear 410 instead of 404.
app.post("/api/location", requireAuth, locationLimiter, (req, res) => {
	res.status(410).json({
		error: "Phone GPS is discontinued. Location is now sourced from Routemate ELD.",
	});
});
};
