import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../../db/test_helpers";
import { contactRoute } from "../../resolver/routes";
import type { AbuseArtifact } from "../../schema";
import { BrowserFormError, type BrowserFormChoiceSession, type BrowserFormField, type BrowserFormResponse, type BrowserFormScripting } from "../kit/browser_form";
import { DESCRIPTION as description, formAnswer as answer, pngArtifact as png, PNG, readyDraft, TARGET, verifiedPrepare } from "../kit/testing";
import { ProviderSubmissionDuplicateError, ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError, ProviderSubmissionNotSentError } from "../submission_contracts";
import { GLOBAL_DOMAIN_GROUP_PROVIDER as PROVIDER } from "./definition";
import { globalDomainGroupProvider } from "./index";
import { storedGlobalDomainGroupSubmissionPayload } from "./payload";
import {
	globalDomainGroupDraft,
	prepareGlobalDomainGroupExternalSubmission as rawPrepare,
	renderMissedTurnstileProbe,
	submissionFields,
	submitGlobalDomainGroupSubmission,
	type GlobalDomainGroupDependencies,
	type GlobalDomainGroupPreflightState,
} from "./submission";

const prepareExternal = verifiedPrepare(globalDomainGroupDraft, rawPrepare);

useTemporaryDatabase();

const readyContext = () => readyDraft({ mailbox: "abuse@globaldomaingroup.com", providerName: "Global Domain Group" }, globalDomainGroupDraft.prepare, storedGlobalDomainGroupSubmissionPayload);

const PHISHING_INPUTS: BrowserFormField[] = ["fullName", "emailAddress", "confirmEmailAddress", "phone", "domain", "officialWebsite", "vpnProxy", "fullDomainPath", "comments"].map((name) => [name, ""]);
const MALWARE_INPUTS: BrowserFormField[] = [...PHISHING_INPUTS, ["dateOfMaliciousEncounter", ""], ["nameOfMaliciousFile", ""], ["briefDescriptionOfTheIssue", ""]];

type Call =
	| { kind: "select"; selector: string; value: string }
	| { kind: "render"; argument: unknown }
	| { kind: "turnstile"; widgetSelector: string | undefined }
	| { kind: "fields"; pattern: string; formSelector: string | undefined }
	| { kind: "post"; url: string; fields: BrowserFormField[]; timeoutMs: number | undefined };

function fakeSession(options: { post?: () => BrowserFormResponse | Error; fields?: BrowserFormField[]; selected?: boolean; turnstile?: () => Promise<string> } = {}) {
	const calls: Call[] = [];
	let closed = 0;
	const session: BrowserFormChoiceSession & BrowserFormScripting = {
		evaluate: async (_probe, argument) => { calls.push({ kind: "render", argument }); return true as never; },
		selectOption: async (selector, value) => { calls.push({ kind: "select", selector, value }); return options.selected ?? true; },
		readGlobal: async () => undefined,
		waitForCaptchaToken: async (_kind: string, turnstile?: { widgetSelector?: string }) => { calls.push({ kind: "turnstile", widgetSelector: turnstile?.widgetSelector }); return options.turnstile ? options.turnstile() : "0.TURNSTILE"; },
		readFormFields: async (pattern, formSelector) => { calls.push({ kind: "fields", pattern, formSelector }); return options.fields ?? PHISHING_INPUTS; },
		postForm: async (url, fields, timeoutMs) => {
			calls.push({ kind: "post", url, fields: [...fields], timeoutMs });
			const result = options.post?.() ?? { status: 200, text: '{"status":"success","message":"Submitted"}', json: { status: "success", message: "Submitted" }, headers: {} };
			if (result instanceof Error) throw result;
			return result;
		},
		close: async () => { closed++; },
	};
	return { session, calls, closed: () => closed };
}

