import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { AbuseRepository } from "../abuse/repository";
import { reportConfirmedEmailPhishing } from "../abuse/submission_reports";
import { jobs } from "../abuse/schema";
import { AbuseWorker } from "../abuse/worker";
import { MAX_RETRIES } from "../abuse/worker/retry";
import { getDb } from "../db";
import { AnalysisRunsEntity } from "../db/entities/analysis_runs";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { emailJobKey } from "../mail/queue";
import { parseMail } from "../mail/ai";
import { cleanPrivateInformation } from "../mail/redaction";
import { mailModel } from "../mail/test_helpers";
import { createEmailSubmissionFromEml, retryEmailAnalysis } from "./email";

useTemporaryDatabase();

const source = [
	"From: sender@example.org", "To: original@example.test", "Subject: Suspect mail",
	"Date: Sat, 26 Dec 2026 10:00:00 +0000", "Message-ID: <local@example.org>", "",
	"https://first.example.org/register", "https://second.example.org/pay",
].join("\r\n");
const onlyMail = { jobTypes: ["analyze_email"] } as const;
const latest = (id: bigint) => AbuseRepository.latestJobByDedupeKey(emailJobKey(id));

async function expire(id: bigint) {
	const job = await latest(id);
	(await getDb()).update(jobs).set({ leaseExpiresAt: new Date(0) }).where(eq(jobs.id, job!.id)).run();
}

test("a reused worker name cannot renew or settle an expired attempt over the new lease", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const first = (await AbuseRepository.claimNextJob("same", 60_000, onlyMail))!;
	await expire(id);
	expect(await AbuseRepository.renewJobLease(first.id, first.leaseOwner!, 60_000)).toBeFalse();
	const next = (await AbuseRepository.claimNextJob("same", 60_000, onlyMail))!;
	expect(next.leaseOwner).not.toBe(first.leaseOwner);
	expect(await AbuseRepository.renewJobLease(first.id, first.leaseOwner!, 60_000)).toBeFalse();
	await AbuseRepository.completeJob(first.id, first.leaseOwner!);
	expect(await latest(id)).toMatchObject({ status: "running", leaseOwner: next.leaseOwner });
	expect(await AbuseRepository.renewJobLease(next.id, next.leaseOwner!, 60_000)).toBeTrue();
});

test("the first rejected renewal cancels the displaced operation without waiting for its execution deadline", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const started = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<boolean>();
	const worker = new AbuseWorker({ owner: "worker", leaseMs: 3000, processJob: async (_job, signal) => {
		signal!.addEventListener("abort", () => stopped.resolve(true), { once: true });
		started.resolve();
		await stopped.promise;
	} });
	const pending = worker.processOne(onlyMail);
	await started.promise;
	await expire(id);
	const replacement = await AbuseRepository.claimNextJob("worker", 60_000, onlyMail);
	const deadline = setTimeout(() => stopped.resolve(false), 2500);
	try {
		expect(await stopped.promise).toBeTrue();
	} finally {
		clearTimeout(deadline);
		await pending;
	}
	expect(await latest(id)).toMatchObject({ status: "running", leaseOwner: replacement!.leaseOwner, retryCount: 0 });
}, 10_000);

test("startup restores an interrupted case with a report and saved mail but no corresponding analysis job", async () => {
	const email = cleanPrivateInformation(await parseMail(source));
	const id = await SubmissionsEntity.create({
		kind: "email", data: { kind: "email", email }, dedupeKey: "orphan-before-handoff", status: "running",
	});
	const { reportId } = await reportConfirmedEmailPhishing({
		submissionId: id, reporter: {}, analysisText: "Synthetic evidence", redactedEml: email.eml,
	});
	await AnalysisRunsEntity.create(id, "classification");
	await SubmissionsEntity.failRunningEmails();
	await SubmissionsEntity.failRunningEmails();
	const prompts: string[] = [];
	const opened: string[] = [];
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, prompts),
		createWebsite: async ({ url }) => { opened.push(url); return { id: BigInt(opened.length) }; },
	} });
	expect(await worker.processOne(onlyMail)).toBeTrue();
	expect(await worker.processOne(onlyMail)).toBeFalse();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "reported" });
	expect(opened).toEqual(["https://first.example.org/register", "https://second.example.org/pay"]);
	expect(prompts).toEqual([]);
	expect(await AnalysisRunsEntity.listForSubmission(id)).toMatchObject([{ status: "failed" }]);
	expect((await AbuseRepository.listReportsForSubmission(id)).map((row) => row.id)).toEqual([reportId]);
});

