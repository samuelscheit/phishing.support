import { describe, expect, test } from "bun:test";

import {
	computeErrorFingerprint,
	createGitHubIssueClient,
	createProductionErrorReporter,
	extractAppStackFrames,
	gitHubErrorReportingConfigFromEnv,
	normalizeErrorText,
	parseIncidentMetadata,
	sanitizeContext,
} from "./index";
import type { GitHubErrorReportingConfig, GitHubIssueClient, GitHubIssueRecord } from "./github_issues";

const BASE_CONFIG: GitHubErrorReportingConfig = {
	token: "ghp_test_token",
	repo: "example-org/example-repo",
	labels: ["prod-error"],
	maxNewIssuesPerHour: 20,
	updateCooldownMs: 5 * 60_000,
	apiBaseUrl: "https://api.github.test",
	requestTimeoutMs: 5_000,
};

function fakeGitHubStore(initial: GitHubIssueRecord[] = []) {
	const issues = new Map<number, GitHubIssueRecord>(initial.map((i) => [i.number, { ...i }]));
	const comments: Array<{ issueNumber: number; body: string }> = [];
	const createdTitles: Array<{ number: number; title: string; labels: readonly string[] }> = [];
	let nextNumber = Math.max(0, ...initial.map((i) => i.number)) + 1;
	let findDelayMs = 0;

	const client: GitHubIssueClient = {
		rateLimitedUntilMs: 0,
		async findByFingerprint(fingerprint: string) {
			if (findDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, findDelayMs));
			const marker = `<!-- error-fingerprint:${fingerprint} -->`;
			const matches = [...issues.values()].filter((issue) => issue.body.includes(marker));
			return matches.find((issue) => issue.state === "open") ?? matches[0];
		},
		async getIssue(issueNumber: number) {
			const issue = issues.get(issueNumber);
			return issue ? { ...issue } : undefined;
		},
		async createIssue({ title, body, labels }) {
			const record: GitHubIssueRecord = { number: nextNumber++, state: "open", body };
			issues.set(record.number, record);
			createdTitles.push({ number: record.number, title, labels });
			return { ...record };
		},
		async updateIssue(issueNumber: number, { body, state }) {
			const existing = issues.get(issueNumber);
			if (!existing) throw new Error(`Missing issue ${issueNumber}`);
			const updated: GitHubIssueRecord = { ...existing, body, ...(state ? { state } : {}) };
			issues.set(issueNumber, updated);
			return { ...updated };
		},
		async commentOnIssue(issueNumber: number, body: string) {
			comments.push({ issueNumber, body });
		},
	};

	return {
		client,
		issues,
		comments,
		createdTitles,
		setFindDelayMs: (ms: number) => { findDelayMs = ms; },
	};
}

