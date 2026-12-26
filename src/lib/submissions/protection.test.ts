import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AbuseRepository } from "@/lib/abuse/repository";
import { abuseReports } from "@/lib/abuse/schema";
import { getDb } from "@/lib/db";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { websiteReceipts, type EmailLink } from "@/lib/db/schema";
import { parseMail } from "@/lib/mail/ai";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { livenessJobKey, recordSiteCheck } from "@/lib/liveness/repository";
import { CONTENT_VERIFIED_EVENT } from "@/lib/liveness/content";
import { HOST_MOVED_EVENT } from "@/lib/liveness/moves";
import type { SiteCheckState } from "@/lib/liveness/schema";
import { getCaseProtection, getSubmissionDetails } from "./details";
import { takedownSummary } from "./report_view";

useTemporaryDatabase();

const url = "https://status.example.org/start";

async function reportedSite() {
	const [site] = await confirmedCase(1n, { url });
	const [target] = await AbuseRepository.listTargets(site!.reportId);
	const owner = { reportId: site!.reportId, targetId: target!.id };
	const at = (hours: number) => new Date(target!.createdAt.getTime() + hours * 3_600_000);
	const observe = (state: SiteCheckState, hour: number) => recordSiteCheck(owner, {
		url, state, checkedAt: at(hour), resolvedAddresses: [], domainStatuses: [],
	});
	const summary = async () => takedownSummary((await getSubmissionDetails("1"))!.reports, "1");
	const verify = (verdict: "served" | "changed_malicious" | "not_malicious" | "unverified", hour: number) =>
		AbuseRepository.appendEvent({ ...owner, eventType: CONTENT_VERIFIED_EVENT, data: {
			url, verdict, state: "online", checkedAt: at(hour).toISOString(),
			tier: verdict === "served" ? "fetch" : "analysis",
			...(verdict === "served" ? { matches: [{ kind: "page_body", sha256: "a".repeat(64), url }] } : { finding: "phishing", reason: "Synthetic evidence" }),
		} });
	return { owner, at, observe, summary, verify };
}

test("the first confirmed removal survives later checks and only the active job supplies a next check time", async () => {
	const { owner, at, observe, summary } = await reportedSite();
	expect(await getCaseProtection(999n)).toBeUndefined();
	expect((await summary()).nextCheckAt).toBeUndefined();
	await observe("cdn_blocked", 1);
	expect(await getCaseProtection(1n)).toEqual({ protection: "warning" });
	await observe("host_suspended", 2);
	await observe("domain_suspended", 3);
	await AbuseRepository.enqueueJob({
		reportId: owner.reportId, jobType: "check_site_liveness", dedupeKey: livenessJobKey(owner.targetId),
		payload: { targetId: String(owner.targetId) }, nextAttemptAt: at(5),
	});
	expect(await getCaseProtection(1n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(2) });
	expect(await summary()).toMatchObject({
		firstDownAt: at(2), latestCheck: { state: "domain_suspended", checkedAt: at(3) }, nextCheckAt: at(5),
	});
	await observe("online", 4);
	expect(await getCaseProtection(1n)).toEqual({ protection: "responding" });
	expect(await summary()).toMatchObject({ firstDownAt: at(2), latestCheck: { state: "online", checkedAt: at(4) } });
});

test("a replacement, an uncertain response and a confirmed recurrence lead to different updates", async () => {
	const { at, observe, verify, summary } = await reportedSite();
	await verify("served", 1);
	expect((await getCaseProtection(1n))?.confirmedRecurrenceAt).toBeUndefined();
	await observe("host_suspended", 2);
	await observe("online", 3);
	await verify("unverified", 3);
	expect(await getCaseProtection(1n)).toEqual({ protection: "responding" });
	await verify("not_malicious", 4);
	expect(await getCaseProtection(1n)).toEqual({ protection: "replaced" });
	await verify("served", 5);
	await verify("changed_malicious", 6);
	expect(await getCaseProtection(1n)).toEqual({ protection: "recurrence", confirmedRecurrenceAt: at(5) });
	expect(await summary()).toMatchObject({ firstDownAt: at(2), latestCheck: { state: "online", checkedAt: at(6) } });
	await observe("domain_suspended", 7);
	await observe("host_suspended", 8);
	expect(await getCaseProtection(1n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(7) });
	expect((await summary()).firstDownAt).toEqual(at(2));
});

test("a tenant's own suspension covers exactly its path, and withdrawn evidence never triggers an update", async () => {
	const tenant = "https://script.google.com/macros/s/ABC/exec";
	const [site] = await confirmedCase(5n, { url: tenant });
	const [target] = await AbuseRepository.listTargets(site!.reportId);
	const checkedAt = new Date();
	await recordSiteCheck({ reportId: site!.reportId, targetId: target!.id }, {
		url: tenant, state: "host_suspended", checkedAt, resolvedAddresses: [], domainStatuses: [],
	});
	expect(await getCaseProtection(5n)).toEqual({ protection: "taken_down", confirmedRemovalAt: checkedAt });
	const reports = (await getSubmissionDetails("5"))!.reports;
	expect(takedownSummary(reports, "5", { submittedHost: "https://script.google.com/macros/s/DEF/exec" }).protection).toBe("partial");
	(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, site!.reportId)).run();
	expect(await getCaseProtection(5n)).toEqual({ protection: "none" });
});