function fakeRoute(overrides: Partial<{ evidenceArtifacts: AbuseArtifact[]; allegationCategory: string; description: string }> = {}) {
	return async () => ({
		route: { id: 5n, reportId: 9n, routeType: "provider_submission", providerRegistryKey: "globaldomaingroup", providerDefinitionVersion: PROVIDER.version, providerDefinitionHash: PROVIDER.contentHash, routeMetadata: {} },
		report: {
			id: 9n,
			submissionId: 377486973465530391n,
			allegationCategory: overrides.allegationCategory ?? "phishing",
			legalBrandUrl: "https://www.examplebank.com/",
			description: overrides.description ?? description,
			createdAt: new Date("2026-12-08T09:43:00Z"),
		},
		target: { normalizedTarget: TARGET, targetType: "domain", observedUrls: [`https://${TARGET}/signin`] },
		evidenceArtifacts: overrides.evidenceArtifacts ?? [png(77n)],
		targets: [],
	}) as never;
}

describe("registry", () => {
	test("the mailbox and IANA 3956 resolve to Global Domain Group", async () => {
		const { getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId } = await import("../submission_registry_default");
		expect(getProviderSubmissionProviderForMailbox("abuse@globaldomaingroup.com")?.definition.key).toBe("globaldomaingroup");
		expect(contactRoute({ email: "abuse@globaldomaingroup.com", providerName: "Global Domain Group", provenance: {}, snapshot: {} })).toMatchObject({ routeType: "provider_submission", providerRegistryKey: "globaldomaingroup" });
		expect(getProviderSubmissionProviderForRegistrarId(3956)?.definition.key).toBe("globaldomaingroup");
		expect(globalDomainGroupProvider.inboundMail).toMatchObject({ senderDomains: ["globaldomaingroup.com"], messageKind: "reply" });
	});
});

describe("prepareGlobalDomainGroupExternalSubmission", () => {
	test("selects abuse type 2 for phishing, waits for Turnstile, verifies form inputs, and holds screenshot", async () => {
		const route = fakeRoute();
		const prepared = await globalDomainGroupDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
		if (prepared.outcome !== "ready") throw new Error("not ready");
		const fake = fakeSession();
		const preflight = await prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => fake.session, loadRouteContext: route, getArtifact: async () => png(77n) });
		expect(fake.calls).toEqual([
			{ kind: "select", selector: 'select[name="abuseType"]', value: "2" },
			{ kind: "render", argument: { widgetSelector: "#challenge-report-abuse", callback: "onloadTurnstileCallback", graceMs: 1_000, timeoutMs: 20_000 } },
			{ kind: "turnstile", widgetSelector: "#challenge-report-abuse" },
			{ kind: "fields", pattern: "^(fullName|emailAddress|confirmEmailAddress|phone|domain|officialWebsite|vpnProxy|fullDomainPath|comments)$", formSelector: ".abuse-form.phishing form" },
		]);
		const state = preflight.state as GlobalDomainGroupPreflightState;
		expect(state.token).toBe("0.TURNSTILE");
		expect(state.files).toHaveLength(1);
		await preflight.dispose!();
		expect(fake.closed()).toBe(1);
	});

	test("selects abuse type 8 for malware and checks the malware-specific form inputs", async () => {
		const route = fakeRoute({ allegationCategory: "malware", description: 'The page offers the file "stealer.zip" for download.' });
		const prepared = await globalDomainGroupDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
		if (prepared.outcome !== "ready") throw new Error("not ready");
		const fake = fakeSession({ fields: MALWARE_INPUTS });
		const preflight = await prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => fake.session, loadRouteContext: route, getArtifact: async () => png(77n) });
		expect(fake.calls[0]).toEqual({ kind: "select", selector: 'select[name="abuseType"]', value: "8" });
		expect(fake.calls[3]?.kind === "fields" ? fake.calls[3].formSelector : undefined).toBe(".abuse-form.malware form");
		await preflight.dispose!();
	});

	test("closes the browser on every preflight failure", async () => {
		const route = fakeRoute({ evidenceArtifacts: [] });
		const prepared = await globalDomainGroupDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
		if (prepared.outcome !== "ready") throw new Error("not ready");
		const missingOption = fakeSession({ selected: false });
		await expect(prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => missingOption.session, loadRouteContext: route })).rejects.toThrow("no longer offers");
		expect(missingOption.closed()).toBe(1);
		const missingInput = fakeSession({ fields: PHISHING_INPUTS.filter(([name]) => name !== "fullDomainPath") });
		await expect(prepareExternal({ routeId: 5n, payload: prepared.payload }, { openForm: async () => missingInput.session, loadRouteContext: route })).rejects.toThrow("no longer renders fullDomainPath");
		expect(missingInput.closed()).toBe(1);
	});
});

