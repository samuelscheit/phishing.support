/**
 * Retract a case as a false positive (`retractSubmission`): the case shows the
 * operator's verdict, its unsent reports are canceled, every provider its
 * report reached is told to take no action, and its campaigns are regrouped.
 * Running it again retries what failed; `--dry-run` sends and writes nothing
 * and prints what it would do, with each message. Each `--site <group>`
 * retracts only what the case reported about that site group, while its
 * other findings stand. A retry without --site keeps the previous scope.
 * Use --whole-case to extend a previous site withdrawal to the remaining
 * reports. The first site is the site the messages name. Each
 * `--block <group>`, one of the sites, is also blocked from being reported
 * again: the brand's own site, not a service it uses. Give it on the first
 * run: the block is written by the run that first withdraws something. A
 * whole case's retraction blocks the sites it reported, unless
 * `--not-legitimate` says they are not the brand's own (a page posing as a
 * brand that collects nothing): then nothing is blocked, and the notices
 * say only why the report was wrong.
 *
 * Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/retract_false_positive.ts <submissionId> --reason "<whose site it is and how you know>" [--site <group> ... | --whole-case] [--block <group>]... [--not-legitimate] [--dry-run]
 */
import { parseArgs } from "node:util";

import { retractSubmission } from "../src/lib/abuse/retraction/retract";

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), options: {
	reason: { type: "string" }, site: { type: "string", multiple: true }, block: { type: "string", multiple: true },
	"whole-case": { type: "boolean" }, "not-legitimate": { type: "boolean" }, "dry-run": { type: "boolean" },
}, allowPositionals: true });
const [id] = positionals;
if (!id || !/^\d{1,20}$/.test(id) || !values.reason) {
	console.error('Usage: bun scripts/retract_false_positive.ts <submissionId> --reason "<reason>" [--site <group> ... | --whole-case] [--block <group>]... [--not-legitimate] [--dry-run]');
	process.exit(2);
}
const outcome = await retractSubmission({
	submissionId: BigInt(id), reason: values.reason, dryRun: values["dry-run"], sites: values.site,
	wholeCase: values["whole-case"], block: values.block, notLegitimate: values["not-legitimate"],
});
console.log(JSON.stringify(outcome, null, 2));
if (outcome.routes.some((route) => route.action === "failed" || route.action === "in_flight")) process.exitCode = 1;