test("one email update covers every linked case and waits for exact evidence on the last unseen path", async () => {
	const { owner, observe, at } = await reportedSite();
	const other = "https://other.pages.dev/invoice";
	const [second] = await confirmedCase(2n, { url: other });
	const [target] = await AbuseRepository.listTargets(second!.reportId);
	const mail = await parseMail("Subject: Synthetic email\r\n\r\nTwo links");
	await SubmissionsEntity.create({ id: 3n, kind: "email", data: { kind: "email" }, status: "reported", dedupeKey: "email-linked" });
	const save = (linkedWebsites: EmailLink[]) => SubmissionsEntity.update(3n, {
		data: { kind: "email", email: { ...mail, linkedWebsites } },
	});
	const original = { submissionId: "1", url };
	const alias = { submissionId: "1", url: "https://status.example.org/other", receiptId: "alias" };
	// A second visit while the original report is open joins that report.
	const [joined] = await confirmedCase(4n, { url: alias.url });
	expect(joined!.reportId).toBe(owner.reportId);
	await observe("cdn_blocked", 1);
	await save([original]);
	expect(await getCaseProtection(3n)).toEqual({ protection: "warning" });
	await observe("host_suspended", 2);
	await save([original, { url: other, error: "failed" }]);
	expect((await getCaseProtection(3n))?.confirmedRemovalAt).toBeUndefined();
	const links = [original, { submissionId: "2", url: other }];
	await save(links);
	expect((await getCaseProtection(3n))?.confirmedRemovalAt).toBeUndefined();
	await recordSiteCheck({ reportId: second!.reportId, targetId: target!.id }, {
		url: other, state: "domain_suspended", checkedAt: at(4), resolvedAddresses: [], domainStatuses: [],
	});
	expect(await getCaseProtection(3n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(4) });
	(await getDb()).insert(websiteReceipts).values({
		id: alias.receiptId, submissionId: 1n, requestedUrl: alias.url,
	}).run();
	await save([...links, alias]);
	expect((await getCaseProtection(3n))?.confirmedRemovalAt).toBeUndefined();
	expect((await getSubmissionDetails("3"))!.linkedProtection).toEqual({ protection: "partial" });
	// Point the receipt at the visit that actually checked this path.
	(await getDb()).update(websiteReceipts).set({ visitSubmissionId: 4n }).where(eq(websiteReceipts.id, alias.receiptId)).run();
	expect(await getCaseProtection(3n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(4) });
	expect((await getSubmissionDetails("3"))!.linkedProtection).toEqual(await getCaseProtection(3n));
	expect((await getSubmissionDetails("1"))!.linkedProtection).toBeUndefined();
});

test("the eleventh destination cannot hide an older unresolved one, even if the case list is omitted", async () => {
	const { owner, observe, at } = await reportedSite();
	await observe("host_suspended", 2);
	let first: typeof owner | undefined;
	for (let index = 1; index <= 11; index++) {
		const destination = `https://case-${index}.pages.dev/start`;
		const [child] = await confirmedCase(BigInt(index + 1), {
			url,
			routes: [{ analyzedHopIndex: 1, hops: [
				{ index: 0, url, hostname: new URL(url).hostname, status: 302, contentCaptured: false },
				{ index: 1, url: destination, hostname: new URL(destination).hostname, status: 200, contentCaptured: true },
			] }],
		}, { source: `redirector-watch:${owner.reportId}`, sites: [destination] });
		const [target] = await AbuseRepository.listTargets(child!.reportId);
		const destinationOwner = { reportId: child!.reportId, targetId: target!.id };
		first ??= destinationOwner;
		await recordSiteCheck(destinationOwner, {
			url: destination, state: index === 1 ? "online" : "host_suspended", checkedAt: at(3), resolvedAddresses: [], domainStatuses: [],
		});
	}
	const details = (await getSubmissionDetails("1"))!;
	expect(details.watchFollowUps).toHaveLength(10);
	for (const watchFollowUps of [details.watchFollowUps, []]) {
		const summary = takedownSummary(details.reports, "1", { watchFollowUps });
		expect(summary.protection).toBe("partial");
		expect(summary.takenDown).toBeUndefined();
		expect(summary.partiallyTakenDown).toBeDefined();
	}
	expect(await getCaseProtection(1n)).toEqual({ protection: "partial" });
	await recordSiteCheck(first!, {
		url: "https://case-1.pages.dev/start", state: "host_suspended", checkedAt: at(4), resolvedAddresses: [], domainStatuses: [],
	});
	expect(await getCaseProtection(1n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(4) });
	const resolved = (await getSubmissionDetails("1"))!;
	// A stale page of links cannot overwrite the result over the complete set.
	expect(takedownSummary(resolved.reports, "1", {
		watchFollowUps: [{ id: "2", destinationHost: "case-1.pages.dev", takenDown: false }],
	}).protection).toBe("taken_down");
});

