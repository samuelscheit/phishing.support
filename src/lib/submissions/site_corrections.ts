import { asc, eq } from "drizzle-orm";

import { readCorrection } from "../abuse/retraction/decision";
import { correctionHistory } from "../abuse/retraction/history";
import { getDb, type DbExecutor } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { parseId } from "../db/ids";
import type { Submission } from "../db/schema";
import { caseSiteGroup } from "../website/visit_queue/site_group";
import { caseReportedAs } from "./finding";
import { presentedCase, withdrawnAssessment } from "./retraction";

/** Search metadata and previews must apply the same corrections as the case page. */
export async function getPublicCase(id: string): Promise<Submission | undefined> {
	const parsed = parseId(id);
	if (parsed === undefined) return undefined;
	const stored = await SubmissionsEntity.get(parsed);
	return stored ? publicCase(stored) : undefined;
}

/** A case that left another report has its own correction recorded on that report. */
function siteCorrectionsIn(db: DbExecutor, submissionId: bigint) {
	const all = correctionHistory(db);
	const history = db.select({ data: all.data }).from(all)
		.where(eq(all.submissionId, submissionId.toString())).orderBy(asc(all.id)).all();
	return history.flatMap(({ data }) => {
		const decision = readCorrection(data);
		return decision?.sites ? [{ ...decision, sites: decision.sites }] : [];
	});
}

export async function siteCorrections(submissionId: bigint) {
	return siteCorrectionsIn(await getDb(), submissionId);
}

/** A site-only correction leaves the case and every unrelated finding standing. */
export function correctedSitesIn(db: DbExecutor, submission: Submission): Submission {
	if (submission.data.kind !== "website" || !submission.data.website.routes?.length) return submission;
	const { website } = submission.data;
	const withdrawn = new Map<string, "benign" | "insufficient_evidence">();
	const messages = new Set<string>();
	for (const decision of siteCorrectionsIn(db, submission.id)) {
		for (const group of decision.sites) {
			// A correction can name support infrastructure without attesting that it belongs to the brand.
			// Never let a later event recorded on another report overwrite an earlier site decision.
			if (withdrawn.has(group)) continue;
			const verified = decision.ownership === "verified" && (group === decision.site || decision.blocked.includes(group));
			withdrawn.set(group, verified ? "benign" : "insufficient_evidence");
		}
		messages.add(`Report withdrawn for ${decision.sites.join(", ")}. ${decision.reason}`);
	}
	if (!withdrawn.size) return submission;
	const routes = website.routes!.map((route) => {
		const groups = new Map(route.hops.map((hop) => [hop.index, caseSiteGroup(hop.url)]));
		const analyzedGroup = route.analyzedHopIndex === undefined ? undefined : groups.get(route.analyzedHopIndex);
		return {
			...route,
			...(route.licenseVerification?.impersonationConfirmed && analyzedGroup && withdrawn.has(analyzedGroup) ? { licenseVerification: undefined } : {}),
			siteAssessments: route.siteAssessments?.map((assessment) => {
				const verdict = withdrawn.get(groups.get(assessment.hopIndex) ?? "");
				return verdict ? withdrawnAssessment(assessment, verdict) : assessment;
			}),
		};
	});
	const data = { kind: "website" as const, website: { ...website, routes } };
	return { ...submission, data, reportedAs: caseReportedAs(data, submission.status) ?? null, info: [...messages].join("\n") };
}

export async function publicCase(submission: Submission, formatAt?: (at: string) => string): Promise<Submission> {
	if (submission.data.kind !== "website" || !["reported", "collected", "retracted"].includes(submission.status)) {
		return presentedCase(submission, formatAt);
	}
	const corrected = correctedSitesIn(await getDb(), submission);
	return submission.status === "retracted" ? presentedCase({ ...corrected, reportedAs: null }, formatAt) : corrected;
}
