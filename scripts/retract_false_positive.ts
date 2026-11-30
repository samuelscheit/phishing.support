/**
 * Retract a case as a false positive (`retractSubmission`): the case shows the
 * operator's verdict, its unsent reports are canceled, every provider its
 * report reached is told to take no action, and its campaigns are regrouped.
 * Running it again retries what failed; `--dry-run` sends and writes nothing
 * and prints what it would do, with each message.
 *
 * Run inside the app container:
 *   docker exec -i -w /app <container> bun scripts/retract_false_positive.ts <submissionId> --reason "<whose site it is and how you know>" [--dry-run]
 */
import { parseArgs } from "node:util";

import { retractSubmission } from "../src/lib/abuse/retraction/retract";

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), options: { reason: { type: "string" }, "dry-run": { type: "boolean" } }, allowPositionals: true });
const [id] = positionals;
if (!id || !/^\d{1,20}$/.test(id) || !values.reason) {
	console.error('Usage: bun scripts/retract_false_positive.ts <submissionId> --reason "<reason>" [--dry-run]');
	process.exit(2);
}
const outcome = await retractSubmission({ submissionId: BigInt(id), reason: values.reason, dryRun: values["dry-run"] === true });
console.log(JSON.stringify(outcome, null, 2));
if (outcome.routes.some((route) => route.action === "failed" || route.action === "in_flight")) process.exitCode = 1;
