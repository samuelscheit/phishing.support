import { describe, expect, test } from "bun:test";
import { useTemporaryDatabase } from "../../../db/test_helpers";

import type { AbuseArtifact } from "../../schema";
import { CaptchaError } from "../../../browser/captcha_state";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionNotSentError, ProviderSubmissionRejectedError } from "../submission_contracts";
import { selectProviderEvidenceImageArtifact } from "../kit/evidence";
import { mailedCodeFrom } from "../kit/mailed_code";
import { ERANET_PROVIDER } from "./definition";
import { buildEranetSubmissionPayload, ERANET_EVIDENCE_CONTRACT, eranetSubTypes, storedEranetSubmissionPayload } from "./payload";
import { prepareEranetExternalSubmission as rawPrepareEranetExternalSubmission, eranetDraft, requestEranetCodeOnPage, submitEranetSubmission, type EranetDependencies, type EranetSession } from "./submission";
import { sha256Hex } from "../../../util/hash";
import { verifiedPrepare } from "../kit/testing";

// Code mailbox leases and claimed code mails live in `abuse_locks`.
useTemporaryDatabase();

const prepareEranetExternalSubmission = verifiedPrepare(eranetDraft, rawPrepareEranetExternalSubmission);

// A minimal valid PNG: the evidence contract checks the magic bytes and digest.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const artifact = {
	id: 77n, reportId: 9n, name: "website.png", kind: "user_evidence_original", mimeType: "image/png",
	sha256: sha256Hex(PNG), size: PNG.byteLength, blob: PNG, metadata: {}, createdAt: new Date(),
} as unknown as AbuseArtifact;

const PHONE = "+49 89 1234567";
const ENVIRONMENT = { ABUSE_REPORTER_PHONE: PHONE };

function routeContext(allegationCategory: "phishing" | "malware" = "malware") {
	return async () => ({
		route: { id: 5n, routeType: "provider_submission", providerRegistryKey: "eranet", providerDefinitionVersion: ERANET_PROVIDER.version, providerDefinitionHash: ERANET_PROVIDER.contentHash },
		report: { id: 9n, submissionId: 375628583143477248n, allegationCategory, legalBrandUrl: null, description: "The page distributes malware.\nIt downloads and runs code from: hxxps://keychainagent[.]pro/x." },
		target: { normalizedTarget: "keychainagent.pro", targetType: "domain", observedUrls: ["https://keychainagent.pro/wksxgj/x"] },
		evidenceArtifacts: [artifact],
		targets: [],
	}) as never;
}

function eranetApi(responses: Record<string, () => Record<string, unknown>>) {
	const calls: Array<{ path: string; json?: Record<string, unknown>; upload?: { type: string; filename: string; mimeType: string; base64: string } }> = [];
	let closed = 0;
	const session: EranetSession = {
		call: async (path, body) => {
			calls.push({ path, ..."json" in body ? { json: body.json } : { upload: body.upload } });
			const respond = responses[path];
			if (!respond) throw new Error(`unexpected Eranet call ${path}`);
			return { RequestId: "r", ...respond() };
		},
		requestCode: async (email) => {
			calls.push({ path: "GetEmailCode", json: { Email: email } });
			const respond = responses.GetEmailCode;
			if (!respond) throw new Error("unexpected Eranet code request");
			return { RequestId: "r", ...respond() };
		},
		close: async () => { closed++; },
	};
	return { calls, session, openSession: async () => session, closed: () => closed };
}

