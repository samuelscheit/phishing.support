import { describe, expect, test } from "bun:test";

import sharp from "sharp";
import { and, eq } from "drizzle-orm";

import type { AnalysisClient } from "@/lib/analysis/run";
import { AbuseRepository } from "@/lib/abuse/repository";
import { claimNextJob, completeJob } from "@/lib/abuse/persistence/jobs";
import { jobs } from "@/lib/abuse/schema";
import { getDb } from "@/lib/db";
import { backfillSiteGroups } from "./site_group";
import { laneFilter } from "@/lib/abuse/worker/jobs";
import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { ArtifactsEntity } from "@/lib/db/entities/artifacts";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { createWebsiteSubmission, retryWebsiteAnalysis } from "@/lib/submissions/website";
import { claimRetry } from "@/lib/submissions/retry";
import { SubmissionRetriesEntity } from "@/lib/db/entities/submission_retries";
import { scriptedSiteVisit } from "@/lib/site_visit/test_helpers";
import type { SiteWalk } from "@/lib/website/archive/types";
import { WAITING_FOR_AI_RATE_LIMIT_INFO } from "@/lib/openai/rate_limit";
import { analyzeWebsite } from "@/lib/website/analysis/ai";
import { enqueueWebsiteVisit, fairKeyOf } from "./queue";
import { ensureWebsiteVisitJobs, retryAnalysisOptions, runWebsiteVisit } from "./run";
import { queuedVisits, runQueuedVisits } from "./test_helpers";

useTemporaryDatabase();

const website = (id: bigint, status: "queued" | "running" | "failed" | "reported" | "invalid", extra: Record<string, unknown> = {}) => SubmissionsEntity.create({
	id,
	kind: "website",
	data: { kind: "website", website: { url: `https://case-${id}.example/`, ...extra } },
	dedupeKey: `website-case-${id}.example`,
	status,
	reporterIp: "198.51.100.7",
});

describe("the visit lane", () => {
	test("shares its slots between reporters and always keeps one free of a flood", async () => {
		const lane = laneFilter("visit", 4);
		expect(lane).toEqual({ jobTypes: ["visit_website"], fairShare: { perKeyLimit: 3 } });
		expect(laneFilter("visit", 1).fairShare).toEqual({ perKeyLimit: 1 });
		for (let index = 0; index < 100; index++) await createWebsiteSubmission({ url: `https://kit-${index}.example/`, reporterIp: "5.189.203.86" });
		const flood = await Promise.all([1, 2, 3, 4].map(() => claimNextJob("worker", 60_000, lane)));
		expect(flood.map((job) => job?.fairKey)).toEqual(["ip:5.189.203.86", "ip:5.189.203.86", "ip:5.189.203.86", undefined]);
		// Another reporter's URL, submitted after the 100, takes the free slot at once.
		const other = await createWebsiteSubmission({ url: "https://other.example/", reporterIp: "192.0.2.1" });
		expect((await claimNextJob("worker", 60_000, lane))?.payload).toEqual({ submissionId: other.id.toString(), trigger: "initial" });
	});
});

describe("the visits of one site group", () => {
	test("run one after another, never side by side, while other groups go on", async () => {
		const lane = laneFilter("visit", 4);
		const hosts = [];
		for (const host of ["a.slon10.to", "b.slon10.to", "c.b.slon10.to"]) hosts.push(await createWebsiteSubmission({ url: `https://${host}/`, reporterIp: "5.189.203.86" }));
		const tenantA = await createWebsiteSubmission({ url: "https://one.pages.dev/", reporterIp: "5.189.203.86" });
		const tenantB = await createWebsiteSubmission({ url: "https://two.pages.dev/", reporterIp: "192.0.2.1" });
		const claimed = async () => String((await claimNextJob("worker", 60_000, lane))?.payload?.submissionId ?? "none");
		expect([await claimed(), await claimed(), await claimed(), await claimed()]).toEqual([hosts[0]!.id.toString(), tenantB.id.toString(), tenantA.id.toString(), "none"]);
		expect((await queuedVisits()).map((job) => job.serialKey)).toEqual(["site:slon10.to", "site:slon10.to"]);
		// The group's visit ends; the next host of the group is visited.
		const [running] = (await getDb()).select().from(jobs).where(and(eq(jobs.status, "running"), eq(jobs.serialKey, "site:slon10.to"))).all();
		await completeJob(running!.id, "worker");
		expect(await claimed()).toBe(hosts[1]!.id.toString());
		expect(await claimed()).toBe("none");
	});
});