test("plain liveness checks preserve a confirmed recurrence until protection or benign replacement ends it", async () => {
	const { owner, at, observe, verify, summary } = await reportedSite();
	await observe("host_suspended", 2);
	// Control 2: plain online check without positive harmful verification stays responding, never recurrence.
	await observe("online", 3);
	expect(await getCaseProtection(1n)).toEqual({ protection: "responding" });
	expect((await summary()).confirmedRecurrenceAt).toBeUndefined();

	// Case A: site.content_verified (served) followed by plain online check keeps recurrence and original timestamp.
	await verify("served", 4);
	await observe("online", 5);
	expect(await getCaseProtection(1n)).toEqual({ protection: "recurrence", confirmedRecurrenceAt: at(4) });
	expect(await summary()).toMatchObject({
		protection: "recurrence",
		confirmedRecurrenceAt: at(4),
		firstDownAt: at(2),
		latestCheck: { state: "online", checkedAt: at(5) },
	});

	// Control 1a: benign replacement clears confirmedRecurrenceAt.
	await verify("not_malicious", 6);
	expect(await getCaseProtection(1n)).toEqual({ protection: "replaced" });
	expect((await summary()).confirmedRecurrenceAt).toBeUndefined();

	// Case B: site.host_moved (served) followed by plain online check keeps recurrence and original timestamp.
	await AbuseRepository.appendEvent({
		...owner,
		eventType: HOST_MOVED_EVENT,
		data: {
			key: `${owner.targetId}:host-a->host-b`,
			targetId: String(owner.targetId),
			at: at(7).toISOString(),
			since: at(2).toISOString(),
			kind: "new_network",
			from: { name: "Host A", addresses: ["198.51.100.1"] },
			to: { name: "Host B", asn: 64512, addresses: ["203.0.113.10"] },
			content: "served",
			evidence: { url, state: "online", httpStatus: 200, kitFiles: [] },
		},
	});
	await observe("online", 8);
	expect(await getCaseProtection(1n)).toEqual({ protection: "recurrence", confirmedRecurrenceAt: at(7) });
	expect(await summary()).toMatchObject({
		protection: "recurrence",
		confirmedRecurrenceAt: at(7),
		firstDownAt: at(2),
		latestCheck: { state: "online", checkedAt: at(8) },
	});

	// Control 1b: observed protection (domain_suspended) clears confirmedRecurrenceAt.
	await observe("domain_suspended", 9);
	expect(await getCaseProtection(1n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(9) });
	expect((await summary()).confirmedRecurrenceAt).toBeUndefined();

	// Control 1c: non-taken_down observed protection (cdn_blocked) also clears confirmedRecurrenceAt.
	await verify("served", 10);
	await observe("online", 11);
	expect(await getCaseProtection(1n)).toEqual({ protection: "recurrence", confirmedRecurrenceAt: at(10) });
	await observe("cdn_blocked", 12);
	expect(await getCaseProtection(1n)).toEqual({ protection: "warning" });
	expect((await summary()).confirmedRecurrenceAt).toBeUndefined();
});

test("invalid and failed redirector-watch children do not downgrade a taken-down parent to partial", async () => {
	const { owner, observe, at } = await reportedSite();
	await observe("host_suspended", 2);
	for (const [id, status, destination] of [
		[20n, "invalid", "https://invalid-dest.pages.dev/start"],
		[21n, "failed", "https://failed-dest.pages.dev/start"],
	] as const) {
		await SubmissionsEntity.create({
			id,
			kind: "website",
			status,
			source: `redirector-watch:${owner.reportId}`,
			dedupeKey: `watch-${id}`,
			data: {
				kind: "website",
				website: {
					url,
					routes: [{
						analyzedHopIndex: 1,
						hops: [
							{ index: 0, url, hostname: new URL(url).hostname, status: 302, contentCaptured: false },
							{ index: 1, url: destination, hostname: new URL(destination).hostname, status: 200, contentCaptured: true },
						],
					}],
				},
			},
		});
	}
	const details = (await getSubmissionDetails("1"))!;
	expect(details.watchFollowUps).toEqual([]);
	const summary = takedownSummary(details.reports, "1", { watchFollowUps: details.watchFollowUps });
	expect(summary.protection).toBe("taken_down");
	expect(summary.partiallyTakenDown).toBeUndefined();
	expect(await getCaseProtection(1n)).toEqual({ protection: "taken_down", confirmedRemovalAt: at(2) });
});