test("a renderer that finishes after lease takeover cannot replace evidence or start a model call", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const prompts: string[] = [];
	const first = new AbuseWorker({ owner: "worker", mail: {
		analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }, prompts),
		renderMail: async () => {
			started.resolve();
			await release.promise;
			return Buffer.from("stale");
		},
	} });
	const pending = first.processOne(onlyMail);
	try {
		await started.promise;
		expect((await ArtifactsEntity.listForSubmission(id)).map((row) => row.name)).toEqual(["mail.eml"]);
		await expire(id);
		const next = new AbuseWorker({ owner: "worker", mail: {
			analysisClient: mailModel({ verdict: "benign", takedownSites: [] }),
			renderMail: async () => Buffer.from("current"),
		} });
		expect(await next.processOne(onlyMail)).toBeTrue();
	} finally {
		release.resolve();
		await pending;
	}
	const artifacts = await ArtifactsEntity.listForSubmission(id);
	expect(artifacts.map((file) => file.name).sort()).toEqual(["mail.eml", "mail.png"]);
	expect((await ArtifactsEntity.get(artifacts.find((file) => file.kind === "screenshot")!.id))?.blob.toString()).toBe("current");
	expect(prompts).toEqual([]);
	expect(await AbuseRepository.listReportsForSubmission(id)).toHaveLength(0);
}, 10_000);

test("the job records a model run before requesting it so a failed checkpoint costs no model call", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const db = await getDb();
	db.$client.exec("CREATE TRIGGER reject_progress BEFORE UPDATE OF payload ON jobs WHEN new.job_type = 'analyze_email' BEGIN SELECT raise(ABORT, 'temporarily unavailable'); END");
	const prompts: string[] = [];
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, prompts),
		renderMail: async () => Buffer.from("screenshot"),
	} });
	await worker.processOne(onlyMail);
	expect(await latest(id)).toMatchObject({ status: "queued", retryCount: 1 });
	expect(prompts).toEqual([]);
	db.$client.exec("DROP TRIGGER reject_progress");
	db.update(jobs).set({ nextAttemptAt: new Date(0) }).where(eq(jobs.dedupeKey, emailJobKey(id))).run();
	await worker.processOne(onlyMail);
	expect(await latest(id)).toMatchObject({ status: "completed" });
	expect(prompts).toHaveLength(2);
	expect((await AnalysisRunsEntity.listForSubmission(id)).some((run) => run.status === "running")).toBeFalse();
});

test("the final failure and the case state commit together or remain recoverable", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const db = await getDb();
	db.$client.exec("CREATE TRIGGER reject_settlement BEFORE UPDATE OF status ON jobs WHEN new.status = 'failed' BEGIN SELECT raise(ABORT, 'temporarily unavailable'); END");
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "unknown", takedownSites: [] }),
		renderMail: async () => Buffer.from("screenshot"),
	} });
	await expect(worker.processOne(onlyMail)).rejects.toThrow();
	expect(await latest(id)).toMatchObject({ status: "running" });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "running" });
	db.$client.exec("DROP TRIGGER reject_settlement");
	await expire(id);
	await worker.processOne(onlyMail);
	expect(await latest(id)).toMatchObject({ status: "failed" });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "failed" });
});

