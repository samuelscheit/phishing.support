/**
 * Store `action_taken` on provider messages stored before that
 * classification existed: notifications, API mails and review-state records
 * whose provider's own rules (`decisionOf`, `reviewVerdicts`) now read an
 * action in them (NameSilo's ClientHold, Netcraft's "classified as
 * malicious", Cloudflare's "we have restricted access", GoDaddy's
 * `actioned`). Only a message stored as a receipt or unclassified changes;
 * its disposition stays. Idempotent: a second run changes nothing.
 *
 * Run inside the app container:
 *   docker exec -w /app <container> bun scripts/reclassify_provider_actions.ts [--dry-run]
 */
import { parseArgs } from "node:util";
import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "../src/lib/db";
import { abuseMailMessages, abuseProviderRoutes } from "../src/lib/abuse/schema";
import { providerVerdict } from "../src/lib/abuse/providers/message_decision";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { "dry-run": { type: "boolean" } } });
const db = await getDb();
const candidates = db
	.select({ id: abuseMailMessages.id, classification: abuseMailMessages.classification, direction: abuseMailMessages.direction, correlationKey: abuseMailMessages.correlationKey, subject: abuseMailMessages.subject, textBody: abuseMailMessages.textBody, providerRegistryKey: abuseProviderRoutes.providerRegistryKey })
	.from(abuseMailMessages)
	.innerJoin(abuseProviderRoutes, eq(abuseProviderRoutes.id, abuseMailMessages.routeId))
	.where(and(eq(abuseMailMessages.direction, "inbound"), inArray(abuseMailMessages.kind, ["notification", "provider_api"])))
	.all();

const changed = new Map<string, number>();
for (const message of candidates) {
	if (message.classification !== null && message.classification !== "acknowledged") continue;
	if (!message.providerRegistryKey || providerVerdict({ providerRegistryKey: message.providerRegistryKey }, message) !== "action_taken") continue;
	if (!values["dry-run"]) db.update(abuseMailMessages).set({ classification: "action_taken" }).where(eq(abuseMailMessages.id, message.id)).run();
	const key = `${message.providerRegistryKey} ${message.classification ?? "null"} -> action_taken`;
	changed.set(key, (changed.get(key) ?? 0) + 1);
}
console.log(JSON.stringify({ dryRun: Boolean(values["dry-run"]), examined: candidates.length, changed: Object.fromEntries(changed) }));