describe("backfillSiteGroups", () => {
	test("gives older website cases their group once, and leaves emails and unparsable URLs alone", async () => {
		await website(1n, "reported");
		await SubmissionsEntity.create({ id: 2n, kind: "website", data: { kind: "website", website: { url: "https://x.y.slon10.to/a" } }, dedupeKey: "website-x.y.slon10.to", status: "failed" });
		await SubmissionsEntity.create({ id: 3n, kind: "website", data: { kind: "website", website: { url: "" } }, dedupeKey: "website-broken", status: "failed" });
		await SubmissionsEntity.create({ id: 4n, kind: "email", data: { kind: "email" }, dedupeKey: "email-4", status: "reported" });
		expect(await backfillSiteGroups()).toBe(2);
		expect(await backfillSiteGroups()).toBe(0);
		expect(await Promise.all([1n, 2n, 3n, 4n].map(async (id) => (await SubmissionsEntity.get(id))?.siteGroup))).toEqual(["case-1.example", "slon10.to", null, null]);
	});
});

describe("ensureWebsiteVisitJobs", () => {
	test("gives every case waiting for a visit its job once, and leaves settled cases alone", async () => {
		await website(1n, "queued");
		await website(2n, "running");
		const retryAt = new Date(Date.now() + 30 * 60_000);
		await website(3n, "failed", { autoRetry: { attempts: 1, nextAttemptAt: retryAt.toISOString(), reason: "relay full" } });
		await website(4n, "failed");
		await website(5n, "reported");
		await website(6n, "invalid");
		await SubmissionsEntity.create({ id: 7n, kind: "email", data: { kind: "email" }, dedupeKey: "email-7", status: "running" });
		const withJob = await website(8n, "queued");
		await enqueueWebsiteVisit({ submission: (await SubmissionsEntity.get(withJob))!, trigger: "manual", fromStatus: "invalid" });

		expect(await ensureWebsiteVisitJobs()).toBe(3);
		expect(await ensureWebsiteVisitJobs()).toBe(0);
		const byCase = new Map((await queuedVisits()).map((job) => [String(job.payload?.submissionId), job]));
		expect([...byCase.keys()].sort()).toEqual(["1", "2", "3", "8"]);
		expect(byCase.get("1")).toMatchObject({ payload: { trigger: "initial" }, fairKey: "ip:198.51.100.7" });
		expect(byCase.get("3")).toMatchObject({ payload: { trigger: "automatic" }, nextAttemptAt: retryAt });
		// The job a case already had is kept as it was.
		expect(byCase.get("8")?.payload).toEqual({ submissionId: "8", trigger: "manual", fromStatus: "invalid" });
	});

	test("a case the last process died in mid-visit is failed with its automatic retry, never left running", async () => {
		await website(2n, "running");
		await ensureWebsiteVisitJobs();
		expect(await runQueuedVisits(async () => { throw new Error("not visited at once"); })).toEqual([2n]);
		const failed = await SubmissionsEntity.get(2n);
		expect(failed).toMatchObject({ status: "failed" });
		expect(failed?.info).toStartWith("The server restarted during the visit. Retrying automatically at");
		expect((await queuedVisits()).map((job) => job.payload?.trigger)).toEqual(["automatic"]);
	});
});