test("the final execution timeout closes abandoned analysis runs and lets a manual retry claim this case", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const db = await getDb();
	db.update(jobs).set({ retryCount: MAX_RETRIES }).where(eq(jobs.dedupeKey, emailJobKey(id))).run();
	const release = Promise.withResolvers<void>();
	const worker = new AbuseWorker({ externalJobTimeoutMs: 1_000, abortGraceMs: 1, mail: {
		analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }, [], () => release.promise),
		renderMail: async () => Buffer.from("screenshot"),
	} });
	try {
		await worker.processOne(onlyMail);
		await SubmissionsEntity.failRunningEmails();
		expect(await latest(id)).toMatchObject({ status: "failed" });
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "failed" });
		expect(await AnalysisRunsEntity.listForSubmission(id)).toMatchObject([{ status: "failed" }]);
		expect(await retryEmailAnalysis(id)).toEqual({ status: "queued" });
	} finally {
		release.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "queued" });
	expect(await AnalysisRunsEntity.listForSubmission(id)).toMatchObject([{ status: "failed" }]);
	expect(await AbuseRepository.listReportsForSubmission(id)).toHaveLength(0);
	const recovered = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "benign", takedownSites: [] }),
		renderMail: async () => Buffer.from("screenshot"),
	} });
	expect(await recovered.processOne(onlyMail)).toBeTrue();
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "invalid" });
	expect(await latest(id)).toMatchObject({ status: "completed", retryCount: 0 });
}, 10_000);

test("an exhausted worker whose lease was taken over cannot fail the replacement's active analysis run", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const db = await getDb();
	db.update(jobs).set({ retryCount: MAX_RETRIES }).where(eq(jobs.dedupeKey, emailJobKey(id))).run();
	const startedA = Promise.withResolvers<void>();
	const startedB = Promise.withResolvers<void>();
	const releaseB = Promise.withResolvers<void>();
	const stale = new AbuseWorker({
		owner: "worker-a",
		leaseMs: 60_000,
		externalJobTimeoutMs: 1_000,
		abortGraceMs: 1,
		mail: {
			analysisClient: {
				responses: {
					create: () => {
						startedA.resolve();
						return new Promise(() => {});
					},
				},
			} as never,
			renderMail: async () => Buffer.from("screenshot"),
		},
	});
	const replacement = new AbuseWorker({
		owner: "worker-b",
		leaseMs: 60_000,
		mail: {
			analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, [], async (classification) => {
				if (!classification) {
					startedB.resolve();
					await releaseB.promise;
				}
			}),
			renderMail: async () => Buffer.from("screenshot"),
		},
	});
	const pendingA = stale.processOne(onlyMail);
	await startedA.promise;
	await expire(id);
	const pendingB = replacement.processOne(onlyMail);
	try {
		await startedB.promise;
		await pendingA;
		const activeJob = await latest(id);
		expect(activeJob).toMatchObject({ status: "running" });
		expect(activeJob?.leaseOwner).toStartWith("worker-b:");
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "running" });
		expect((await AnalysisRunsEntity.listForSubmission(id)).map((run) => run.status)).toEqual(["failed", "running"]);
	} finally {
		releaseB.resolve();
		await pendingB;
	}
	expect(await latest(id)).toMatchObject({ status: "completed" });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "invalid" });
	expect((await AnalysisRunsEntity.listForSubmission(id)).map((run) => run.status)).toEqual(["failed", "completed", "completed"]);
}, 10_000);

