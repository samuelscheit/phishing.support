import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AbuseRepository } from "../abuse/repository";
import { AbuseWorker } from "../abuse/worker";
import { jobs } from "../abuse/schema";
import { getDb, resetDatabaseForTesting } from "../db";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { createEmailSubmissionFromEml, emailSubmissionDedupeKey } from "./email";
import { handleEmailUpload } from "./email_upload";
import { mailModel } from "../mail/test_helpers";
import { emailJobKey } from "../mail/queue";
import { LlmRateLimitedError, WAITING_FOR_AI_RATE_LIMIT_INFO } from "../openai/rate_limit";

useTemporaryDatabase();

const source = ["From: sender@example.test", "To: original@example.test", "Subject: Suspect mail", "", "Body"].join("\r\n");

test("intake rolls back the receipt when the analysis job cannot be committed", async () => {
	const db = await getDb();
	db.$client.exec("CREATE TRIGGER reject_email_job BEFORE INSERT ON jobs WHEN new.job_type = 'analyze_email' BEGIN SELECT raise(ABORT, 'queue unavailable'); END");
	await expect(createEmailSubmissionFromEml(source)).rejects.toThrow();
	expect(await SubmissionsEntity.findIdByDedupeKey(emailSubmissionDedupeKey(source))).toBeUndefined();
	db.$client.exec("DROP TRIGGER reject_email_job");
	const id = await createEmailSubmissionFromEml(source);
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "queued", data: { kind: "email" } });
	expect(await ArtifactsEntity.listForSubmission(id)).toEqual([]);
	expect(await AbuseRepository.claimNextJob("first", 30_000)).toMatchObject({ jobType: "analyze_email", payload: { submissionId: id.toString() } });
});

test("the mailbox receipt shares the case transaction and can deduplicate an inline forward by its unmodified source", async () => {
	const intakeKey = emailSubmissionDedupeKey(source).slice("email:".length);
	const reject = () => { throw new Error("could not save the position"); };
	await expect(createEmailSubmissionFromEml("recomposed body", { intakeKey, onAccepted: reject })).rejects.toThrow("could not save the position");
	expect(await AbuseRepository.claimNextJob("none", 10_000)).toBeUndefined();
	const accepted: bigint[] = [];
	const id = await createEmailSubmissionFromEml("recomposed body", { intakeKey, onAccepted: (_tx, id) => accepted.push(id) });
	expect(await createEmailSubmissionFromEml(source, { onAccepted: (_tx, id) => accepted.push(id) })).toBe(id);
	expect(accepted).toEqual([id, id]);
});

test("resubmitting the lost source repairs the existing interrupted case exactly once", async () => {
	const id = await SubmissionsEntity.create({
		kind: "email", data: { kind: "email" }, dedupeKey: emailSubmissionDedupeKey(source), status: "running",
	});
	await SubmissionsEntity.failRunningEmails();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "failed" });

	const replies = await Promise.all([createEmailSubmissionFromEml(source), createEmailSubmissionFromEml(source)]);
	expect(replies).toEqual([id, id]);
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "queued", info: null });
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }),
		renderMail: async () => Buffer.from("screenshot"),
	} });
	expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeTrue();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "invalid" });
	expect(await createEmailSubmissionFromEml(source)).toBe(id);
	expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeFalse();

	// Source-less completed, live, and reported cases must never be rearmed by resubmission.
	for (const status of ["invalid", "running", "reported"] as const) {
		const raw = `${source}\r\nX-Case: ${status}`;
		const existingId = await SubmissionsEntity.create({
			kind: "email", data: { kind: "email" }, dedupeKey: emailSubmissionDedupeKey(raw), status,
		});
		expect(await createEmailSubmissionFromEml(raw)).toBe(existingId);
		expect(await SubmissionsEntity.get(existingId)).toMatchObject({ status });
		expect(await AbuseRepository.latestJobByDedupeKey(emailJobKey(existingId))).toBeUndefined();
	}
});