describe("renderMissedTurnstileProbe", () => {
	const argument = { widgetSelector: "#challenge-report-abuse", callback: "onloadTurnstileCallback", graceMs: 150, timeoutMs: 600 };

	/** Runs the probe against a scripted page; `script` moves it along (scripts arriving, the page rendering). */
	async function run(script: (page: { window: Record<string, unknown>; widget: { childElementCount: number }; render: () => void; later: (ms: number, action: () => void) => void }) => void, hasWidget = true) {
		const widget = { childElementCount: 0 };
		let renders = 0;
		const window: Record<string, unknown> = {};
		const timers: ReturnType<typeof setTimeout>[] = [];
		const render = () => { renders++; widget.childElementCount = 1; };
		script({ window, widget, render, later: (ms, action) => { timers.push(setTimeout(action, ms)); } });
		const scoped = globalThis as unknown as Record<string, unknown>;
		const saved = { document: scoped.document, window: scoped.window };
		scoped.document = { querySelector: (selector: string) => (hasWidget && selector === argument.widgetSelector ? widget : null) };
		scoped.window = window;
		try {
			return { rendered: await renderMissedTurnstileProbe(argument), renders };
		} finally {
			timers.forEach(clearTimeout);
			scoped.document = saved.document;
			scoped.window = saved.window;
		}
	}

	test("runs the page's callback once when api.js came before it", async () => {
		expect(await run(({ window, render, later }) => {
			window.turnstile = {};
			later(120, () => { window.onloadTurnstileCallback = render; });
		})).toEqual({ rendered: true, renders: 1 });
	});

	test("leaves a widget the page rendered alone, at once or within the grace", async () => {
		expect(await run(({ widget }) => { widget.childElementCount = 1; })).toEqual({ rendered: true, renders: 0 });
		expect(await run(({ window, render, later }) => {
			window.onloadTurnstileCallback = render;
			window.turnstile = {};
			later(50, render);
		})).toEqual({ rendered: true, renders: 1 });
	});

	test("waits for Turnstile itself, then gives up when a script never comes or the widget is gone", async () => {
		expect(await run(({ window, render, later }) => {
			window.onloadTurnstileCallback = render;
			later(120, () => { window.turnstile = {}; });
		})).toEqual({ rendered: true, renders: 1 });
		expect(await run(({ window, render }) => { window.onloadTurnstileCallback = render; })).toEqual({ rendered: false, renders: 0 });
		expect(await run(({ window }) => { window.turnstile = {}; })).toEqual({ rendered: false, renders: 0 });
		expect(await run(({ window, widget }) => { window.turnstile = {}; window.onloadTurnstileCallback = () => { widget.childElementCount = 0; }; }, false)).toEqual({ rendered: false, renders: 0 });
	});
});