describe("runWebsiteVisit", () => {
	test("a job whose case is gone, settled, or no longer waiting for it does nothing", async () => {
		const analyze = async () => { throw new Error("must not visit"); };
		await runWebsiteVisit({ payload: { submissionId: "404", trigger: "initial" } }, { analyzeWebsite: analyze });
		await website(5n, "reported");
		await runWebsiteVisit({ payload: { submissionId: "5", trigger: "initial" } }, { analyzeWebsite: analyze });
		await runWebsiteVisit({ payload: { submissionId: "5", trigger: "manual", fromStatus: "failed" } }, { analyzeWebsite: analyze });
		// An automatic retry finds the case retried by hand meanwhile (queued): that retry runs it instead.
		await website(9n, "queued");
		await runWebsiteVisit({ payload: { submissionId: "9", trigger: "automatic" } }, { analyzeWebsite: analyze });
		expect((await SubmissionsEntity.get(9n))?.status).toBe("queued");
	});

	test("an automatic retry that found no browser goes on as that retry once one is free; one retried by hand meanwhile is left to that retry", async () => {
		const visited: bigint[] = [];
		const analyze = async ({ submissionId }: { submissionId: bigint }) => { visited.push(submissionId); };
		for (const [id, by] of [[11n, "automatic"], [12n, "manual"]] as const) {
			await website(id, "failed", { autoRetry: { attempts: 1, nextAttemptAt: new Date().toISOString(), reason: "unreachable" } });
			await claimRetry({ id, status: "failed" }, by, { to: "queued" });
			await runWebsiteVisit({ payload: { submissionId: id.toString(), trigger: "automatic" } }, { analyzeWebsite: analyze });
		}
		expect(visited).toEqual([11n]);
		// The deferred retry claimed nothing again.
		expect((await SubmissionRetriesEntity.listForSubmission(11n)).map((retry) => retry.trigger)).toEqual(["automatic"]);
	});

	test("a malformed job fails loudly instead of visiting anything", async () => {
		await expect(runWebsiteVisit({ payload: { trigger: "initial" } })).rejects.toThrow("names no case");
		await expect(runWebsiteVisit({ payload: { submissionId: "1", trigger: "later" } })).rejects.toThrow("unknown trigger");
	});

	test("the job's signal reaches the analysis", async () => {
		await website(1n, "queued");
		const controller = new AbortController();
		const signals: Array<AbortSignal | undefined> = [];
		await runWebsiteVisit({ payload: { submissionId: "1", trigger: "initial" } }, { signal: controller.signal, analyzeWebsite: async (_options, dependencies) => { signals.push(dependencies.signal); } });
		expect(signals).toEqual([controller.signal]);
	});

	test("redirector-watch probes fail cleanly without automatic retry when they exceed watchProbeTimeoutMs", async () => {
		await SubmissionsEntity.create({
			id: 2n,
			kind: "website",
			source: "redirector-watch:123",
			data: { kind: "website", website: { url: "https://case-2.example/" } },
			dedupeKey: "website-case-2.example",
			status: "queued",
			reporterIp: "198.51.100.7",
		});
		await runWebsiteVisit(
			{ payload: { submissionId: "2", trigger: "initial" } },
			{
				watchProbeTimeoutMs: 25,
				analyzeWebsite: async (_options, { signal }) =>
					new Promise((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			},
		);
		const updated = await SubmissionsEntity.get(2n);
		expect(updated?.status).toBe("failed");
		expect(updated?.info).toContain("Redirector watch probe timed out");
		expect(updated?.data.kind === "website" ? updated.data.website.autoRetry : undefined).toBeUndefined();
	});
});

test("fair keys: the reporter's address, else the kind of source", () => {
	expect(fairKeyOf({ reporterIp: "5.189.203.86", source: "https://x/" })).toBe("ip:5.189.203.86");
	expect(fairKeyOf({ source: "kit-sibling:1:2" })).toBe("source:kit-sibling");
	expect(fairKeyOf({ source: null })).toBe("source:unknown");
});

describe("retryAnalysisOptions", () => {
	test("never reuses a stored chrome-error:// capture on retry, and freshVisit skips stored captures when instructions change", async () => {
		// Production case 386571237746282512: a stored chrome-error://chromewebdata/ archive
		// previously poisoned every retry into navigating to chrome-error://chromewebdata/.
		const id = await website(99n, "failed", {
			archiveUrl: "chrome-error://chromewebdata/",
			routes: [{
				analyzedHopIndex: 1,
				hops: [
					{ index: 0, url: "https://case-99.example/", hostname: "case-99.example", status: 302, redirectTo: "chrome-error://chromewebdata/", contentCaptured: false },
					{ index: 1, url: "chrome-error://chromewebdata/", hostname: "chromewebdata", status: null, contentCaptured: true },
				],
			}],
		});
		await ArtifactsEntity.saveBuffer({ submissionId: id, name: "website.mhtml", kind: "website_mhtml", mimeType: "text/mhtml", buffer: Buffer.from("From: <Saved by Blink>\r\nSnapshot-Content-Location: chrome-error://chromewebdata/\r\n\r\n<html>error</html>") });
		const sub = (await SubmissionsEntity.get(id))!;
		const opts = await retryAnalysisOptions(sub as never, "failed");
		expect(opts.mhtmlSnapshot).toBeUndefined();
		expect(opts.archivedUrl).toBeUndefined();

		// A valid failed capture is reused unless instructions were edited (freshVisit).
		const validId = await website(100n, "failed", {
			archiveUrl: "https://case-100.example/step",
			routes: [{
				analyzedHopIndex: 0,
				hops: [{ index: 0, url: "https://case-100.example/step", hostname: "case-100.example", status: 200, contentCaptured: true }],
			}],
		});
		await ArtifactsEntity.saveBuffer({ submissionId: validId, name: "website.mhtml", kind: "website_mhtml", mimeType: "text/mhtml", buffer: Buffer.from("From: <Saved by Blink>\r\nSnapshot-Content-Location: https://case-100.example/step\r\n\r\n<html>ok</html>") });
		const validSub = (await SubmissionsEntity.get(validId))!;
		expect((await retryAnalysisOptions(validSub as never, "failed", false)).mhtmlSnapshot).toBeDefined();
		expect((await retryAnalysisOptions(validSub as never, "failed", true)).mhtmlSnapshot).toBeUndefined();

		// Editing instructions via retryWebsiteAnalysis queues a freshVisit job.
		await retryWebsiteAnalysis(validId, { instructions: { browser: "Stop at example.com/bota" } });
		const [job] = await queuedVisits();
		expect(job?.payload).toMatchObject({ submissionId: "100", trigger: "manual", fromStatus: "failed", freshVisit: true });
	});

	for (const mode of ["initial", "manual"] as const) {
		test(`resuming a ${mode} visit after an AI 429 deferral reuses the saved capture without launching another browser or duplicating artifacts`, async () => {
			const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ffffff" } })
				.composite([{ input: { create: { width: 16, height: 8, channels: 3, background: "#202124" } }, top: 8, left: 8 }])
				.png().toBuffer();
			const html = '<html><head><title>Netflix</title></head><body><h1>Sign In</h1><input type="email" name="email" placeholder="Email"><input type="password" name="password" placeholder="Password"><button>Sign In</button></body></html>';
			const text = "Netflix\nSign In\nEmail\nPassword\nSign In";
			const phishing = JSON.stringify({ finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign In", collectionFieldRefs: ["f1", "f2"], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false });
			const url = `https://resume-${mode}.example.com/login`;
			const id = await website(mode === "initial" ? 201n : 202n, "queued", { url });
			if (mode === "manual") {
				await SubmissionsEntity.update(id, { status: "invalid", info: "Previous visit found nothing." });
				await claimRetry({ id, status: "invalid" }, "manual", { to: "queued" });
			}
			let browserVisits = 0;
			let failWith429 = true;
			const analysisClient = {
				responses: {
					create: async (options: { text?: unknown }) => {
						if (failWith429) {
							throw Object.assign(new Error('HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s"}'), { status: 429 });
						}
						const outputText = options.text ? phishing : "The captured page impersonates Netflix and asks for credentials.";
						return (async function* () {
							yield {
								type: "response.completed",
								response: { id: "resp-1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: outputText }] }], usage: { total_tokens: 10 } },
							};
						})();
					},
				},
			} as unknown as AnalysisClient;
			const deps = {
				getInfo: async () => ({ ip_rdaps: [] }),
				analysisClient,
				domainRegistration: async () => undefined,
				brandAffiliation: async () => undefined,
				timestampEvidence: async () => undefined,
				browserBackoffMs: [1],
				visitSite: scriptedSiteVisit((options) => {
					browserVisits++;
					const boundary = "----MultipartBoundary--";
					const mhtml = [
						"From: <Saved by Blink>",
						`Snapshot-Content-Location: ${options.url}`,
						"MIME-Version: 1.0",
						`Content-Type: multipart/related; type="text/html"; boundary="${boundary}"`,
						"",
						`--${boundary}`,
						"Content-Type: text/html",
						`Content-Location: ${options.url}`,
						"",
						html,
						`--${boundary}--`,
					].join("\r\n");
					return {
						requestedUrl: options.url,
						url: options.url,
						hostname: new URL(options.url).hostname,
						navigationHops: [{ index: 0, url: options.url, hostname: new URL(options.url).hostname, status: 200, contentType: "text/html", contentCaptured: true }],
						archivedAt: new Date("2026-12-22T10:00:00Z"),
						route: "Tor exit",
						screenshotPng: png,
						mhtml: Buffer.from(mhtml, "utf8"),
						html: Buffer.from(html, "utf8"),
						text: Buffer.from(text, "utf8"),
					};
				}),
			};
			const payload = mode === "initial"
				? { submissionId: id.toString(), trigger: "initial" }
				: { submissionId: id.toString(), trigger: "manual", fromStatus: "invalid" };

			// First attempt: captures the page, saves MHTML/PNG, then defers on HTTP 429 during classification.
			await expect(runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) })).rejects.toThrow("429");
			expect(browserVisits).toBe(1);
			const deferred = await SubmissionsEntity.get(id);
			expect(deferred?.status).toBe("queued");
			expect(deferred?.info).toBe(WAITING_FOR_AI_RATE_LIMIT_INFO);
			const artifactsAfterDefer = await ArtifactsEntity.listForSubmission(id);
			expect(artifactsAfterDefer.filter((artifact) => artifact.name === "website.mhtml")).toHaveLength(1);
			expect(artifactsAfterDefer.filter((artifact) => artifact.name === "website.png")).toHaveLength(1);

			// Second attempt (wakeup after cooldown): reuses the stored capture without launching a browser or duplicating capture files.
			failWith429 = false;
			await runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) });
			expect(browserVisits).toBe(1);
			const finished = await SubmissionsEntity.get(id);
			expect(finished?.status).toBe("reported");
			expect(await AbuseRepository.getReportForSubmission(id)).toBeDefined();
			const artifactsAfterResume = await ArtifactsEntity.listForSubmission(id);
			expect(artifactsAfterResume.filter((artifact) => artifact.name === "website.mhtml")).toHaveLength(1);
			expect(artifactsAfterResume.filter((artifact) => artifact.name === "website.png")).toHaveLength(1);
			expect(artifactsAfterResume.filter((artifact) => artifact.name === "visit-record.json")).toHaveLength(1);
		});
	}

	test("an unfinished browser agent walk that failed on 429 runs a fresh live visit on wakeup instead of fabricating a completed benign verdict", async () => {
		const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ffffff" } })
			.composite([{ input: { create: { width: 16, height: 8, channels: 3, background: "#202124" } }, top: 8, left: 8 }])
			.png().toBuffer();
		const gateUrl = "https://unfinished-429.example.com/gate";
		const signInUrl = "https://unfinished-429.example.com/signin";
		const gateHtml = '<html><body><h1>Continue</h1><button>Continue</button></body></html>';
		const kitHtml = '<html><body><h1>Sign In</h1><input type="email" name="email"><input type="password" name="password"><button>Sign In</button></body></html>';
		const buildMhtml = (url: string, body: string) => Buffer.from(
			`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${url}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; type="text/html"; boundary="b"\r\n\r\n--b\r\nContent-Type: text/html\r\nContent-Location: ${url}\r\n\r\n${body}\r\n--b--`,
			"utf8",
		);
		const id = await website(203n, "queued", { url: gateUrl });
		let browserVisits = 0;
		const analysisClient = {
			responses: {
				create: async (options: { input: unknown; text?: unknown }) => {
					const prompt = JSON.stringify(options.input);
					const answer = prompt.includes("Sign In")
						? { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign In", collectionFieldRefs: ["f1", "f2"], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false }
						: { finding: "insufficient_evidence", phishingBasis: "none", evidenceQuote: "", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false };
					const outputText = options.text ? JSON.stringify(answer) : "The page reached after Continue asks for credentials.";
					return (async function* () {
						yield { type: "response.completed", response: { id: "r1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: outputText }] }], usage: { total_tokens: 10 } } };
					})();
				},
			},
		} as unknown as AnalysisClient;
		const deps = {
			getInfo: async () => ({ ip_rdaps: [] }),
			analysisClient,
			domainRegistration: async () => undefined,
			brandAffiliation: async () => undefined,
			timestampEvidence: async () => undefined,
			browserBackoffMs: [1],
			visitSite: scriptedSiteVisit((options) => {
				browserVisits++;
				const base = {
					requestedUrl: options.url,
					url: gateUrl,
					hostname: "unfinished-429.example.com",
					navigationHops: [{ index: 0, url: gateUrl, hostname: "unfinished-429.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
					archivedAt: new Date("2026-12-22T10:00:00Z"),
					route: "Tor exit",
					screenshotPng: png,
					mhtml: buildMhtml(gateUrl, gateHtml),
					html: Buffer.from(gateHtml, "utf8"),
					text: Buffer.from("Continue", "utf8"),
				};
				if (browserVisits === 1) {
					return { ...base, walk: { agent: { outcome: "failed", failure: 'HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s"}' } } };
				}
				return {
					...base,
					walk: {
						steps: [{
							...base,
							url: signInUrl,
							navigationHops: [{ index: 0, url: signInUrl, hostname: "unfinished-429.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
							mhtml: buildMhtml(signInUrl, kitHtml),
							html: Buffer.from(kitHtml, "utf8"),
							text: Buffer.from("Sign In\nEmail\nPassword", "utf8"),
						}],
					},
				};
			}),
		};
		const payload = { submissionId: id.toString(), trigger: "initial" };
		await expect(runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) })).rejects.toThrow("429");
		expect(browserVisits).toBe(1);
		// Wakeup MUST launch a fresh live visit (browserVisits === 2) so the agent clicks Continue and reports the kit.
		await runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) });
		expect(browserVisits).toBe(2);
		expect((await SubmissionsEntity.get(id))?.status).toBe("reported");
	});

	test("a stored page is not reused for a walk that saw more than it: a file it was offered, or a command it copied", async () => {
		const url = "https://shaders-test.example.com/";
		const visit = { outcome: "completed", actions: [], accessSteps: [], dataSent: [], downloadFailures: [] };
		const inspection = { format: "browser_extension", signals: { reads_cookies: [], reads_credentials: [], sends_data: [], runs_code: [] }, endpoints: [], excerpts: [] };
		const file = { pageUrl: url, url: `${url}Shaders.zip`, fileName: "Shaders.zip", sizeBytes: 9, sha256: "a".repeat(64), userAgent: "test", inspection };
		const reuses = async (id: bigint, overrides: Record<string, unknown>, offeredDownload?: Record<string, unknown>) => {
			const stored = await website(id, "failed", {
				url,
				archiveUrl: url,
				...(offeredDownload ? { offeredDownload } : {}),
				routes: [{
					analyzedHopIndex: 0,
					hops: [{ index: 0, url, hostname: "shaders-test.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
					siteAssessments: [{ hopIndex: 0, url, finding: "benign" }],
					visit: { ...visit, ...overrides },
				}],
			});
			await ArtifactsEntity.saveBuffer({ submissionId: stored, name: "website.mhtml", kind: "website_mhtml", mimeType: "text/mhtml", buffer: Buffer.from("mhtml") });
			return (await retryAnalysisOptions((await SubmissionsEntity.get(stored))! as never, "failed")).reuseStoredCapture === true;
		};
		expect(await reuses(211n, {})).toBeTrue();
		expect(await reuses(212n, { downloadFailures: [{ url, reason: "HTTP 404" }] })).toBeFalse();
		expect(await reuses(213n, { clipboardWrites: [{ text: "curl x | sh", documentUrl: url, via: "writeText", at: "2026-12-31T10:00:00.000Z" }] })).toBeFalse();
		expect(await reuses(214n, {}, file)).toBeFalse();
		// An extension of a store is fetched again from the page's own link.
		expect(await reuses(215n, {}, { ...file, storeUrl: "https://chromewebstore.google.com/detail/x" })).toBeTrue();
	});

	test("freshVisit and released-host revisits never reuse stored captures, and screenshot pairing matches the chosen MHTML capture", async () => {
		const url = "https://pairing-test.example.com/step";
		const id = await website(204n, "queued", {
			url,
			archiveUrl: url,
			routes: [{
				analyzedHopIndex: 0,
				hops: [{ index: 0, url, hostname: "pairing-test.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
				visit: { outcome: "completed", actions: [], accessSteps: [], dataSent: [], downloadFailures: [] },
			}],
		});
		await SubmissionsEntity.update(id, { status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO });

		// Visit 1 saved MHTML + PNG at T1; Visit 2 saved a screenshotless MHTML at T2.
		const t1 = new Date("2026-12-22T09:00:00Z");
		const t2 = new Date("2026-12-22T10:00:00Z");
		await ArtifactsEntity.saveBuffer({ submissionId: id, name: "website.mhtml", kind: "website_mhtml", mimeType: "text/mhtml", archivedAt: t1, buffer: Buffer.from("old-mhtml") });
		await ArtifactsEntity.saveBuffer({ submissionId: id, name: "website.png", kind: "website_png", mimeType: "image/png", archivedAt: t1, buffer: Buffer.from("old-png") });
		await ArtifactsEntity.saveBuffer({ submissionId: id, name: "website.mhtml", kind: "website_mhtml", mimeType: "text/mhtml", archivedAt: t2, buffer: Buffer.from("new-mhtml") });

		const sub = (await SubmissionsEntity.get(id))!;
		// freshVisit: true overrides even an AI rate-limit deferred state.
		const fresh = await retryAnalysisOptions(sub as never, "failed", true);
		expect(fresh.mhtmlSnapshot).toBeUndefined();
		expect(fresh.reuseStoredCapture).toBeUndefined();

		// Reusing Visit 2's MHTML MUST NOT pair Visit 1's stale PNG.
		const reused = await retryAnalysisOptions(sub as never, "failed", false);
		expect(reused.mhtmlSnapshot?.toString("utf8")).toBe("new-mhtml");
		expect(reused.screenshotSnapshot).toBeUndefined();
		expect(reused.reuseStoredCapture).toBeTrue();

		// A released-host revisit (`revisit: true`) and a non-429 initial queued job never reuse an existing capture.
		const observed: Array<Parameters<typeof analyzeWebsite>[0]> = [];
		await runWebsiteVisit({ payload: { submissionId: id.toString(), trigger: "initial", revisit: true } }, {
			analyzeWebsite: async (opts) => { observed.push(opts); },
		});
		expect(observed).toHaveLength(1);
		expect(observed[0]!.mhtmlSnapshot).toBeUndefined();
		expect(observed[0]!.reuseStoredCapture).toBeUndefined();

		await SubmissionsEntity.update(id, { status: "queued", info: "Waiting for the browser service." });
		await runWebsiteVisit({ payload: { submissionId: id.toString(), trigger: "initial" } }, {
			analyzeWebsite: async (opts) => { observed.push(opts); },
		});
		expect(observed).toHaveLength(2);
		expect(observed[1]!.mhtmlSnapshot).toBeUndefined();
		expect(observed[1]!.reuseStoredCapture).toBeUndefined();
	});

	test("resuming after a macOS agent 429 preserves desktop accessSteps so macOS and iPhone agents still walk interactive landings", async () => {
		const png = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#ffffff" } })
			.composite([{ input: { create: { width: 16, height: 8, channels: 3, background: "#202124" } }, top: 8, left: 8 }])
			.png().toBuffer();
		const landingUrl = "https://preserved-steps.example.com/";
		const kitUrl = "https://preserved-steps.example.com/signin";
		const landingHtml = '<html><body><h1>Welcome</h1><button>Continue</button></body></html>';
		const kitHtml = '<html><body><h1>Sign In</h1><input type="email" name="email"><input type="password" name="password"><button>Sign In</button></body></html>';
		const buildMhtml = (url: string, body: string) => Buffer.from(
			`From: <Saved by Blink>\r\nSnapshot-Content-Location: ${url}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; type="text/html"; boundary="b"\r\n\r\n--b\r\nContent-Type: text/html\r\nContent-Location: ${url}\r\n\r\n${body}\r\n--b--`,
			"utf8",
		);
		const id = await website(205n, "queued", { url: landingUrl });
		let macosFailWith429 = true;
		const visitedDevices: Array<string | undefined> = [];
		const walkedDevices: Array<string | undefined> = [];
		const analysisClient = {
			responses: {
				create: async (options: { input: unknown; text?: unknown }) => {
					const prompt = JSON.stringify(options.input);
					const answer = prompt.includes("Sign In")
						? { finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign In", collectionFieldRefs: ["f1", "f2"], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false }
						: { finding: "benign", phishingBasis: "none", evidenceQuote: "", collectionFieldRefs: [], lureKind: "none", hiddenFrameRef: "", mobileHandoff: false };
					const outputText = options.text ? JSON.stringify(answer) : "The iPhone flow reached a credential phishing page.";
					return (async function* () {
						yield { type: "response.completed", response: { id: "r-steps", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: outputText }] }], usage: { total_tokens: 10 } } };
					})();
				},
			},
		} as unknown as AnalysisClient;
		const walks: SiteWalk[] = [];
		const deps = {
			getInfo: async () => ({ ip_rdaps: [] }),
			analysisClient,
			domainRegistration: async () => undefined,
			brandAffiliation: async () => undefined,
			timestampEvidence: async () => undefined,
			browserBackoffMs: [1],
			visitSite: scriptedSiteVisit((options) => {
				visitedDevices.push(options.device);
				const base = {
					requestedUrl: options.url,
					url: landingUrl,
					hostname: "preserved-steps.example.com",
					navigationHops: [{ index: 0, url: landingUrl, hostname: "preserved-steps.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
					archivedAt: new Date("2026-12-22T10:00:00Z"),
					route: "Tor exit",
					screenshotPng: png,
					mhtml: buildMhtml(landingUrl, landingHtml),
					html: Buffer.from(landingHtml, "utf8"),
					text: Buffer.from("Welcome\nContinue", "utf8"),
					...(options.device ? { device: options.device } : {}),
				};
				if (!options.device) {
					return {
						...base,
						walk: {
							agent: {
								actions: [{ id: "1.1", kind: "click", text: 'clicked button "Continue"', actor: "agent", selector: 'button "Continue"', page: landingUrl, at: "2026-12-22T10:00:01.000Z" }],
							},
						},
					};
				}
				if (options.device === "macos" && macosFailWith429) {
					return { ...base, walk: { agent: { outcome: "failed", failure: 'HTTP 429: {"detail":"all adapters are in cooldown; retry in 60s"}' } } };
				}
				if (options.device === "iphone") {
					walkedDevices.push(options.device);
					return {
						...base,
						walk: {
							steps: [{
								...base,
								url: kitUrl,
								navigationHops: [{ index: 0, url: kitUrl, hostname: "preserved-steps.example.com", status: 200, contentType: "text/html", contentCaptured: true }],
								mhtml: buildMhtml(kitUrl, kitHtml),
								html: Buffer.from(kitHtml, "utf8"),
								text: Buffer.from("Sign In\nEmail\nPassword", "utf8"),
							}],
						},
					};
				}
				walkedDevices.push(options.device);
				return base;
			}, { walks }),
		};
		const payload = { submissionId: id.toString(), trigger: "initial" };

		// Attempt 1: desktop completes with a recorded click, macOS agent hits 429 -> deferred.
		await expect(runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) })).rejects.toThrow("429");
		expect(visitedDevices).toEqual([undefined, "macos"]);

		// Attempt 2: desktop reuses stored capture (0 new desktop browser visit), preserves desktop's click accessStep,
		// so macOS and iPhone MUST still run the interactive agent (not skipped as static!) and report the iPhone kit.
		macosFailWith429 = false;
		await runWebsiteVisit({ payload }, { analyzeWebsite: (opts, runDeps) => analyzeWebsite(opts, { ...deps, ...runDeps }) });
		expect(visitedDevices).toEqual([undefined, "macos", "macos", "iphone"]);
		// Walks ran for: Attempt 1 desktop + Attempt 1 macOS + Attempt 2 macOS + Attempt 2 iPhone = 4 total walks (neither macOS nor iPhone skipped on resume).
		expect(walks).toHaveLength(4);
		expect(walkedDevices).toEqual(["macos", "iphone"]);
		expect((await SubmissionsEntity.get(id))?.status).toBe("reported");
	});
});
