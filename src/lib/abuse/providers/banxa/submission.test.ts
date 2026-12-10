import { describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "../../../db/entities/submissions";
import { useTemporaryDatabase } from "../../../db/test_helpers";
import { PAYMENT_ONRAMP_EVIDENCE_NAME, reportPaymentOnramp } from "../../../payment_onramps/reporting";
import { sha256Hex } from "../../../util/hash";
import { AbuseRepository } from "../../repository";
import { resolveAbuseTarget } from "../../resolver";
import { contactRoute } from "../../resolver/routes";
import type { AbuseArtifact } from "../../schema";
import { BrowserFormError, type BrowserFormField, type BrowserFormResponse } from "../kit/browser_form";
import { pngArtifact, PNG, verifiedPrepare } from "../kit/testing";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
} from "../submission_contracts";
import { executeProviderSubmission } from "../submission_execution";
import { getProviderSubmissionProviderForMailbox } from "../submission_registry_default";
import { BANXA_PROVIDER as PROVIDER } from "./definition";
import { banxaProvider } from "./index";
import { storedBanxaSubmissionPayload } from "./payload";
import {
	banxaDraft,
	prepareBanxaExternalSubmission as rawPrepare,
	submissionFields,
	submitBanxaSubmission,
	type BanxaFormSession,
	type BanxaPreflightState,
} from "./submission";

const prepareExternal = verifiedPrepare(banxaDraft, rawPrepare);

useTemporaryDatabase();

const RENDERED_FIELDS: BrowserFormField[] = [
	["utf8", "✓"],
	["authenticity_token", "csrf-token-123"],
	["helpdesk_ticket[ticket_type]", ""],
	["helpdesk_ticket[custom_field][cf_order_reference_1051165]", ""],
	["helpdesk_ticket[custom_field][cf_country191415_1051165]", ""],
	["helpdesk_ticket[email]", ""],
	["helpdesk_ticket[name]", ""],
	["helpdesk_ticket[ticket_body_attributes][description_html]", ""],
	["meta[user_agent]", "Mozilla/5.0"],
	["meta[enterprise_enabled]", "false"],
	["helpdesk_ticket[form_id]", "1388"],
];

type Call =
	| { kind: "select"; selector: string; value: string }
	| { kind: "fields"; pattern: string }
	| { kind: "evaluate" }
	| { kind: "captcha"; captcha: string }
	| { kind: "submit"; url: string; fields: BrowserFormField[]; timeoutMs: number | undefined };

function fakeSession(options: {
	fields?: BrowserFormField[];
	selected?: boolean;
	hasRecaptcha?: boolean;
	captcha?: () => Promise<string>;
	submit?: () => BrowserFormResponse | Error;
} = {}) {
	const calls: Call[] = [];
	let closed = 0;
	const session: BanxaFormSession = {
		selectOption: async (selector, value) => {
			calls.push({ kind: "select", selector, value });
			return options.selected ?? true;
		},
		readFormFields: async (pattern) => {
			calls.push({ kind: "fields", pattern });
			return options.fields ?? RENDERED_FIELDS;
		},
		readGlobal: async () => undefined,
		evaluate: async () => {
			calls.push({ kind: "evaluate" });
			return (options.hasRecaptcha ?? false) as never;
		},
		waitForCaptchaToken: async (kind) => {
			calls.push({ kind: "captcha", captcha: kind });
			return options.captcha ? options.captcha() : "03AF-RECAPTCHA-TOKEN";
		},
		postForm: async () => {
			throw new Error("postForm should not be called directly; use submitForm");
		},
		submitForm: async (url, fields, timeoutMs) => {
			calls.push({ kind: "submit", url, fields: [...fields], timeoutMs });
			const result = options.submit?.() ?? {
				status: 200,
				url: "https://support.banxa.com/en/support/tickets/789012",
				text: "<html><body><div class='alert'>Your ticket has been created. Ticket #789012</div></body></html>",
				json: undefined,
				headers: { "content-type": "text/html" },
			};
			if (result instanceof Error) throw result;
			return result;
		},
		close: async () => { closed++; },
	};
	return { session, calls, closed: () => closed };
}