describe("submitGlobalDomainGroupSubmission", () => {
	const FILE = { filename: "shot.png", mimeType: "image/png", base64: PNG.toString("base64") };

	async function prepared(files = [FILE], post?: () => BrowserFormResponse | Error) {
		const { context, payload } = await readyContext();
		const fake = fakeSession({ post });
		const state: GlobalDomainGroupPreflightState = { session: fake.session, token: "0.TURNSTILE", files };
		return { context, payload, fake, preflight: { state } };
	}

	test("posts the exact multipart fields and settles on status=success", async () => {
		const { context, payload, fake, preflight } = await prepared(undefined, () => answer({ status: "success", message: "Your abuse report has been submitted." }));
		expect(await submitGlobalDomainGroupSubmission(context, preflight)).toEqual({
			confirmationId: payload.report.trackingId,
			confirmationText: "Your abuse report has been submitted.",
			finalUrl: PROVIDER.formUrl,
			submittedTargets: [TARGET],
		});
		const post = fake.calls[0] as Extract<Call, { kind: "post" }>;
		expect(post.url).toBe("https://www.globaldomaingroup.com/controller/report/abuse");
		expect(post.fields).toEqual([
			["fullName", "Phishing Support"],
			["emailAddress", "support@phishing.support"],
			["confirmEmailAddress", "support@phishing.support"],
			["phone", ""],
			["domain", TARGET],
			["officialWebsite", "https://www.examplebank.com/"],
			["vpnProxy", "N/A"],
			["fullDomainPath", `https://${TARGET}/signin`],
			["comments", payload.report.comments],
			["files", FILE],
			["abuseType", "2"],
			["cf-turnstile-response", "0.TURNSTILE"],
		]);
	});

	test("tries a refused Turnstile check again and maps other status=error answers to Rejected", async () => {
		const turnstileFail = await prepared([], () => answer({ status: "error", message: 'your input is invalid, please check and try again. details: CF turnStile challenge failed: {"error-codes":["invalid-input-response"]}' }));
		await expect(submitGlobalDomainGroupSubmission(turnstileFail.context, turnstileFail.preflight)).rejects.toBeInstanceOf(ProviderSubmissionNotSentError);

		const refused = await prepared([], () => answer({ status: "error", message: "Domain is not registered with Global Domain Group." }));
		await expect(submitGlobalDomainGroupSubmission(refused.context, refused.preflight)).rejects.toBeInstanceOf(ProviderSubmissionRejectedError);
	});

	test("treats an existing dispute of this type as a duplicate submission rather than a rejection", async () => {
		const dup = await prepared([], () => answer({ status: "error", message: "A dispute of this type already exists for this domain." }));
		const err = await submitGlobalDomainGroupSubmission(dup.context, dup.preflight).catch((e) => e);
		expect(err).toBeInstanceOf(ProviderSubmissionDuplicateError);
		expect(err).not.toBeInstanceOf(ProviderSubmissionRejectedError);
		expect((err as ProviderSubmissionDuplicateError).urls).toEqual([TARGET]);
		expect((err as ProviderSubmissionDuplicateError).receipt).toMatchObject({
			finalUrl: PROVIDER.formUrl,
			submittedTargets: [TARGET],
		});
		expect(globalDomainGroupProvider.reportedUrls?.(dup.context.payload)).toEqual([TARGET]);
	});

	test("treats non-JSON, 5xx, or unrecognized answers as ambiguous Errors", async () => {
		for (const result of [
			{ status: 500, text: "boom", json: undefined, headers: {} },
			{ status: 403, text: "<html>Just a moment...</html>", json: undefined, headers: {} },
			answer({ status: "pending", message: "wait" }),
			new BrowserFormError("request", "network failure"),
		]) {
			const { context, preflight } = await prepared([], () => result);
			const err = await submitGlobalDomainGroupSubmission(context, preflight).catch((e) => e);
			expect(err).toBeInstanceOf(Error);
			expect(err).not.toBeInstanceOf(ProviderSubmissionRejectedError);
			expect(err).not.toBeInstanceOf(ProviderSubmissionNeedsHumanError);
		}
	});

	test("includes malware fields when submitting a malware draft", async () => {
		const route = fakeRoute({ allegationCategory: "malware", description: 'The page offers the file "stealer.zip" for download.' });
		const preparedDraft = await globalDomainGroupDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: route });
		if (preparedDraft.outcome !== "ready") throw new Error("not ready");
		const fields = new Map(submissionFields(preparedDraft.payload as never, { token: "0.T", files: [] }));
		expect(fields.get("abuseType")).toBe("8");
		expect(fields.get("dateOfMaliciousEncounter")).toBe("2026-12-08");
		expect(fields.get("nameOfMaliciousFile")).toBe("stealer.zip");
		expect(fields.get("briefDescriptionOfTheIssue")).toBe(`Suspected malware distribution hosted at ${TARGET}`);
		expect(fields.get("files")).toBe("");
	});
});
