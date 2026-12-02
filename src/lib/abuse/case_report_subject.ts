/**
 * What a report is about for its case: the reported site or email itself, or
 * a host its evidence led to: the host serving the payload its command
 * downloads, a data drop its form sends to, a redirector in front of it, or
 * the business of a deceptive funnel.
 */
export type ReportSubject = "site" | "email" | "payload_host" | "data_drop" | "redirector" | "doorway" | "funnel" | "linked";

const SUBJECT_BY_KEY_PREFIX: Readonly<Record<string, ReportSubject>> = {
	"payload-host": "payload_host",
	"data-drop": "data_drop",
	exfil: "data_drop",
	redirector: "redirector",
	doorway: "doorway",
	funnel: "funnel",
};

/** A case's own report has no idempotency key; a linked report's key starts with its kind. */
export function reportSubjectOf(idempotencyKey: string | null, target: string | undefined): ReportSubject {
	if (!idempotencyKey) return target === "phishing-email" ? "email" : "site";
	return SUBJECT_BY_KEY_PREFIX[idempotencyKey.slice(0, idempotencyKey.indexOf(":"))] ?? "linked";
}
