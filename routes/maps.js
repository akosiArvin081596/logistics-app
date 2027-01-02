// Maps routes: driving routes, geocoding, weather, maps key usage.
// Mounted by server.js above the SPA catch-all; the parameters are server.js's own functions and
// consts, passed in ROUTE_CONTEXT. No strict-mode directive: the code keeps server.js's sloppy mode.
module.exports = function mount({ ADDRESS_MAX_CHARS, BROKER_CONTACT_VALUE_REDACTION_ENABLED, GOOGLE_MAPS_API_KEY, GOOGLE_MAPS_BROWSER_KEY_IS_DISTINCT, MAPS_DYNAMIC_LOAD_USD_PER_1K, MAPS_KEY_HANDOUT_PREFIX, REPLICA, SPREADSHEET_ID, app, appDay, boundAddressForStorage, brokerContact, db, fetch, geocodeAddress, geocodeLimiter, geolib, getRoute, getSheets, loadBelongsToDriver, loadIdFor, requireAuth, requireRole, routeLimiter, sentIfLoadOwnershipUnverified, upsertLoadCoordsStmt }) {
// GET /api/route — Lightweight rerouting: get driving route between two points.
// ?alternatives=true requests up to 3 alternatives with traffic-aware ETAs,
// per-route fuel + toll estimates, traffic congestion segments, and turn-by-turn
// steps. Used by the driver's smart route guidance UI. Existing callers
// (admin tracking map, public customer tracker) omit the flag and receive the
// lean single-route payload unchanged.
app.get("/api/route", requireRole("Super Admin", "Dispatcher", "Driver"), routeLimiter, async (req, res) => {
	res.set('Cache-Control', 'private, max-age=300');
	try {
		const { fromLat, fromLng, toLat, toLng } = req.query;
		if (!fromLat || !fromLng || !toLat || !toLng) {
			return res.status(400).json({ error: "fromLat, fromLng, toLat, toLng required" });
		}
		const from = { latitude: parseFloat(fromLat), longitude: parseFloat(fromLng) };
		const to = { latitude: parseFloat(toLat), longitude: parseFloat(toLng) };
		const alternatives = req.query.alternatives === "true";
		const route = await getRoute(from, to, { alternatives });
		if (!route) {
			// Return empty route instead of 500 (e.g. cross-ocean routes OSRM can't compute)
			const distMiles = Math.round(geolib.getDistance(from, to) / 160.934) / 10;
			if (alternatives) {
				return res.json({ routes: [], recommendedIdx: 0, distanceMiles: distMiles, fallback: true });
			}
			return res.json({ route: null, distanceMiles: distMiles, etaMinutes: null, fallback: true });
		}
		if (alternatives) {
			// Translate internal shape (points / durationMin) → client shape
			// (route / etaMinutes) to match the rest of the API surface.
			return res.json({
				routes: route.routes.map(r => ({
					route: r.points,
					distanceMiles: r.distanceMiles,
					etaMinutes: r.durationMin,
					fuelLiters: r.fuelLiters,
					tollPriceUsd: r.tollPriceUsd,
					trafficSegments: r.trafficSegments,
					steps: r.steps,
				})),
				recommendedIdx: route.recommendedIdx,
			});
		}
		res.json({
			route: route.points,
			distanceMiles: route.distanceMiles,
			etaMinutes: route.durationMin,
		});
	} catch (error) {
		console.error("Error computing route:", error.message);
		res.status(500).json({ error: error.message });
	}
});

// GET /api/admin/maps-key-usage — Super Admin. Measured browser-side Maps
// volume, so the Google console bill has something to be compared against.
// ⚠️ Returns no key material of any kind — only whether the two keys differ.
app.get("/api/admin/maps-key-usage", requireRole("Super Admin"), (req, res) => {
	try {
		const rows = db.prepare(
			`SELECT key, value FROM server_state WHERE key LIKE ? ORDER BY key DESC LIMIT 30`,
		).all(MAPS_KEY_HANDOUT_PREFIX + "%");
		const days = rows.map((r) => ({
			day: r.key.slice(MAPS_KEY_HANDOUT_PREFIX.length),
			handouts: parseInt(r.value, 10) || 0,
		}));
		const today = appDay();
		const total = days.reduce((a, d) => a + d.handouts, 0);
		const perDay = days.length ? total / days.length : 0;
		res.json({
			today,
			todayHandouts: (days.find((d) => d.day === today) || {}).handouts || 0,
			days,
			avgHandoutsPerDay: Math.round(perDay * 10) / 10,
			// A proxy for billed Dynamic Maps loads — see the comment above.
			estimatedBrowserUsdPerDay: Math.round((perDay / 1000) * MAPS_DYNAMIC_LOAD_USD_PER_1K * 100) / 100,
			estimatedBrowserUsdPerMonth: Math.round((perDay * 30 / 1000) * MAPS_DYNAMIC_LOAD_USD_PER_1K * 100) / 100,
			assumedUsdPer1kLoads: MAPS_DYNAMIC_LOAD_USD_PER_1K,
			// ⚠️ false => the SERVER key is what every visitor receives, and it
			// therefore cannot carry a referrer restriction without breaking
			// every server-side Maps call.
			browserKeyDistinct: GOOGLE_MAPS_BROWSER_KEY_IS_DISTINCT,
			note: "Handouts are a PROXY for billed Dynamic Maps loads, not Google's own count. " +
				"The Cloud console is authoritative. This endpoint does not restrict or cap anything — " +
				"only a per-API quota cap in the console stops spend.",
		});
	} catch (e) {
		res.status(500).json({ error: "Failed to read maps key usage" });
	}
});

// GET /api/geocode — reverse geocode via Google Geocoding API
// ⚠️ NO requireAuth — /apply and /invest call this before a session exists. See above.
app.get("/api/geocode", geocodeLimiter, async (req, res) => {
	// ⚠️ Parsed as NUMBERS, not passed through. These were interpolated raw into the
	// outbound Google URL, so a value carrying `&` could append arbitrary query
	// parameters to a request made with our server key.
	//
	// ⚠️⚠️ THE EMPTINESS TEST IS EXPLICIT AND MUST STAY THAT WAY — `Number.isFinite`
	// CANNOT DO IT. **`Number("") === 0`**, and so does `Number("   ")`, `Number("\t")`
	// and `Number(null)`: the empty string coerces to ZERO, not NaN, so isFinite
	// ACCEPTS it. An earlier revision of this comment claimed the opposite ("rejects
	// the empty string") and the code behaved accordingly — `?lat=&lng=-99.5` silently
	// became lat 0 and returned the Plus Code for a point in the Atlantic, turning a
	// malformed request that the previous `if (!lat)` truthiness test had rejected for
	// free into a BILLED Geocoding call on a deliberately public route.
	// Emptiness must therefore be its own check on the RAW TEXT, ahead of the finite
	// one — never delegated to the coercion. isFinite is still doing real work beside
	// it: it rejects `NaN` ("abc"), `Infinity` and `-Infinity`, none of which the old
	// truthiness test caught. ⚠️ An ABSENT param was always fine (`Number(undefined)`
	// is NaN), so a "missing lat/lng -> 400" test passes either way; the bug needed the
	// parameter PRESENT AND EMPTY, which is how it survived review.
	// ⚠️ Test with `?lat=0&lng=0` before touching this. Zero is a LEGITIMATE coordinate
	// (Null Island is a real request), so the guard must reject the empty STRING while
	// admitting the number 0 — which is exactly why it tests the raw text, not the
	// parsed value. The old truthiness test passed `"0"` for the same reason: a
	// non-empty string is truthy regardless of what it coerces to.
	const latRaw = String(req.query.lat ?? "").trim();
	const lngRaw = String(req.query.lng ?? "").trim();
	if (!latRaw || !lngRaw) {
		return res.status(400).json({ error: "lat and lng required" });
	}
	const lat = Number(latRaw);
	const lng = Number(lngRaw);
	if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
		return res.status(400).json({ error: "lat and lng required" });
	}
	if (REPLICA) { REPLICA.off("Google geocoding"); return res.json({ status: "ERROR", results: [] }); }
	try {
		const resp = await fetch(
			`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${GOOGLE_MAPS_API_KEY}`
		);
		if (!resp.ok) return res.json({ status: "ERROR", results: [] });
		const data = await resp.json();
		if (data.status !== "OK" || !data.results || data.results.length === 0)
			return res.json({ status: "OK", results: [] });
		const r = data.results[0];
		const comp = r.address_components || [];
		res.json({
			status: "OK",
			results: [{
				formatted_address: r.formatted_address,
				address_components: [
					{ long_name: (comp.find(c => c.types.includes("locality")) || {}).long_name || "", types: ["locality"] },
					{ long_name: (comp.find(c => c.types.includes("sublocality")) || {}).long_name || "", types: ["sublocality"] },
					{ short_name: (comp.find(c => c.types.includes("administrative_area_level_1")) || {}).short_name || "", types: ["administrative_area_level_1"] },
					{ long_name: (comp.find(c => c.types.includes("postal_code")) || {}).long_name || "", types: ["postal_code"] },
				],
			}],
		});
	} catch {
		res.json({ status: "ERROR", results: [] });
	}
});