test("a timeout after report delivery preserves the first receipt and offers only the missing link for retry", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const db = await getDb();
	db.update(jobs).set({ retryCount: MAX_RETRIES }).where(eq(jobs.dedupeKey, emailJobKey(id))).run();
	const release = Promise.withResolvers<void>();
	const urls: string[] = [];
	const worker = new AbuseWorker({ externalJobTimeoutMs: 1_000, abortGraceMs: 1, mail: {
		analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }),
		renderMail: async () => Buffer.from("screenshot"),
		createWebsite: async ({ url }) => {
			urls.push(url);
			if (urls.length === 2) await release.promise;
			return { id: BigInt(urls.length), receiptId: "receipt-" + urls.length };
		},
	} });
	try {
		await worker.processOne(onlyMail);
		expect(await latest(id)).toMatchObject({ status: "failed" });
		expect(await SubmissionsEntity.get(id)).toMatchObject({
			status: "reported",
			data: { email: { linkedWebsites: [{ receiptId: "receipt-1" }, { error: expect.any(String) }] } },
		});
		expect(await retryEmailAnalysis(id)).toEqual({ status: "reported", linksQueued: true });
	} finally {
		release.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	await worker.processOne({ jobTypes: ["retry_email_links"] });
	expect(urls).toEqual(["https://first.example.org/register", "https://second.example.org/pay", "https://second.example.org/pay"]);
	expect(await AbuseRepository.listReportsForSubmission(id)).toHaveLength(1);
	expect(await SubmissionsEntity.get(id)).toMatchObject({
		status: "reported", data: { email: { linkedWebsites: [{ receiptId: "receipt-1" }, { receiptId: "receipt-3" }] } },
	});
}, 10_000);

for (const [phase, fault] of [
	["source", "BEFORE INSERT ON artifacts WHEN new.kind = 'eml'"],
	["verdict", "BEFORE UPDATE ON submissions WHEN new.status = 'reported'"],
] as const) {
	test(`a transient ${phase} write failure reschedules work, preserving completed stages and receipts`, async () => {
		const id = await createEmailSubmissionFromEml(source);
		const db = await getDb();
		db.$client.exec(`CREATE TRIGGER reject_write ${fault} BEGIN SELECT raise(ABORT, 'temporarily unavailable'); END`);
		const prompts: string[] = [];
		const opened: string[] = [];
		const worker = new AbuseWorker({ mail: {
			analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }, prompts),
			renderMail: async () => Buffer.from("screenshot"),
			createWebsite: async ({ url }) => { opened.push(url); return { id: BigInt(opened.length) }; },
		} });
		await worker.processOne(onlyMail);
		const interrupted = await latest(id);
		expect(interrupted).toMatchObject({ status: "queued", retryCount: 1 });
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "running" });
		const prior = await AbuseRepository.listReportsForSubmission(id);
		expect(prior).toHaveLength(phase === "verdict" ? 1 : 0);
		if (phase === "verdict") {
			expect(await AbuseRepository.listQueuedJobsForReport(prior[0]!.id)).toMatchObject([
				{ jobType: "resolve_report", reportId: prior[0]!.id },
			]);
		}
		db.$client.exec("DROP TRIGGER reject_write");
		db.update(jobs).set({ nextAttemptAt: new Date(0) }).where(eq(jobs.id, interrupted!.id)).run();
		expect(await worker.processOne(onlyMail)).toBeTrue();
		expect(await latest(id)).toMatchObject({ status: "completed", retryCount: 1 });
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "reported" });
		expect(prompts).toHaveLength(2);
		expect(opened).toEqual(["https://first.example.org/register", "https://second.example.org/pay"]);
		const after = await AbuseRepository.listReportsForSubmission(id);
		expect(after).toHaveLength(1);
		if (prior.length) expect(after[0]!.id).toBe(prior[0]!.id);
		expect(await AbuseRepository.listQueuedJobsForReport(after[0]!.id)).toMatchObject([
			{ jobType: "resolve_report", reportId: after[0]!.id },
		]);
	});
}