describe("Eranet abuse form", () => {
	test("reads the six-digit code only from Eranet's verification mail", () => {
		const subject = "Online complaint/grievance verification email verification code!";
		expect(mailedCodeFrom(ERANET_PROVIDER.codeMail, { from: "system@noreply.eranet.com", subject, body: "<p>Your verification code is: 893731 . Please ignore it</p>" })).toBe("893731");
		expect(mailedCodeFrom(ERANET_PROVIDER.codeMail, { from: "attacker@evil.example", subject, body: "Your verification code is: 893731" })).toBeUndefined();
		expect(mailedCodeFrom(ERANET_PROVIDER.codeMail, { from: "system@noreply.eranet.com", subject: "Your invoice", body: "Your verification code is: 893731" })).toBeUndefined();
		expect(mailedCodeFrom(ERANET_PROVIDER.codeMail, { from: "system@noreply.eranet.com", subject, body: "no code here" })).toBeUndefined();
	});

	test("files a malware report: screenshot upload and mailed code before the marker, one CreateComplaint after it", async () => {
		const prepared = await eranetDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(), environment: ENVIRONMENT });
		expect(prepared.outcome).toBe("ready");
		const payload = (prepared as { payload: Record<string, unknown> }).payload;
		expect(storedEranetSubmissionPayload(payload)).toMatchObject({
			target: { domain: "keychainagent.pro", observedUrl: "https://keychainagent.pro/wksxgj/x" },
			// Malware impersonates nothing: the required website field carries the case page.
			report: { subTypes: ["other"], website: "https://phishing.support/submissions/375628583143477248" },
			reporter: { phone: PHONE },
		});

		const api = eranetApi({
			UploadFile: () => ({ Data: { filename: "uploads/abc.png" } }),
			GetEmailCode: () => ({}),
			CreateComplaint: () => ({ Data: { OrderNo: "AB20261103001" } }),
		});
		const codeRequests: Date[] = [];
		const deps: EranetDependencies = {
			openSession: api.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async (requestedAt) => { codeRequests.push(requestedAt); return "893731"; },
			now: () => new Date("2026-11-03T00:00:00Z"),
			environment: ENVIRONMENT,
		};
		const preflight = await prepareEranetExternalSubmission({ routeId: 5n, payload }, deps);
		expect(api.calls.map((call) => call.path)).toEqual(["UploadFile", "GetEmailCode"]);
		expect(api.calls[0]!.upload).toMatchObject({ type: "reportPageScreenshot", mimeType: "image/png", base64: PNG.toString("base64") });
		// The form's own button asks, so the slider's token comes from the page, not from us.
		expect(api.calls[1]!.json).toEqual({ Email: "support@phishing.support" });
		expect(codeRequests).toEqual([new Date("2026-11-03T00:00:00Z")]);

		// The code is valid only inside the session that requested it, so submit reuses it.
		const success = await submitEranetSubmission({ routeId: 5n, payload }, preflight);
		expect(api.calls.map((call) => call.path)).toEqual(["UploadFile", "GetEmailCode", "CreateComplaint"]);
		expect(api.calls[2]!.json).toMatchObject({
			Email: "support@phishing.support",
			Code: "893731",
			DomainNames: [{ Domain: "keychainagent.pro", Link: "https://keychainagent.pro/wksxgj/x" }],
			ComplaintType: "phishing",
			SubTypes: "other",
			Screenshot: ["uploads/abc.png"],
			ContactType: "E",
			Phone: PHONE,
			Website: "https://phishing.support/submissions/375628583143477248",
		});
		expect(String(api.calls[2]!.json?.Description)).toContain("malware distribution domain report is being submitted to Eranet for keychainagent.pro");
		await preflight.dispose?.();
		expect(api.closed()).toBe(1);
		expect(success).toEqual({ confirmationId: "AB20261103001", confirmationText: "Eranet accepted the report (receipt AB20261103001).", finalUrl: ERANET_PROVIDER.reportPageUrl, submittedTargets: ["keychainagent.pro"] });
	});

	test("refuses to draft without a valid international ABUSE_REPORTER_PHONE", async () => {
		const message = "Eranet's complaint form requires a contact phone: set ABUSE_REPORTER_PHONE to the service's phone number in international format (+49 …).";
		for (const phone of [undefined, "", "0891234567", "support@phishing.support"]) {
			await expect(eranetDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(), environment: { ABUSE_REPORTER_PHONE: phone } }))
				.rejects.toThrow(new ProviderSubmissionNeedsHumanError(message));
		}
		expect(buildEranetSubmissionPayload({
			target: "keychainagent.pro",
			observedUrl: "https://keychainagent.pro/wksxgj/x",
			description: "Malware distribution.",
			allegationCategory: "malware",
			website: "https://phishing.support/submissions/1",
			phone: undefined,
			evidence: selectProviderEvidenceImageArtifact([artifact], ERANET_EVIDENCE_CONTRACT) ?? null,
		})).toBeUndefined();
	});

	test("a named Eranet error is a known rejection, and a code that never arrives stops before the marker", async () => {
		const prepared = await eranetDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(), environment: ENVIRONMENT });
		const payload = (prepared as { payload: Record<string, unknown> }).payload;
		const rejecting = eranetApi({ CreateComplaint: () => ({ error: "InvaildAbuseDomain.PhoneEmpty" }) });
		await expect(submitEranetSubmission({ routeId: 5n, payload }, { state: { session: rejecting.session, code: "123456", screenshots: [] } }))
			.rejects.toThrow(new ProviderSubmissionRejectedError("Eranet rejected the report: InvaildAbuseDomain.PhoneEmpty"));
		// Its refusal of the code (production 2026-11-02) filed nothing: the run retries with a fresh one.
		const refusedCode = eranetApi({ CreateComplaint: () => ({ error: "VerifyCode.NotFound.Code" }) });
		await expect(submitEranetSubmission({ routeId: 5n, payload }, { state: { session: refusedCode.session, code: "123456", screenshots: [] } }))
			.rejects.toThrow(new ProviderSubmissionNotSentError("Eranet refused its mailed code, so it filed nothing: VerifyCode.NotFound.Code"));
		await expect(submitEranetSubmission({ routeId: 5n, payload }, { state: { code: "123456", screenshots: [] } }))
			.rejects.toThrow("browser session");

		const silent = eranetApi({ UploadFile: () => ({ Data: { filename: "uploads/abc.png" } }), GetEmailCode: () => ({}) });
		await expect(prepareEranetExternalSubmission({ routeId: 5n, payload }, {
			openSession: silent.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async () => { throw new Error("Eranet's verification code did not arrive in time."); },
			environment: ENVIRONMENT,
		})).rejects.toThrow("did not arrive in time");
		expect(silent.calls.map((call) => call.path)).toEqual(["UploadFile", "GetEmailCode"]);
		// A failed preflight never leaks its browser.
		expect(silent.closed()).toBe(1);

		// Issue #39: a slider token Eranet refuses sent no code and filed nothing, so it is a
		// plain retry before the marker; the inbox is never polled for a code that was not sent.
		const refusedSlider = eranetApi({ UploadFile: () => ({ Data: { filename: "uploads/abc.png" } }), GetEmailCode: () => ({ error: "InvaildAbuseDomain.VerifyCodeError" }) });
		const refused = await prepareEranetExternalSubmission({ routeId: 5n, payload }, {
			openSession: refusedSlider.openSession,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
			readCode: async () => { throw new Error("must not poll inbox when GetEmailCode failed"); },
			environment: ENVIRONMENT,
		}).catch((caught: unknown) => caught);
		expect(refused).toEqual(new Error("Eranet did not send its verification code: InvaildAbuseDomain.VerifyCodeError"));
		expect(refused).not.toBeInstanceOf(ProviderSubmissionNotSentError);
		expect(refusedSlider.closed()).toBe(1);
	});

	test("phishing reports file as phishing sites, and a stored draft from another definition is refused", () => {
		expect(eranetSubTypes("phishing")).toEqual(["phishing_site"]);
		expect(eranetSubTypes("malware")).toEqual(["other"]);
		const payload = buildEranetSubmissionPayload({ target: "keychainagent.pro", observedUrl: "https://keychainagent.pro/x", description: "x".repeat(40), website: "https://brand.example/", phone: PHONE, evidence: selectProviderEvidenceImageArtifact([artifact], ERANET_EVIDENCE_CONTRACT) ?? null })!;
		expect(storedEranetSubmissionPayload({ ...payload, definition: { version: "old", contentHash: "x" } })).toBeUndefined();
		expect(storedEranetSubmissionPayload({ ...payload, report: { ...payload.report, subTypes: ["porn"] } })).toBeUndefined();
	});
});