// GET /api/geocode/search — Forward geocode via Google Places API (New)
// ⚠️ NO requireAuth — LocationPickerModal's search box runs on /apply and /invest
// before a session exists. See the note on geocodeLimiter above.
app.get("/api/geocode/search", geocodeLimiter, async (req, res) => {
	const q = String(req.query.q ?? "").trim();
	// Bounded with the shared ADDRESS_MAX_CHARS rather than a fresh number: `q` is
	// interpolated into the outbound Places request, the same unbounded-string-into-a-
	// query-string shape closed in geocodeAddress(). Symmetric with the `< 3` floor
	// already here, and it degrades to the route's own empty-result contract rather
	// than erroring — nothing is stored, so there is no truncation to be lossy about.
	if (q.length < 3 || q.length > ADDRESS_MAX_CHARS) return res.json({ results: [] });
	if (REPLICA) { REPLICA.off("Google Places search"); return res.json({ results: [] }); }
	try {
		const resp = await fetch("https://places.googleapis.com/v1/places:searchText", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Goog-Api-Key": GOOGLE_MAPS_API_KEY,
				"X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location",
			},
			body: JSON.stringify({ textQuery: q }),   // already trimmed + bounded above
		});
		if (!resp.ok) return res.json({ results: [] });
		const data = await resp.json();
		const results = (data.places || []).map(p => ({
			lat: p.location?.latitude,
			lng: p.location?.longitude,
			displayName: p.formattedAddress || p.displayName?.text || "",
		}));
		res.json({ results });
	} catch {
		res.json({ results: [] });
	}
});

