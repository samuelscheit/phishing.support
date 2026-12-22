import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { GET, POST } from "@/app/api/operator/retracted-site-groups/route";
import { confirmedCase } from "@/lib/campaign/test_sites";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { retractedSiteGroup } from "../retraction/guard";
import { retractSubmission } from "../retraction/retract";
import { AbuseRepository } from "../repository";
import { reportConfirmedEmailPhishing } from "../submission_reports";
import { useTrackingTokenSecret } from "../security/test_helpers";
import { liftRetractedSiteGroup, listRetractedSiteGroups, RetractedSiteError, unlessRetractedSite } from "./retraction";

useTemporaryDatabase();
useTrackingTokenSecret();

const PASSWORD = "retraction-test-password-0123456789";
const before = process.env.OPERATOR_PASSWORD;
beforeAll(() => { process.env.OPERATOR_PASSWORD = PASSWORD; });
afterAll(() => {
	if (before === undefined) delete process.env.OPERATOR_PASSWORD;
	else process.env.OPERATOR_PASSWORD = before;
});
const auth = { authorization: `Basic ${Buffer.from(`operator:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" };

/** A report naming `url` as an API client or a case's derived report (a payload host, a data drop) would file it. */
async function report(url: string, submissionId?: bigint) {
	const host = new URL(url).hostname;
	const request = await validateAbuseReportRequest({ targets: [host], allegationCategory: "phishing", description: `Phishing at ${url}.`, observedUrls: [{ target: host, urls: [url] }] });
	return AbuseRepository.createReport({ request, reporter: {}, ...(submissionId === undefined ? {} : { submissionId }) });
}

async function retracted(id: bigint, url: string) {
	await confirmedCase(id, { url });
	return retractSubmission({ submissionId: id, reason: `${new URL(url).hostname} is the brand's own.` });
}

describe("a site group an operator found legitimate", () => {
	test("is reported by nothing again, whoever reports it and whatever kind of report it is", async () => {
		const outcome = await retracted(101n, "https://dialogpay-test.net/register");
		expect(outcome.siteGroups).toEqual(["dialogpay-test.net"]);
		// Another host of the domain, from another case's derived report, and from no case at all.
		await expect(report("https://www.dialogpay-test.net/pay", 999n)).rejects.toBeInstanceOf(RetractedSiteError);
		await expect(report("https://cdn.dialogpay-test.net/app.js")).rejects.toThrow("dialogpay-test.net was found legitimate when case 101 was retracted as a false positive");
		// Another domain is reported as before.
		expect((await report("https://dialog-pay-test.org/")).created).toBeTrue();
		// A caller reporting several things leaves this one out and goes on; any other failure still fails it.
		expect(await unlessRetractedSite(report("https://dialogpay-test.net/x"))).toBeUndefined();
		await expect(unlessRetractedSite(Promise.reject(new Error("smtp down")))).rejects.toThrow("smtp down");
	});

	test("an email sent from an address an operator found legitimate is reported without that address", async () => {
		await retracted(401n, "https://100.25.19.69/login");
		await SubmissionsEntity.create({ id: 402n, kind: "email", data: { kind: "email" }, dedupeKey: "email-402" });
		const created = await reportConfirmedEmailPhishing({ submissionId: 402n, analysisText: "Phishing.", redactedEml: "Subject: x\r\n\r\nbody", sendingIp: "100.25.19.69", reporter: {} });
		expect(created.created).toBeTrue();
		expect((await AbuseRepository.listTargets(created.reportId)).map((target) => target.targetType)).toEqual(["email"]);
		// Another sender's address is reported as before.
		await SubmissionsEntity.create({ id: 403n, kind: "email", data: { kind: "email" }, dedupeKey: "email-403" });
		const other = await reportConfirmedEmailPhishing({ submissionId: 403n, analysisText: "Phishing.", redactedEml: "Subject: y\r\n\r\nbody", sendingIp: "199.102.178.225", reporter: {} });
		expect((await AbuseRepository.listTargets(other.reportId)).map((target) => target.normalizedTarget)).toContain("199.102.178.225");
	});

	test("is only that tenant of a shared platform, and only that form of a shared host", async () => {
		await retracted(201n, "https://x.pages.dev/login");
		await retracted(202n, "https://docs.google.com/forms/d/A/viewform");
		expect((await listRetractedSiteGroups()).map((block) => block.siteGroup).sort()).toEqual(["docs.google.com/forms/d/A", "x.pages.dev"]);

		await expect(report("https://x.pages.dev/other")).rejects.toBeInstanceOf(RetractedSiteError);
		await expect(report("https://docs.google.com/forms/d/A/edit")).rejects.toBeInstanceOf(RetractedSiteError);
		expect((await report("https://y.pages.dev/login")).created).toBeTrue();
		expect((await report("https://docs.google.com/forms/d/B/viewform")).created).toBeTrue();
		expect(await retractedSiteGroup("https://y.pages.dev/")).toBeUndefined();
		expect(await retractedSiteGroup("https://docs.google.com/forms/d/B/viewform")).toBeUndefined();
	});

	test("an operator lifts the block through the API or the script's call; the case stays retracted", async () => {
		await retracted(301n, "https://x.pages.dev/login");
		const listed = await GET(new Request("http://localhost/api/operator/retracted-site-groups", { headers: auth }));
		expect(await listed.json()).toEqual([{ siteGroup: "x.pages.dev", submissionId: "301", reason: "x.pages.dev is the brand's own.", createdAt: expect.any(String) }]);
		const unauthorized = await GET(new Request("http://localhost/api/operator/retracted-site-groups"));
		expect(unauthorized.status).toBe(401);

		const lifted = await POST(new Request("http://localhost/api/operator/retracted-site-groups", { method: "POST", headers: auth, body: JSON.stringify({ lift: "x.pages.dev" }) }));
		expect(await lifted.json()).toEqual({ lifted: "x.pages.dev" });
		expect((await report("https://x.pages.dev/again")).created).toBeTrue();
		expect((await SubmissionsEntity.get(301n))!.status).toBe("retracted");

		const again = await POST(new Request("http://localhost/api/operator/retracted-site-groups", { method: "POST", headers: auth, body: JSON.stringify({ lift: "x.pages.dev" }) }));
		expect(again.status).toBe(409);
		expect(await liftRetractedSiteGroup("never-blocked.example")).toBeFalse();
		// Running the retraction again (to retry a failed send) never blocks again what the operator lifted.
		await retractSubmission({ submissionId: 301n, reason: "ignored" });
		expect(await listRetractedSiteGroups()).toEqual([]);
	});

	test("retracting a reported email submission clears stale reportedAs so it is not labeled phishing", async () => {
		await SubmissionsEntity.create({
			id: 501n,
			kind: "email",
			status: "reported",
			data: { kind: "email" },
			dedupeKey: "email-retract-501",
		});
		await SubmissionsEntity.update(501n, { reportedAs: "phishing" });
		await reportConfirmedEmailPhishing({
			submissionId: 501n,
			analysisText: "False positive email.",
			redactedEml: "From: sender@legit.example.com\r\nSubject: Invoice\r\n\r\nLegitimate notice.",
			sendingIp: "199.102.178.226",
			reporter: {},
		});
		await retractSubmission({ submissionId: 501n, reason: "Legitimate invoice email." });
		const stored = await SubmissionsEntity.get(501n);
		expect(stored?.status).toBe("retracted");
		expect(stored?.reportedAs).toBeNull();
	});
});