function makeJsonEvidenceArtifact(id: bigint): AbuseArtifact {
	const body = Buffer.from(JSON.stringify({
		kind: "payment_onramp_drop",
		pageUrl: "https://whalewins.site/",
		observedAt: "2026-12-10T10:00:00.000Z",
		drop: {
			provider: "banxa",
			key: "banxa:or2",
			targetId: "or2",
			merchantId: "or2",
			endpointUrl: "https://or2.banxa.com/verification?coinType=BTC",
			hostname: "or2.banxa.com",
			walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
			cryptoAsset: "BTC",
		},
	}));
	return {
		...pngArtifact(id, PNG),
		reportId: 9n,
		name: PAYMENT_ONRAMP_EVIDENCE_NAME,
		mimeType: "application/json",
		blob: body,
		size: body.byteLength,
		sha256: sha256Hex(body),
	};
}

function fakeRoute(overrides: Partial<{ evidenceArtifacts: AbuseArtifact[]; target: string; observedUrls: string[]; description: string }> = {}) {
	const screenshot = { ...pngArtifact(77n, PNG), reportId: 9n };
	const jsonEvidence = makeJsonEvidenceArtifact(78n);
	const artifacts = overrides.evidenceArtifacts ?? [screenshot, jsonEvidence];
	const loadRouteContext = async () => ({
		route: {
			id: 5n,
			reportId: 9n,
			routeType: "provider_submission",
			providerRegistryKey: "banxa",
			providerDefinitionVersion: PROVIDER.version,
			providerDefinitionHash: PROVIDER.contentHash,
			routeMetadata: {},
		},
		report: {
			id: 9n,
			submissionId: 377486973465530391n,
			allegationCategory: "fraud",
			legalBrandUrl: null,
			description: overrides.description ?? "Payment-rail compliance notification for Banxa: confirmed fraudulent site https://whalewins.site/ funnels victims into a Banxa checkout.",
			createdAt: new Date("2026-12-10T10:00:00Z"),
		},
		target: {
			normalizedTarget: overrides.target ?? "banxa-merchant:or2",
			targetType: "service_account",
			observedUrls: overrides.observedUrls ?? ["https://or2.banxa.com/verification?coinType=BTC"],
		},
		evidenceArtifacts: artifacts,
		targets: [],
	}) as never;
	const getArtifact = async (_reportId: bigint, id: bigint) => artifacts.find((candidate) => candidate.id === id);
	return { loadRouteContext, getArtifact };
}

