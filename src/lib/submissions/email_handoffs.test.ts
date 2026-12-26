import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { jobs } from "../abuse/schema";
import { POST as retry } from "@/app/api/submissions/[id]/retry/route";
import { AbuseRepository } from "../abuse/repository";
import { AbuseWorker } from "../abuse/worker";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { mailModel } from "../mail/test_helpers";
import { emailJobKey } from "../mail/queue";
import { createEmailSubmissionFromEml } from "./email";

useTemporaryDatabase();

const links = ["https://first.example.org/register", "https://second.example.org/pay"];
const source = [
	"From: sender@example.org", "To: original@example.test", "Subject: Suspect mail",
	"Date: Sat, 26 Dec 2026 10:00:00 +0000", "Message-ID: <local@example.org>", "",
	...links,
].join("\r\n");

const repeat = (id: bigint) => retry(new Request("http://localhost", { method: "POST" }), {
	params: Promise.resolve({ id: id.toString() }),
});

test("a stale link retry cannot replace the winning receipt or reopen the next link", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const first = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "takedown_request", takedownSites: links }),
		renderMail: async () => Buffer.from("screenshot"),
		createWebsite: async () => { throw new Error("temporary handoff failure"); },
	} });
	await first.processOne({ jobTypes: ["analyze_email"] });
	expect((await repeat(id)).status).toBe(200);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lateAttempts: string[] = [];
	const retryJobs = { jobTypes: ["retry_email_links"] } as const;
	const blocked = new AbuseWorker({ owner: "same", mail: {
		createWebsite: async ({ url }) => {
			lateAttempts.push(url);
			started.resolve();
			await release.promise;
			return { id: 700n, receiptId: "stale" };
		},
	} });
	const replacement = new AbuseWorker({ owner: "same", mail: {
		createWebsite: async ({ url }) => ({ id: BigInt(links.indexOf(url) + 1), receiptId: "current" }),
	} });
	const pending = blocked.processOne(retryJobs);
	try {
		await started.promise;
		(await getDb()).update(jobs).set({ leaseExpiresAt: new Date(0) }).where(eq(jobs.dedupeKey, emailJobKey(id, "retry_email_links"))).run();
		expect(await replacement.processOne(retryJobs)).toBeTrue();
	} finally {
		release.resolve();
		await pending;
	}
	const updated = await SubmissionsEntity.get(id);
	expect(updated).toMatchObject({
		status: "collected", data: { email: { linkedWebsites: [{ receiptId: "current" }, { receiptId: "current" }] } },
	});
	expect(lateAttempts).toEqual([links[0]!]);
}, 10_000);

for (const opened of [0, 1]) {
	test(`a takedown request with ${opened} of two cases opened says exactly how many failed and retries just those`, async () => {
		const id = await createEmailSubmissionFromEml(source);
		const urls: string[] = [];
		const prompts: string[] = [];
		const worker = new AbuseWorker({ mail: {
			analysisClient: mailModel({ verdict: "takedown_request", takedownSites: links }, prompts),
			renderMail: async () => Buffer.from("screenshot"),
			createWebsite: async ({ url }) => {
				urls.push(url);
				if (urls.length <= links.length && urls.length > opened) throw new Error("could not save case");
				return { id: BigInt(urls.length) };
			},
		} });
		await worker.processOne({ jobTypes: ["analyze_email"] });
		expect(await SubmissionsEntity.get(id)).toMatchObject({
			status: opened ? "collected" : "failed",
			info: opened ? "1 of 2 links has a case. Retry the remaining link." : "0 of 2 links have a case. Retry the remaining 2 links.",
		});
		expect((await repeat(id)).status).toBe(200);
		await worker.processOne({ jobTypes: ["retry_email_links"] });
		expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "collected", info: expect.stringContaining("2 links") });
		expect(prompts).toHaveLength(2);
		expect(urls).toEqual([...links, ...links.slice(opened)]);
		expect(await AbuseRepository.listReportsForSubmission(id)).toEqual([]);
	});
}

test("a reported email retries only failed links, preserving receipts and the original report", async () => {
	const id = await createEmailSubmissionFromEml(source);
	const prompts: string[] = [];
	const opened: string[] = [];
	const worker = new AbuseWorker({ mail: {
		analysisClient: mailModel({ verdict: "phishing", takedownSites: [] }, prompts),
		renderMail: async () => Buffer.from("screenshot"),
		createWebsite: async ({ url }) => {
			opened.push(url);
			if (opened.length === 2) throw new Error("failed after first handoff");
			return { id: 700n + BigInt(opened.length), receiptId: "receipt-" + opened.length };
		},
	} });
	await worker.processOne({ jobTypes: ["analyze_email"] });
	const originalReport = await AbuseRepository.getReportForSubmission(id);
	expect(originalReport).toBeDefined();
	expect(await SubmissionsEntity.get(id)).toMatchObject({
		status: "reported",
		data: { email: { linkedWebsites: [{ url: links[0], receiptId: "receipt-1" }, { url: links[1], error: expect.any(String) }] } },
	});

	const replies = await Promise.all([repeat(id), repeat(id)]);
	expect(replies.map((res) => res.status).sort()).toEqual([200, 409]);
	expect(await replies.find((res) => res.ok)!.json()).toEqual({ ok: true, status: "reported", linksQueued: true });
	expect(await SubmissionsEntity.get(id)).toMatchObject({ status: "reported", data: { email: { retryingLinks: true } } });
	expect(await worker.processOne({ jobTypes: ["retry_email_links"] })).toBeTrue();
	expect(await worker.processOne({ jobTypes: ["retry_email_links"] })).toBeFalse();
	const saved = await SubmissionsEntity.get(id);
	expect(saved?.status).toBe("reported");
	if (saved?.data.kind !== "email") throw new Error("missing email");
	expect(saved.data.email?.retryingLinks).toBeUndefined();
	expect(saved.data.email?.linkedWebsites).toEqual([
		{ url: links[0], submissionId: "701", receiptId: "receipt-1" },
		{ url: links[1], submissionId: "703", receiptId: "receipt-3" },
	]);
	expect(opened).toEqual([...links, links[1]!]);
	expect(prompts).toHaveLength(2);
	expect((await AbuseRepository.listReportsForSubmission(id)).map((r) => r.id)).toEqual([originalReport!.id]);
	expect((await repeat(id)).status).toBe(409);
});
