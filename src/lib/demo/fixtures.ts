import { draftMailRoute } from "../abuse/approval/drafted_mail";
import { AbuseRepository } from "../abuse/repository";
import { reportConfirmedEmailPhishing } from "../abuse/submission_reports";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { SubmissionsEntity } from "../db/entities/submissions";
import { recordSiteCheck } from "../liveness/repository";
import { parseMail } from "../mail/ai";
import { emailJobKey } from "../mail/queue";
import { createEmailSubmissionFromEml } from "../submissions/email";
import { createWebsiteReceipt } from "../submissions/website";
import { hashStableJson } from "../util/hash";
import { visitJobKey } from "../website/visit_queue/queue";
import { recordExchange } from "./correspondence";

const url = "https://parcel-demo.test/redelivery";
const hostname = new URL(url).hostname;
const eml = [
	"From: Parcel Desk <notice@parcel-demo.test>",
	"To: Reader <reader@example.test>",
	"Subject: Sample delivery notice",
	"Date: Sat, 26 Dec 2026 10:00:00 +0000",
	"Message-ID: <parcel-001@parcel-demo.test>",
	"Content-Type: text/plain; charset=utf-8",
	"",
	`Training sample. A delivery notice asks for a redelivery fee at ${url}.`,
].join("\r\n");

async function recordAnalysis(submissionId: bigint, text: string) {
	const run = await AnalysisRunsEntity.create(submissionId, "analysis");
	await AnalysisRunsEntity.update(run, {
		status: "completed",
		output: [{
			id: `demo-${run}`,
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text, annotations: [] }],
		}],
	});
}

/** Reuse the same intake transaction as a fresh upload, without starting analysis. */
export async function replayDemoEmail(): Promise<string> {
	const id = await createEmailSubmissionFromEml(eml, { source: "demo:mail" });
	return id.toString();
}

async function seedWebsite(emailId: string) {
	const description = "Recorded demo analysis. A fake parcel tracking page requested payment card details for an unexpected redelivery fee.";
	const { id, receiptId } = await createWebsiteReceipt({ url, source: `email:${emailId}` });
	await AbuseRepository.discardQueuedJob(visitJobKey(id));
	await SubmissionsEntity.update(id, {
		data: { kind: "website", website: {
			url,
			archiveUrl: url,
			routes: [{
				hops: [{ index: 0, url, hostname, status: 200, contentCaptured: true }],
				analyzedHopIndex: 0,
				siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "payment_fraud", evidenceQuote: "Redelivery fee" }],
			}],
		} },
		status: "reported",
	});
	await recordAnalysis(id, description);
	// A recorded report can use reserved .test hosts. Public intake deliberately rejects non-public targets.
	const originalRequest = { kind: "website", urls: [url], submissionId: id.toString() };
	const { reportId } = await AbuseRepository.createReport({
		submissionId: id,
		reporter: {},
		request: {
			originalRequest,
			requestPayloadHash: hashStableJson(originalRequest),
			targets: [{ ordinal: 0, originalInput: hostname, originalInputs: [hostname], normalizedTarget: hostname, targetType: "domain", observedUrls: [url] }],
			observedUrls: [{ target: hostname, urls: [url] }],
			allegationCategory: "phishing",
			description,
			evidence: [],
		},
	});
	const target = await recordExchange(reportId, "website");
	const recipient = "records@host-demo.test";
	const draft = await draftMailRoute({
		targetId: target.targetId,
		routeKey: `email:${recipient}`,
		registryKey: "email:host-demo.test",
		recipient,
		recipientLabel: "Sample Hosting Records",
		draft: {
			subject: "Demo · Keep records for the parcel case",
			body: "This is a local exercise. Please preserve the account history for parcel-demo.test while the incident is reviewed.",
		},
		provenance: { source: "ip_rdap" },
		snapshot: {},
	});
	const first = await recordSiteCheck(target, { url, state: "online", checkedAt: new Date(), httpStatus: 200 });
	let suspension: ReturnType<typeof recordSiteCheck> | undefined;
	return {
		websiteId: id.toString(),
		receiptId,
		routeId: draft.id.toString(),
		replaySuspension: () => suspension ??= recordSiteCheck(target, {
			url,
			state: "host_suspended",
			checkedAt: new Date(Math.max(Date.now(), first.checkedAt.getTime() + 1)),
			detail: "Recorded suspension notice from Sample Hosting.",
		}),
	};
}

export async function seedDemo() {
	const emailId = await replayDemoEmail();
	const submissionId = BigInt(emailId);
	await AbuseRepository.discardQueuedJob(emailJobKey(submissionId));
	const site = await seedWebsite(emailId);
	const email = await parseMail(eml, { getInfo: async () => ({ ip_rdaps: [] }) });
	const analysisText = "Recorded demo analysis. The message impersonated a parcel service and asked for an unexpected fee.";
	await recordAnalysis(submissionId, analysisText);
	const { reportId } = await reportConfirmedEmailPhishing({ submissionId, redactedEml: eml, analysisText, reporter: {} });
	await recordExchange(reportId, "email");
	// The report committed. The case update was interrupted and recovery marked the input failed.
	await SubmissionsEntity.update(submissionId, {
		data: { kind: "email", email: { ...email, linkedWebsites: [{ url, submissionId: site.websiteId, receiptId: site.receiptId }] } },
		status: "failed",
		info: "Simulated interruption after saving the report. Replay this email to recover the case.",
	});
	return { emailId, ...site };
}