describe("monitoring fingerprinting and sanitization", () => {
	test("normalizes IDs, URLs, references, UUIDs, IPs, emails, and timestamps to one fingerprint", () => {
		const a = computeErrorFingerprint({
			source: "provider",
			category: "provider_rejected",
			providerKey: "squarespace",
			message: "Job 101 failed for https://phish-one.example/login (PS-0123456789ab-R12) from 198.51.100.4 at 2026-12-04T20:00:00Z by a@b.com id 550e8400-e29b-41d4-a716-446655440000",
			stack: "Error: boom\n    at submit (/app/src/lib/abuse/providers/squarespace/submission.ts:210:15)\n    at node:internal/process:1:1",
		});
		const b = computeErrorFingerprint({
			source: "provider",
			category: "provider_rejected",
			providerKey: "squarespace",
			message: "Job 99999 failed for https://other-site.test/signin?x=1 (PS-fedcba987654-R999) from 203.0.113.99 at 2026-12-05T01:23:45.678Z by x@y.org id 123e4567-e89b-12d3-a456-426614174000",
			stack: "Error: boom\n    at submit (/Users/dev/phishing_reporter/src/lib/abuse/providers/squarespace/submission.ts:210:9)\n    at node_modules/next/dist/server.js:9:1",
		});
		expect(a).toBe(b);
		expect(normalizeErrorText("Job 42 failed at 2026-12-04T10:00:00Z")).toBe("Job <n> failed at <timestamp>");
		expect(extractAppStackFrames("Error\n at fn (/app/src/lib/a.ts:12:3)\n at node_modules/pkg/x.js:1:1\n at /app/src/server.ts:55:2")).toEqual([
			"fn@src/lib/a.ts:12",
			"src/server.ts:55",
		]);
	});

	test("normalizes duration tokens (57s, 59s, 60s, 15000ms, 1m30s) to one fingerprint", () => {
		expect(normalizeErrorText('HTTP 429: {"detail":"all adapters are in cooldown; retry in 57s"}')).toBe(
			'HTTP <n>: {"detail":"all adapters are in cooldown; retry in <duration>"}',
		);
		expect(normalizeErrorText("Timed out after 15000ms (retry in 1m30s, waited 24h)")).toBe(
			"Timed out after <duration> (retry in <duration>, waited <duration>)",
		);
		const fps = ["57s", "59s", "60s", "120.5s"].map((cooldown) =>
			computeErrorFingerprint({
				source: "worker",
				category: "llm_rate_limited",
				jobType: "visit_website",
				message: `failed: Error: HTTP 429: {"detail":"all adapters are in cooldown; retry in ${cooldown}"}`,
			}),
		);
		expect(new Set(fps).size).toBe(1);
	});

	test("ignores Bun JIT (unknown) and native frames so identical errors keep one fingerprint", () => {
		const coldStack = [
			"BrowserFormError: Newfold Digital: the Cloudflare challenge on /bin/newfold/lead was not passed within 60 s",
			"    at submitNewfoldSubmission (/app/src/lib/abuse/providers/newfold/submission.ts:145:11)",
			"    at async executeProviderSubmission (/app/src/lib/abuse/providers/submission_execution.ts:396:13)",
			"    at async submitProvider (/app/src/lib/abuse/worker/jobs.ts:232:2)",
			"    at async processJob (/app/src/lib/abuse/worker/index.ts:523:3)",
		].join("\n");
		const jitStack = [
			"BrowserFormError: Newfold Digital: the Cloudflare challenge on /bin/newfold/lead was not passed within 60 s",
			"    at submitNewfoldSubmission (/app/src/lib/abuse/providers/newfold/submission.ts:145:11)",
			"    at executeProviderSubmission (unknown)",
			"    at [native code]",
			"    at async submitProvider (/app/src/lib/abuse/worker/jobs.ts:232:2)",
			"    at async processJob (/app/src/lib/abuse/worker/index.ts:523:3)",
		].join("\n");

		expect(extractAppStackFrames(jitStack)).toEqual([
			"submitNewfoldSubmission@src/lib/abuse/providers/newfold/submission.ts:145",
			"submitProvider@src/lib/abuse/worker/jobs.ts:232",
			"processJob@src/lib/abuse/worker/index.ts:523",
		]);

		const coldFp = computeErrorFingerprint({
			source: "provider",
			category: "unknown_external_state",
			providerKey: "newfold",
			errorName: "BrowserFormError",
			message: "Newfold Digital: the Cloudflare challenge on /bin/newfold/lead was not passed within 60 s",
			stack: coldStack,
		});
		const jitFp = computeErrorFingerprint({
			source: "provider",
			category: "unknown_external_state",
			providerKey: "newfold",
			errorName: "BrowserFormError",
			message: "Newfold Digital: the Cloudflare challenge on /bin/newfold/lead was not passed within 60 s",
			stack: jitStack,
		});
		expect(jitFp).toBe(coldFp);
	});

	test("explicit fingerprintKey groups errors regardless of message or stack variations", () => {
		const a = computeErrorFingerprint({
			source: "worker",
			category: "llm_rate_limited",
			jobType: "visit_website",
			fingerprintKey: "visit_website:llm_rate_limited",
			message: 'HTTP 429: {"detail":"all adapters are in cooldown; retry in 57s"}',
			stack: "Error\n at a (/app/src/lib/a.ts:1:1)",
		});
		const b = computeErrorFingerprint({
			source: "worker",
			category: "llm_rate_limited",
			jobType: "visit_website",
			fingerprintKey: "visit_website:llm_rate_limited",
			message: "OpenAI rate limit reached for gpt-5.4; please retry later",
			stack: "Error\n at b (/app/src/lib/b.ts:9:1)",
		});
		const otherJob = computeErrorFingerprint({
			source: "worker",
			category: "llm_rate_limited",
			jobType: "run_portal",
			fingerprintKey: "run_portal:llm_rate_limited",
			message: "OpenAI rate limit reached",
		});
		expect(a).toBe(b);
		expect(otherJob).not.toBe(a);
	});

	test("explicit fingerprintKey is hashed verbatim (trimmed) without normalizing distinct numeric suffixes", () => {
		const exit1 = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "worker_exit:1", message: "Worker exited with code 1" });
		const exit2 = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "worker_exit:2", message: "Worker exited with code 2" });
		const exit139 = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "worker_exit:139", message: "Worker exited with code 139" });
		const exit137 = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "worker_exit:137", message: "Worker exited with code 137" });
		const exit137Oom = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "worker_exit:137:oom", message: "Worker exited with code 137" });
		const exit137OomPadded = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "  worker_exit:137:oom  ", message: "different message" });

		expect(new Set([exit1, exit2, exit139, exit137, exit137Oom]).size).toBe(5);
		expect(exit137OomPadded).toBe(exit137Oom);

		// A whitespace-only key falls back to normal message-based fingerprinting.
		const blankKey = computeErrorFingerprint({ source: "server", category: "worker_exit", fingerprintKey: "   ", message: "alpha" });
		const noKey = computeErrorFingerprint({ source: "server", category: "worker_exit", message: "alpha" });
		expect(blankKey).toBe(noKey);
	});

	test("redacts sensitive keys and stringifies bigints in context", () => {
		expect(sanitizeContext({
			routeId: 42n,
			authorization: "Bearer secret",
			nested: { cookie: "sid=1", apiKey: "abc", safe: "ok" },
		})).toEqual({
			routeId: "42",
			authorization: "[redacted]",
			nested: { cookie: "[redacted]", apiKey: "[redacted]", safe: "ok" },
		});
	});

	test("env parser stays disabled during tests unless explicitly enabled and validates owner/repo", () => {
		expect(gitHubErrorReportingConfigFromEnv({
			NODE_ENV: "test",
			GITHUB_ERROR_REPORTING_TOKEN: "tok",
			GITHUB_ERROR_REPORTING_REPO: "org/repo",
		})).toBeUndefined();
		expect(gitHubErrorReportingConfigFromEnv({
			NODE_ENV: "production",
			GITHUB_ERROR_REPORTING_TOKEN: "tok",
			GITHUB_ERROR_REPORTING_REPO: "invalid-repo",
		})).toBeUndefined();
		expect(gitHubErrorReportingConfigFromEnv({
			NODE_ENV: "production",
			GITHUB_ERROR_REPORTING_TOKEN: "tok",
			GITHUB_ERROR_REPORTING_REPO: "org/repo",
			GITHUB_ERROR_REPORTING_LABELS: "triage, ops",
			GITHUB_ERROR_REPORTING_MAX_NEW_PER_HOUR: "7",
		})).toMatchObject({
			token: "tok",
			repo: "org/repo",
			labels: ["prod-error", "triage", "ops"],
			maxNewIssuesPerHour: 7,
		});
	});
});