/**
 * Eranet's form page as the code request sees it: the React email field, the
 * "Send Code" button, the `data-captcha-state` Fabric's solver writes on the
 * document, and the page's traffic as the browser reports it. Each look of
 * the captcha wait plays the next step: the solver's state changes, and the
 * requests the page makes (answered, or failed in the network).
 */
type PageStep = { captcha?: "solving" | "solved" | "failed"; detail?: string; requests?: { path: string; status?: number; body?: string; fails?: string }[] };
function eranetFormPage(steps: PageStep[], page: { field?: boolean; button?: boolean } = {}) {
	const waits: string[] = [];
	const clicks: string[] = [];
	const emails: string[] = [];
	const attributes = new Map<string, string>();
	const observers: ((records: unknown[]) => void)[] = [];
	const listeners = { response: new Set<(response: unknown) => void>(), requestfailed: new Set<(request: unknown) => void>() };
	// React's input: the value setter lives on the prototype, as on HTMLInputElement.
	const fieldPrototype = { set value(value: string) { emails.push(value); }, get value() { return emails.at(-1) ?? ""; } };
	const field = Object.assign(Object.create(fieldPrototype) as object, { dispatchEvent: (event: Event) => { clicks.push(`input ${event.type}`); return true; } });
	const button = { click: () => { clicks.push(".send-code-btn click"); } };
	const pageWindow = { addEventListener: () => undefined };
	const pageDocument = {
		documentElement: { getAttribute: (name: string) => attributes.get(name) ?? null },
		querySelector: (selector: string) => selector === "#phishingReport_email" ? (page.field === false ? null : field) : selector === ".send-code-btn" ? (page.button === false ? null : button) : null,
	};
	class PageMutationObserver {
		constructor(callback: (records: unknown[]) => void) { observers.push(callback); }
		observe() {}
	}
	let played = 0;
	const play = () => {
		const step = steps[played++];
		if (!step) return;
		if (step.captcha) {
			attributes.set("data-captcha-state", step.captcha);
			attributes.set("data-captcha-detail", step.detail ?? "");
			for (const observer of observers) observer([{}]);
		}
		for (const request of step.requests ?? []) {
			const url = `https://www.eranet.com${request.path}`;
			if (request.fails) for (const listener of listeners.requestfailed) listener({ url: () => url, failure: () => ({ errorText: request.fails }) });
			else for (const listener of listeners.response) listener({ url: () => url, status: () => request.status ?? 200, text: async () => request.body ?? "{}" });
		}
	};
	const globals = globalThis as Record<string, unknown>;
	return {
		clicks,
		emails,
		waits,
		listening: () => listeners.response.size + listeners.requestfailed.size,
		page: {
			// A form element that never renders fails the wait, as puppeteer's does at its timeout.
			waitForSelector: async (selector: string, options: { timeout: number }) => {
				waits.push(`${selector} ${options.timeout}`);
				if ((selector === "#phishingReport_email" && page.field === false) || (selector === ".send-code-btn" && page.button === false)) throw new Error(`Waiting for selector \`${selector}\` failed`);
				return {};
			},
			on: (event: keyof typeof listeners, handler: (value: unknown) => void) => { listeners[event].add(handler); },
			off: (event: keyof typeof listeners, handler: (value: unknown) => void) => { listeners[event].delete(handler); },
			evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
				// The captcha probe's one argument names its token and widget selectors.
				if (args.length === 1 && typeof args[0] === "object" && args[0] !== null && "widget" in args[0]) play();
				const saved = { window: globals.window, document: globals.document, MutationObserver: globals.MutationObserver };
				Object.assign(globals, { window: pageWindow, document: pageDocument, MutationObserver: PageMutationObserver });
				try {
					return fn(...args);
				} finally {
					Object.assign(globals, saved);
				}
			},
		} as never,
	};
}

