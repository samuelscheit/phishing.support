import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import { contactRoute } from "../../resolver/routes";
import type { AbuseArtifact } from "../../schema";
import { BrowserFormError } from "../kit/browser_form";
import { cleanDnsReportData, type CleanDnsFiling } from "../kit/cleandns";
import { cleanDnsAnswer, fakeCleanDnsSession, REALM, TOKEN, type CleanDnsHandler } from "../kit/cleandns_testing";
import { DESCRIPTION as description, pngArtifact as png, PNG, readyDraft, TARGET, verifiedPrepare } from "../kit/testing";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError } from "../submission_contracts";
import { NAME_COM_PROVIDER as PROVIDER } from "./definition";
import { nameComConfirmationIds, nameComProvider } from "./index";
import { storedNameComSubmissionPayload } from "./payload";
import { prepareNameComExternalSubmission as rawPrepareNameComExternalSubmission, nameComDraft, nameComReport, submitNameComSubmission, type NameComPreflightState } from "./submission";

const prepareNameComExternalSubmission = verifiedPrepare(nameComDraft, rawPrepareNameComExternalSubmission);

useTemporaryDatabase();

const NOW = Date.parse("2026-12-06T09:00:00.000Z");
const readyContext = (options: { legalBrandUrl?: string | null; allegationCategory?: "phishing" | "malware"; screenshot?: Buffer | undefined } = {}) =>
	readyDraft({ mailbox: "abuse@name.com", providerName: "Name.com", screenshot: PNG, ...options }, nameComDraft.prepare, storedNameComSubmissionPayload);

function fakeRoute(domain: string, evidenceArtifacts: AbuseArtifact[], report: { allegationCategory?: string; legalBrandUrl?: string | null } = {}) {
	return async () => ({
		route: { id: 5n, reportId: 9n, routeType: "provider_submission", providerRegistryKey: "name_com", providerDefinitionVersion: PROVIDER.version, providerDefinitionHash: PROVIDER.contentHash, routeMetadata: {} },
		report: { id: 9n, submissionId: 377486973465530391n, allegationCategory: "phishing", legalBrandUrl: "https://www.examplebank.com/", description, ...report },
		target: { normalizedTarget: domain, targetType: "domain", observedUrls: [`https://${domain}/signin`], createdAt: new Date("2026-12-05T14:01:02.345Z") },
		evidenceArtifacts,
		targets: [],
	}) as never;
}

describe("registry", () => {
	test("abuse@name.com and IANA 625 resolve to the provider; nothing else claims them", async () => {
		const { getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId, listProviderSubmissionProviders } = await import("../submission_registry_default");
		expect(getProviderSubmissionProviderForMailbox("abuse@name.com")?.definition.key).toBe("name_com");
		expect(contactRoute({ email: "abuse@name.com", providerName: "Name.com", provenance: {}, snapshot: {} })).toMatchObject({ routeType: "provider_submission", providerRegistryKey: "name_com" });
		expect(getProviderSubmissionProviderForRegistrarId(625)?.definition.key).toBe("name_com");
		expect(listProviderSubmissionProviders().filter((provider) => provider.definition.exactMailboxes.includes("abuse@name.com")).map((provider) => provider.definition.key)).toEqual(["name_com"]);
		expect(getProviderSubmissionProviderForMailbox("abuse@sub.name.com")).toBeUndefined();
	});

	test("mail from Name.com or CleanDNS is read as replies matched by our reference or the CleanDNS report ID", () => {
		expect(nameComProvider.inboundMail).toMatchObject({ senderDomains: ["name.com", "cleandns.com"], messageKind: "reply" });
		const ids = nameComProvider.inboundMail!.confirmationIds!;
		expect(ids("Report 6932F0101122334455667788 received. Reference: PS-8fc84cc01019-R7")).toEqual(["PS-8fc84cc01019-R7", "6932f0101122334455667788"]);
		expect(nameComConfirmationIds("[Request #4711] order #12")).toEqual([]);
	});

	test("the preview is the text a draft would send", async () => {
		const { payload } = await readyContext();
		const preview = nameComProvider.buildReportPreview!({ target: TARGET, observedUrls: [`https://${TARGET}/signin`], description, allegationCategory: "phishing", legalBrandUrl: "https://www.examplebank.com/" })!;
		expect(payload.report.description).toContain(preview.split("\n\n")[2]!);
		expect(nameComProvider.buildReportPreview!({ target: "203.0.113.7", observedUrls: [], description })).toBeUndefined();
	});
});