describe("deduplicated GitHub production error reporter", () => {
	test("coalesces concurrent bursts via single-flight and creates only one issue with total count", async () => {
		const store = fakeGitHubStore();
		store.setFindDelayMs(20);
		let clock = Date.parse("2026-12-04T20:00:00.000Z");
		const reporter = createProductionErrorReporter(
			{ ...BASE_CONFIG, updateCooldownMs: 0 },
			{ client: store.client, now: () => clock },
		);

		await Promise.all([
			reporter.report({ source: "server", category: "http_request", error: new TypeError("Cannot read property x of undefined"), routePath: "/api/submissions" }),
			reporter.report({ source: "server", category: "http_request", error: new TypeError("Cannot read property x of undefined"), routePath: "/api/submissions" }),
			reporter.report({ source: "server", category: "http_request", error: new TypeError("Cannot read property x of undefined"), routePath: "/api/submissions" }),
		]);
		await reporter.flush();

		expect(store.issues.size).toBe(1);
		const created = store.issues.get(1)!;
		expect(parseIncidentMetadata(created.body).count).toBe(3);
		expect(store.createdTitles[0]!.labels).toEqual(["prod-error", "source:server"]);
		reporter.dispose();
	});

	test("updates open issue in place after cooldown and preserves cumulative count across restarts", async () => {
		const store = fakeGitHubStore();
		let clock = Date.parse("2026-12-04T20:00:00.000Z");
		const firstProcess = createProductionErrorReporter(BASE_CONFIG, { client: store.client, now: () => clock });

		await firstProcess.report({ source: "provider", category: "provider_rejected", providerKey: "squarespace", error: "HTTP 422 on field 30507547584653" });
		expect(store.issues.size).toBe(1);
		expect(parseIncidentMetadata(store.issues.get(1)!.body)).toMatchObject({
			count: 1,
			firstSeenIso: "2026-12-04T20:00:00.000Z",
		});

		// Within cooldown: does not immediately PATCH, then flush writes it.
		clock += 30_000;
		await firstProcess.report({ source: "provider", category: "provider_rejected", providerKey: "squarespace", error: "HTTP 422 on field 30507547584653" });
		expect(parseIncidentMetadata(store.issues.get(1)!.body).count).toBe(1);
		await firstProcess.flush();
		expect(parseIncidentMetadata(store.issues.get(1)!.body).count).toBe(2);
		firstProcess.dispose();

		// Simulated restart: fresh reporter finds the existing open issue via search and increments to 3.
		clock += 10 * 60_000;
		const restarted = createProductionErrorReporter(BASE_CONFIG, { client: store.client, now: () => clock });
		await restarted.report({ source: "provider", category: "provider_rejected", providerKey: "squarespace", error: "HTTP 422 on field 30507547584653" });
		expect(store.issues.size).toBe(1);
		expect(parseIncidentMetadata(store.issues.get(1)!.body)).toMatchObject({
			count: 3,
			firstSeenIso: "2026-12-04T20:00:00.000Z",
		});
		expect(store.comments).toHaveLength(0);
		restarted.dispose();
	});

	test("reopens closed issue and adds a regression comment when error recurs", async () => {
		const store = fakeGitHubStore();
		let clock = Date.parse("2026-12-04T20:00:00.000Z");
		const reporter = createProductionErrorReporter(
			{ ...BASE_CONFIG, updateCooldownMs: 0 },
			{ client: store.client, now: () => clock },
		);

		await reporter.report({ source: "imap", category: "session_error", error: new Error("IMAP protocol parse error") });
		expect(store.issues.get(1)!.state).toBe("open");

		// Operator closes the issue on GitHub.
		store.issues.get(1)!.state = "closed";

		clock += 60_000;
		await reporter.report({ source: "imap", category: "session_error", error: new Error("IMAP protocol parse error"), context: { mailbox: "INBOX" } });
		expect(store.issues.size).toBe(1);
		expect(store.issues.get(1)!.state).toBe("open");
		expect(parseIncidentMetadata(store.issues.get(1)!.body).count).toBe(2);
		expect(store.comments).toHaveLength(1);
		expect(store.comments[0]!.issueNumber).toBe(1);
		expect(store.comments[0]!.body).toContain("Reopened automatically");
		expect(store.comments[0]!.body).toContain("#2");
		reporter.dispose();
	});

	test("enforces hourly cap on new issues and never throws on GitHub failures", async () => {
		const store = fakeGitHubStore();
		const errors: string[] = [];
		let clock = Date.parse("2026-12-04T20:00:00.000Z");
		const reporter = createProductionErrorReporter(
			{ ...BASE_CONFIG, maxNewIssuesPerHour: 2 },
			{ client: store.client, now: () => clock, logError: (msg) => errors.push(msg) },
		);

		await reporter.report({ source: "worker", category: "retry_exhausted", jobType: "a", error: "err-a" });
		await reporter.report({ source: "worker", category: "retry_exhausted", jobType: "b", error: "err-b" });
		await reporter.report({ source: "worker", category: "retry_exhausted", jobType: "c", error: "err-c" });
		expect(store.issues.size).toBe(2);
		expect(errors.some((m) => m.includes("Hourly cap (2) reached"))).toBeTrue();

		// After 1 hour, new issues are allowed again.
		clock += 60 * 60_000 + 1;
		await reporter.report({ source: "worker", category: "retry_exhausted", jobType: "c", error: "err-c" });
		expect(store.issues.size).toBe(3);
		reporter.dispose();

		// Network error never rejects `report()`.
		const broken = createProductionErrorReporter(BASE_CONFIG, {
			fetch: (async () => { throw new Error("network down"); }) as unknown as typeof fetch,
			logError: () => undefined,
		});
		await expect(broken.report({ source: "server", category: "startup", error: new Error("db locked") })).resolves.toBeUndefined();
		broken.dispose();
	});

	test("GitHub client falls back to label listing when Search API rate-limits (403/429)", async () => {
		const seenUrls: string[] = [];
		const fp = "abcdef0123456789";
		const client = createGitHubIssueClient(BASE_CONFIG, {
			fetch: (async (url: string | URL | Request) => {
				const u = String(url);
				seenUrls.push(u);
				if (u.includes("/search/issues")) {
					return new Response('{"message":"API rate limit exceeded"}', { status: 403 });
				}
				return new Response(JSON.stringify([
					{ number: 77, state: "open", body: `<!-- error-fingerprint:${fp} -->\n<!-- error-count:4 -->` },
				]), { status: 200 });
			}) as typeof fetch,
		});

		const found = await client.findByFingerprint(fp);
		expect(found).toMatchObject({ number: 77, state: "open" });
		expect(seenUrls).toHaveLength(2);
		expect(seenUrls[0]).toContain("/search/issues");
		expect(seenUrls[1]).toContain("/repos/example-org/example-repo/issues?labels=prod-error");
	});
});
