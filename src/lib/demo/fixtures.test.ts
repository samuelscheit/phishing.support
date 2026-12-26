import { expect, test } from "bun:test";

import { listDraftedMails, saveDraftedMail } from "../abuse/approval/drafted_mail";
import { getDb, resetDatabaseForTesting } from "../db";
import { useTemporaryDatabase } from "../db/test_helpers";
import { readEmailSource } from "../mail/input";
import { getSubmissionDetails } from "../submissions/details";
import { takedownSummary } from "../submissions/report_view";
import { getWebsiteReceipt } from "../submissions/website";
import { replayDemoEmail, seedDemo } from "./fixtures";

useTemporaryDatabase();

test("replaying the interrupted sample after reopening SQLite keeps the original case, analysis and report evidence", async () => {
	const { emailId } = await seedDemo();
	const before = await getSubmissionDetails(emailId);
	expect(before?.status).toBe("failed");
	expect(before?.reports).toHaveLength(1);
	expect(before?.reports[0]?.artifacts).toContainEqual(expect.objectContaining({ name: "phishing-email.eml" }));
	expect(before?.analysisRuns).toMatchObject([{ status: "completed", analysisKind: "analysis" }]);

	await resetDatabaseForTesting();
	expect(readEmailSource(await getDb(), BigInt(emailId)).toString()).toContain("Message-ID: <parcel-001@parcel-demo.test>");
	expect(await Promise.all([replayDemoEmail(), replayDemoEmail()])).toEqual([emailId, emailId]);
	const after = await getSubmissionDetails(emailId);
	expect(after?.status).toBe("reported");
	expect(after?.analysisRuns).toEqual(before?.analysisRuns);
	expect(after?.reports).toMatchObject([{
		id: before!.reports[0]!.id,
		artifacts: before!.reports[0]!.artifacts,
		routes: before!.reports[0]!.routes,
	}]);
});

test("the public website distinguishes a host's recorded reply from the later suspension page", async () => {
	const demo = await seedDemo();
	const initial = await getSubmissionDetails(demo.websiteId);
	expect(initial?.data).toMatchObject({ kind: "website", website: { url: "https://parcel-demo.test/redelivery" } });
	expect(initial?.reports[0]?.routes).toContainEqual(expect.objectContaining({
		role: "host",
		messages: expect.arrayContaining([expect.objectContaining({ classification: "action_taken" })]),
	}));
	expect(initial?.reports[0]?.latestCheck?.state).toBe("online");
	expect(takedownSummary(initial!.reports, demo.websiteId).takenDown).toBeUndefined();

	await demo.replaySuspension();
	const checked = await getSubmissionDetails(demo.websiteId);
	expect(takedownSummary(checked!.reports, demo.websiteId).takenDown?.state).toBe("host_suspended");
	expect(checked?.reports[0]?.routes).toEqual(initial?.reports[0]?.routes);
});

test("the synthetic operator draft opens the public case and stays editable after the check", async () => {
	const demo = await seedDemo();
	await demo.replaySuspension();
	const [mail] = await listDraftedMails();
	expect(mail).toMatchObject({
		routeId: demo.routeId, draftRevision: 0, recipient: "records@host-demo.test",
		context: { href: `/submissions/${demo.websiteId}` },
	});
	await saveDraftedMail(BigInt(mail!.routeId), { revision: 0, subject: "Demo edit", body: mail!.body });
	expect(await listDraftedMails()).toMatchObject([{ subject: "Demo edit", draftRevision: 1 }]);
});

test("the linked website carries the same exact URL receipt as the original sample email", async () => {
	const { emailId, websiteId } = await seedDemo();
	const email = await getSubmissionDetails(emailId);
	const link = email?.data.kind === "email" ? email.data.email?.linkedWebsites?.[0] : undefined;
	if (!link || !("receiptId" in link) || !link.receiptId) throw new Error("Missing sample link receipt.");
	expect(link.submissionId).toBe(websiteId);
	expect(await getWebsiteReceipt(websiteId, link.receiptId)).toMatchObject({
		requestedUrl: "https://parcel-demo.test/redelivery", visitSubmissionId: null,
	});
});

test("the public history shows the simulated report as well as the reply, with the original message available for inspection", async () => {
	const { emailId, websiteId } = await seedDemo();
	for (const caseId of [emailId, websiteId]) {
		const detail = await getSubmissionDetails(caseId);
		const report = detail!.reports[0]!;
		const messages = report.routes.find((route) => route.status === "acknowledged")?.messages;
		expect(messages).toMatchObject([
			{ direction: "outbound", status: "sent", fromAddress: "support@demo.test" },
			{ direction: "inbound", status: "received", toAddresses: ["support@demo.test"] },
		]);
		const sent = messages![0]!;
		expect(report.artifacts).toContainEqual(expect.objectContaining({
			id: sent.rawArtifactId, name: "simulated-report.eml", mimeType: "message/rfc822",
		}));
	}
});