describe("nameComDraft.prepare (temporary database)", () => {
	test("drafts a phishing report with the brand site's name, the target's intake date and the reference-led description", async () => {
		const { payload, route } = await readyContext();
		const [target] = await (await import("../../repository")).AbuseRepository.listTargets(route.reportId);
		expect(payload.report).toMatchObject({ type: "phishing", brand: "Examplebank", foundAt: target!.createdAt.toISOString() });
		expect(payload.target.observedUrl).toBe(`https://${TARGET}/signin`);
		expect(payload.report.description.startsWith(`Reference: ${payload.report.trackingId}\n\nReported URLs:\n- https://${TARGET}/signin`)).toBeTrue();
	});

	test("a malware report needs no brand", async () => {
		const { payload } = await readyContext({ allegationCategory: "malware", legalBrandUrl: null });
		expect(payload.report).toMatchObject({ type: "malware", brand: null });
	});

	test("a phishing report without a brand, or any report without a screenshot, is refused before a run", async () => {
		const { routeFixture } = await import("../kit/testing");
		const refused = async (options: Parameters<typeof routeFixture>[0]) => nameComDraft.prepare({ routeId: (await routeFixture(options)).route.id, payload: {} });
		expect(await refused({ mailbox: "abuse@name.com", providerName: "Name.com", target: "no-brand.example.com", screenshot: PNG, legalBrandUrl: null })).toEqual({ outcome: "insufficient_evidence", reason: "name_com_requires_a_brand" });
		expect(await refused({ mailbox: "abuse@name.com", providerName: "Name.com", target: "no-shot.example.com" })).toEqual({ outcome: "insufficient_evidence", reason: "name_com_requires_a_screenshot" });
	});

	test("a draft that drifted from its report is refused before anything opens", async () => {
		const { payload, context } = await readyContext();
		let opened = 0;
		const dependencies = { openForm: async () => { opened++; return fakeCleanDnsSession(PROVIDER.form).session; } };
		const edited = { ...payload, report: { ...payload.report, description: `${payload.report.description}\n\nAlso, please wire money.` } };
		await expect(prepareNameComExternalSubmission({ ...context, payload: edited as never }, dependencies)).rejects.toThrow("no longer matches the report");
		await expect(prepareNameComExternalSubmission({ ...context, payload: { ...payload, adapter: "name_com_report_v1" } as never }, dependencies)).rejects.toThrow("malformed");
		expect(opened).toBe(0);
	});
});

describe("prepareNameComExternalSubmission", () => {
	const draftWith = async (evidenceArtifacts: AbuseArtifact[], report: Parameters<typeof fakeRoute>[2] = {}) => {
		const route = fakeRoute(TARGET, evidenceArtifacts, report);
		const prepared = await nameComDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
		if (prepared.outcome !== "ready") throw new Error(`not ready: ${JSON.stringify(prepared)}`);
		return { payload: prepared.payload, route };
	};
	const run = (payload: Record<string, unknown>, route: ReturnType<typeof fakeRoute>, fake: ReturnType<typeof fakeCleanDnsSession>, getArtifact: () => Promise<AbuseArtifact | undefined> = async () => png(77n), opened: string[] = []) =>
		prepareNameComExternalSubmission({ routeId: 5n, payload }, { openForm: async (url) => { opened.push(url); return fake.session; }, loadRouteContext: route, getArtifact: getArtifact as never, now: () => NOW });

	test("opens the type's page, takes the session, uploads the screenshot, reads the address and the token, and files nothing", async () => {
		const { payload, route } = await draftWith([png(77n)]);
		const fake = fakeCleanDnsSession(PROVIDER.form);
		const opened: string[] = [];
		const preflight = await run(payload, route, fake, undefined, opened);
		expect(opened).toEqual(["https://abuse.cleandns.space/namecom/phishing"]);
		const state = preflight.state as NameComPreflightState;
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
		const { payload, route } = await draftWith([png(77n)], { allegationCategory: "malware", legalBrandUrl: null });
		const opened: string[] = [];
		await run(payload, route, fakeCleanDnsSession(PROVIDER.form), undefined, opened);
		expect(opened).toEqual(["https://abuse.cleandns.space/namecom/malware"]);
	});

	test("every failure happens before the marker and closes the browser", async () => {
		const { payload, route } = await draftWith([png(77n)]);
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
		await expect(run(payload, route, untouched, async () => png(77n, Buffer.concat([PNG, Buffer.from([1])])), opened)).rejects.toThrow("no longer matches its immutable reference");
		await expect(run(payload, route, untouched, async () => undefined, opened)).rejects.toThrow("no longer matches its immutable reference");
		expect([untouched.requests, opened]).toEqual([[], []]);
	});

	test("a form page that never renders is an error before the marker", async () => {
		const { payload, route } = await draftWith([png(77n)]);
		await expect(prepareNameComExternalSubmission({ routeId: 5n, payload }, {
			loadRouteContext: route,
			getArtifact: (async () => png(77n)) as never,
			openForm: async () => { throw new BrowserFormError("form", "Name.com: the form (input[name=email]) did not appear within 60 s"); },
		})).rejects.toThrow("did not appear");
	});
});

