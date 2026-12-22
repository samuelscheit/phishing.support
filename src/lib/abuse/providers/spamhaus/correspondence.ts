import type { ProviderCorrespondence, ProviderDecision, ProviderDecisionSource } from "../submission_contracts";
import { type FetchLike } from "../../../http/fetch";
import { findSpamhausListedSubmission, spamhausApiKey } from "./api";

const LISTED = /^listed: (.+)$/;
const NOT_LISTED = "not listed";
const PENDING = "pending";

/**
 * Spamhaus answers only through `submissions/list`: `listed` names the
 * datasets that list the submitted object (`["DBL"]`), `last_check` says it
 * was checked. The review state is `listed: DBL` once listed (final), `not
 * listed` once checked without a listing (Spamhaus checks again, so polling
 * goes on), and `pending` before the first check. A submission the list no
 * longer holds (older than its 30 days) reports no state; the worker's own
 * 30-day window ends the polling.
 */
export async function fetchSpamhausCorrespondence(
	context: { confirmationId: string; signal?: AbortSignal },
	dependencies: { fetch?: FetchLike; environment?: Readonly<Record<string, string | undefined>>; now?: () => number; cacheTtlMs?: number } = {},
): Promise<ProviderCorrespondence> {
	const apiKey = spamhausApiKey(dependencies.environment);
	if (!apiKey) throw new Error("Spamhaus submissions cannot be read: SPAMHAUS_SUBMISSION_API_KEY is not set.");
	const id = context.confirmationId.trim().toLowerCase();
	const entry = await findSpamhausListedSubmission((candidate) => candidate.id === id, {
		apiKey,
		...(context.signal ? { signal: context.signal } : {}),
		...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
		...(dependencies.now ? { now: dependencies.now } : {}),
		...(dependencies.cacheTtlMs !== undefined ? { cacheTtlMs: dependencies.cacheTtlMs } : {}),
	});
	if (!entry) return { messages: [] };
	if (entry.listed.length) return { messages: [], status: { state: `listed: ${entry.listed.join(", ")}` }, final: true };
	return { messages: [], status: { state: entry.lastCheck ? NOT_LISTED : PENDING } };
}

/** What a Spamhaus review state decides: a dataset listing blocks the object for every DBL/SBL user; a check without one found nothing to list. */
export function spamhausDecision({ state }: ProviderDecisionSource): ProviderDecision | undefined {
	const listed = state ? LISTED.exec(state) : null;
	if (listed) return { outcome: "action_taken", label: `Listed by Spamhaus (${listed[1]})` };
	if (state === NOT_LISTED) return { outcome: "no_threat", label: "Not listed by Spamhaus" };
	return undefined;
}
