import { inArray } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { parseId } from "@/lib/db/ids";
import { websiteReceipts, type EmailLink } from "@/lib/db/schema";
import { getReportsForSubmissions } from "./abuse_details";
import { coversReceiptUrl } from "./receipt_link";
import { caseProtection, takedownSummary, type CaseProtection } from "./report_view";
import { withRotations } from "./rotations";

/** One link may point at a different visit than its original case. Never infer coverage from the hostname. */
export async function linkedProtection(links: readonly EmailLink[]): Promise<CaseProtection> {
	const ids = links.flatMap((link) => "receiptId" in link && link.receiptId ? [link.receiptId] : []);
	const receipts = new Map((ids.length ? (await getDb()).select().from(websiteReceipts)
		.where(inArray(websiteReceipts.id, ids)).all() : []).map((receipt) => [receipt.id, receipt]));
	const visits = links.flatMap((link) => {
		if (!("submissionId" in link)) return [];
		const owner = parseId(link.submissionId);
		if (owner === undefined) return [];
		const receipt = link.receiptId ? receipts.get(link.receiptId) : undefined;
		if (link.receiptId && (!receipt || receipt.submissionId !== owner || receipt.requestedUrl !== link.url.trim())) return [];
		return [{ id: receipt?.visitSubmissionId ?? owner, url: receipt?.resolvedUrl ?? link.url }];
	});
	const visitIds = [...new Set(visits.map(({ id }) => id))];
	if (!visitIds.length) return { protection: "none" };
	const sites = new Map((await SubmissionsEntity.getMany(visitIds)).map((site) => [site.id, site]));
	const covered = visits.filter(({ id, url }) => {
		const site = sites.get(id);
		return site?.data.kind === "website" && (site.status === "reported" || site.status === "collected") &&
			coversReceiptUrl(site.data.website, url);
	});
	const unique = [...new Set(covered.map(({ id }) => id))];
	const byCase = await getReportsForSubmissions(unique);
	const { reports } = await withRotations([...byCase.values()].flat());
	const rotations = new Map(reports.map((report) => [report.id, report.rotations]));
	const summaries = unique.map((id) => {
		const data = sites.get(id)!.data;
		const evidence = (byCase.get(id) ?? []).map((report) => ({ ...report, rotations: rotations.get(report.id) }));
		return takedownSummary(evidence, String(id), { submittedHost: data.kind === "website" ? data.website.url : undefined });
	});
	if (summaries.length === 1 && covered.length === links.length) return caseProtection(summaries[0]!);
	const recurrence = summaries.flatMap((summary) => summary.confirmedRecurrenceAt?.getTime() ?? []);
	if (recurrence.length) return { protection: "recurrence", confirmedRecurrenceAt: new Date(Math.max(...recurrence)) };
	const removed = summaries.flatMap((summary) => summary.confirmedRemovalAt?.getTime() ?? []);
	if (covered.length === links.length && removed.length === unique.length && removed.length) {
		return { protection: "taken_down", confirmedRemovalAt: new Date(Math.max(...removed)) };
	}
	return { protection: removed.length ? "partial" : "reported" };
}
