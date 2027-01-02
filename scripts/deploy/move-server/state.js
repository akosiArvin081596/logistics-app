#!/usr/bin/env node
// Says whether LogisX is stopped on this server, and whether "pm2 save" would
// change anything for the other programs in pm2's list. Changes nothing.
//
//   node state.js --app=<production|staging> --account=<name>
"use strict";

const c = require("./common.js");

c.run(async (use) => {
	const o = c.options([]);
	const ctx = c.context(o);
	c.checkAccount(o, ctx);
	use(ctx);
	const { runs, reasons, lists } = await c.look(ctx);
	c.say(`${ctx.name}: ${runs ? "RUNNING" : reasons.length ? "stopped now, but not for good" : "STOPPED"}`);
	for (const r of reasons) c.say(`  - ${r}`);
	const others = c.otherDifferences(ctx, lists);
	c.say(others.length ? `pm2's saved list differs for ${others.length} other programs. Don't save yet:` : "pm2's saved list matches for every other program");
	for (const d of others) c.say(`  - ${d}`);
});