// GET /api/geocode/load/:loadId — get coordinates for a load (SQLite lookup, geocodes on-demand if missing)
app.get("/api/geocode/load/:loadId", requireAuth, async (req, res) => {
	try {
		// A Dispatcher's key reads as the stored ID (WITHHELD LOAD KEYS).
		const loadId = String(loadIdFor(req, decodeURIComponent(req.params.loadId))).trim().toLowerCase().replace(/^#/, "");
		// SECURITY: allow-list, not a deny-list for one role.
		//
		// This used to read `if (role === "Driver")`, which guarded the role
		// someone had thought about and silently waved through every other
		// authenticated role — including INVESTOR. And the payload below is not
		// just coordinates: it returns `pickupAddress` and `dropoffAddress`, i.e.
		// the shipper and receiver for any load id. That is the carrier's
		// customer list, and load ids are visible and enumerable. An investor
		// funds trucks; they are an outside party who happens to hold a login,
		// and there is no reading of the product where they need it.
		//
		// Written as an explicit allow-list so a role added later is denied by
		// default rather than inheriting access nobody decided to grant. No
		// investor surface calls this endpoint — the only callers are the three
		// dispatcher load tabs and the driver app.
		const geoRole = req.session.user.role;
		if (geoRole === "Driver") {
			const owned = await loadBelongsToDriver(req.params.loadId, req.session.user.driverName);
			if (sentIfLoadOwnershipUnverified(res, owned)) return;
			if (!owned) return res.status(403).json({ error: "This load is not assigned to you" });
		} else if (geoRole !== "Super Admin" && geoRole !== "Dispatcher") {
			return res.status(403).json({ error: "Forbidden" });
		}
		let row = db.prepare("SELECT * FROM load_coordinates WHERE load_id = ?").get(loadId);

		// On miss (or partial coverage): find addresses in the sheet, geocode, and cache
		const needsGeocode = !row || !row.origin_lat || !row.dest_lat;
		if (needsGeocode) {
			try {
				const sheets = await getSheets();
				const headerResp = await sheets.spreadsheets.values.get({
					spreadsheetId: SPREADSHEET_ID,
					range: "Job Tracking!1:1",
				});
				const headers = (headerResp.data.values || [[]])[0];
				const dataResp = await sheets.spreadsheets.values.get({
					spreadsheetId: SPREADSHEET_ID,
					range: "Job Tracking",
				});
				const rows = dataResp.data.values || [];
				const loadIdCol = headers.find((h) => /load.?id|job.?id/i.test(h));
				const pickupAddrCol = headers.find((h) => /pickup.*address|origin.*address|shipper.*address/i.test(h));
				const dropoffAddrCol = headers.find((h) => /drop.?off.*address|dest.*address|receiver.*address|delivery.*address/i.test(h));
				if (loadIdCol) {
					for (let i = 1; i < rows.length; i++) {
						const obj = {};
						headers.forEach((h, idx) => { obj[h] = rows[i][idx] || ""; });
						if ((obj[loadIdCol] || "").trim().toLowerCase() === loadId) {
							// CLAMP — sheet-sourced, and this route's whole job is to fill in a
							// missing geocode. A 400 on an over-long cell would leave the load
							// permanently un-geocoded (and so un-geofenced) with no way to fix it
							// from here. See boundAddressForStorage for the reject-vs-clamp split.
							const pickupAddr = pickupAddrCol ? boundAddressForStorage(obj[pickupAddrCol]).value : "";
							const dropoffAddr = dropoffAddrCol ? boundAddressForStorage(obj[dropoffAddrCol]).value : "";
							const [origin, dest] = await Promise.all([
								pickupAddr ? geocodeAddress(pickupAddr) : Promise.resolve(null),
								dropoffAddr ? geocodeAddress(dropoffAddr) : Promise.resolve(null),
							]);
							upsertLoadCoordsStmt
								.run(
									loadId,
									origin ? origin.lat : (row && row.origin_lat) || null,
									origin ? origin.lng : (row && row.origin_lng) || null,
									dest ? dest.lat : (row && row.dest_lat) || null,
									dest ? dest.lng : (row && row.dest_lng) || null,
									// Bound the FALLBACK too, not just the sheet value: this branch can
									// rewrite an existing row's address, so a legacy over-long value
									// would otherwise be re-persisted unchanged on every re-geocode.
									boundAddressForStorage(pickupAddr || (row && row.pickup_address) || "").value,
									boundAddressForStorage(dropoffAddr || (row && row.dropoff_address) || "").value,
								);
							row = db.prepare("SELECT * FROM load_coordinates WHERE load_id = ?").get(loadId);
							break;
						}
					}
				}
			} catch (err) {
				console.error("Lazy geocode failed for load", loadId, err.message);
			}
		}

		if (!row) return res.json({});
		const result = {};
		if (row.origin_lat) { result.originLat = row.origin_lat; result.originLng = row.origin_lng; }
		if (row.dest_lat) { result.destLat = row.dest_lat; result.destLng = row.dest_lng; }
		// The addresses as the load was created with them can carry a phone: every
		// role but Super Admin gets them with broker contact withheld (BROKER
		// CONTACT BY VALUE).
		const shownAddress = (a) => (geoRole !== "Super Admin" && BROKER_CONTACT_VALUE_REDACTION_ENABLED ? brokerContact.redactContactText(a).text : a);
		result.pickupAddress = shownAddress(row.pickup_address);
		result.dropoffAddress = shownAddress(row.dropoff_address);
		res.json(result);
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// GET /api/geocode/bulk — geocode all loads (Super Admin)
app.get("/api/geocode/bulk", requireRole("Super Admin"), async (req, res) => {
	try {
		const sheets = await getSheets();
		const resp = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: "Job Tracking" });
		const rows = (resp.data.values || []);
		if (rows.length < 2) return res.json({ geocoded: 0, skipped: 0 });
		const headers = rows[0];
		const loadIdIdx = headers.findIndex(h => /load.?id|job.?id/i.test(h));
		const pickupIdx = headers.findIndex(h => /pickup.*address/i.test(h));
		const dropoffIdx = headers.findIndex(h => /drop.?off.*address|dest.*address/i.test(h));
		const addresses = new Set();
		for (let i = 1; i < rows.length; i++) {
			if (loadIdIdx !== -1 && !(rows[i][loadIdIdx] || "").trim()) continue;
			if (pickupIdx !== -1) { const a = (rows[i][pickupIdx] || "").trim(); if (a) addresses.add(a); }
			if (dropoffIdx !== -1) { const a = (rows[i][dropoffIdx] || "").trim(); if (a) addresses.add(a); }
		}
		let geocoded = 0, skipped = 0;
		for (const addr of addresses) {
			const cached = db.prepare("SELECT id FROM geocode_cache WHERE address = ?").get(addr.trim().toLowerCase());
			if (cached) { skipped++; continue; }
			await geocodeAddress(addr);
			geocoded++;
			await new Promise(r => setTimeout(r, 50)); // rate limit
		}
		res.json({ geocoded, skipped, total: addresses.size });
	} catch (err) {
		res.status(500).json({ error: err.message });
	}
});

// GET /api/weather — current weather at coordinates proxy
app.get("/api/weather", requireAuth, async (req, res) => {
	const { lat, lng } = req.query;
	if (!lat || !lng) return res.status(400).json({ error: "lat and lng required" });
	if (REPLICA) { REPLICA.off("Google weather"); return res.json({ error: "unavailable" }); }
	try {
		const resp = await fetch(
			`https://weather.googleapis.com/v1/forecast:lookup?location.latitude=${lat}&location.longitude=${lng}&unitsSystem=IMPERIAL&key=${GOOGLE_MAPS_API_KEY}`
		);
		if (!resp.ok) return res.json({ error: "unavailable" });
		const data = await resp.json();
		const current = data.currentConditions;
		if (!current) return res.json({ error: "no data" });
		res.json({
			condition: current.weatherCondition?.description?.text || current.weatherCondition?.type || "",
			tempF: current.temperature?.value ?? null,
			feelsLikeF: current.feelsLikeTemperature?.value ?? null,
			humidity: current.relativeHumidity ?? null,
			windMph: current.wind?.speed?.value ?? null,
			uvIndex: current.uvIndex ?? null,
		});
	} catch {
		res.json({ error: "unavailable" });
	}
});
};