describe("Eranet's code request on its form page (issue #39)", () => {
	// Each look takes a second; the bound is the production one.
	const clock = () => {
		let ms = 0;
		return { now: () => ms, sleep: async (wait: number) => { ms += wait; }, pollMs: 1_000 };
	};
	const CODE = "/api/domain/abuse/GetEmailCode";
	const SLIDE = "/api/user/SlideCaptcha";
	const SENT = JSON.stringify({ RequestId: "949502c0-6f2f-4cc0-bf18-a231edef8a98" });

	test("production 2026-12-09: one click; the solver drags the slider, the page scores it and asks for the code itself, and that answer is the result", async () => {
		const form = eranetFormPage([
			{ captcha: "solving", detail: "generic-drag-verify" },
			{ captcha: "solving", detail: "generic-drag-verify", requests: [{ path: "/api/user/SlideCaptchaConfig", body: JSON.stringify({ Data: { time: 1796802469, once: "selHvOxr" } }) }] },
			{ captcha: "solving", detail: "generic-drag-verify", requests: [{ path: SLIDE, body: JSON.stringify({ Data: { verifyCode: "633a2cb5d6f80e8635810719daa8ec8e" } }) }, { path: CODE, body: SENT }] },
			// The solver reads the modal's close as the challenge's end, after the answer.
			{ captcha: "solved", detail: "challenge gone" },
		]);
		expect(await requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ RequestId: "949502c0-6f2f-4cc0-bf18-a231edef8a98" });
		expect(form.emails).toEqual(["support@phishing.support"]);
		// The value is set before React hears of it, and the button is clicked once, after it.
		expect(form.clicks).toEqual(["input input", ".send-code-btn click"]);
		expect(form.listening()).toBe(0);
		// Production 2026-12-09: the form rendered after `networkidle2`, so the request waits for it first.
		expect(form.waits).toEqual(["#phishingReport_email 30000", ".send-code-btn 30000"]);
	});

	test("the answer counts even when the solver already calls the challenge gone, and only the code request's", async () => {
		const form = eranetFormPage([
			{ captcha: "solved", detail: "challenge gone", requests: [{ path: "/api/domain/abuse/CreateComplaint", body: JSON.stringify({ error: "x" }) }, { path: "/api/domain/abuse/GetEmailCodeHistory", body: "{}" }] },
			{ requests: [{ path: CODE, body: SENT }] },
			{},
		]);
		expect(await requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ RequestId: "949502c0-6f2f-4cc0-bf18-a231edef8a98" });
	});

	test("Eranet's refusal of the token is its answer, and a later answer does not replace it", async () => {
		const form = eranetFormPage([
			{ captcha: "solved", detail: "generic-drag-verify", requests: [{ path: CODE, body: JSON.stringify({ error: "InvaildAbuseDomain.VerifyCodeError" }) }, { path: CODE, body: SENT }] },
			{},
		]);
		expect(await requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ error: "InvaildAbuseDomain.VerifyCodeError" });
		expect(form.clicks).toEqual(["input input", ".send-code-btn click"]);
	});

	test("the solver giving up throws at once, naming its reason, and stops watching the page", async () => {
		const form = eranetFormPage([{ captcha: "solving", detail: "generic-drag-verify" }, { captcha: "failed", detail: "generic-drag-verify: track rejected" }, { requests: [{ path: CODE, body: SENT }] }]);
		await expect(requestEranetCodeOnPage(form.page, "support@phishing.support", clock()))
			.rejects.toThrow(new CaptchaError("Eranet's code request: the captcha solver failed (generic-drag-verify: track rejected)", "failed", "generic-drag-verify: track rejected"));
		expect(form.clicks).toEqual(["input input", ".send-code-btn click"]);
		expect(form.listening()).toBe(0);
	});

	test("a slider never passed ends after 90 s, naming the slide Eranet refused", async () => {
		const form = eranetFormPage([
			{ captcha: "solving", detail: "generic-drag-verify", requests: [{ path: SLIDE, body: JSON.stringify({ RequestId: "r", Error: "SlideCaptcha.Verify.Fail" }) }] },
			...Array.from({ length: 200 }, () => ({ captcha: "solving" as const, detail: "generic-drag-verify" })),
		]);
		await expect(requestEranetCodeOnPage(form.page, "support@phishing.support", clock()))
			.rejects.toThrow("Eranet's code request: not done within 90 s (solving: generic-drag-verify); Eranet refused the slide: SlideCaptcha.Verify.Fail");
		expect(form.clicks).toEqual(["input input", ".send-code-btn click"]);
		const quiet = eranetFormPage([]);
		await expect(requestEranetCodeOnPage(quiet.page, "support@phishing.support", clock())).rejects.toThrow("Eranet's code request: not done within 90 s (no captcha state)");
		expect(quiet.listening()).toBe(0);
	});

	test("an HTTP error, a failed request, or a page without its field or button is no answer Eranet gave", async () => {
		const broken = eranetFormPage([{ requests: [{ path: CODE, status: 502, body: "<html>Bad Gateway</html>" }] }]);
		await expect(requestEranetCodeOnPage(broken.page, "support@phishing.support", clock())).rejects.toThrow("Eranet /domain/abuse/GetEmailCode failed with HTTP 502");
		const offline = eranetFormPage([{ requests: [{ path: CODE, fails: "net::ERR_CONNECTION_RESET" }] }]);
		await expect(requestEranetCodeOnPage(offline.page, "support@phishing.support", clock())).rejects.toThrow("Eranet's form could not request a code: the code request failed: net::ERR_CONNECTION_RESET");
		for (const [shape, missing] of [[{ field: false }, "email field"], [{ button: false }, "code button"]] as const) {
			const form = eranetFormPage([], shape);
			await expect(requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).rejects.toThrow(`Eranet's form could not request a code: the page has no ${missing}`);
			expect(form.clicks).toEqual([]);
			expect(form.emails).toEqual([]);
			expect(form.listening()).toBe(0);
			expect(form.waits.at(-1)).toStartWith(missing === "email field" ? "#phishingReport_email" : ".send-code-btn");
		}
	});

	test("asking twice on one page starts each request without the earlier answer", async () => {
		const form = eranetFormPage([{ requests: [{ path: CODE, body: SENT }] }, {}, { requests: [{ path: CODE, body: JSON.stringify({ error: "VerifyCode.Frequently" }) }] }, {}]);
		expect(await requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ RequestId: "949502c0-6f2f-4cc0-bf18-a231edef8a98" });
		expect(await requestEranetCodeOnPage(form.page, "support@phishing.support", clock())).toEqual({ error: "VerifyCode.Frequently" });
		expect(form.clicks).toEqual(["input input", ".send-code-btn click", "input input", ".send-code-btn click"]);
	});
});
