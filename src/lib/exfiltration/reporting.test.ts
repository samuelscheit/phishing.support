import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { createAbuseEmailDraft } from "../abuse/mail/draft";
import { listGroupHostUrls, websiteReportSubject } from "../abuse/persistence/reports";
import { AbuseRepository } from "../abuse/repository";
import { AbuseInputError } from "../abuse/security/security";
import { abuseReportCases } from "../abuse/schema";
import { buildExfiltrationBackendRequest, exfiltrationBackendSubject, reportExfiltrationBackend } from "./reporting";
import type { ExfiltrationBackend } from "./types";
import { sha256Hex } from "../util/hash";

describe("exfiltration backend reports", () => {
	test("models a Telegram bot as a service account and retains actionable evidence", () => {
		const endpointUrl = "https://api.telegram.org/bot123456:secret/sendMessage";
		const backend: ExfiltrationBackend = {
			kind: "telegram_bot",
			key: "telegram-token:123456:secret",
			endpointUrl,
			hostname: "api.telegram.org",
			method: "POST",
			matchedCanaries: ["email", "password"],
			request: { timestamp: "2026-10-28T00:00:00.000Z", method: "POST", url: endpointUrl, postData: "synthetic" },
			telegram: { token: "123456:secret", botId: "123456", username: "collector_bot", chatId: "-7" },
		};
		const request = buildExfiltrationBackendRequest({ submissionId: 1n, sourceReportId: 2n, backend, pageUrl: "https://phish.example/", observedAt: new Date("2026-10-28T00:00:00Z") });
		expect(request.targets[0]).toMatchObject({ normalizedTarget: "telegram-bot:123456", targetType: "service_account" });
		expect(request.description).toContain("@collector_bot");
		expect(request.description).toContain("chat ID -7");
		expect(request.idempotencyKey).toStartWith("exfil:1:");
		expect(request.evidence[0]?.mimeType).toBe("application/json");
	});

	test("routes an attacker-owned collector by its own domain", () => {
		const endpointUrl = "https://api.brandogdigital.org/collect";
		const backend: ExfiltrationBackend = { kind: "domain", key: "domain:api.brandogdigital.org", endpointUrl, hostname: "api.brandogdigital.org", method: "POST", matchedCanaries: ["password"], request: { timestamp: "now", method: "POST", url: endpointUrl } };
		const request = buildExfiltrationBackendRequest({ submissionId: 1n, sourceReportId: 2n, backend, pageUrl: "https://cmail-geogle.com/", observedAt: new Date() });
		expect(request.targets[0]).toMatchObject({ normalizedTarget: "api.brandogdigital.org", targetType: "domain" });
		expect(request.evidence.map((item) => item.filename)).toEqual(["exfiltration-evidence.json"]);
	});

	test("names the brand the confirmed page impersonates, without changing the report's identity", () => {
		// Production case 383953602365887986: the collector of a Google sign-in lure; Tucows' form refuses a report without the brand.
		const endpointUrl = "https://gentle.nealandcompany.net/e";
		const backend: ExfiltrationBackend = { kind: "domain", key: "domain:gentle.nealandcompany.net", endpointUrl, hostname: "gentle.nealandcompany.net", method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-25T12:15:03.336Z", method: "POST", url: endpointUrl } };
		const base = { submissionId: 1n, sourceReportId: 2n, backend, pageUrl: "https://auth.ispydecor.com/", observedAt: new Date("2026-11-25T12:15:03.336Z") };
		const branded = buildExfiltrationBackendRequest({ ...base, legalBrandUrl: "https://accounts.google.com/" });
		expect(branded.legalBrandUrl).toBe("https://accounts.google.com/");
		const unbranded = buildExfiltrationBackendRequest(base);
		expect("legalBrandUrl" in unbranded).toBeFalse();
		expect(branded.requestPayloadHash).toBe(unbranded.requestPayloadHash);
	});

	test("carries the confirmed page's screenshot as image evidence, without changing the report's identity", () => {
		const endpointUrl = "https://zealousvoice.com/Mortage/Ins";
		const backend: ExfiltrationBackend = { kind: "domain", key: "domain:zealousvoice.com", endpointUrl, hostname: "zealousvoice.com", method: "POST", matchedCanaries: ["email"], request: { timestamp: "now", method: "POST", url: endpointUrl } };
		const base = { submissionId: 1n, sourceReportId: 2n, backend, pageUrl: "https://indemnity-insurance.pages.dev/", observedAt: new Date("2026-11-20T21:25:22.993Z") };
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
		const jpeg = Buffer.from([0xff, 0xd8, 0xff, 2]);
		const withPng = buildExfiltrationBackendRequest({ ...base, pageScreenshot: { buffer: png, mimeType: "image/png" } });
		expect(withPng.evidence.slice(1)).toEqual([{ filename: "lure-page.png", mimeType: "image/png", buffer: png, sha256: sha256Hex(png) }]);
		expect(buildExfiltrationBackendRequest({ ...base, pageScreenshot: { buffer: jpeg, mimeType: "image/jpeg" } }).evidence[1]).toMatchObject({ filename: "lure-page.jpg", mimeType: "image/jpeg" });
		const without = buildExfiltrationBackendRequest(base);
		expect(withPng.idempotencyKey).toBe(without.idempotencyKey);
		expect(withPng.requestPayloadHash).toBe(without.requestPayloadHash);
	});

	test("refuses to build a report targeting a shared third-party service (Stripe, PayPal, Customer.io, Sentry)", () => {
		for (const url of [
			"https://api.stripe.com/v1/payment_intents/pi_1/confirm",
			"https://r.stripe.com/b",
			"https://api-m.paypal.com/v2/checkout/orders",
			"https://cdp-eu.customer.io/v1/i",
			"https://o123.ingest.sentry.io/api/1/envelope/",
		]) {
			const hostname = new URL(url).hostname;
			const backend: ExfiltrationBackend = { kind: "domain", key: `domain:${hostname}`, endpointUrl: url, hostname, method: "POST", matchedCanaries: ["email"], request: { timestamp: "now", method: "POST", url } };
			expect(() => buildExfiltrationBackendRequest({ submissionId: 1n, sourceReportId: 2n, backend, pageUrl: "https://phish.example/", observedAt: new Date() })).toThrow(AbuseInputError);
		}
	});
});

describe("exfiltration backend deduplication across submissions", () => {
	useTemporaryDatabase();

	const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
	beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "exfiltration-dedupe-test-secret-32-bytes!"; });
	afterAll(() => {
		if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
		else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
	});

	async function makeSubmission(id: bigint, url: string) {
		await SubmissionsEntity.create({
			id,
			kind: "website",
			data: { kind: "website", website: { url } },
			dedupeKey: `exfil-dedupe-${id.toString()}`,
			status: "reported",
		});
	}

	test("joins repeated submissions hitting the same collector domain or subdomain into one open report", async () => {
		await makeSubmission(101n, "https://lure-1.example/");
		await makeSubmission(102n, "https://lure-2.example/");
		await makeSubmission(103n, "https://lure-3.example/");

		const backend1: ExfiltrationBackend = {
			kind: "domain",
			key: "domain:checklanding.pepelac.online",
			endpointUrl: "https://checklanding.pepelac.online/api/submit",
			hostname: "checklanding.pepelac.online",
			method: "POST",
			matchedCanaries: ["email", "password"],
			request: { timestamp: "2026-12-20T00:00:00.000Z", method: "POST", url: "https://checklanding.pepelac.online/api/submit" },
		};
		const backendSubdomain: ExfiltrationBackend = {
			...backend1,
			key: "domain:api.checklanding.pepelac.online",
			endpointUrl: "https://api.checklanding.pepelac.online/collect",
			hostname: "api.checklanding.pepelac.online",
			request: { timestamp: "2026-12-20T01:00:00.000Z", method: "POST", url: "https://api.checklanding.pepelac.online/collect" },
		};

		expect(exfiltrationBackendSubject(backend1)).toEqual({ site: "checklanding.pepelac.online", group: "pepelac.online" });

		const first = await reportExfiltrationBackend({
			submissionId: 101n,
			sourceReportId: 1n,
			backend: backend1,
			pageUrl: "https://lure-1.example/",
			observedAt: new Date("2026-12-20T00:00:00Z"),
			reporter: {},
		});
		expect(first.created).toBe(true);
		expect(first.joined).toBeUndefined();

		// Replay on the same submission is idempotent (not treated as a join).
		const replay = await reportExfiltrationBackend({
			submissionId: 101n,
			sourceReportId: 1n,
			backend: backend1,
			pageUrl: "https://lure-1.example/",
			observedAt: new Date("2026-12-20T00:05:00Z"),
			reporter: {},
		});
		expect(replay).toMatchObject({ reportId: first.reportId, created: false });
		expect(replay.joined).toBeUndefined();

		// A second submission hitting the exact same collector host joins the existing open report.
		const second = await reportExfiltrationBackend({
			submissionId: 102n,
			sourceReportId: 2n,
			backend: backend1,
			pageUrl: "https://lure-2.example/",
			observedAt: new Date("2026-12-20T01:00:00Z"),
			reporter: {},
		});
		expect(second).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 101n } });

		// A third submission hitting a sibling subdomain of the same collector domain also joins.
		const third = await reportExfiltrationBackend({
			submissionId: 103n,
			sourceReportId: 3n,
			backend: backendSubdomain,
			pageUrl: "https://lure-3.example/",
			observedAt: new Date("2026-12-20T02:00:00Z"),
			reporter: {},
		});
		expect(third).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 101n } });

		const joinedRows = (await getDb()).select().from(abuseReportCases).where(eq(abuseReportCases.reportId, first.reportId)).all();
		expect(joinedRows.map((row) => row.submissionId).sort()).toEqual([102n, 103n]);

		// Joined lure submissions on unrelated domains must NEVER be listed as sibling hosts under the collector's registrar report,
		// while a joined sibling subdomain under the collector's own domain (`api.checklanding.pepelac.online`) IS surfaced.
		expect(await listGroupHostUrls(first.reportId)).toEqual(["https://api.checklanding.pepelac.online/collect"]);
		const report = (await AbuseRepository.getReport(first.reportId))!;
		const [target] = await AbuseRepository.listTargets(first.reportId);
		const registrarRoute = await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@collector-registrar.example.com",
			providerRegistryKey: "email:collector-registrar.example.com",
			providerDisplayName: "Collector Registrar",
			routeType: "email",
			verifiedEmail: "abuse@collector-registrar.example.com",
			resolverProvenance: { source: "domain_rdap", email: "abuse@collector-registrar.example.com" },
			resolutionSnapshot: {},
			status: "verified",
		});
		const draft = await createAbuseEmailDraft(
			{ report, target: target!, route: registrarRoute, recipient: "abuse@collector-registrar.example.com" },
			{ generateSummary: async () => "checklanding.pepelac.online collects stolen phishing credentials." },
		);
		expect(draft.body).toContain("https://api.checklanding.pepelac.online/collect");
		expect(draft.body).not.toContain("lure-2.example");
		expect(draft.body).not.toContain("lure-3.example");

		// A primary website report for another host of the SAME registrable domain (`pepelac.online`)
		// joins the already-open collector report instead of filing a second report for the domain.
		await makeSubmission(104n, "https://www.pepelac.online/login");
		const joinedWebsite = await AbuseRepository.createReport({
			request: await validateAbuseReportRequest({
				targets: ["www.pepelac.online"],
				allegationCategory: "phishing",
				description: "Phishing on www.pepelac.online.",
				observedUrls: [{ target: "www.pepelac.online", urls: ["https://www.pepelac.online/login"] }],
			}),
			reporter: {},
			submissionId: 104n,
			subject: websiteReportSubject("https://www.pepelac.online/login"),
		});
		expect(joinedWebsite).toMatchObject({ reportId: first.reportId, created: false, joined: { submissionId: 101n } });
		expect(await listGroupHostUrls(first.reportId)).toEqual([
			"https://api.checklanding.pepelac.online/collect",
			"https://www.pepelac.online/login",
		]);

		// Sibling hosts belonging to a report's own site group are listed for registrar reports.
		await makeSubmission(105n, "https://www.pepelac-site.online/login");
		await makeSubmission(106n, "https://auth.pepelac-site.online/login");
		const siteReport = await AbuseRepository.createReport({
			request: await validateAbuseReportRequest({
				targets: ["www.pepelac-site.online"],
				allegationCategory: "phishing",
				description: "Phishing on www.pepelac-site.online.",
				observedUrls: [{ target: "www.pepelac-site.online", urls: ["https://www.pepelac-site.online/login"] }],
			}),
			reporter: {},
			submissionId: 105n,
			subject: websiteReportSubject("https://www.pepelac-site.online/login"),
		});
		const joinedSibling = await AbuseRepository.createReport({
			request: await validateAbuseReportRequest({
				targets: ["auth.pepelac-site.online"],
				allegationCategory: "phishing",
				description: "Phishing on auth.pepelac-site.online.",
				observedUrls: [{ target: "auth.pepelac-site.online", urls: ["https://auth.pepelac-site.online/login"] }],
			}),
			reporter: {},
			submissionId: 106n,
			subject: websiteReportSubject("https://auth.pepelac-site.online/login"),
		});
		expect(joinedSibling.reportId).toBe(siteReport.reportId);
		expect(await listGroupHostUrls(siteReport.reportId)).toEqual(["https://auth.pepelac-site.online/login"]);
	});

	test("deduplicates Telegram bots by bot ID while keeping distinct multi-tenant platform collectors separate", async () => {
		await makeSubmission(201n, "https://lure-a.example/");
		await makeSubmission(202n, "https://lure-b.example/");

		const bot1: ExfiltrationBackend = {
			kind: "telegram_bot",
			key: "telegram-token:999888:tokenA",
			endpointUrl: "https://api.telegram.org/bot999888:tokenA/sendMessage",
			hostname: "api.telegram.org",
			method: "POST",
			matchedCanaries: ["password"],
			request: { timestamp: "2026-12-20T00:00:00.000Z", method: "POST", url: "https://api.telegram.org/bot999888:tokenA/sendMessage" },
			telegram: { token: "999888:tokenA", botId: "999888" },
		};
		const bot1RotatedToken: ExfiltrationBackend = {
			...bot1,
			key: "telegram-token:999888:tokenB",
			endpointUrl: "https://api.telegram.org/bot999888:tokenB/sendMessage",
			telegram: { token: "999888:tokenB", botId: "999888" },
		};
		const r1 = await reportExfiltrationBackend({ submissionId: 201n, sourceReportId: 10n, backend: bot1, pageUrl: "https://lure-a.example/", observedAt: new Date(), reporter: {} });
		const r2 = await reportExfiltrationBackend({ submissionId: 202n, sourceReportId: 11n, backend: bot1RotatedToken, pageUrl: "https://lure-b.example/", observedAt: new Date(), reporter: {} });
		expect(r1.created).toBe(true);
		expect(r2).toMatchObject({ reportId: r1.reportId, created: false, joined: { submissionId: 201n } });

		// Distinct workers.dev tenants stay separate reports.
		const workerA: ExfiltrationBackend = {
			kind: "domain",
			key: "domain:drop-a.workers.dev",
			endpointUrl: "https://drop-a.workers.dev/collect",
			hostname: "drop-a.workers.dev",
			method: "POST",
			matchedCanaries: ["email"],
			request: { timestamp: "2026-12-20T00:00:00.000Z", method: "POST", url: "https://drop-a.workers.dev/collect" },
		};
		const workerB: ExfiltrationBackend = {
			...workerA,
			key: "domain:drop-b.workers.dev",
			endpointUrl: "https://drop-b.workers.dev/collect",
			hostname: "drop-b.workers.dev",
		};
		const w1 = await reportExfiltrationBackend({ submissionId: 201n, sourceReportId: 10n, backend: workerA, pageUrl: "https://lure-a.example/", observedAt: new Date(), reporter: {} });
		const w2 = await reportExfiltrationBackend({ submissionId: 202n, sourceReportId: 11n, backend: workerB, pageUrl: "https://lure-b.example/", observedAt: new Date(), reporter: {} });
		expect(w1.created).toBe(true);
		expect(w2.created).toBe(true);
		expect(w2.reportId).not.toBe(w1.reportId);
	});
});
