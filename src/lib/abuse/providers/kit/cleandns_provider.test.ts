import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import { AbuseRepository } from "../../repository";
import { contactRoute } from "../../resolver/routes";
import type { AbuseArtifact } from "../../schema";
import { nameCom } from "../name_com";
import { porkbun } from "../porkbun";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError } from "../submission_contracts";
import { getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId, listProviderSubmissionProviders } from "../submission_registry_default";
import { tonic } from "../tonic";
import { BrowserFormError } from "./browser_form";
import { cleanDnsReportData, type CleanDnsFiling } from "./cleandns";
import { cleanDnsConfirmationIds, type CleanDnsPreflightState, type CleanDnsReportInput } from "./cleandns_provider";
import { cleanDnsAnswer, fakeCleanDnsSession, REALM, TOKEN, type CleanDnsHandler } from "./cleandns_testing";
import { selectProviderEvidenceImageArtifact } from "./evidence";
import { reportReferencesIn } from "./report_reference";
import { DESCRIPTION as description, PNG, pngArtifact, readyDraft, routeFixture, TARGET, verifiedPrepare } from "./testing";

useTemporaryDatabase();

const REFERENCE = "PS-8fc84cc01019-R7";
const FOUND_AT = new Date("2026-12-05T14:01:02.345Z");
const NOW = Date.parse("2026-12-06T09:00:00.000Z");

/** Every provider whose abuse form is CleanDNS's, with what its own pages and mail say of it (read 2026-12-06 and 2026-12-31). */
const CLIENTS = [
	{ client: nameCom, mailbox: "abuse@name.com", registrarIds: [625], form: { client: "namecom", name: "Name.com" }, senderDomains: ["name.com"] },
	{ client: tonic, mailbox: "hostmaster@tonic.to", registrarIds: [], form: { client: "internetnamingcompany", name: "Internet Naming Co" }, senderDomains: ["tonic.to", "internetnaming.co"] },
	{ client: porkbun, mailbox: "abuse@porkbun.com", registrarIds: [1861], form: { client: "porkbun", name: "Porkbun" }, senderDomains: ["porkbun.com"] },
];