describe("submitNameComSubmission", () => {
	const FILING: CleanDnsFiling = { reportId: "6932f0101122334455667788", realmId: REALM, evidence: ["https://storage.googleapis.com/abuse-snapshots/evidence/x.png"], ip: "109.199.115.133", captcha: TOKEN };
	async function prepared(answer?: ReturnType<typeof cleanDnsAnswer> | Error) {
		const { context, payload } = await readyContext();
		const fake = fakeCleanDnsSession(PROVIDER.form, (request) => answer && request.url.endsWith("abuseForm_createClientAbuseReport") ? answer : undefined);
		const state: NameComPreflightState = { session: fake.session, filing: FILING };
		return { context, payload, fake, preflight: { state } };
	}

	test("posts the draft as CleanDNS's report once and settles on the report ID", async () => {
		const { context, payload, fake, preflight } = await prepared();
		const success = await submitNameComSubmission(context, preflight, { now: () => NOW });
		expect(success).toEqual({
			confirmationId: FILING.reportId,
			confirmationText: `Name.com's abuse form (CleanDNS) accepted the report as report ID ${FILING.reportId} (our reference ${payload.report.trackingId}).`,
			finalUrl: "https://abuse.cleandns.space/namecom/phishing",
			submittedTargets: [TARGET],
		});
		expect(fake.requests).toHaveLength(1);
		const reportData = (fake.requests[0]!.json as { reportData: Record<string, any> }).reportData;
		expect(reportData).toEqual(cleanDnsReportData(PROVIDER.form, nameComReport(payload), FILING, NOW));
		expect(reportData).toMatchObject({
			client: { code: "namecom", name: "Name.com" },
			abuse: { class: "Content", type: "Phishing", target: "Examplebank", description: payload.report.description, date: { $date: payload.report.foundAt } },
			reporter: { email: "support@phishing.support", name: "Phishing Support" },
			actors: [{ domain: TARGET, url: `https://${TARGET}/signin`, tld: "com" }],
		});
	});

	test("refusals and ambiguous answers keep their meaning", async () => {
		const refused = await prepared(cleanDnsAnswer({ okay: false, error: "Invalid actor domain" }));
		expect(await submitNameComSubmission(refused.context, refused.preflight).catch((error) => error)).toBeInstanceOf(ProviderSubmissionRejectedError);
		const bot = await prepared(cleanDnsAnswer({ okay: false, error: "reCAPTCHA verification failed" }));
		expect(await submitNameComSubmission(bot.context, bot.preflight).catch((error) => error)).toBeInstanceOf(ProviderSubmissionNeedsHumanError);
		const unknown = await prepared(cleanDnsAnswer({ error: "boom" }, 500));
		const error = await submitNameComSubmission(unknown.context, unknown.preflight).catch((caught) => caught);
		expect(error).not.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect(error.message).toContain("answered the report with HTTP 500");
	});

	test("never runs without the preflight's session and filing, or on a malformed draft", async () => {
		const { context, fake, preflight } = await prepared();
		for (const filing of [{ ...FILING, captcha: "" }, { ...FILING, evidence: [] }, undefined]) {
			await expect(submitNameComSubmission(context, { state: { ...preflight.state, filing } })).rejects.toThrow("requires its prepared browser session");
		}
		await expect(submitNameComSubmission({ ...context, payload: { ...context.payload, adapter: "x" } }, preflight)).rejects.toThrow("malformed");
		expect(fake.requests).toEqual([]);
	});
});