for (const late of ["phishing", "benign", "error"] as const) {
	test(`a late ${late} classification cannot change the replacement's verdict, runs, report, evidence, or links`, async () => {
		const id = await createEmailSubmissionFromEml(source);
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const invoked: string[] = [];
		const expected = late === "phishing" ? "benign" : "phishing";
		const worker = (first: boolean) => new AbuseWorker({ owner: "same", mail: {
			analysisClient: mailModel({ verdict: first ? late : expected, takedownSites: [] }, [], async (classification) => {
				if (first && classification) {
					blocked.resolve();
					await release.promise;
					if (late === "error") throw new Error("late classifier failure");
				}
			}),
			renderMail: async () => Buffer.from("screenshot"),
			createWebsite: async ({ url }) => {
				invoked.push((first ? "A " : "B ") + url);
				return { id: BigInt(invoked.length) };
			},
		} });
		const pending = worker(true).processOne(onlyMail);
		try {
			await blocked.promise;
			await expire(id);
			expect(await worker(false).processOne(onlyMail)).toBeTrue();
			expect((await SubmissionsEntity.get(id))?.status).toBe(expected === "phishing" ? "reported" : "invalid");
		} finally {
			release.resolve();
			await pending;
		}
		expect((await SubmissionsEntity.get(id))?.status).toBe(expected === "phishing" ? "reported" : "invalid");
		expect(await AbuseRepository.listReportsForSubmission(id)).toHaveLength(expected === "phishing" ? 1 : 0);
		expect(invoked).toEqual(expected === "phishing" ? ["B https://first.example.org/register", "B https://second.example.org/pay"] : []);
		expect((await ArtifactsEntity.listForSubmission(id)).map((row) => row.name).sort()).toEqual(["mail.eml", "mail.png"]);
		const runs = await AnalysisRunsEntity.listForSubmission(id);
		expect(runs.filter((run) => run.status === "running")).toHaveLength(0);
		expect(runs.filter((run) => run.analysisKind === "classification").map((run) => run.status).sort()).toEqual(["completed", "failed"]);
		expect(await latest(id)).toMatchObject({ status: "completed", retryCount: 0 });
	}, 15_000);
}

for (const completed of [0, 1]) {
	test(`restart after reporting and ${completed} recorded handoffs resumes only the outstanding links`, async () => {
		const id = await createEmailSubmissionFromEml(source);
		const stalled = Promise.withResolvers<void>();
		const letFinish = Promise.withResolvers<void>();
		const prompts: string[] = [];
		const oldVisits: string[] = [];
		const newVisits: string[] = [];
		const first = new AbuseWorker({ owner: "worker", mail: {
			analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }, prompts),
			renderMail: async () => Buffer.from("initial screenshot"),
			createWebsite: async ({ url }) => {
				oldVisits.push(url);
				if (oldVisits.length > completed) {
					stalled.resolve();
					await letFinish.promise;
					return { id: 501n, receiptId: "stale" };
				}
				return { id: 502n, receiptId: "first" };
			},
		} });
		const next = new AbuseWorker({ owner: "worker", mail: {
			analysisClient: mailModel({ verdict: "benign", takedownSites: [] }, prompts),
			createWebsite: async ({ url }) => {
				newVisits.push(url);
				return { id: 600n + BigInt(newVisits.length), receiptId: "new" };
			},
		} });
		const pending = first.processOne(onlyMail);
		const urls = ["https://first.example.org/register", "https://second.example.org/pay"];
		try {
			await stalled.promise;
			const report = await AbuseRepository.getReportForSubmission(id);
			expect(report).toBeDefined();
			await expire(id);
			await AbuseRepository.recoverStaleJobs();
			await SubmissionsEntity.failRunningEmails();
			expect(await next.processOne(onlyMail)).toBeTrue();
			expect(newVisits).toEqual(urls.slice(completed));
			expect((await AbuseRepository.listReportsForSubmission(id)).map((r) => r.id)).toEqual([report!.id]);
		} finally {
			letFinish.resolve();
			await pending;
		}
		expect(prompts).toHaveLength(2);
		expect(oldVisits).toEqual(urls.slice(0, completed + 1));
		const saved = await SubmissionsEntity.get(id);
		expect(saved?.status).toBe("reported");
		if (saved?.data.kind !== "email") throw new Error("Missing case.");
		expect(saved.data.email?.linkedWebsites?.map((link) => "receiptId" in link && link.receiptId)).toEqual(completed ? ["first", "new"] : ["new", "new"]);
	}, 15_000);
}
