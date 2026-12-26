import { and, eq, gt, isNotNull, lte, ne } from "drizzle-orm";

import { getDb } from "../db";
import { submissions } from "../db/schema";
import { getCaseProtection } from "../submissions/details";
import { caseRetraction } from "../submissions/retraction";
import { getRetryableSubmission, SubmissionRetryError } from "../submissions/retry";
import { siteCorrections } from "../submissions/site_corrections";
import { MINUTE_MS } from "../util/date_time";
import { caseNotifications, caseSubscriptions as subscriptions, type CaseObservation } from "./schema";
import { enqueue } from "./subscriptions";

/** A case is read once per pass even if several people follow it. */
export async function dueSubscriptions(now: Date) {
	const db = await getDb();
	return db.select({
		id: subscriptions.id, submissionId: subscriptions.submissionId, nextCheckAt: subscriptions.nextCheckAt,
		status: submissions.status, kind: submissions.kind, updatedAt: submissions.updatedAt,
	}).from(subscriptions).innerJoin(submissions, eq(submissions.id, subscriptions.submissionId)).where(and(
		isNotNull(subscriptions.verifiedAt), gt(subscriptions.expiresAt, now), lte(subscriptions.nextCheckAt, now),
	)).orderBy(subscriptions.nextCheckAt, subscriptions.id).limit(50).all();
}

type Due = Awaited<ReturnType<typeof dueSubscriptions>>[number];

export type CurrentObservation = Pick<CaseObservation, "kind" | "confirmedAt"> & { siteCorrectionAt?: string };

export async function currentObservation({ submissionId, status, kind }: Due): Promise<CurrentObservation> {
	// Only invite public, optional context if the visitor can actually add it.
	// An abuse desk's instructions are for the operator and never forwarded.
	if (kind === "website" && status === "failed") {
		try {
			const { submission } = await getRetryableSubmission(submissionId, "website");
			const website = submission.data.kind === "website" && submission.data.website;
			if (website && website.unfinishedFlow && !website.autoRetry) return { kind: "evidence" };
		} catch (error) {
			if (!(error instanceof SubmissionRetryError)) throw error;
		}
	}
	if (status === "retracted") return { kind: "unverified" };
	const [result, corrections] = await Promise.all([
		getCaseProtection(submissionId),
		status === "reported" || status === "collected" ? siteCorrections(submissionId) : [],
	]);
	const siteCorrectionAt = corrections.at(-1)?.at;
	if (result?.confirmedRecurrenceAt) return { kind: "recurrence", confirmedAt: result.confirmedRecurrenceAt.toISOString(), siteCorrectionAt };
	if (result?.confirmedRemovalAt) return { kind: "removal", confirmedAt: result.confirmedRemovalAt.toISOString(), siteCorrectionAt };
	return { kind: "unverified", siteCorrectionAt };
}

/** Only the poll that still owns this observation may publish it and advance the cursor. */
export async function recordObservation(due: Due, latest: CurrentObservation | null, now: Date) {
	const db = await getDb();
	const nextCheckAt = new Date(now.getTime() + 5 * MINUTE_MS);
	const pending = and(eq(subscriptions.id, due.id), eq(subscriptions.nextCheckAt, due.nextCheckAt!), gt(subscriptions.expiresAt, now));
	if (!latest) {
		// A failed read is not a change in the evidence. Leave the last
		// observation and any queued retry intact until a fresh read succeeds.
		db.update(subscriptions).set({ nextCheckAt }).where(pending).run();
		return false;
	}
	return db.transaction((tx) => {
		const current = tx.select({
			observation: subscriptions.observation, status: submissions.status,
			updatedAt: submissions.updatedAt, verdictOverride: submissions.verdictOverride,
		}).from(subscriptions).innerJoin(submissions, eq(submissions.id, subscriptions.submissionId)).where(pending).get();
		if (!current) return false;
		const previous = current.observation;
		const correction = caseRetraction(current);
		// The case can change while another subscriber's mail is in flight.
		// Re-read it next pass unless a correction already settles the question.
		if (!correction && (current.status !== due.status || current.updatedAt.getTime() !== due.updatedAt.getTime())) return false;
		const scheduled = { ...previous?.scheduled };
		const { siteCorrectionAt, ...facts } = latest;
		const correctedAt = correction?.at ?? (siteCorrectionAt !== scheduled.correction ? siteCorrectionAt : undefined);
		let observation = facts;
		if (correctedAt) {
			observation = { kind: "correction", confirmedAt: correctedAt };
		} else if (latest.kind === "unverified" && (previous?.kind === "removal" || previous?.kind === "changed")) {
			observation = { kind: "changed", confirmedAt: previous.confirmedAt };
		}
		if (observation.kind !== previous?.kind || observation.confirmedAt !== previous.confirmedAt) {
			// Discard outdated claims. A site-only correction remains valid when
			// a different site in the same case reaches its own milestone.
			tx.delete(caseNotifications).where(and(
				eq(caseNotifications.subscriptionId, due.id), eq(caseNotifications.status, "queued"),
				observation.kind === "correction" ? undefined : ne(caseNotifications.kind, "correction"),
			)).run();
			// A plain response between two checks may interrupt verification of
			// the same episode. Evidence is requested at most once per consent.
			const episode = observation.confirmedAt ?? "once";
			if (observation.kind !== "unverified" && scheduled[observation.kind] !== episode) {
				enqueue(tx, due.id, observation.kind, now);
				scheduled[observation.kind] = episode;
			}
		}
		tx.update(subscriptions).set({
			observation: { ...observation, scheduled }, nextCheckAt,
		}).where(eq(subscriptions.id, due.id)).run();
		return true;
	}, { behavior: "immediate" });
}