describe.each(CLIENTS.map((row) => [row.client.definition.displayName, row] as const))("%s", (_name, { client, mailbox, registrarIds, form, senderDomains }) => {
	const PROVIDER = client.definition;
	const { key } = PROVIDER;
	const select = (artifacts: Parameters<typeof selectProviderEvidenceImageArtifact>[0]) => selectProviderEvidenceImageArtifact(artifacts, client.evidence);
	const evidence = select([pngArtifact(9n)])!;
	const prepareFiling = verifiedPrepare(client.draft, client.prepare);
	function input(overrides: Partial<CleanDnsReportInput> = {}): CleanDnsReportInput {
		return {
			target: "login-example-phish.com",
			observedUrls: ["https://login-example-phish.com/signin", "https://other.example/x"],
			description: `Impersonated brand: Example Bank. ${description}`,
			allegationCategory: "phishing",
			legalBrandUrl: "https://www.examplebank.com/",
			trackingId: REFERENCE,
			caseUrl: "https://phishing.support/submissions/377486973465530391",
			hostingLine: "Hosting IP address: 203.0.113.7 (login-example-phish.com resolved to 203.0.113.7).",
			evidence,
			foundAt: FOUND_AT,
			...overrides,
		};
	}

	const readyContext = (options: { legalBrandUrl?: string | null; allegationCategory?: "phishing" | "malware"; screenshot?: Buffer | undefined } = {}) =>
		readyDraft({ mailbox, providerName: PROVIDER.displayName, screenshot: PNG, ...options }, client.draft.prepare, client.stored);

	function fakeRoute(domain: string, evidenceArtifacts: AbuseArtifact[], report: { allegationCategory?: string; legalBrandUrl?: string | null } = {}) {
		return async () => ({
			route: { id: 5n, reportId: 9n, routeType: "provider_submission", providerRegistryKey: key, providerDefinitionVersion: PROVIDER.version, providerDefinitionHash: PROVIDER.contentHash, routeMetadata: {} },
			report: { id: 9n, submissionId: 377486973465530391n, allegationCategory: "phishing", legalBrandUrl: "https://www.examplebank.com/", description, ...report },
			target: { normalizedTarget: domain, targetType: "domain", observedUrls: [`https://${domain}/signin`], createdAt: new Date("2026-12-05T14:01:02.345Z") },
			evidenceArtifacts,
			targets: [],
		}) as never;
	}

	test("pins CleanDNS's form for its client, and the reporter", () => {
		expect(PROVIDER.contentHash).toMatch(/^[a-f0-9]{64}$/);
		expect(PROVIDER.exactMailboxes).toEqual([mailbox]);
		expect(PROVIDER.registrarIds).toEqual(registrarIds);
		expect(PROVIDER.reporter).toEqual({ name: "Phishing Support", email: "support@phishing.support" });
		expect(PROVIDER.form).toMatchObject({ ...form, origin: "https://abuse.cleandns.space", api: "https://dal-api.cleandns.space", formSelector: "input[name=email]" });
	});

	describe("draft", () => {
		test("a phishing report: the first URL of the target, the analysis' brand, the found date and the reference-led description", () => {
			const payload = client.build(input())!;
			expect(payload).toMatchObject({
				adapter: `${key}_cleandns_v1`,
				target: { host: "login-example-phish.com", domain: "login-example-phish.com", observedUrl: "https://login-example-phish.com/signin" },
				report: { trackingId: REFERENCE, type: "phishing", brand: "Example Bank", foundAt: "2026-12-05T14:01:02.345Z" },
				evidence,
			});
			const text = payload.report.description;
			expect(text.startsWith(`Reference: ${REFERENCE}\n\nReported URLs:\n- https://login-example-phish.com/signin\n\n`)).toBeTrue();
			expect(text).not.toContain("other.example");
			expect(text).toContain("Hosting IP address: 203.0.113.7");
			expect(text.endsWith("Case details and screenshots: https://phishing.support/submissions/377486973465530391")).toBeTrue();
			expect(reportReferencesIn(text)).toEqual([REFERENCE]);
		});

		test("a subdomain target keeps its host and names the registrable domain", () => {
			const payload = client.build(input({ target: "pep.snacks1.com", observedUrls: ["https://pep.snacks1.com/login"] }))!;
			expect(payload.target).toEqual({ host: "pep.snacks1.com", domain: "snacks1.com", observedUrl: "https://pep.snacks1.com/login" });
		});

		test("without a label the brand is the brand site's own name; with neither, a phishing report is not drafted", () => {
			expect(client.build(input({ description }))!.report.brand).toBe("Examplebank");
			expect(client.build(input({ description, legalBrandUrl: null }))).toBeUndefined();
			expect(client.build(input({ legalBrandUrl: "not a url" }))).toBeUndefined();
			// Fraud and other allegations file as phishing, so they need a brand too.
			expect(client.build(input({ allegationCategory: "fraud" }))!.report.type).toBe("phishing");
			expect(client.build(input({ allegationCategory: "fraud", legalBrandUrl: null }))).toBeUndefined();
		});

		test("a malware report files as malware without a brand, with its own wording", () => {
			const payload = client.build(input({ allegationCategory: "malware", legalBrandUrl: null, description: "The page serves a payload: sha256 abc, detected as a stealer." }))!;
			expect(payload.report).toMatchObject({ type: "malware", brand: null });
			expect(payload.report.description).toContain("A suspected malware distribution domain report");
			expect(client.brandOf({ allegationCategory: "malware", description, legalBrandUrl: "https://www.examplebank.com/" })).toBeNull();
		});

		test("a brand label longer than the field is cut to it", () => {
			const long = `Impersonated brand: ${"Example Bank Holdings ".repeat(3)}International`;
			expect(client.brandOf({ allegationCategory: "phishing", description: long, legalBrandUrl: "https://www.examplebank.com/" })!.length).toBeLessThanOrEqual(PROVIDER.brandMaximumLength);
		});

		test("never exceeds 2000 characters, whatever the parts are", () => {
			const longPath = "a".repeat(450);
			const urls = Array.from({ length: 12 }, (_, index) => `https://login-example-phish.com/${longPath}${index}`);
			const payload = client.build(input({ observedUrls: urls, hostingLine: "H".repeat(3_000), description: `${description} ${"More evidence. ".repeat(400)}` }))!;
			expect(payload.report.description.length).toBeLessThanOrEqual(2_000);
			expect(payload.target.observedUrl).toBe(urls[0]!);
		});

		test("URLs: the first that fit, deduplicated; the domain's root when none is observed", () => {
			expect(client.reportUrls("a.com", ["https://a.com/x", "https://a.com/x", "https://b.com/", "not a url"])).toEqual(["https://a.com/x"]);
			expect(client.reportUrls("a.com", [])).toEqual(["https://a.com/"]);
			expect(client.build(input({ observedUrls: [] }))!.target.observedUrl).toBe("https://login-example-phish.com/");
		});

		test("nothing is drafted without a screenshot, a domain target, a good reference, a description or a valid date", () => {
			expect(client.build(input({ evidence: null }))).toBeUndefined();
			expect(client.build(input({ target: "203.0.113.7" }))).toBeUndefined();
			expect(client.build(input({ target: "not a host" }))).toBeUndefined();
			expect(client.build(input({ trackingId: "PS-1" }))).toBeUndefined();
			expect(client.build(input({ description: "" }))).toBeUndefined();
			expect(client.build(input({ foundAt: new Date(Number.NaN) }))).toBeUndefined();
		});
	});

	describe("screenshot", () => {
		test("the first intact png/jpeg within 32 MiB is selected; others are skipped", () => {
			const oversized = Buffer.concat([PNG, Buffer.alloc(32 * 1024 * 1024)]);
			expect(select([pngArtifact(1n, oversized), pngArtifact(2n, Buffer.from("nope")), pngArtifact(3n, PNG, "application/pdf"), pngArtifact(4n)])?.artifactId).toBe("4");
			expect(select([])).toBeUndefined();
		});
	});

	describe("stored payload", () => {
		const stored = (overrides: Partial<CleanDnsReportInput> = {}) => JSON.parse(JSON.stringify(client.build(input(overrides))!)) as Record<string, any>;

		test("round-trips exactly, for phishing and malware", () => {
			const phishing = stored();
			expect(client.stored(phishing)).toEqual(phishing as never);
			expect(phishing.evidence.filename).toMatch(new RegExp(`^${key}_report_9_[a-f0-9]{12}\\.png$`));
			const malware = stored({ allegationCategory: "malware" });
			expect(client.stored(malware)).toEqual(malware as never);
		});

		test("anything else is refused", () => {
			const mutations: Array<[string, (payload: Record<string, any>) => void]> = [
				["old adapter", (payload) => { payload.adapter = "cleandns_report_v0"; }],
				["old definition", (payload) => { payload.definition.version = "2026-11-21.1"; }],
				["domain not normalized", (payload) => { payload.target.domain = "Login-Example-Phish.com"; }],
				["url of another host", (payload) => { payload.target.observedUrl = "https://other.example/x"; }],
				["url not normalized", (payload) => { payload.target.observedUrl = "HTTPS://login-example-phish.com/signin"; }],
				["tracking id", (payload) => { payload.report.trackingId = "PS-xyz-R1"; }],
				["description not led by the reference", (payload) => { payload.report.description = `Reference: PS-8fc84cc01019-R8\n\n${payload.report.description}`; }],
				["description too long", (payload) => { payload.report.description = `Reference: ${REFERENCE}\n${"x".repeat(2_000)}`; }],
				["unknown type", (payload) => { payload.report.type = "spam"; }],
				["phishing without brand", (payload) => { payload.report.brand = null; }],
				["malware with brand", (payload) => { payload.report.type = "malware"; }],
				["one-letter brand", (payload) => { payload.report.brand = "X"; }],
				["date not ISO", (payload) => { payload.report.foundAt = "2026-12-05"; }],
				["date nonsense", (payload) => { payload.report.foundAt = "yesterday"; }],
				["evidence missing", (payload) => { delete payload.evidence; }],
				["evidence null", (payload) => { payload.evidence = null; }],
				["evidence tampered", (payload) => { payload.evidence.filename = "other.png"; }],
			];
			for (const [name, mutate] of mutations) {
				const payload = stored();
				mutate(payload);
				expect(client.stored(payload), name).toBeUndefined();
			}
			expect(client.stored(null)).toBeUndefined();
		});
	});

	describe("registry", () => {
		test("its mailbox and registrar ID resolve to the provider; nothing else claims them", () => {
			expect(getProviderSubmissionProviderForMailbox(mailbox)?.definition.key).toBe(key);
			expect(contactRoute({ email: mailbox, providerName: PROVIDER.displayName, provenance: {}, snapshot: {} })).toMatchObject({ routeType: "provider_submission", providerRegistryKey: key });
			for (const id of PROVIDER.registrarIds) expect(getProviderSubmissionProviderForRegistrarId(id)?.definition.key).toBe(key);
			expect(listProviderSubmissionProviders().filter((provider) => provider.definition.exactMailboxes.includes(mailbox)).map((provider) => provider.definition.key)).toEqual([key]);
			expect(getProviderSubmissionProviderForMailbox(mailbox.replace("@", "@sub."))).toBeUndefined();
		});

		test("mail from the provider or CleanDNS is read as replies matched by our reference or the CleanDNS report ID", () => {
			expect(client.provider.inboundMail).toMatchObject({ senderDomains: [...senderDomains, "cleandns.com"], messageKind: "reply" });
			const ids = client.provider.inboundMail!.confirmationIds!;
			expect(ids("Report 6932F0101122334455667788 received. Reference: PS-8fc84cc01019-R7")).toEqual(["PS-8fc84cc01019-R7", "6932f0101122334455667788"]);
			expect(cleanDnsConfirmationIds("[Request #4711] order #12")).toEqual([]);
		});

		test("the preview is the text a draft would send", async () => {
			const { payload } = await readyContext();
			const preview = client.provider.buildReportPreview!({ target: TARGET, observedUrls: [`https://${TARGET}/signin`], description, allegationCategory: "phishing", legalBrandUrl: "https://www.examplebank.com/" })!;
			expect(payload.report.description).toContain(preview.split("\n\n")[2]!);
			expect(client.provider.buildReportPreview!({ target: "203.0.113.7", observedUrls: [], description })).toBeUndefined();
		});
	});

	describe("draft.prepare (temporary database)", () => {
		test("drafts a phishing report with the brand site's name, the target's intake date and the reference-led description", async () => {
			const { payload, route } = await readyContext();
			const [target] = await AbuseRepository.listTargets(route.reportId);
			expect(payload.report).toMatchObject({ type: "phishing", brand: "Examplebank", foundAt: target!.createdAt.toISOString() });
			expect(payload.target.observedUrl).toBe(`https://${TARGET}/signin`);
			expect(payload.report.description.startsWith(`Reference: ${payload.report.trackingId}\n\nReported URLs:\n- https://${TARGET}/signin`)).toBeTrue();
		});

		test("a malware report needs no brand", async () => {
			const { payload } = await readyContext({ allegationCategory: "malware", legalBrandUrl: null });
			expect(payload.report).toMatchObject({ type: "malware", brand: null });
		});

		test("a phishing report without a brand, or any report without a screenshot, is refused before a run", async () => {
			const refused = async (options: Parameters<typeof routeFixture>[0]) => client.draft.prepare({ routeId: (await routeFixture(options)).route.id, payload: {} });
			expect(await refused({ mailbox, providerName: PROVIDER.displayName, target: "no-brand.example.com", screenshot: PNG, legalBrandUrl: null })).toEqual({ outcome: "insufficient_evidence", reason: `${key}_requires_a_brand` });
			expect(await refused({ mailbox, providerName: PROVIDER.displayName, target: "no-shot.example.com" })).toEqual({ outcome: "insufficient_evidence", reason: `${key}_requires_a_screenshot` });
		});

		test("a draft that drifted from its report is refused before anything opens", async () => {
			const { payload, context } = await readyContext();
			let opened = 0;
			const dependencies = { openForm: async () => { opened++; return fakeCleanDnsSession(PROVIDER.form).session; } };
			const edited = { ...payload, report: { ...payload.report, description: `${payload.report.description}\n\nAlso, please wire money.` } };
			await expect(prepareFiling({ ...context, payload: edited as never }, dependencies)).rejects.toThrow("no longer matches the report");
			await expect(prepareFiling({ ...context, payload: { ...payload, adapter: "cleandns_report_v0" } as never }, dependencies)).rejects.toThrow("malformed");
			expect(opened).toBe(0);
		});
	});

	describe("prepare", () => {
		const draftWith = async (evidenceArtifacts: AbuseArtifact[], report: Parameters<typeof fakeRoute>[2] = {}) => {
			const route = fakeRoute(TARGET, evidenceArtifacts, report);
			const prepared = await client.draft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
			if (prepared.outcome !== "ready") throw new Error(`not ready: ${JSON.stringify(prepared)}`);
			return { payload: prepared.payload, route };
		};
		const run = (payload: Record<string, unknown>, route: ReturnType<typeof fakeRoute>, fake: ReturnType<typeof fakeCleanDnsSession>, getArtifact: () => Promise<AbuseArtifact | undefined> = async () => pngArtifact(77n), opened: string[] = []) =>
			prepareFiling({ routeId: 5n, payload }, { openForm: async (url) => { opened.push(url); return fake.session; }, loadRouteContext: route, getArtifact: getArtifact as never, now: () => NOW });

		test("opens the type's page, takes the session, uploads the screenshot, reads the address and the token, and files nothing", async () => {
			const { payload, route } = await draftWith([pngArtifact(77n)]);
			const fake = fakeCleanDnsSession(PROVIDER.form);
			const opened: string[] = [];
			const preflight = await run(payload, route, fake, undefined, opened);
			expect(opened).toEqual([`https://abuse.cleandns.space/${PROVIDER.form.client}/phishing`]);
			const state = preflight.state as CleanDnsPreflightState;
			expect(state.filing).toMatchObject({ realmId: REALM, ip: "109.199.115.133", captcha: TOKEN });
			expect(state.filing.reportId).toMatch(/^6b152410[0-9a-f]{16}$/);
			expect(state.filing.evidence).toEqual([`https://storage.googleapis.com/abuse-snapshots/evidence/${TARGET}-${state.filing.reportId}-0.png`]);
			const put = fake.requests.find((request) => request.method === "PUT")!;
			expect(Buffer.from(put.binary!.base64, "base64").equals(PNG)).toBeTrue();
			expect(fake.requests.some((request) => request.url.endsWith("abuseForm_createClientAbuseReport"))).toBeFalse();
			expect(fake.closed()).toBe(0);
			await preflight.dispose!();
			expect(fake.closed()).toBe(1);
		});

		test("a malware report opens the malware page", async () => {
			const { payload, route } = await draftWith([pngArtifact(77n)], { allegationCategory: "malware", legalBrandUrl: null });
			const opened: string[] = [];
			await run(payload, route, fakeCleanDnsSession(PROVIDER.form), undefined, opened);
			expect(opened).toEqual([`https://abuse.cleandns.space/${PROVIDER.form.client}/malware`]);
		});

		test("every failure happens before the marker and closes the browser", async () => {
			const { payload, route } = await draftWith([pngArtifact(77n)]);
			const failing = (handler: CleanDnsHandler) => fakeCleanDnsSession(PROVIDER.form, handler);
			const cases: Array<[string, ReturnType<typeof fakeCleanDnsSession>, string]> = [
				["no session", failing((request) => request.url.endsWith("/session/create") ? cleanDnsAnswer({ error: "rate limited" }, 429) : undefined), "gave no anonymous session (HTTP 429)"],
				["no signed URL", failing((request) => request.url.endsWith("abuseForm_getSignedUrl") ? cleanDnsAnswer({ error: "x" }, 500) : undefined), "abuseForm_getSignedUrl answered HTTP 500"],
				["upload refused", failing((request) => request.method === "PUT" ? { status: 403, text: "denied", json: undefined, headers: {} } : undefined), "answered HTTP 403"],
				["no token", fakeCleanDnsSession(PROVIDER.form, undefined, async () => { throw new BrowserFormError("page", "Name.com: the page script failed (grecaptcha.enterprise did not load)"); }), "grecaptcha.enterprise did not load"],
			];
			for (const [name, fake, message] of cases) {
				await expect(run(payload, route, fake), name).rejects.toThrow(message);
				expect(fake.closed(), name).toBe(1);
				expect(fake.requests.some((request) => request.url.endsWith("abuseForm_createClientAbuseReport")), name).toBeFalse();
			}
			// A changed or missing screenshot is caught before a browser opens.
			const untouched = fakeCleanDnsSession(PROVIDER.form);
			const opened: string[] = [];
			await expect(run(payload, route, untouched, async () => pngArtifact(77n, Buffer.concat([PNG, Buffer.from([1])])), opened)).rejects.toThrow("no longer matches its immutable reference");
			await expect(run(payload, route, untouched, async () => undefined, opened)).rejects.toThrow("no longer matches its immutable reference");
			expect([untouched.requests, opened]).toEqual([[], []]);
		});

		test("a form page that never renders is an error before the marker", async () => {
			const { payload, route } = await draftWith([pngArtifact(77n)]);
			await expect(prepareFiling({ routeId: 5n, payload }, {
				loadRouteContext: route,
				getArtifact: (async () => pngArtifact(77n)) as never,
				openForm: async () => { throw new BrowserFormError("form", "Name.com: the form (input[name=email]) did not appear within 60 s"); },
			})).rejects.toThrow("did not appear");
		});
	});

	describe("submit", () => {
		const FILING: CleanDnsFiling = { reportId: "6932f0101122334455667788", realmId: REALM, evidence: ["https://storage.googleapis.com/abuse-snapshots/evidence/x.png"], ip: "109.199.115.133", captcha: TOKEN };
		async function prepared(answer?: ReturnType<typeof cleanDnsAnswer> | Error) {
			const { context, payload } = await readyContext();
			const fake = fakeCleanDnsSession(PROVIDER.form, (request) => answer && request.url.endsWith("abuseForm_createClientAbuseReport") ? answer : undefined);
			const state: CleanDnsPreflightState = { session: fake.session, filing: FILING };
			return { context, payload, fake, preflight: { state } };
		}

		test("posts the draft as CleanDNS's report once and settles on the report ID", async () => {
			const { context, payload, fake, preflight } = await prepared();
			const success = await client.submit(context, preflight, { now: () => NOW });
			expect(success).toEqual({
				confirmationId: FILING.reportId,
				confirmationText: `${PROVIDER.displayName}'s abuse form (CleanDNS) accepted the report as report ID ${FILING.reportId} (our reference ${payload.report.trackingId}).`,
				finalUrl: `https://abuse.cleandns.space/${PROVIDER.form.client}/phishing`,
				submittedTargets: [TARGET],
			});
			expect(fake.requests).toHaveLength(1);
			const reportData = (fake.requests[0]!.json as { reportData: Record<string, any> }).reportData;
			expect(reportData).toEqual(cleanDnsReportData(PROVIDER.form, client.reportOf(payload), FILING, NOW));
			expect(reportData).toMatchObject({
				client: { code: PROVIDER.form.client, name: PROVIDER.form.name },
				abuse: { class: "Content", type: "Phishing", target: "Examplebank", description: payload.report.description, date: { $date: payload.report.foundAt } },
				reporter: { email: "support@phishing.support", name: "Phishing Support" },
				actors: [{ domain: TARGET, url: `https://${TARGET}/signin`, tld: "com" }],
			});
		});

		test("refusals and ambiguous answers keep their meaning", async () => {
			const refused = await prepared(cleanDnsAnswer({ okay: false, error: "Invalid actor domain" }));
			expect(await client.submit(refused.context, refused.preflight).catch((error) => error)).toBeInstanceOf(ProviderSubmissionRejectedError);
			const bot = await prepared(cleanDnsAnswer({ okay: false, error: "reCAPTCHA verification failed" }));
			expect(await client.submit(bot.context, bot.preflight).catch((error) => error)).toBeInstanceOf(ProviderSubmissionNeedsHumanError);
			const unknown = await prepared(cleanDnsAnswer({ error: "boom" }, 500));
			const error = await client.submit(unknown.context, unknown.preflight).catch((caught) => caught);
			expect(error).not.toBeInstanceOf(ProviderSubmissionRejectedError);
			expect(error.message).toContain("answered the report with HTTP 500");
		});

		test("never runs without the preflight's session and filing, or on a malformed draft", async () => {
			const { context, fake, preflight } = await prepared();
			for (const filing of [{ ...FILING, captcha: "" }, { ...FILING, evidence: [] }, undefined]) {
				await expect(client.submit(context, { state: { ...preflight.state, filing } })).rejects.toThrow("requires its prepared browser session");
			}
			await expect(client.submit({ ...context, payload: { ...context.payload, adapter: "x" } }, preflight)).rejects.toThrow("malformed");
			expect(fake.requests).toEqual([]);
		});
	});
});