describe("registry & routing", () => {
	test("fraud@banxa.com resolves to banxaProvider with plain email fallback", () => {
		expect(getProviderSubmissionProviderForMailbox("fraud@banxa.com")?.definition.key).toBe("banxa");
		expect(contactRoute({ email: "fraud@banxa.com", providerName: "Banxa Compliance", provenance: {}, snapshot: {} })).toMatchObject({
			routeType: "provider_submission",
			providerRegistryKey: "banxa",
			verifiedEmail: "fraud@banxa.com",
		});
		expect(banxaProvider.definition.emailFallback).toEqual({ format: "plain" });
		expect(banxaProvider.inboundMail).toMatchObject({ senderDomains: ["banxa.com", "freshdesk.com"], messageKind: "reply" });
	});

	test("Slice 3 banxa-merchant:* target resolves to Banxa portal and falls back to fraud@banxa.com on rejection", async () => {
		await SubmissionsEntity.create({
			id: 901n,
			kind: "website",
			data: { kind: "website", website: { url: "https://whalewins.site/" } },
			dedupeKey: "banxa-submission-test-901",
		});
		const created = await reportPaymentOnramp({
			submissionId: 901n,
			sourceReportId: 1n,
			drop: {
				provider: "banxa",
				key: "banxa:or2",
				targetId: "or2",
				merchantId: "or2",
				endpointUrl: "https://or2.banxa.com/verification?coinType=BTC",
				hostname: "or2.banxa.com",
				walletAddresses: ["bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh"],
				cryptoAsset: "BTC",
			},
			pageUrl: "https://whalewins.site/",
			observedAt: new Date("2026-12-10T10:00:00Z"),
			reporter: {},
		});
		const [target] = await AbuseRepository.listTargets(created.reportId);
		const resolved = await resolveAbuseTarget(target!);
		expect(resolved.routes[0]).toMatchObject({
			routeType: "provider_submission",
			providerRegistryKey: "banxa",
			verifiedEmail: "fraud@banxa.com",
		});
		const route = await AbuseRepository.upsertResolvedRoute(target!.id, resolved.routes[0]!);
		const rejectingProvider = {
			...banxaProvider,
			prepareExternalSubmission: async () => ({ state: {} }),
			submitPrepared: async () => {
				throw new ProviderSubmissionRejectedError("Banxa portal validation failed");
			},
		};
		const outcome = await executeProviderSubmission({ routeId: route.id, provider: rejectingProvider });
		expect(outcome.outcome).toBe("provider_rejected");
		const routes = await AbuseRepository.listRoutes(created.reportId);
		const fallback = routes.find((candidate) => candidate.routeKey.startsWith("email-fallback:"));
		expect(fallback).toMatchObject({
			routeType: "email",
			verifiedEmail: "fraud@banxa.com",
			status: "verified",
		});
	});
});

describe("prepareBanxaExternalSubmission", () => {
	test("selects 'Report a scam', verifies CSRF & fields, solves reCAPTCHA when present, and loads both screenshot & JSON attachments", async () => {
		const route = fakeRoute();
		const prepared = await banxaDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route.loadRouteContext });
		if (prepared.outcome !== "ready") throw new Error("expected ready");
		const fake = fakeSession({ hasRecaptcha: true });
		const preflight = await prepareExternal(
			{ routeId: 5n, payload: prepared.payload },
			{ openForm: async () => fake.session, loadRouteContext: route.loadRouteContext, getArtifact: route.getArtifact },
		);
		expect(fake.calls).toEqual([
			{ kind: "select", selector: PROVIDER.selectors.ticketType, value: "Report a scam" },
			{ kind: "fields", pattern: ".*" },
			{ kind: "select", selector: PROVIDER.selectors.country, value: "N/A Not Available" },
			{ kind: "evaluate" },
			{ kind: "captcha", captcha: "recaptcha" },
		]);
		const state = preflight.state as BanxaPreflightState;
		expect(state.authenticityToken).toBe("csrf-token-123");
		expect(state.formId).toBe("1388");
		expect(state.captchaToken).toBe("03AF-RECAPTCHA-TOKEN");
		expect(state.files.map((f) => f.mimeType)).toEqual(["image/png", "application/json"]);
		await preflight.dispose!();
		expect(fake.closed()).toBe(1);
	});

	test("skips reCAPTCHA wait when no widget is rendered on the form", async () => {
		const route = fakeRoute({ evidenceArtifacts: [] });
		const prepared = await banxaDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route.loadRouteContext });
		if (prepared.outcome !== "ready") throw new Error("expected ready");
		const fake = fakeSession({ hasRecaptcha: false });
		const preflight = await prepareExternal(
			{ routeId: 5n, payload: prepared.payload },
			{ openForm: async () => fake.session, loadRouteContext: route.loadRouteContext, getArtifact: route.getArtifact },
		);
		const state = preflight.state as BanxaPreflightState;
		expect(state.captchaToken).toBeUndefined();
		expect(state.files).toEqual([]);
		expect(fake.calls.some((call) => call.kind === "captcha")).toBe(false);
		await preflight.dispose!();
	});

	test("closes the browser on preflight failures (missing option, missing CSRF, CAPTCHA failure)", async () => {
		const route = fakeRoute({ evidenceArtifacts: [] });
		const prepared = await banxaDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route.loadRouteContext });
		if (prepared.outcome !== "ready") throw new Error("expected ready");

		const missingOption = fakeSession({ selected: false });
		await expect(prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => missingOption.session, loadRouteContext: route.loadRouteContext }))
			.rejects.toThrow("no longer offers ticket type");
		expect(missingOption.closed()).toBe(1);

		const missingCsrf = fakeSession({ fields: RENDERED_FIELDS.filter(([name]) => name !== "authenticity_token") });
		await expect(prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => missingCsrf.session, loadRouteContext: route.loadRouteContext }))
			.rejects.toThrow("no longer renders authenticity_token");
		expect(missingCsrf.closed()).toBe(1);

		const failedCaptcha = fakeSession({
			hasRecaptcha: true,
			captcha: async () => { throw new BrowserFormError("captcha", "Banxa's reCAPTCHA: image grid not solved"); },
		});
		await expect(prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => failedCaptcha.session, loadRouteContext: route.loadRouteContext }))
			.rejects.toThrow("image grid not solved");
		expect(failedCaptcha.closed()).toBe(1);
	});
});

