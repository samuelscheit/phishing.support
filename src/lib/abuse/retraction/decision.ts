import { z } from "zod";

import type { SubmissionVerdictOverride } from "../../db/schema";
import { OperatorActionError } from "../approval/operator_error";
import type { AbuseEvent } from "../schema";
import { REPORT_RETRACTED_EVENT } from "./events";

/** The correction belongs to the report even when its case has other findings that stand. */
const decision = z.object({
	site: z.string().min(1),
	sites: z.array(z.string()).nullable(),
	blocked: z.array(z.string()),
	ownership: z.enum(["verified", "unverified"]),
	at: z.string().min(1),
});

export type CorrectionDecision = z.infer<typeof decision>;

const recorded = z.object({ reason: z.string().min(1), correction: decision });

export function readCorrection(data: unknown) {
	const entry = recorded.safeParse(data);
	return entry.success ? { ...entry.data.correction, reason: entry.data.reason } : undefined;
}

export function recordedCorrection(events: readonly Pick<AbuseEvent, "eventType" | "data">[]) {
	const entry = events.find((event) => event.eventType === REPORT_RETRACTED_EVENT);
	if (!entry) return undefined;
	const correction = readCorrection(entry.data);
	if (!correction) throw new OperatorActionError("The original correction is incomplete. Verify its scope and ownership before contacting a provider.");
	return correction;
}

export function correctionVerdict(reason: string, ownership: CorrectionDecision["ownership"], at: string): SubmissionVerdictOverride {
	return { verdict: ownership === "verified" ? "benign" : "insufficient_evidence", ownership, reason, at };
}