test("a model cooldown survives restart without another screenshot, MIME artifact, or completed analysis", async () => {
	const id = await createEmailSubmissionFromEml(source);
	let limited = true;
	let analysisCalls = 0;
	let screenshots = 0;
	const mail = {
		renderMail: async () => { screenshots++; return Buffer.from("screenshot"); },
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, [], (classification) => {
			if (!classification) analysisCalls++;
			else if (limited) throw new LlmRateLimitedError("all adapters are in cooldown", 120_000);
		}),
	};
	const pending = () => AbuseRepository.latestJobByDedupeKey(emailJobKey(id));
	const first = new AbuseWorker({ owner: "first", mail });
	await first.processOne({ jobTypes: ["analyze_email"] });
	const held = await pending();
	expect(held).toMatchObject({ status: "queued", retryCount: 0, leaseOwner: null });
	expect(held!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO });
	await SubmissionsEntity.failRunningEmails();
	limited = false;
	const next = new AbuseWorker({ owner: "next", mail });
	expect(await next.processOne({ jobTypes: ["analyze_email"] })).toBeFalse();
	(await getDb()).update(jobs).set({ nextAttemptAt: new Date(0) }).where(eq(jobs.id, held!.id)).run();
	expect(await next.processOne({ jobTypes: ["analyze_email"] })).toBeTrue();
	expect(await pending()).toMatchObject({ status: "completed", id: held!.id });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "invalid" });
	expect(screenshots).toBe(1);
	expect(analysisCalls).toBe(1);
	expect((await ArtifactsEntity.listForSubmission(id)).map((file) => file.name).sort()).toEqual(["mail.eml", "mail.png"]);
}, 30_000);

test("after a lease expires before parsing, a replacement worker reads private input once and records public evidence", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const job = await AbuseRepository.claimNextJob("lost", -1);
	// Close the connection and discard in-memory state before reading the file with the replacement.
	await resetDatabaseForTesting();
	expect(await AbuseRepository.recoverStaleJobs()).toBe(1);
	await SubmissionsEntity.failRunningEmails();
	const prompts: string[] = [];
	const worker = new AbuseWorker({ owner: "replacement", mail: {
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, prompts),
		renderMail: async () => Buffer.from("fake screenshot"),
	} });
	expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeTrue();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "invalid", data: { kind: "email", email: { subject: "Suspect mail" } } });
	expect(prompts).toHaveLength(2);
	expect((await ArtifactsEntity.listForSubmission(id)).map((file) => file.name).sort()).toEqual(["mail.eml", "mail.png"]);
	expect(await AbuseRepository.latestJobByDedupeKey(job!.dedupeKey!)).toMatchObject({ id: job!.id, status: "completed" });
	expect(await worker.processOne({ jobTypes: ["analyze_email"] })).toBeFalse();
});

test("startup cannot fail another worker's running email or its active analysis run", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const job = await AbuseRepository.claimNextJob("still-alive", 60_000);
	expect(job?.jobType).toBe("analyze_email");
	await SubmissionsEntity.update(id, { status: "running" });
	await AnalysisRunsEntity.create(id, "analysis");

	await AbuseRepository.recoverStaleJobs();
	await SubmissionsEntity.failRunningEmails();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "running" });
	expect(await AnalysisRunsEntity.listForSubmission(id)).toMatchObject([{ status: "running" }]);
	expect(await AbuseRepository.claimNextJob("replacement", 60_000)).toBeUndefined();
});

test("concurrent uploads of the same bytes share one receipt and job, different non-UTF8 inputs remain separate", async () => {
	const upload = async (tail: number) => {
		const formData = new FormData();
		formData.append("file", new File([source, new Uint8Array([tail])], "original.eml"));
		const res = await handleEmailUpload(new Request("http://localhost/api/submissions/email", { method: "POST", body: formData }));
		expect(res.status).toBe(200);
		return (await res.json() as { stream_id: string }).stream_id;
	};
	const [first, second, repeat] = await Promise.all([upload(0x80), upload(0x81), upload(0x80)]);
	expect(first).toBe(repeat);
	expect(second).not.toBe(first);
	const claim = () => AbuseRepository.claimNextJob("worker", 30_000);
	expect(new Set([(await claim())?.payload?.submissionId, (await claim())?.payload?.submissionId])).toEqual(new Set([first, second]));
	expect(await claim()).toBeUndefined();
});