describe("submitBanxaSubmission", () => {
	async function prepareForSubmit(sessionOptions: Parameters<typeof fakeSession>[0] = {}) {
		const route = fakeRoute();
		const prepared = await banxaDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route.loadRouteContext });
		if (prepared.outcome !== "ready") throw new Error("expected ready");
		const fake = fakeSession(sessionOptions);
		const preflight = await prepareExternal(
			{ routeId: 5n, payload: prepared.payload },
			{ openForm: async () => fake.session, loadRouteContext: route.loadRouteContext, getArtifact: route.getArtifact },
		);
		return {
			context: { routeId: 5n, payload: prepared.payload },
			payload: storedBanxaSubmissionPayload(prepared.payload)!,
			preflight,
			fake,
		};
	}

	test("submits Freshdesk multipart fields and captures the Freshdesk ticket ID", async () => {
		const { context, payload, preflight, fake } = await prepareForSubmit({ hasRecaptcha: true });
		const result = await submitBanxaSubmission(context, preflight);
		expect(result).toEqual({
			confirmationId: "789012",
			confirmationText: "Banxa accepted the scam report (Freshdesk ticket #789012)",
			finalUrl: "https://support.banxa.com/en/support/tickets/789012",
			submittedTargets: ["banxa-merchant:or2"],
		});
		const submitCall = fake.calls.find((call) => call.kind === "submit");
		expect(submitCall?.kind).toBe("submit");
		if (submitCall?.kind === "submit") {
			expect(submitCall.url).toBe(PROVIDER.submitUrl);
			const fieldNames = submitCall.fields.map(([name]) => name);
			expect(fieldNames).toContain("authenticity_token");
			expect(fieldNames).toContain("helpdesk_ticket[ticket_type]");
			expect(fieldNames).toContain("helpdesk_ticket[custom_field][cf_order_reference_1051165]");
			expect(fieldNames).toContain("helpdesk_ticket[custom_field][cf_country191415_1051165]");
			expect(fieldNames).toContain("helpdesk_ticket[email]");
			expect(fieldNames).toContain("helpdesk_ticket[ticket_body_attributes][description_html]");
			expect(fieldNames).toContain("helpdesk_ticket[form_id]");
			expect(fieldNames).toContain("g-recaptcha-response");
			expect(submitCall.fields.filter(([name]) => name === "helpdesk_ticket[attachments][][resource]")).toHaveLength(2);
			expect(submitCall.fields.find(([name]) => name === "helpdesk_ticket[ticket_type]")?.[1]).toBe("Report a scam");
			expect(submitCall.fields.find(([name]) => name === "helpdesk_ticket[ticket_body_attributes][description_html]")?.[1]).toBe(payload.report.descriptionHtml);
		}
		await preflight.dispose!();
	});

	test("falls back to our tracking reference when confirmation page names no numeric ticket ID", async () => {
		const { context, payload, preflight } = await prepareForSubmit({
			submit: () => ({
				status: 200,
				url: "https://support.banxa.com/en/support/home",
				text: "<html><body><p>Thank you for contacting Banxa. Your ticket has been submitted.</p></body></html>",
				json: undefined,
				headers: {},
			}),
		});
		const result = await submitBanxaSubmission(context, preflight);
		expect(result.confirmationId).toBe(payload.report.trackingId);
		expect(result.submittedTargets).toEqual(["banxa-merchant:or2"]);
		await preflight.dispose!();
	});

	test("throws ProviderSubmissionRejectedError on 422 or re-rendered form validation errors (eligible for email fallback)", async () => {
		const { context: c1, preflight: p1 } = await prepareForSubmit({
			submit: () => ({
				status: 422,
				url: PROVIDER.reportUrl,
				text: "Unprocessable Entity: Order Reference is required",
				json: undefined,
				headers: {},
			}),
		});
		await expect(submitBanxaSubmission(c1, p1)).rejects.toThrow(ProviderSubmissionRejectedError);
		await p1.dispose!();

		const { context: c2, preflight: p2 } = await prepareForSubmit({
			submit: () => ({
				status: 200,
				url: PROVIDER.submitUrl,
				text: '<form id="new_helpdesk_ticket"><div class="invalid-feedback">Please fill all required fields</div></form>',
				json: undefined,
				headers: {},
			}),
		});
		await expect(submitBanxaSubmission(c2, p2)).rejects.toThrow(ProviderSubmissionRejectedError);
		await p2.dispose!();
	});

	test("throws ProviderSubmissionNeedsHumanError when Banxa rejects CAPTCHA (eligible for email fallback)", async () => {
		const { context, preflight } = await prepareForSubmit({
			submit: () => ({
				status: 200,
				url: PROVIDER.submitUrl,
				text: '<form id="new_helpdesk_ticket"><div class="alert">reCAPTCHA verification failed. Please complete the captcha.</div></form>',
				json: undefined,
				headers: {},
			}),
		});
		await expect(submitBanxaSubmission(context, preflight)).rejects.toThrow(ProviderSubmissionNeedsHumanError);
		await preflight.dispose!();
	});

	test("throws ProviderSubmissionNotSentError on Cloudflare edge 403 challenge", async () => {
		const { context, preflight } = await prepareForSubmit({
			submit: () => ({
				status: 403,
				url: PROVIDER.submitUrl,
				text: "<html><title>Just a moment...</title></html>",
				json: undefined,
				headers: { "cf-mitigated": "challenge" },
			}),
		});
		await expect(submitBanxaSubmission(context, preflight)).rejects.toThrow(ProviderSubmissionNotSentError);
		await preflight.dispose!();
	});

	test("omits conditional fields from submissionFields when the page did not render them", async () => {
		const { payload } = await prepareForSubmit();
		const fields = submissionFields(payload, {
			authenticityToken: "tok",
			formId: "1388",
			hiddenMeta: [],
			hasOrderReferenceField: false,
			hasCountryField: false,
			hasNameField: false,
			captchaToken: undefined,
			files: [],
		});
		const names = fields.map(([name]) => name);
		expect(names).not.toContain(PROVIDER.fields.orderReference);
		expect(names).not.toContain(PROVIDER.fields.country);
		expect(names).not.toContain(PROVIDER.fields.name);
		expect(names).not.toContain(PROVIDER.fields.recaptcha);
	});
});
